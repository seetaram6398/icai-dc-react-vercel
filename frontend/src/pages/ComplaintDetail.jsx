import { useEffect, useRef, useState } from 'react';
import { useParams, useNavigate } from 'react-router-dom';
import api from '../api/client';
import { uploadFile } from '../api/upload';
import { useAuth } from '../context/AuthContext';
import ScrutinySheetForm from '../components/ScrutinySheetForm';
import RichEditor from '../components/RichEditor';
import CommunicationEditor from '../components/CommunicationEditor';
import { statusText } from '../utils/statusText';
import { sanitizeHtml } from '../utils/sanitize';
import { usePopups } from '../components/Popup';
import {
  RULE_54, RULE_54_PROVISO, RULE_6_TEXT, RULE_6_PROVISO,
  hasPrimaFacie, canWithdraw, rule6ReturnStatus, deriveRule54,
  rule54ClauseFor, rule54TextFor,
} from '../utils/rule54';
import { regionForState } from '../utils/region';

function badgeTone(name) {
  const n = (name || '').toLowerCase();
  if (n.includes('dispose') || n.includes('closed') || n.includes('punish')) return 'badge-soft-success';
  if (n.includes('expired') || n.includes('adjourn')) return 'badge-soft-warning';
  if (n.includes('non-actionable') || n.includes('clos')) return 'badge-soft-neutral';
  return 'badge-soft-primary';
}

function fileIcon(url = '') {
  const ext = (url.split('.').pop() || '').toLowerCase();
  if (['jpg', 'jpeg', 'png', 'gif', 'webp'].includes(ext)) return 'bi-file-image';
  if (['pdf'].includes(ext)) return 'bi-file-earmark-pdf';
  if (['mp4', 'mov', 'avi', 'webm'].includes(ext)) return 'bi-film';
  if (['mp3', 'wav', 'm4a'].includes(ext)) return 'bi-music-note';
  return 'bi-file-earmark';
}

function fmtDate(v) {
  return v ? new Date(v).toLocaleDateString(undefined, { day: '2-digit', month: 'short', year: 'numeric' }) : '—';
}

function fmtMoney(v) {
  return v != null && v !== '' ? `₹ ${Number(v).toLocaleString('en-IN')}` : '—';
}

function daysSince(v) {
  if (!v) return null;
  return Math.max(0, Math.floor((Date.now() - new Date(v).getTime()) / 86400000));
}

const DEFECT_COLUMN_OPTIONS = [
  'Column 1 of Form I',
  'Column 1 of Form I and verification part',
  'Column 2 of Form I',
  'Column 3 of Form I',
  'Column 4 of Form I',
  'Column 5 of Form I',
  'Column 6 of Form I',
  'Column 7 of Form I',
  'verification part',
  'Signature portion (above & below verification)',
];

