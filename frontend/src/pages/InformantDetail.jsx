import { useEffect, useState } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import api from '../api/client';
import { uploadFile } from '../api/upload';
import { useAuth } from '../context/AuthContext';
import { usePopups } from '../components/Popup';
import RichEditor from '../components/RichEditor';
import { statusText } from '../utils/statusText';
import {
  INFORMATION_WORKFLOW_PANELS,
  INFO_ADMIN_USER_TYPES,
} from '../workflows/informationWorkflow';
import './Reports.css';

function formatDate(value) {
  if (!value) return '—';
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? String(value) : d.toLocaleDateString('en-GB');
}

function Field({ label, value }) {
  return (
    <div className="col-md-4 mb-3">
      <div className="small text-muted">{label}</div>
      <div className="fw-semibold">{value || '—'}</div>
    </div>
  );
}

/**
 * Status transition card used by the Info SO. Mirrors the Complaint Portal's
 * workflow actions, but every decision is taken by the Info SO and the
 * Rejoinder stage is deliberately absent.
 */
function InfoWorkflowCard({ panel, data, onTransition }) {
  const popup = usePopups();
  const [choice, setChoice] = useState('');
  const [remarks, setRemarks] = useState('');
  const [file, setFile] = useState(null);
  const [defects, setDefects] = useState([]);
  const [catalog, setCatalog] = useState([]);
  const [adParty, setAdParty] = useState('respondent');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    setChoice('');
    setRemarks('');
    setFile(null);
    setDefects([]);
  }, [data?.StatusID]);

  useEffect(() => {
    if (panel.defects) {
      api.get('/complaints/defect-catalog').then((res) => setCatalog(res.data?.defects || [])).catch(() => setCatalog([]));
    }
  }, [panel.defects]);

  const selected = panel.controls?.find((c) => c.label === choice) || null;

  const validatePdf = (f) => {
    if (!f) return true;
    const ext = f.name.split('.').pop().toLowerCase();
    if (ext !== 'pdf') {
      popup.warning('Only .pdf file format supported.');
      return false;
    }
    if (f.size > 20 * 1024 * 1024) {
      popup.warning('Total File Size should be less than 20 MB.');
      return false;
    }
    return true;
  };

  const submit = async (e) => {
    e.preventDefault();
    if (!choice) {
      popup.warning('Please select one of the options.');
      return;
    }
    if (selected?.attach && !file) {
      popup.warning('Please upload documents.');
      return;
    }
    if (!validatePdf(file)) return;
    if (selected?.defects && !defects.length) {
      popup.warning('Please select at least one defect.');
      return;
    }
    if (panel.action === 'additionalDocumentRequest' && !file) {
      popup.warning('Please upload the query letter.');
      return;
    }
    setBusy(true);
    try {
      if (panel.action === 'additionalDocumentRequest') {
        const up = await uploadFile(file, 'workflow');
        await api.post(`/complaints/${data.CompID}/additional-document-request`, {
          parties: [adParty],
          remarks: remarks.trim() || 'Additional document called for',
          attachment: up.path || up.filename || null,
        });
      } else {
        let attachment = null;
        if (file) {
          const up = await uploadFile(file, 'workflow');
          attachment = up.path || up.filename || null;
        }
        let statusId = selected.statusId;
        if (statusId === 'RETURN_TO_PREV') {
          const rows = data.statusHistory || [];
          const idx = rows.findIndex((h) => [127, 128, 129].includes(Number(h.StatusID)));
          statusId = idx >= 0 && rows[idx + 1] ? Number(rows[idx + 1].StatusID) : 16;
        }
        await api.post(`/complaints/${data.CompID}/status`, {
          statusId,
          remarks: remarks.trim() || null,
          attachment,
          commonField: selected.commonField,
          decisionValue: selected.decisionValue,
          clubbedWithCompId: selected.clearClubbing ? null : undefined,
          ...(selected.defects ? { defects } : {}),
        });
      }
      popup.success('Action taken successfully...');
      setChoice('');
      setRemarks('');
      setFile(null);
      setDefects([]);
      await onTransition();
    } catch (ex) {
      popup.error(ex?.response?.data?.error || 'Failed to take action. Please try again.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="card ds-card mb-4">
      <div className="card-header">
        <div className="card-title"><i className={`bi ${panel.icon || 'bi-check2-square'}`} />{panel.title}</div>
      </div>
      <div className="card-body">
        {panel.caption && <p className="small text-muted mb-3">{panel.caption}</p>}
        {panel.awaitingParties ? (
          <div className="alert alert-warning small mb-0">
            <i className="bi bi-clock me-1" />Awaiting the additional document from the party. The information moves forward once it is received.
          </div>
        ) : (
          <form onSubmit={submit}>
            {panel.action === 'additionalDocumentRequest' ? (
              <div className="mb-3">
                <label className="form-label small fw-semibold">Call the additional document from</label>
                <select className="form-select" value={adParty} onChange={(e) => setAdParty(e.target.value)}>
                  <option value="respondent">Respondent</option>
                  {!!(data.answerable || []).filter((m) => m.MemEmailID && String(m.MemEmailID).trim()).length && (
                    <option value="thirdparty">Third Party / Answerable Member</option>
                  )}
                </select>
              </div>
            ) : (
              <div className="mb-3">
                <label className="form-label small fw-semibold">Please select one of the option</label>
                <div className="radio-card-list mt-2">
                  {panel.controls.map((ctrl) => (
                    <label className="radio-card" key={ctrl.label}>
                      <input
                        className="form-check-input"
                        type="radio"
                        name={`info_wf_${panel.title}`}
                        value={ctrl.label}
                        checked={choice === ctrl.label}
                        onChange={(e) => setChoice(e.target.value)}
                      />
                      <span className="radio-card-label">{ctrl.label}</span>
                    </label>
                  ))}
                </div>
              </div>
            )}

            {selected?.defects && (
              <div className="mb-3">
                <label className="form-label small fw-semibold">Defects</label>
                <div style={{ maxHeight: 220, overflowY: 'auto' }} className="border rounded p-2">
                  {catalog.map((defect) => (
                    <div className="form-check" key={defect.code}>
                      <input
                        className="form-check-input"
                        type="checkbox"
                        id={`defect_${defect.code}`}
                        checked={defects.includes(defect.code)}
                        onChange={(e) => setDefects((prev) => e.target.checked
                          ? [...prev, defect.code]
                          : prev.filter((c) => c !== defect.code))}
                      />
                      <label className="form-check-label small" htmlFor={`defect_${defect.code}`}>
                        {defect.code} - {defect.text || defect.label}
                      </label>
                    </div>
                  ))}
                </div>
              </div>
            )}

            {(selected?.attach || panel.action === 'additionalDocumentRequest') && (
              <div className="mb-3">
                <label className="form-label small fw-semibold">Attachment (PDF, max 20 MB)</label>
                <input type="file" className="form-control" accept=".pdf" onChange={(e) => setFile(e.target.files[0] || null)} />
              </div>
            )}

            <div className="mb-3">
              <label className="form-label small fw-semibold">Remarks <span className="text-danger">*</span></label>
              <RichEditor value={remarks} onChange={setRemarks} required />
            </div>
            <button type="submit" className="btn btn-primary w-100" disabled={busy}>
              {busy && <span className="spinner-border spinner-border-sm me-1" role="status" aria-hidden="true" />}
              <i className="bi bi-send me-1" />Submit
            </button>
          </form>
        )}
      </div>
    </div>
  );
}

/** Respondent's reply to the Written Statement query (status 15). */
function InfoRespondentCard({ data, onRefresh }) {
  const popup = usePopups();
  const [choice, setChoice] = useState('written');
  const [remarks, setRemarks] = useState('');
  const [file, setFile] = useState(null);
  const [busy, setBusy] = useState(false);

  const submit = async (e) => {
    e.preventDefault();
    if (!file) {
      popup.warning('Please upload the document.');
      return;
    }
    if (file.name.split('.').pop().toLowerCase() !== 'pdf') {
      popup.warning('Only .pdf file format supported.');
      return;
    }
    if (file.size > 20 * 1024 * 1024) {
      popup.warning('Total File Size should be less than 20 MB.');
      return;
    }
    setBusy(true);
    try {
      const up = await uploadFile(file, 'respondent');
      const res = await api.post(`/complaints/${data.CompID}/respondent-response`, {
        kind: choice,
        remarks: remarks.trim(),
        attachment: up.path || up.filename || null,
      });
      popup.success(res.data.message || 'Action taken successfully.');
      setRemarks('');
      setFile(null);
      await onRefresh();
    } catch (ex) {
      popup.error(ex?.response?.data?.error || 'Failed to submit. Please try again.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="card ds-card mb-4">
      <div className="card-header">
        <div className="card-title"><i className="bi bi-file-earmark-text" />Response to Written Statement Query</div>
      </div>
      <div className="card-body">
        {Number(data.IsFirm) === 1 && !!(data.answerable || []).length && (
          <div className="alert alert-info small">
            Written statement is filed by the answerable members of the firm. Each member must log in with their own email and submit separately.
          </div>
        )}
        <form onSubmit={submit}>
          <div className="mb-3">
            <label className="form-label small fw-semibold">Please select one of the option</label>
            <div className="radio-card-list mt-2">
              <label className="radio-card">
                <input className="form-check-input" type="radio" name="infoResp" value="written" checked={choice === 'written'} onChange={(e) => setChoice(e.target.value)} />
                <span className="radio-card-label">Submit Written Statement</span>
              </label>
              <label className="radio-card">
                <input className="form-check-input" type="radio" name="infoResp" value="rule12" checked={choice === 'rule12'} onChange={(e) => setChoice(e.target.value)} />
                <span className="radio-card-label">Application Under Rule 12</span>
              </label>
            </div>
          </div>
          <div className="mb-3">
            <label className="form-label small fw-semibold">Attachment (PDF, max 20 MB)</label>
            <input type="file" className="form-control" accept=".pdf" onChange={(e) => setFile(e.target.files[0] || null)} />
          </div>
          <div className="mb-3">
            <label className="form-label small fw-semibold">Remarks <span className="text-danger">*</span></label>
            <RichEditor value={remarks} onChange={setRemarks} required />
          </div>
          <button type="submit" className="btn btn-primary w-100" disabled={busy}>
            {busy && <span className="spinner-border spinner-border-sm me-1" role="status" aria-hidden="true" />}
            <i className="bi bi-send me-1" />Submit
          </button>
        </form>
      </div>
    </div>
  );
}

/** Party's reply to an additional document query (status 51). */
function InfoAdditionalDocumentCard({ data, onRefresh }) {
  const popup = usePopups();
  const [remarks, setRemarks] = useState('');
  const [file, setFile] = useState(null);
  const [busy, setBusy] = useState(false);

  const submit = async (e) => {
    e.preventDefault();
    if (!file) {
      popup.warning('Please upload the additional document.');
      return;
    }
    setBusy(true);
    try {
      const up = await uploadFile(file, 'respondent');
      await api.post(`/complaints/${data.CompID}/additional-document`, {
        remarks: remarks.trim(),
        attachment: up.path || up.filename || null,
      });
      popup.success('Additional document submitted.');
      setRemarks('');
      setFile(null);
      await onRefresh();
    } catch (ex) {
      popup.error(ex?.response?.data?.error || 'Failed to submit.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="card ds-card mb-4">
      <div className="card-header">
        <div className="card-title"><i className="bi bi-paperclip" />Submit Additional Document</div>
      </div>
      <div className="card-body">
        <form onSubmit={submit}>
          <div className="mb-3">
            <label className="form-label small fw-semibold">Attachment (PDF, max 20 MB)</label>
            <input type="file" className="form-control" accept=".pdf" onChange={(e) => setFile(e.target.files[0] || null)} />
          </div>
          <div className="mb-3">
            <label className="form-label small fw-semibold">Remarks <span className="text-danger">*</span></label>
            <RichEditor value={remarks} onChange={setRemarks} required />
          </div>
          <button type="submit" className="btn btn-primary w-100" disabled={busy}>Submit</button>
        </form>
      </div>
    </div>
  );
}

export default function InformantDetail() {
  const { id } = useParams();
  const navigate = useNavigate();
  const { user } = useAuth();
  const popup = usePopups();
  const [data, setData] = useState(null);
  const [candidates, setCandidates] = useState([]);
  const [busy, setBusy] = useState(false);
  const [clubTarget, setClubTarget] = useState('');
  const [clubRule, setClubRule] = useState('a');
  const ut = Number(user?.UserType);
  const canReview = INFO_ADMIN_USER_TYPES.includes(ut);

  const load = async () => {
    try {
      const res = await api.get(`/complaints/${id}`);
      setData(res.data);
      setClubTarget(res.data.ClubbedWithCompID ? String(res.data.ClubbedWithCompID) : '');
    } catch (e) {
      popup.error(e?.response?.data?.error || 'Unable to load information record');
    }
  };

  useEffect(() => {
    load();
  }, [id]);

  useEffect(() => {
    if (!canReview) return;
    api
      .get('/complaints?informationScope=information')
      .then((res) => setCandidates((res.data || []).filter((c) => String(c.CompID) !== String(id))))
      .catch(() => setCandidates([]));
  }, [canReview, id]);

  const updateStatus = async (statusId, extra = {}, successMessage) => {
    setBusy(true);
    try {
      await api.post(`/complaints/${id}/status`, {
        statusId,
        remarks: successMessage,
        ...extra,
      });
      popup.success(successMessage);
      await load();
    } catch (e) {
      popup.error(e?.response?.data?.error || 'Unable to update information record');
    } finally {
      setBusy(false);
    }
  };

  const downloadPdf = async () => {
    try {
      const res = await api.get(`/complaints/${id}/form/pdf`, { responseType: 'blob' });
      const url = window.URL.createObjectURL(new Blob([res.data], { type: 'application/pdf' }));
      const a = document.createElement('a');
      a.href = url;
      a.download = `Information_${data?.CompNo || id}.pdf`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      window.URL.revokeObjectURL(url);
    } catch (e) {
      popup.error(e?.response?.data?.error || 'Unable to download information PDF');
    }
  };

  if (!data) {
    return <div className="text-center p-5 text-muted">Loading information record...</div>;
  }

  const activePanels = canReview
    ? INFORMATION_WORKFLOW_PANELS.filter((p) => p.statuses.includes(Number(data.StatusID)))
    : [];
  const email = String(user?.Email || '').trim().toLowerCase();
  const isRespondent = !!(
    data.ResEmailID && String(data.ResEmailID).trim().toLowerCase() === email
  );
  const isAnswerableMember = !!((data.answerable || []).find(
    (m) => m.MemEmailID && String(m.MemEmailID).trim().toLowerCase() === email
  ));
  const adRequest = data.additionalDocumentRequest || null;
  const adPending = !!(adRequest && (adRequest.Pending || []).includes(
    isRespondent ? 'respondent' : isAnswerableMember ? 'thirdparty' : null
  ));

  return (
    <div>
      <div className="page-header">
        <div className="report-header-row">
          <button className="btn btn-outline-secondary btn-sm me-3" onClick={() => navigate('/informant-register')}>
            <i className="bi bi-arrow-left" />
          </button>
          <div className="report-page-icon tone-blue">
            <i className="bi bi-file-earmark-text" />
          </div>
          <div className="report-header-text">
            <h2 className="page-title">Information {data.CompNo}</h2>
            <p className="page-subtitle">
              Status: <span className="fw-semibold">{statusText(data.StatusName) || '—'}</span> · Received {formatDate(data.EntryDate)}
            </p>
          </div>
        </div>
        <div className="page-header-actions">
          <button type="button" className="btn btn-outline-primary" onClick={downloadPdf}>
            <i className="bi bi-download me-1" />Download Information
          </button>
        </div>
      </div>

      {data.ClubbedWithCompNo && (
        <div className="alert alert-info">
          Clubbed with information {data.ClubbedWithCompNo}
          {data.ClubRule ? ` under Rule 5(4)(${data.ClubRule})` : ''}.
        </div>
      )}

      <div className="card ds-card mb-4">
        <div className="card-header">
          <div className="card-title"><i className="bi bi-person" />Particulars of Information</div>
        </div>
        <div className="card-body">
          <div className="row">
            <Field label="Informant" value={data.Name} />
            <Field label="Email" value={data.EmailID} />
            <Field label="Mobile" value={data.MobileNo} />
            <Field label="Respondent" value={data.ResName} />
            <Field label="Respondent Registration No" value={data.ResRegistrationNo || data.FirmNo} />
            <Field label="Type of Respondent" value={data.CompTypeName} />
          </div>
          <hr />
          <div className="row">
            <div className="col-md-6 mb-3">
              <div className="small text-muted">Brief Statement of Facts</div>
              <div style={{ whiteSpace: 'pre-wrap' }}>{data.BriefStatement || '—'}</div>
            </div>
            <div className="col-md-6 mb-3">
              <div className="small text-muted">Particulars of Misconduct</div>
              <div style={{ whiteSpace: 'pre-wrap' }}>{data.ParticularMisconduct || '—'}</div>
            </div>
          </div>
          <div className="alert alert-secondary mb-0">Fee Not Applicable for information records.</div>
        </div>
      </div>

      <div className="card ds-card mb-4">
        <div className="card-header">
          <div className="card-title"><i className="bi bi-paperclip" />Documents</div>
        </div>
        <div className="card-body">
          {!(data.documents || []).length ? (
            <p className="text-muted mb-0">No documents recorded.</p>
          ) : (
            <ul className="mb-0">
              {data.documents.map((doc) => (
                <li key={doc.CompAttachID || doc.DocumentID}>{doc.DocumentID || 'Document'}</li>
              ))}
            </ul>
          )}
        </div>
      </div>

      <div className="card ds-card mb-4">
        <div className="card-header">
          <div className="card-title"><i className="bi bi-clock-history" />Status History</div>
        </div>
        <div className="card-body p-0">
          <table className="table data-table mb-0">
            <thead>
              <tr>
                <th>Date</th>
                <th>Status</th>
                <th>Remarks</th>
                <th>By</th>
                <th>Document</th>
              </tr>
            </thead>
            <tbody>
              {(data.statusHistory || []).map((s) => (
                <tr key={s.CompStatusID}>
                  <td>{formatDate(s.StatusDate)}</td>
                  <td>{statusText(s.StatusName) || '—'}</td>
                  <td>{s.Remarks || '—'}</td>
                  <td>{s.ByUserName || '—'}</td>
                  <td>{s.Attachment ? (
                    <a href={`/documents/${s.Attachment}`} target="_blank" rel="noreferrer" className="doc-chip">
                      <i className="bi bi-file-earmark-pdf me-1" />View PDF
                    </a>
                  ) : '—'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>

      {/* Info SO actions mirror the Complaint Portal workflow, minus Rejoinder. */}
      {activePanels.map((panel) => (
        <InfoWorkflowCard key={panel.title} panel={panel} data={data} onTransition={load} />
      ))}

      {/* Respondent actions for the WS query and additional document request. */}
      {Number(data.StatusID) === 15 && (isRespondent || isAnswerableMember) && (
        <InfoRespondentCard data={data} onRefresh={load} />
      )}
      {Number(data.StatusID) === 51 && adRequest && !adRequest.ViewerSubmitted && adPending && (
        <InfoAdditionalDocumentCard data={data} onRefresh={load} />
      )}

      {canReview && (
        <div className="card ds-card mb-5">
          <div className="card-header">
            <div className="card-title"><i className="bi bi-diagram-3" />Rule 5(4) Clubbing</div>
          </div>
          <div className="card-body">
            <div className="row g-3 align-items-end">
              <div className="col-md-5">
                <label className="form-label small fw-semibold">Club with information</label>
                <select className="form-select" value={clubTarget} onChange={(e) => setClubTarget(e.target.value)}>
                  <option value="">--Select--</option>
                  {candidates.map((c) => (
                    <option key={c.CompID} value={c.CompID}>{c.CompNo}</option>
                  ))}
                </select>
              </div>
              <div className="col-md-2">
                <label className="form-label small fw-semibold">Clause</label>
                <select className="form-select" value={clubRule} onChange={(e) => setClubRule(e.target.value)}>
                  <option value="a">a</option>
                  <option value="b">b</option>
                  <option value="c">c</option>
                </select>
              </div>
              <div className="col-md-5 d-flex gap-2">
                <button
                  type="button"
                  className="btn btn-outline-primary"
                  disabled={busy || !clubTarget}
                  onClick={() => updateStatus(
                    Number(data.StatusID),
                    { clubbedWithCompId: Number(clubTarget), clubRule },
                    `Information clubbed under Rule 5(4)(${clubRule})`
                  )}
                >
                  Link Information
                </button>
                <button
                  type="button"
                  className="btn btn-outline-secondary"
                  disabled={busy || !data.ClubbedWithCompID}
                  onClick={() => updateStatus(
                    Number(data.StatusID),
                    { clubbedWithCompId: null, clubRule: null },
                    'Information unlinked'
                  )}
                >
                  Unlink
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
