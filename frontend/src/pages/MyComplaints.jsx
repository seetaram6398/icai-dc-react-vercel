import { useEffect, useState } from 'react';
import { useSearchParams, useNavigate } from 'react-router-dom';
import api from '../api/client';
import { useAuth } from '../context/AuthContext';
import { statusText } from '../utils/statusText';

function MyComplaints() {
  const [searchParams] = useSearchParams();
  const navigate = useNavigate();
  const { user } = useAuth();
  const [rows, setRows] = useState([]);
  const [loading, setLoading] = useState(true);
  const statusIds = searchParams.get('statusIds') || '';
  const scope = searchParams.get('scope') || '';
  const draftsOnly = searchParams.get('drafts') === '1';
  const complainantOnly = scope === 'complainant';
  const ut = Number(user?.UserType);
  const isFirmUser = Number(user?.IsFirmUser) === 1;
  const isRespondent = ut === 2;
  // Parties can file complaints; respondents additionally see the cases where
  // they are the named respondent or an answerable member. Firm accounts only
  // manage answerable members, so they cannot file complaints.
  const canFileComplaint = !isFirmUser && [1, 2, 3, 4].includes(ut);

  useEffect(() => {
    const params = new URLSearchParams();
    if (statusIds) params.set('statusIds', statusIds);
    params.set('includeDrafts', '1');
    if (draftsOnly) params.set('draftsOnly', '1');
    if (ut !== 14 && (complainantOnly || !isRespondent)) params.set('complainantId', user.UserID);
    else if (isRespondent) params.set('respondentFor', user.Email);
    setLoading(true);
    api
      .get(`/complaints?${params.toString()}`)
      .then((res) => setRows(res.data))
      .catch(() => {})
      .finally(() => setLoading(false));
  }, [statusIds, complainantOnly, draftsOnly, user?.UserID, user?.Email, isRespondent, ut]);

  return (
    <div>
      <div className="d-flex justify-content-between align-items-center mb-3">
        <div>
          <h4 className="mb-0">
            {draftsOnly
              ? 'My Drafts'
              : statusIds === '3' ? 'Complaints with Defect' : isRespondent ? 'My Cases' : 'My Complaints'}
          </h4>
          <small className="text-muted">
            {draftsOnly
              ? 'Saved drafts are not submitted yet. Click Resume to complete and submit.'
              : statusIds === '3'
                ? 'Complaints returned to you for rectification of defects'
                : isFirmUser
                  ? 'Complaints filed against your firm'
                  : isRespondent
                    ? 'Complaints filed by you or where you are the respondent / answerable member'
                    : 'Complaints filed by you. Saved drafts appear here with a Resume button.'}
          </small>
        </div>
        <div className="d-flex gap-2">
          {canFileComplaint && (
            <button className="btn btn-primary" onClick={() => navigate('/file-complaint')}>
              <i className="bi bi-plus-circle me-1"></i>File New Complaint
            </button>
          )}
          <button
            className={`btn ${draftsOnly ? 'btn-outline-secondary' : 'btn-outline-primary'}`}
            onClick={() => navigate(draftsOnly ? '/my-complaints' : '/my-complaints?drafts=1')}
          >
            <i className={`bi ${draftsOnly ? 'bi-list-ul' : 'bi-file-earmark-text'} me-1`}></i>
            {draftsOnly ? 'All Complaints' : 'My Drafts'}
          </button>
        </div>
      </div>

      <div className="card">
        <div className="card-body p-0">
          {loading ? (
            <div className="text-center p-4"><div className="spinner-border text-primary" /></div>
          ) : (
            <table className="table table-hover mb-0">
              <thead>
                <tr>
                  <th>Complaint No</th>
                  <th>Respondent</th>
                  <th>Type</th>
                  <th>Status</th>
                  <th>Entry Date</th>
                  <th className="text-center">Days</th>
                  <th className="text-end">Action</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((c) => {
                  const isDraft = Number(c.IsTemp) === 1;
                  const openHref = isDraft ? `/file-complaint?edit=${c.CompID}&draft=1` : `/complaints/${c.CompID}`;
                  return (
                    <tr key={c.CompID} className="clickable" onClick={() => navigate(openHref)}>
                      <td className="fw-semibold">{c.CompNo}</td>
                      <td>
                        {c.IsFirm ? (c.NameofFirm || c.ResName) : c.ResName}
                        {c.IsFirm && (c.FirmNo || c.ResRegistrationNo) ? ` (${c.FirmNo || c.ResRegistrationNo})` : ''}
                      </td>
                      <td>{c.CompTypeName || '-'}</td>
                      <td>
                        {isDraft
                          ? <span className="badge text-bg-warning">Draft - Not Submitted</span>
                          : <span className="badge text-bg-primary">{statusText(c.StatusName)}</span>}
                      </td>
                      <td>{c.EntryDate ? new Date(c.EntryDate).toLocaleDateString() : '-'}</td>
                      <td className="text-center">
                        <span className={`badge ${Number(c.DaysSinceEntry) > 30 ? 'text-bg-danger' : 'text-bg-success'}`}>
                          {c.DaysSinceEntry}d
                        </span>
                      </td>
                      <td className="text-end" onClick={(e) => e.stopPropagation()}>
                        <button
                          className={`btn btn-sm ${isDraft ? 'btn-warning' : 'btn-outline-primary'}`}
                          onClick={() => navigate(openHref)}
                        >
                          {isDraft
                            ? <><i className="bi bi-pencil-square me-1"></i>Resume</>
                            : <><i className="bi bi-eye me-1"></i>View</>}
                        </button>
                      </td>
                    </tr>
                  );
                })}
                {rows.length === 0 && (
                  <tr>
                    <td colSpan="7" className="text-center text-muted py-4">
                      <i className="bi bi-inbox d-block mb-2" style={{ fontSize: '2rem' }} />
                      {draftsOnly ? 'No saved drafts' : isRespondent ? 'No complaints or cases yet' : 'No complaints filed yet'}
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          )}
        </div>
      </div>
    </div>
  );
}

export default MyComplaints;