function escapeHtml(value) {
  return String(value == null ? '' : value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function buildDefectCommunicationHtml(codes, catalog, customDefects) {
  const byCode = new Map((catalog || []).map((defect) => [String(defect.code), defect]));
  const selected = [
    ...(codes || []).map((code) => byCode.get(String(code))).filter(Boolean),
    ...(customDefects || []),
  ];
  return selected
    .map((defect, index) => {
      const column = String(defect.relevantColumn || '').trim();
      const communication = String(defect.communication || '').trim() ||
        (defect.code === 'OTHER'
          ? `The following defect has been observed: ${defect.label} You are requested to rectify the said defect and resubmit the complaint.`
          : 'Please submit the required information/document for the above defect.');
      return [
        '<p>',
        `<strong>${index + 1}. ${escapeHtml(defect.label)}</strong>`,
        column ? `<br/><em>Relevant column: ${escapeHtml(column)}</em>` : '',
        '<br/>',
        escapeHtml(communication).replace(/\n/g, '<br/>'),
        '</p>',
      ].join('');
    })
    .join('');
}

// CKEditor rewrites the HTML we push into it (<br/> becomes <br>, entities are
// re-encoded, etc.). Compare the visible text instead of raw markup so that the
// auto-filled communication is still recognised as ours on the next selection.
function communicationSignature(html) {
  return String(html || '')
    .replace(/<br\s*\/?>/gi, ' ')
    .replace(/<\/(p|div|li)>/gi, ' ')
    .replace(/<[^>]*>/g, '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/g, "'")
    .replace(/\s+/g, ' ')
    .trim();
}

// Default body of the final communication letter. The "From" block and the
// closing block are added by the CommunicationEditor itself.
function buildCommunicationBody({ compNo, resName, clubbedWithCompNo, entryDate }) {
  const date = entryDate
    ? new Date(entryDate).toLocaleDateString('en-GB', { day: '2-digit', month: '2-digit', year: 'numeric' })
    : '—';
  const lines = [
    '<p>Sir/Madam,</p>',
    `<p>With reference to the complaint bearing No. <strong>${escapeHtml(compNo)}</strong> dated ${date} filed against ${escapeHtml(resName || 'the Respondent')}, it is informed that the complaint has been dealt with by the Disciplinary Directorate of the Institute of Chartered Accountants of India.</p>`,
  ];
  if (clubbedWithCompNo) {
    lines.push(
      `<p>In terms of Rule 5(4) of the Disciplinary Regulations, the said complaint has been clubbed with complaint No. <strong>${escapeHtml(clubbedWithCompNo)}</strong>. The fact of clubbing is conveyed to the first complainant, the new complainant and the respondent respectively. Provided that only the first complainant shall be the complainant for the purposes of the investigation under these rules.</p>`
    );
  }
  lines.push('<p>This letter is issued as the final communication in the matter.</p>');
  return lines.join('');
}

// Pre-filled body of the Officer's examination note (status 53). The From / To
// and closing blocks are added and locked by the CommunicationEditor.
function buildOfficerReviewBody({ compNo, ResName, ComplainantName, CompTypeName, EntryDate }) {
  const date = EntryDate
    ? new Date(EntryDate).toLocaleDateString('en-GB', { day: '2-digit', month: '2-digit', year: 'numeric' })
    : '—';
  return [
    '<p><strong>Subject:</strong> Complaint No. ',
    `<strong>${escapeHtml(compNo)}</strong> dated ${date} - ${escapeHtml(CompTypeName || 'Complaint')} filed by `,
    `${escapeHtml(ComplainantName || 'the Complainant')} against ${escapeHtml(ResName || 'the Respondent')}.</p>`,
    '<p>The rejoinder filed by the complainant and the complaint documents have been examined. ',
    'The case is forwarded to the Reporting Officer for further examination, with the following observations:</p>',
  ].join('');
}

// Pre-filled body of the Officer's draft PFO note (status 27/28/70).
function buildPfoBody({ compNo, ResName, ComplainantName, CompTypeName, EntryDate }) {
  const date = EntryDate
    ? new Date(EntryDate).toLocaleDateString('en-GB', { day: '2-digit', month: '2-digit', year: 'numeric' })
    : '—';
  return [
    '<p><strong>Subject:</strong> Draft Preliminary Fact Finding Report (PFO) in Complaint No. ',
    `<strong>${escapeHtml(compNo)}</strong> dated ${date} - ${escapeHtml(CompTypeName || 'Complaint')} filed by `,
    `${escapeHtml(ComplainantName || 'the Complainant')} against ${escapeHtml(ResName || 'the Respondent')}.</p>`,
    '<p>The draft Preliminary Fact Finding Report (PFO) in the above matter is forwarded herewith for your review. ',
    'The observations and findings recorded in the draft report may kindly be examined:</p>',
  ].join('');
}

const PAY_MODE_LABELS = { 3: 'Net Banking', 4: 'DD' };
// Designation shown in the "From" block of a communication letter.
const DESIGNATIONS = {
  1: 'Administrator, Disciplinary Directorate, ICAI',
  4: 'Director Discipline, Disciplinary Directorate, ICAI',
  5: 'Scrutiny Officer, Disciplinary Directorate, ICAI',
  6: 'Board of Discipline, Disciplinary Directorate, ICAI',
  7: 'Officer, Disciplinary Directorate, ICAI',
  8: 'Regulator, Disciplinary Directorate, ICAI',
  10: 'Reporting Officer, Disciplinary Directorate, ICAI',
  11: 'Chief Accounting Examiner, Disciplinary Directorate, ICAI',
  13: 'Vetting Officer, Disciplinary Directorate, ICAI',
  14: 'Sub SO, Disciplinary Directorate, ICAI',
};

function DetailRow({ label, value }) {
  return (
    <>
      <dt className="col-sm-4">{label}</dt>
      <dd className="col-sm-8">{value ?? '—'}</dd>
    </>
  );
}

function Section({ icon, title, right, children }) {
  return (
    <div className="card ds-card mb-4">
      <div className="card-header">
        <div className="card-title">
          <i className={`bi ${icon}`} />
          {title}
        </div>
        {right}
      </div>
      <div className="card-body">{children}</div>
    </div>
  );
}

const USER_KIND_LABELS = { so: 'SO Member', vo: 'Vetting Officer', officer: 'Officer', ro: 'Reporting Officer', bod: 'BOD Member' };

const WORKFLOW_PANELS = [
  {
    roles: [5],
    statuses: [50],
    icon: 'bi-envelope-paper',
    title: 'Seek Written Statement from the Respondent',
    caption: 'After the DD agrees to the Registration recommendation, send the query to the Respondent to obtain their written statement.',
    controls: [
      { label: 'Send Query to take Written Statement from the Respondent', statusId: 15, attach: true },
    ],
  },
  {
    roles: [5],
    statuses: [16],
    icon: 'bi-file-earmark-text',
    title: 'Written Statement Submitted by the Respondent',
    caption: 'The respondent has submitted the written statement. Seek a rejoinder from the complainant.',
    controls: [
      { label: 'Call for Rejoinder', statusId: 22 },
    ],
  },
  {
    roles: [5],
    statuses: [23],
    icon: 'bi-reply-fill',
    title: 'Rejoinder Submitted by the Complainant',
    caption: 'The complainant has replied to the written statement. Select the Vetting Officer to examine the rejoinder and assign an examining officer.',
    controls: [{ label: 'Select Vetting Officer for Examination', statusId: 133, user: 'vo' }],
  },
  {
    roles: [13],
    statuses: [133],
    icon: 'bi-clipboard-check',
    title: 'Assigned to Vetting Officer for Examination',
    caption: 'Review the rejoinder and complaint documents, then assign an examining officer (UserType 7).',
    controls: [{ label: 'Assign Examining Officer', statusId: 53, user: 'officer' }],
  },
  {
    roles: [5],
    statuses: [17],
    icon: 'bi-briefcase',
    title: 'Recommendation to Director Discipline',
    caption: 'Send the complaint forward to the Board of Discipline, or recommend closure.',
    controls: [
      { label: 'Send to Board of Discipline', statusId: 18, user: 'bod' },
      { label: 'Close Recommendation to Board of Discipline', statusId: 10 },
    ],
  },
  {
    roles: [5],
    statuses: [59],
    icon: 'bi-clipboard-check',
    title: 'Assigned to SO After Additional Documents',
    caption: 'The Complainant has furnished the additional document. Assign an officer (UserType 7) to draft the Preliminary Fact Finding Report (PFO).',
    controls: [{ label: 'Assign To Officer for Drafting PFO', statusId: 27, user: 'officer' }],
  },
  {
    roles: [5],
    statuses: [62],
    icon: 'bi-hourglass-split',
    title: 'Pending for Formation of PFO',
    caption: 'Assign an officer to draft the Preliminary Fact Finding Report (PFO).',
    controls: [{ label: 'Assign To Officer', statusId: 27, user: 'officer' }],
  },
  {
    roles: [7],
    statuses: [53],
    icon: 'bi-search',
    title: 'Complaint under Examination',
    caption: 'Examine the rejoinder and the complaint documents. Select whether an additional document is required from the complainant, then assign the case to the Reporting Officer.',
    communication: true,
    toName: 'The Reporting Officer',
    toDesignation: 'Disciplinary Directorate, ICAI',
    bodyTemplate: buildOfficerReviewBody,
    controls: [
      { label: 'Additional Document Required (Yes)', statusId: 54, user: 'ro', attach: true, commonField: 'Additional Document Required' },
      { label: 'Additional Document Not Required (No)', statusId: 54, user: 'ro', commonField: 'Additional Document Not Required' },
    ],
  },
  {
    roles: [7],
    statuses: [27, 28, 70],
    icon: 'bi-file-earmark-richtext',
    title: 'Draft Preliminary Fact Finding Report (PFO)',
    caption: 'Upload the draft PFO. Send it to the Reporting Officer for review.',
    communication: true,
    toName: 'The Reporting Officer',
    toDesignation: 'Disciplinary Directorate, ICAI',
    bodyTemplate: buildPfoBody,
    controls: [
      { label: 'Upload PFO and Send to Reporting Officer', statusId: 49, user: 'ro', attach: true },
    ],
  },
  {
    roles: [10],
    statuses: [54],
    icon: 'bi-clipboard-data',
    title: 'Recommend Additional Document - Review by RO',
    caption: 'Recommend the additional document required from the Complainant to the DD, or send it back to the Officer.',
    controls: [
      { label: 'Agree', statusId: 55 },
      { label: 'Disagree', statusId: 53, commonField: 'Review for Additional Document' },
    ],
  },
  {
    roles: [4],
    statuses: [55],
    icon: 'bi-patch-check',
    title: 'Approval of Additional Document Required from the Complainant',
    caption: 'The Reporting Officer has recommended that an additional document be called for from the Complainant. Approve it and send it to the SO to obtain the document.',
    controls: [
      { label: 'Agree - Send to SO to call for Additional Document', statusId: 56, user: 'so' },
      { label: 'Disagree - Send back to the Reporting Officer', statusId: 54, commonField: 'Review for Additional Document' },
    ],
  },
  {
    roles: [10],
    statuses: [57],
    icon: 'bi-inboxes',
    title: 'Review of Additional Document by RO',
    caption: 'Accept the additional document submitted by the Complainant, or send it back to the Officer.',
    controls: [
      { label: 'Agree', statusId: 58 },
      { label: 'Disagree', statusId: 53 },
    ],
  },
  {
    roles: [10],
    statuses: [49],
    icon: 'bi-clipboard-check',
    title: 'Draft PFO Submitted to Reporting Officer',
    caption: 'Forward the draft PFO to the Director Discipline, or resend for modification.',
    controls: [
      { label: 'Send PFO to Director Discpline', statusId: 24 },
      { label: 'Resend for Modification', statusId: 27, user: 'officer' },
    ],
  },
  {
    roles: [4],
    statuses: [18],
    icon: 'bi-bank',
    title: 'Placed before Board of Discipline',
    caption: 'Mark your decision before the Board of Discipline.',
    controls: [
      { label: 'Mark Decision As Agree', statusId: 19 },
      { label: 'Mark Decision As Disagree', statusId: 20 },
    ],
  },
  {
    roles: [4],
    statuses: [31],
    icon: 'bi-patch-check',
    title: 'Send for Approval to Director Discipline',
    caption: 'Approve the recommendation, or reject it back to the SO.',
    controls: [
      { label: 'Approved - Send to SO', statusId: 50, user: 'so' },
      { label: 'Rejected - Send Back to SO', statusId: 59 },
    ],
  },
  {
    roles: [4],
    statuses: [10],
    icon: 'bi-x-circle',
    title: 'Close Recommendation to Director Discipline',
    caption: 'Forward the closure recommendation to the BOD, or ask for modification.',
    controls: [
      { label: 'Close Recommendation to BOD', statusId: 11, user: 'bod' },
      { label: 'Modification Required', statusId: 59 },
    ],
  },
  {
    roles: [6],
    statuses: [11],
    icon: 'bi-shield-check',
    title: 'Closure Recommendation with the Board of Discipline',
    caption: 'Accept or reject the closure recommendation. The decision is communicated to the Complainant.',
    controls: [
      { label: 'Accept Closure', statusId: 13, decisionValue: 'ACCEPTED' },
      { label: 'Reject Closure', statusId: 13, decisionValue: 'REJECTED' },
    ],
  },
  {
    roles: [6],
    statuses: [7],
    icon: 'bi-check-square',
    title: 'Faulty + BOD Decision Communicated to DD',
    caption: 'Decide the closure matter referred by the DD.',
    controls: [
      { label: 'Closed', statusId: 9 },
      { label: 'Proceed Further', statusId: 15 },
      { label: 'Close the Case', statusId: 14 },
      { label: 'Assign To SO', statusId: 8, user: 'so' },
    ],
  },
  // Rule 5(4)(b): the Director brings the new complaint before the Board of
  // Discipline / Committee, which clubs it, closes it, or sends it back to the
  // Director to deal with it as a separate complaint.
  {
    roles: [6, 8],
    statuses: [125],
    icon: 'bi-diagram-3',
    title: 'Rule 5(4)(b) - Decision of the Board of Discipline / Committee',
    caption:
      'The Director has placed a new complaint with substantially the same subject matter as a previous complaint before this forum. Club it with the previous complaint, close it, or ask the Director to deal with it as a separate complaint.',
    controls: [
      { label: 'Club with the previous complaint - Rule 5(4)(b)', statusId: 66, user: 'so', commonField: 'Rule 5(4)(b)' },
      { label: 'Close this complaint - Rule 5(4)(b)', statusId: 13, user: 'so', commonField: 'Rule 5(4)(b)' },
      { label: 'Ask the Director to deal with it as a separate complaint - Rule 5(4)(b)', statusId: 5, clearClubbing: true },
    ],
  },
  // Rule 5(4)(c): orders already passed on the previous complaint - the
  // Director presents the new complaint before the Board of Discipline for
  // its closure.
  {
    roles: [6],
    statuses: [126],
    icon: 'bi-x-octagon',
    title: 'Rule 5(4)(c) - Closure before the Board of Discipline',
    caption:
      'Orders have already been passed by the Board of Discipline or the Committee on the previous complaint, and the Director has presented this new complaint for its closure.',
    controls: [
      { label: 'Close this complaint - Rule 5(4)(c)', statusId: 13, user: 'so', commonField: 'Rule 5(4)(c)' },
      { label: 'Not agreed - return it to the Director to deal with as a separate complaint', statusId: 5, clearClubbing: true },
    ],
  },
  // SO conveys a closure decision (status 11/13) to the complainant.
  {
    roles: [5],
    statuses: [13],
    icon: 'bi-envelope-paper',
    title: 'Communicate Closure Decision',
    caption: 'Attach the letter conveying the closure decision to the Complainant.',
    controls: [{ label: 'Communicate Closure to the Complainant', statusId: 14, attach: true }],
  },
  // Rule 6: the Board of Discipline permits or declines the withdrawal.
  {
    roles: [6],
    statuses: [128],
    icon: 'bi-box-arrow-right',
    title: 'Withdrawal placed before the Board of Discipline',
    caption:
      "The Director has placed the complainant's letter of withdrawal before the Board of Discipline. Permit the withdrawal if the circumstances so warrant, or decline it and continue the complaint.",
    controls: [
      { label: 'Permit the withdrawal of the complaint', statusId: 130, decisionValue: 'WITHDRAWAL_PERMITTED' },
      { label: 'Decline the withdrawal - continue the complaint', statusId: 'RETURN_TO_PREV', decisionValue: 'WITHDRAWAL_DECLINED' },
    ],
  },
  // Rule 6: the Committee permits or declines the withdrawal.
  {
    roles: [6, 8],
    statuses: [129],
    icon: 'bi-people',
    title: 'Withdrawal placed before the Committee',
    caption:
      "The Director has placed the complainant's letter of withdrawal before the Committee. Permit the withdrawal if the circumstances so warrant, or decline it and continue the complaint.",
    controls: [
      { label: 'Permit the withdrawal of the complaint', statusId: 130, decisionValue: 'WITHDRAWAL_PERMITTED' },
      { label: 'Decline the withdrawal - continue the complaint', statusId: 'RETURN_TO_PREV', decisionValue: 'WITHDRAWAL_DECLINED' },
    ],
  },
];

function RoleActionCard({ panel, members, onTransition, complaint, currentUser }) {
  const popup = usePopups();
  const [choice, setChoice] = useState('');
  const [userId, setUserId] = useState('');
  const [remarks, setRemarks] = useState('');
  const [bodyText, setBodyText] = useState('');
  const [file, setFile] = useState(null);
  const [busy, setBusy] = useState(false);

  const choiceConf = panel.controls.find((c) => c.label === choice) || null;
  const needUser = choiceConf?.user || null;
  const userList = needUser ? members[needUser] || [] : [];
  const useCommunication = !!panel.communication;
  const defaultBody = useCommunication && panel.bodyTemplate && complaint ? panel.bodyTemplate(complaint) : '';
  const selectedMember = needUser && userId ? userList.find((m) => String(m.value) === String(userId)) : null;
  const toName = selectedMember?.label || panel.toName || '';

  // The communication body is pre-filled, so never block the action just
  // because the editor has not reported the prefilled text yet.
  useEffect(() => {
    if (useCommunication) setBodyText((prev) => prev || defaultBody);
  }, [useCommunication, defaultBody]);

  const submit = async (e) => {
    e.preventDefault();
    if (!choice) {
      popup.warning('Please select one of the option.');
      return;
    }
    if (needUser && !userId) {
      popup.warning(`Please select ${USER_KIND_LABELS[needUser] || 'a member'}.`);
      return;
    }
    if (useCommunication && !(bodyText.trim() || defaultBody.trim())) {
      popup.warning('Please enter the communication.');
      return;
    }
    if (choiceConf.attach && !file) {
      popup.warning('Please upload documents.');
      return;
    }
    if (file) {
      const ext = file.name.split('.').pop().toLowerCase();
      if (ext !== 'pdf') {
        popup.warning('Only .pdf file format supported.');
        return;
      }
      if (file.size > 20 * 1024 * 1024) {
        popup.warning('Total File Size should be less than 20 MB.');
        return;
      }
    }
    setBusy(true);
    try {
      await onTransition({
        statusId: choiceConf.statusId,
        userToId: needUser ? Number(userId) : null,
        remarks: remarks.trim() || null,
        file,
        commonField: choiceConf.commonField,
        decisionValue: choiceConf.decisionValue,
        // Rule 5(4)(b)/(c): "deal with it as a separate complaint" drops the
        // link to the previous complaint.
        clubbedWithCompId: choiceConf.clearClubbing ? null : undefined,
      });
      popup.success('Action taken successfully...');
      setChoice('');
      setUserId('');
      setRemarks('');
      setBodyText('');
      setFile(null);
    } catch (ex) {
      popup.error(ex?.response?.data?.error || 'Failed to take action. Please try again.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="card ds-card mb-4">
      <div className="card-header">
        <div className="card-title">
          <i className={`bi ${panel.icon}`} />
          {panel.title}
        </div>
      </div>
      <div className="card-body">
        {panel.caption && <p className="small text-muted mb-3">{panel.caption}</p>}
        <form onSubmit={submit}>
          <div className="mb-3">
            <label className="form-label small fw-semibold">Please select one of the option</label>
            <div className="radio-card-list mt-2">
              {panel.controls.map((ctrl) => (
                <label className="radio-card" key={ctrl.label}>
                  <input
                    className="form-check-input"
                    type="radio"
                    name={`wf_${panel.title}`}
                    id={`wf_${panel.title}_${ctrl.label}`}
                    value={ctrl.label}
                    checked={choice === ctrl.label}
                    onChange={(e) => {
                      setChoice(e.target.value);
                      setUserId('');
                    }}
                  />
                  <span className="radio-card-label">{ctrl.label}</span>
                </label>
              ))}
            </div>
          </div>
          {needUser && (
            <div className="mb-3">
              <label className="form-label small fw-semibold">Select {USER_KIND_LABELS[needUser]}</label>
              <select className="form-select" value={userId} onChange={(e) => setUserId(e.target.value)} required>
                <option value="">--Select {USER_KIND_LABELS[needUser]}--</option>
                {userList.map((m) => (
                  <option key={m.value} value={m.value}>{m.label}</option>
                ))}
              </select>
            </div>
          )}
          {choiceConf?.attach && (
            <div className="mb-3">
              <label className="form-label small fw-semibold">Attachment (PDF, max 20 MB)</label>
              <input
                type="file"
                className="form-control"
                accept=".pdf"
                onChange={(e) => setFile(e.target.files[0] || null)}
              />
            </div>
          )}
          {useCommunication ? (
            <div className="mb-3">
              <label className="form-label small fw-semibold">
                Communication <span className="text-danger">*</span>{' '}
                <span className="text-muted fw-normal">
                  (From / To are auto filled and locked - only the middle can be changed)
                </span>
              </label>
              <CommunicationEditor
                fromName={currentUser?.NameOfTheUser || ''}
                fromDesignation={DESIGNATIONS[Number(currentUser?.UserType)] || 'Disciplinary Directorate, ICAI'}
                fromEmail={currentUser?.Email || currentUser?.EmailID || ''}
                toName={toName}
                toDesignation={panel.toDesignation}
                body={defaultBody}
                onChange={setRemarks}
                onBodyChange={setBodyText}
                required
              />
            </div>
          ) : (
            <div className="mb-3">
              <label className="form-label small fw-semibold">Remarks <span className="text-danger">*</span></label>
              <RichEditor value={remarks} onChange={setRemarks} required />
            </div>
          )}
          <button type="submit" className="btn btn-primary w-100" disabled={busy}>
            {busy && <span className="spinner-border spinner-border-sm me-1" role="status" aria-hidden="true" />}
            <i className="bi bi-send me-1" />Submit
          </button>
        </form>
      </div>
    </div>
  );
}

const INIT_MEMBER = {
  memName: '',
  memRegistrationNo: '',
  memCountryCode: '91',
  memMobileNo: '',
  memSTDCode: '',
  memLandlineNo: '',
  memProAddress: '',
  memCommAddress: '',
  memProState: '',
  memProCity: '',
  memCommStateId: '',
  memCommCityId: '',
  memProRegion: '',
  memCommRegion: '',
  memEmailID: '',
};

// Respondent's reply to the SO's "Written Statement sought" query (Status 15).
// Mirrors ViewDetailedComplaint.aspx (WSDiv / AnsDiv) + AnswerableMembers.aspx:
//   - Individual respondents file the Written Statement (Status 16) or an
//     Application under Rule 12 (Status 63) directly.
//   - Firm respondents first add the members answerable for the complaint, then
//     each answerable member files their Written Statement; the case travels to
//     Status 16 only after every answerable member has filed.
// Both replies are routed back to the SO who sought the statement.
function RespondentStatementCard({ compId, c, onRefresh, isAnswerableMember, alreadySubmitted }) {
  const popup = usePopups();
  const [mapOpen, setMapOpen] = useState(false);
  const [states, setStates] = useState([]);
  const [cities, setCities] = useState([]);
  const [lookupNo, setLookupNo] = useState('');
  const [lookupDob, setLookupDob] = useState('');
  const [lookupBusy, setLookupBusy] = useState(false);
  const [member, setMember] = useState(INIT_MEMBER);
  const [ansBusy, setAnsBusy] = useState(false);
  const [choice, setChoice] = useState('');
  const [respFile, setRespFile] = useState(null);
  const [respRemarks, setRespRemarks] = useState('');
  const [respBusy, setRespBusy] = useState(false);
  const [firmMemberOptions, setFirmMemberOptions] = useState([]);
  const [pickedFirmMember, setPickedFirmMember] = useState('');
  const [assignBusy, setAssignBusy] = useState(false);

  const isFirm = Number(c.IsFirm) === 1;
  const answerable = c.answerable || [];
  const answerableWithEmail = answerable.filter((m) => m.MemEmailID && String(m.MemEmailID).trim());
  const hasAnswerableLogins = answerableWithEmail.length > 0;
  // In a firm complaint every answerable member acts as the respondent and
  // files their own written statement. The firm itself only adds / assigns
  // answerable members and cannot submit the statement on their behalf.
  const canFile = !alreadySubmitted && (!isFirm || !!isAnswerableMember);
  const waitingForMembers = isFirm && hasAnswerableLogins && !isAnswerableMember;
  const queryLetters = (c.statusHistory || []).filter((h) => Number(h.StatusID) === 15 && h.Attachment);

  useEffect(() => {
    if (!isFirm || isAnswerableMember) return;
    api
      .get(`/complaints/${compId}/answerable-options`)
      .then((res) => setFirmMemberOptions(res.data || []))
      .catch(() => setFirmMemberOptions([]));
  }, [compId, isFirm, isAnswerableMember, answerable.length]);

  const availableFirmMembers = firmMemberOptions.filter((m) => {
    const reg = String(m.MemRegistrationNo || '').trim();
    const email = String(m.MemEmailID || '').trim().toLowerCase();
    return !answerable.some(
      (a) =>
        (reg && String(a.MemRegistrationNo || '').trim() === reg) ||
        (email && String(a.MemEmailID || '').trim().toLowerCase() === email)
    );
  });

  const patchMember = (updates) => setMember((m) => ({ ...m, ...updates }));

  useEffect(() => {
    api.get('/masters/3').then((res) => setStates(res.data || [])).catch(() => {});
  }, []);

  useEffect(() => {
    if (member.memCommStateId) {
      api
        .get(`/masters/7?option1=${member.memCommStateId}`)
        .then((res) => setCities(res.data || []))
        .catch(() => setCities([]));
    } else {
      setCities([]);
    }
  }, [member.memCommStateId]);

  const lookupMemberDetails = async () => {
    if (!lookupNo.trim()) {
      popup.warning('Please enter the Membership No.');
      return;
    }
    if (!/^\d+$/.test(lookupNo.trim())) {
      popup.warning('Please enter a valid Membership No.');
      return;
    }
    setLookupBusy(true);
    try {
      const rec = await api.post('/auth/member-lookup', {
        membershipNo: lookupNo.trim(),
        dob: lookupDob || undefined,
      });
      const st =
        (rec.professionalState &&
          states.find(
            (s) =>
              s.label === String(rec.professionalState).trim().toUpperCase() ||
              String(rec.professionalState).trim().toUpperCase().includes(s.label) ||
              s.label.includes(String(rec.professionalState).trim().toUpperCase())
          )) ||
        null;
      const region = regionForState(st?.label, st?.Region);
      patchMember({
        memRegistrationNo: lookupNo.trim(),
        memName: rec.name || '',
        memEmailID: rec.email || '',
        memMobileNo: rec.mobile || '',
        memProAddress: rec.professionalAddress || '',
        memProState: rec.professionalState || '',
        memProCity: rec.city || '',
        memProRegion: region,
        memCommRegion: member.memCommRegion || region,
        memCommStateId: st ? String(st.value) : member.memCommStateId,
      });
      if (!rec.name) popup.warning('Member details not found.');
    } catch (ex) {
      popup.error(ex?.response?.data?.error || 'Unable to fetch member details. Please try again.');
    } finally {
      setLookupBusy(false);
    }
  };

  const saveAnswerable = async (e) => {
    e.preventDefault();
    if (!member.memName.trim()) {
      popup.warning('Please enter Member Name.');
      return;
    }
    if (!member.memRegistrationNo.trim()) {
      popup.warning('Please enter Member Registration No.');
      return;
    }
    if (!/^\d+$/.test(member.memRegistrationNo.trim())) {
      popup.warning('Please enter a valid Answerable Membership No.');
      return;
    }
    if (!String(member.memEmailID || '').trim()) {
      popup.warning('Please enter Email ID.');
      return;
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(member.memEmailID).trim())) {
      popup.warning('Please enter a valid Email ID.');
      return;
    }
    if (!member.memProAddress.trim()) {
      popup.warning('Please enter Professional Address.');
      return;
    }
    if (!member.memCommAddress.trim()) {
      popup.warning('Please enter Communication Address.');
      return;
    }
    if (!String(member.memProState).trim()) {
      popup.warning('Professional State is required. Please get the member details.');
      return;
    }
    if (!String(member.memProCity).trim()) {
      popup.warning('Professional City is required. Please get the member details.');
      return;
    }
    if (!member.memProRegion) {
      popup.warning('Professional Region is required.');
      return;
    }
    if (!member.memCommStateId) {
      popup.warning('Please Select Communication State.');
      return;
    }
    if (!member.memCommCityId) {
      popup.warning('Please Select Communication City.');
      return;
    }
    if (!member.memCommRegion) {
      popup.warning('Communication Region is required.');
      return;
    }
    setAnsBusy(true);
    try {
      await api.post(`/complaints/${id}/answerable`, {
        ...member,
      });
      popup.success('Answerable member added successfully');
      setMapOpen(false);
      setMember(INIT_MEMBER);
      setLookupNo('');
      setLookupDob('');
      onRefresh();
    } catch (ex) {
      popup.error(ex?.response?.data?.error || 'Failed to add answerable member.');
    } finally {
      setAnsBusy(false);
    }
  };

  const assignExistingMember = async () => {
    const picked = firmMemberOptions.find((m) => String(m.AMemID) === String(pickedFirmMember));
    if (!picked) {
      popup.warning('Please select an answerable member.');
      return;
    }
    setAssignBusy(true);
    try {
      await api.post(`/complaints/${compId}/answerable`, {
        memName: picked.MemName,
        memRegistrationNo: picked.MemRegistrationNo,
        memCountryCode: picked.MemCountryCode || '91',
        memMobileNo: picked.MemMobileNo,
        memSTDCode: picked.MemSTDCode,
        memLandlineNo: picked.MemLandlineNo,
        memProAddress: picked.MemProAddress,
        memCommAddress: picked.MemCommAddress,
        memProState: picked.MemStateName,
        memProCity: picked.MemCityName,
        memCommStateId: picked.MemCommStateID,
        memCommCityId: picked.MemCommCityID,
        memProRegion: picked.MemProRegion,
        memCommRegion: picked.MemCommRegion,
        memEmailID: picked.MemEmailID,
      });
      popup.success('Answerable member assigned to this case.');
      setPickedFirmMember('');
      onRefresh();
    } catch (ex) {
      popup.error(ex?.response?.data?.error || 'Failed to assign the member.');
    } finally {
      setAssignBusy(false);
    }
  };

  const deleteAnswerable = async (m) => {
    if (!window.confirm(`Remove ${m.MemName} from the answerable members?`)) return;
    try {
      await api.delete(`/complaints/${compId}/answerable/${m.AMemID}`);
      onRefresh();
    } catch (ex) {
      popup.error(ex?.response?.data?.error || 'Failed to remove the member.');
    }
  };

  const setSeniorAnswerable = async (m) => {
    if (Number(m.IsSenior) === 1) return;
    try {
      await api.put(`/complaints/${compId}/answerable/${m.AMemID}/senior`, { senior: 1 });
      onRefresh();
    } catch (ex) {
      popup.error(ex?.response?.data?.error || 'Failed to mark as signatory.');
    }
  };

  const submitResponse = async (e) => {
    e.preventDefault();
    if (choice === '') {
      popup.warning('Please select one of the option.');
      return;
    }
    if (!respRemarks.trim()) {
      popup.warning('Please enter remarks.');
      return;
    }
    if (!respFile) {
      popup.warning('Please upload the document.');
      return;
    }
    const ext = respFile.name.split('.').pop().toLowerCase();
    if (ext !== 'pdf') {
      popup.warning('Only .pdf file format supported.');
      return;
    }
    if (respFile.size > 20 * 1024 * 1024) {
      popup.warning('Total File Size should be less than 20 MB.');
      return;
    }
    setRespBusy(true);
    try {
      const up = await uploadFile(respFile, 'respondent');
      const res = await api.post(`/complaints/${compId}/respondent-response`, {
        kind: choice,
        remarks: respRemarks.trim(),
        attachment: up.path || up.filename || null,
      });
      popup.success(res.data.message || 'Action taken successfully.');
      setChoice('');
      setRespRemarks('');
      setRespFile(null);
      onRefresh();
    } catch (ex) {
      popup.error(ex?.response?.data?.error || 'Failed to submit. Please try again.');
    } finally {
      setRespBusy(false);
    }
  };

  return (
    <div className="card ds-card mb-4">
      <div className="card-header">
        <div className="card-title">
          <i className="bi bi-envelope-paper" />
          Written Statement / Rule 12
        </div>
      </div>
      <div className="card-body">
        <p className="small text-muted mb-3">
          The SO has sought your written statement. Submit your written statement, or file an application under
          Rule 12 of the scheme, along with the supporting document.
        </p>
        {queryLetters.length > 0 && (
          <div className="mb-3">
            <div className="small fw-semibold mb-2">
              <i className="bi bi-file-earmark-pdf me-1" />
              Query letter issued with this written-statement request
            </div>
            {queryLetters.map((h, i) => (
              <div className="d-flex flex-wrap gap-2 align-items-center" key={`ql-${h.CompStatusID || i}`}>
                <span className="small text-muted rich-remark" dangerouslySetInnerHTML={{ __html: sanitizeHtml(h.Remarks) || 'Query letter' }} />
                <a
                  className="btn btn-sm btn-outline-primary"
                  href={`/documents/${h.Attachment}`}
                  target="_blank"
                  rel="noreferrer"
                >
                  <i className="bi bi-eye me-1" />View
                </a>
                <a
                  className="btn btn-sm btn-outline-secondary"
                  href={`/documents/${h.Attachment}`}
                  download
                >
                  <i className="bi bi-download me-1" />Download
                </a>
              </div>
            ))}
          </div>
        )}

        {isFirm && (
          <div className="small text-muted mb-3">
            <i className="bi bi-info-circle me-1" />
            {answerable.length === 0
              ? 'This is a firm complaint. You must add at least one answerable member before the written statement can be filed.'
              : `Registered as a firm with ${answerable.length} answerable member(s). Each answerable member must file their written statement separately.`}
          </div>
        )}

        {isFirm && !isAnswerableMember && (
          <div className="mb-4">
            {answerable.length > 0 && (
              <div className="table-responsive mb-2">
                <table className="table data-table mb-0">
                  <thead>
                    <tr>
                      <th>Answerable Member</th>
                      <th>Registration</th>
                      <th>Signatory</th>
                      <th />
                    </tr>
                  </thead>
                  <tbody>
                    {answerable.map((m) => (
                      <tr key={m.AMemID}>
                        <td>{m.MemName}</td>
                        <td className="text-muted">{m.MemRegistrationNo || '—'}</td>
                        <td>
                          <input
                            className="form-check-input"
                            type="checkbox"
                            checked={Number(m.IsSenior) === 1}
                            onChange={() => setSeniorAnswerable(m)}
                            title="Mark as signatory"
                          />
                        </td>
                        <td>
                          <button
                            type="button"
                            className="btn btn-sm btn-outline-danger"
                            onClick={() => deleteAnswerable(m)}
                          >
                            <i className="bi bi-trash3" />
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}

            {availableFirmMembers.length > 0 && (
              <div className="border rounded p-3 mb-3">
                <label className="form-label small fw-semibold">Select a previously added answerable member</label>
                <div className="d-flex flex-column flex-sm-row gap-2">
                  <select
                    className="form-select form-select-sm"
                    value={pickedFirmMember}
                    onChange={(e) => setPickedFirmMember(e.target.value)}
                  >
                    <option value="">--Select Answerable Member--</option>
                    {availableFirmMembers.map((m) => (
                      <option key={m.AMemID} value={m.AMemID}>
                        {m.MemName} ({m.MemRegistrationNo || m.MemEmailID})
                      </option>
                    ))}
                  </select>
                  <button
                    type="button"
                    className="btn btn-sm btn-primary text-nowrap"
                    disabled={!pickedFirmMember || assignBusy}
                    onClick={assignExistingMember}
                  >
                    {assignBusy && <span className="spinner-border spinner-border-sm me-1" role="status" aria-hidden="true" />}
                    <i className="bi bi-person-check me-1" />Assign to this case
                  </button>
                </div>
                <div className="small text-muted mt-2">Not in the list? Add a new answerable member below.</div>
              </div>
            )}

            {!mapOpen ? (
              <button type="button" className="btn btn-sm btn-outline-primary" onClick={() => setMapOpen(true)}>
                {answerable.length > 0 ? <><i className="bi bi-plus-circle me-1" />Add another member</> : <><i className="bi bi-person-plus me-1" />Add members answerable</>}
              </button>
            ) : (
              <form onSubmit={saveAnswerable}>

                <div className="row g-2 mb-2">
                  <div className="col-8">
                    <label className="form-label small fw-semibold">Membership No <span className="text-danger">*</span></label>
                    <input
                      className="form-control"
                      value={lookupNo}
                      maxLength={6}
                      onChange={(e) => {
                        setLookupNo(e.target.value.replace(/\D/g, ''));
                        patchMember({ memRegistrationNo: e.target.value.replace(/\D/g, '') });
                      }}
                    />
                  </div>
                  <div className="col-4">
                    <label className="form-label small fw-semibold">DOB</label>
                    <input type="date" className="form-control" value={lookupDob} onChange={(e) => setLookupDob(e.target.value)} />
                  </div>
                  <div className="col-12">
                    <button type="button" className="btn btn-sm btn-outline-secondary w-100" disabled={lookupBusy} onClick={lookupMemberDetails}>
                      {lookupBusy ? <span className="spinner-border spinner-border-sm me-1" role="status" aria-hidden="true" /> : <i className="bi bi-search me-1" />}
                      Get Member Details
                    </button>
                  </div>
                </div>
                <div className="mb-2">
                  <label className="form-label small fw-semibold">Member Name <span className="text-danger">*</span></label>
                  <input className="form-control" value={member.memName} onChange={(e) => patchMember({ memName: e.target.value })} required />
                </div>
                <div className="row g-2 mb-2">
                  <div className="col-4">
                    <label className="form-label small fw-semibold">Country Code</label>
                    <input className="form-control" value={member.memCountryCode} maxLength={3} onChange={(e) => patchMember({ memCountryCode: e.target.value.replace(/\D/g, '') })} />
                  </div>
                  <div className="col-4">
                    <label className="form-label small fw-semibold">Mobile</label>
                    <input className="form-control" value={member.memMobileNo} maxLength={10} onChange={(e) => patchMember({ memMobileNo: e.target.value.replace(/\D/g, '') })} />
                  </div>
                  <div className="col-4">
                    <label className="form-label small fw-semibold">STD Code</label>
                    <input className="form-control" value={member.memSTDCode} maxLength={4} onChange={(e) => patchMember({ memSTDCode: e.target.value.replace(/\D/g, '') })} />
                  </div>
                </div>
                <div className="mb-2">
                  <label className="form-label small fw-semibold">Landline No</label>
                  <input className="form-control" value={member.memLandlineNo} maxLength={10} onChange={(e) => patchMember({ memLandlineNo: e.target.value.replace(/\D/g, '') })} />
                </div>
                <div className="mb-2">
                  <label className="form-label small fw-semibold">Professional Address <span className="text-danger">*</span></label>
                  <input className="form-control" value={member.memProAddress} onChange={(e) => patchMember({ memProAddress: e.target.value })} required />
                </div>
                <div className="mb-2">
                  <label className="form-label small fw-semibold">Professional State <span className="text-danger">*</span></label>
                  <input className="form-control" value={member.memProState} readOnly required />
                </div>
                <div className="mb-2">
                  <label className="form-label small fw-semibold">Professional City <span className="text-danger">*</span></label>
                  <input className="form-control" value={member.memProCity} readOnly required />
                </div>
                <div className="mb-2">
                  <label className="form-label small fw-semibold">Professional Region <span className="text-danger">*</span></label>
                  <input className="form-control" value={member.memProRegion} readOnly required />
                </div>
                <div className="row g-2 mb-2">
                  <div className="col-6">
                    <label className="form-label small fw-semibold">Communication State <span className="text-danger">*</span></label>
                    <select
                      className="form-select"
                      value={member.memCommStateId}
                      onChange={(e) => {
                        const st = states.find((s) => String(s.value) === e.target.value);
                        patchMember({
                          memCommStateId: e.target.value,
                          memCommCityId: '',
                          memCommRegion: regionForState(st?.label, st?.Region) || member.memCommRegion,
                        });
                      }}
                      required
                    >
                      <option value="">--Select State--</option>
                      {states.map((s) => (
                        <option key={s.value} value={s.value}>{s.label}</option>
                      ))}
                    </select>
                  </div>
                  <div className="col-6">
                    <label className="form-label small fw-semibold">Communication City <span className="text-danger">*</span></label>
                    <select
                      className="form-select"
                      value={member.memCommCityId}
                      onChange={(e) => patchMember({ memCommCityId: e.target.value })}
                      required
                      disabled={!member.memCommStateId}
                    >
                      <option value="">--Select City--</option>
                      {cities.map((ci) => (
                        <option key={ci.value} value={ci.value}>{ci.label}</option>
                      ))}
                    </select>
                  </div>
                </div>
                <div className="mb-2">
                  <label className="form-label small fw-semibold">Communication Region <span className="text-danger">*</span></label>
                  <input className="form-control" value={member.memCommRegion} readOnly required />
                </div>
                <div className="mb-2">
                  <label className="form-label small fw-semibold">Communication Address <span className="text-danger">*</span></label>
                  <input className="form-control" value={member.memCommAddress} onChange={(e) => patchMember({ memCommAddress: e.target.value })} required />
                </div>
                <div className="mb-3">
                  <label className="form-label small fw-semibold">Email ID <span className="text-danger">*</span></label>
                  <input type="email" className="form-control" value={member.memEmailID} onChange={(e) => patchMember({ memEmailID: e.target.value })} required />
                </div>
                <div className="d-flex gap-2">
                  <button type="submit" className="btn btn-primary flex-fill" disabled={ansBusy}>
                    {ansBusy && <span className="spinner-border spinner-border-sm me-1" role="status" aria-hidden="true" />}
                    <i className="bi bi-person-plus me-1" />Save
                  </button>
                  <button type="button" className="btn btn-outline-secondary" onClick={() => setMapOpen(false)}>
                    <i className="bi bi-x-lg" />
                  </button>
                </div>
              </form>
            )}
          </div>
        )}

        {alreadySubmitted && (
          <div className="alert alert-success small mb-0">
            <i className="bi bi-check-circle me-1" />
            Your written statement has been recorded. The case will move forward once every answerable member has submitted.
          </div>
        )}

        {waitingForMembers && (
          <div className="alert alert-info small mb-0">
            <div className="fw-semibold mb-1">
              <i className="bi bi-info-circle me-1" />
              Written statement is filed by the answerable members
            </div>
            <div>Each answerable member of the firm must log in with their own email and submit the written statement:</div>
            <ul className="mb-0 ps-3">
              {answerableWithEmail.map((m, i) => (
                <li key={m.AMemID || i}>
                  {m.MemName || 'Answerable Member'}
                  {m.MemEmailID ? ` (${m.MemEmailID})` : ''}
                </li>
              ))}
            </ul>
          </div>
        )}

        {canFile && (
          <form onSubmit={submitResponse} className="mb-0">
            <div className="mb-3">
              <label className="form-label small fw-semibold">Please select one of the option</label>
              <div className="radio-card-list mt-2">
                <label className="radio-card">
                  <input
                    className="form-check-input"
                    type="radio"
                    name="respChoice"
                    id="respWritten"
                    value="written"
                    checked={choice === 'written'}
                    onChange={(e) => setChoice(e.target.value)}
                  />
                  <span className="radio-card-label">Submit Written Statement</span>
                </label>
                <label className="radio-card">
                  <input
                    className="form-check-input"
                    type="radio"
                    name="respChoice"
                    id="respRule12"
                    value="rule12"
                    checked={choice === 'rule12'}
                    onChange={(e) => setChoice(e.target.value)}
                  />
                  <span className="radio-card-label">Application Under Rule 12</span>
                </label>
              </div>
            </div>
            <div className="mb-3">
              <label className="form-label small fw-semibold">Attachment (PDF, max 20 MB)</label>
              <input
                type="file"
                className="form-control"
                accept=".pdf"
                onChange={(e) => setRespFile(e.target.files[0] || null)}
              />
            </div>
            <div className="mb-3">
              <label className="form-label small fw-semibold">Remarks <span className="text-danger">*</span></label>
              <RichEditor value={respRemarks} onChange={setRespRemarks} required />
            </div>
            <button type="submit" className="btn btn-primary w-100" disabled={respBusy}>
              {respBusy && <span className="spinner-border spinner-border-sm me-1" role="status" aria-hidden="true" />}
              <i className="bi bi-send me-1" />Submit
            </button>
          </form>
        )}
      </div>
    </div>
  );
}

function DefectFieldEditor({ defect, complaint, row, onChange }) {
  const targets = new Set([...(defect?.TargetTexts || []), ...(defect?.TargetAttachments || [])]);
  const fv = (row && row.fieldValues) || {};
  const setF = (patch) => onChange({ ...fv, ...(patch || {}) });

  const [states, setStates] = useState([]);
  const [rCities, setRCities] = useState([]);
  const [cCities, setCCities] = useState([]);
  const [profCities, setProfCities] = useState([]);

  const has = (k) => targets.has(k);
  const needsRespondent = has('IsFirm') || has('ResName') || has('ResRegistrationNo') || has('NameofFirm') || has('FirmNo') || has('ResMobileNo') || has('ResEmailID');
  const needsResAddr = has('ResProfAddress') || has('ResProfessionalAddress') || has('ResCommAddress') || has('RStateID') || has('RCityID') || has('FirmProfStateID') || has('FirmProfCityID') || has('FirmProfAddress') || has('FirmCommAddress');
  const needsCompAddr = has('Address') || has('Area') || has('Landmark') || has('Pincode') || has('PinCode') || has('StateID') || has('CityID');
  const needsCharges = has('ParticularMisconduct') || has('BriefStatement');
  const needsReg = has('RegulatorAttachment');
  const needsMis = has('MisconductAttachment');
  const needsSign = has('ComplaintantSignature');
  const needsVerPlace = has('VerificationPlace');
  const needsName = has('Name') || has('PersonName');

  useEffect(() => {
    if (!(needsRespondent || needsResAddr || needsCompAddr)) return;
    api.get('/masters/3').then((r) => setStates(r.data || [])).catch(() => {});
  }, [needsRespondent, needsResAddr, needsCompAddr]);

  const val = (k) => {
    if (Object.prototype.hasOwnProperty.call(fv, k)) return fv[k];
    if (!complaint) return '';
    if (k === 'ResProfAddress' || k === 'ResProfessionalAddress') return complaint.ResProfAddress ?? '';
    if (k === 'RCityName') return complaint.RCityName ?? complaint.RCityname ?? '';
    if (k === 'Pincode' || k === 'PinCode') return complaint.Pincode ?? complaint.PinCode ?? '';
    return complaint[k] ?? '';
  };

  const isFirm = String(val('IsFirm') ?? 0) === '1' || val('IsFirm') === 1 || val('IsFirm') === true;

  useEffect(() => {
    const id = val('RStateID');
    if (id) api.get(`/masters/7?option1=${id}`).then((r) => setRCities(r.data || [])).catch(() => setRCities([]));
    else setRCities([]);
  }, [val('RStateID')]);
  useEffect(() => {
    const id = val('StateID');
    if (id) api.get(`/masters/7?option1=${id}`).then((r) => setCCities(r.data || [])).catch(() => setCCities([]));
    else setCCities([]);
  }, [val('StateID')]);
  useEffect(() => {
    const id = val('FirmProfStateID');
    if (id) api.get(`/masters/7?option1=${id}`).then((r) => setProfCities(r.data || [])).catch(() => setProfCities([]));
    else setProfCities([]);
  }, [val('FirmProfStateID')]);

  const onUpload = async (col, file, type) => {
    if (!file) return;
    try {
      const up = await uploadFile(file, type || 'defect');
      setF({ [col]: up.relativePath || up.path || up.filename || '' });
    } catch {}
  };

  const onRState = (e) => {
    const sid = e.target.value;
    const st = states.find((x) => String(x.value) === String(sid));
    const reg = regionForState(st?.label, st?.Region || st?.region) || '';
    setF({ RStateID: sid, RCityID: '', RStateName: st?.label || '', RComRegion: reg });
  };
  const onRCity = (e) => {
    const cid = e.target.value;
    const ct = rCities.find((x) => String(x.value) === String(cid));
    setF({ RCityID: cid, RCityName: ct?.label || '' });
  };
  const onCState = (e) => {
    const sid = e.target.value;
    const st = states.find((x) => String(x.value) === String(sid));
    const reg = regionForState(st?.label, st?.Region || st?.region) || '';
    setF({ StateID: sid, CityID: '', Region: reg });
  };
  const onCCity = (e) => { setF({ CityID: e.target.value }); };
  const onProfState = (e) => {
    const sid = e.target.value;
    const st = states.find((x) => String(x.value) === String(sid));
    setF({ FirmProfStateID: sid, FirmProfCityID: '', RRegion: regionForState(st?.label, st?.Region || st?.region) || '' });
  };
  const onProfCity = (e) => { setF({ FirmProfCityID: e.target.value }); };

  if (!(needsRespondent || needsResAddr || needsCompAddr || needsCharges || needsReg || needsMis || needsSign || needsVerPlace || needsName)) return null;

  const input = (col, label, colClass = 'col-md-4', type = 'text') => (
    <div className={colClass} key={col}>
      <label className="form-label small mb-1">{label}</label>
      <input type={type} className="form-control form-control-sm" value={val(col) ?? ''} onChange={(e) => setF({ [col]: e.target.value })} />
    </div>
  );
  const textArea = (col, label, rowsN = 3) => (
    <div className="col-12" key={col}>
      <label className="form-label small mb-1">{label}</label>
      <textarea className="form-control form-control-sm" rows={rowsN} value={val(col) ?? ''} onChange={(e) => setF({ [col]: e.target.value })} />
    </div>
  );

  return (
    <div className="col-12">
      <div className="border rounded p-3 bg-white mb-2">
        <div className="small fw-semibold mb-2"><i className="bi bi-pencil-square me-1"></i>Update Form I details for this defect</div>
        <div className="row g-2">
          {needsName && has('Name') ? input('Name', 'Name of Complainant', 'col-md-6') : null}
          {needsName && has('PersonName') ? input('PersonName', 'Name of person having knowledge of facts', 'col-md-6') : null}

          {needsRespondent ? (
            <>
              <div className="col-12"><div className="small text-muted fw-semibold mt-1">Respondent (Member / Firm)</div></div>
              <div className="col-md-4">
                <label className="form-label small mb-1">Respondent Type</label>
                <select className="form-select form-select-sm" value={isFirm ? '1' : '0'} onChange={(e) => setF({ IsFirm: e.target.value === '1' ? 1 : 0 })}>
                  <option value="0">Member</option>
                  <option value="1">Firm</option>
                </select>
              </div>
              {isFirm ? (
                <>
                  {input('NameofFirm', 'Name of Firm', 'col-md-4')}
                  {input('FirmNo', 'Firm Registration No.', 'col-md-4')}
                </>
              ) : (
                <>
                  {input('ResName', 'Name of Member', 'col-md-4')}
                  {input('ResRegistrationNo', 'Membership No.', 'col-md-4')}
                </>
              )}
              {input('ResMobileNo', 'Mobile No.', 'col-md-3')}
              {input('ResEmailID', 'Email ID', 'col-md-3', 'email')}
            </>
          ) : null}

          {needsResAddr ? (
            <>
              <div className="col-12"><div className="small text-muted fw-semibold mt-1">Respondent Address</div></div>
              {(has('ResProfAddress') || has('ResProfessionalAddress')) ? input('ResProfAddress', 'Professional Address', 'col-md-6') : null}
              {has('FirmProfAddress') ? input('FirmProfAddress', 'Firm Professional Address', 'col-md-6') : null}
              {has('ResCommAddress') ? input('ResCommAddress', 'Communication Address', 'col-md-6') : null}
              {has('FirmCommAddress') ? input('FirmCommAddress', 'Firm Communication Address', 'col-md-6') : null}
              {has('RStateID') ? (
                <div className="col-md-3">
                  <label className="form-label small mb-1">Communication State</label>
                  <select className="form-select form-select-sm" value={val('RStateID') || ''} onChange={onRState}>
                    <option value="">--Select--</option>
                    {states.map((st) => <option key={st.value} value={st.value}>{st.label}</option>)}
                  </select>
                </div>
              ) : null}
              {has('RCityID') ? (
                <div className="col-md-3">
                  <label className="form-label small mb-1">Communication City</label>
                  <select className="form-select form-select-sm" value={val('RCityID') || ''} onChange={onRCity} disabled={!val('RStateID')}>
                    <option value="">--Select--</option>
                    {rCities.map((ct) => <option key={ct.value} value={ct.value}>{ct.label}</option>)}
                  </select>
                </div>
              ) : null}
              {has('FirmProfStateID') ? (
                <div className="col-md-3">
                  <label className="form-label small mb-1">Professional State (Firm)</label>
                  <select className="form-select form-select-sm" value={val('FirmProfStateID') || ''} onChange={onProfState}>
                    <option value="">--Select--</option>
                    {states.map((st) => <option key={st.value} value={st.value}>{st.label}</option>)}
                  </select>
                </div>
              ) : null}
              {has('FirmProfCityID') ? (
                <div className="col-md-3">
                  <label className="form-label small mb-1">Professional City (Firm)</label>
                  <select className="form-select form-select-sm" value={val('FirmProfCityID') || ''} onChange={onProfCity} disabled={!val('FirmProfStateID')}>
                    <option value="">--Select--</option>
                    {profCities.map((ct) => <option key={ct.value} value={ct.value}>{ct.label}</option>)}
                  </select>
                </div>
              ) : null}
            </>
          ) : null}

          {needsCompAddr ? (
            <>
              <div className="col-12"><div className="small text-muted fw-semibold mt-1">Complainant Address</div></div>
              {has('Address') ? input('Address', 'Flat/House/Building', 'col-md-6') : null}
              {has('Area') ? input('Area', 'Area/Street/Sector/Village', 'col-md-6') : null}
              {has('Landmark') ? input('Landmark', 'Landmark', 'col-md-4') : null}
              {has('StateID') ? (
                <div className="col-md-4">
                  <label className="form-label small mb-1">State</label>
                  <select className="form-select form-select-sm" value={val('StateID') || ''} onChange={onCState}>
                    <option value="">--Select--</option>
                    {states.map((st) => <option key={st.value} value={st.value}>{st.label}</option>)}
                  </select>
                </div>
              ) : null}
              {has('CityID') ? (
                <div className="col-md-4">
                  <label className="form-label small mb-1">City</label>
                  <select className="form-select form-select-sm" value={val('CityID') || ''} onChange={onCCity} disabled={!val('StateID')}>
                    <option value="">--Select--</option>
                    {cCities.map((ct) => <option key={ct.value} value={ct.value}>{ct.label}</option>)}
                  </select>
                </div>
              ) : null}
              {(has('Pincode') || has('PinCode')) ? input('Pincode', 'Pincode', 'col-md-4') : null}
            </>
          ) : null}

          {needsCharges ? (
            <>
              <div className="col-12"><div className="small text-muted fw-semibold mt-1">Charges / Statement of Facts</div></div>
              {has('BriefStatement') ? textArea('BriefStatement', 'Brief Facts / Statement', 3) : null}
              {has('ParticularMisconduct') ? textArea('ParticularMisconduct', 'Particulars of Misconduct', 3) : null}
            </>
          ) : null}

          {needsReg ? (
            <div className="col-md-6">
              <label className="form-label small mb-1">Authorization Letter / Board Resolution</label>
              <input type="file" className="form-control form-control-sm" accept=".pdf,.jpg,.jpeg,.png" onChange={(e) => onUpload('RegulatorAttachment', e.target.files?.[0], 'regulator')} />
              {val('RegulatorAttachment') ? <div className="small mt-1"><a href={'/documents/' + val('RegulatorAttachment')} target="_blank" rel="noreferrer">View current document</a></div> : null}
            </div>
          ) : null}
          {needsMis ? (
            <div className="col-md-6">
              <label className="form-label small mb-1">Documentary Evidence (upload corrected file)</label>
              <input type="file" className="form-control form-control-sm" accept=".pdf,.jpg,.jpeg,.png" onChange={(e) => onUpload('MisconductAttachment', e.target.files?.[0], 'misconduct')} />
              {val('MisconductAttachment') ? <div className="small mt-1"><a href={'/documents/' + val('MisconductAttachment')} target="_blank" rel="noreferrer">View current document</a></div> : null}
            </div>
          ) : null}
          {needsSign ? (
            <div className="col-md-6">
              <label className="form-label small mb-1">Complainant Signature</label>
              <input type="file" className="form-control form-control-sm" accept=".png,.jpg,.jpeg" onChange={(e) => onUpload('ComplaintantSignature', e.target.files?.[0], 'signature')} />
              {val('ComplaintantSignature') ? <div className="small mt-1"><a href={'/documents/' + val('ComplaintantSignature')} target="_blank" rel="noreferrer">View current signature</a></div> : null}
            </div>
          ) : null}
          {needsVerPlace ? input('VerificationPlace', 'Verification Place', 'col-md-6') : null}
        </div>
      </div>
    </div>
  );
}

export function DefectRectificationCard({ compId, c, onRefresh, canEdit, minimal = false }) {
  const popup = usePopups();
  const defects = c.defects || [];
  const [rows, setRows] = useState({});
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    const next = {};
    defects.forEach((defect) => {
      const targetCols = [...(defect.TargetTexts || []), ...(defect.TargetAttachments || [])];
      const fieldValues = {};
      targetCols.forEach((col) => {
        const alt = col === 'ResProfessionalAddress' ? 'ResProfAddress' : col;
        const v = c ? ((c[alt] !== undefined && c[alt] !== null) ? c[alt] : c[col]) : undefined;
        if (v !== undefined && v !== null) fieldValues[col] = v;
      });
      next[defect.ComplaintDefectID] = {
        remark: defect.ResponseRemark || '',
        attachment: defect.ResponseAttachment || '',
        file: null,
        fieldValues,
      };
    });
    setRows(next);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [c.defects]);

  if (!defects.length) return null;

  const respondedCount = defects.filter(
    (defect) => String(defect.ResponseRemark || '').trim() || defect.ResponseAttachment || defect.RespondedDate
  ).length;

  const updateRow = (defectId, patch) => {
    setRows((prev) => ({
      ...prev,
      [defectId]: { ...(prev[defectId] || {}), ...patch },
    }));
  };

  const submitResponses = async (e) => {
    e.preventDefault();
    for (const defect of defects) {
      const row = rows[defect.ComplaintDefectID] || {};
      const fv = row.fieldValues || {};
      const hasFV = Object.values(fv).some((v) => v !== undefined && v !== null && String(v).trim() !== '');
      if (!String(row.remark || '').trim() && !row.attachment && !row.file && !hasFV) {
        popup.warning(`Please provide updated details, remark, or supporting document for: ${defect.DefectText}`);
        return;
      }
      if (row.file && row.file.size > 20 * 1024 * 1024) {
        popup.warning('Each document should be less than 20 MB.');
        return;
      }
    }
    setBusy(true);
    try {
      const responses = [];
      for (const defect of defects) {
        const row = rows[defect.ComplaintDefectID] || {};
        let attachment = row.attachment || '';
        if (row.file) {
          const uploaded = await uploadFile(row.file, 'defect');
          attachment = uploaded.relativePath || uploaded.path || uploaded.filename || '';
        }
        const fvPayload = row.fieldValues || {};
        const cleanFV = {};
        Object.entries(fvPayload).forEach(([k, v]) => { if (v !== undefined) cleanFV[k] = v; });
        responses.push({
          complaintDefectId: defect.ComplaintDefectID,
          remark: String(row.remark || '').trim(),
          attachment,
          fieldValues: Object.keys(cleanFV).length ? cleanFV : undefined,
        });
      }
      const res = await api.post(`/complaints/${compId}/defects/respond`, { responses });
      popup.success(res.data?.message || 'Defect responses submitted.');
      onRefresh();
    } catch (ex) {
      popup.error(ex?.response?.data?.error || 'Could not submit the defect responses.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="card ds-card mb-4">
      <div className="card-header">
        <div className="card-title">
          <i className="bi bi-list-check" />
          Defect Rectification
        </div>
        <span className="badge-soft badge-soft-neutral">
          {respondedCount}/{defects.length} responded
        </span>
      </div>
      <div className="card-body">
        {!minimal && (
          <p className="small text-muted mb-3">
            The Scrutiny Officer has returned the complaint for rectification of the following defects.
            {canEdit
              ? ' Review the communication, update relevant Form I details where shown, add a remark/supporting document for every defect, and submit.'
              : ' The response submitted by the complainant is shown against each defect.'}
          </p>
        )}
        {!canEdit && respondedCount === defects.length && defects.length > 0 && (
          <div className="alert alert-success small py-2 mb-3">
            <i className="bi bi-check-circle me-1" />
            All defect responses have been submitted and are visible to the SO.
          </div>
        )}
        <form onSubmit={submitResponses}>
          {defects.map((defect, index) => {
            const row = rows[defect.ComplaintDefectID] || {};
            const hasResponse = String(defect.ResponseRemark || '').trim() || defect.ResponseAttachment || defect.RespondedDate;
            return (
              <div className="border rounded p-3 mb-3" key={defect.ComplaintDefectID}>
                <div className="d-flex gap-2">
                  <span className="badge-soft badge-soft-primary align-self-start">{index + 1}</span>
                  <div className="flex-grow-1">
                    <div className="fw-semibold">{defect.DefectText}</div>
                    {!minimal && defect.RelevantColumn && (
                      <div className="small text-muted mt-1">
                        <i className="bi bi-input-cursor-text me-1" />
                        Form I reference: {defect.RelevantColumn}
                      </div>
                    )}
                    {!minimal && canEdit && Array.isArray(defect.FieldTargets) && defect.FieldTargets.length > 0 && (
                      <div className="small text-muted mt-1">
                        <i className="bi bi-arrow-return-right me-1" />
                        Your response will update: {defect.FieldTargets.join(', ')}
                      </div>
                    )}
                    {!minimal && defect.Communication && (
                      <div className="mt-2 p-2 rounded border bg-light">
                        <div className="small fw-semibold text-secondary mb-1"><i className="bi bi-chat-left-text me-1"></i>Communication / required rectification</div>
                        <div className="small" style={{ whiteSpace: 'pre-wrap' }}>{defect.Communication}</div>
                      </div>
                    )}
                  </div>
                  <span className={`badge-soft ${hasResponse ? 'badge-soft-success' : 'badge-soft-warning'} align-self-start`}>
                    {hasResponse ? 'Responded' : 'Pending'}
                  </span>
                </div>

                {canEdit ? (
                  <div className="row g-2 mt-2">
                    <DefectFieldEditor
                      defect={defect}
                      complaint={c}
                      row={row}
                      onChange={(fieldValues) => updateRow(defect.ComplaintDefectID, { fieldValues })}
                    />
                    <div className="col-12">
                      <label className="form-label small fw-semibold mb-1">Remark / explanation</label>
                      <textarea
                        className="form-control"
                        rows={3}
                        value={row.remark || ''}
                        placeholder="Explain how this defect has been rectified..."
                        onChange={(e) => updateRow(defect.ComplaintDefectID, { remark: e.target.value })}
                      />
                    </div>
                    <div className="col-12">
                      <label className="form-label small fw-semibold mb-1">Supporting document</label>
                      <input
                        type="file"
                        className="form-control"
                        accept=".pdf,.jpg,.jpeg,.png"
                        onChange={(e) =>
                          updateRow(defect.ComplaintDefectID, { file: e.target.files?.[0] || null })
                        }
                      />
                      {(row.attachment || row.file) && (
                        <div className="small text-muted mt-1">
                          {row.file ? row.file.name : (
                            <a href={`/documents/${row.attachment}`} target="_blank" rel="noreferrer">
                              View uploaded document
                            </a>
                          )}
                        </div>
                      )}
                    </div>
                  </div>
                ) : (
                  <div className="mt-2 small">
                    {String(defect.ResponseRemark || '').trim() ? (
                      <div className="mb-1" style={{ whiteSpace: 'pre-wrap' }}>
                        <span className="text-muted">Complainant remark: </span>
                        {defect.ResponseRemark}
                      </div>
                    ) : null}
                    {defect.ResponseAttachment ? (
                      <a href={`/documents/${defect.ResponseAttachment}`} target="_blank" rel="noreferrer" className="doc-chip">
                        <i className={`bi ${fileIcon(defect.ResponseAttachment)}`} />
                        <span className="doc-name">Supporting document</span>
                        <i className="bi bi-box-arrow-up-right text-muted ms-auto" />
                      </a>
                    ) : null}
                    {!hasResponse && (
                      <span className="text-muted">Awaiting response from the complainant.</span>
                    )}
                    {defect.RespondedDate && (
                      <div className="text-muted mt-1">Responded on {fmtDate(defect.RespondedDate)}</div>
                    )}
                  </div>
                )}
              </div>
            );
          })}
          {canEdit && (
            <>
              {!minimal && (
                <div className="alert alert-info small py-2">
                  <i className="bi bi-info-circle me-1" />
                  For each defect provide updated Form I details (if shown), and/or a remark/supporting document. Attachments added here are also stored with the complaint documents.
                </div>
              )}
              <button type="submit" className="btn btn-primary w-100" disabled={busy}>
                {busy && <span className="spinner-border spinner-border-sm me-1" role="status" aria-hidden="true" />}
                <i className="bi bi-send me-1" />Submit Defect Responses
              </button>
            </>
          )}
        </form>
      </div>
    </div>
  );
}

function ComplainantRejoinderCard({ compId, c, onRefresh }) {
  const popup = usePopups();
  const [rejFile, setRejFile] = useState(null);
  const [rejRemarks, setRejRemarks] = useState('');
  const [rejBusy, setRejBusy] = useState(false);

  const issuedDocs = (c.statusHistory || []).filter(
    (h) => h.Attachment && [15, 22].includes(Number(h.StatusID))
  );

  const submitRejoinder = async (e) => {
    e.preventDefault();
    if (!rejRemarks.trim()) {
      popup.warning('Please enter remarks.');
      return;
    }
    if (!rejFile) {
      popup.warning('Please upload the rejoinder document.');
      return;
    }
    const ext = rejFile.name.split('.').pop().toLowerCase();
    if (ext !== 'pdf') {
      popup.warning('Only .pdf file format supported.');
      return;
    }
    if (rejFile.size > 20 * 1024 * 1024) {
      popup.warning('Total File Size should be less than 20 MB.');
      return;
    }
    setRejBusy(true);
    try {
      const up = await uploadFile(rejFile, 'respondent');
      const res = await api.post(`/complaints/${compId}/complainant-rejoinder`, {
        remarks: rejRemarks.trim(),
        attachment: up.path || up.filename || null,
      });
      popup.success(res.data.message || 'Action taken successfully.');
      setRejRemarks('');
      setRejFile(null);
      onRefresh();
    } catch (ex) {
      popup.error(ex?.response?.data?.error || 'Failed to submit. Please try again.');
    } finally {
      setRejBusy(false);
    }
  };

  return (
    <div className="card ds-card mb-4">
      <div className="card-header">
        <div className="card-title">
          <i className="bi bi-reply" />
          Rejoinder to the Written Statement
        </div>
      </div>
      <div className="card-body">
        <p className="small text-muted mb-3">
          The respondent has submitted their written statement. Submit your rejoinder, with the supporting document,
          to reply to the statement of defence.
        </p>


        {issuedDocs.length > 0 && (
          <div className="mb-3">
            <div className="small fw-semibold mb-2">
              <i className="bi bi-file-earmark-pdf me-1" />
              Letters / documents issued in this matter
            </div>
            {issuedDocs.map((h, i) => (
              <div className="d-flex flex-wrap gap-2 align-items-center" key={`rj-doc-${h.CompStatusID || i}`}>
                <span className="small text-muted">
                  {statusText(h.StatusName) || 'Document'} — <span className="rich-remark" dangerouslySetInnerHTML={{ __html: sanitizeHtml(h.Remarks) || 'Document' }} />
                </span>
                <a className="btn btn-sm btn-outline-primary" href={`/documents/${h.Attachment}`} target="_blank" rel="noreferrer">
                  <i className="bi bi-eye me-1" />View
                </a>
                <a className="btn btn-sm btn-outline-secondary" href={`/documents/${h.Attachment}`} download>
                  <i className="bi bi-download me-1" />Download
                </a>
              </div>
            ))}
          </div>
        )}

        <form onSubmit={submitRejoinder} className="mb-0">
          <div className="mb-3">
            <label className="form-label small fw-semibold">Rejoinder Document <span className="text-danger">*</span></label>
            <input
              type="file"
              className="form-control"
              accept=".pdf"
              onChange={(e) => setRejFile(e.target.files[0] || null)}
            />
          </div>
          <div className="mb-3">
            <label className="form-label small fw-semibold">Remarks <span className="text-danger">*</span></label>
            <RichEditor value={rejRemarks} onChange={setRejRemarks} required />
          </div>
          <button type="submit" className="btn btn-primary w-100" disabled={rejBusy}>
            {rejBusy && <span className="spinner-border spinner-border-sm me-1" role="status" aria-hidden="true" />}
            <i className="bi bi-send me-1" />Submit Rejoinder
          </button>
        </form>
      </div>
    </div>
  );
}

// The parties an additional document can be called for from.
const AD_PARTY_OPTIONS = [
  { key: 'complainant', label: 'The Complainant', icon: 'bi-person' },
  { key: 'respondent', label: 'The Respondent', icon: 'bi-briefcase' },
  { key: 'thirdparty', label: 'The Third Party / Answerable Member', icon: 'bi-people' },
];

const AD_PARTY_TEXT = {
  complainant: 'the Complainant',
  respondent: 'the Respondent',
  thirdparty: 'the Third Party / Answerable Member',
};

const AD_PARTY_TITLE = {
  complainant: 'The Complainant',
  respondent: 'The Respondent',
  thirdparty: 'The Third Party / Answerable Member',
};

/**
 * The Scrutiny Officer calls for an additional document. It may be called for
 * from the Complainant, the Respondent and/or the Third Party (answerable
 * members) - any combination of them. The case waits at status 51 until every
 * one of them has furnished the document.
 */
function AdditionalDocumentRequestCard({ compId, c, onRefresh }) {
  const popup = usePopups();
  const [parties, setParties] = useState([]);
  const [file, setFile] = useState(null);
  const [remarks, setRemarks] = useState('');
  const [busy, setBusy] = useState(false);

  const answerable = c.answerable || [];
  // An answerable member needs a login email to be able to furnish a document.
  const answerableCount = answerable.filter((m) => m.MemEmailID && String(m.MemEmailID).trim()).length;
  const hasRespondent = !!String(c.ResEmailID || '').trim();
  const available = AD_PARTY_OPTIONS.filter(
    (o) =>
      (o.key === 'complainant' && c.UserID) ||
      (o.key === 'respondent' && hasRespondent) ||
      (o.key === 'thirdparty' && answerableCount > 0)
  );

  const toggleParty = (key) =>
    setParties((prev) => (prev.includes(key) ? prev.filter((p) => p !== key) : [...prev, key]));

  const submit = async (e) => {
    e.preventDefault();
    if (!parties.length) {
      popup.warning('Select at least one party to call for the additional document from.');
      return;
    }
    if (!remarks.trim()) {
      popup.warning('Please enter remarks.');
      return;
    }
    if (!file) {
      popup.warning('Please upload the query letter.');
      return;
    }
    const ext = file.name.split('.').pop().toLowerCase();
    if (ext !== 'pdf') {
      popup.warning('Only .pdf file format supported.');
      return;
    }
    if (file.size > 20 * 1024 * 1024) {
      popup.warning('Total File Size should be less than 20 MB.');
      return;
    }
    setBusy(true);
    try {
      const up = await uploadFile(file, 'workflow');
      await api.post(`/complaints/${compId}/additional-document-request`, {
        parties,
        remarks: remarks.trim(),
        attachment: up.path || up.filename || null,
      });
      popup.success('Query for the additional document sent.');
      setParties([]);
      setRemarks('');
      setFile(null);
      onRefresh();
    } catch (ex) {
      popup.error(ex?.response?.data?.error || 'Failed to send the query. Please try again.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="card ds-card mb-4">
      <div className="card-header">
        <div className="card-title">
          <i className="bi bi-envelope-paper" />
          Call for Additional Document
        </div>
      </div>
      <div className="card-body">
        <p className="small text-muted mb-3">
          The Director Discipline has approved calling for an additional document on this complaint. The document may
          be called for from the Complainant, the Respondent and/or the Third Party (answerable members) - any
          combination of them. The complaint will not move forward until every party it was called for from has
          furnished the document.
        </p>
        <form onSubmit={submit}>
          <div className="mb-3">
            <label className="form-label small fw-semibold">
              Call for the additional document from <span className="text-danger">*</span>
            </label>
            <div className="radio-card-list mt-2">
              {available.map((o) => (
                <label className="radio-card" key={o.key}>
                  <input
                    className="form-check-input"
                    type="checkbox"
                    id={`adParty_${o.key}`}
                    checked={parties.includes(o.key)}
                    onChange={() => toggleParty(o.key)}
                  />
                  <span className="radio-card-label">
                    <i className={`bi ${o.icon} me-1`} />
                    {o.label}
                  </span>
                </label>
              ))}
            </div>
            {PartyAvailabilityNote(hasRespondent, answerableCount)}
          </div>
          <div className="mb-3">
            <label className="form-label small fw-semibold">Query letter (PDF, max 20 MB) <span className="text-danger">*</span></label>
            <input
              type="file"
              className="form-control"
              accept=".pdf"
              onChange={(e) => setFile(e.target.files[0] || null)}
            />
          </div>
          <div className="mb-3">
            <label className="form-label small fw-semibold">Remarks <span className="text-danger">*</span></label>
            <RichEditor value={remarks} onChange={setRemarks} required />
          </div>
          <button type="submit" className="btn btn-primary w-100" disabled={busy}>
            {busy && <span className="spinner-border spinner-border-sm me-1" role="status" aria-hidden="true" />}
            <i className="bi bi-send me-1" />Send Query
          </button>
        </form>
      </div>
    </div>
  );
}

/** Note under the party picker - tells the SO who cannot be called for. */
function PartyAvailabilityNote(hasRespondent, answerableCount) {
  const notes = [];
  if (!hasRespondent) notes.push('There is no respondent on this complaint.');
  if (!answerableCount) notes.push('There is no third party / answerable member on this complaint.');
  if (!notes.length) return null;
  return (
    <div className="form-text">
      <i className="bi bi-info-circle me-1" />
      {notes.join(' ')}
    </div>
  );
}

// The party's reply to the SO's "Additional Document" query (Status 51). The
// document may have been called for from the Complainant, the Respondent and/or
// the Third Party (answerable members); each of them furnishes it here and the
// case moves on only when every one of them has submitted.
function AdditionalDocumentCard({ compId, c, onRefresh, role }) {
  const popup = usePopups();
  const [admFile, setAdmFile] = useState(null);
  const [admRemarks, setAdmRemarks] = useState('');
  const [admBusy, setAdmBusy] = useState(false);

  const queryLetters = (c.statusHistory || []).filter((h) => Number(h.StatusID) === 51 && h.Attachment);
  const partyText = AD_PARTY_TEXT[role] || 'the party';

  const submitAdditionalDocument = async (e) => {
    e.preventDefault();
    if (!admRemarks.trim()) {
      popup.warning('Please enter remarks.');
      return;
    }
    if (!admFile) {
      popup.warning('Please upload the additional document.');
      return;
    }
    const ext = admFile.name.split('.').pop().toLowerCase();
    if (ext !== 'pdf') {
      popup.warning('Only .pdf file format supported.');
      return;
    }
    if (admFile.size > 20 * 1024 * 1024) {
      popup.warning('Total File Size should be less than 20 MB.');
      return;
    }
    setAdmBusy(true);
    try {
      const up = await uploadFile(admFile, 'respondent');
      const res = await api.post(`/complaints/${compId}/additional-document`, {
        remarks: admRemarks.trim(),
        attachment: up.path || up.filename || null,
      });
      if (res?.data?.pending) {
        popup.success('Additional document submitted. The complaint will move forward once the other party/parties furnish their document.');
      } else {
        popup.success('Additional document submitted. The case has been routed to the SO.');
      }
      setAdmRemarks('');
      setAdmFile(null);
      onRefresh();
    } catch (ex) {
      popup.error(ex?.response?.data?.error || 'Failed to submit. Please try again.');
    } finally {
      setAdmBusy(false);
    }
  };

  return (
    <div className="card ds-card mb-4">
      <div className="card-header">
        <div className="card-title">
          <i className="bi bi-file-earmark-plus" />
          Additional Document Submitted by {AD_PARTY_TITLE[role] || 'the Party'}
        </div>
      </div>
      <div className="card-body">
        <p className="small text-muted mb-3">
          The SO has called for an additional document from {partyText} in this matter. Upload the additional document
          required, along with the supporting document. The complaint moves forward only after every party the
          document was called for from has submitted it.
        </p>
        {queryLetters.length > 0 && (
          <div className="mb-3">
            <div className="small fw-semibold mb-2">
              <i className="bi bi-file-earmark-pdf me-1" />
              Query letter issued with this additional-document request
            </div>
            {queryLetters.map((h, i) => (
              <div className="d-flex flex-wrap gap-2 align-items-center" key={`ad-q-${h.CompStatusID || i}`}>
                <span
                  className="small text-muted rich-remark"
                  dangerouslySetInnerHTML={{ __html: sanitizeHtml(h.Remarks) || 'Query letter' }}
                />
                <a className="btn btn-sm btn-outline-primary" href={`/documents/${h.Attachment}`} target="_blank" rel="noreferrer">
                  <i className="bi bi-eye me-1" />View
                </a>
                <a className="btn btn-sm btn-outline-secondary" href={`/documents/${h.Attachment}`} download>
                  <i className="bi bi-download me-1" />Download
                </a>
              </div>
            ))}
          </div>
        )}
        <form onSubmit={submitAdditionalDocument} className="mb-0">
          <div className="mb-3">
            <label className="form-label small fw-semibold">Additional Document <span className="text-danger">*</span></label>
            <input
              type="file"
              className="form-control"
              accept=".pdf"
              onChange={(e) => setAdmFile(e.target.files[0] || null)}
            />
          </div>
          <div className="mb-3">
            <label className="form-label small fw-semibold">Remarks <span className="text-danger">*</span></label>
            <RichEditor value={admRemarks} onChange={setAdmRemarks} required />
          </div>
          <button type="submit" className="btn btn-primary w-100" disabled={admBusy}>
            {admBusy && <span className="spinner-border spinner-border-sm me-1" role="status" aria-hidden="true" />}
            <i className="bi bi-send me-1" />Submit Additional Document
          </button>
        </form>
      </div>
    </div>
  );
}

// Shown to a party that has already furnished the additional document while
// the case still awaits the document from the other party/parties.
function AdditionalDocumentSubmittedCard({ role }) {
  return (
    <div className="card ds-card mb-4">
      <div className="card-header">
        <div className="card-title">
          <i className="bi bi-check2-circle" />
          Additional Document Submitted by {AD_PARTY_TITLE[role] || 'the Party'}
        </div>
      </div>
      <div className="card-body">
        <div className="alert alert-success small mb-0">
          <i className="bi bi-check2-circle me-1" />
          You have already furnished the additional document. The complaint moves forward once the
          remaining party/parties have done the same.
        </div>
      </div>
    </div>
  );
}

export default function ComplaintDetail() {
  const { id } = useParams();
  const navigate = useNavigate();
  const { user } = useAuth();
  const [c, setC] = useState(null);
  const [loading, setLoading] = useState(true);
  const [soMembers, setSoMembers] = useState([]);
  const [soId, setSoId] = useState('');
  const [ddRemarks, setDdRemarks] = useState('');
  const [ddFile, setDdFile] = useState(null);
  const [ddBusy, setDdBusy] = useState(false);
  const [officers, setOfficers] = useState([]);
  const [soNatureOption, setSoNatureOption] = useState('');
  const [soNatureOther, setSoNatureOther] = useState('');
  const [soClubbing, setSoClubbing] = useState('Registration');
  const [soRemarks, setSoRemarks] = useState('');
  const [soFile, setSoFile] = useState(null);
  const [soAction, setSoAction] = useState('');
  const [soDefectCatalog, setSoDefectCatalog] = useState([]);
  const [soDefectColumns, setSoDefectColumns] = useState(DEFECT_COLUMN_OPTIONS);
  const [soDefectCodes, setSoDefectCodes] = useState([]);
  const [soDefectSearch, setSoDefectSearch] = useState('');
  const [soOtherDefect, setSoOtherDefect] = useState(false);
  const [soCustomDefect, setSoCustomDefect] = useState({
    question: '',
    relevantColumn: '',
    communication: '',
  });
  const soAutoCommunicationRef = useRef('');
  const [soOfficer, setSoOfficer] = useState('');
  const [soBusy, setSoBusy] = useState(false);
  const [soSimilarCandidates, setSoSimilarCandidates] = useState([]);
  const [soSimilarLinked, setSoSimilarLinked] = useState([]);
  const [soPrimarySimilar, setSoPrimarySimilar] = useState('');
  const [soSimilarLoading, setSoSimilarLoading] = useState(false);
  const [soMarkSimilar, setSoMarkSimilar] = useState('');
  const [soMarkedSimilarFlag, setSoMarkedSimilarFlag] = useState(false);
  const [soHasPreviousComplaints, setSoHasPreviousComplaints] = useState(null);
  const [soSelectedPreviousComp, setSoSelectedPreviousComp] = useState('');
  const [ddClubbingDecision, setDdClubbingDecision] = useState('');
  const [ddClubbingRemarks, setDdClubbingRemarks] = useState('');
  const [ddClubbingBusy, setDdClubbingBusy] = useState(false);
  const [cmDecision, setCmDecision] = useState('');
  const [cmRemarks, setCmRemarks] = useState('');
  const [cmBusy, setCmBusy] = useState(false);
  const [soComFile, setSoComFile] = useState(null);
  const [soComRemarks, setSoComRemarks] = useState('');
  const [soComBody, setSoComBody] = useState('');
  const [soComBusy, setSoComBusy] = useState(false);
  const [clubbedComplaintsList, setClubbedComplaintsList] = useState([]);
  // Details of a clubbed / closed complaint opened in the "view details" modal.
  const [clubbedModal, setClubbedModal] = useState(null);
  const [defectPanelOpen, setDefectPanelOpen] = useState(false);
  const [roMembers, setRoMembers] = useState([]);
  const [bodMembers, setBodMembers] = useState([]);
  const [committees, setCommittees] = useState([]);
  const [wfCommittee, setWfCommittee] = useState('');
  // Rule 5(4) - the Director's decision on a new complaint against a previous one.
  const [dd54Choice, setDd54Choice] = useState('');
  // Rule 6 - withdrawal of a complaint.
  const [wdRemarks, setWdRemarks] = useState('');
  const [wdFile, setWdFile] = useState(null);
  const [wdBusy, setWdBusy] = useState(false);
  const [placeChoice, setPlaceChoice] = useState('');
  const [primaFacie, setPrimaFacie] = useState('');
  const [placeRemarks, setPlaceRemarks] = useState('');
  const [placeBusy, setPlaceBusy] = useState(false);
  const [ddMembers, setDdMembers] = useState([]);
  const [voMembers, setVoMembers] = useState([]);
  const [scSheet, setScSheet] = useState({});
  const [sheetOpen, setSheetOpen] = useState(false);
  const [scBusy, setScBusy] = useState(false);
  const [woDecision, setWoDecision] = useState('');
  const [woDdId, setWoDdId] = useState('');
  const [woRemarks, setWoRemarks] = useState('');
  const [woBusy, setWoBusy] = useState(false);
  const [hardCopyDate, setHardCopyDate] = useState('');
  const [hardCopyDecision, setHardCopyDecision] = useState('');
  const [hardCopyBusy, setHardCopyBusy] = useState(false);
  const [extraDocFile, setExtraDocFile] = useState(null);
  const [extraDocBusy, setExtraDocBusy] = useState(false);
  const popup = usePopups();

  useEffect(() => {
    api
      .get(`/complaints/${id}`)
      .then((res) => setC(res.data))
      .catch(() => navigate('/complaints'))
      .finally(() => setLoading(false));
    api
      .get('/masters/6?option1=5')
      .then((res) => setSoMembers(res.data || []))
      .catch(() => {});
    api
      .get('/masters/6?option1=7')
      .then((res) => setOfficers(res.data || []))
      .catch(() => {});
    api
      .get('/masters/6?option1=10')
      .then((res) => setRoMembers(res.data || []))
      .catch(() => {});
    api
      .get('/masters/6?option1=6')
      .then((res) => setBodMembers(res.data || []))
      .catch(() => {});
    api
      .get('/masters/6?option1=4')
      .then((res) => setDdMembers(res.data || []))
      .catch(() => {});
    api
      .get('/masters/6?option1=13')
      .then((res) => setVoMembers(res.data || []))
      .catch(() => {});
    api
      .get('/masters/14')
      .then((res) => setCommittees(res.data || []))
      .catch(() => {});
    api
      .get('/complaints/defect-catalog')
      .then((res) => {
        setSoDefectCatalog(res.data?.defects || []);
        setSoDefectColumns(res.data?.columns?.length ? res.data.columns : DEFECT_COLUMN_OPTIONS);
      })
      .catch(() => setSoDefectCatalog([]));
  }, [id, navigate]);

  useEffect(() => {
    if (c && c.CompID) {
      api.get(`/complaints/${c.CompID}/clubbed-list`).then((res) => setClubbedComplaintsList(res.data || [])).catch(() => setClubbedComplaintsList([]));
    }
  }, [c]);

  useEffect(() => {
    if (soAction !== 'defect') return;
    const custom = soOtherDefect && soCustomDefect.question.trim()
      ? [{ ...soCustomDefect, code: 'OTHER', label: soCustomDefect.question.trim() }]
      : [];
    const generated = buildDefectCommunicationHtml(soDefectCodes, soDefectCatalog, custom);
    const previousSignature = communicationSignature(soAutoCommunicationRef.current);
    setSoRemarks((prev) =>
      !prev || communicationSignature(prev) === previousSignature ? generated : prev
    );
    soAutoCommunicationRef.current = generated;
  }, [soAction, soDefectCodes, soDefectCatalog, soOtherDefect, soCustomDefect]);

  useEffect(() => {
    if (c) {
      setSoNatureOption(c.NatureOfAllegation || '');
      setSoNatureOther(c.NatureDatails || '');
      if (c.ScrutinySheet) {
        try {
          const parsed = JSON.parse(c.ScrutinySheet);
          const entityVal = parsed.entity || c.EntityMisconduct || '';
          const hasEntity = parsed.hasEntity !== undefined ? String(parsed.hasEntity) : (entityVal ? '1' : '0');
          setScSheet({ ...parsed, hasEntity, entity: hasEntity === '1' ? entityVal : '' });
        } catch {
          const entityVal = c.EntityMisconduct || '';
          setScSheet({ entity: entityVal, hasEntity: entityVal ? '1' : '0' });
        }
      } else {
        // Nothing saved yet - pull the auto-filled sheet so every factual cell
        // is already populated before the Scrutiny Officer starts.
        const entityVal = c.EntityMisconduct || '';
        setScSheet({ entity: entityVal, hasEntity: entityVal ? '1' : '0' });
        api
          .get(`/complaints/${id}/scrutiny/prefill`)
          .then((res) => setScSheet((prev) => ({
            ...(res.data || {}),
            hasEntity: prev.hasEntity,
            entity: prev.hasEntity === '1' ? (prev.entity || entityVal) : '',
          })))
          .catch(() => {});
      }
    }
  }, [c]);

  const goBack = () => {
    if (window.history.length > 1) {
      navigate(-1);
    } else {
      navigate('/complaints');
    }
  };

  const reload = () => api.get(`/complaints/${id}`).then((res) => setC(res.data)).catch(() => {});

  const markHardCopyReceived = async () => {
    if (hardCopyDecision !== 'yes') {
      popup.warning('Please select "Yes" for Hard Copy Received.');
      return;
    }
    if (!hardCopyDate) {
      popup.warning('Please enter the date of hard copy received.');
      return;
    }
    setHardCopyBusy(true);
    try {
      const { data } = await api.post(`/complaints/${id}/hard-copy`, { receivedDate: hardCopyDate });
      popup.success(`Hard copy received. Final complaint number: ${data.CompNo}`);
      setHardCopyDecision('');
      setHardCopyDate('');
      reload();
    } catch (ex) {
      popup.error(ex?.response?.data?.error || 'Failed to mark hard copy received.');
    } finally {
      setHardCopyBusy(false);
    }
  };

  const addComplaintDocument = async () => {
    if (!extraDocFile) {
      popup.warning('Please choose a document to upload.');
      return;
    }
    setExtraDocBusy(true);
    try {
      const uploaded = await uploadFile(extraDocFile, 'complaint-document');
      await api.post(`/complaints/${id}/documents`, {
        docUrl: uploaded.relativePath || uploaded.path || uploaded.filename,
        documentId: extraDocFile.name,
      });
      popup.success('Document added to the complaint.');
      setExtraDocFile(null);
      reload();
    } catch (ex) {
      popup.error(ex?.response?.data?.error || 'Failed to upload the document.');
    } finally {
      setExtraDocBusy(false);
    }
  };

  const sendHardCopyReminder = async () => {
    setHardCopyBusy(true);
    try {
      const { data } = await api.post(`/complaints/${id}/hard-copy-reminder`);
      popup.success(data.message || 'Reminder recorded.');
      reload();
    } catch (ex) {
      popup.error(ex?.response?.data?.error || 'Failed to send reminder.');
    } finally {
      setHardCopyBusy(false);
    }
  };

  // Rule 5(4) - open the details of any complaint that has been clubbed or
  // closed against this complaint (or the previous complaint it is clubbed
  // with) so that every one of them can be checked from here.
  const openClubbedComplaint = async (compId) => {
    if (!compId) return;
    setClubbedModal({ loading: true, data: null, error: '' });
    try {
      const res = await api.get(`/complaints/${compId}`);
      setClubbedModal({ loading: false, data: res.data, error: '' });
    } catch (ex) {
      setClubbedModal({
        loading: false,
        data: null,
        error: ex?.response?.data?.error || 'Could not load the complaint details.',
      });
    }
  };

  const closeClubbedModal = () => setClubbedModal(null);

  const wfMembers = { so: soMembers, vo: voMembers, officer: officers, ro: roMembers, bod: bodMembers };

  const workflowTransition = async ({ statusId, userToId, remarks, file, commonField, decisionValue, clubbedWithCompId }) => {
    let attachment = null;
    if (file) {
      const up = await uploadFile(file, 'workflow');
      attachment = up.path || up.filename || null;
    }
    let targetStatus = statusId;
    if (targetStatus === 'RETURN_TO_PREV') {
      // Rule 6: declining the withdrawal returns the complaint to the stage it
      // was at when the letter of withdrawal was received.
      targetStatus = rule6ReturnStatus(c?.statusHistory);
    }
    await api.post(`/complaints/${id}/status`, {
      statusId: targetStatus,
      userToId: userToId || undefined,
      remarks,
      attachment,
      commonField,
      decisionValue,
      clubbedWithCompId,
    });
    reload();
  };

  const scSheetSaved = !!(c?.ScrutinySheet && c.ScrutinySheet.trim());

  const saveScrutinySheet = async () => {
    if (scSheet?.hasEntity === '1' && !String(scSheet?.entity || '').trim()) {
      popup.warning('Please enter the Entity involved.');
      return;
    }
    if (scSheet?.isAudioVideo === '1') {
      if (!Array.isArray(scSheet.audioVideo) || scSheet.audioVideo.length === 0) {
        popup.warning('Please upload Audio/Video Evidence.');
        return;
      }
    }
    if (!scSheet || !Object.keys(scSheet).some((k) => String(scSheet[k] || '').trim() !== '')) {
      popup.warning('Please fill the Entity & Audio/Video details before submitting.');
      return;
    }
    setScBusy(true);
    try {
      await api.put(`/complaints/${id}/scrutiny`, {
        entityMisconduct: scSheet.hasEntity === '1' ? String(scSheet.entity || '').trim() : '',
        natureOfAllegation: soNatureOption,
        natureDetails: soNatureOther.trim(),
        isAudioVideo: scSheet.isAudioVideo === '1' ? '1' : '0',
        audioVideo: Array.isArray(scSheet.audioVideo) ? scSheet.audioVideo : [],
        digitalEvidenceCert: String(scSheet.digitalEvidenceCert || '').trim(),
        scrutinySheet: scSheet,
      });
      popup.success('Details submitted successfully');
      setSheetOpen(false);
      reload();
    } catch (ex) {
      popup.error(ex?.response?.data?.error || 'Failed to save details. Please try again.');
    } finally {
      setScBusy(false);
    }
  };

  const clearScrutinySheet = () => {
    if (!window.confirm('Clear every entry on this sheet?')) return;
    setScSheet({});
  };

  // DC Flow #104/#123: the Vetting Officer (VO) reviews the SO's recommendation.
  //   Agree    -> Status 5 (Recommendation to DD) - the DD decides Agree/Disagree.
  //   Disagree -> Status 2 (Scrutiny) back to the SO for further action.
  const submitWO = async (e) => {
    e.preventDefault();
    if (!woDecision) {
      popup.warning('Please select one of the option.');
      return;
    }
    if (woDecision === 'agree' && !woDdId) {
      popup.warning('Please select the Director Discipline (DD).');
      return;
    }
    if (!woRemarks.trim()) {
      popup.warning('Please enter remarks.');
      return;
    }
    setWoBusy(true);
    try {
      const rec = (c.statusHistory || []).find((h) => Number(h.StatusID) === 124) || null;
      const targetId = woDecision === 'agree' ? 5 : 2;
      const userToId = woDecision === 'agree' ? Number(woDdId) : null;
      await api.post(`/complaints/${id}/status`, {
        statusId: targetId,
        userToId,
        remarks: woRemarks.trim(),
        commonField: rec ? rec.CommonField : undefined,
      });
      popup.success('Action taken successfully');
      setWoDecision('');
      setWoDdId('');
      setWoRemarks('');
      reload();
    } catch (ex) {
      popup.error(ex?.response?.data?.error || 'Failed to take action. Please try again.');
    } finally {
      setWoBusy(false);
    }
  };

  const assignToSO = async (e) => {
    e.preventDefault();
    if (!soId) {
      popup.warning('Please select an SO member.');
      return;
    }
    if (ddFile) {
      const ext = ddFile.name.split('.').pop().toLowerCase();
      if (ext !== 'pdf') {
        popup.warning('Only .pdf file format supported.');
        return;
      }
      if (ddFile.size > 20 * 1024 * 1024) {
        popup.warning('Total File Size should be less than 20 MB.');
        return;
      }
    }
    setDdBusy(true);
    try {
      let attachment = null;
      if (ddFile) {
        const up = await uploadFile(ddFile, 'ddtoSO');
        attachment = up.path || up.filename || null;
      }
      await api.post(`/complaints/${id}/status`, {
        statusId: 2,
        userToId: Number(soId),
        remarks: ddRemarks || null,
        attachment,
      });
      popup.success('Assigned To SO Successfully...');
      setDdRemarks('');
      setDdFile(null);
      setSoId('');
      reload();
    } catch (ex) {
      popup.error(ex?.response?.data?.error || 'Failed To Assign. Please try again.');
    } finally {
      setDdBusy(false);
    }
  };

  const loadSimilarCandidates = async () => {
    setSoSimilarLoading(true);
    try {
      const res = await api.get(`/complaints/${id}/similar-candidates`);
      const filtered = (res.data || []).filter((x) => {
        const status = Number(x.StatusID);
        if ([13, 14, 66, 68, 69, 123, 125, 126, 127, 128, 129, 130].includes(status)) return false;
        if (x.ClubbedWithCompID) return false;
        if (Number(x.ClubbedAgainstCount) > 0) return false;
        return true;
      });
      setSoSimilarCandidates(filtered);
      setSoHasPreviousComplaints(filtered.length > 0);
      // A link created earlier (even on a previous visit or from the other side)
      // must stay visible so the SO can see the marked complaint and choose the
      // clubbing / closure recommendation without re-marking it.
      const linkedFromDetail = (c?.similarCases || []).map((sc) => Number(sc.SimilarCompID));
      const linked = filtered
        .filter((x) => Number(x.IsLinked) === 1 || linkedFromDetail.includes(Number(x.CompID)))
        .map((x) => Number(x.CompID));
      setSoSimilarLinked(linked);
      setSoPrimarySimilar(linked.length ? String(linked[0]) : '');
      setSoSelectedPreviousComp((prev) => {
        if (linked.length) return String(linked[0]);
        return filtered.some((x) => String(x.CompID) === String(prev)) ? prev : '';
      });
      setSoMarkedSimilarFlag((prev) => linked.length > 0 || prev);
      if (linked.length) {
        setSoMarkSimilar('');
        setSoAction('');
      }
    } catch {
      setSoSimilarCandidates([]);
      setSoHasPreviousComplaints(null);
    } finally {
      setSoSimilarLoading(false);
    }
  };

  const toggleSimilar = (cid) => {
    const next = soSimilarLinked.includes(cid) ? soSimilarLinked.filter((x) => x !== cid) : [...soSimilarLinked, cid];
    setSoSimilarLinked(next);
    if (!next.includes(Number(soPrimarySimilar))) setSoPrimarySimilar(next.length ? String(next[0]) : '');
  };

   const submitSoAction = async (e) => {
     e.preventDefault();
     if (!soAction) {
       popup.warning('Please select one of the option.');
       return;
     }
     if (!soNatureOption) {
       popup.warning('Please select the Nature of Allegation.');
       return;
     }
     if (soNatureOption === 'Other' && !soNatureOther.trim()) {
       popup.warning('Please enter the Nature details.');
       return;
     }
     const customDefects = soOtherDefect
       ? [{
           question: soCustomDefect.question.trim(),
           relevantColumn: soCustomDefect.relevantColumn.trim(),
           communication: soCustomDefect.communication.trim(),
         }]
       : [];
     if (soAction === 'defect' && soDefectCodes.length === 0 && customDefects.length === 0) {
       popup.warning('Please select at least one defect or add an Other defect.');
       return;
     }
     if (soAction === 'defect' && soOtherDefect && !customDefects[0].question) {
       popup.warning('Please enter the defect question for the Other option.');
       return;
     }
     if (soAction === 'defect' && soOtherDefect && !customDefects[0].relevantColumn) {
       popup.warning('Please specify the relevant column / input for the Other defect.');
       return;
     }
     if (!soRemarks.trim()) {
       popup.warning('Please enter remarks.');
       return;
     }
     if (!isFirstComplaint && !soMarkedSimilarFlag && soMarkSimilar !== 'no') {
       popup.warning('Please mark a similar complaint or select No.');
       return;
     }
     if (soMarkSimilar === 'yes' && !soMarkedSimilarFlag) {
       popup.warning('Please select and mark the previous complaint as similar.');
       return;
     }
     if (soAction === 'similar' && soSimilarLinked.length === 0) {
       popup.warning('Please select at least one similar complaint.');
       return;
     }
     if (soAction === 'similar' && !soPrimarySimilar) {
       popup.warning('Please select the previous complaint whose stage this complaint should follow.');
       return;
     }
     if (soAction === 'recommendDD' && !soClubbing) {
       popup.warning('Please select Recommendation Clubbing/Closure.');
       return;
     }
      if (soAction === 'assignOfficer' && !soOfficer) {
        popup.warning('Please select a Officer.');
        return;
      }

    if (soFile) {
      const ext = soFile.name.split('.').pop().toLowerCase();
      if (ext !== 'pdf') {
        popup.warning('Only .pdf file format supported.');
        return;
      }
      if (soFile.size > 20 * 1024 * 1024) {
        popup.warning('Total File Size should be less than 20 MB.');
        return;
      }
    }
    setSoBusy(true);
    try {
      if (soAction === 'similar') {
        await api.put(`/complaints/${id}/similar`, {
          compIds: soSimilarLinked,
          primaryCompId: Number(soPrimarySimilar),
        });
        popup.success('Marked as similar; complaint moved to the same stage as the previous complaint.');
        setSoRemarks('');
        setSoAction('');
        setSoSimilarCandidates([]);
        setSoSimilarLinked([]);
        setSoPrimarySimilar('');
        setSoMarkSimilar('');
        setSoMarkedSimilarFlag(false);
        setSoSelectedPreviousComp('');
        reload();
        return;
      }
      await api.put(`/complaints/${id}/scrutiny`, {
        entityMisconduct: scSheet?.hasEntity === '1' ? String(scSheet?.entity || '').trim() : '',
        natureOfAllegation: soNatureOption,
        natureDetails: soNatureOther.trim(),
      });
      let attachment = null;
      if (soFile) {
        const up = await uploadFile(soFile, 'soaction');
        attachment = up.path || up.filename || null;
      }
      let statusId;
      let userToId = null;
      if (soAction === 'defect') {
        statusId = 3;
        userToId = c.UserID;
      } else if (soAction === 'recommendDD') {
        // DC Flow #103: NO DEFECT -> Recommend to WO (Status 124). The backend
        // resolves the fixed Working Officer and auto-approves the recommendation,
        // forwarding it straight to the Director Discipline (Status 5).
        statusId = 124;
        userToId = null;
      } else {
        statusId = 53;
        userToId = Number(soOfficer);
      }
      // Rule 5(4) - when the SO recommends clubbing / closure against a
      // previous complaint the link is written on the complaint so that the
      // DD can see which complaint has been clubbed (or closed) with which.
      const prevCompId = Number(soSelectedPreviousComp || soPrimarySimilar || 0) || null;
      const prevCandidate = prevCompId
        ? soSimilarCandidates.find((x) => Number(x.CompID) === prevCompId)
        : null;
      const isClubbingRecommendation = soAction === 'recommendDD' && soClubbing !== 'Registration';
      const clubbedWithCompId = isClubbingRecommendation ? prevCompId : undefined;
      const clubRule =
        isClubbingRecommendation && prevCompId ? deriveRule54(prevCandidate?.StatusID) : undefined;
      const statusRes = await api.post(`/complaints/${id}/status`, {
        statusId,
        userToId,
        remarks: soRemarks.trim(),
        attachment,
        defects: soAction === 'defect' ? soDefectCodes : undefined,
        customDefects: soAction === 'defect' ? customDefects : undefined,
        commonField: soAction === 'recommendDD' ? soClubbing : undefined,
        clubbedWithCompId,
        clubRule,
      });
      popup.success(
        statusRes.data?.autoForwarded
          ? 'Recommendation auto-approved by the Vetting Officer and forwarded to the Director Discipline.'
          : 'Action taken successfully...'
      );
      setSoRemarks('');
      setSoFile(null);
      setSoAction('');
      setSoDefectCodes([]);
      setSoDefectSearch('');
      setSoOtherDefect(false);
      setSoCustomDefect({ question: '', relevantColumn: '', communication: '' });
      soAutoCommunicationRef.current = '';
      setSoOfficer('');
      setSoNatureOption('');
      setSoNatureOther('');
      setSoClubbing('Registration');
      setSoSimilarCandidates([]);
      setSoSimilarLinked([]);
      setSoPrimarySimilar('');
      setSoMarkSimilar('');
      setSoMarkedSimilarFlag(false);
      setSoSelectedPreviousComp('');
      reload();
    } catch (ex) {
      popup.error(ex?.response?.data?.error || 'Failed to take action. Please try again.');
    } finally {
      setSoBusy(false);
    }
  };

  // Status 5 - the Director Discipline decides on the recommendation forwarded
  // by the Vetting Officer (DC Flow #103/#104/#123). The decision is driven by
  // the recommendation type chosen by the SO/WO:
  //   Registration              -> Agree registration (status 50) or send it back
  //                                to the SO (status 2).
  //   Clubbing before Director  -> Agree clubs it (status 66, the SO communicates
  //                                the decision) or Disagree returns it to the SO
  //                                (status 4).
  //   Clubbing before Committee -> Agree places it before the selected Committee /
  //                                Board of Discipline (status 69) or Disagree
  //                                returns it to the SO (status 4).
  //   Closure before Committee  -> Agree places it before the Committee for
  //                                closure (status 68) or Disagree returns it to
  //                                the SO (status 4).
  const submitDDDecision = async (e) => {
    e.preventDefault();
    if (!dd54Choice) {
      popup.warning('Please select one of the option.');
      return;
    }
    if (isCommitteeRecommendation && dd54Choice === 'agree' && !wfCommittee) {
      popup.warning('Please select the Committee / Board of Discipline.');
      return;
    }
    if (!ddClubbingRemarks.trim()) {
      popup.warning('Please enter remarks.');
      return;
    }
    // The SO who made the recommendation receives the case back. The status-124
    // row records UserID = the SO; the status-5 row falls back to the same.
    const history = c.statusHistory || [];
    const soUserRow =
      history.find((h) => Number(h.StatusID) === 124) ||
      history.find((h) => Number(h.StatusID) === 5) ||
      null;
    const soUserId = soUserRow?.UserID || null;
    const remarks = ddClubbingRemarks.trim();
    const agree = dd54Choice === 'agree';

    let target;
    let msg;
    let commonField;
    let userToId;
    if (soRecType === 'Registration') {
      if (agree) {
        target = 50;
        userToId = soUserId || undefined;
        msg = 'Recommendation agreed. The SO will send the query for the Respondent\'s written statement.';
      } else {
        target = 2;
        userToId = soUserId || undefined;
        msg = 'Sent back to the SO for further action.';
      }
    } else if (soRecType === 'Clubbing before Director') {
      if (agree) {
        target = 66;
        userToId = soUserId || undefined;
        msg = 'Clubbing agreed. The SO will communicate the decision to the complainant and the respondent.';
      } else {
        target = 4;
        userToId = soUserId || undefined;
        msg = 'Not agreed. Sent back to the SO for further action.';
      }
    } else if (soRecType === 'Clubbing before Committee') {
      if (agree) {
        target = 69;
        commonField = `Clubbing before Committee | placed before ${wfCommittee}`;
        msg = `Placed before ${wfCommittee} for the clubbing decision.`;
      } else {
        target = 4;
        userToId = soUserId || undefined;
        msg = 'Not agreed. Sent back to the SO for further action.';
      }
    } else {
      // Closure before Committee
      if (agree) {
        target = 68;
        commonField = `Closure before Committee | placed before ${wfCommittee}`;
        msg = `Placed before ${wfCommittee} for closure.`;
      } else {
        target = 4;
        userToId = soUserId || undefined;
        msg = 'Not agreed. Sent back to the SO for further action.';
      }
    }
    setDdClubbingBusy(true);
    try {
      const decisionRes = await api.post(`/complaints/${id}/status`, {
        statusId: target,
        userToId,
        remarks: `${remarks} - DD ${agree ? 'Agreed to' : 'Disagreed with'} ${soRecType}`,
        commonField,
      });
      popup.success(decisionRes.data?.message || msg);
      setDd54Choice('');
      setWfCommittee('');
      setDdClubbingRemarks('');
      reload();
    } catch (ex) {
      popup.error(ex.response?.data?.error || 'Failed to submit decision. Please try again.');
    } finally {
      setDdClubbingBusy(false);
    }
  };

  // Rule 6 - the complainant e-mails a letter of withdrawal. The Director then
  // places it before the Board of Discipline / Committee, which may permit the
  // withdrawal at any stage. Proviso: while the Director has not yet formed his
  // prima facie opinion it must be placed before the Board of Discipline.
  const submitWithdrawal = async (e) => {
    e.preventDefault();
    if (!wdFile) {
      popup.warning('Please attach the letter of withdrawal.');
      return;
    }
    const ext = wdFile.name.split('.').pop().toLowerCase();
    if (ext !== 'pdf') {
      popup.warning('Only .pdf file format supported.');
      return;
    }
    if (wdFile.size > 20 * 1024 * 1024) {
      popup.warning('Total File Size should be less than 20 MB.');
      return;
    }
    if (!wdRemarks.trim()) {
      popup.warning('Please enter the reason for withdrawal.');
      return;
    }
    setWdBusy(true);
    try {
      const up = await uploadFile(wdFile, 'withdrawal');
      const attachment = up.path || up.filename || null;
      // `from=<status>` records the stage the complaint must return to if the
      // Board of Discipline / Committee declines the withdrawal.
      await api.post(`/complaints/${id}/status`, {
        statusId: 127,
        remarks: `${wdRemarks.trim()} - Letter of withdrawal received`,
        attachment,
        commonField: `Rule 6 | from=${Number(c.StatusID)}`,
      });
      popup.success('Letter of withdrawal received. The Director Discipline will place it before the Board of Discipline / Committee.');
      setWdRemarks('');
      setWdFile(null);
      reload();
    } catch (ex) {
      popup.error(ex.response?.data?.error || 'Failed to submit the letter of withdrawal. Please try again.');
    } finally {
      setWdBusy(false);
    }
  };

  const submitRule6Placement = async (e) => {
    e.preventDefault();
    if (!placeRemarks.trim()) {
      popup.warning('Please enter remarks.');
      return;
    }
    const pf = primaFacie || primaFacieDefault;
    if (pf === 'no' && placeChoice === 'committee') {
      popup.warning('Until the prima facie opinion is formed the complaint must be placed before the Board of Discipline.');
      return;
    }
    const target = placeEffective === 'committee' ? 129 : 128;
    setPlaceBusy(true);
    try {
      await api.post(`/complaints/${id}/status`, {
        statusId: target,
        remarks: `${placeRemarks.trim()} - Letter of withdrawal placed before the ${
          target === 129 ? 'Committee' : 'Board of Discipline'
        } (prima facie opinion ${pf})`,
        commonField: `Rule 6 | from=${rule6From}`,
      });
      popup.success(`Letter of withdrawal placed before the ${target === 129 ? 'Committee' : 'Board of Discipline'}.`);
      setPlaceRemarks('');
      setPlaceChoice('');
      setPrimaFacie('');
      reload();
    } catch (ex) {
      popup.error(ex.response?.data?.error || 'Failed to place the withdrawal. Please try again.');
    } finally {
      setPlaceBusy(false);
    }
  };

  // Clubbing / closure referred to a Committee (status 68 'Recommended to
  // Committee for Closure' and 69 'Recommendation to Committee from DD').
  //   Agree    -> status 66 (Clubbing Decision Communication) back to the SO,
  //               who attaches the letter and communicates it (status 123).
  //   Disagree -> status 2 (Scrutiny) back to the SO for further action.
  const submitCommitteeClubbing = async (e) => {
    e.preventDefault();
    if (!cmDecision) {
      popup.warning('Please select Agree or Disagree.');
      return;
    }
    if (!cmRemarks.trim()) {
      popup.warning('Please enter remarks.');
      return;
    }
    // Who must receive the clubbing decision. A status-2 (Scrutiny) row records
    // UserID = the officer who sent it back (usually the DD) and UserToID = the
    // SO it was returned to, so the SO is the assignee. When the case has not
    // yet come back, fall back to the recommending SO on the status-124 row
    // (UserID = SO, UserToID = Vetting Officer).
    const history = c.statusHistory || [];
    const latestScrutiny = history
      .filter((h) => Number(h.StatusID) === 2 && h.UserToID)
      .sort((a, b) => new Date(b.StatusDate) - new Date(a.StatusDate))[0];
    const recommendingSo = [...history].reverse().find((h) => Number(h.StatusID) === 124);
    const soUserId =
      (latestScrutiny && Number(latestScrutiny.UserToID)) ||
      (recommendingSo && Number(recommendingSo.UserID)) ||
      null;
    if (!soUserId) {
      popup.warning('Could not work out which SO holds this case. Please contact the administrator.');
      setCmBusy(false);
      return;
    }
    const agree = cmDecision === 'agree';
    const target = agree ? 66 : 2;
    setCmBusy(true);
    try {
      await api.post(`/complaints/${id}/status`, {
        statusId: target,
        userToId: soUserId || undefined,
        remarks: `${cmRemarks.trim()} - Committee ${agree ? 'Agreed' : 'Disagreed'} to ${soRecType}`,
      });
      popup.success(
        agree
          ? 'Agreed successfully. Complaint sent to the SO to communicate the decision to the Respondent & Complainant.'
          : 'Disagreed successfully. Complaint sent back to the SO for further action.'
      );
      setCmDecision('');
      setCmRemarks('');
      reload();
    } catch (ex) {
      popup.error(ex.response?.data?.error || 'Failed to submit decision. Please try again.');
    } finally {
      setCmBusy(false);
    }
  };

  // SO communicates the clubbing decision (status 66) by attaching a letter
  // and sending it to the respondent and the complainant -> status 123.
  // The letter is built in the CommunicationEditor - the "From" block is auto
  // filled and locked, only the middle of the letter can be changed.
  const submitSoCommunication = async (e) => {
    e.preventDefault();
    if (!soComBody.replace(/<[^>]*>/g, ' ').replace(/&nbsp;/g, ' ').trim()) {
      popup.warning('Please type the communication.');
      return;
    }
    if (!soComFile) {
      popup.warning('Please attach the letter.');
      return;
    }
    const ext = soComFile.name.split('.').pop().toLowerCase();
    if (ext !== 'pdf') {
      popup.warning('Only .pdf file format supported.');
      return;
    }
    if (soComFile.size > 20 * 1024 * 1024) {
      popup.warning('Total File Size should be less than 20 MB.');
      return;
    }
    setSoComBusy(true);
    try {
      const up = await uploadFile(soComFile, 'soaction');
      const attachment = up.path || up.filename || null;
      const ddUserId = (c.statusHistory || []).find((h) => Number(h.StatusID) === 5)?.UserToID || null;
      await api.post(`/complaints/${id}/status`, {
        statusId: 123,
        userToId: ddUserId || undefined,
        remarks: soComRemarks.trim(),
        attachment,
      });
      popup.success('Letter sent to Respondent & Complainant successfully...');
      setSoComRemarks('');
      setSoComBody('');
      setSoComFile(null);
      reload();
    } catch (ex) {
      popup.error(ex.response?.data?.error || 'Failed to send letter. Please try again.');
    } finally {
      setSoComBusy(false);
    }
  };

  const downloadPdf = async (kind) => {
    try {
      const res = await api.get(`/complaints/${id}/${kind}/pdf`, { responseType: 'blob' });
      const url = window.URL.createObjectURL(new Blob([res.data], { type: 'application/pdf' }));
      const a = document.createElement('a');
      a.href = url;
      const baseName = String((c && c.CompNo) || id).replace(/[\\/]/g, '_');
      const names = {
        compilation: `Compilation_${baseName}.pdf`,
        scrutiny: `ScrutinySheet_${baseName}.pdf`,
        'defect-sheet': `DefectSheet_${baseName}.pdf`,
      };
      a.download = names[kind] || `${baseName}.pdf`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      window.URL.revokeObjectURL(url);
    } catch {
      popup.error('PDF download failed. Please try again.');
    }
  };

  // Load similar complaints for every SO-facing scrutiny / rectification stage.
  // This must not depend on the scrutiny sheet being saved or on who last acted,
  // otherwise the "Mark Similar" candidates and the clubbing / closure options
  // stay hidden even when similar cases exist.
  useEffect(() => {
    if (!c) return;
    if (Number(user?.UserType) !== 5) return;
    if ([2, 4].includes(Number(c.StatusID))) {
      loadSimilarCandidates();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [c, user]);

  useEffect(() => {
    if (!c) return;
    const directComplainant = Number(c.UserID) === Number(user?.UserID);
    const pending = (c.defects || []).some(
      (defect) => !String(defect.ResponseRemark || '').trim() && !defect.ResponseAttachment && !defect.RespondedDate
    );
    if (directComplainant && Number(c.StatusID) === 3 && pending) {
      setDefectPanelOpen(true);
    } else if (!pending || Number(c.StatusID) !== 3) {
      setDefectPanelOpen(false);
    }
  }, [c, user]);

  if (loading) {
    return (
      <div className="d-flex align-items-center justify-content-center" style={{ minHeight: '40vh' }}>
        <div className="spinner-border text-primary" role="status">
          <span className="visually-hidden">Loading...</span>
        </div>
      </div>
    );
  }
  if (!c) return <div className="alert alert-warning">Complaint not found</div>;

  const days = daysSince(c.EntryDate);
  const ut = Number(user?.UserType);
  const isComplainantOnly = ut === 3;
  const perDays = c.perDetails?.PERSignDate ? daysSince(c.perDetails.PERSignDate) : null;
  const statusLabel = (name, sid) => (Number(sid) === 82 ? 'Hearing Decision' : statusText(name));
  const isComplainant = Number(c.UserID) === Number(user?.UserID);
  const isRespondent = !!(user?.Email && c.ResEmailID && String(c.ResEmailID).trim().toLowerCase() === String(user.Email).trim().toLowerCase());
  const isAnswerableMember = !!((c.answerable || []).find(
    (m) => m.MemEmailID && String(m.MemEmailID).trim().toLowerCase() === String(user?.Email || '').trim().toLowerCase()
  ));
  const isParty = isComplainant || isRespondent || isAnswerableMember;
  // Which party of this complaint is the logged in user? The API resolves it on
  // the server (it is the only place that knows the answerable members).
  const viewerRole =
    c.viewerRole ||
    (isComplainant ? 'complainant' : isRespondent ? 'respondent' : isAnswerableMember ? 'thirdparty' : null);
  // Additional document - who it was called for from and who is still to
  // furnish it. The complaint waits at status 51 until everyone has submitted.
  const adRequest = c.additionalDocumentRequest || null;
  const adPendingForViewer = !!(adRequest && viewerRole && (adRequest.Pending || []).includes(viewerRole));
  // Rule 5(4) - the complainant and the respondent only get to see the
  // complaint numbers of the complaints clubbed / closed with their complaint.
  // Every other detail of those complaints stays hidden from them. The first
  // complainant of a previous complaint and a complainant of any complaint
  // clubbed against this one are treated as parties as well.
  const userEmail = String(user?.Email || '').trim().toLowerCase();
  const isClubbedParty =
    isParty ||
    (!!c.ClubbedWithComplainantEmail &&
      String(c.ClubbedWithComplainantEmail).trim().toLowerCase() === userEmail) ||
    clubbedComplaintsList.some((cc) => Number(cc.UserID) === Number(user?.UserID));
  const showClubbingDetails = !isClubbedParty;
  // Rule 5(4) - complainants, respondents and third parties (answerable members)
  // only ever see the clubbing entry in the status history; every other entry
  // stays hidden from them. The API resolves this on the server as well.
  const viewerIsInternal =
    c.viewerIsInternal !== undefined && c.viewerIsInternal !== null
      ? !!c.viewerIsInternal
      : !([2, 3, 11].includes(ut) || isParty);
  // Internal staff (including the SO/WO who reopens a case) must see the full
  // status history. Only external parties get the restricted party view.
  const canViewAllHistory = viewerIsInternal;
  const canManageComplaintActions = [1, 4, 5, 6, 7, 8, 9, 10, 12, 13].includes(Number(ut));
  // Written statements filed by the answerable members of a firm complaint.
  const writtenStatements = (c.subStatus || []).filter((s) => Number(s.StatusID) === 16);
  const isExternalParty = !viewerIsInternal || isClubbedParty;
  const partyHistory = (() => {
    const rows = [...(c.statusHistory || [])];
    const hasClubbingRow = rows.some((h) => [66, 123].includes(Number(h.StatusID)));
    // The first complaint does not carry the clubbing status itself - the new
    // complaint points at it. Still show the party that their case was clubbed.
    if (!hasClubbingRow && (clubbedComplaintsList.length > 0 || c.ClubbedWithCompID)) {
      const first = clubbedComplaintsList[0];
      rows.push({
        StatusID: 123,
        StatusName: 'Clubbed',
        StatusDate: first?.EntryDate || c.EntryDate,
        ByUserName: '',
        Remarks: '',
        Attachment: null,
        IsSyntheticClubbing: true,
      });
    }
    return rows;
  })();
  const visibleHistory = canViewAllHistory
    ? (c.statusHistory || [])
    : isExternalParty
      ? partyHistory
      : (c.statusHistory || []).filter((h) => Number(h.UserID) === Number(user?.UserID));
  const offlineSubmission = (c.statusHistory || []).find((h) => Number(h.StatusID) === 134) || null;
  // Files uploaded with the complaint itself. They are shown to the internal
  // staff (SO, DD, Admin, ...) so every input filed by the complainant is
  // reachable directly from the complaint detail page.
  const identityProofLabel = (() => {
    const map = { PAN: 'PAN Card', AADHAAR: 'Aadhaar Card', VOTER_ID: 'Voter ID Card', PASSPORT: 'Passport', DRIVING_LICENCE: 'Driving Licence', OTHER: 'Government ID' };
    return map[c.IdentityType] || (c.AadharNo ? 'PAN Card' : 'Identity Proof');
  })();
  const complaintAttachments = [
    ['AadharPhoto', `${identityProofLabel} Photo`],
    ['ComplaintantSignature', 'Complainant Signature'],
    ['RegulatorAttachment', 'Authorization Letter'],
    ['InvestigatingReport', 'Investigation Report'],
  ].filter(([key]) => c[key]);
  const complaintAttachmentCount = viewerIsInternal
    ? complaintAttachments.length + (c.BriefAttachment ? 1 : 0) + (c.MisconductAttachment ? 1 : 0)
    : 0;
  const clubbingRec = (c.statusHistory || []).find((h) => Number(h.StatusID) === 123) || null;
  const clubbingDocs = (c.statusHistory || []).filter(
    (h) => h.Attachment && [66, 68, 69, 123].includes(Number(h.StatusID))
  );
  const soRec =
    (c.statusHistory || []).find((h) => Number(h.StatusID) === 5) ||
    (c.statusHistory || []).find((h) => Number(h.StatusID) === 124) ||
    null;
  const soRecType = (() => {
    const t = (soRec?.CommonField || '').trim().toUpperCase();
    if (t === 'REGISTRATION') return 'Registration';
    if (t === 'CLUBBING BEFORE COMMITTEE') return 'Clubbing before Committee';
    if (t === 'CLOSURE BEFORE COMMITTEE') return 'Closure before Committee';
    if (t === 'CLUBBING BEFORE DIRECTOR') return 'Clubbing before Director';
    return 'Registration';
  })();
  const isCommitteeRecommendation = soRecType === 'Clubbing before Committee' || soRecType === 'Closure before Committee';
  // 68 = Recommended to Committee for Closure, 69 = Recommendation to Committee from DD.
  // The committee marks its decision here, which is the last missing leg of the clubbing flow.
  const isCommitteeStage = [68, 69].includes(Number(c.StatusID));
  const isCommitteeActor = [6, 8].includes(ut);
  const ddActionStatuses = [5, 10, 18, 24, 31, 125, 126, 127, 128, 129, 130];
  const activePanels = WORKFLOW_PANELS.filter((p) => p.roles.includes(ut) && p.statuses.includes(Number(c.StatusID)));
  const pendingDefectCount = (c.defects || []).filter(
    (defect) => !String(defect.ResponseRemark || '').trim() && !defect.ResponseAttachment && !defect.RespondedDate
  ).length;
  const hasPendingDefects = pendingDefectCount > 0;
  const hasDefectSheet = (c.defects || []).some(
    (defect) => String(defect.ResponseRemark || '').trim() || defect.ResponseAttachment || defect.RespondedDate
  );

  // An "action taken" window is valid only until the current user has actually
  // acted at the current status level. After that it stays hidden until the case
  // advances to the next reply stage. The newest history row decides who "acted".
  // "Marked as similar" is only an intermediate linking step - the SO still has
  // to choose the clubbing / closure recommendation at this stage.
  const latestHistory = (c.statusHistory || [])[0] || null;
  const isSimilarLinkStep =
    latestHistory && String(latestHistory.CommonField || '').toUpperCase() === 'MARKED_SIMILAR';
  const iActedAtCurrent =
    !!latestHistory && !isSimilarLinkStep &&
    Number(latestHistory.StatusID) === Number(c.StatusID) &&
    Number(latestHistory.UserID) === Number(user?.UserID);

  // The "Mark as similar" question only applies when this member already has an
  // earlier complaint. For the first complaint against the member it is hidden
  // and only the Defect / Registration options are offered.
  const isFirstComplaint = soHasPreviousComplaints === false;


  // Rule 6 - where the letter of withdrawal stands and where it must be placed.
  const withdrawalRow = (c.statusHistory || []).find((h) => Number(h.StatusID) === 127) || null;
  const rule6From = rule6ReturnStatus(c.statusHistory);
  const primaFacieDefault = hasPrimaFacie(rule6From) ? 'yes' : 'no';
  const primaFacieEffective = primaFacie || primaFacieDefault;
  const placeDefault = primaFacieEffective === 'yes' && [68, 69].includes(rule6From) ? 'committee' : 'bod';
  const placeEffective = placeChoice || placeDefault;
  const rule54Clause = c.ClubRule ? String(c.ClubRule).toLowerCase() : '';
  // The Rule 5(4) clause that governs the clubbing / closure decision on this
  // complaint - the clause recorded on the complaint, or the one that follows
  // from the recommendation made on it.
  const clubbingRuleText =
    (rule54Clause && RULE_54[rule54Clause]) || rule54TextFor(soRecType) || '';
  // Default text of the final communication letter (the From / closing blocks
  // are added by the CommunicationEditor).
  const soComDefaultBody = buildCommunicationBody({
    compNo: c.CompNo,
    resName: c.ResName,
    clubbedWithCompNo: c.ClubbedWithCompNo,
    entryDate: c.EntryDate,
  });

  return (
    <div className="complaint-detail-page">
      <div className="page-header">
        <div className="d-flex align-items-center gap-3">
          <button type="button" className="admin-btn-icon" onClick={goBack} aria-label="Go back">
            <i className="bi bi-arrow-left" />
          </button>
          <div>
            <h2 className="page-title mb-0">{c.CompNo}</h2>
            <p className="page-subtitle">
              {c.CompTypeName || 'Complaint'} · filed by {c.ComplainantName || '—'}
            </p>
            {viewerIsInternal && (
              <span
                className={`badge-soft ${offlineSubmission ? 'badge-soft-warning' : 'badge-soft-success'} mt-2`}
                title={offlineSubmission ? 'Filed offline by the Sub SO' : 'Filed online by the complainant'}
              >
                {offlineSubmission ? 'Offline complaint' : 'Online complaint'}
              </span>
            )}
          </div>
        </div>
        <div className="page-header-actions">
          <span className="header-date">Filed on {fmtDate(c.EntryDate)}</span>
          {perDays != null && (
            <span className="badge-soft badge-soft-warning" title={c.perDetails?.PERPlace || ''}>
              {perDays}d since PFO
            </span>
          )}
          {days != null && (
            <span className={`badge-soft ${days > 30 ? 'badge-soft-danger' : days > 15 ? 'badge-soft-warning' : 'badge-soft-success'}`}>
              {days}d in system
            </span>
          )}
          {(viewerIsInternal || viewerRole === 'complainant' || isComplainant) && (
            <button type="button" className="btn btn-outline-secondary btn-sm" onClick={() => downloadPdf('form')}>
              <i className="bi bi-download me-1" />Download Form
            </button>
          )}
          {hasDefectSheet && (viewerIsInternal || viewerRole === 'complainant' || isComplainant) && (
            <button type="button" className="btn btn-outline-secondary btn-sm" onClick={() => downloadPdf('defect-sheet')}>
              <i className="bi bi-file-earmark-arrow-down me-1" />Defect Sheet
            </button>
          )}
          {/* Scrutiny Sheet download is temporarily disabled (comment mode).
          {viewerIsInternal && (
            <button
              type="button"
              className="btn btn-outline-secondary btn-sm"
              onClick={() => downloadPdf('scrutiny')}
              title="Download the Scrutiny Sheet with every value entered on the form"
            >
              <i className="bi bi-file-earmark-arrow-down me-1" />Download Scrutiny Sheet
            </button>
          )}
          */}
          {viewerIsInternal && (
            <button type="button" className="btn btn-outline-secondary btn-sm" onClick={() => downloadPdf('compilation')}>
              <i className="bi bi-download me-1" />Download Compilation
            </button>
          )}
          {[2, 3].includes(Number(user?.UserType)) && Number(user?.IsFirmUser) !== 1 && (
            <button
              type="button"
              className="btn btn-primary btn-sm"
              onClick={() => navigate('/file-complaint')}
            >
              <i className="bi bi-plus-circle me-1" />File New Complaint
            </button>
          )}
          <button
            type="button"
            className="admin-btn-icon"
            title="Refresh data"
            aria-label="Refresh data"
            onClick={reload}
          >
            <i className="bi bi-arrow-clockwise" />
          </button>
          {c.defects?.length > 0 &&
            (isComplainant
              ? Number(c.StatusID) === 3 && hasPendingDefects
              : viewerIsInternal) && (
            <button
              type="button"
              className={`btn btn-sm ${isComplainant && hasPendingDefects ? 'btn-warning' : 'btn-outline-primary'}`}
              onClick={() => setDefectPanelOpen(true)}
            >
              <i className="bi bi-list-check me-1" />
              {isComplainant && Number(c.StatusID) === 3 && hasPendingDefects
                ? `Respond to Defects (${pendingDefectCount})`
                : 'Defects / Responses'}
            </button>
          )}
        </div>
      </div>

      {(c.ClubbedWithCompID || (clubbedComplaintsList && clubbedComplaintsList.length > 0)) && (
        <div className="card ds-card mb-4">
          <div className="card-header">
            <div className="card-title">
              <i className="bi bi-diagram-3" />
              Clubbing / Closure
            </div>
            <span className="badge-soft badge-soft-primary">
              {c.ClubbedWithCompID ? 'Clubbed with a previous complaint' : 'First complaint'}
              {clubbedComplaintsList && clubbedComplaintsList.length > 0
                ? ` · ${clubbedComplaintsList.length} clubbed against this`
                : ''}
            </span>
          </div>
          <div className="card-body">
            {c.ClubbedWithCompID && (
              <div className="mb-3">
                <div className="small fw-semibold mb-1">
                  This complaint is clubbed / closed with the previous complaint
                </div>
                <div className="small d-flex flex-wrap align-items-center gap-2">
                  {showClubbingDetails ? (
                    <button
                      type="button"
                      className="btn btn-link btn-sm p-0 align-baseline"
                      onClick={() => openClubbedComplaint(c.ClubbedWithCompID)}
                    >
                      {c.ClubbedWithCompNo || c.ClubbedWithCompID}
                    </button>
                  ) : (
                    <span className="fw-semibold">{c.ClubbedWithCompNo || c.ClubbedWithCompID}</span>
                  )}
                  {showClubbingDetails && (
                    <span className="text-muted">
                      · Respondent {c.ClubbedWithResName || '—'} · First complainant{' '}
                      {c.ClubbedWithComplainant || '—'} · Previous complaint status{' '}
                      {c.ClubbedWithStatusName || '—'}
                    </span>
                  )}
                </div>
                {showClubbingDetails && (
                  <>
                    <div className="small mt-2">{RULE_54[rule54Clause] || RULE_54.a}</div>
                    <div className="small mt-1">
                      <em>{RULE_54_PROVISO}</em>
                    </div>
                  </>
                )}
              </div>
            )}

            {clubbedComplaintsList && clubbedComplaintsList.length > 0 && (
              <div>
                <div className="small fw-semibold mb-1">
                  Complaints clubbed / closed with this complaint
                </div>
                {showClubbingDetails ? (
                  <div className="table-responsive">
                    <table className="table data-table mb-0">
                      <thead>
                        <tr>
                          <th>Complaint No</th>
                          <th>Complainant</th>
                          <th>Respondent</th>
                          <th>Current Status</th>
                          <th>Rule</th>
                          <th className="text-end">Action</th>
                        </tr>
                      </thead>
                      <tbody>
                        {clubbedComplaintsList.map((cc) => (
                          <tr key={cc.CompID}>
                            <td className="fw-semibold">{cc.CompNo}</td>
                            <td>{cc.ComplainantName || '—'}</td>
                            <td>{cc.ResName || '—'}</td>
                            <td>
                              <span className={`badge-soft ${badgeTone(cc.StatusName)}`}>{cc.StatusName || '—'}</span>
                            </td>
                            <td className="text-muted">{cc.ClubRule ? `Rule 5(4)(${cc.ClubRule})` : '—'}</td>
                            <td className="text-end">
                              <button
                                type="button"
                                className="btn btn-sm btn-outline-primary"
                                onClick={() => openClubbedComplaint(cc.CompID)}
                              >
                                <i className="bi bi-eye me-1" />View Details
                              </button>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                ) : (
                  <ul className="mb-0 small">
                    {clubbedComplaintsList.map((cc) => (
                      <li key={cc.CompID}>
                        <span className="fw-semibold">{cc.CompNo}</span>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            )}
          </div>
        </div>
      )}

      {showClubbingDetails && ![2, 3].includes(ut) && c.similarCases && c.similarCases.length > 0 && (
        <div className="alert alert-light border d-flex align-items-start gap-2 mb-4 similar-cases">
          <i className="bi bi-link-45deg fs-5 flex-shrink-0" />
          <div className="small flex-grow-1 similar-cases-body">
            <div className="fw-semibold mb-1">Marked as similar to</div>
            <ul className="mb-0 similar-cases-list">
              {c.similarCases.map((sc) => (
                <li key={sc.SimilarCompID} className="mb-1 similar-cases-item">
                  <a
                    href="#"
                    onClick={(e) => {
                      e.preventDefault();
                      navigate(`/complaints/${sc.SimilarCompID}`);
                    }}
                  >
                    {sc.CompNo}
                  </a>{' '}
                  - {sc.ResName || '—'}{' '}
                  <span className={`badge-soft ${badgeTone(sc.StatusName)}`}>{sc.StatusName || '—'}</span>{' '}
                  <span className="text-muted">· filed {sc.EntryDate ? fmtDate(sc.EntryDate) : '—'}</span>
                </li>
              ))}
            </ul>
          </div>
        </div>
      )}

      {offlineSubmission && (
        <div className="alert alert-info small mb-4">
          <strong>Offline complaint submitted by Sub SO.</strong>{' '}
          This complaint was received offline
          {offlineSubmission.ByUserName ? ` and submitted by ${offlineSubmission.ByUserName}` : ''}
          {' '}on behalf of the complainant and
          {Number(c.StatusID) === 134
            ? ' is awaiting assignment to the Scrutiny Officer.'
            : ' forwarded to the Scrutiny Officer.'}
        </div>
      )}

      {Number(c.StatusID) === 138 && (
        <div className="card ds-card mb-4">
          <div className="card-header">
            <div className="card-title">
              <i className="bi bi-envelope-paper" />
              Hard Copy Awaited
            </div>
          </div>
          <div className="card-body">
            <div className="alert alert-warning small mb-3">
              The complaint was submitted online with temporary number{' '}
              <strong>{c.CompNo}</strong>. The final complaint number will be generated after the signed hard copy is received.
            </div>
            {canManageComplaintActions && (
              <div className="row g-3">
                <div className="col-md-4">
                  <label className="form-label small fw-semibold">Hard Copy Received?</label>
                  <div className="d-flex gap-4 pt-1">
                    <div className="form-check">
                      <input
                        className="form-check-input"
                        type="radio"
                        name="hardCopyDecision"
                        id="hardCopyYes"
                        value="yes"
                        checked={hardCopyDecision === 'yes'}
                        onChange={(e) => setHardCopyDecision(e.target.value)}
                        disabled={hardCopyBusy}
                      />
                      <label className="form-check-label" htmlFor="hardCopyYes">Yes</label>
                    </div>
                    <div className="form-check">
                      <input
                        className="form-check-input"
                        type="radio"
                        name="hardCopyDecision"
                        id="hardCopyNo"
                        value="no"
                        checked={hardCopyDecision === 'no'}
                        onChange={(e) => setHardCopyDecision(e.target.value)}
                        disabled={hardCopyBusy}
                      />
                      <label className="form-check-label" htmlFor="hardCopyNo">No</label>
                    </div>
                  </div>
                </div>
                {hardCopyDecision === 'yes' && (
                  <div className="col-md-4">
                    <label className="form-label small fw-semibold">Date of Hard Copy Received</label>
                    <input
                      type="date"
                      className="form-control"
                      value={hardCopyDate}
                      onChange={(e) => setHardCopyDate(e.target.value)}
                      disabled={hardCopyBusy}
                    />
                  </div>
                )}
                <div className="col-md-4 d-flex flex-wrap gap-2 align-items-end">
                  {hardCopyDecision === 'yes' && (
                    <button className="btn btn-success" type="button" disabled={hardCopyBusy} onClick={markHardCopyReceived}>
                      <i className="bi bi-check2-circle me-1" />Confirm &amp; Generate Complaint Number
                    </button>
                  )}
                  {hardCopyDecision === 'no' && (
                    <button className="btn btn-outline-primary" type="button" disabled={hardCopyBusy} onClick={sendHardCopyReminder}>
                      <i className="bi bi-send me-1" />Send Reminder
                    </button>
                  )}
                </div>
                {hardCopyDecision === 'no' && (
                  <div className="col-12">
                    <div className="alert alert-warning small mb-0">
                      Hard copy is not received. The complaint will remain pending with temporary number <strong>{c.CompNo}</strong>.
                    </div>
                  </div>
                )}
                {Number(c.HardCopyReminderCount) > 0 && (
                  <div className="col-12 small text-muted">
                    Reminders sent: {Number(c.HardCopyReminderCount)}
                    {c.HardCopyLastReminderDate ? ` · Last sent ${fmtDate(c.HardCopyLastReminderDate)}` : ''}
                  </div>
                )}
              </div>
            )}
          </div>
        </div>
      )}

      {Number(c.StatusID) === 130 && (
        <div className="alert alert-success small mb-4">
          <strong>Withdrawal permitted.</strong> The complaint stands withdrawn.
        </div>
      )}

      {[127, 128, 129].includes(Number(c.StatusID)) && (
        <div className="alert alert-warning small mb-4">
          <strong>Withdrawal of the complaint pending.</strong>{' '}
          {Number(c.StatusID) === 127 && 'A letter of withdrawal has been received and awaits placement by the Director Discipline.'}
          {Number(c.StatusID) === 128 && 'The letter of withdrawal is pending before the Board of Discipline.'}
          {Number(c.StatusID) === 129 && 'The letter of withdrawal is pending before the Committee.'}
        </div>
      )}

      {isComplainant && canWithdraw(c.StatusID, !!(c.ClubbedWithCompID || [13,14,66,68,69,123].includes(Number(c.StatusID)))) && (
        <div className="card ds-card mb-4">
          <div className="card-header">
            <div className="card-title">
              <i className="bi bi-box-arrow-right" />
              Withdrawal of Complaint
            </div>
          </div>
          <div className="card-body">
            <p className="small text-muted mb-2">{RULE_6_TEXT}</p>
            <p className="small text-muted mb-3">{RULE_6_PROVISO}</p>
            <form onSubmit={submitWithdrawal}>
              <div className="mb-3">
                <label className="form-label small fw-semibold">
                  Letter of Withdrawal <span className="text-danger">*</span>{' '}
                  <span className="text-muted fw-normal">(PDF, max 20 MB)</span>
                </label>
                <input type="file" className="form-control" accept=".pdf" onChange={(e) => setWdFile(e.target.files[0] || null)} />
              </div>
              <div className="mb-3">
                <label className="form-label small fw-semibold">
                  Reason for withdrawal <span className="text-danger">*</span>
                </label>
                <RichEditor value={wdRemarks} onChange={setWdRemarks} required />
              </div>
              <button type="submit" className="btn btn-primary w-100" disabled={wdBusy}>
                {wdBusy && <span className="spinner-border spinner-border-sm me-1" role="status" aria-hidden="true" />}
                <i className="bi bi-send me-1" />Submit Letter of Withdrawal
              </button>
            </form>
          </div>
        </div>
      )}

      {ut === 4 && !iActedAtCurrent && Number(c.StatusID) === 127 && (
        <div className="card ds-card mb-4">
          <div className="card-header">
            <div className="card-title">
              <i className="bi bi-box-arrow-right" />
              Place Withdrawal before the Board of Discipline / Committee
            </div>
          </div>
          <div className="card-body">
            <p className="small text-muted mb-2">{RULE_6_TEXT}</p>
            <p className="small text-muted mb-3">{RULE_6_PROVISO}</p>
            {withdrawalRow?.Attachment && (
              <p className="small">
                <a href={`/documents/${withdrawalRow.Attachment}`} target="_blank" rel="noreferrer">
                  <i className="bi bi-file-earmark-pdf me-1" />Letter of withdrawal
                </a>{' '}
                · {withdrawalRow.ByUserName ? `received from ${withdrawalRow.ByUserName}` : ''}
              </p>
            )}
            <form onSubmit={submitRule6Placement}>
              <div className="mb-3">
                <label className="form-label small fw-semibold">
                  Has the Director formed his prima facie opinion on this complaint? <span className="text-danger">*</span>
                </label>
                <div className="radio-card-list mt-2">
                  <label className="radio-card">
                    <input
                      className="form-check-input"
                      type="radio"
                      name="primaFacie"
                      id="pfYes"
                      value="yes"
                      checked={primaFacieEffective === 'yes'}
                      onChange={() => setPrimaFacie('yes')}
                    />
                    <span className="radio-card-label">Prima facie opinion formed</span>
                  </label>
                  <label className="radio-card">
                    <input
                      className="form-check-input"
                      type="radio"
                      name="primaFacie"
                      id="pfNo"
                      value="no"
                      checked={primaFacieEffective === 'no'}
                      onChange={() => setPrimaFacie('no')}
                    />
                    <span className="radio-card-label">Prima facie opinion not yet formed</span>
                  </label>
                </div>
                <div className="form-text">
                  {primaFacieDefault === 'no'
                    ? 'Derived from the stage of this complaint: the Director has not yet formed a prima facie opinion.'
                    : 'Derived from the stage of this complaint: the Director has already formed a prima facie opinion.'}
                </div>
              </div>
              <div className="mb-3">
                <label className="form-label small fw-semibold">Place the letter of withdrawal before <span className="text-danger">*</span></label>
                <div className="radio-card-list mt-2">
                  <label className="radio-card">
                    <input
                      className="form-check-input"
                      type="radio"
                      name="placeBefore"
                      id="placeBod"
                      value="bod"
                      checked={placeEffective === 'bod'}
                      onChange={() => setPlaceChoice('bod')}
                    />
                    <span className="radio-card-label">The Board of Discipline</span>
                  </label>
                  <label className="radio-card">
                    <input
                      className="form-check-input"
                      type="radio"
                      name="placeBefore"
                      id="placeCm"
                      value="committee"
                      disabled={primaFacieEffective === 'no'}
                      checked={placeEffective === 'committee'}
                      onChange={() => setPlaceChoice('committee')}
                    />
                    <span className="radio-card-label">The Committee</span>
                  </label>
                </div>
                {primaFacieEffective === 'no' && (
                  <div className="form-text text-danger">
                    Until the prima facie opinion is formed the complaint must be placed before the Board of Discipline.
                  </div>
                )}
              </div>
              <div className="mb-3">
                <label className="form-label small fw-semibold">
                  Remarks <span className="text-danger">*</span>
                </label>
                <RichEditor value={placeRemarks} onChange={setPlaceRemarks} required />
              </div>
              <button type="submit" className="btn btn-primary w-100" disabled={placeBusy}>
                {placeBusy && <span className="spinner-border spinner-border-sm me-1" role="status" aria-hidden="true" />}
                <i className="bi bi-send me-1" />Place before the {placeEffective === 'committee' ? 'Committee' : 'Board of Discipline'}
              </button>
            </form>
          </div>
        </div>
      )}

      {/* Scrutiny Sheet functionality is temporarily disabled (comment mode).
      {ut === 5 && [2, 4].includes(Number(c.StatusID)) && (
        <div className="card ds-card mb-4">
          <div className="card-header">
            <div className="card-title">
              <i className="bi bi-clipboard-check" />
              Scrutiny Sheet
            </div>
            {scSheetSaved && !sheetOpen && (
              <button type="button" className="btn btn-sm btn-outline-primary" onClick={() => setSheetOpen(true)}>
                <i className="bi bi-eye me-1" />View / Edit
              </button>
            )}
          </div>
          <div className="card-body">
            {(!scSheetSaved || sheetOpen) ? (
              <ScrutinySheetForm
                value={scSheet}
                onChange={setScSheet}
                complaintNo={c.CompNo}
                onSave={saveScrutinySheet}
                saved={scSheetSaved}
                busy={scBusy}
                onClear={clearScrutinySheet}
                onDownload={() => downloadPdf('scrutiny')}
              />
            ) : (
              <div>
                <div className="alert alert-success py-2 small mb-3">
                  <i className="bi bi-check-circle me-1" />Scrutiny Sheet has been submitted. Further action can now be taken on this complaint.
                </div>
                <div className="d-flex flex-wrap gap-2">
                  <button type="button" className="btn btn-outline-primary btn-sm" onClick={() => setSheetOpen(true)}>
                    <i className="bi bi-pencil me-1" />Edit Scrutiny Sheet
                  </button>
                  <button type="button" className="btn btn-outline-secondary btn-sm" onClick={() => setSheetOpen(true)}>
                    <i className="bi bi-eyeglasses me-1" />Re-open
                  </button>
                </div>
              </div>
            )}
          </div>
        </div>
      )}
      */}

      {ut === 5 && [2, 4].includes(Number(c.StatusID)) && (
        <div className="card ds-card mb-4">
          <div className="card-header">
            <div className="card-title">
              <i className="bi bi-clipboard-check" />
              Entity &amp; Audio/Video Details
            </div>
          </div>
          <div className="card-body">
            {scSheetSaved && (
              <div className="alert alert-success py-2 small mb-3">
                <i className="bi bi-check-circle me-1" />Details submitted. You can update them below.
              </div>
            )}
            <ScrutinySheetForm
              entityAudioOnly
              value={scSheet}
              onChange={setScSheet}
              complaintNo={c.CompNo}
              onSave={saveScrutinySheet}
              saved={scSheetSaved}
              busy={scBusy}
            />
          </div>
        </div>
      )}

      <div className="row g-4">
        {/* ======================= LEFT COLUMN ======================= */}
        <div className="col-lg-8">
          <Section icon="bi-clipboard2-data" title="Complaint Details">
            <dl className="row mb-0">
              <DetailRow label="Complaint No" value={<span className="fw-semibold">{c.CompNo}</span>} />
              <DetailRow label="Complaint Type" value={c.CompTypeName} />
              <DetailRow label="Form Type" value={c.FormType} />
              {c.RegulatorName ? <DetailRow label="Organisation / Entity Name" value={c.RegulatorName} /> : null}
              {c.RegulatorDesignation ? <DetailRow label="Designation / Capacity" value={c.RegulatorDesignation} /> : null}
              <DetailRow
                label="Status"
                value={<span className={`badge-soft ${badgeTone(c.StatusName)}`}>{statusLabel(c.StatusName, c.StatusID)}</span>}
              />
              <DetailRow label="Entry Date" value={fmtDate(c.EntryDate)} />
              <DetailRow label="Payment Mode" value={PAY_MODE_LABELS[c.PaymentMode] || c.PaymentMode} />
              <DetailRow label="Payment Date" value={fmtDate(c.PaymentDate)} />
              <DetailRow label="Taxable Amount" value={fmtMoney(c.TaxableAmount)} />
              <DetailRow label="Reference No" value={c.TransRefNo} />
            </dl>
          </Section>

          {viewerIsInternal && (
            <Section icon="bi-person" title="Complainant Details">
              <dl className="row mb-0">
                <DetailRow label="Name" value={c.Name || c.ComplainantName} />
                <DetailRow label="Email" value={c.EmailID || c.ComplainantEmail} />
                <DetailRow label="Membership No" value={c.CompMembershipNo} />
                <DetailRow
                  label="Mobile"
                  value={[c.CountryCode ? `+${c.CountryCode}` : '', c.MobileNo].filter(Boolean).join(' ')}
                />
                <DetailRow label="STD / Landline" value={[c.STDCode, c.LandlineNo].filter(Boolean).join(' / ')} />
                <DetailRow label="S/D/O" value={c.Salutation} />
                <DetailRow label="Relation Name" value={c.RelationName} />
                <DetailRow label="Identity Type" value={identityProofLabel} />
                <DetailRow label="Identity Number" value={c.AadharNo} />
                <DetailRow
                  label="Address"
                  value={[c.Address, c.Area, c.Landmark].filter(Boolean).join(', ')}
                />
                <DetailRow
                  label="State / City"
                  value={[c.ComplainantStateName, c.ComplainantCityName].filter(Boolean).join(' / ')}
                />
                <DetailRow label="Pincode" value={c.PinCode} />
                <DetailRow label="Region" value={c.Region} />
              </dl>
            </Section>
          )}

          {viewerIsInternal && (
            <Section icon="bi-file-text" title="Particulars of Allegations">
              <div className="row g-3">
                <div className="col-md-6">
                  <div className="small fw-semibold mb-1">Particulars of Allegations (Remark)</div>
                  <div className="text-muted" style={{ whiteSpace: 'pre-wrap' }}>
                    {c.BriefStatement || '—'}
                  </div>
                  <div className="mt-2">
                    {c.BriefAttachment ? (
                      <a
                        className="btn btn-sm btn-outline-primary"
                        href={`/documents/${c.BriefAttachment}`}
                        target="_blank"
                        rel="noreferrer"
                      >
                        <i className="bi bi-file-earmark-pdf me-1" />
                        View Particulars of Allegations
                      </a>
                    ) : (
                      <span className="small text-muted">No document uploaded</span>
                    )}
                  </div>
                </div>
                <div className="col-md-6">
                  <div className="small fw-semibold mb-1">Particular of Misconduct (Remark)</div>
                  <div className="text-muted" style={{ whiteSpace: 'pre-wrap' }}>
                    {c.ParticularMisconduct || '—'}
                  </div>
                  <div className="mt-2">
                    {c.MisconductAttachment ? (
                      <a
                        className="btn btn-sm btn-outline-primary"
                        href={`/documents/${c.MisconductAttachment}`}
                        target="_blank"
                        rel="noreferrer"
                      >
                        <i className="bi bi-file-earmark-pdf me-1" />
                        View Particular of Misconduct
                      </a>
                    ) : (
                      <span className="small text-muted">No document uploaded</span>
                    )}
                  </div>
                </div>
              </div>
            </Section>
          )}

          {viewerIsInternal && (
            <Section icon="bi-credit-card" title="Payment & Other Details">
              <dl className="row mb-0">
                <DetailRow
                  label="Payment Mode"
                  value={c.PaymentModeName || PAY_MODE_LABELS[c.PaymentMode] || c.PaymentMode}
                />
                <DetailRow label="Payment Date" value={fmtDate(c.PaymentDate)} />
                <DetailRow label="Transaction Ref No" value={c.TransRefNo} />
                <DetailRow label="Instrument No" value={c.InstrumentNo} />
                <DetailRow label="Instrument Date" value={fmtDate(c.InstrumentDate)} />
                <DetailRow label="Taxable Amount" value={fmtMoney(c.TaxableAmount)} />
                <DetailRow label="Tax Rate" value={c.TaxRate} />
                <DetailRow label="GSTIN" value={c.GSTINNo} />
                <DetailRow label="GST Type" value={c.GSTType} />
                <DetailRow label="Payment Details" value={c.PaymentDetails} />
                <DetailRow label="Nature of Allegation" value={c.NatureOfAllegation} />
                <DetailRow label="Regulator Name" value={c.RegulatorName} />
                <DetailRow label="Regulator Designation" value={c.RegulatorDesignation} />
                <DetailRow label="Verification Date" value={fmtDate(c.VerificationDate)} />
                <DetailRow label="Verification Place" value={c.VerificationPlace} />
                <DetailRow
                  label="Investigation Report"
                  value={
                    c.InvestigatingReport ? (
                      <a href={`/documents/${c.InvestigatingReport}`} target="_blank" rel="noreferrer">
                        View Report
                      </a>
                    ) : (
                      'Not available'
                    )
                  }
                />
              </dl>
            </Section>
          )}

          <Section icon="bi-person-badge" title="Respondent & Parties">
            <dl className="row mb-3">
              <DetailRow
                label="Respondent"
                value={
                  <span className="fw-semibold">
                    {c.ResName}
                    {c.IsFirm ? ` · ${c.NameofFirm || c.FirmNo || ''}` : ''}
                  </span>
                }
              />
              <DetailRow label="Registration / Firm No" value={c.ResRegistrationNo || c.FirmNo} />
              <DetailRow label="Email" value={c.ResEmailID} />
              <DetailRow label="Mobile" value={c.ResMobileNo} />
              <DetailRow label="STD / Landline" value={[c.ResSTDCode, c.ResLandlineNo].filter(Boolean).join(' / ')} />
              <DetailRow label="Professional Address" value={c.ResProfAddress} />
              <DetailRow
                label="Professional State / City"
                value={[c.RStateName, c.RCityName || c.RCityname].filter(Boolean).join(' / ')}
              />
              <DetailRow label="Communication Address" value={c.ResCommAddress} />
              <DetailRow
                label="Professional / Communication Region"
                value={[c.RRegion, c.RComRegion].filter(Boolean).join(' / ')}
              />
            </dl>

            {c.factPersons?.length > 0 && (
              <div className="table-responsive">
                <table className="table data-table mb-3">
                  <thead>
                    <tr>
                      <th>Fact Person</th>
                      <th>Mobile</th>
                      <th>Email</th>
                    </tr>
                  </thead>
                  <tbody>
                    {c.factPersons.map((p) => (
                      <tr key={p.PersonID}>
                        <td>{p.PersonName}</td>
                        <td className="text-muted">{p.PersonMobile || '—'}</td>
                        <td className="text-muted">{p.PersonEmail || '—'}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}

            {c.answerable?.length > 0 && (
              <div className="table-responsive">
                <table className="table data-table mb-0">
                  <thead>
                    <tr>
                      <th>Answerable Member</th>
                      <th>Registration</th>
                      <th>Senior</th>
                    </tr>
                  </thead>
                  <tbody>
                    {c.answerable.map((m) => (
                      <tr key={m.AMemID}>
                        <td>{m.MemName}</td>
                        <td className="text-muted">{m.MemRegistrationNo || '—'}</td>
                        <td>{Number(m.IsSenior) === 1 ? <span className="badge-soft badge-soft-warning">Senior</span> : '—'}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </Section>

          <Section
            icon="bi-paperclip"
            title="Documents & Attachments"
            right={
              <span className="badge-soft badge-soft-neutral">
                {(c.documents?.length || 0) + (c.audioVideo?.length || 0) +
                  (c.internalDocuments?.length || 0) + complaintAttachmentCount} files
              </span>
            }
          >
            {c.documents?.length === 0 && c.audioVideo?.length === 0 && !c.internalDocuments?.length && complaintAttachmentCount === 0 ? (
              <div className="empty-state p-3">
                <i className="bi bi-folder-plus mb-1" />
                <p className="mb-0">No documents uploaded for this complaint.</p>
              </div>
            ) : (
              <div className="d-flex flex-column gap-3">
                {c.documents?.length > 0 && (
                  <div>
                    <h6 className="text-primary mb-2">Document/Evidence</h6>
                    <div className="d-flex flex-column gap-2">
                      {c.documents.map((d) => (
                        <a href={`/documents/${d.DocURL}`} target="_blank" rel="noreferrer" key={d.CompAttachID} className="doc-chip">
                          <i className={`bi ${fileIcon(d.DocURL)}`} />
                          <span className="doc-name">
                            {d.DocumentID && String(d.DocumentID).trim() && !/^na$/i.test(String(d.DocumentID).trim())
                              ? d.DocumentID
                              : 'Document/Evidence'}
                          </span>
                          <span className="small text-muted ms-2">Document/Evidence</span>
                          <i className="bi bi-box-arrow-up-right text-muted ms-auto" />
                        </a>
                      ))}
                    </div>
                  </div>
                )}
                {viewerIsInternal && complaintAttachments.length > 0 && (
                  <div>
                    <h6 className="text-primary mb-2">Complainant Uploads</h6>
                    <div className="d-flex flex-column gap-2">
                      {complaintAttachments.map(([key, label]) => (
                        <a
                          href={`/documents/${c[key]}`}
                          target="_blank"
                          rel="noreferrer"
                          key={key}
                          className="doc-chip"
                        >
                          <i className={`bi ${fileIcon(c[key])}`} />
                          <span className="doc-name">{label}</span>
                          <i className="bi bi-box-arrow-up-right text-muted ms-auto" />
                        </a>
                      ))}
                    </div>
                  </div>
                )}
                {c.audioVideo?.length > 0 && (
                  <div>
                    <h6 className="text-primary mb-2">Audio/Video Attachment</h6>
                    <div className="d-flex flex-column gap-2">
                      {c.audioVideo.map((av) => (
                        <a href={`/documents/${av.Attachment}`} target="_blank" rel="noreferrer" key={av.AttachID} className="doc-chip">
                          <i className={`bi ${fileIcon(av.Attachment)}`} />
                          <span className="doc-name">Audio/Video Evidence</span>
                          <span className="small text-muted ms-2">{av.Attachment}</span>
                          <i className="bi bi-box-arrow-up-right text-muted ms-auto" />
                        </a>
                      ))}
                    </div>
                  </div>
                )}

                {/* Documents attached by the internal users. They are visible to
                    the internal staff only - the complainant, the respondent and
                    the third party never see them (except the letters that are
                    formally communicated to them). */}
                {c.internalDocuments?.length > 0 && (
                  <div className="internal-documents mt-2">
                    <div className="small fw-semibold mb-2">
                      <i className="bi bi-lock me-1" />
                      Documents attached by the internal departments
                      <span className="text-muted fw-normal ms-1">
                        (not visible to the complainant, the respondent or the third party)
                      </span>
                    </div>
                    <div className="d-flex flex-column gap-2">
                      {c.internalDocuments.map((d) => (
                        <div className="d-flex flex-wrap gap-2 align-items-center" key={`idoc-${d.CompStatusID}`}>
                          <a href={`/documents/${d.Attachment}`} target="_blank" rel="noreferrer" className="doc-chip">
                            <i className="bi bi-file-earmark-pdf" />
                            <span className="doc-name">{d.StatusName || 'Internal Document'}</span>
                            <span className="small text-muted ms-2">{d.Attachment}</span>
                            <i className="bi bi-box-arrow-up-right text-muted ms-auto" />
                          </a>
                          <span className="small text-muted">
                            {d.StatusName || '—'}
                            {d.StatusDate ? ` · ${fmtDate(d.StatusDate)}` : ''}
                            {d.ByUserName ? ` · ${d.ByUserName}` : ''}
                          </span>
                          {d.Remarks && (
                            <span
                              className="small text-muted rich-remark"
                              dangerouslySetInnerHTML={{ __html: sanitizeHtml(d.Remarks) }}
                            />
                          )}
                          {d.IsPartyCommunication && (
                            <span className="badge-soft badge-soft-neutral">Communicated to the party</span>
                          )}
                        </div>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            )}
            {canManageComplaintActions && (
              <div className="border-top pt-3 mt-3">
                <div className="small fw-semibold mb-2">
                  <i className="bi bi-upload me-1" />Add document to this complaint
                </div>
                <p className="small text-muted mb-2">
                  Use this when the complainant could not upload all documents at once (for example, the total upload crossed 150 MB).
                </p>
                <div className="d-flex flex-wrap gap-2 align-items-center">
                  <input
                    type="file"
                    className="form-control form-control-sm"
                    style={{ maxWidth: 360 }}
                    onChange={(e) => setExtraDocFile(e.target.files?.[0] || null)}
                  />
                  <button className="btn btn-sm btn-primary" type="button" disabled={extraDocBusy || !extraDocFile} onClick={addComplaintDocument}>
                    <i className="bi bi-plus-lg me-1" />Add Document
                  </button>
                </div>
              </div>
            )}
          </Section>

          {(viewerIsInternal || viewerRole === 'complainant' || isComplainant) && Number(c.StatusID) === 66 && (
          <Section
            icon="bi-diagram-3"
            title="Clubbing Decision"
            right={<span className="badge-soft badge-soft-neutral">Decision Accepted</span>}
          >
            <p className="text-muted small mb-3">
              The clubbing recommendation against this complaint has been accepted. The decision will be formally
              communicated to you by the Scrutiny Officer.
            </p>
            {c.ClubbedWithCompID && (
              <div className="alert alert-info small">
                <strong>This complaint is clubbed with {c.ClubbedWithCompNo || c.ClubbedWithCompID}</strong> · previous
                complaint status: {c.ClubbedWithStatusName || '—'}
              </div>
            )}
            {clubbingDocs.length ? (
              <div>
                <div className="small fw-semibold mb-1">Clubbing documents</div>
                <div className="d-flex flex-wrap gap-2">
                  {clubbingDocs.map((h) => (
                    <a
                      key={h.CompStatusID}
                      href={`/documents/${h.Attachment}`}
                      target="_blank"
                      rel="noreferrer"
                      className="doc-chip"
                    >
                      <i className="bi bi-file-earmark-pdf me-1" />
                      {h.StatusName || 'Document'}
                    </a>
                  ))}
                </div>
              </div>
            ) : (
              <div className="text-muted small">
                The communication letter will be made available here once the decision is communicated.
              </div>
            )}
          </Section>
        )}

        {(viewerIsInternal || viewerRole === 'complainant' || isComplainant) && Number(c.StatusID) === 123 && (
            <Section
              icon="bi-envelope-paper"
              title="Clubbing Decision Communication"
              right={<span className="badge-soft badge-soft-neutral">Clubbing Case Communicated</span>}
            >
              <p className="text-muted small mb-3">
                The clubbing recommendation has been accepted and the decision communicated. Please find the communication letter for your reference.
                {clubbingRec?.StatusDate && (
                  <span className="d-block mt-1">Communicated on {new Date(clubbingRec.StatusDate).toLocaleString()}</span>
                )}
              </p>
              {clubbingRec?.Attachment ? (
                <div className="d-flex gap-2">
                  <a
                    className="btn btn-outline-primary btn-sm"
                    href={`/documents/${clubbingRec.Attachment}`}
                    target="_blank"
                    rel="noreferrer"
                  >
                    <i className="bi bi-eye me-1" />View
                  </a>
                  <a
                    className="btn btn-outline-secondary btn-sm"
                    href={`/documents/${clubbingRec.Attachment}`}
                    download={`ClubbingLetter_${c.CompNo || c.CompID}.pdf`}
                  >
                    <i className="bi bi-download me-1" />Download
                  </a>
                </div>
              ) : (
                <div className="text-muted small">No letter attached for this communication.</div>
              )}
            </Section>
          )}

          <Section
            icon="bi-calendar2-week"
            title="Schedule"
            right={c.schedules?.length ? <span className="badge-soft badge-soft-primary">{c.schedules.length} items</span> : null}
          >
            {c.schedules?.length === 0 ? (
              <div className="text-muted small">No schedule entries.</div>
            ) : (
              <div className="table-responsive">
                <table className="table data-table mb-0">
                  <thead>
                    <tr>
                      <th>Item</th>
                      <th>Part No</th>
                      <th>Schedule No</th>
                      <th>Misconduct Period</th>
                    </tr>
                  </thead>
                  <tbody>
                    {c.schedules.map((s) => (
                      <tr key={s.ScheduleID}>
                        <td>{s.ItemNo || '—'}</td>
                        <td className="text-muted">{s.PartNo || '—'}</td>
                        <td className="text-muted">{s.Schedule || '—'}</td>
                        <td className="text-muted">
                          {s.MisconductDate ? `${fmtDate(s.MisconductDate)}${s.MisconductDateTo ? ` – ${fmtDate(s.MisconductDateTo)}` : ''}` : '—'}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </Section>

          <Section
            icon="bi-clock-history"
            title="Status History"
            right={<span className="badge-soft badge-soft-neutral">{visibleHistory.length} entries</span>}
          >
            <div className="table-responsive">
              <table className="table data-table mb-0">
                <thead>
                  <tr>
                    <th>Status</th>
                    <th>Date</th>
                    <th>By</th>
                    <th>Assigned To</th>
                    <th>Remarks</th>
                    <th>Attachment</th>
                  </tr>
                </thead>
                <tbody>
                  {visibleHistory.map((h, i) => (
                    <tr key={`${h.StatusID}-${i}`}>
                      <td><span className={`badge-soft ${badgeTone(h.StatusName)}`}>{statusLabel(h.StatusName, h.StatusID)}</span></td>
                      <td className="text-muted">{h.StatusDate ? new Date(h.StatusDate).toLocaleString() : '—'}</td>
                      <td className="text-muted">{h.ByUserName || h.UserID || '—'}</td>
                      <td className="text-muted">{h.ToUserName || h.UserToID || '—'}</td>
                      <td className="text-muted rich-remark">
                        {h.IsSyntheticClubbing ? (
                          'This case clubbed with your case.'
                        ) : (
                          <span dangerouslySetInnerHTML={{ __html: sanitizeHtml(h.Remarks) || '—' }} />
                        )}
                      </td>
                      <td>
                        {h.Attachment ? (
                          <a className="btn btn-sm btn-outline-primary py-0 px-2" href={`/documents/${h.Attachment}`} target="_blank" rel="noreferrer" title="View attachment">
                            <i className="bi bi-eye" /> View
                          </a>
                        ) : '—'}
                      </td>
                    </tr>
                  ))}
                  {visibleHistory.length === 0 && (
                    <tr>
                      <td colSpan="5" className="text-center text-muted py-3">No history recorded yet.</td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
          </Section>
        </div>

        {/* ======================= RIGHT COLUMN ======================= */}
        <div className="col-lg-4">
          <div className="card ds-card mb-4">
            <div className="card-header">
              <div className="card-title">
                <i className="bi bi-speedometer2" />
                Summary
              </div>
            </div>
            <div className="card-body">
              <div className="summary-list d-flex flex-column gap-3">
                <div className="summary-item">
                  <div className="small text-muted fw-semibold">Current Stage</div>
                  <span className={`summary-badge badge-soft ${badgeTone(c.StatusName)} mt-1`}>{statusLabel(c.StatusName, c.StatusID)}</span>
                </div>
                {!isExternalParty && (
                  <>
                    <div className="summary-row">
                      <span className="summary-label small text-muted">Days in system</span>
                      <span className="summary-value fw-semibold">{days ?? '—'} days</span>
                    </div>
                    {perDays != null && (
                      <div className="summary-row">
                        <span className="summary-label small text-muted">Days since PFO</span>
                        <span className="summary-value fw-semibold">{perDays} days</span>
                      </div>
                    )}
                  </>
                )}
                <div className="summary-row">
                  <span className="summary-label small text-muted">Complaint type</span>
                  <span className="summary-value fw-semibold">{c.CompTypeName || '—'}</span>
                </div>
                <div className="summary-row">
                  <span className="summary-label small text-muted">Filed by</span>
                  <span className="summary-value fw-semibold">{c.ComplainantName || '—'}</span>
                </div>
                <div className="summary-row">
                  <span className="summary-label small text-muted">{isExternalParty ? 'Amount paid' : 'Taxable amount'}</span>
                  <span className="summary-value fw-semibold">{fmtMoney(c.TaxableAmount)}</span>
                </div>
              </div>
            </div>
          </div>

          {ut === 5 && !scSheetSaved && Number(c.StatusID) === 2 && (
            <div className="alert alert-info py-2 small">
              <i className="bi bi-clipboard-plus me-1" />
              You may fill the Entity &amp; Audio/Video details above at any time. You can take action (including raising defects) below.
            </div>
          )}

          {ut === 5 && [2, 4].includes(Number(c.StatusID)) && !(Number(c.StatusID) === 4 && iActedAtCurrent) && (
            <div className="card ds-card mb-4">
              <div className="card-header">
                <div className="card-title">
                  <i className="bi bi-pencil-square" />
                  Take Action
                </div>
              </div>
              <div className="card-body">
                <form onSubmit={submitSoAction}>
                  <div className="mb-3">
                    <label className="form-label small fw-semibold">
                      Nature of allegation <span className="text-danger">*</span>
                    </label>
                    <select
                      className="form-select"
                      value={soNatureOption}
                      onChange={(e) => {
                        setSoNatureOption(e.target.value);
                        if (e.target.value !== 'Other') setSoNatureOther('');
                      }}
                    >
                      <option value="">--Select--</option>
                      <option value="Violation of Accounting and/or Auditing Standards">Violation of Accounting and/or Auditing Standards</option>
                      <option value="Violation of provisions of Companies Act, 2013">Violation of provisions of Companies Act, 2013</option>
                      <option value="Wrong Certification including wrong declaration in various forms uploaded with ROC,etc.">Wrong Certification including wrong declaration in various forms uploaded with ROC,etc.</option>
                      <option value="Violation of ICAI’s Guidelines">Violation of ICAI’s Guidelines</option>
                      <option value="Disputes regarding Audit of Trust / Societies">Disputes regarding Audit of Trust / Societies</option>
                      <option value="Colluding in fraud with Management / others">Colluding in fraud with Management / others</option>
                      <option value="Personal disputes">Personal disputes</option>
                      <option value="Non-reporting in Audit Report">Non-reporting in Audit Report</option>
                      <option value="Non Communication with previous auditor">Non Communication with previous auditor</option>
                      <option value="Non payment of audit fee of previous auditor">Non payment of audit fee of previous auditor</option>
                      <option value="Disputes under Negotiable Instruments Act">Disputes under Negotiable Instruments Act</option>
                      <option value="Other">Others</option>
                    </select>
                  </div>
                  {soNatureOption === 'Other' && (
                    <div className="mb-3">
                      <label className="form-label small fw-semibold">Nature details</label>
                      <input
                        className="form-control"
                        value={soNatureOther}
                        onChange={(e) => setSoNatureOther(e.target.value)}
                      />
                    </div>
                  )}
                    {!isFirstComplaint && (
                    <div className="mb-3">
                      <label className="form-label small fw-semibold">Is this complaint similar to another complaint filed by a different member against the same member?</label>
                    </div>
                    )}

                   {!isFirstComplaint && soMarkSimilar !== 'no' && !soMarkedSimilarFlag && (
                     <div className="mb-3 p-3 border rounded bg-light">
                       <label className="form-label small fw-semibold">Select a complaint to mark similar with previous complaint <span className="text-danger">*</span></label>
                       {soSimilarLoading ? (
                         <div className="text-muted small py-2">
                           <span className="spinner-border spinner-border-sm me-2" role="status" aria-hidden="true" />
                           Searching for similar complaints...
                         </div>
                       ) : soSimilarCandidates.length === 0 ? (
                         <div className="text-muted small">
                           No similar complaint found with the same respondent registration no or nature of allegation.
                         </div>
                       ) : (
                         <div className="radio-card-list">
                           {soSimilarCandidates.map((cand) => (
                             <div key={cand.CompID} className="radio-card similar-candidate-card">
                               <input
                                 className="form-check-input"
                                 type="radio"
                                 name="soPrevComp"
                                 id={`prevComp${cand.CompID}`}
                                 checked={String(soSelectedPreviousComp) === String(cand.CompID)}
                                 onChange={() => setSoSelectedPreviousComp(cand.CompID)}
                               />
                               <div className="similar-candidate-body">
                                 <label className="radio-card-label d-block" htmlFor={`prevComp${cand.CompID}`}>
                                   <strong>{cand.CompNo}</strong> - {cand.ResName || '—'}{' '}
                                   <span className={`badge-soft ${badgeTone(cand.StatusName)}`}>{cand.StatusName || '—'}</span>{' '}
                                   {soSimilarLinked.includes(Number(cand.CompID)) && (
                                     <span className="badge-soft badge-soft-primary">Marked similar</span>
                                   )}{' '}
                                   <span className="text-muted">filed {cand.EntryDate ? fmtDate(cand.EntryDate) : '—'}</span>
                                 </label>
                                  <button
                                    type="button"
                                    className="btn btn-sm btn-outline-primary similar-candidate-btn"
                                    onClick={() => window.open(`/complaints/${cand.CompID}`, '_blank', 'noopener,noreferrer')}
                                  >
                                    <i className="bi bi-eye me-1" />View Complaint Copy
                                  </button>
                               </div>
                             </div>
                           ))}
                           <button
                             type="button"
                             className="btn btn-primary btn-sm mt-2"
                             disabled={!soSelectedPreviousComp}
                             onClick={() => {
                               setSoSimilarLinked([Number(soSelectedPreviousComp)]);
                               setSoPrimarySimilar(String(soSelectedPreviousComp));
                               setSoAction('');
                               setSoMarkedSimilarFlag(true);
                             }}
                           >
                             Mark Similar
                           </button>
                         </div>
                       )}
                     </div>
                   )}

                    {!isFirstComplaint && !soMarkedSimilarFlag && (
                      <label className="radio-card mt-2 mb-3">
                        <input
                          className="form-check-input"
                          type="radio"
                          name="soMarkSimilarQuestion"
                          id="soMarkSimilarNo"
                          value="no"
                          checked={soMarkSimilar === 'no'}
                          onChange={(e) => {
                            setSoMarkSimilar(e.target.value);
                            setSoMarkedSimilarFlag(false);
                            setSoAction('');
                            setSoSimilarCandidates([]);
                            setSoSimilarLinked([]);
                            setSoPrimarySimilar('');
                            setSoSelectedPreviousComp('');
                          }}
                        />
                        <span className="radio-card-label">No similar case found</span>
                      </label>
                    )}

                    {soMarkedSimilarFlag && (
                      <div className="mb-3">
                        <label className="form-label small fw-semibold">Please select one of the option</label>
                       <div className="radio-card-list mt-2">
                         <label className="radio-card">
                           <input
                             className="form-check-input"
                             type="radio"
                             name="soAction"
                             id="soActionClubbingDirector"
                             value="recommendDD"
                             checked={soAction === 'recommendDD' && soClubbing === 'Clubbing before Director'}
                             onChange={() => {
                               setSoAction('recommendDD');
                               setSoClubbing('Clubbing before Director');
                             }}
                           />
                            <span className="radio-card-label">
                              Clubbing before Director
                              <span className="d-block small text-muted mt-1">{RULE_54.a}</span>
                            </span>
                          </label>
                          <label className="radio-card">
                            <input
                              className="form-check-input"
                              type="radio"
                              name="soAction"
                              id="soActionClubbingCommittee"
                              value="recommendDD"
                              checked={soAction === 'recommendDD' && soClubbing === 'Clubbing before Committee'}
                              onChange={() => {
                                setSoAction('recommendDD');
                                setSoClubbing('Clubbing before Committee');
                              }}
                            />
                            <span className="radio-card-label">
                              Clubbing before Committee
                              <span className="d-block small text-muted mt-1">{RULE_54.b}</span>
                            </span>
                          </label>
                          <label className="radio-card">
                            <input
                              className="form-check-input"
                              type="radio"
                              name="soAction"
                              id="soActionClosure"
                              value="recommendDD"
                              checked={soAction === 'recommendDD' && soClubbing === 'Closure before Committee'}
                              onChange={() => {
                                setSoAction('recommendDD');
                                setSoClubbing('Closure before Committee');
                              }}
                            />
                            <span className="radio-card-label">
                              Closure before Committee
                              <span className="d-block small text-muted mt-1">{RULE_54.c}</span>
                            </span>
                          </label>
                       </div>
                     </div>
                   )}

                   {(soMarkSimilar === 'no' || isFirstComplaint) && (
                     <div className="mb-3">
                       <label className="form-label small fw-semibold">Please select one of the option</label>
                       <div className="radio-card-list mt-2">
                         <label className="radio-card">
                           <input
                             className="form-check-input"
                             type="radio"
                             name="soAction"
                             id="soActionDefect"
                             value="defect"
                             checked={soAction === 'defect'}
                             onChange={(e) => setSoAction(e.target.value)}
                           />
                           <span className="radio-card-label">Send to complainant for defect rectification.</span>
                         </label>
                         <label className="radio-card">
                           <input
                             className="form-check-input"
                             type="radio"
                             name="soAction"
                             id="soActionRegistration"
                             value="recommendDD"
                             checked={soAction === 'recommendDD' && soClubbing === 'Registration'}
                             onChange={() => {
                               setSoAction('recommendDD');
                               setSoClubbing('Registration');
                             }}
                           />
                           <span className="radio-card-label">Registration</span>
                         </label>
                          {/* Assign to Officer option hidden at this stage
                          {[4].includes(Number(c.StatusID)) &&
                            !soRec && (
                              <label className="radio-card">
                                <input
                                  className="form-check-input"
                                  type="radio"
                                  name="soAction"
                                  id="soActionAssignOfficer"
                                  value="assignOfficer"
                                  checked={soAction === 'assignOfficer'}
                                  onChange={(e) => setSoAction(e.target.value)}
                                />
                                <span className="radio-card-label">Assign to Officer for Additional Document</span>
                              </label>
                            )} */}
                       </div>
                     </div>
                   )}
                   {soAction === 'defect' && (
                     <div className="mb-3 p-3 border rounded bg-light">
                       <label className="form-label small fw-semibold">
                         Select defects <span className="text-danger">*</span>
                       </label>
                       <input
                         type="text"
                         className="form-control form-control-sm mb-2"
                         placeholder="Search defect..."
                         value={soDefectSearch}
                         onChange={(e) => setSoDefectSearch(e.target.value)}
                       />
                       {soDefectCatalog.length === 0 ? (
                         <div className="text-muted small">Loading defects...</div>
                       ) : (
                         <div className="border rounded bg-white p-2" style={{ maxHeight: 320, overflowY: 'auto' }}>
                           {soDefectCatalog
                             .filter((defect) => {
                               const q = soDefectSearch.trim().toLowerCase();
                               if (!q) return true;
                                 return `${defect.serial ?? ''} ${defect.code} ${defect.label} ${defect.relevantColumn || ''} ${(defect.fieldTargets || []).join(' ')}`
                                   .toLowerCase()
                                   .includes(q);
                             })
                             .map((defect) => {
                               const code = String(defect.code);
                               const checked = soDefectCodes.includes(code);
                               return (
                                 <div className="form-check mb-2" key={code}>
                                   <input
                                     className="form-check-input"
                                     type="checkbox"
                                     id={`soDefect${code}`}
                                     checked={checked}
                                     onChange={() =>
                                       setSoDefectCodes((prev) =>
                                         prev.includes(code)
                                           ? prev.filter((item) => item !== code)
                                           : [...prev, code]
                                       )
                                     }
                                   />
                                    <label className="form-check-label small" htmlFor={`soDefect${code}`}>
                                       <span className="badge-soft badge-soft-neutral me-1">
                                         S.No. {defect.serial ?? code}
                                       </span>
                                       {defect.label}
                                      {(defect.fieldTargets?.length || defect.relevantColumn) && (
                                        <div className="text-muted mt-1">
                                          <i className="bi bi-input-cursor-text me-1" />
                                          Form I field: {defect.fieldTargets?.length
                                            ? defect.fieldTargets.join(', ')
                                            : defect.relevantColumn}
                                        </div>
                                      )}
                                    </label>
                                 </div>
                               );
                             })}
                           <div className="form-check border-top pt-2 mt-1">
                             <input
                               className="form-check-input"
                               type="checkbox"
                               id="soDefectOther"
                               checked={soOtherDefect}
                               onChange={(e) => setSoOtherDefect(e.target.checked)}
                             />
                             <label className="form-check-label small fw-semibold" htmlFor="soDefectOther">
                               <span className="badge-soft badge-soft-warning me-1">Other</span>
                               Defect not listed above
                             </label>
                           </div>
                         </div>
                       )}
                       {soOtherDefect && (
                         <div className="border rounded bg-white p-3 mt-2">
                           <div className="mb-2">
                             <label className="form-label small fw-semibold mb-1">
                               Defect / question <span className="text-danger">*</span>
                             </label>
                             <input
                               type="text"
                               className="form-control form-control-sm"
                               value={soCustomDefect.question}
                               onChange={(e) =>
                                 setSoCustomDefect((prev) => ({ ...prev, question: e.target.value }))
                               }
                               placeholder="Describe the defect not covered by the list..."
                             />
                           </div>
                           <div className="mb-2">
                             <label className="form-label small fw-semibold mb-1">
                               Relevant column of Form I <span className="text-danger">*</span>
                             </label>
                             <select
                               className="form-select form-select-sm"
                               value={soCustomDefect.relevantColumn}
                               onChange={(e) =>
                                 setSoCustomDefect((prev) => ({ ...prev, relevantColumn: e.target.value }))
                               }
                             >
                               <option value="">Select Form I column...</option>
                               {soDefectColumns.map((option) => (
                                 <option value={option} key={option}>
                                   {option}
                                 </option>
                               ))}
                             </select>
                           </div>
                           <div>
                             <label className="form-label small fw-semibold mb-1">
                               Communication (optional)
                             </label>
                             <textarea
                               className="form-control form-control-sm"
                               rows={3}
                               value={soCustomDefect.communication}
                               onChange={(e) =>
                                 setSoCustomDefect((prev) => ({ ...prev, communication: e.target.value }))
                               }
                               placeholder="Leave blank to auto-generate the communication..."
                             />
                           </div>
                         </div>
                       )}
                       <div className="form-text">
                         {soDefectCodes.length + (soOtherDefect ? 1 : 0)} selected. The selected communication is added to the editor above.
                       </div>
                     </div>
                   )}
                    {soAction === 'recommendDD' && soMarkedSimilarFlag && (
                      <div className="mb-3">
                        <label className="form-label small fw-semibold">
                          Recommendation <span className="text-danger">*</span>
                        </label>
                        <input className="form-control" value={soClubbing} readOnly />
                        {soClubbing !== 'Registration' && (
                          <div className="form-text">
                            <div className="fw-semibold">{rule54TextFor(soClubbing)}</div>
                            <div className="mt-1">
                              <em>{RULE_54_PROVISO}</em>
                            </div>
                            <div className="mt-1">
                              The recommendation then goes to the Director Discipline, who agrees or disagrees with it.
                            </div>
                          </div>
                        )}
                      </div>
                    )}
                    {soAction === 'recommendDD' && !soMarkedSimilarFlag && (soMarkSimilar === 'no' || isFirstComplaint) && (
                      <div className="mb-3">
                        <label className="form-label small fw-semibold">
                          Recommendation <span className="text-danger">*</span>
                        </label>
                        <input className="form-control" value={soClubbing} readOnly />
                        {soClubbing !== 'Registration' && (
                          <div className="form-text">
                            <div className="fw-semibold">{rule54TextFor(soClubbing)}</div>
                            <div className="mt-1">
                              <em>{RULE_54_PROVISO}</em>
                            </div>
                            <div className="mt-1">
                              The recommendation then goes to the Director Discipline, who agrees or disagrees with it.
                            </div>
                          </div>
                        )}
                      </div>
                    )}
                  {soAction === 'similar' && (
                    <div className="mb-3">
                      <label className="form-label small fw-semibold">Similar Complaints</label>
                      {soSimilarLoading ? (
                        <div className="text-muted small py-2">
                          <span className="spinner-border spinner-border-sm me-2" role="status" aria-hidden="true" />
                          Searching for similar complaints...
                        </div>
                      ) : soSimilarCandidates.length === 0 ? (
                        <div className="text-muted small">
                          No similar complaint found with the same respondent registration no or nature of allegation.
                        </div>
                      ) : (
                        <div>
                          {soSimilarCandidates.map((cand) => (
                            <div key={cand.CompID} className="form-check">
                              <input
                                className="form-check-input"
                                type="checkbox"
                                id={`similar${cand.CompID}`}
                                checked={soSimilarLinked.includes(Number(cand.CompID))}
                                onChange={() => toggleSimilar(Number(cand.CompID))}
                              />
                              <label className="form-check-label small" htmlFor={`similar${cand.CompID}`}>
                                <strong>{cand.CompNo}</strong> - {cand.ResName || '—'}{' '}
                                <span className="badge-soft badge-soft-neutral">{cand.StatusName || '—'}</span>{' '}
                                <span className="text-muted">filed {cand.EntryDate ? fmtDate(cand.EntryDate) : '—'}</span>
                              </label>
                            </div>
                          ))}
                          {soSimilarLinked.length > 0 && (
                            <div className="mt-2">
                              <label className="form-label small fw-semibold">
                                Move this complaint to the same stage as this previous complaint{' '}
                                <span className="text-danger">*</span>
                              </label>
                              <select
                                className="form-select"
                                value={soPrimarySimilar}
                                onChange={(e) => setSoPrimarySimilar(e.target.value)}
                                required
                              >
                                {soSimilarCandidates
                                  .filter((x) => soSimilarLinked.includes(Number(x.CompID)))
                                  .map((x) => (
                                    <option key={x.CompID} value={x.CompID}>
                                      {x.CompNo} ({x.StatusName || 'status ' + x.StatusID})
                                    </option>
                                  ))}
                              </select>
                            </div>
                          )}
                        </div>
                      )}
                    </div>
                  )}
                  {soAction === 'assignOfficer' && (
                    <div className="mb-3">
                      <label className="form-label small fw-semibold">Select Officer</label>
                      <select className="form-select" value={soOfficer} onChange={(e) => setSoOfficer(e.target.value)} required>
                        <option value="">--Select Officer--</option>
                        {officers.map((m) => (
                          <option key={m.value} value={m.value}>{m.label}</option>
                        ))}
                      </select>
                    </div>
                  )}
                  <div className="mb-3">
                    <label className="form-label small fw-semibold">
                      {soAction === 'defect' ? 'Communication / Remarks' : 'Remarks'}{' '}
                      <span className="text-danger">*</span>
                    </label>
                    {soAction === 'defect' && (
                      <div className="form-text mb-1">
                        The selected defect communications are filled in automatically. You can edit the text before sending.
                      </div>
                    )}
                    <RichEditor value={soRemarks} onChange={setSoRemarks} required />
                  </div>
                  <div className="mb-3">
                    <label className="form-label small fw-semibold">
                      {soAction === 'defect' ? 'Supporting document (optional, PDF, max 20 MB)' : 'Attachment (PDF, max 20 MB)'}
                    </label>
                    <input
                      type="file"
                      className="form-control"
                      accept=".pdf"
                      onChange={(e) => setSoFile(e.target.files[0] || null)}
                    />
                  </div>
                  <button type="submit" className="btn btn-primary w-100" disabled={soBusy}>
                    {soBusy && <span className="spinner-border spinner-border-sm me-1" role="status" aria-hidden="true" />}
                    <i className="bi bi-send me-1" />Submit
                  </button>
                </form>
              </div>
            </div>
          )}

          {/* The DD has approved calling for an additional document on the case.
              The document may be called for from the Complainant, the Respondent
              and/or the Third Party - any combination of them. */}
          {ut === 5 && !iActedAtCurrent && Number(c.StatusID) === 56 && (
            <AdditionalDocumentRequestCard compId={id} c={c} onRefresh={reload} />
          )}

          {ut === 5 && !iActedAtCurrent && Number(c.StatusID) === 66 && (
            <div className="card ds-card mb-4">
              <div className="card-header">
                <div className="card-title">
                  <i className="bi bi-envelope-paper" />
                  Communicate Clubbing Decision
                </div>
              </div>
              <div className="card-body">
                {c.ClubbedWithCompID && (
                  <div className="alert alert-info small">
                    <strong>Rule 5(4){rule54Clause} - convey this fact to:</strong>
                    <ul className="mb-0 mt-1">
                      <li>
                        First complainant: {c.ClubbedWithComplainant || '—'}
                        {c.ClubbedWithComplainantEmail ? ` (${c.ClubbedWithComplainantEmail})` : ''} — complaint{' '}
                        {c.ClubbedWithCompNo}
                      </li>
                      <li>
                        New complainant: {c.ComplainantName || '—'}
                        {c.ComplainantEmail ? ` (${c.ComplainantEmail})` : ''}
                      </li>
                      <li>
                        Respondent: {c.ResName || '—'}
                        {c.ResEmailID ? ` (${c.ResEmailID})` : ''}
                      </li>
                    </ul>
                    <div className="mt-2">
                      <i className="bi bi-info-circle me-1" />
                      In a clubbing case this final communication is issued for this complaint only - every clubbed
                      complaint is communicated separately.
                    </div>
                  </div>
                )}
                {clubbingRuleText && (
                  <div className="alert alert-light border small">
                    <div className="fw-semibold">{clubbingRuleText}</div>
                    <div className="mt-1">
                      <em>{RULE_54_PROVISO}</em>
                    </div>
                  </div>
                )}
                <form onSubmit={submitSoCommunication}>
                  <div className="mb-3">
                    <label className="form-label small fw-semibold">
                      Communication Letter <span className="text-danger">*</span>{' '}
                      <span className="text-muted fw-normal">
                        (From is auto filled and locked - only the middle can be changed)
                      </span>
                    </label>
                    <CommunicationEditor
                      fromName={user?.NameOfTheUser || ''}
                      fromDesignation={DESIGNATIONS[ut] || 'Disciplinary Directorate, ICAI'}
                      fromEmail={user?.Email || user?.EmailID || ''}
                      body={soComDefaultBody}
                      onChange={setSoComRemarks}
                      onBodyChange={setSoComBody}
                      required
                    />
                  </div>
                  <div className="mb-3">
                    <label className="form-label small fw-semibold">
                      Attach Letter <span className="text-danger">*</span> <span className="text-muted fw-normal">(PDF, max 20 MB)</span>
                    </label>
                    <input
                      type="file"
                      className="form-control"
                      accept=".pdf"
                      onChange={(e) => setSoComFile(e.target.files[0] || null)}
                    />
                  </div>
                  <button type="submit" className="btn btn-primary w-100" disabled={soComBusy}>
                    {soComBusy && <span className="spinner-border spinner-border-sm me-1" role="status" aria-hidden="true" />}
                    <i className="bi bi-send me-1" />
                    {c.ClubbedWithCompID
                      ? 'Send communication for this complaint only'
                      : 'Send to Respondent & Complainant'}
                  </button>
                </form>
              </div>
            </div>
          )}

          {ut === 4 && !iActedAtCurrent && Number(c.StatusID) === 5 && (
            <div className="card ds-card mb-4">
              <div className="card-header">
                <div className="card-title">
                  <i className="bi bi-diagram-3" />
                  Director Discipline Decision
                </div>
              </div>
              <div className="card-body">
                {c.ClubbedWithCompID && (
                  <div className="alert alert-info small mb-2">
                    <strong>Clubbing/Closure:</strong> This complaint is clubbed/closure with{' '}
                    <button
                      type="button"
                      className="btn btn-link btn-sm p-0 align-baseline"
                      onClick={() => openClubbedComplaint(c.ClubbedWithCompID)}
                    >
                      {c.ClubbedWithCompNo || c.ClubbedWithCompID}
                    </button>
                    <div className="mt-1">
                      Respondent: {c.ClubbedWithResName || '—'} · First complainant:{' '}
                      {c.ClubbedWithComplainant || '—'} · Previous complaint status:{' '}
                      {c.ClubbedWithStatusName || '—'} · Rule:{' '}
                      {c.ClubRule ? `5(4)(${c.ClubRule})` : '5(4)(a)'}
                    </div>
                  </div>
                )}
                {clubbedComplaintsList && clubbedComplaintsList.length > 0 && (
                  <div className="alert alert-info small mb-2">
                    <strong>Clubbed/Closure complaints with this complaint:</strong>
                    <ul className="mb-0 mt-1">
                      {clubbedComplaintsList.map((cc) => (
                        <li key={cc.CompID}>
                          <button
                            type="button"
                            className="btn btn-link btn-sm p-0 align-baseline"
                            onClick={() => openClubbedComplaint(cc.CompID)}
                          >
                            {cc.CompNo}
                          </button>{' '}
                          - {cc.ComplainantName || cc.ResName || '—'} · <em>{cc.StatusName || '—'}</em>
                        </li>
                      ))}
                    </ul>
                    <div className="mt-1">
                      Click on any complaint number to check its complete details.
                    </div>
                  </div>
                )}
                <p className="small text-muted mb-3">
                  Recommendation forwarded by the Vetting Officer: <strong>{soRecType}</strong>.
                </p>
                {rule54TextFor(soRecType) && (
                  <div className="alert alert-light border small mb-3">
                    <div className="fw-semibold">{rule54TextFor(soRecType)}</div>
                    <div className="mt-1">
                      <em>{RULE_54_PROVISO}</em>
                    </div>
                  </div>
                )}
                <form onSubmit={submitDDDecision}>
                  <div className="mb-3">
                    <label className="form-label small fw-semibold">Please select one of the option <span className="text-danger">*</span></label>
                    <div className="radio-card-list mt-2">
                      <label className="radio-card">
                        <input
                          className="form-check-input"
                          type="radio"
                          name="dd54Choice"
                          id="dd54Agree"
                          value="agree"
                          checked={dd54Choice === 'agree'}
                          onChange={(e) => setDd54Choice(e.target.value)}
                        />
                        <span className="radio-card-label">
                          {soRecType === 'Registration'
                            ? "Agree - register the complaint; the SO sends the query to take the Respondent's written statement"
                            : soRecType === 'Clubbing before Director'
                              ? 'Agree - club this complaint with the previous complaint'
                              : soRecType === 'Clubbing before Committee'
                                ? 'Agree - place this complaint before the Committee / Board of Discipline for the clubbing decision'
                                : 'Agree - place this complaint before the Committee / Board of Discipline for closure'}
                        </span>
                      </label>
                      <label className="radio-card">
                        <input
                          className="form-check-input"
                          type="radio"
                          name="dd54Choice"
                          id="dd54Disagree"
                          value="disagree"
                          checked={dd54Choice === 'disagree'}
                          onChange={(e) => setDd54Choice(e.target.value)}
                        />
                        <span className="radio-card-label">Disagree - send the complaint back to the SO for further action</span>
                      </label>
                    </div>
                  </div>

                  {isCommitteeRecommendation && dd54Choice === 'agree' && (
                    <div className="mb-3">
                      <label className="form-label small fw-semibold">
                        Select Committee / Board of Discipline <span className="text-danger">*</span>
                      </label>
                      <select
                        className="form-select"
                        value={wfCommittee}
                        onChange={(e) => setWfCommittee(e.target.value)}
                        required
                      >
                        <option value="">--Select Committee / Board of Discipline--</option>
                        <option value="Board of Discipline">Board of Discipline</option>
                        {committees.map((m) => (
                          <option key={m.value} value={m.label}>{m.label}</option>
                        ))}
                      </select>
                    </div>
                  )}

                  <div className="mb-3">
                    <label className="form-label small fw-semibold">Remarks <span className="text-danger">*</span></label>
                    <RichEditor value={ddClubbingRemarks} onChange={setDdClubbingRemarks} required />
                  </div>
                  <button type="submit" className="btn btn-primary w-100" disabled={ddClubbingBusy}>
                    {ddClubbingBusy && <span className="spinner-border spinner-border-sm me-1" role="status" aria-hidden="true" />}
                    <i className="bi bi-check2-circle me-1" />Submit Decision
                  </button>
                </form>
              </div>
            </div>
          )}

          {/* Committee decision on a clubbing / closure case placed before it by the
              Director Discipline (status 69 = clubbing, status 68 = closure). Agree
              returns it to the SO (status 66) to communicate; Disagree sends it back
              to the SO for further action (status 2). */}
          {isCommitteeStage && isCommitteeActor && !iActedAtCurrent && (
            <div className="card ds-card mb-4">
              <div className="card-header">
                <div className="card-title">
                  <i className="bi bi-people" />
                  {Number(c.StatusID) === 68 ? 'Committee Decision on Closure' : 'Committee Decision on Clubbing'}
                </div>
              </div>
              <div className="card-body">
                <p className="small text-muted mb-3">
                  {Number(c.StatusID) === 68
                    ? 'The Director Discipline has placed this complaint before the Committee for closure. Agree to close it and return it to the SO for communication, or disagree and send it back to the SO for further action.'
                    : 'The Director Discipline has placed this complaint before the Committee / Board of Discipline for a clubbing decision. Agree to club it and return it to the SO for communication, or disagree and send it back to the SO for further action.'}
                </p>
                <div className="alert alert-light border small mb-3">
                  <div className="fw-semibold">{Number(c.StatusID) === 68 ? RULE_54.c : RULE_54.b}</div>
                  <div className="mt-1">
                    <em>{RULE_54_PROVISO}</em>
                  </div>
                </div>
                <form onSubmit={submitCommitteeClubbing}>
                  <div className="mb-3">
                    <label className="form-label small fw-semibold">Please select one of the option</label>
                    <div className="radio-card-list mt-2">
                      <label className="radio-card">
                        <input
                          className="form-check-input"
                          type="radio"
                          name="cmDecision"
                          id="cmAgree"
                          value="agree"
                          checked={cmDecision === 'agree'}
                          onChange={(e) => setCmDecision(e.target.value)}
                        />
                        <span className="radio-card-label">Agree - return the complaint to the SO to communicate the decision</span>
                      </label>
                      <label className="radio-card">
                        <input
                          className="form-check-input"
                          type="radio"
                          name="cmDecision"
                          id="cmDisagree"
                          value="disagree"
                          checked={cmDecision === 'disagree'}
                          onChange={(e) => setCmDecision(e.target.value)}
                        />
                        <span className="radio-card-label">Disagree - send the complaint back to the SO for further action</span>
                      </label>
                    </div>
                  </div>
                  <div className="mb-3">
                    <label className="form-label small fw-semibold">Remarks <span className="text-danger">*</span></label>
                    <RichEditor value={cmRemarks} onChange={setCmRemarks} required />
                  </div>
                  <button type="submit" className="btn btn-primary w-100" disabled={cmBusy}>
                    {cmBusy && <span className="spinner-border spinner-border-sm me-1" role="status" aria-hidden="true" />}
                    <i className="bi bi-check2-circle me-1" />Submit Decision
                  </button>
                </form>
              </div>
            </div>
          )}

          {ut === 13 && !iActedAtCurrent && Number(c.StatusID) === 124 && (
            <div className="card ds-card mb-4">
              <div className="card-header">
                <div className="card-title">
                  <i className="bi bi-person-check" />
                  Vetting Officer - {soRecType} Recommendation
                </div>
              </div>
              <div className="card-body">
                <p className="small text-muted mb-3">
                  The SO has recommended this complaint for {soRecType.toLowerCase()}. Forward it to the Director
                  Discipline for a decision, or send it back to the SO for further action (DC Flow #103/#104/#123).
                </p>
                {rule54TextFor(soRecType) && (
                  <div className="alert alert-light border small mb-3">
                    <div className="fw-semibold">{rule54TextFor(soRecType)}</div>
                    <div className="mt-1">
                      <em>{RULE_54_PROVISO}</em>
                    </div>
                  </div>
                )}
                <form onSubmit={submitWO}>
                  <div className="mb-3">
                    <label className="form-label small fw-semibold">Please select one of the option</label>
                    <div className="radio-card-list mt-2">
                      <label className="radio-card">
                        <input
                          className="form-check-input"
                          type="radio"
                          name="woDecision"
                          id="woAgree"
                          value="agree"
                          checked={woDecision === 'agree'}
                          onChange={(e) => setWoDecision(e.target.value)}
                        />
                        <span className="radio-card-label">Agree - Forward to Director Discipline for decision</span>
                      </label>
                      <label className="radio-card">
                        <input
                          className="form-check-input"
                          type="radio"
                          name="woDecision"
                          id="woDisagree"
                          value="disagree"
                          checked={woDecision === 'disagree'}
                          onChange={(e) => setWoDecision(e.target.value)}
                        />
                        <span className="radio-card-label">Disagree - Send back to SO for further action</span>
                      </label>
                    </div>
                  </div>
                  {woDecision === 'agree' && (
                    <div className="mb-3">
                      <label className="form-label small fw-semibold">Select Director Discipline (DD) <span className="text-danger">*</span></label>
                      <select className="form-select" value={woDdId} onChange={(e) => setWoDdId(e.target.value)} required>
                        <option value="">--Select DD--</option>
                        {ddMembers.map((m) => (
                          <option key={m.value} value={m.value}>{m.label}</option>
                        ))}
                      </select>
                    </div>
                  )}
                  <div className="mb-3">
                    <label className="form-label small fw-semibold">Remarks <span className="text-danger">*</span></label>
                    <RichEditor value={woRemarks} onChange={setWoRemarks} required />
                  </div>
                  <button type="submit" className="btn btn-primary w-100" disabled={woBusy}>
                    {woBusy && <span className="spinner-border spinner-border-sm me-1" role="status" aria-hidden="true" />}
                    <i className="bi bi-send me-1" />Submit
                  </button>
                </form>
              </div>
            </div>
          )}

          {ut === 4 && !iActedAtCurrent && !ddActionStatuses.includes(Number(c.StatusID)) && Number(c.StatusID) !== 55 && (
            <div className="card ds-card mb-4">
              <div className="card-header">
                <div className="card-title">
                  <i className="bi bi-person-bounding-box" />
                  Assign To SO for Scrutiny
                </div>
              </div>
              <div className="card-body">
                <form onSubmit={assignToSO}>
                  <div className="mb-3">
                    <label className="form-label small fw-semibold">Select SO Member</label>
                    <select className="form-select" value={soId} onChange={(e) => setSoId(e.target.value)} required>
                      <option value="">--Select SO--</option>
                      {soMembers.map((m) => (
                        <option key={m.value} value={m.value}>{m.label}</option>
                      ))}
                    </select>
                  </div>
                  <div className="mb-3">
                    <label className="form-label small fw-semibold">Remarks</label>
                    <RichEditor value={ddRemarks} onChange={setDdRemarks} />
                  </div>
                  <div className="mb-3">
                    <label className="form-label small fw-semibold">Attachment (PDF, max 20 MB)</label>
                    <input
                      type="file"
                      className="form-control"
                      accept=".pdf"
                      onChange={(e) => setDdFile(e.target.files[0] || null)}
                    />
                  </div>
                  <button type="submit" className="btn btn-primary w-100" disabled={ddBusy}>
                    {ddBusy && <span className="spinner-border spinner-border-sm me-1" role="status" aria-hidden="true" />}
                    <i className="bi bi-send me-1" />Assign To SO
                  </button>
                </form>
              </div>
            </div>
          )}

          {(isRespondent || isAnswerableMember) && Number(c.StatusID) === 15 && (
            <RespondentStatementCard
              compId={id}
              c={c}
              onRefresh={reload}
              isAnswerableMember={isAnswerableMember}
              alreadySubmitted={(c.subStatus || []).some(
                (s) => Number(s.StatusID) === 16 && Number(s.UserID) === Number(user?.UserID)
              )}
            />
          )}

          {writtenStatements.length > 0 && (viewerIsInternal || isRespondent || isAnswerableMember) && (
            <div className="card ds-card mb-4">
              <div className="card-header">
                <div className="card-title">
                  <i className="bi bi-journal-text" />
                  Written Statement{writtenStatements.length > 1 ? 's' : ''} filed by Answerable Members
                </div>
              </div>
              <div className="card-body">
                <div className="table-responsive">
                  <table className="table table-sm align-middle mb-0">
                    <thead>
                      <tr>
                        <th style={{ width: 40 }}>#</th>
                        <th>Member</th>
                        <th>Date</th>
                        <th>Remarks</th>
                        <th>Document</th>
                      </tr>
                    </thead>
                    <tbody>
                      {writtenStatements.map((s, i) => (
                        <tr key={s.CSubStatusID || i}>
                          <td>{i + 1}</td>
                          <td>{s.ByUserName || s.ByUserEmail || 'Answerable Member'}</td>
                          <td className="text-nowrap">{fmtDate(s.Decisiondate || s.EntryDate)}</td>
                          <td>
                            <div
                              className="rich-remark mb-0"
                              dangerouslySetInnerHTML={{ __html: sanitizeHtml(s.Remarks) || '—' }}
                            />
                          </td>
                          <td>
                            {s.Attachment ? (
                              <a
                                className="btn btn-sm btn-outline-primary"
                                href={`/documents/${s.Attachment}`}
                                target="_blank"
                                rel="noreferrer"
                              >
                                <i className="bi bi-file-earmark-pdf me-1" />View
                              </a>
                            ) : (
                              '—'
                            )}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            </div>
          )}

          {isComplainant && Number(c.StatusID) === 22 && (
            <ComplainantRejoinderCard compId={id} c={c} onRefresh={reload} />
          )}

          {/* Additional document - the party it was called for from furnishes it
              here. The complaint waits until every requested party has submitted. */}
          {viewerRole && adRequest && Number(c.StatusID) === 51 && (
            adRequest.ViewerSubmitted ? (
              <AdditionalDocumentSubmittedCard role={viewerRole} />
            ) : adPendingForViewer ? (
              <AdditionalDocumentCard compId={id} c={c} onRefresh={reload} role={viewerRole} />
            ) : null
          )}

          {/* The complaint waits at status 51 until every party the additional
              document was called for from has furnished it. */}
          {viewerIsInternal && adRequest && Number(c.StatusID) === 51 && (
            <div className="card ds-card mb-4">
              <div className="card-header">
                <div className="card-title">
                  <i className="bi bi-hourglass-split" />
                  Additional Document - Awaiting the Parties
                </div>
              </div>
              <div className="card-body">
                <p className="small text-muted mb-2">
                  The additional document was called for from:{' '}
                  <strong>{(adRequest.RequestedFrom || []).map((p) => AD_PARTY_TITLE[p] || p).join(', ')}</strong>
                </p>
                {(adRequest.Pending || []).length ? (
                  <div className="alert alert-warning small mb-0">
                    <i className="bi bi-clock me-1" />
                    Awaiting the document from{' '}
                    <strong>{(adRequest.Pending || []).map((p) => AD_PARTY_TITLE[p] || p).join(', ')}</strong>. The
                    complaint will not move forward until it is received from all of them.
                  </div>
                ) : (
                  <div className="alert alert-success small mb-0">
                    <i className="bi bi-check2-circle me-1" />
                    The document has been received from every party it was called for from.
                  </div>
                )}
              </div>
            </div>
          )}

          {activePanels.map((panel) => (
            <RoleActionCard
              key={panel.title}
              panel={panel}
              members={wfMembers}
              onTransition={workflowTransition}
              complaint={c}
              currentUser={user}
            />
          ))}
        </div>
      </div>

      {/* Rule 5(4) - complete details of a complaint that has been clubbed or
          closed against the complaint on screen. */}
      {clubbedModal && (
        <>
          <div className="modal-backdrop show" onClick={closeClubbedModal} />
          <div
            className="modal show d-block"
            role="dialog"
            tabIndex="-1"
            onMouseDown={(e) => {
              if (e.target === e.currentTarget) closeClubbedModal();
            }}
          >
            <div className="modal-dialog modal-dialog-centered modal-lg">
              <div className="modal-content">
                <div className="modal-header">
                  <h5 className="modal-title">
                    <i className="bi bi-diagram-3 me-2" />
                    Clubbed / Closure Complaint Details
                  </h5>
                  <button type="button" className="btn-close" onClick={closeClubbedModal} aria-label="Close" />
                </div>
                <div className="modal-body">
                  {clubbedModal.loading && (
                    <div className="text-center py-4">
                      <span className="spinner-border text-primary" role="status" />
                      <div className="text-muted small mt-2">Loading complaint details...</div>
                    </div>
                  )}
                  {!clubbedModal.loading && clubbedModal.error && (
                    <div className="alert alert-danger small mb-0">{clubbedModal.error}</div>
                  )}
                  {!clubbedModal.loading && clubbedModal.data && (
                    <>
                      <dl className="row mb-2">
                        <DetailRow
                          label="Complaint No"
                          value={<span className="fw-semibold">{clubbedModal.data.CompNo}</span>}
                        />
                        <DetailRow label="Complaint Type" value={clubbedModal.data.CompTypeName} />
                        <DetailRow label="Complainant" value={clubbedModal.data.ComplainantName} />
                        <DetailRow label="Respondent" value={clubbedModal.data.ResName} />
                        <DetailRow
                          label="Registration / Firm No"
                          value={clubbedModal.data.ResRegistrationNo || clubbedModal.data.FirmNo}
                        />
                        <DetailRow
                          label="Status"
                          value={
                            <span className={`badge-soft ${badgeTone(clubbedModal.data.StatusName)}`}>
                              {statusLabel(clubbedModal.data.StatusName, clubbedModal.data.StatusID)}
                            </span>
                          }
                        />
                        <DetailRow label="Entry Date" value={fmtDate(clubbedModal.data.EntryDate)} />
                        <DetailRow
                          label="Clubbed / Closed With"
                          value={clubbedModal.data.ClubbedWithCompNo || '—'}
                        />
                        <DetailRow
                          label="Rule"
                          value={clubbedModal.data.ClubRule ? `Rule 5(4)(${clubbedModal.data.ClubRule})` : '—'}
                        />
                      </dl>
                      <div className="small text-muted">
                        Documents on record: {clubbedModal.data.documents?.length || 0} · Status history entries:{' '}
                        {clubbedModal.data.statusHistory?.length || 0}
                      </div>
                    </>
                  )}
                </div>
                <div className="modal-footer">
                  <button type="button" className="btn btn-light" onClick={closeClubbedModal}>
                    Close
                  </button>
                  {clubbedModal.data && (
                    <button
                      type="button"
                      className="btn btn-primary"
                      onClick={() => {
                        const cid = clubbedModal.data.CompID;
                        closeClubbedModal();
                        navigate(`/complaints/${cid}`);
                      }}
                    >
                      <i className="bi bi-box-arrow-up-right me-1" />Open Full Complaint
                    </button>
                  )}
                </div>
              </div>
            </div>
          </div>
        </>
      )}

      {defectPanelOpen && c.defects?.length > 0 && (
        <div
          className="modal d-block"
          role="dialog"
          aria-modal="true"
          style={{ background: 'rgba(15, 23, 42, 0.55)', zIndex: 1080 }}
        >
          <div className="modal-dialog modal-lg modal-dialog-centered modal-dialog-scrollable">
            <div className="modal-content">
              <div className="modal-header">
                <h5 className="modal-title">
                  <i className="bi bi-list-check me-2" />
                  Defect Rectification
                </h5>
                <button
                  type="button"
                  className="btn-close"
                  onClick={() => setDefectPanelOpen(false)}
                  aria-label="Close"
                />
              </div>
              <div className="modal-body">
                <DefectRectificationCard
                  compId={id}
                  c={c}
                  onRefresh={reload}
                  canEdit={isComplainant && Number(c.StatusID) === 3}
                />
              </div>
              <div className="modal-footer">
                <button type="button" className="btn btn-light" onClick={() => setDefectPanelOpen(false)}>
                  Close
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}