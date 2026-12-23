const express = require('express');
const { query, executeScalar, executeNonQuery } = require('../config/db');
const { authMiddleware, generateOTP } = require('../services/auth');
const { sendOTPEmail } = require('../services/mailer');
const { buildComplaintPdf } = require('../services/formPdf');
const { buildDefectSheet } = require('../services/defectSheetPdf');
const { buildScrutinyPdf } = require('../services/scrutinyPdf');
const { buildScrutinyDefaults } = require('../services/scrutinyDefaults');
const {
  ensureRespondentUserForComplaint,
  ensureAnswerableUserFromMember,
  ensureAnswerableUsersForComplaint,
} = require('../services/respondent');
const { statusText } = require('../utils/statusText');
const { writeAudit, diffRows } = require('../services/audit');
const { generateWsLetterPdf, generateRejoinderLetterPdf, saveGeneratedLetter } = require('../services/letterPdf');
const { sendMail } = require('../services/mailer');
const {
  isInternalUser,
  resolvePartyRole,
  isClubbedComplainant,
  filterHistoryForParty,
  buildInternalDocuments,
  buildAdRequestState,
  viewerHasSubmitted,
  AD_PARTIES,
} = require('../services/complaintAccess');
const { findPartyActionPendingIds } = require('../services/partyActions');
const { getDefects, findDefect, buildDefectCommunication, FORM_I_COLUMNS } = require('../services/defectCatalog');
const { getDefectTargets, getDefectFieldLabels } = require('../services/defectFields');

const router = express.Router();
router.use(authMiddleware);

// The Sub SO only files offline complaints and views the ones they filed. Once
// submitted, the regular SO / scrutiny / closure flow owns the complaint.
router.use((req, res, next) => {
  const ut = Number(req.user.UserType);
  if (ut === 14) {
    const isSubmit = req.method === 'POST' && req.path === '/';
    const isDraftEdit = req.method === 'PUT' && /^\/\d+$/.test(req.path);
    if (req.method === 'GET' || req.method === 'HEAD' || isSubmit || isDraftEdit) return next();
    return res.status(403).json({ error: 'Sub SO can only submit and view offline complaints' });
  }
  if (ut === 15) {
    const isSubmit = req.method === 'POST' && req.path === '/';
    const isDraftEdit = req.method === 'PUT' && /^\/\d+$/.test(req.path);
    if (req.method === 'GET' || req.method === 'HEAD' || isSubmit || isDraftEdit) return next();
    return res.status(403).json({ error: 'Info Sub SO can only submit and view information records' });
  }
  if (ut === 16) {
    const isStatusChange = req.method === 'POST' && /^\/\d+\/status$/.test(req.path);
    const isAdRequest = req.method === 'POST' && /^\/\d+\/additional-document-request$/.test(req.path);
    if (req.method === 'GET' || req.method === 'HEAD' || isStatusChange || isAdRequest) return next();
    return res.status(403).json({ error: 'Info SO can only review and update information records' });
  }
  return next();
});

// Fields that must be present on every submitted complaint (drafts and
// information records stay optional). The same rules are applied on create and
// update so the server never accepts a payload the form itself would reject.
const VALID_IDENTITY_TYPES = new Set(['PAN', 'AADHAAR', 'VOTER_ID', 'PASSPORT', 'DRIVING_LICENCE', 'OTHER']);
const IDENTITY_NUMBER_PATTERNS = {
  PAN: /^[A-Z]{3}[PCHFATBLJGK][A-Z][0-9]{4}[A-Z]$/i,
  AADHAAR: /^\d{12}$/,
  VOTER_ID: /^[A-Z0-9]{6,20}$/i,
  PASSPORT: /^[A-Z0-9]{6,12}$/i,
  DRIVING_LICENCE: /^[A-Z0-9\-\/]{6,20}$/i,
  OTHER: /^[A-Z0-9\-\/ ]{4,30}$/i,
};

function validateSubmissionFields(b, { isDraft, isInformant, compTypeName }) {
  if (isDraft || isInformant) return null;

  const identityType = String(b.identityType || '').trim().toUpperCase();
  if (!VALID_IDENTITY_TYPES.has(identityType)) return 'Please select Identity Type';
  const identityNumber = String(b.aadharNo || '').trim();
  if (!identityNumber) return 'Please enter Identity Number';
  const pattern = IDENTITY_NUMBER_PATTERNS[identityType];
  if (pattern && !pattern.test(identityNumber.toUpperCase())) {
    return 'Please enter a valid Identity Number';
  }
  if (!String(b.aadharPhoto || '').trim()) return 'Please upload Identity Proof';

  // Organisation / entity complainants must identify the entity and the person
  // authorised to sign on its behalf (Rule 3(2)-(4)).
  if (compTypeName && !/individual/i.test(String(compTypeName))) {
    if (!String(b.regulatorName || '').trim()) return 'Please enter Organisation / Entity Name';
    if (!String(b.regulatorDesignation || '').trim()) return 'Please enter Designation / Capacity';
  }

  // The same respondent address fields required by the form must survive a
  // direct API submission. These values feed Form I columns 2 and 4.
  if (!String(b.resProfessionalAddress || '').trim()) return 'Please enter Professional Address';
  if (!String(b.resCommunicationAddress || '').trim()) return 'Please enter Communication Address';
  if (!String(b.resStateId || '').trim()) return 'Please select Communication State';
  if (!String(b.resCityId || '').trim()) return 'Please select Communication City';
  const isFirm = b.isFirm === true || b.isFirm === 1 || b.isFirm === '1';
  if (isFirm) {
    if (!String(b.nameOfFirm || '').trim()) return 'Please enter Name of Firm';
    if (!String(b.firmProfStateId || '').trim()) return 'Please select Professional State';
    if (!String(b.firmProfCityId || '').trim()) return 'Please select Professional City';
  } else {
    if (!String(b.resName || '').trim()) return 'Please enter Respondent Name';
    if (!String(b.resRegistrationNo || '').trim()) return 'Please enter Membership Number';
  }
  return null;
}

// RStateName / RCityName are the respondent's professional place names, while
// RStateID / RCityID are the communication place IDs. Older drafts and direct
// API callers may send only the firm's professional IDs, so resolve the missing
// labels from the masters instead of leaving Form I column 4 blank.
async function resolveProfessionalPlaceNames(b, cur) {
  const current = cur || {};
  const isFirm = b.isFirm === undefined || b.isFirm === null
    ? Number(current.IsFirm) === 1
    : !!(b.isFirm === true || b.isFirm === 1 || b.isFirm === '1');
  let stateName = String(b.rStateName ?? b.resStateName ?? current.RStateName ?? '').trim();
  let cityName = String(b.rCityName ?? b.resCityName ?? current.RCityname ?? current.RCityName ?? '').trim();
  if (isFirm) {
    const stateId = b.firmProfStateId ?? current.FirmProfStateID;
    const cityId = b.firmProfCityId ?? current.FirmProfCityID;
    if (!stateName && stateId) {
      const rows = await query('SELECT StateName FROM tbl_StateMaster WHERE StateID=@id', { id: stateId });
      stateName = String(rows[0]?.StateName || '').trim();
    }
    if (!cityName && cityId) {
      const rows = await query('SELECT CityName FROM tbl_CityMaster WHERE CityID=@id', { id: cityId });
      cityName = String(rows[0]?.CityName || '').trim();
    }
  }
  return { stateName: stateName || null, cityName: cityName || null };
}

async function getComplaintAccess(req, id) {
  try {
    const rows = await query('SELECT CompID, UserID, ResEmailID, ClubbedWithCompID, IsInformant FROM tbl_NewComplaint WHERE CompID=@id', { id });
    if (rows.length === 0) return { allowed: false, reason: 'Complaint not found' };
    const c = rows[0];
    const isInfoRecord = Number(c.IsInformant) === 1;
    const ut = Number(req.user.UserType);
    const answerableForGate = isInfoRecord ? await query('SELECT * FROM tbl_AnswerableMember WHERE CompID=@id', { id }) : [];
    const infoPartyRole = isInfoRecord ? resolvePartyRole(req.user, c, answerableForGate) : null;
    const isInfoPartyViewer = isInfoRecord && ut === 2 && ['respondent', 'thirdparty'].includes(infoPartyRole);
    if (isInfoRecord && ![1, 15, 16].includes(ut) && !isInfoPartyViewer) {
      return { allowed: false, reason: 'You are not authorised to view this information record' };
    }
    if (!isInfoRecord && INFORMATION_ROLES.includes(ut)) {
      return { allowed: false, reason: 'Info users can only access information records' };
    }
    if (isInfoRecord && ut === 15) {
      const own = await query(
        'SELECT TOP 1 CompStatusID FROM tbl_ComplaintStatus WHERE CompaintID=@id AND UserID=@uid',
        { id, uid: Number(req.user.UserID) }
      );
      if (!own.length) return { allowed: false, reason: 'You are not authorised to view this information record' };
    }
    const answerable = isInfoRecord ? answerableForGate : await query('SELECT * FROM tbl_AnswerableMember WHERE CompID=@id', { id });
    // Info Sub SO creates information records on behalf of the informant, so
    // their UserID must not make them a "complainant" party. Info users are
    // internal staff; the respondent / answerable members remain parties.
    const isInfoStaffViewer = isInfoRecord && [1, 15, 16].includes(ut);
    let viewerRole = isInfoStaffViewer ? null : resolvePartyRole(req.user, c, answerable);
    const directComplainant = viewerRole === 'complainant';
    const viewerIsInternal = isInfoStaffViewer || (!isInfoRecord && isInternalUser(req.user) && !viewerRole);
    if (!viewerIsInternal && !viewerRole) {
      const clubbedParty = isClubbedComplainant(req.user, c) ||
        (await query(
          'SELECT TOP 1 CompID FROM tbl_NewComplaint WHERE ClubbedWithCompID=@id AND UserID=@uid',
          { id, uid: Number(req.user.UserID) }
        )).length > 0;
      if (!clubbedParty) return { allowed: false, reason: 'Not allowed' };
      viewerRole = 'complainant';
    }
    return { allowed: true, viewerRole, viewerIsInternal, directComplainant, complaint: c };
  } catch (e) {
    return { allowed: false, reason: 'Server error' };
  }
}

async function isInformantRecord(id) {
  const rows = await query('SELECT IsInformant FROM tbl_NewComplaint WHERE CompID=@id', { id });
  return rows.length > 0 && Number(rows[0].IsInformant) === 1;
}

function normalizeCustomDefects(customDefects) {
  return (Array.isArray(customDefects) ? customDefects : [])
    .map((defect) => {
      const label = String(defect?.question || defect?.label || '').trim().slice(0, 500);
      const relevantColumn = String(defect?.relevantColumn || defect?.column || '').trim().slice(0, 200);
      const customCommunication = String(defect?.communication || '').trim();
      const communication =
        customCommunication ||
        `The following defect has been observed: ${label} You are requested to rectify the said defect and resubmit the complaint.`;
      return {
        code: 'OTHER',
        label,
        relevantColumn,
        communication,
      };
    })
    .filter((defect) => defect.label);
}

async function saveComplaintDefects({ compId, compStatusId, defects, userId }) {
  if (!compStatusId) throw new Error('Defect status entry was not created');
  await executeNonQuery(
    'DELETE FROM tbl_ComplaintDefect WHERE CompID=@compId AND CompStatusID=@compStatusId',
    { compId, compStatusId }
  );
  for (const defect of defects) {
    await executeNonQuery(
      `INSERT INTO tbl_ComplaintDefect
         (CompID, CompStatusID, DefectCode, DefectText, RelevantColumn, Communication, CreatedBy)
       VALUES (@compId, @compStatusId, @code, @text, @relevantColumn, @communication, @userId)`,
      {
        compId,
        compStatusId,
        code: defect.code,
        text: defect.label,
        relevantColumn: defect.relevantColumn || null,
        communication: defect.communication || null,
        userId,
      }
    );
  }
}

// Rule 5(4) / Rule 6 - statuses at which a complaint is already clubbed or
// closed. A complaint sitting at one of these stages cannot take a new
// complaint on board: the new complaint has to be dealt with on its own
// merits (clubbing candidates are filtered out on the same list).
//   66 - Clubbing Decision, 68 - Recommended to Committee for Closure,
//   69 - Recommendation to Committee from DD, 123 - Clubbing Case Communicated,
//   13 - Closure communicated, 14 - Closed, 130 - Withdrawal permitted.
const CLUBBED_OR_CLOSED_STATUSES = [13, 14, 66, 68, 69, 123, 130];
// Statuses where a complaint is already in a clubbing / closure / withdrawal
// decision and therefore cannot take any further complaint on board.
const CLUBBING_BLOCKED_STATUSES = [...CLUBBED_OR_CLOSED_STATUSES, 125, 126, 127, 128, 129];
const INFORMATION_ROLES = [15, 16];
const INFORMATION_SUBMITTED_STATUS = 135;
const INFORMATION_UNDER_SCRUTINY_STATUS = 136;
const INFORMATION_DISPOSED_STATUS = 137;
const HARD_COPY_PENDING_STATUS = 138;
const INFORMATION_STATUSES = [
  INFORMATION_SUBMITTED_STATUS,
  INFORMATION_UNDER_SCRUTINY_STATUS,
  INFORMATION_DISPOSED_STATUS,
];
// Rejoinder is the one stage that does not apply to the Information Portal.
// Every other Complaint Portal stage is available to information records,
// handled entirely by the Info SO (UserType 16).
const INFORMATION_EXCLUDED_STATUSES = [22, 23, 61, 122];

function clientBaseUrl() {
  return String(process.env.CLIENT_URL || 'http://localhost:5173').replace(/\/$/, '');
}

function hardCopyPendingEmail({ name, compNo, compId }) {
  const link = `${clientBaseUrl()}/complaints/${compId}`;
  return {
    subject: `ICAI Disciplinary Directorate - Complaint ${compNo} received`,
    html: `
      <div style="font-family:Arial,sans-serif;padding:20px;max-width:620px;margin:auto;border:1px solid #eee;border-radius:8px">
        <h2 style="color:#003366">ICAI Disciplinary Directorate</h2>
        <p>Dear ${name || 'Complainant'},</p>
        <p>Your complaint has been received online. Its temporary complaint number is <strong>${compNo}</strong>.</p>
        <p>Please send the signed hard copy of Form I along with all supporting documents to the Disciplinary Directorate. The final complaint number will be generated after the hard copy is received.</p>
        <p>You can view the complaint here: <a href="${link}">${link}</a></p>
        <p>Regards,<br/>ICAI Disciplinary Directorate</p>
      </div>`,
  };
}

function hardCopyReceivedEmail({ name, compNo, tempCompNo, compId }) {
  const link = `${clientBaseUrl()}/complaints/${compId}`;
  return {
    subject: `ICAI Disciplinary Directorate - Complaint ${compNo} registered`,
    html: `
      <div style="font-family:Arial,sans-serif;padding:20px;max-width:620px;margin:auto;border:1px solid #eee;border-radius:8px">
        <h2 style="color:#003366">ICAI Disciplinary Directorate</h2>
        <p>Dear ${name || 'Complainant'},</p>
        <p>The hard copy of your complaint has been received. Your final complaint number is <strong>${compNo}</strong>${tempCompNo && tempCompNo !== compNo ? ` (temporary number: ${tempCompNo})` : ''}.</p>
        <p>Your complaint has been forwarded for scrutiny.</p>
        <p>You can view the complaint here: <a href="${link}">${link}</a></p>
        <p>Regards,<br/>ICAI Disciplinary Directorate</p>
      </div>`,
  };
}

function hardCopyReminderEmail({ name, compNo, compId }) {
  const link = `${clientBaseUrl()}/complaints/${compId}`;
  return {
    subject: `ICAI Disciplinary Directorate - Hard copy pending for complaint ${compNo}`,
    html: `
      <div style="font-family:Arial,sans-serif;padding:20px;max-width:620px;margin:auto;border:1px solid #eee;border-radius:8px">
        <h2 style="color:#003366">ICAI Disciplinary Directorate</h2>
        <p>Dear ${name || 'Complainant'},</p>
        <p>This is a reminder that the signed hard copy of Form I and supporting documents for complaint <strong>${compNo}</strong> have not yet been received.</p>
        <p>Please send the hard copy to the Disciplinary Directorate so that the final complaint number can be generated and the complaint can be taken up for scrutiny.</p>
        <p>You can view the complaint here: <a href="${link}">${link}</a></p>
        <p>Regards,<br/>ICAI Disciplinary Directorate</p>
      </div>`,
  };
}

// Helper: generate complaint number
async function generateComplaintNo(isGov, year, isInformant = false) {
  const r = isInformant
    ? await executeScalar(
        'SELECT ISNULL(MAX(CAST(ComplaintNo AS int)), 0) + 1 FROM tbl_NewComplaint WHERE Year=@year AND IsInformant=1',
        { year }
      )
    : await executeScalar(
        'SELECT ISNULL(MAX(CAST(ComplaintNo AS int)), 0) + 1 FROM tbl_NewComplaint WHERE Year=@year AND ISNULL(IsInformant, 0) = 0',
        { year }
      );
  const next = Number(r) || 1;
  if (isInformant) {
    return { compNo: `PPR/${String(next).padStart(2, '0')}/${year}`, complaintNo: next };
  }
  const padded = String(next).padStart(3, '0');
  const compNo = `PR/${padded}/${year}`;
  return { compNo, complaintNo: padded };
}

// DC Flow, step 1: "Complaint received -> DP (auto assign to a fixed SO) -> SO".
// Resolve the fixed Scrutiny Officer who receives every newly filed complaint.
//   1) If FIXED_SO_EMAIL is configured in .env, that SO is always used.
//   2) Otherwise pick the SO (UserType 5) currently carrying the least open
//      scrutiny work, tie-broken by lowest UserID so the result is stable.
async function resolveFixedSO() {
  const fixedEmail = (process.env.FIXED_SO_EMAIL || '').trim().toLowerCase();
  let rows = null;
  if (fixedEmail) {
    rows = await query(
      'SELECT UserID FROM tbl_Users WHERE UserType=5 AND LOWER(LTRIM(RTRIM(Email)))=@email AND IsDeactivated=0',
      { email: fixedEmail }
    );
  }
  if (!rows || rows.length === 0) {
    rows = await query(
      `SELECT TOP 1 u.UserID
       FROM tbl_Users u
       LEFT JOIN (
         SELECT cs.UserToID, COUNT(*) AS open_count
         FROM tbl_ComplaintStatus cs
         WHERE cs.StatusID IN (2, 4, 53, 66)
           AND cs.CompaintID IN (SELECT CompID FROM tbl_NewComplaint WHERE ISNULL(IsInformant, 0) = 0)
         GROUP BY cs.UserToID
       ) t ON t.UserToID = u.UserID
       WHERE u.UserType = 5 AND u.IsDeactivated = 0
       ORDER BY ISNULL(t.open_count, 0) ASC, u.UserID ASC`
    );
  }
  return rows.length ? Number(rows[0].UserID) : null;
}

async function resolveFixedInfoSO() {
  const fixedEmail = (process.env.FIXED_INFO_SO_EMAIL || '').trim().toLowerCase();
  let rows = null;
  if (fixedEmail) {
    rows = await query(
      'SELECT UserID FROM tbl_Users WHERE UserType=16 AND LOWER(LTRIM(RTRIM(Email)))=@email AND IsDeactivated=0',
      { email: fixedEmail }
    );
  }
  if (!rows || rows.length === 0) {
    rows = await query(
      `SELECT TOP 1 u.UserID
       FROM tbl_Users u
       LEFT JOIN (
         SELECT cs.UserToID, COUNT(*) AS open_count
         FROM tbl_ComplaintStatus cs
         WHERE cs.StatusID=${INFORMATION_UNDER_SCRUTINY_STATUS}
           AND cs.CompaintID IN (SELECT CompID FROM tbl_NewComplaint WHERE IsInformant=1)
         GROUP BY cs.UserToID
       ) t ON t.UserToID = u.UserID
       WHERE u.UserType = 16 AND u.IsDeactivated = 0
       ORDER BY ISNULL(t.open_count, 0) ASC, u.UserID ASC`
    );
  }
  return rows.length ? Number(rows[0].UserID) : null;
}

// Resolve the Working / Vetting Officer who receives the SO's recommendation.
//  1) FIXED_WO_EMAIL in .env wins.
//  2) Otherwise the first active UserType 13 account (the WO role).
async function resolveFixedWO() {
  const fixedEmail = (process.env.FIXED_WO_EMAIL || '').trim().toLowerCase();
  let rows = null;
  if (fixedEmail) {
    rows = await query(
      'SELECT UserID FROM tbl_Users WHERE UserType=13 AND LOWER(LTRIM(RTRIM(Email)))=@email AND IsDeactivated=0',
      { email: fixedEmail }
    );
  }
  if (!rows || rows.length === 0) {
    rows = await query(
      'SELECT TOP 1 UserID FROM tbl_Users WHERE UserType=13 AND IsDeactivated=0 ORDER BY UserID'
    );
  }
  return rows.length ? Number(rows[0].UserID) : null;
}

// Resolve the Director Discipline who receives the auto-approved recommendation.
//  1) FIXED_DD_EMAIL in .env wins.
//  2) Otherwise the first active UserType 4 account.
async function resolveFixedDD() {
  const fixedEmail = (process.env.FIXED_DD_EMAIL || '').trim().toLowerCase();
  let rows = null;
  if (fixedEmail) {
    rows = await query(
      'SELECT UserID FROM tbl_Users WHERE UserType=4 AND LOWER(LTRIM(RTRIM(Email)))=@email AND IsDeactivated=0',
      { email: fixedEmail }
    );
  }
  if (!rows || rows.length === 0) {
    rows = await query(
      'SELECT TOP 1 UserID FROM tbl_Users WHERE UserType=4 AND IsDeactivated=0 ORDER BY UserID'
    );
  }
  return rows.length ? Number(rows[0].UserID) : null;
}

// Sub SO (UserType 14) files an offline complaint on behalf of a complainant.
// The complaint is recorded against the complainant's own login so it appears
// in their "My Complaints", while the Sub SO is kept as the actor in the status
// history. Create (or reuse) that UserType-3 complainant account here.
async function ensureComplainantUserForSubSO(party = {}) {
  const email = String(party.email || '').trim();
  if (!email) return null;
  const normalized = email.toLowerCase();
  const membershipNo = String(party.membershipNo || '').trim().toUpperCase() || null;

  const existing = await query(
    `SELECT TOP 1 UserID, LoginID, Email, NameOfTheUser, MembershipNo, IsDeactivated, UserType
     FROM tbl_Users
     WHERE LOWER(LTRIM(RTRIM(Email)))=@e OR LOWER(LTRIM(RTRIM(LoginID)))=@e
     ORDER BY CASE WHEN LOWER(LTRIM(RTRIM(Email)))=@e THEN 0 ELSE 1 END, IsVerify DESC, UserID ASC`,
    { e: normalized }
  );

  if (existing.length) {
    const u = existing[0];
    let repaired = false;
    if (String(u.Email || '').trim().toLowerCase() !== normalized) {
      // Keep the email exactly as entered so the OTP login (which matches on the
      // email string) uses the same value the Sub SO typed.
      await executeNonQuery('UPDATE tbl_Users SET Email=@email WHERE UserID=@id', {
        email,
        id: u.UserID,
      });
      repaired = true;
    }
    if (membershipNo && String(u.MembershipNo || '').trim().toUpperCase() !== membershipNo) {
      await executeNonQuery('UPDATE tbl_Users SET MembershipNo=@membershipNo WHERE UserID=@id', {
        membershipNo,
        id: u.UserID,
      });
      repaired = true;
    }
    return { user: u, created: false, repaired };
  }

  const otp = generateOTP();
  await executeNonQuery(
    `INSERT INTO tbl_Users
       (LoginID, NameOfTheUser, Email, MembershipNo, Mob, CountryCode, Address, Area, Landmark,
        StateID, CityID, Pincode, STDCode, LandlineNo, Region,
        UserType, IsVerify, IsDeactivated, OTP)
     VALUES
       (@login, @name, @email, @membershipNo, @mobile, @countryCode, @address, @area, @landmark,
        @stateId, @cityId, @pincode, @stdCode, @landlineNo, @region,
        3, 1, 0, @otp)`,
    {
      // tbl_Users.LoginID is varchar(35); login itself is by email (OTP), so a
      // longer email is safely shortened here.
      login: email.length <= 35 ? email : email.slice(0, 35),
      name: String(party.name || 'Complainant').trim(),
      email,
      membershipNo,
      mobile: party.mobile || null,
      countryCode: party.countryCode || '91',
      address: party.address || null,
      area: party.area || null,
      landmark: party.landmark || null,
      stateId: party.stateId || null,
      cityId: party.cityId || null,
      pincode: party.pincode || null,
      stdCode: party.stdCode || null,
      landlineNo: party.landlineNo || null,
      region: party.region || null,
      otp,
    }
  );

  const user = (
    await query(
      'SELECT TOP 1 UserID, LoginID, Email, NameOfTheUser, MembershipNo, IsDeactivated, UserType FROM tbl_Users WHERE LOWER(LTRIM(RTRIM(Email)))=@e',
      { e: normalized }
    )
  )[0];
  return { user, created: true, otp };
}

// Build shared complaint-list SQL mirroring the ASPX filter pages.
// RO (Reporting Officer) default view matches ViewComplaintReportingOfficer.aspx:
// complaints at StatusID 49 that are assigned to this RO (status 49/54/57),
// plus optional free-text search and entry-date range.
// Deduplication is done FIRST, globally by CompNo (keeping the latest record),
// then all filters are applied on the deduped set — exactly like the dashboard —
// so Dashboard counts always match what the complaint window displays.
function buildListQuery(filters, user) {
  const { statusIds, assignedTo, complainantId, respondentFor, search, dateFrom, dateTo, compIds, informationScope, complaintMode, includeDrafts, draftsOnly } = filters;
  let sqlStr = `
      SELECT CompID, CompNo, IsTemp, IsInformant, IsOffline, ResName, FirmNo, IsFirm, EntryDate, StatusID,
             StatusName, CompTypeName, ComplainantName, DaysSinceEntry,
             TaxableAmount, IsStay, EmailID, MobileNo, ResMobileNo, ResProfAddress,
             Address, Landmark, Region, RStateName, RCityname, RelationName,
             AadharNo, GSTINNo, ResLandlineNo, FormType, NameofFirm, ResRegistrationNo,
             ClubbedWithCompID, ClubbedWithCompNo, ClubRule, ClubbedAgainstCount, PendingDefectCount
      FROM (
        SELECT nc.CompID, nc.CompNo, nc.IsTemp, nc.IsInformant,
               CASE WHEN EXISTS (
                 SELECT 1 FROM tbl_ComplaintStatus cs
                 WHERE cs.CompaintID = nc.CompID AND cs.StatusID = 134
               ) THEN 1 ELSE 0 END AS IsOffline,
               nc.ResName, nc.FirmNo, nc.IsFirm, nc.EntryDate, nc.StatusID,
               nc.TaxableAmount, nc.IsStay, nc.EmailID, nc.MobileNo, nc.ResMobileNo,
               nc.ResProfAddress, nc.Address, nc.Landmark, nc.Region, nc.RStateName,
               nc.RCityname, nc.RelationName, nc.AadharNo, nc.GSTINNo, nc.ResLandlineNo,
               nc.FormType, nc.NameofFirm, nc.ResRegistrationNo, nc.UserID, nc.Name,
               nc.ClubbedWithCompID, nc.ClubRule,
               pc.CompNo AS ClubbedWithCompNo,
               (SELECT COUNT(*) FROM tbl_NewComplaint x
                 WHERE x.ClubbedWithCompID = nc.CompID AND (x.IsTemp IS NULL OR x.IsTemp=0)) AS ClubbedAgainstCount,
               (SELECT COUNT(*) FROM tbl_ComplaintDefect d
                 WHERE d.CompID = nc.CompID
                   AND d.CompStatusID = (
                     SELECT TOP 1 cs.CompStatusID FROM tbl_ComplaintStatus cs
                     WHERE cs.CompaintID = nc.CompID AND cs.StatusID = 3
                     ORDER BY cs.CompStatusID DESC
                   )
                   AND d.RespondedDate IS NULL) AS PendingDefectCount,
               sm.StatusName, ct.CompTypeName, u.NameOfTheUser AS ComplainantName,
               CAST(DATEDIFF(day, nc.EntryDate, GETDATE()) AS int) AS DaysSinceEntry,
               ROW_NUMBER() OVER (
                 PARTITION BY ISNULL(nc.CompNo, CONVERT(varchar(50), nc.CompID))
                 ORDER BY (SELECT MAX(cs.StatusDate) FROM tbl_ComplaintStatus cs WHERE cs.CompaintID = nc.CompID) DESC, nc.CompID DESC
               ) AS __rn
        FROM tbl_NewComplaint nc
        INNER JOIN tbl_StatusMaster sm ON nc.StatusID = sm.StatusID
        LEFT JOIN tbl_CompType ct ON nc.CompType = ct.CompTypeID
        LEFT JOIN tbl_Users u ON nc.UserID = u.UserID
        LEFT JOIN tbl_NewComplaint pc ON nc.ClubbedWithCompID = pc.CompID) t`;
  const params = {};
  const conds = [];
  const userType = Number(user.UserType);
  const wantsDrafts = includeDrafts === '1' || includeDrafts === 'true' || includeDrafts === 1
    || draftsOnly === '1' || draftsOnly === 'true' || draftsOnly === 1;
  const includeOwnDrafts = [1, 2, 3, 4, 14, 15, 16].includes(userType) && wantsDrafts;
  if (includeOwnDrafts) {
    conds.push('(t.IsTemp IS NULL OR t.IsTemp = 0 OR t.UserID=@draftOwnerId)');
    params.draftOwnerId = Number(user.UserID);
  } else {
    conds.push('(t.IsTemp IS NULL OR t.IsTemp = 0)');
  }
  if (draftsOnly === '1' || draftsOnly === 'true' || draftsOnly === 1) {
    conds.push('t.IsTemp = 1');
  }

  if (INFORMATION_ROLES.includes(userType) || (userType === 1 && informationScope === 'information')) {
    conds.push('t.IsInformant = 1');
  } else {
    conds.push('ISNULL(t.IsInformant, 0) = 0');
  }

  if (complaintMode && isInternalUser(user)) {
    const mode = String(complaintMode).toLowerCase();
    if (mode === 'offline') conds.push('t.IsOffline = 1');
    else if (mode === 'online') conds.push('t.IsOffline = 0');
  }

  let ids = statusIds ? String(statusIds).split(',').map(Number).filter(Boolean) : [];
  if (Number(user.UserType) === 10 && !ids.length) {
    ids = [49, 54, 57];
    conds.push(`t.CompID IN (
          SELECT CompaintID FROM tbl_ComplaintStatus
          WHERE UserToID=@roId AND UserToID IS NOT NULL AND StatusID IN (49,54,57))`);
    params.roId = Number(user.UserID);
  }
  if (ids.length) {
    conds.push(`t.StatusID IN (${ids.map((_, i) => `@s${i}`).join(',')})`);
    ids.forEach((id, i) => (params[`s${i}`] = id));
  }
  // Respondents (UserType 2) must always be scoped to their own complaints —
  // those they filed, the cases where they are the named respondent
  // (ResEmailID), or an answerable member — so the list and the CSV export can
  // never leak unrelated cases.
  if (Number(user.UserType) === 2) {
    const respEmail = String(user.Email || '').trim().toLowerCase();
    params.ownUserId = Number(user.UserID);
    const ownCases = [`t.UserID=@ownUserId`];
    if (respEmail) {
      ownCases.push(`t.CompID IN (
          SELECT CompID FROM tbl_AnswerableMember WHERE LOWER(LTRIM(RTRIM(MemEmailID)))=@respEmail
          UNION
          SELECT CompID FROM tbl_NewComplaint WHERE LOWER(LTRIM(RTRIM(ResEmailID)))=@respEmail AND (IsTemp IS NULL OR IsTemp=0))`);
      params.respEmail = respEmail;
    }
    conds.push(`(${ownCases.join(' OR ')})`);
  }
  // Non-member / member complainants (UserType 3) must never see the internal
  // list or CSV export of cases they did not file. The frontend already sends
  // ?complainantId=my id; enforce it here so the API cannot be called to dump
  // other people's complaints.
  if (Number(user.UserType) === 3) {
    conds.push(`t.UserID=@ownUserId`);
    params.ownUserId = Number(user.UserID);
  }
  // Sub SO (UserType 14) only sees the offline complaints they filed, not the
  // whole internal register. The offline submission row is recorded with their
  // UserID, so it identifies every case they forwarded to an SO.
  if (userType === 14 || userType === 15) {
    conds.push(`t.CompID IN (SELECT CompaintID FROM tbl_ComplaintStatus WHERE UserID=@ownUserId)`);
    params.ownUserId = Number(user.UserID);
  }
  if (assignedTo) {
    conds.push(`t.CompID IN (SELECT CompaintID FROM tbl_ComplaintStatus WHERE UserToID=@assignedTo AND UserToID IS NOT NULL)`);
    params.assignedTo = Number(assignedTo);
  }
  if (complainantId) {
    conds.push(`t.UserID=@complainantId`);
    params.complainantId = Number(complainantId);
  }
  if (respondentFor) {
    // Complaints where the logged-in party is the respondent (ResEmailID) or an
    // answerable member — so respondents can see their cases after logging in.
    const ownCase = Number(user.UserType) === 2 ? ' OR t.UserID=@ownUserId' : '';
    conds.push(`(t.CompID IN (
        SELECT CompID FROM tbl_AnswerableMember WHERE LOWER(LTRIM(RTRIM(MemEmailID)))=@respEmail
        UNION
        SELECT CompID FROM tbl_NewComplaint WHERE LOWER(LTRIM(RTRIM(ResEmailID)))=@respEmail)${ownCase})`);
    params.respEmail = String(respondentFor).trim().toLowerCase();
    if (Number(user.UserType) === 2) params.ownUserId = Number(user.UserID);
  }
  if (compIds) {
    if (!compIds.length) {
      conds.push('1=0');
    } else {
      const keys = compIds.map((id, i) => {
        params[`cid${i}`] = Number(id);
        return `@cid${i}`;
      });
      conds.push(`t.CompID IN (${keys.join(',')})`);
    }
  }
  if (search) {
    const like = `%${String(search).trim()}%`;
    conds.push(`(t.Name LIKE @search OR t.EmailID LIKE @search OR t.MobileNo LIKE @search
        OR t.Address LIKE @search OR t.Landmark LIKE @search OR t.AadharNo LIKE @search
        OR t.ResName LIKE @search OR t.ResMobileNo LIKE @search OR t.ResProfAddress LIKE @search
        OR t.GSTINNo LIKE @search OR t.Region LIKE @search OR t.RStateName LIKE @search
        OR t.RCityname LIKE @search OR t.RelationName LIKE @search OR t.CompNo LIKE @search
        OR t.ResLandlineNo LIKE @search)`);
    params.search = like;
  }
  if (dateFrom) {
    conds.push(`t.EntryDate >= @dateFrom`);
    params.dateFrom = `${dateFrom} 00:00:00`;
  }
  if (dateTo) {
    conds.push(`t.EntryDate <= @dateTo`);
    params.dateTo = `${dateTo} 23:59:59`;
  }
  sqlStr += conds.length ? ` WHERE t.__rn = 1 AND ${conds.join(' AND ')} ORDER BY t.EntryDate DESC` : ` WHERE t.__rn = 1 ORDER BY t.EntryDate DESC`;
  return { sqlStr, params };
}

// Escape a value for a CSV cell
function csvCell(val) {
  if (val === null || val === undefined) return '';
  const s = String(val);
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

function fmtDate(value) {
  if (!value) return '';
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return '';
  const dd = String(d.getDate()).padStart(2, '0');
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  return `${dd}/${mm}/${d.getFullYear()}`;
}

// Resolve the SO who was assigned when the written statement query was sought
// (Status 50 → Seek Written Statement from the Respondent). Mirrors the ASPX
// loadBeforeDetails("50", compID) used by UpdateStatus for Status 16 / 63, so
// the respondent's reply (written statement or Rule-12 application) routes back
// to that same SO.
async function resolveSOFromStatement(compId) {
  const rows = await query(
    `SELECT TOP 1 UserToID FROM tbl_ComplaintStatus
     WHERE CompaintID=@id AND StatusID=50 AND UserToID IS NOT NULL
     ORDER BY CompStatusID DESC`,
    { id: compId }
  );
  if (rows.length) return rows[0].UserToID;

  // Information records are handled solely by the Info SO. The status-50 row
  // may have no explicit UserToID, so fall back to the Info SO who issued the
  // written-statement query (status 15) or made the registration note (124).
  const info = await query('SELECT TOP 1 IsInformant FROM tbl_NewComplaint WHERE CompID=@id', { id: compId });
  if (!info.length || Number(info[0].IsInformant) !== 1) return null;
  const infoSo = await query(
    `SELECT TOP 1 UserID FROM tbl_ComplaintStatus
     WHERE CompaintID=@id AND StatusID IN (15, 124, 50) AND UserID IS NOT NULL
     ORDER BY CompStatusID DESC`,
    { id: compId }
  );
  return infoSo.length ? infoSo[0].UserID : null;
}

/**
 * GET /api/complaints
 * List complaints by status/role. Mirrors ViewComplaintsToSO / ViewComplaintOfficer etc.
 * Query: ?statusIds=2,3,4 & assignedTo=UserID & search=text & dateFrom/dateTo=YYYY-MM-DD
 */
router.get('/', async (req, res) => {
  try {
    const { statusIds, assignedTo, complainantId, respondentFor, search, dateFrom, dateTo, actionPending, informationScope, complaintMode, includeDrafts, draftsOnly } = req.query;
    const filters = { statusIds, assignedTo, complainantId, respondentFor, search, dateFrom, dateTo, informationScope, complaintMode, includeDrafts, draftsOnly };
    if (actionPending === '1' || actionPending === 'true') {
      filters.compIds = await findPartyActionPendingIds(req.user);
    }
    const { sqlStr, params } = buildListQuery(filters, req.user);
    const rows = await query(sqlStr, params);
    res.json(rows);
  } catch (e) {
    console.error('list complaints error:', e);
    res.status(500).json({ error: 'Server error' });
  }
});

/**
 * GET /api/complaints/export
 * CSV export of the same complaint list using the same filters.
 */
router.get('/export', async (req, res) => {
  try {
    const { statusIds, assignedTo, complainantId, respondentFor, search, dateFrom, dateTo, actionPending, informationScope, complaintMode, includeDrafts, draftsOnly } = req.query;
    const filters = { statusIds, assignedTo, complainantId, respondentFor, search, dateFrom, dateTo, informationScope, complaintMode, includeDrafts, draftsOnly };
    if (actionPending === '1' || actionPending === 'true') {
      filters.compIds = await findPartyActionPendingIds(req.user);
    }
    const { sqlStr, params } = buildListQuery(filters, req.user);
    const rows = await query(sqlStr, params);
    const isInformationExport = INFORMATION_ROLES.includes(Number(req.user.UserType)) || informationScope === 'information';
    const includeMode = !isInformationExport && isInternalUser(req.user);

    const header = isInformationExport
      ? [
          'Information No',
          'Type of Respondent',
          'Informant Name',
          'Informant Email',
          'Informant Mobile',
          'Respondent Name/Firm Name',
          'Respondent Mobile',
          'Respondent Professional Address',
          'Current Status',
          'Is Stay',
          'Date of Receipt of Information (dd/MM/yyyy)',
          'Address',
          'Landmark',
          'Region',
          'Respondent State',
          'Respondent City',
          'Relation Name',
          'Aadhar No',
          'GSTIN No',
        ]
      : [
          'Complaint No',
          'Type of Respondent',
          'Complainant Name',
          'Complainant Email',
          'Complainant Mobile',
          'Respondent Name/Firm Name',
          'Respondent Mobile',
          'Respondent Professional Address',
          'Fee Paid (TaxableAmount)',
          'Current Status',
          'Is Stay',
          'Date of Receipt of Complaint (dd/MM/yyyy)',
          'Address',
          'Landmark',
          'Region',
          'Respondent State',
          'Respondent City',
          'Relation Name',
          'Aadhar No',
          'GSTIN No',
          ...(includeMode ? ['Mode'] : []),
        ];
    const columns = [
      'CompNo',
      'CompTypeName',
      'ComplainantName',
      'EmailID',
      'MobileNo',
      'ResName',
      'ResMobileNo',
      'ResProfAddress',
      ...(isInformationExport ? [] : ['TaxableAmount']),
      'StatusName',
      'IsStay',
      'EntryDate',
      'Address',
      'Landmark',
      'Region',
      'RStateName',
      'RCityname',
      'RelationName',
      'AadharNo',
      'GSTINNo',
      ...(includeMode ? ['IsOffline'] : []),
    ];

    // The exported sheet is user-facing, so the internal classification words
    // are neutralised here too (the API keeps returning the raw names for the
    // <select> values).
    const esc = (r, c) => {
      if (c === 'StatusName') return csvCell(statusText(r[c]));
      if (c === 'IsOffline') return csvCell(Number(r.IsOffline) === 1 ? 'Offline' : 'Online');
      return c === 'EntryDate' ? csvCell(fmtDate(r[c])) : csvCell(r[c]);
    };
    const lines = [header.map(csvCell).join(',')];
    for (const r of rows) {
      lines.push(columns.map((c) => esc(r, c)).join(','));
    }

    const filename = `${isInformationExport ? 'Information' : 'Complaint'}_Data_${new Date().toISOString().slice(0, 10)}.csv`;
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename=${filename}`);
    res.send('\uFEFF' + lines.join('\r\n'));
  } catch (e) {
    console.error('export complaints error:', e);
    res.status(500).json({ error: 'Server error' });
  }
});

function h(v) {
  if (v === null || v === undefined) return '';
  return String(v)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

// Shared page builder for the Download Form / Download Compilation documents.
// Mirrors the original ASPX PreviewComplaint.aspx layout (Sections I–IX) so the
// saved/printed form shows every field in the same arrangement as the old
// portal. Produces a print-ready HTML file that opens cleanly in Word/browsers.
async function buildDownloadDoc(id, kind, origin) {
  const rows = await query(
    `SELECT nc.*, sm.StatusName, ct.CompTypeName,
            u.NameOfTheUser AS ComplainantName, u.Email AS ComplainantEmail, u.Mob AS ComplainantMobile,
            pm.PaymentModeName,
            sc.StateName AS ComplainantStateName, cc.CityName AS ComplainantCityName,
            sf.StateName AS FirmStateName, cf.CityName AS FirmCityName,
            sr.StateName AS ComStateName, cr.CityName AS ComCityName,
            rg.RegulatorName AS RegulatorNameMaster
     FROM tbl_NewComplaint nc
     LEFT JOIN tbl_StatusMaster sm ON nc.StatusID = sm.StatusID
     LEFT JOIN tbl_CompType ct ON nc.CompType = ct.CompTypeID
     LEFT JOIN tbl_Users u ON nc.UserID = u.UserID
     LEFT JOIN tbl_PaymentMode pm ON nc.PaymentMode = pm.PaymentModeID
     LEFT JOIN tbl_StateMaster sc ON nc.StateID = sc.StateID
     LEFT JOIN tbl_CityMaster cc ON nc.CityID = cc.CityID
     LEFT JOIN tbl_StateMaster sf ON nc.FirmProfStateID = sf.StateID
     LEFT JOIN tbl_CityMaster cf ON nc.FirmProfCityID = cf.CityID
     LEFT JOIN tbl_StateMaster sr ON nc.RStateID = sr.StateID
     LEFT JOIN tbl_CityMaster cr ON nc.RCityID = cr.CityID
     LEFT JOIN tbl_Regulator rg ON nc.RegulatorID = rg.RegulatorID
     WHERE nc.CompID=@id`,
    { id }
  );
  if (rows.length === 0) return null;
  const c = rows[0];
  const isInformation = Number(c.IsInformant) === 1;
  const isFirm = Number(c.IsFirm) === 1;

  let history = [];
  if (kind === 'compilation') {
    history = await query(
      `SELECT cs.StatusDate, cs.StatusID, cs.Remarks, cs.Attachment, cs.CommonField, cs.ExtensionTime,
              sm.StatusName, u.NameOfTheUser AS AssignedBy
       FROM tbl_ComplaintStatus cs
       INNER JOIN tbl_StatusMaster sm ON cs.StatusID = sm.StatusID
       LEFT JOIN tbl_Users u ON cs.UserID = u.UserID
       WHERE cs.CompaintID=@id ORDER BY cs.CompStatusID`,
      { id }
    );
  }
  const [documents, factPersons, answerable, audioVideo, schedules] = await Promise.all([
    query('SELECT DocumentID, DocURL FROM tbl_ComplaintDocument WHERE CompID=@id', { id }),
    query('SELECT PersonName, PersonMobile, PersonEmail FROM tbl_FactPersons WHERE CompID=@id', { id }),
    query('SELECT AMemID, MemName, MemRegistrationNo, MemMobileNo, MemEmailID, IsSenior FROM tbl_AnswerableMember WHERE CompID=@id', { id }),
    query('SELECT Attachment FROM tbl_AudioVideoAttachment WHERE ComplaintID=@id', { id }),
    query(
      `SELECT ScheduleName, PartNo, ItemName, Miscondate, MisconductDate, MisconductDateTo
       FROM vw_ScheduleList WHERE CompID=@id`,
      { id }
    ),
  ]);

  const docRoot = `${origin || ''}/documents`;
  const rel = (v) => (v == null ? '' : String(v).replace(/\\/g, '/'));
  const docHref = (v) => {
    const p = rel(v);
    return p.trim() ? `${docRoot}/${encodeURI(p)}` : '';
  };
  const docAnchor = (v, label) => (docHref(v) ? `<a class="doc-link" href="${docHref(v)}" target="_blank">${h(label || 'View Document')}</a>` : '');
  const docLink = (v, label) => (docHref(v) ? `<a class="doc-link" href="${docHref(v)}" target="_blank">${h(label || rel(v).split('/').pop())}</a>` : '');
  const fileLink = (v) => (docHref(v) ? `<a class="doc-link" href="${docHref(v)}" target="_blank">${h(rel(v).split('/').pop())}</a>` : '');
  const fmtD = (v) => (v ? new Date(v).toLocaleDateString('en-GB') : '—');
  const val = (v) => (v == null || String(v).trim() === '' ? '&nbsp;' : h(v));

  // Print / form helpers ---------------------------------------------------
  const fc = (label, value, span) =>
    `<td class="f"${span ? ` colspan="${span}"` : ''}><div class="f-lbl">${label}</div><div class="f-val">${value == null || value === '' ? '&nbsp;' : value}</div></td>`;
  const fr = (cells) => `<tr>${cells.join('')}</tr>`;
  const grid = (headers, rowList) =>
    `<table class="grid"><thead><tr>${headers.map((x) => `<th>${x}</th>`).join('')}</tr></thead><tbody>` +
    (rowList.length
      ? rowList.map((r) => `<tr>${r.map((cell) => `<td>${cell}</td>`).join('')}</tr>`).join('')
      : `<tr><td colspan="${headers.length}" class="empty">No records available.</td></tr>`) +
    `</tbody></table>`;
  const imgCell = (src, label) => {
    const url = docHref(src);
    return `<div class="img-label">${label}</div>${url ? `<img class="img-prev" src="${url}" alt="${h(label)}" />` : '<div class="f-val muted">No Image</div>'}`;
  };
  const section = (title, body) => `<h2 class="sec">${title}</h2>${body}`;

  const showPayment = !['Central Goverment', 'State Goverment', 'Regulatory Authority', 'Regulatory Agency']
    .some((t) => String(c.CompTypeName || '').trim().toLowerCase() === t.toLowerCase());
  const isIndividual = String(c.CompTypeName || '').trim().toLowerCase() === 'individual';

  // ----- Document assembly -----
  const genericInfo =
    fr([fc(isInformation ? 'Information No.' : 'Complaint No.', val(c.CompNo)), fc(isInformation ? 'Record Type' : 'Form Type', val(c.FormType)), fc(isInformation ? 'Information Type' : 'Complaint Type', val(c.CompTypeName)), fc('Status', val(statusText(c.StatusName)))]) +
    (c.ComplainantName
      ? fr([fc('Filed By', val(c.ComplainantName)), fc('Entry Date', val(c.EntryDate ? new Date(c.EntryDate).toLocaleDateString('en-GB') : '')), fc('', ''), fc('', '')])
      : '');

  const secI = section(
    isInformation ? 'I. Particulars of the Information' : 'I. Particulars of the Complaint / Information',
    fr([fc(isInformation ? 'Type of Information' : 'Type of Complaint', val(c.CompTypeName)), fc('Name', val(c.Name)), fc('Email ID', val(c.EmailID))]) +
    (isIndividual
      ? fr([fc('S/D/O', val(c.Salutation)), fc('Relation Name', val(c.RelationName)), fc('', '')])
      : fr([fc('Regulator (if any)', val(c.RegulatorNameMaster)), fc('Organisation / Entity Name', val(c.RegulatorName)), fc('Designation / Capacity', val(c.RegulatorDesignation))]) +
        fr([fc('Authorization Letter', docAnchor(c.RegulatorAttachment, 'View Authorization Letter'), 3)])) +
    fr([fc('Membership No.', val(c.CompMembershipNo)), fc('Country Code', val(c.CountryCode)), fc('Mobile No', val(c.MobileNo))]) +
    fr([fc('STD Code', val(c.STDCode)), fc('Landline No', val(c.LandlineNo)), fc('', '')]) +
    fr([fc('Flat, House no., Building, Company, Apartment', val(c.Address)), fc('Area, Street, Sector, Village', val(c.Area)), fc('Landmark', val(c.Landmark))]) +
    fr([fc('State', val(c.ComplainantStateName)), fc('City', val(c.ComplainantCityName)), fc('Pincode', val(c.PinCode))]) +
    fr([fc('Region', val(c.Region)), fc(({ PAN: 'PAN No.', AADHAAR: 'Aadhaar No.', VOTER_ID: 'Voter ID No.', PASSPORT: 'Passport No.', DRIVING_LICENCE: 'Driving Licence No.', OTHER: 'Identity No.' }[c.IdentityType] || 'Identity No.'), val(c.AadharNo)), fc('', '')]) +
    // The signature is supplied on the physical hard copy; never print it in
    // the downloadable Form I / compilation document.
    fr([fc(imgCell(c.AadharPhoto, (({ PAN: 'PAN Card', AADHAAR: 'Aadhaar Card', VOTER_ID: 'Voter ID Card', PASSPORT: 'Passport', DRIVING_LICENCE: 'Driving Licence', OTHER: 'Identity Proof' }[c.IdentityType] || 'Identity Proof') + ' Photo'))), fc('', ''), fc('')])
  );

  const secII = section(
    'II. Particulars of the Respondent',
    fr([fc('Respondent', isFirm ? 'Firm' : 'Member'), fc('', ''), fc('', '')]) +
    (isFirm
      ? fr([fc('Name of Firm', val(c.NameofFirm)), fc('Firm No.', val(c.FirmNo)), fc('', '')])
      : fr([fc('Name', val(c.ResName)), fc('Membership Number', val(c.ResRegistrationNo)), fc('', '')])) +
    fr([fc('Country Code', val(c.ResCountryCode)), fc('Mobile No', val(c.ResMobileNo)), fc('STD Code', val(c.ResSTDCode))]) +
    fr([fc('Landline No', val(c.ResLandlineNo)), fc('', ''), fc('', '')]) +
    fr([fc('Professional Address', val(c.ResProfAddress)), fc('Communication Address', val(c.ResCommAddress)), fc('', '')]) +
    fr([
      fc('Professional State', val(isFirm ? c.FirmStateName : c.RStateName)),
      fc('Professional City', val(isFirm ? c.FirmCityName : c.RCityName)),
      fc('Communication State', val(c.ComStateName)),
    ]) +
    fr([fc('Communication City', val(c.ComCityName)), fc('Professional Region', val(c.RRegion)), fc('Communication Region', val(c.RComRegion))]) +
    fr([fc('Email ID', val(c.ResEmailID), 3)])
  );

  let secIII = '';
  if (isFirm) {
    secIII = section(
      'III. Answerable Members',
      grid(['Name', 'Membership No', 'Mobile No', 'Email ID'],
        answerable.map((m) => [val(m.MemName), val(m.MemRegistrationNo), val(m.MemMobileNo), val(m.MemEmailID)]))
    );
  }

  const secIV = section(
    isInformation ? 'IV. Particulars of Information' : 'IV. Particulars of Allegations',
    fr([fc('Particulars of Allegations', `${h(c.BriefStatement || '')} ${docAnchor(c.BriefAttachment, 'View Particulars of Allegations')}`)]) +
    fr([fc('Particular of Misconduct', `${h(c.ParticularMisconduct || '')} ${docAnchor(c.MisconductAttachment, 'View Particular of Misconduct')}`)])
  );

  const secV = section(
    'V. Name of person who have knowledge of the facts of the case',
    grid(['Name', 'Mobile', 'Email'],
      factPersons.map((p) => [val(p.PersonName), val(p.PersonMobile), val(p.PersonEmail)]))
  );

  const secVI = section(
    'VI. Investigation Report',
    fr([fc('Investigation Report', c.InvestigatingReport ? docAnchor(c.InvestigatingReport, 'View Investigation Report') : 'Not Available', 2)]) +
    fr([fc('Investigation Report Available', c.IsInvestigatingReportAvailable == null ? '&nbsp;' : (Number(c.IsInvestigatingReportAvailable) === 1 ? 'Yes' : 'No'), 2)])
  );

  const secVII = section(
    'VII. The alleged misconduct falls under',
    grid(['Schedule Name', 'Part No', 'Item Name', 'Misconduct Date', 'Misconduct Period From', 'Misconduct Period To'],
      schedules.map((s) => [val(s.ScheduleName), val(s.PartNo), val(s.ItemName), val(s.Miscondate ? fmtD(s.Miscondate) : '—'), val(s.MisconductDate ? fmtD(s.MisconductDate) : '—'), val(s.MisconductDateTo ? fmtD(s.MisconductDateTo) : '—')]))
  );

  const secVIII = isInformation
    ? '<h2 class="sec">VIII. Payment Details</h2><p class="muted">Fee Not Applicable</p>'
    : showPayment
    ? section(
        'VIII. Payment Details',
        fr([fc('Mode of Payment', val(c.PaymentModeName)), fc('Payment Date', val(c.PaymentDate ? fmtD(c.PaymentDate) : '—')), fc('Transaction Reference No', val(c.TransRefNo)), fc('GST Number', val(c.GSTINNo))]) +
        fr([fc('Instrument Number', val(c.InstrumentNo)), fc('Instrument Date', val(c.InstrumentDate ? fmtD(c.InstrumentDate) : '—')), fc('Taxable Amount', val(c.TaxableAmount)), fc('GST Type', val(c.GSTType))]) +
        fr([fc('Tax Rate', val(c.TaxRate)), fc('Payment Details Like DD', val(c.PaymentDetails)), fc('', ''), fc('', '')])
      )
    : '<h2 class="sec">VIII. Payment Details</h2><p class="muted">Payment Details Not Available</p>';

  const secIX =
    section(
      'IX. Document / Evidence',
      grid(['Sr.No.', 'Doc Name', 'View Document'],
        documents.map((d, i) => {
          const docName = String(d.DocumentID || '').trim();
          const caption = /^na$/i.test(docName) || !docName ? 'Document/Evidence' : `Document/Evidence - ${docName}`;
          return [i + 1, val(caption), docLink(d.DocURL, 'View')];
        }))
    ) +
    '<br />' +
    section(
      'Audio / Video Evidence',
      grid(['Sr.No.', 'File'],
        audioVideo.map((a, i) => [i + 1, docLink(a.Attachment, 'Audio/Video Evidence')]))
    );

  const historyHtml = kind === 'compilation'
    ? section(
        'Status History',
        grid(['Status', 'Date', 'By', 'Remarks', 'Common Field', 'Extension Days', 'Attachment'],
          history.map((r) => [
            val(statusText(r.StatusName)),
            val(r.StatusDate ? new Date(r.StatusDate).toLocaleString('en-GB') : '—'),
            val(r.AssignedBy),
            val(statusText(r.Remarks)),
            val(statusText(r.CommonField)),
            val(r.ExtensionTime),
            r.Attachment ? fileLink(r.Attachment) : '&nbsp;',
          ]))
      )
    : '';

  const title = isInformation
    ? (kind === 'compilation' ? 'Information Compilation' : 'Information')
    : (kind === 'compilation' ? 'Case Compilation' : 'Complaint Form');
  return `
<!DOCTYPE html>
<html><head>
<meta charset="utf-8">
<title>${title} - ${h(c.CompNo || id)}</title>
<style>
  body { font-family: Arial, Helvetica, sans-serif; font-size: 12.5px; color: #111; margin: 22px 30px; line-height: 1.35; }
  .doc-head { text-align: center; border-bottom: 2px solid #001e40; padding-bottom: 10px; margin-bottom: 14px; }
  .doc-head h1 { margin: 0; font-size: 20px; color: #001e40; letter-spacing: 0.4px; }
  .doc-head .sub { color: #333; font-size: 13px; margin-top: 4px; }
  .doc-head .meta { color: #666; font-size: 11.5px; margin-top: 6px; }
  .no-print { text-align: right; margin-bottom: 10px; }
  .no-print button { padding: 6px 16px; font-size: 12.5px; cursor: pointer; }
  h2.sec { font-size: 12.5px; background: #001e40; color: #fff; padding: 6px 10px; margin: 18px 0 2px; letter-spacing: 0.3px; }
  h2.sub-sec { font-size: 12px; color: #001e40; margin: 10px 0 2px; }
  table.f { border-collapse: collapse; width: 100%; }
  table.f td.f { border: 1px solid #b9bfc9; padding: 6px 9px; vertical-align: top; }
  .f-lbl { font-weight: 700; color: #274060; font-size: 11px; margin-bottom: 2px; }
  .f-val { color: #111; font-weight: 500; word-break: break-word; }
  table.grid { border-collapse: collapse; width: 100%; margin: 6px 0 4px; }
  table.grid th { background: #eef1f6; border: 1px solid #b9bfc9; padding: 6px 8px; text-align: left; }
  table.grid td { border: 1px solid #b9bfc9; padding: 6px 8px; vertical-align: top; }
  td.empty { text-align: center; color: #777; }
  a.doc-link { color: #1a4a8a; text-decoration: underline; }
  .muted { color: #777; }
  .img-prev { height: 110px; width: 125px; object-fit: cover; border: 1px solid #ccc; }
  .img-label { font-size: 11px; font-weight: 700; color: #274060; margin-bottom: 4px; display: block; }
  @media print { .no-print { display: none; } body { margin: 10mm; } }
</style>
</head>
<body>
  <div class="no-print"><button type="button" onclick="window.print()">Print / Save as PDF</button></div>
  <div class="doc-head">
    <h1>THE INSTITUTE OF CHARTERED ACCOUNTANTS OF INDIA</h1>
    <div class="sub">Disciplinary Directorate &mdash; ${title}</div>
    <div class="meta">${h(c.CompNo || '')} &middot; Generated on ${new Date().toLocaleString('en-GB')}</div>
  </div>
  <table class="f">${genericInfo}</table>
  ${secI}
  ${secII}
  ${secIII}
  ${secIV}
  ${secV}
  ${secVI}
  ${secVII}
  ${secVIII}
  ${secIX}
  ${historyHtml}
</body></html>`;
}

/**
 * GET /api/complaints/:id/form/pdf
 * Download the complaint form + all uploaded documents merged into a single PDF.
 */
router.get('/:id/form/pdf', async (req, res) => {
  try {
    const access = await getComplaintAccess(req, req.params.id);
    if (!access.allowed) return res.status(403).json({ error: 'Not allowed' });
    if (!(access.viewerIsInternal || access.directComplainant)) return res.status(403).json({ error: 'Not allowed' });
    const out = await buildComplaintPdf(req.params.id);
    if (!out || !out.data) return res.status(404).json({ error: 'Complaint not found' });
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename=${out.filename}`);
    res.setHeader('Cache-Control', 'no-store');
    res.send(Buffer.from(out.data));
  } catch (e) {
    console.error('complaint pdf error:', e);
    res.status(500).json({ error: 'Server error' });
  }
});

router.get('/:id/defect-sheet/pdf', async (req, res) => {
  try {
    const access = await getComplaintAccess(req, req.params.id);
    if (!access.allowed) return res.status(403).json({ error: 'Not allowed' });
    if (!(access.viewerIsInternal || access.directComplainant)) return res.status(403).json({ error: 'Not allowed' });
    if (await isInformantRecord(req.params.id)) {
      return res.status(400).json({ error: 'Information records do not have a defect sheet' });
    }
    const out = await buildDefectSheet(req.params.id);
    if (!out || !out.data) return res.status(404).json({ error: 'No defect sheet is available yet' });
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename=${out.filename}`);
    res.setHeader('Cache-Control', 'no-store');
    res.send(Buffer.from(out.data));
  } catch (e) {
    console.error('defect sheet pdf error:', e);
    res.status(500).json({ error: 'Server error' });
  }
});

/**
 * GET /api/complaints/:id/compilation/pdf
 * Download the complaint compilation (Form A + status history + all documents) as a single PDF.
 */
router.get('/:id/compilation/pdf', async (req, res) => {
  try {
    const access = await getComplaintAccess(req, req.params.id);
    if (!access.allowed) return res.status(403).json({ error: 'Not allowed' });
    if (!access.viewerIsInternal) return res.status(403).json({ error: 'Not allowed' });
    const out = await buildComplaintPdf(req.params.id, { includeHistory: true });
    if (!out || !out.data) return res.status(404).json({ error: 'Complaint not found' });
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename=Compilation_${out.filename}`);
    res.setHeader('Cache-Control', 'no-store');
    res.send(Buffer.from(out.data));
  } catch (e) {
    console.error('complaint compilation pdf error:', e);
    res.status(500).json({ error: 'Server error' });
  }
});

/**
 * GET /api/complaints/:id/scrutiny/prefill
 * Auto-filled Scrutiny Sheet. Saved answers win over the defaults so the form
 * always opens showing what is currently on record for this complaint.
 */
router.get('/:id/scrutiny/prefill', async (req, res) => {
  try {
    const access = await getComplaintAccess(req, req.params.id);
    if (!access.allowed) return res.status(403).json({ error: 'Not allowed' });
    if (!access.viewerIsInternal) return res.status(403).json({ error: 'Not allowed' });
    if (await isInformantRecord(req.params.id)) {
      return res.status(400).json({ error: 'Information records do not use the complaint scrutiny sheet' });
    }
    const id = req.params.id;
    const rows = await query(
      `SELECT nc.*, ct.CompTypeName,
              u.NameOfTheUser AS ComplainantName, u.Email AS ComplainantEmail, u.Mob AS ComplainantMobile,
              u.MembershipNo AS ComplainantMembershipNo, u.Address AS ComplainantAddress, u.Area AS ComplainantArea,
              u.Landmark AS ComplainantLandmark, u.City AS ComplainantCity, u.Pincode AS ComplainantPincode
       FROM tbl_NewComplaint nc
       LEFT JOIN tbl_CompType ct ON nc.CompType = ct.CompTypeID
       LEFT JOIN tbl_Users u ON nc.UserID = u.UserID
       WHERE nc.CompID=@id`,
      { id }
    );
    if (rows.length === 0) return res.status(404).json({ error: 'Complaint not found' });
    const c = rows[0];

    const history = await query(
      `SELECT cs.*, sm.StatusName, u.NameOfTheUser AS ByUserName
       FROM tbl_ComplaintStatus cs
       LEFT JOIN tbl_StatusMaster sm ON cs.StatusID = sm.StatusID
       LEFT JOIN tbl_Users u ON cs.UserID = u.UserID
       WHERE cs.CompaintID=@id ORDER BY cs.CompStatusID`,
      { id }
    );
    const answerable = await query('SELECT * FROM tbl_AnswerableMember WHERE CompID=@id', { id });
    const docCount = await query('SELECT COUNT(*) AS n FROM tbl_ComplaintDocument WHERE CompID=@id', { id });

    const sheet = buildScrutinyDefaults(c, history, answerable, {
      documentCount: docCount[0] ? docCount[0].n : 0,
    });

    if (c.ScrutinySheet) {
      try {
        const saved = JSON.parse(c.ScrutinySheet) || {};
        Object.keys(saved).forEach((k) => {
          // Saved values, including intentional clears, win over auto-fill.
          if (saved[k] !== null && saved[k] !== undefined) {
            sheet[k] = saved[k];
          }
        });
      } catch (e) {
        /* unreadable stored sheet - fall back to the defaults */
      }
    }
    if (c.CompNo) sheet.cno = c.CompNo;

    res.json(sheet);
  } catch (e) {
    console.error('scrutiny prefill error:', e);
    res.status(500).json({ error: 'Server error' });
  }
});

/**
 * GET /api/complaints/:id/scrutiny/pdf
 * Download the Scrutiny Sheet as a PDF carrying every value on the form.
 */
router.get('/:id/scrutiny/pdf', async (req, res) => {
  try {
    const access = await getComplaintAccess(req, req.params.id);
    if (!access.allowed) return res.status(403).json({ error: 'Not allowed' });
    if (!access.viewerIsInternal) return res.status(403).json({ error: 'Not allowed' });
    if (await isInformantRecord(req.params.id)) {
      return res.status(400).json({ error: 'Information records do not use the complaint scrutiny sheet' });
    }
    const out = await buildScrutinyPdf(req.params.id);
    if (!out || !out.data) return res.status(404).json({ error: 'Complaint not found' });
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename=${out.filename}`);
    res.setHeader('Cache-Control', 'no-store');
    res.send(Buffer.from(out.data));
  } catch (e) {
    console.error('scrutiny pdf error:', e);
    res.status(500).json({ error: 'Server error' });
  }
});

/**
 * GET /api/complaints/:id/form
 * Download the complaint form as a printable document.
 */
router.get('/:id/form', async (req, res) => {
  try {
    const access = await getComplaintAccess(req, req.params.id);
    if (!access.allowed) return res.status(403).json({ error: 'Not allowed' });
    if (!(access.viewerIsInternal || access.directComplainant)) return res.status(403).json({ error: 'Not allowed' });
    const html = await buildDownloadDoc(req.params.id, 'form', `${req.protocol}://${req.get('host')}`);
    if (!html) return res.status(404).json({ error: 'Complaint not found' });
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename=ComplaintForm_${req.params.id}.html`);
    res.send(html);
  } catch (e) {
    console.error('download form error:', e);
    res.status(500).json({ error: 'Server error' });
  }
});

/**
 * GET /api/complaints/:id/compilation
 * Download the case compilation (form + full status history).
 */
router.get('/:id/compilation', async (req, res) => {
  try {
    const access = await getComplaintAccess(req, req.params.id);
    if (!access.allowed) return res.status(403).json({ error: 'Not allowed' });
    if (!access.viewerIsInternal) return res.status(403).json({ error: 'Not allowed' });
    const html = await buildDownloadDoc(req.params.id, 'compilation', `${req.protocol}://${req.get('host')}`);
    if (!html) return res.status(404).json({ error: 'Complaint not found' });
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename=Compilation_${req.params.id}.html`);
    res.send(html);
  } catch (e) {
    console.error('download compilation error:', e);
    res.status(500).json({ error: 'Server error' });
  }
});

/**
 * GET /api/complaints/:id
 * Fetch a single complaint with all detail sections.
 */
/**
 * GET /api/complaints/search?q=&self=
 * Previous complaints used for Rule 5(4)(a)/(b)/(c). `self` excludes the
 * complaint that is being clubbed against itself.
 */
router.get('/search', async (req, res) => {
  try {
    const q = String(req.query.q || '').trim();
    const self = Number(req.query.self || 0) || 0;
    if (q.length < 2) return res.json([]);
    const like = `%${q}%`;
    const params = { like, self };
    // Respondents / complainants never search the full case registry — that is a
    // staff (DD/SO/BOD/Officer/WO) capability. Scope outsiders to their own cases:
    let scope = '';
    const ut = Number(req.user.UserType);
    scope = INFORMATION_ROLES.includes(ut)
      ? ' AND ISNULL(nc.IsInformant, 0) = 1'
      : ' AND ISNULL(nc.IsInformant, 0) = 0';
    if (ut === 3) {
      scope += ' AND nc.UserID=@ownUserId';
      params.ownUserId = Number(req.user.UserID);
    } else if (ut === 2) {
      const respEmail = String(req.user.Email || '').trim().toLowerCase();
      if (!respEmail) return res.json([]);
      scope += ` AND nc.CompID IN (
          SELECT CompID FROM tbl_AnswerableMember WHERE LOWER(LTRIM(RTRIM(MemEmailID)))=@respEmail
          UNION
          SELECT CompID FROM tbl_NewComplaint WHERE LOWER(LTRIM(RTRIM(ResEmailID)))=@respEmail AND (IsTemp IS NULL OR IsTemp=0))`;
      params.respEmail = respEmail;
    }
    const rows = await query(
      `SELECT TOP 20 nc.CompID, nc.CompNo, nc.Name AS ComplainantName, nc.ResName, nc.ResRegistrationNo,
              nc.CompMembershipNo, nc.StatusID, sm.StatusName, nc.EntryDate, nc.UserID
       FROM tbl_NewComplaint nc
       LEFT JOIN tbl_StatusMaster sm ON nc.StatusID = sm.StatusID
       WHERE (nc.IsTemp IS NULL OR nc.IsTemp = 0)
         AND nc.CompID <> @self
         AND (nc.CompNo LIKE @like OR nc.Name LIKE @like OR nc.ResName LIKE @like
              OR nc.ResRegistrationNo LIKE @like OR nc.CompMembershipNo LIKE @like)
         ${scope}
       ORDER BY nc.EntryDate DESC`,
      params
    );
    res.json(rows);
  } catch (e) {
    console.error('search complaints error:', e);
    res.status(500).json({ error: 'Server error' });
  }
});

/**
 * GET /api/complaints/lookup?compNo=PR/001/2026
 * Exact complaint-number lookup used by the complainant end "Withdrawal of
 * Complaint" screen. The complainant may only pull up his own complaint.
 */
router.get('/lookup', async (req, res) => {
  try {
    const compNo = String(req.query.compNo || '').trim();
    if (!compNo) return res.status(400).json({ error: 'Enter the complaint number' });
    const params = { compNo };
    let scope = '';
    const ut = Number(req.user.UserType);
    if (ut === 3) {
      scope = ' AND nc.UserID=@ownUserId';
      params.ownUserId = Number(req.user.UserID);
    } else if (![1, 4, 5].includes(ut)) {
      return res.status(403).json({ error: 'You are not allowed to look up this complaint' });
    }
    const rows = await query(
      `SELECT TOP 1 nc.CompID, nc.CompNo, nc.Name AS ComplainantName, nc.ResName, nc.ResEmailID,
              nc.ResRegistrationNo, nc.CompType, ct.CompTypeName, nc.StatusID, sm.StatusName,
              nc.EntryDate, nc.ClubbedWithCompID, nc.ClubRule, nc.UserID,
              pc.CompNo AS ClubbedWithCompNo, pcs.StatusName AS ClubbedWithStatusName
       FROM tbl_NewComplaint nc
       LEFT JOIN tbl_StatusMaster sm ON nc.StatusID = sm.StatusID
       LEFT JOIN tbl_CompType ct ON nc.CompType = ct.CompTypeID
       LEFT JOIN tbl_NewComplaint pc ON nc.ClubbedWithCompID = pc.CompID
       LEFT JOIN tbl_StatusMaster pcs ON pc.StatusID = pcs.StatusID
       WHERE (nc.IsTemp IS NULL OR nc.IsTemp=0) AND ISNULL(nc.IsInformant, 0) = 0 AND nc.CompNo = @compNo ${scope}`,
      params
    );
    if (!rows.length) {
      return res.status(404).json({ error: 'No complaint found against the complaint number entered' });
    }
    const row = rows[0];
    const isClubbedOrClosed =
      !!row.ClubbedWithCompID || CLUBBED_OR_CLOSED_STATUSES.includes(Number(row.StatusID));
    // Mirrors canWithdraw() in frontend/src/utils/rule54.js - Rule 6 is not
    // offered at the initial filing stages and not once the case is closed or
    // already inside the withdrawal flow.
    const INITIAL_WITHDRAWAL_STATUSES = [1, 2, 3, 4];
    const CLOSED_STATUSES = [9, 12, 13, 14, 21, 33, 43, 130];
    const WITHDRAWAL_FLOW_STATUSES = [127, 128, 129];
    const sid = Number(row.StatusID);
    // From "Rejoinder sought from the Complainant" (status 22) onwards the case
    // has advanced too far for a fresh letter of withdrawal. Status 124
    // (recommendation to the Vetting Officer) is an early scrutiny status.
    const isLateWithdrawalStage = sid >= 22 && sid !== 124;
    const canWithdraw =
      !isClubbedOrClosed &&
      !INITIAL_WITHDRAWAL_STATUSES.includes(sid) &&
      !CLOSED_STATUSES.includes(sid) &&
      !WITHDRAWAL_FLOW_STATUSES.includes(sid) &&
      !isLateWithdrawalStage;
    res.json({
      ...row,
      isClubbedOrClosed,
      canWithdraw,
    });
  } catch (e) {
    console.error('lookup complaint error:', e);
    res.status(500).json({ error: 'Server error' });
  }
});

// Approved Rule 5(5) defect catalogue. This is used by the SO's defect
// rectification action; the selected communication is copied into the status
// remarks and each defect is stored separately on the complaint.
router.get('/defect-catalog', (req, res) => {
  res.json({
    defects: getDefects().map((d, index) => {
      const targets = getDefectTargets(d.code);
      return {
        ...d,
        serial: index + 1,
        fieldTargets: getDefectFieldLabels(d.code),
        targetTexts: targets?.texts || [],
        targetAttachments: targets?.attachments || [],
      };
    }),
    columns: FORM_I_COLUMNS,
  });
});

// The defects the logged-in user has answered as a complainant - one row per
// defect so they can see which value they submitted against which complaint.
router.get('/my-defect-responses', async (req, res) => {
  try {
    const rows = await query(
      `SELECT d.ComplaintDefectID, d.CompID, c.CompNo, c.ResName, c.StatusID,
              sm.StatusName, d.DefectCode, d.DefectText, d.RelevantColumn,
              d.ResponseRemark, d.ResponseAttachment, d.RespondedDate
       FROM tbl_ComplaintDefect d
       JOIN tbl_NewComplaint c ON c.CompID = d.CompID
       LEFT JOIN tbl_StatusMaster sm ON c.StatusID = sm.StatusID
       WHERE d.RespondedBy = @uid
         AND (d.RespondedDate IS NOT NULL OR d.ResponseRemark IS NOT NULL OR d.ResponseAttachment IS NOT NULL)
       ORDER BY d.RespondedDate DESC, d.ComplaintDefectID DESC`,
      { uid: Number(req.user.UserID) }
    );
    res.json(rows);
  } catch (e) {
    console.error('my defect responses error:', e);
    res.status(500).json({ error: 'Server error' });
  }
});

router.get('/:id', async (req, res) => {
  try {
    const id = req.params.id;
    const complaint = await query(
      `SELECT nc.*,
              sm.StatusName, ct.CompTypeName,
              u.NameOfTheUser AS ComplainantName, u.Email AS ComplainantEmail, u.Mob AS ComplainantMobile,
              pm.PaymentModeName,
              cst.StateName AS ComplainantStateName, cct.CityName AS ComplainantCityName,
              smSub.SubStatus,
              pc.CompNo AS ClubbedWithCompNo, pc.Name AS ClubbedWithComplainant,
              pu.Email AS ClubbedWithComplainantEmail, pc.ResName AS ClubbedWithResName,
              pc.StatusID AS ClubbedWithStatusID, pcs.StatusName AS ClubbedWithStatusName
       FROM tbl_NewComplaint nc
       LEFT JOIN tbl_StatusMaster sm ON nc.StatusID = sm.StatusID
       LEFT JOIN tbl_StatusMaster smSub ON nc.StatusID = smSub.StatusID
       LEFT JOIN tbl_CompType ct ON nc.CompType = ct.CompTypeID
       LEFT JOIN tbl_Users u ON nc.UserID = u.UserID
       LEFT JOIN tbl_PaymentMode pm ON nc.PaymentMode = pm.PaymentModeID
       LEFT JOIN tbl_StateMaster cst ON nc.StateID = cst.StateID
       LEFT JOIN tbl_CityMaster cct ON nc.CityID = cct.CityID
       LEFT JOIN tbl_NewComplaint pc ON nc.ClubbedWithCompID = pc.CompID
       LEFT JOIN tbl_Users pu ON pc.UserID = pu.UserID
       LEFT JOIN tbl_StatusMaster pcs ON pc.StatusID = pcs.StatusID
       WHERE nc.CompID=@id`,
      { id }
    );
    if (complaint.length === 0) return res.status(404).json({ error: 'Complaint not found' });
    const isInfoRecord = Number(complaint[0].IsInformant) === 1;
    const ut = Number(req.user.UserType);
    const answerable = await query('SELECT * FROM tbl_AnswerableMember WHERE CompID=@id', { id });
    const infoPartyRole = isInfoRecord ? resolvePartyRole(req.user, complaint[0], answerable) : null;
    const isInfoPartyViewer = isInfoRecord && ut === 2 && ['respondent', 'thirdparty'].includes(infoPartyRole);
    if (isInfoRecord && ![1, 15, 16].includes(ut) && !isInfoPartyViewer) {
      return res.status(403).json({ error: 'You are not authorised to view this information record' });
    }
    if (!isInfoRecord && INFORMATION_ROLES.includes(ut)) {
      return res.status(403).json({ error: 'Info users can only view information records' });
    }
    if (isInfoRecord && ut === 15) {
      const own = await query(
        'SELECT TOP 1 CompStatusID FROM tbl_ComplaintStatus WHERE CompaintID=@id AND UserID=@uid',
        { id, uid: Number(req.user.UserID) }
      );
      if (!own.length) {
        return res.status(403).json({ error: 'You are not authorised to view this information record' });
      }
    }

    // A Sub SO may only open the offline complaints they themselves submitted,
    // even though they are an internal role for the rest of the detail view.
    if (ut === 14) {
      const own = await query(
        'SELECT TOP 1 CompStatusID FROM tbl_ComplaintStatus WHERE CompaintID=@id AND UserID=@uid',
        { id, uid: Number(req.user.UserID) }
      );
      if (!own.length) {
        return res.status(403).json({ error: 'You are not authorised to view this complaint' });
      }
    }

    const documents = await query('SELECT * FROM tbl_ComplaintDocument WHERE CompID=@id', { id });
    let defects = [];
    try {
      const lastDefectStatus = await query(
        `SELECT TOP 1 CompStatusID FROM tbl_ComplaintStatus
         WHERE CompaintID=@id AND StatusID=3 ORDER BY CompStatusID DESC`,
        { id }
      );
      if (lastDefectStatus.length) {
        const defectRows = await query(
          `SELECT * FROM tbl_ComplaintDefect
           WHERE CompID=@id AND CompStatusID=@csid ORDER BY ComplaintDefectID`,
          { id, csid: Number(lastDefectStatus[0].CompStatusID) }
        );
        defects = defectRows.map((defect) => {
          const targets = getDefectTargets(defect.DefectCode);
          return {
            ...defect,
            FieldTargets: getDefectFieldLabels(defect.DefectCode),
            TargetTexts: targets?.texts || [],
            TargetAttachments: targets?.attachments || [],
          };
        });
      }
    } catch (defectErr) {
      console.error('load complaint defects error:', defectErr.message);
    }
    const factPersons = await query('SELECT * FROM tbl_FactPersons WHERE CompID=@id', { id });
    const audioVideo = await query('SELECT * FROM tbl_AudioVideoAttachment WHERE ComplaintID=@id', { id });
    const schedules = await query('SELECT * FROM tbl_ScheduleList WHERE CompID=@id', { id });
    const statusHistory = await query(
      `SELECT cs.*, sm.StatusName, u.NameOfTheUser AS ByUserName, u.UserType AS ByUserType,
              u.Email AS ByUserEmail, tu.NameOfTheUser AS ToUserName, tu.UserType AS ToUserType
       FROM tbl_ComplaintStatus cs
       INNER JOIN tbl_StatusMaster sm ON cs.StatusID = sm.StatusID
       LEFT JOIN tbl_Users u ON cs.UserID = u.UserID
       LEFT JOIN tbl_Users tu ON cs.UserToID = tu.UserID
       WHERE cs.CompaintID=@id ORDER BY cs.StatusDate DESC, cs.CompStatusID DESC`,
      { id }
    );
    // Latest approved PER date (status 25) used for "5 days since PER" displays
    const perDetails = await query(
      `SELECT TOP 1 PERSignDate, CommonField AS PERPlace, StatusDate
       FROM tbl_ComplaintStatus
       WHERE CompaintID=@id AND StatusID=25 AND PERSignDate IS NOT NULL
       ORDER BY CompStatusID DESC`,
      { id }
    );
    const subStatus = await query(
      `SELECT cs.*, sm.StatusName,
              u.NameOfTheUser AS ByUserName, u.Email AS ByUserEmail
       FROM tbl_ComplaintSubStatus cs
       LEFT JOIN tbl_StatusMaster sm ON cs.StatusID = sm.StatusID
       LEFT JOIN tbl_Users u ON u.UserID = cs.UserID
       WHERE cs.CompID=@id ORDER BY cs.CSubStatusID DESC`,
      { id }
    );
    const similarCases = await query(
      `SELECT CASE WHEN sc.CompID=@id THEN sc.SCompID ELSE sc.CompID END AS SimilarCompID,
              nc.CompNo, nc.ResName, nc.StatusID, sm.StatusName, nc.EntryDate,
              CAST(DATEDIFF(day, nc.EntryDate, GETDATE()) AS int) AS DaysSinceEntry
       FROM tbl_SimilarCase sc
       INNER JOIN tbl_NewComplaint nc
         ON nc.CompID = CASE WHEN sc.CompID=@id THEN sc.SCompID ELSE sc.CompID END
       LEFT JOIN tbl_StatusMaster sm ON nc.StatusID = sm.StatusID
       WHERE (sc.CompID=@id OR sc.SCompID=@id) AND sc.SCompID IN (SELECT CompID FROM tbl_NewComplaint)`,
      { id }
    );

    // Who is looking at this complaint?
    //   - internal staff (Admin / DD / SO / Officer / RO / Committee ...) work on
    //     the case together and see every document attached by any of them.
    //   - the parties (complainant, respondent, third party / answerable member)
    //     only ever see the letters communicated to them and their own entries.
    // Information records are filed by the Info Sub SO, not by an individual
    // complainant login. Info staff see the full internal view, while the
    // respondent and answerable members are still parties to the case.
    const isInfoStaffViewer = isInfoRecord && [1, 15, 16].includes(ut);
    let viewerRole = isInfoStaffViewer ? null : resolvePartyRole(req.user, complaint[0], answerable);
    const directComplainant = viewerRole === 'complainant';
    const viewerIsInternal = isInfoStaffViewer || (!isInfoRecord && isInternalUser(req.user) && !viewerRole);
    if (!viewerIsInternal && !viewerRole) {
      // The first complainant of the complaint this one is clubbed with, and the
      // complainant of a complaint clubbed against this one, are parties too.
      const clubbedParty = isClubbedComplainant(req.user, complaint[0]) ||
        (await query(
          'SELECT TOP 1 CompID FROM tbl_NewComplaint WHERE ClubbedWithCompID=@id AND UserID=@uid',
          { id, uid: Number(req.user.UserID) }
        )).length > 0;
      if (!clubbedParty) {
        return res.status(403).json({ error: 'You are not a party to this complaint' });
      }
      // Treat clubbed complainants as complainant for document access.
      viewerRole = 'complainant';
    }
    const visibleStatusHistory = viewerIsInternal
      ? statusHistory
      : filterHistoryForParty(statusHistory, req.user, viewerRole);

    // The additional document requested on this case and who is still to furnish
    // it. A party does not get the list of the members who are yet to submit.
    const adState = buildAdRequestState(statusHistory, answerable);
    if (adState) {
      adState.ViewerSubmitted = viewerHasSubmitted(
        statusHistory,
        viewerRole,
        req.user,
        adState.RequestCompStatusID
      );
      // Only the parties the document was actually called for from may submit.
      adState.ViewerCanSubmit =
        !viewerIsInternal && !!viewerRole && adState.RequestedFrom.includes(viewerRole);
      if (!viewerIsInternal) {
        adState.PendingEmails = [];
      }
    }

    const isComplainantViewer = viewerIsInternal || directComplainant;
    const complaintPayload = { ...complaint[0] };
    if (!isComplainantViewer) {
      delete complaintPayload.BriefAttachment;
      delete complaintPayload.MisconductAttachment;
      delete complaintPayload.RegulatorAttachment;
      delete complaintPayload.AadharPhoto;
      delete complaintPayload.ComplaintantSignature;
      delete complaintPayload.ScrutinySheet;
      delete complaintPayload.AadharNo;
    }

    res.json({
      ...complaintPayload,
      // Documents uploaded with the complaint belong to the complainant. They
      // are shown to the internal staff and to the complainant only, never to
      // the respondent or the third party.
      documents: isComplainantViewer ? documents : [],
      digitalEvidenceCert: isComplainantViewer
        ? (documents.find((d) => String(d.DocumentID || '').trim() === 'Digital Evidence Certificate')?.DocURL || '')
        : '',
      defects: isComplainantViewer ? defects : [],
      factPersons,
      answerable,
      audioVideo: isComplainantViewer ? audioVideo : [],
      schedules,
      statusHistory: visibleStatusHistory,
      // Documents attached by the internal users - internal staff only.
      internalDocuments: viewerIsInternal ? buildInternalDocuments(statusHistory) : [],
      // Whether the logged in user is a party of this complaint and, if so, which.
      viewerRole,
      viewerIsInternal,
      additionalDocumentRequest: adState,
      perDetails: perDetails.length ? perDetails[0] : null,
      subStatus,
      similarCases,
    });
  } catch (e) {
    console.error('get complaint error:', e);
    res.status(500).json({ error: 'Server error' });
  }
});

/**
 * GET /api/complaints/:id/similar-candidates
 * Candidate "similar" complaints: same respondent registration no OR same nature
 * of allegation (mirrors the legacy SimilarCasesList.aspx). Returns the matching
 * complaints plus whether each is already linked in tbl_SimilarCase.
 */
router.get('/:id/similar-candidates', async (req, res) => {
  try {
    const id = req.params.id;
    const infoRecord = await isInformantRecord(id);
    const ut = Number(req.user.UserType);
    if (infoRecord && ![1, 15, 16].includes(ut)) {
      return res.status(403).json({ error: 'You are not authorised to view this information record' });
    }
    if (!infoRecord && INFORMATION_ROLES.includes(ut)) {
      return res.status(403).json({ error: 'Info users can only access information records' });
    }
    const src = await query(
      'SELECT ResRegistrationNo, NatureOfAllegation, EntryDate FROM tbl_NewComplaint WHERE CompID=@id',
      { id }
    );
    if (src.length === 0) return res.status(404).json({ error: 'Complaint not found' });
    const regNo = String(src[0].ResRegistrationNo || '').trim();
    const nature = String(src[0].NatureOfAllegation || '').trim();
    const entryDate = src[0].EntryDate;
    if (!regNo && !nature) return res.json([]);
    if (!entryDate) return res.json([]);

    const rows = await query(
      `SELECT nc.CompID, nc.CompNo, nc.ResName, nc.EntryDate, nc.StatusID, sm.StatusName,
              nc.IsStay, nc.ClubbedWithCompID,
              CAST(DATEDIFF(day, nc.EntryDate, GETDATE()) AS int) AS DaysSinceEntry,
              CASE WHEN sc.CompID IS NOT NULL THEN 1 ELSE 0 END AS IsLinked,
              (SELECT COUNT(*) FROM tbl_NewComplaint x
                WHERE x.ClubbedWithCompID=nc.CompID AND (x.IsTemp IS NULL OR x.IsTemp=0)) AS ClubbedAgainstCount
       FROM tbl_NewComplaint nc
       LEFT JOIN tbl_StatusMaster sm ON nc.StatusID = sm.StatusID
       LEFT JOIN tbl_SimilarCase sc
         ON (sc.CompID=@id AND sc.SCompID=nc.CompID)
         OR (sc.CompID=nc.CompID AND sc.SCompID=@id)
        WHERE (nc.IsTemp IS NULL OR nc.IsTemp=0)
          AND ISNULL(nc.IsInformant, 0) = ${infoRecord ? 1 : 0}
          AND nc.CompID <> @id
         AND (nc.EntryDate < @entryDate OR (nc.EntryDate = @entryDate AND nc.CompID < @id))
         AND nc.ClubbedWithCompID IS NULL
         AND nc.StatusID NOT IN (${CLUBBING_BLOCKED_STATUSES.join(',')})
         AND NOT EXISTS (SELECT 1 FROM tbl_NewComplaint x
                          WHERE x.ClubbedWithCompID=nc.CompID AND (x.IsTemp IS NULL OR x.IsTemp=0))
         AND (
           (@regNo <> '' AND nc.ResRegistrationNo = @regNo)
           OR (@nature <> '' AND nc.NatureOfAllegation = @nature)
         )
       ORDER BY nc.EntryDate ASC`,
      { id, regNo, nature, entryDate }
    );
    res.json(rows);
  } catch (e) {
    console.error('similar candidates error:', e);
    res.status(500).json({ error: 'Server error' });
  }
});

/**
 * PUT /api/complaints/:id/similar
 * Replace the set of linked similar complaints (tbl_SimilarCase) and, when a
 * primary "previous" complaint is given, move this complaint directly to the
 * same stage as that complaint (the Status 4 "Mark as Similar" option).
 * Body: { compIds: number[], primaryCompId?: number }
 * Note: GET /:id/status decodes `/:id` too, so this route must stay registered
 * without affecting it - it only matches the exact `/:id/similar` path.
 */
router.put('/:id/similar', async (req, res) => {
  try {
    const id = req.params.id;
    const userId = req.user.UserID;
    const { compIds, primaryCompId } = req.body;
    const list = Array.isArray(compIds) ? compIds.map(Number).filter(Boolean) : [];
    const primary = primaryCompId ? Number(primaryCompId) : list[0] || null;
    if (list.length === 0) {
      return res.status(400).json({ error: 'Please select at least one similar complaint' });
    }
    const exists = await query('SELECT IsInformant FROM tbl_NewComplaint WHERE CompID=@id', { id });
    if (!exists.length) return res.status(404).json({ error: 'Complaint not found' });
    if (Number(exists[0].IsInformant) === 1) {
      return res.status(400).json({ error: 'Information records cannot be marked as similar complaints' });
    }
    if (list.includes(id)) {
      return res.status(400).json({ error: 'A complaint cannot be marked similar to itself' });
    }
    const selfRow = await query('SELECT CompNo, ClubbedWithCompID, StatusID FROM tbl_NewComplaint WHERE CompID=@id AND ISNULL(IsInformant, 0) = 0', { id });
    if (selfRow.length && (selfRow[0].ClubbedWithCompID || CLUBBING_BLOCKED_STATUSES.includes(Number(selfRow[0].StatusID)))) {
      return res.status(400).json({ error: 'This complaint cannot be marked similar as it is already clubbed/closed' });
    }

    const placeholders = list.map((_, i) => `@c${i}`).join(',');
    const targetParams = {};
    list.forEach((c, i) => { targetParams[`c${i}`] = c; });
    const found = await query(
      `SELECT COUNT(*) AS cnt FROM tbl_NewComplaint
        WHERE CompID IN (${placeholders}) AND ISNULL(IsInformant, 0) = 0
          AND ClubbedWithCompID IS NULL AND StatusID NOT IN (${CLUBBING_BLOCKED_STATUSES.join(',')})
          AND NOT EXISTS (SELECT 1 FROM tbl_NewComplaint x
                           WHERE x.ClubbedWithCompID = tbl_NewComplaint.CompID AND (x.IsTemp IS NULL OR x.IsTemp=0))`,
      targetParams
    );
    if (Number(found[0].cnt) !== list.length) {
      return res.status(400).json({ error: 'One of the selected similar complaints could not be found or is already clubbed/closed' });
    }

    await executeNonQuery('DELETE FROM tbl_SimilarCase WHERE CompID=@id', { id });
    for (const sid of list) {
      await executeNonQuery(
        `INSERT INTO tbl_SimilarCase (CompID, SCompID, UserID, EntryDate)
         VALUES (@id, @sid, @userId, GETDATE())`,
        { id, sid, userId }
      );
    }

    // Move this complaint directly to the same stage as the primary previous
    // complaint (mirrors the status-insert logic of POST /:id/status).
    if (primary && list.includes(primary)) {
      const primaryRow = await query(
        'SELECT CompNo, StatusID FROM tbl_NewComplaint WHERE CompID=@p',
        { p: primary }
      );
      if (primaryRow.length && primaryRow[0].StatusID) {
        const prevStatus = Number(primaryRow[0].StatusID);
        const prevAssignee = await query(
          `SELECT TOP 1 UserToID FROM tbl_ComplaintStatus
           WHERE CompaintID=@p AND UserToID IS NOT NULL ORDER BY CompStatusID DESC`,
          { p: primary }
        );
        const userToId = prevAssignee.length ? Number(prevAssignee[0].UserToID) : null;
        const remarks = `Marked as similar to ${primaryRow[0].CompNo}; moved to the same stage (status ${prevStatus}).`;

        // Flag this status row as an intermediate "mark as similar" step so the
        // SO's action panel stays open for the clubbing / closure recommendation.
        const similarMarker = [2, 4].includes(prevStatus) ? 'MARKED_SIMILAR' : null;
        const latestRow = await query(
          'SELECT TOP 1 CompStatusID, StatusID FROM tbl_ComplaintStatus WHERE CompaintID=@id ORDER BY CompStatusID DESC',
          { id }
        );
        const alreadyParked = latestRow.length && Number(latestRow[0].StatusID) === prevStatus;
        if (alreadyParked) {
          await executeNonQuery(
            `UPDATE tbl_ComplaintStatus
                SET UserToID=@userToId, Remarks=@remarks,
                    CommonField=COALESCE(@similarMarker, CommonField)
              WHERE CompStatusID=@csid`,
            { userToId, remarks, similarMarker, csid: Number(latestRow[0].CompStatusID) }
          );
        } else {
          await executeNonQuery('UPDATE tbl_NewComplaint SET StatusID=@s WHERE CompID=@id', { s: prevStatus, id });
          await executeNonQuery(
            `INSERT INTO tbl_ComplaintStatus
               (CompaintID, StatusID, UserID, UserToID, StatusDate, Remarks, CommonField)
             VALUES (@id, @s, @userId, @userToId, GETDATE(), @remarks, @similarMarker)`,
            { id, s: prevStatus, userId, userToId, remarks, similarMarker }
          );
        }
      }
    }

    await writeAudit(req, {
      compId: id,
      compNo: selfRow.length ? selfRow[0].CompNo : null,
      action: 'SIMILAR_COMPLAINTS_LINKED',
      entity: 'COMPLAINT',
      entityId: id,
      oldValues: { ClubbedWithCompID: selfRow.length ? selfRow[0].ClubbedWithCompID : null },
      newValues: { SimilarCompIDs: list, PrimaryCompID: primary || null, SyncedToStatus: primary || null },
      details: `Marked similar to ${list.join(', ')}; primary previous complaint ${primary || 'none'}.`,
    });
    res.json({ message: 'Similar complaints updated', syncedTo: primary || null });
  } catch (e) {
    console.error('update similar error:', e);
    res.status(500).json({ error: 'Server error' });
  }
});

/**
 * GET /api/complaints/:id/answerable-options
 * Previously added answerable members of the same firm, so the firm can assign
 * an existing person to a new complaint instead of entering the details again.
 */
router.get('/:id/answerable-options', async (req, res) => {
  try {
    const compId = Number(req.params.id);
    const infoRecord = await isInformantRecord(compId);
    const ut = Number(req.user.UserType);
    if (infoRecord && ![1, 15, 16].includes(ut)) {
      return res.status(403).json({ error: 'You are not authorised to view this information record' });
    }
    if (!infoRecord && INFORMATION_ROLES.includes(ut)) {
      return res.status(403).json({ error: 'Info users can only access information records' });
    }
    const firmRow = await query('SELECT FirmNo, IsFirm FROM tbl_NewComplaint WHERE CompID=@id', { id: compId });
    if (firmRow.length === 0) return res.status(404).json({ error: 'Complaint not found' });
    if (Number(firmRow[0].IsFirm) !== 1 || !firmRow[0].FirmNo) return res.json([]);

    const rows = await query(
      `SELECT * FROM (
         SELECT am.*,
                ROW_NUMBER() OVER (
                  PARTITION BY LOWER(LTRIM(RTRIM(ISNULL(NULLIF(am.MemRegistrationNo, ''), am.MemEmailID))))
                  ORDER BY am.AMemID DESC
                ) AS rn
         FROM tbl_AnswerableMember am
         WHERE LOWER(LTRIM(RTRIM(am.FirmNo))) = LOWER(LTRIM(RTRIM(@firmNo)))
       ) t
       WHERE rn = 1
       ORDER BY MemName`,
      { firmNo: firmRow[0].FirmNo }
    );
    res.json(rows);
  } catch (e) {
    console.error('answerable options error:', e);
    res.status(500).json({ error: 'Server error' });
  }
});

/**
 * POST /api/complaints/:id/answerable
 * Add an answerable member to a firm complaint. Mirrors AnswerableMembers.aspx
 * (btnMemAdd_Click): inserts into tbl_AnswerableMember and, when the member has
 * no account yet, creates a UserType-2 login so they can respond to the query.
 * Body: { memName, memRegistrationNo, memCountryCode, memMobileNo, memSTDCode,
 *         memLandlineNo, memProAddress, memCommAddress, memProState, memProCity,
 *         memCommStateId, memCommCityId, memProRegion, memCommRegion, memEmailID }
 */
router.post('/:id/answerable', async (req, res) => {
  try {
    const compId = req.params.id;
    const b = req.body;
    const userId = req.user.UserID;

    const firmRow = await query('SELECT CompNo, IsFirm, FirmNo FROM tbl_NewComplaint WHERE CompID=@id', { id: compId });
    if (firmRow.length === 0) return res.status(404).json({ error: 'Complaint not found' });
    if (Number(firmRow[0].IsFirm) !== 1) {
      return res.status(400).json({ error: 'Answerable members can only be added for firm complaints' });
    }

    const memName = (b.memName || '').trim();
    const memRegNo = (b.memRegistrationNo || '').trim();
    const memEmail = (b.memEmailID || '').trim();
    if (!memName) return res.status(400).json({ error: 'Please enter Member Name' });
    if (!memRegNo) return res.status(400).json({ error: 'Please enter Member Registration No' });
    if (!/^\d+$/.test(memRegNo)) return res.status(400).json({ error: 'Please enter a valid Answerable Membership No' });
    if (!memEmail) return res.status(400).json({ error: 'Please enter Email ID' });
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(memEmail)) {
      return res.status(400).json({ error: 'Please enter a valid Email ID' });
    }
    if (b.memCommStateId == null) return res.status(400).json({ error: 'Please Select Communication State' });
    if (b.memCommCityId == null) return res.status(400).json({ error: 'Please Select Communication City' });

    const dup = await query(
      'SELECT COUNT(*) AS cnt FROM tbl_AnswerableMember WHERE CompID=@id AND MemRegistrationNo=@regNo',
      { id: compId, regNo: memRegNo }
    );
    if (Number(dup[0].cnt) > 0) return res.status(409).json({ error: 'Already added Answerable member' });

    const result = await query(
      `INSERT INTO tbl_AnswerableMember
         (MemName, MemRegistrationNo, MemCountryCode, MemMobileNo, MemSTDCode, MemLandlineNo,
          MemProAddress, MemCommAddress, MemStateName, MemCityName, MemCommStateID, MemCommCityID,
          MemProRegion, MemCommRegion, MemEmailID, UserID, CompID, IsSenior, FirmNo)
       OUTPUT INSERTED.AMemID
       VALUES
         (@memName, @memRegNo, @memCountryCode, @memMobile, @memStd, @memLandline,
          @memProAddr, @memCommAddr, @memStateName, @memCityName, @memCommStateId, @memCommCityId,
          @memProRegion, @memCommRegion, @memEmail, @userId, @compId, 0, @firmNo)`,
      {
        memName,
        memRegNo,
        memCountryCode: b.memCountryCode || '91',
        memMobile: b.memMobileNo || null,
        memStd: b.memSTDCode || null,
        memLandline: b.memLandlineNo || null,
        memProAddr: b.memProAddress || null,
        memCommAddr: b.memCommAddress || null,
        memStateName: b.memProState || null,
        memCityName: b.memProCity || null,
        memCommStateId: Number(b.memCommStateId),
        memCommCityId: Number(b.memCommCityId),
        memProRegion: b.memProRegion || null,
        memCommRegion: b.memCommRegion || null,
        memEmail: memEmail || null,
        userId,
        compId: Number(compId),
        firmNo: firmRow[0].FirmNo || null,
      }
    );
    const amemId = result[0]?.AMemID;
    await executeNonQuery('UPDATE tbl_NewComplaint SET IsAnswerable=1 WHERE CompID=@id', { id: Number(compId) });

    // Answerable members act as the respondents of a firm complaint, so give
    // each of them a UserType-2 login account immediately.
    await ensureAnswerableUserFromMember({
      MemName: memName,
      MemRegistrationNo: memRegNo,
      MemMobileNo: b.memMobileNo,
      MemEmailID: memEmail,
      MemCityName: b.memProCity,
    });

    const created = await query('SELECT * FROM tbl_AnswerableMember WHERE AMemID=@id', { id: amemId });
    await writeAudit(req, {
      compId,
      compNo: firmRow[0].CompNo,
      action: 'ANSWERABLE_MEMBER_ADDED',
      entity: 'ANSWERABLE_MEMBER',
      entityId: amemId,
      oldValues: null,
      newValues: { MemName: memName, MemRegistrationNo: memRegNo, MemEmailID: memEmail, IsSenior: 0 },
      details: `Answerable member ${memName} added.`,
    });
    res.json(created[0] || { AMemID: amemId });
  } catch (e) {
    console.error('add answerable error:', e);
    res.status(500).json({ error: 'Server error' });
  }
});

/**
 * DELETE /api/complaints/:id/answerable/:amemId
 * Remove an answerable member. Mirrors AnswerableMembers.aspx btnMemberDelete_Click.
 */
router.delete('/:id/answerable/:amemId', async (req, res) => {
  try {
    const compId = Number(req.params.id);
    const amemId = Number(req.params.amemId);
    const before = await query(
      `SELECT am.*, nc.CompNo FROM tbl_AnswerableMember am
       LEFT JOIN tbl_NewComplaint nc ON am.CompID = nc.CompID
       WHERE am.AMemID=@amemId AND am.CompID=@compId`,
      { amemId, compId }
    );
    await executeNonQuery('DELETE FROM tbl_AnswerableMember WHERE AMemID=@amemId AND CompID=@compId', {
      amemId,
      compId,
    });
    const remaining = await query('SELECT COUNT(*) AS cnt FROM tbl_AnswerableMember WHERE CompID=@id', { id: compId });
    await executeNonQuery('UPDATE tbl_NewComplaint SET IsAnswerable=@flag WHERE CompID=@id', {
      flag: Number(remaining[0]?.cnt || 0) > 0 ? 1 : 0,
      id: compId,
    });
    if (before.length) {
      await writeAudit(req, {
        compId,
        compNo: before[0].CompNo,
        action: 'ANSWERABLE_MEMBER_REMOVED',
        entity: 'ANSWERABLE_MEMBER',
        entityId: amemId,
        oldValues: { MemName: before[0].MemName, MemRegistrationNo: before[0].MemRegistrationNo, MemEmailID: before[0].MemEmailID },
        newValues: null,
        details: `Answerable member ${before[0].MemName || amemId} removed.`,
      });
    }
    res.json({ message: 'Answerable member removed' });
  } catch (e) {
    console.error('delete answerable error:', e);
    res.status(500).json({ error: 'Server error' });
  }
});

/**
 * PUT /api/complaints/:id/answerable/:amemId/senior
 * Mark an answerable member as the signatory (IsSenior). Only one member can be
 * the signatory for a complaint. Mirrors AnswerableMembers.aspx chkSelect_CheckedChanged.
 * Body: { senior: 1 | 0 }
 */
router.put('/:id/answerable/:amemId/senior', async (req, res) => {
  try {
    const compId = Number(req.params.id);
    const amemId = Number(req.params.amemId);
    const senior = Number(req.body.senior) === 1 ? 1 : 0;
    const before = await query(
      `SELECT am.IsSenior, am.MemName, nc.CompNo FROM tbl_AnswerableMember am
       LEFT JOIN tbl_NewComplaint nc ON am.CompID = nc.CompID
       WHERE am.AMemID=@amemId AND am.CompID=@compId`,
      { amemId, compId }
    );

    if (senior === 1) {
      await executeNonQuery('UPDATE tbl_AnswerableMember SET IsSenior=0 WHERE CompID=@compId', { compId });
    }
    await executeNonQuery('UPDATE tbl_AnswerableMember SET IsSenior=@s WHERE AMemID=@amemId AND CompID=@compId', {
      s: senior,
      amemId,
      compId,
    });
    if (before.length) {
      await writeAudit(req, {
        compId,
        compNo: before[0].CompNo,
        action: 'ANSWERABLE_SIGNATORY_CHANGED',
        entity: 'ANSWERABLE_MEMBER',
        entityId: amemId,
        oldValues: { IsSenior: before[0].IsSenior },
        newValues: { IsSenior: senior, MemName: before[0].MemName },
        details: senior ? 'Answerable member marked as signatory.' : 'Answerable signatory removed.',
      });
    }
    res.json({ message: senior ? 'Marked as signatory' : 'Signatory removed' });
  } catch (e) {
    console.error('set senior error:', e);
    res.status(500).json({ error: 'Server error' });
  }
});

/**
 * POST /api/complaints/:id/respondent-response
 * Respondent's reply to the "Written Statement sought" query (Status 15).
 * Mirrors ViewDetailedComplaint.aspx:
 *   - kind 'written'  -> Status 16 (Written Statement Submitted), routed back to
 *                        the SO. For firm complaints the reply is recorded per
 *                        answerable member (tbl_ComplaintSubStatus) and the case
 *                        advances to Status 16 only after every answerable member
 *                        has filed (btnSubmitStatement_Click semantics).
 *   - kind 'rule12'   -> Status 63 (Rule-12 Application submitted), routed to SO
 *                        (btnRule12_Click).
 * Body: { kind, remarks, attachment }
 */
router.post('/:id/respondent-response', async (req, res) => {
  try {
    const compId = req.params.id;
    const { kind, remarks, attachment } = req.body;
    const userId = req.user.UserID;

    const access = await getComplaintAccess(req, compId);
    if (!access.allowed) return res.status(403).json({ error: access.reason || 'Not allowed' });
    if (access.viewerIsInternal || !['respondent', 'thirdparty'].includes(access.viewerRole)) {
      return res.status(403).json({ error: 'Only the respondent can submit this response' });
    }

    if (kind !== 'written' && kind !== 'rule12') {
      return res.status(400).json({ error: 'Invalid response type' });
    }
    if (!remarks || !String(remarks).trim()) {
      return res.status(400).json({ error: 'Please enter remarks' });
    }
    if (!attachment) {
      return res.status(400).json({ error: 'Please upload the document' });
    }

    // The respondent gets a UserType-2 login when they file their reply, so they
    // (or their firm's answerable members) can keep accessing the case later.
    await ensureRespondentUserForComplaint(compId);

    const compRow = await query('SELECT CompNo, IsFirm, StatusID FROM tbl_NewComplaint WHERE CompID=@id', { id: compId });
    if (compRow.length === 0) return res.status(404).json({ error: 'Complaint not found' });
    if (Number(compRow[0].StatusID) !== 15) {
      return res.status(409).json({ error: 'The written statement / Rule 12 application can be submitted only when it is sought' });
    }
    const isFirm = Number(compRow[0].IsFirm) === 1;

    // In a firm complaint only the answerable members file the reply, including
    // the Rule 12 application. The firm login is used to add / assign them.
    if (isFirm && kind === 'rule12') {
      const countRow = await query(
        `SELECT COUNT(DISTINCT LOWER(LTRIM(RTRIM(MemEmailID)))) AS cnt
         FROM tbl_AnswerableMember
         WHERE CompID=@id AND MemEmailID IS NOT NULL AND LTRIM(RTRIM(MemEmailID))<>''`,
        { id: compId }
      );
      if (Number(countRow[0].cnt) === 0) {
        return res.status(400).json({
          error: 'Please add at least one answerable member before submitting the reply.',
        });
      }
      const memberRow = await query(
        `SELECT TOP 1 AMemID FROM tbl_AnswerableMember
         WHERE CompID=@id AND LOWER(LTRIM(RTRIM(MemEmailID)))=@email`,
        { id: compId, email: String(req.user.Email || '').trim().toLowerCase() }
      );
      if (!memberRow.length) {
        return res.status(403).json({
          error: 'Only the answerable members of the firm can submit the reply.',
        });
      }
    }

    const target = kind === 'written' ? 16 : 63;

    // Mirror UpdateStatus() guard: never re-insert when the complaint is already parked
    // at the target status.
    const maxRow = await query(
      'SELECT TOP 1 StatusID FROM tbl_ComplaintStatus WHERE CompaintID=@id ORDER BY CompStatusID DESC',
      { id: compId }
    );
    if (maxRow.length && Number(maxRow[0].StatusID) === target) {
      return res.status(409).json({ error: 'Already submitted' });
    }

    const userToId = await resolveSOFromStatement(compId);

    // Firm complaint with answerable members: each answerable member acts as the
    // respondent and files their own statement. The case advances to Status 16
    // only after every answerable member has submitted.
    if (kind === 'written' && isFirm) {
      // Count the distinct member emails: each email is one login and therefore
      // one written statement (duplicate rows for the same member must not keep
      // the case pending forever). Members saved without an email are legacy
      // rows and cannot log in, so they are not waited on.
      const answerable = await query(
        `SELECT COUNT(DISTINCT LOWER(LTRIM(RTRIM(MemEmailID)))) AS cnt
         FROM tbl_AnswerableMember
         WHERE CompID=@id AND MemEmailID IS NOT NULL AND LTRIM(RTRIM(MemEmailID))<>''`,
        { id: compId }
      );
      const total = Number(answerable[0].cnt);
      if (total === 0) {
        return res.status(400).json({
          error: 'Please add at least one answerable member before submitting the written statement.',
        });
      }
      if (total > 0) {
        const reviewerEmail = String(req.user.Email || '').trim().toLowerCase();
        const memberRow = await query(
          `SELECT TOP 1 AMemID FROM tbl_AnswerableMember
           WHERE CompID=@id AND LOWER(LTRIM(RTRIM(MemEmailID)))=@email`,
          { id: compId, email: reviewerEmail }
        );
        if (!memberRow.length) {
          return res.status(403).json({
            error: 'Only the answerable members of the firm can submit the written statement.',
          });
        }

        const already = await query(
          'SELECT COUNT(*) AS cnt FROM tbl_ComplaintSubStatus WHERE CompID=@id AND StatusID=16 AND UserID=@userId',
          { id: compId, userId }
        );
        if (Number(already[0].cnt) > 0) return res.status(409).json({ error: 'Already submitted' });

        await executeNonQuery(
          `INSERT INTO tbl_ComplaintSubStatus (StatusID, UserID, Remarks, CompID, Attachment, Decision, Decisiondate)
           VALUES (16, @userId, @remarks, @compId, @attachment, 'Written Statement', GETDATE())`,
          { userId, remarks: String(remarks).trim(), compId: Number(compId), attachment }
        );

        // Count only the statements filed by the current answerable members, so
        // an older submission by the firm's respondent cannot complete the list.
        const doneRow = await query(
          `SELECT COUNT(DISTINCT cs.UserID) AS cnt
           FROM tbl_ComplaintSubStatus cs
           INNER JOIN tbl_Users u ON u.UserID = cs.UserID
           WHERE cs.CompID=@id AND cs.StatusID=16
             AND LOWER(LTRIM(RTRIM(u.Email))) IN (
               SELECT LOWER(LTRIM(RTRIM(MemEmailID)))
               FROM tbl_AnswerableMember
               WHERE CompID=@id AND MemEmailID IS NOT NULL AND LTRIM(RTRIM(MemEmailID))<>''
             )`,
          { id: compId }
        );
        if (Number(doneRow[0].cnt) < total) {
          await writeAudit(req, {
            compId,
            compNo: compRow[0].CompNo,
            action: 'RESPONDENT_WRITTEN_STATEMENT',
            entity: 'COMPLAINT_STATUS',
            entityId: 16,
            oldValues: { StatusID: 15 },
            newValues: { StatusID: 15, Remarks: String(remarks).trim(), Attachment: attachment, PendingMembers: total - Number(doneRow[0].cnt) },
            details: 'Written statement recorded for one answerable member; awaiting remaining members.',
          });
          return res.json({
            message: 'Written Statement recorded. Awaiting the remaining answerable members.',
            pending: true,
          });
        }
      }
    }

    await executeNonQuery('UPDATE tbl_NewComplaint SET StatusID=@s WHERE CompID=@id', { s: target, id: compId });
    await executeNonQuery(
      `INSERT INTO tbl_ComplaintStatus (CompaintID, StatusID, UserID, UserToID, StatusDate, Remarks, Attachment)
       VALUES (@id, @s, @userId, @userToId, GETDATE(), @remarks, @attachment)`,
      {
        id: compId,
        s: target,
        userId,
        userToId: userToId || null,
        remarks: String(remarks).trim(),
        attachment,
      }
    );

    await writeAudit(req, {
      compId,
      compNo: compRow[0].CompNo,
      action: kind === 'written' ? 'RESPONDENT_WRITTEN_STATEMENT' : 'RESPONDENT_RULE12_APPLICATION',
      entity: 'COMPLAINT_STATUS',
      entityId: target,
      oldValues: { StatusID: 15 },
      newValues: { StatusID: target, AssignedTo: userToId, Remarks: String(remarks).trim(), Attachment: attachment },
      details: kind === 'written'
        ? 'Written statement submitted; routed back to the SO.'
        : 'Rule-12 application submitted; routed back to the SO.',
    });

    res.json({
      message: kind === 'written' ? 'Submitted Written Statement' : 'Application under rule 12 have been submitted',
    });
  } catch (e) {
    console.error('respondent response error:', e);
    res.status(500).json({ error: 'Server error' });
  }
});

/**
 * POST /api/complaints/:id/complainant-rejoinder
 * Complainant's rejoinder to the Written Statement forwarded by the SO
 * (Status 22 → Status 23). Mirrors the ASPX rejoinder flow (btnRejoinder_Click):
 *   1. Only the complainant who filed the complaint may submit.
 *   2. The case must currently be parked at Status 22 (Rejoinder sought).
 *   3. On submission the case advances to Status 23 (Rejoinder submitted) and
 *      routes back to the same SO who called for the rejoinder (status 22's
 *      UserID), so the SO drives the PER flow next.
 * Body: { remarks, attachment }
 */
router.post('/:id/complainant-rejoinder', async (req, res) => {
  try {
    const compId = req.params.id;
    const { remarks, attachment } = req.body;
    const userId = Number(req.user.UserID);

    if (!remarks || !String(remarks).trim()) {
      return res.status(400).json({ error: 'Please enter remarks' });
    }
    if (!attachment) {
      return res.status(400).json({ error: 'Please upload the rejoinder document' });
    }

    const compRow = await query('SELECT CompNo, StatusID, UserID, IsInformant FROM tbl_NewComplaint WHERE CompID=@id', { id: compId });
    if (compRow.length === 0) return res.status(404).json({ error: 'Complaint not found' });
    if (Number(compRow[0].IsInformant) === 1) {
      return res.status(400).json({ error: 'Rejoinder is not applicable to information records' });
    }
    if (Number(compRow[0].UserID) !== userId) {
      return res.status(403).json({ error: 'Only the complainant can submit the rejoinder' });
    }
    if (Number(compRow[0].StatusID) !== 22) {
      return res.status(409).json({ error: 'Rejoinder can be submitted only after the SO calls for it' });
    }

    // Guard: never re-insert when the case is already parked at Status 23.
    const maxRow = await query(
      'SELECT TOP 1 StatusID FROM tbl_ComplaintStatus WHERE CompaintID=@id ORDER BY CompStatusID DESC',
      { id: compId }
    );
    if (maxRow.length && Number(maxRow[0].StatusID) === 23) {
      return res.status(409).json({ error: 'Rejoinder already submitted' });
    }

    // Route back to the SO who called for the rejoinder (Status 22's UserID).
    const soRow = await query(
      'SELECT TOP 1 UserID FROM tbl_ComplaintStatus WHERE CompaintID=@id AND StatusID=22 ORDER BY CompStatusID DESC',
      { id: compId }
    );
    const userToId = soRow.length ? soRow[0].UserID : null;

    await executeNonQuery('UPDATE tbl_NewComplaint SET StatusID=23 WHERE CompID=@id', { id: compId });
    await executeNonQuery(
      `INSERT INTO tbl_ComplaintStatus (CompaintID, StatusID, UserID, UserToID, StatusDate, Remarks, Attachment)
       VALUES (@id, 23, @userId, @userToId, GETDATE(), @remarks, @attachment)`,
      {
        id: compId,
        userId,
        userToId: userToId || null,
        remarks: String(remarks).trim(),
        attachment,
      }
    );

    await writeAudit(req, {
      compId,
      compNo: compRow[0].CompNo,
      action: 'COMPLAINANT_REJOINDER',
      entity: 'COMPLAINT_STATUS',
      entityId: 23,
      oldValues: { StatusID: 22 },
      newValues: { StatusID: 23, AssignedTo: userToId, Remarks: String(remarks).trim(), Attachment: attachment },
      details: 'Complainant rejoinder submitted; routed back to the Scrutiny Officer.',
    });

    res.json({ message: 'Rejoinder submitted. The case has been routed to the Scrutiny Officer for the next stage.' });
  } catch (e) {
    console.error('complainant rejoinder error:', e);
    res.status(500).json({ error: 'Server error' });
  }
});

/**
 * POST /api/complaints/:id/additional-document-request
 * The Scrutiny Officer calls for an additional document. The document may be
 * called for from the Complainant, the Respondent and/or the Third Party
 * (answerable members) - any combination of them. The request is recorded on a
 * status 51 row whose CommonField carries the parties it was made to
 * ("ADReq=complainant;respondent").
 * Body: { parties: ['complainant','respondent','thirdparty'], remarks, attachment }
 */
router.post('/:id/additional-document-request', async (req, res) => {
  try {
    const compId = req.params.id;
    const { parties, remarks, attachment } = req.body;
    const userId = Number(req.user.UserID);

    if (!isInternalUser(req.user)) {
      return res.status(403).json({ error: 'Only the internal staff can call for an additional document' });
    }

    const requested = (Array.isArray(parties) ? parties : String(parties || '').split(/[,;]/))
      .map((p) => String(p).trim().toLowerCase())
      .filter((p) => AD_PARTIES.includes(p));
    const requestedFrom = Array.from(new Set(requested));
    if (!requestedFrom.length) {
      return res.status(400).json({
        error: 'Select at least one party to call for the additional document from',
      });
    }
    if (!remarks || !String(remarks).trim()) {
      return res.status(400).json({ error: 'Please enter remarks' });
    }
    if (!attachment) {
      return res.status(400).json({ error: 'Please upload the query letter' });
    }

    const compRow = await query(
      'SELECT CompID, CompNo, StatusID, UserID, ResEmailID, IsInformant FROM tbl_NewComplaint WHERE CompID=@id',
      { id: compId }
    );
    if (compRow.length === 0) return res.status(404).json({ error: 'Complaint not found' });
    if (Number(compRow[0].IsInformant) === 1 && ![1, 16].includes(Number(req.user.UserType))) {
      return res.status(403).json({ error: 'Only Info SO can call for an additional document on an information record' });
    }
    if (Number(compRow[0].StatusID) !== 56) {
      return res.status(409).json({
        error: 'The additional document can be called for only after the Director Discipline has approved it',
      });
    }

    // The respondent / the third party have to be on the complaint to be called
    // for the document. Only the party actually selected is asked to furnish it,
    // and an answerable member must have a login email to be able to submit.
    const members = await query(
      `SELECT COUNT(*) AS cnt FROM tbl_AnswerableMember
       WHERE CompID=@id AND MemEmailID IS NOT NULL AND LTRIM(RTRIM(MemEmailID))<>''`,
      { id: compId }
    );
    const memberCount = Number(members[0].cnt);
    if (requestedFrom.includes('respondent') && !String(compRow[0].ResEmailID || '').trim()) {
      return res.status(400).json({ error: 'There is no respondent on this complaint' });
    }
    if (requestedFrom.includes('thirdparty') && !memberCount) {
      return res.status(400).json({
        error: 'There is no third party / answerable member on this complaint',
      });
    }

    await executeNonQuery('UPDATE tbl_NewComplaint SET StatusID=51 WHERE CompID=@id', { id: compId });
    await executeNonQuery(
      `INSERT INTO tbl_ComplaintStatus (CompaintID, StatusID, UserID, UserToID, StatusDate, Remarks, Attachment, CommonField)
       VALUES (@id, 51, @userId, NULL, GETDATE(), @remarks, @attachment, @commonField)`,
      {
        id: compId,
        userId,
        remarks: String(remarks).trim(),
        attachment,
        commonField: `ADReq=${requestedFrom.join(';')}`,
      }
    );

    await writeAudit(req, {
      compId,
      compNo: compRow[0].CompNo,
      action: 'ADDITIONAL_DOCUMENT_REQUESTED',
      entity: 'COMPLAINT_STATUS',
      entityId: 51,
      oldValues: { StatusID: compRow[0].StatusID },
      newValues: { StatusID: 51, RequestedFrom: requestedFrom, Remarks: String(remarks).trim(), Attachment: attachment },
      details: `Additional document called for from: ${requestedFrom.join(', ')}.`,
    });

    res.json({
      message: 'Query for the additional document sent.',
      requestedFrom,
    });
  } catch (e) {
    console.error('additional-document-request error:', e);
    res.status(500).json({ error: 'Server error' });
  }
});

/**
 * POST /api/complaints/:id/additional-document
 * The reply to the SO's "Additional Document" query (Status 51). The document
 * may have been called for from the Complainant, the Respondent and/or the Third
 * Party (answerable members); each of them furnishes it here and the case moves
 * on only when every party it was called for from has submitted.
 * Body: { remarks, attachment }
 */
router.post('/:id/additional-document', async (req, res) => {
  try {
    const compId = req.params.id;
    const { remarks, attachment } = req.body;
    const userId = Number(req.user.UserID);

    if (!remarks || !String(remarks).trim()) {
      return res.status(400).json({ error: 'Please enter remarks' });
    }
    if (!attachment) {
      return res.status(400).json({ error: 'Please upload the additional document' });
    }

    const compRow = await query(
      'SELECT CompID, CompNo, StatusID, UserID, ResEmailID FROM tbl_NewComplaint WHERE CompID=@id',
      { id: compId }
    );
    if (compRow.length === 0) return res.status(404).json({ error: 'Complaint not found' });
    if (Number(compRow[0].StatusID) !== 51) {
      return res.status(409).json({ error: 'Additional document can be submitted only after the SO calls for it' });
    }

    // Which party of the complaint is submitting?
    const answerable = await query('SELECT * FROM tbl_AnswerableMember WHERE CompID=@id', { id: compId });
    const role = resolvePartyRole(req.user, compRow[0], answerable);
    if (!role) {
      return res.status(403).json({ error: 'Only a party to this complaint can submit the additional document' });
    }

    const history = await query(
      `SELECT cs.*, sm.StatusName, u.NameOfTheUser AS ByUserName, u.UserType AS ByUserType,
              u.Email AS ByUserEmail
       FROM tbl_ComplaintStatus cs
       INNER JOIN tbl_StatusMaster sm ON cs.StatusID = sm.StatusID
       LEFT JOIN tbl_Users u ON cs.UserID = u.UserID
       WHERE cs.CompaintID=@id ORDER BY cs.StatusDate DESC`,
      { id: compId }
    );
    const state = buildAdRequestState(history, answerable);
    const requestedFrom = state ? state.RequestedFrom : ['complainant'];
    // Only the party the document was actually called for from may furnish it.
    if (!requestedFrom.includes(role)) {
      return res.status(403).json({ error: 'The additional document has not been called for from you' });
    }

    // Guard: never re-insert when the case is already parked at Status 59.
    const maxRow = await query(
      'SELECT TOP 1 StatusID FROM tbl_ComplaintStatus WHERE CompaintID=@id ORDER BY CompStatusID DESC',
      { id: compId }
    );
    if (maxRow.length && Number(maxRow[0].StatusID) === 59) {
      return res.status(409).json({ error: 'Additional document already submitted' });
    }

    // The same party must not furnish the document twice.
    if (viewerHasSubmitted(history, role, req.user, state ? state.RequestCompStatusID : 0)) {
      return res.status(409).json({ error: 'Additional document already submitted' });
    }

    // Route back to the SO who called for the additional document (status 51's UserID).
    const soRow = await query(
      'SELECT TOP 1 UserID FROM tbl_ComplaintStatus WHERE CompaintID=@id AND StatusID=51 ORDER BY CompStatusID DESC',
      { id: compId }
    );
    const userToId = soRow.length ? soRow[0].UserID : null;

    // The status the submission is recorded at depends on the party that has
    // furnished it.
    const submitStatusId = role === 'complainant' ? 52 : role === 'respondent' ? 131 : 132;

    await executeNonQuery(
      `INSERT INTO tbl_ComplaintStatus (CompaintID, StatusID, UserID, UserToID, StatusDate, Remarks, Attachment, CommonField)
       VALUES (@id, @s, @userId, @userToId, GETDATE(), @remarks, @attachment, @commonField)`,
      {
        id: compId,
        s: submitStatusId,
        userId,
        userToId: userToId || null,
        remarks: String(remarks).trim(),
        attachment,
        commonField: `ADSub=${role}`,
      }
    );

    // The case moves on only when every party the document was called for from
    // has furnished it.
    const afterHistory = await query(
      `SELECT cs.*, sm.StatusName, u.NameOfTheUser AS ByUserName, u.UserType AS ByUserType,
              u.Email AS ByUserEmail
       FROM tbl_ComplaintStatus cs
       INNER JOIN tbl_StatusMaster sm ON cs.StatusID = sm.StatusID
       LEFT JOIN tbl_Users u ON cs.UserID = u.UserID
       WHERE cs.CompaintID=@id ORDER BY cs.StatusDate DESC`,
      { id: compId }
    );
    const afterState = buildAdRequestState(afterHistory, answerable);
    const pending = afterState ? afterState.Pending : [];

    if (pending.length) {
      await writeAudit(req, {
        compId,
        compNo: compRow[0].CompNo,
        action: 'ADDITIONAL_DOCUMENT_SUBMITTED',
        entity: 'COMPLAINT_STATUS',
        entityId: submitStatusId,
        oldValues: { StatusID: 51 },
        newValues: { StatusID: 51, Party: role, Remarks: String(remarks).trim(), Attachment: attachment, PendingFrom: pending },
        details: `Additional document submitted by ${role}; awaiting ${pending.join(', ')}.`,
      });
      return res.json({
        message: 'Additional document submitted. The case awaits the document from the remaining party/parties.',
        pending: true,
        pendingFrom: pending,
      });
    }

    await executeNonQuery('UPDATE tbl_NewComplaint SET StatusID=59 WHERE CompID=@id', { id: compId });
    await executeNonQuery(
      `INSERT INTO tbl_ComplaintStatus (CompaintID, StatusID, UserID, UserToID, StatusDate, Remarks, Attachment)
       VALUES (@id, 59, @userId, @userToId, GETDATE(), @remarks, @attachment)`,
      {
        id: compId,
        userId,
        userToId: userToId || null,
        remarks: String(remarks).trim(),
        attachment,
      }
    );

    await writeAudit(req, {
      compId,
      compNo: compRow[0].CompNo,
      action: 'ADDITIONAL_DOCUMENT_SUBMITTED',
      entity: 'COMPLAINT_STATUS',
      entityId: 59,
      oldValues: { StatusID: 51 },
      newValues: { StatusID: 59, Party: role, AssignedTo: userToId, Remarks: String(remarks).trim(), Attachment: attachment },
      details: `Additional document submitted by ${role}; all requested parties have furnished it.`,
    });

    res.json({ message: 'Additional document submitted. The case has been routed to the Scrutiny Officer.' });
  } catch (e) {
    console.error('additional-document error:', e);
    res.status(500).json({ error: 'Server error' });
  }
});

router.post('/:id/documents', async (req, res) => {
  try {
    const id = Number(req.params.id);
    const ut = Number(req.user.UserType);
    if (![1, 4, 5, 6, 7, 8, 9, 10, 12, 13].includes(ut)) {
      return res.status(403).json({ error: 'You are not authorised to add documents to this complaint' });
    }
    const docUrl = String(req.body.docUrl || req.body.path || '').trim();
    if (!docUrl) return res.status(400).json({ error: 'Please upload a document first' });
    const documentId = String(req.body.documentId || req.body.name || 'Document/Evidence').trim();
    const rows = await query('SELECT CompID, CompNo FROM tbl_NewComplaint WHERE CompID=@id', { id });
    if (!rows.length) return res.status(404).json({ error: 'Complaint not found' });
    await executeNonQuery(
      `INSERT INTO tbl_ComplaintDocument (CompID, DocumentID, DocURL, EntryDate)
       VALUES (@id, @documentId, @docUrl, GETDATE())`,
      { id, documentId, docUrl }
    );
    await writeAudit(req, {
      compId: id,
      compNo: rows[0].CompNo,
      action: 'COMPLAINT_DOCUMENT_ADDED',
      entity: 'COMPLAINT_DOCUMENT',
      entityId: id,
      oldValues: null,
      newValues: { DocumentID: documentId, DocURL: docUrl },
      details: 'Document added to the complaint by an internal user.',
    });
    res.status(201).json({ message: 'Document added to the complaint.', DocumentID: documentId, DocURL: docUrl });
  } catch (e) {
    console.error('add complaint document error:', e);
    res.status(500).json({ error: 'Server error' });
  }
});

router.post('/:id/hard-copy', async (req, res) => {
  try {
    const id = Number(req.params.id);
    const ut = Number(req.user.UserType);
    if (![1, 4, 5, 6, 7, 8, 9, 10, 12, 13].includes(ut)) {
      return res.status(403).json({ error: 'You are not authorised to mark hard copy received' });
    }
    const rows = await query(
      `SELECT CompID, CompNo, ComplaintNo, Year, StatusID, Name, EmailID, HardCopyReceivedDate
       FROM tbl_NewComplaint WHERE CompID=@id`,
      { id }
    );
    if (!rows.length) return res.status(404).json({ error: 'Complaint not found' });
    const c = rows[0];
    if (Number(c.StatusID) !== HARD_COPY_PENDING_STATUS || c.HardCopyReceivedDate) {
      return res.status(400).json({ error: 'Hard copy is not pending for this complaint' });
    }
    const receivedDate = String(req.body.receivedDate || '').trim() || null;
    const year = c.Year || new Date().getFullYear();
    // Allocate the next available PR number at the moment the hard copy is
    // received. The temporary sequence reserved when the online complaint
    // (TEMP/nnn) was filed would otherwise reuse an old number: e.g. a complaint
    // filed as TEMP/001/2026 and received after 20 complaints must become
    // PR/021/2026, not PR/001/2026.
    const { compNo: finalCompNo, complaintNo: finalComplaintNo } = await generateComplaintNo(false, year, false);
    const fixedSO = await resolveFixedSO();
    await executeNonQuery(
      `UPDATE tbl_NewComplaint
       SET CompNo=@compNo, ComplaintNo=@complaintNo, StatusID=2, HardCopyReceivedDate=ISNULL(@receivedDate, GETDATE())
       WHERE CompID=@id`,
      { id, compNo: finalCompNo, complaintNo: finalComplaintNo, receivedDate }
    );
    await executeNonQuery(
      `INSERT INTO tbl_ComplaintStatus (CompaintID, StatusID, UserID, UserToID, StatusDate, Remarks)
       VALUES (@id, 2, @userId, @userToId, GETDATE(), @remarks)`,
      {
        id,
        userId: req.user.UserID,
        userToId: fixedSO,
        remarks: `Hard copy received; final complaint number ${finalCompNo} generated`,
      }
    );
    let mailed = false;
    try {
      const mail = hardCopyReceivedEmail({
        name: c.Name,
        compNo: finalCompNo,
        tempCompNo: c.CompNo,
        compId: id,
      });
      mailed = await sendMail(c.EmailID, mail.subject, mail.html);
    } catch (mailErr) {
      console.warn('hard copy received email failed:', mailErr.message);
    }
    await writeAudit(req, {
      compId: id,
      compNo: finalCompNo,
      action: 'HARD_COPY_RECEIVED',
      entity: 'COMPLAINT',
      entityId: id,
      oldValues: { CompNo: c.CompNo, StatusID: HARD_COPY_PENDING_STATUS },
      newValues: { CompNo: finalCompNo, StatusID: 2, HardCopyReceivedDate: receivedDate, AssignedTo: fixedSO },
      details: 'Hard copy received. Final complaint number generated and forwarded for scrutiny.',
    });
    res.json({ message: 'Hard copy marked received.', CompNo: finalCompNo, StatusID: 2, EmailSent: mailed });
  } catch (e) {
    console.error('hard copy received error:', e);
    res.status(500).json({ error: 'Server error' });
  }
});

router.post('/:id/hard-copy-reminder', async (req, res) => {
  try {
    const id = Number(req.params.id);
    const ut = Number(req.user.UserType);
    if (![1, 4, 5, 6, 7, 8, 9, 10, 12, 13].includes(ut)) {
      return res.status(403).json({ error: 'You are not authorised to send a hard copy reminder' });
    }
    const rows = await query(
      `SELECT CompID, CompNo, StatusID, Name, EmailID, HardCopyReceivedDate
       FROM tbl_NewComplaint WHERE CompID=@id`,
      { id }
    );
    if (!rows.length) return res.status(404).json({ error: 'Complaint not found' });
    const c = rows[0];
    if (Number(c.StatusID) !== HARD_COPY_PENDING_STATUS || c.HardCopyReceivedDate) {
      return res.status(400).json({ error: 'Hard copy is not pending for this complaint' });
    }
    const mail = hardCopyReminderEmail({ name: c.Name, compNo: c.CompNo, compId: id });
    const mailed = await sendMail(c.EmailID, mail.subject, mail.html);
    await executeNonQuery(
      `UPDATE tbl_NewComplaint
       SET HardCopyReminderCount=ISNULL(HardCopyReminderCount, 0) + 1, HardCopyLastReminderDate=GETDATE()
       WHERE CompID=@id`,
      { id }
    );
    await writeAudit(req, {
      compId: id,
      compNo: c.CompNo,
      action: 'HARD_COPY_REMINDER_SENT',
      entity: 'COMPLAINT',
      entityId: id,
      oldValues: null,
      newValues: { ReminderTo: c.EmailID || null, EmailSent: mailed },
      details: 'Hard copy reminder sent to the complainant.',
    });
    res.json({ message: mailed ? 'Reminder email sent.' : 'Reminder recorded; email is not configured.', EmailSent: mailed });
  } catch (e) {
    console.error('hard copy reminder error:', e);
    res.status(500).json({ error: 'Server error' });
  }
});

/**
 * PUT /api/complaints/:id
 * Update an existing (defect-returned) complaint. Mirrors the ASPX
 * FileNewComplaint.aspx resubmission flow: after the SO communicates defects
 * (StatusID 3), the complainant re-opens the same complaint form, edits every
 * detail, and resubmits. The main record + nested child tables are replaced
 * and the complaint moves back to Status 4 (Rectified Complaint submitted by
 * the Complainant) assigned to the same SO who flagged the defect.
 * Body: same full complaint payload as POST /api/complaints.
 */
router.put('/:id', async (req, res) => {
  try {
    const id = Number(req.params.id);
    const b = req.body;
    const userId = req.user.UserID;
    const userType = Number(req.user.UserType);

    const existing = await query('SELECT * FROM tbl_NewComplaint WHERE CompID=@id', { id });
    if (existing.length === 0) return res.status(404).json({ error: 'Complaint not found' });
    const cur = existing[0];
    const compTypeRow = await query('SELECT CompTypeID, CompTypeName, IsGov FROM tbl_CompType WHERE CompTypeID=@id', {
      id: b.compTypeId || cur.CompType || 0,
    });
    const isGov = compTypeRow.length > 0 && Number(compTypeRow[0].IsGov) === 1;
    const isDraft = b.isDraft === true || b.isDraft === 1 || b.isDraft === '1';
    const wasDraft = Number(cur.IsTemp) === 1;
    const isInformantRecord = userType === 15 || Number(cur.IsInformant) === 1;
    const submissionError = validateSubmissionFields(b, {
      isDraft,
      isInformant: isInformantRecord,
      compTypeName: compTypeRow[0]?.CompTypeName || '',
    });
    if (submissionError) return res.status(400).json({ error: submissionError });
    if (!isDraft && !isInformantRecord) {
      if (!b.briefAttachment && !String(b.briefStatement || '').trim()) {
        return res.status(400).json({ error: 'Please upload Particulars of Allegations or enter a remark' });
      }
    }

    // Only the complainant who filed it (or a DD / admin) may edit. The complaint
    // must be a draft, awaiting rectification (Status 3) or already re-submitted
    // (Status 4).
    const isOwner = String(cur.UserID) === String(userId);
    const isAdmin = [1, 4].includes(userType);
    if (!isOwner && !isAdmin) {
      return res.status(403).json({ error: 'You are not authorised to edit this complaint' });
    }
    if (!isAdmin && !wasDraft && ![3, 4].includes(Number(cur.StatusID))) {
      return res.status(400).json({ error: 'Only defect-returned complaints can be edited' });
    }
    if (!isAdmin && Number(cur.StatusID) === 3) {
      try {
        const pendingDefect = await query(
          `SELECT TOP 1 CompStatusID FROM tbl_ComplaintStatus
           WHERE CompaintID=@id AND StatusID=3 ORDER BY CompStatusID DESC`,
          { id }
        );
        if (pendingDefect.length) {
          const pending = await query(
            `SELECT TOP 1 ComplaintDefectID FROM tbl_ComplaintDefect
             WHERE CompID=@id AND CompStatusID=@csid
               AND (ResponseRemark IS NULL OR LTRIM(RTRIM(ResponseRemark))='')
               AND (ResponseAttachment IS NULL OR LTRIM(RTRIM(ResponseAttachment))='')`,
            { id, csid: Number(pendingDefect[0].CompStatusID) }
          );
          if (pending.length) {
            return res.status(400).json({
              error: 'Please respond to every defect before resubmitting the complaint.',
            });
          }
        }
      } catch (defectErr) {
        console.error('pending defect check error:', defectErr.message);
      }
    }

    // Resolve respondent region from state (matches POST behaviour)
    let resRegion = b.resRegion || null;
    if (b.resStateId && !resRegion) {
      try {
        const rr = await query('SELECT Region FROM tbl_StateMaster WHERE StateID=@sid', { sid: b.resStateId });
        if (rr.length) resRegion = rr[0].Region;
      } catch (_) {}
    }
    let complainantRegion = b.complainantRegion || cur.Region || null;
    if (b.stateId && !complainantRegion) {
      try {
        const regionRow = await query('SELECT Region FROM tbl_StateMaster WHERE StateID=@sid', { sid: b.stateId });
        if (regionRow.length) complainantRegion = regionRow[0].Region;
      } catch (_) {}
    }
    const professionalPlaces = await resolveProfessionalPlaceNames(b, cur);

    let ownerUserId = Number(cur.UserID);
    let complainantLogin = null;
    if (userType === 14 && wasDraft && !isDraft) {
      if (!String(b.name || '').trim() || !String(b.email || '').trim()) {
        return res.status(400).json({ error: 'Complainant name and email are required to create the complainant login' });
      }
      if (String(b.email).trim().length > 50) {
        return res.status(400).json({ error: 'Complainant email must be 50 characters or fewer' });
      }
      complainantLogin = await ensureComplainantUserForSubSO({
        name: b.name,
        email: b.email,
        mobile: b.mobile,
        countryCode: b.countryCode,
        address: b.address,
        area: b.area,
        landmark: b.landmark,
        stateId: b.stateId,
        cityId: b.cityId,
        pincode: b.pincode,
        stdCode: b.stdCode,
        landlineNo: b.landlineNo,
        membershipNo: b.compMembershipNo,
        region: complainantRegion,
      });
      if (!complainantLogin || !complainantLogin.user) {
        return res.status(400).json({ error: 'Unable to create the complainant login' });
      }
      ownerUserId = Number(complainantLogin.user.UserID);
      if (complainantLogin.created) {
        try {
          complainantLogin.otpEmailSent = await sendOTPEmail(b.email, complainantLogin.otp);
        } catch (mailErr) {
          complainantLogin.otpEmailSent = false;
          console.warn('complainant OTP email failed:', mailErr.message);
        }
      }
    }

    await executeNonQuery(
      `UPDATE tbl_NewComplaint SET
         UserID=@ownerUserId,
         CompType=@compType, Name=@name, EmailID=@email, CountryCode=@countryCode,
         MobileNo=@mobile, STDCode=@stdCode, LandlineNo=@landlineNo,
         Address=@address, Area=@area, Landmark=@landmark, AadharNo=@aadharNo,
         CompMembershipNo=@compMembershipNo,
         AadharPhoto=@aadharPhoto, ComplaintantSignature=@signature, SignedFormICopy=@signedFormICopy, IdentityType=@identityType,
         ResName=@resName, ResRegistrationNo=@resReg, ResCountryCode=@resCountry,
         ResMobileNo=@resMobile, ResSTDCode=@resStd, ResLandlineNo=@resLandline,
         ResProfAddress=@resProfAddr, ResCommAddress=@resCommAddr, ResEmailID=@resEmail,
         BriefStatement=@brief, BriefAttachment=@briefAttach,
         ParticularMisconduct=@misconduct, MisconductAttachment=@misconductAttach,
         PaymentMode=@paymentMode, PaymentDate=@paymentDate, TransRefNo=@transRef,
         GSTINNo=@gstIn, InstrumentNo=@instrumentNo, InstrumentDate=@instrumentDate,
         TaxableAmount=@taxable, TaxRate=@taxRate, PaymentDetails=@paymentDetails,
         StateID=@stateId, CityID=@cityId, PinCode=@pincode, Region=@region,
         RStateName=@rStateName, RCityName=@rCityName, RStateID=@rStateId, RCityID=@rCityId,
         RRegion=@rRegion, RComRegion=@rComRegion,
         Salutation=@salutation, RelationName=@relationName,
         RegulatorName=@regulatorName, RegulatorDesignation=@regulatorDesignation,
         RegulatorID=@regulatorId, RegulatorAttachment=@regulatorAttach, PersonName=@personName,
         IsFirm=@isFirm, NameofFirm=@nameOfFirm, FirmNo=@firmNo,
         FirmProfAddress=@firmProfAddr, FirmCommAddress=@firmCommAddr,
         FirmProfStateID=@firmProfStateId, FirmProfCityID=@firmProfCityId,
         FormType=@formType,
         InvestigatingReport=@investReport, IsInvestigatingReportAvailable=@isInvestReport,
         GSTType=@gstType, IsAnswerable=@isAnswerable, Declaration=@declaration, IsAudioVideo=@isAudioVideo,
         EntityMisconduct=@entityMisconduct, isChkSameAddress=@isChkSameAddress,
         NatureOfAllegation=@nature, NatureDatails=@natureDetails,
         VerificationDate=@verificationDate, VerificationTime=@verificationTime, VerificationPlace=@verificationPlace,
         EntryDate=GETDATE()
       WHERE CompID=@id`,
      {
        id,
        ownerUserId,
        compType: b.compTypeId || cur.CompType || null,
        name: b.name || cur.Name || null,
        email: b.email || cur.EmailID || null,
        countryCode: b.countryCode || cur.CountryCode || '91',
        mobile: b.mobile || cur.MobileNo || null,
        stdCode: b.stdCode ?? cur.STDCode ?? null,
        landlineNo: b.landlineNo ?? cur.LandlineNo ?? null,
        address: b.address ?? cur.Address ?? null,
        area: b.area ?? cur.Area ?? null,
        landmark: b.landmark ?? cur.Landmark ?? null,
        aadharNo: b.aadharNo ?? cur.AadharNo ?? null,
        compMembershipNo: b.compMembershipNo ?? cur.CompMembershipNo ?? null,
        aadharPhoto: b.aadharPhoto ?? cur.AadharPhoto ?? null,
        signature: b.complaintantSignature ?? cur.ComplaintantSignature ?? null,
        signedFormICopy: b.signedFormICopy ?? cur.SignedFormICopy ?? null,
        identityType: b.identityType ?? cur.IdentityType ?? null,
        resName: b.resName ?? cur.ResName ?? null,
        resReg: b.isFirm ? null : b.resRegistrationNo || cur.ResRegistrationNo || null,
        resCountry: b.resCountryCode || cur.ResCountryCode || '91',
        resMobile: b.resMobile ?? cur.ResMobileNo ?? null,
        resStd: b.resStdCode ?? cur.ResSTDCode ?? null,
        resLandline: b.resLandlineNo ?? cur.ResLandlineNo ?? null,
        resProfAddr: b.resProfessionalAddress ?? cur.ResProfAddress ?? null,
        resCommAddr: b.resCommunicationAddress ?? cur.ResCommAddress ?? null,
        resEmail: b.resEmail ?? cur.ResEmailID ?? null,
        brief: b.briefStatement ?? cur.BriefStatement ?? null,
        briefAttach: b.briefAttachment ?? cur.BriefAttachment ?? null,
        misconduct: b.particularMisconduct ?? cur.ParticularMisconduct ?? null,
        misconductAttach: b.misconductAttachment ?? cur.MisconductAttachment ?? null,
        paymentMode: b.paymentMode ?? cur.PaymentMode ?? null,
        paymentDate: b.paymentDate ?? cur.PaymentDate ?? null,
        transRef: b.transRefNo ?? cur.TransRefNo ?? null,
        gstIn: b.gstinNo ?? cur.GSTINNo ?? null,
        instrumentNo: b.instrumentNo ?? cur.InstrumentNo ?? null,
        instrumentDate: b.instrumentDate ?? cur.InstrumentDate ?? null,
        taxable: isGov ? 0 : b.taxableAmount ?? cur.TaxableAmount ?? null,
        taxRate: isGov ? 0 : b.taxRate ?? cur.TaxRate ?? null,
        paymentDetails: b.paymentDetails ?? cur.PaymentDetails ?? null,
        stateId: b.stateId ?? cur.StateID ?? null,
        cityId: b.cityId ?? cur.CityID ?? null,
        pincode: b.pincode ?? cur.Pincode ?? null,
        region: complainantRegion || cur.Region || null,
        rStateName: professionalPlaces.stateName,
        rCityName: professionalPlaces.cityName,
        rStateId: b.resStateId ?? cur.RStateID ?? null,
        rCityId: b.resCityId ?? cur.RCityID ?? null,
        rRegion: resRegion || cur.RRegion || null,
        rComRegion: b.resComRegion ?? cur.RComRegion ?? null,
        salutation: b.salutation ?? cur.Salutation ?? null,
        relationName: b.relationName ?? cur.RelationName ?? null,
        regulatorName: b.regulatorName ?? cur.RegulatorName ?? null,
        regulatorDesignation: b.regulatorDesignation ?? cur.RegulatorDesignation ?? null,
        regulatorId: b.regulatorId ?? cur.RegulatorID ?? null,
        regulatorAttach: b.regulatorAttachment ?? cur.RegulatorAttachment ?? null,
        personName: b.personName ?? cur.PersonName ?? null,
        isFirm: b.isFirm ? 1 : Number(cur.IsFirm) || 0,
        nameOfFirm: b.nameOfFirm ?? cur.NameofFirm ?? null,
        firmNo: b.firmNo ?? cur.FirmNo ?? null,
        firmProfAddr: b.firmProfAddress ?? cur.FirmProfAddress ?? null,
        firmCommAddr: b.firmCommAddress ?? cur.FirmCommAddress ?? null,
        firmProfStateId: b.firmProfStateId ?? cur.FirmProfStateID ?? null,
        firmProfCityId: b.firmProfCityId ?? cur.FirmProfCityID ?? null,
        formType: b.formType ?? cur.FormType ?? null,
        investReport: b.investigatingReport ?? cur.InvestigatingReport ?? null,
        isInvestReport: b.isInvestigatingReportAvailable
          ? Number(b.isInvestigatingReportAvailable)
          : Number(cur.IsInvestigatingReportAvailable) || 0,
        gstType: b.gstType ?? cur.GSTType ?? null,
        isAnswerable: b.isAnswerable ?? cur.IsAnswerable ?? 0,
        declaration: b.declaration ? 1 : Number(cur.Declaration) || 0,
        isAudioVideo: b.audioVideo && b.audioVideo.length ? '1' : b.isAudioVideo ?? cur.IsAudioVideo ?? 0,
        entityMisconduct: b.entityMisconduct ?? cur.EntityMisconduct ?? null,
        isChkSameAddress: b.isChkSameAddress ? 1 : Number(cur.isChkSameAddress) || 0,
        nature: b.natureOfAllegation ?? cur.NatureOfAllegation ?? null,
        natureDetails: b.natureDetails ?? b.natureOfAllegation ?? cur.NatureDatails ?? null,
        verificationDate: b.verificationDate || cur.VerificationDate || null,
        verificationTime: b.verificationTime || cur.VerificationTime || null,
        verificationPlace: b.verificationPlace || cur.VerificationPlace || null,
      }
    );

    const updatedRow = await query('SELECT * FROM tbl_NewComplaint WHERE CompID=@id', { id });
    const changes = diffRows(cur, updatedRow[0] || {}, ['EntryDate']);

    // ----- Replace nested child records (documents, facts, schedules, answerable, AV) -----
    await executeNonQuery('DELETE FROM tbl_ComplaintDocument WHERE CompID=@id', { id });
    await executeNonQuery('DELETE FROM tbl_FactPersons WHERE CompID=@id', { id });
    await executeNonQuery('DELETE FROM tbl_ScheduleList WHERE CompID=@id', { id });
    await executeNonQuery('DELETE FROM tbl_AnswerableMember WHERE CompID=@id', { id });

    if (Array.isArray(b.documents)) {
      for (const doc of b.documents) {
        await executeNonQuery(
          `INSERT INTO tbl_ComplaintDocument (CompID, DocumentID, DocURL, EntryDate)
           VALUES (@compId, @docId, @docUrl, GETDATE())`,
          { compId: id, docId: doc.documentId || doc.name || null, docUrl: doc.docUrl || doc.path || null }
        );
      }
    }
    const digitalEvidenceCert = String(b.digitalEvidenceCert || '').trim();
    if (digitalEvidenceCert) {
      await executeNonQuery(
        `INSERT INTO tbl_ComplaintDocument (CompID, DocumentID, DocURL, EntryDate)
         VALUES (@compId, @docId, @docUrl, GETDATE())`,
        { compId: id, docId: 'Digital Evidence Certificate', docUrl: digitalEvidenceCert }
      );
    }
    if (Array.isArray(b.factPersons)) {
      for (const p of b.factPersons) {
        await executeNonQuery(
          `INSERT INTO tbl_FactPersons (CompID, PersonName, PersonMobile, PersonEmail, UserID)
           VALUES (@compId, @name, @mobile, @email, @userId)`,
          { compId: id, name: p.personName || null, mobile: p.personMobile || null, email: p.personEmail || null, userId }
        );
      }
    }
    if (Array.isArray(b.schedules)) {
      for (const s of b.schedules) {
        await executeNonQuery(
          `INSERT INTO tbl_ScheduleList (CompID, Schedule, PartNo, ItemNo, MisconductDate, MisconductDateTo, MisconDate, UserID)
           VALUES (@compId, @schedule, @partNo, @itemNo, @misconDate, @misconDateTo, @misconDate, @userId)`,
          {
            compId: id,
            schedule: s.schedule ?? null,
            partNo: s.partNo ?? null,
            itemNo: s.itemNo ?? null,
            misconDate: s.misconductDate || s.misconductDateFrom || null,
            misconDateTo: s.misconductDateTo || null,
            userId,
          }
        );
      }
    }
    if (Array.isArray(b.answerableMembers)) {
      for (const m of b.answerableMembers) {
        await executeNonQuery(
          `INSERT INTO tbl_AnswerableMember
            (CompID, MemName, MemRegistrationNo, MemCountryCode, MemMobileNo, MemSTDCode, MemLandlineNo,
             MemProAddress, MemCommAddress, MemStateName, MemCityName, MemCommStateID, MemCommCityID,
             MemProRegion, MemCommRegion, MemEmailID, FirmNo, UserID)
           VALUES
            (@compId, @name, @regNo, @countryCode, @mobile, @stdCode, @landline,
             @proAddr, @commAddr, @stateName, @cityName, @commStateId, @commCityId,
             @proRegion, @commRegion, @email, @firmNo, @userId)`,
          {
            compId: id,
            name: m.memName ?? null,
            regNo: m.memRegistrationNo ?? null,
            countryCode: m.memCountryCode ?? null,
            mobile: m.memMobileNo ?? null,
            stdCode: m.memSTDCode ?? null,
            landline: m.memLandlineNo ?? null,
            proAddr: m.memProAddress ?? null,
            commAddr: m.memCommAddress ?? null,
            stateName: m.memProState ?? null,
            cityName: m.memProCity ?? null,
            commStateId: m.memCommStateId ?? null,
            commCityId: m.memCommCityId ?? null,
            proRegion: m.memProRegion ?? null,
            commRegion: m.memCommRegion ?? null,
            email: m.memEmailID ?? null,
            firmNo: m.firmNo ?? null,
            userId,
          }
        );
      }

      // Answerable members get their own login accounts (firm respondents).
      await ensureAnswerableUsersForComplaint(id);
    }

    if (Array.isArray(b.audioVideo)) {
      await executeNonQuery('DELETE FROM tbl_AudioVideoAttachment WHERE ComplaintID=@id', { id });
      for (const av of b.audioVideo) {
        await executeNonQuery(
          `INSERT INTO tbl_AudioVideoAttachment (ComplaintID, Attachment, EntryDate, UserID)
           VALUES (@compId, @attachment, GETDATE(), @userId)`,
          { compId: id, attachment: av.attachment || av.path || null, userId }
        );
      }
    }

    const isFirmComplaint = b.isFirm === true || b.isFirm === 1 || b.isFirm === '1' || Number(cur.IsFirm) === 1;
    if (!isDraft && isFirmComplaint) {
      try {
        await ensureRespondentUserForComplaint(id);
      } catch (loginErr) {
        console.error('firm login creation failed:', loginErr);
      }
    }

    // ----- Status transitions -----


    // Preview save: keep the record as a draft. Do not change the status and do
    // not assign it to an SO - that only happens on an actual submit. If the
    // complaint was already submitted, just save the edits and leave it as is.
    if (isDraft) {
      if (wasDraft) {
        await executeNonQuery('UPDATE tbl_NewComplaint SET IsTemp=1 WHERE CompID=@id', { id });
      }
      await writeAudit(req, {
        compId: id,
        compNo: cur.CompNo,
        action: 'COMPLAINT_DRAFT_SAVED',
        entity: 'COMPLAINT',
        entityId: id,
        oldValues: { ...changes.oldValues, StatusID: Number(cur.StatusID), IsTemp: Number(cur.IsTemp) },
        newValues: {
          ...changes.newValues,
          StatusID: Number(cur.StatusID),
          IsTemp: wasDraft ? 1 : Number(cur.IsTemp) || 0,
          ChangedFields: changes.changed,
        },
        details: 'Complaint draft saved.',
      });
      return res.json({
        message: 'Draft saved',
        CompID: id,
        CompNo: cur.CompNo,
        StatusID: Number(cur.StatusID),
        IsTemp: wasDraft ? 1 : Number(cur.IsTemp) || 0,
      });
    }

    // Submitting a draft for the first time.
    if (wasDraft && !isDraft) {
      const fixedSO = await resolveFixedSO();
      const isOfflineDraft = userType === 14;
      if (isInformantRecord) {
        const infoYear = cur.Year || new Date().getFullYear();
        const infoCompNo = cur.ComplaintNo != null && String(cur.ComplaintNo).trim() !== ''
          ? `PPR/${String(cur.ComplaintNo).padStart(2, '0')}/${infoYear}`
          : cur.CompNo;
        await executeNonQuery('UPDATE tbl_NewComplaint SET IsTemp=0, CompNo=@compNo WHERE CompID=@id', { id, compNo: infoCompNo });
        await executeNonQuery(
          `INSERT INTO tbl_ComplaintStatus (CompaintID, StatusID, UserID, StatusDate, Remarks)
           VALUES (@id, @infoStatus, @userId, GETDATE(), 'Information submitted by Info Sub SO')`,
          { id, userId, infoStatus: INFORMATION_SUBMITTED_STATUS }
        );
        const fixedInfoSO = await resolveFixedInfoSO();
        if (fixedInfoSO) {
          await executeNonQuery(
            `INSERT INTO tbl_ComplaintStatus (CompaintID, StatusID, UserID, UserToID, StatusDate, Remarks)
             VALUES (@id, @infoStatus, @userId, @userToId, GETDATE(), 'Forwarded to the Info SO for scrutiny')`,
            { id, userId, infoStatus: INFORMATION_UNDER_SCRUTINY_STATUS, userToId: fixedInfoSO }
          );
          await executeNonQuery('UPDATE tbl_NewComplaint SET StatusID=@infoStatus WHERE CompID=@id', {
            id,
            infoStatus: INFORMATION_UNDER_SCRUTINY_STATUS,
          });
        } else {
          await executeNonQuery('UPDATE tbl_NewComplaint SET StatusID=@infoStatus WHERE CompID=@id', {
            id,
            infoStatus: INFORMATION_SUBMITTED_STATUS,
          });
        }
        await writeAudit(req, {
          compId: id,
          compNo: infoCompNo,
          action: 'INFORMATION_CREATED',
          entity: 'COMPLAINT',
          entityId: id,
          oldValues: { StatusID: Number(cur.StatusID), IsTemp: 1 },
          newValues: {
            StatusID: fixedInfoSO ? INFORMATION_UNDER_SCRUTINY_STATUS : INFORMATION_SUBMITTED_STATUS,
            IsTemp: 0,
            AssignedTo: fixedInfoSO,
          },
          details: 'Information draft submitted by Info Sub SO.',
        });
        return res.json({
          message: 'Information submitted successfully',
          CompID: id,
          CompNo: infoCompNo,
          StatusID: fixedInfoSO ? INFORMATION_UNDER_SCRUTINY_STATUS : INFORMATION_SUBMITTED_STATUS,
          IsTemp: 0,
        });
      }
      if (isOfflineDraft) {
        const offYear = cur.Year || new Date().getFullYear();
        const offCompNo = cur.ComplaintNo != null && String(cur.ComplaintNo).trim() !== ''
          ? `PR/${String(cur.ComplaintNo).padStart(3, '0')}/${offYear}`
          : cur.CompNo;
        await executeNonQuery('UPDATE tbl_NewComplaint SET IsTemp=0, CompNo=@compNo WHERE CompID=@id', { id, compNo: offCompNo });
        await executeNonQuery(
          `INSERT INTO tbl_ComplaintStatus (CompaintID, StatusID, UserID, StatusDate, Remarks)
           VALUES (@id, 134, @userId, GETDATE(), 'Offline complaint submitted by Sub SO')`,
          { id, userId }
        );
        if (fixedSO) {
          await executeNonQuery(
            `INSERT INTO tbl_ComplaintStatus (CompaintID, StatusID, UserID, UserToID, StatusDate, Remarks)
             VALUES (@id, 2, @userId, @userToId, GETDATE(), 'Forwarded to the SO for scrutiny (offline complaint submitted by Sub SO)')`,
            { id, userId, userToId: fixedSO }
          );
          await executeNonQuery('UPDATE tbl_NewComplaint SET StatusID=2 WHERE CompID=@id', { id });
        } else {
          await executeNonQuery('UPDATE tbl_NewComplaint SET StatusID=134 WHERE CompID=@id', { id });
        }
        await writeAudit(req, {
          compId: id,
          compNo: offCompNo,
          action: 'OFFLINE_COMPLAINT_CREATED',
          entity: 'COMPLAINT',
          entityId: id,
          oldValues: { StatusID: Number(cur.StatusID), IsTemp: 1 },
          newValues: { StatusID: fixedSO ? 2 : 134, IsTemp: 0, AssignedTo: fixedSO },
          details: 'Offline complaint draft submitted and forwarded to the SO.',
        });
        return res.json({
          message: 'Offline complaint submitted successfully',
          CompID: id,
          CompNo: offCompNo,
          StatusID: fixedSO ? 2 : 134,
          IsTemp: 0,
          ComplainantUserID: ownerUserId,
          ComplainantLoginCreated: !!(complainantLogin && complainantLogin.created),
          ComplainantOtpEmailSent: !!(complainantLogin && complainantLogin.otpEmailSent),
          ComplainantEmail: b.email || null,
        });
      }

      const year = cur.Year || new Date().getFullYear();
      const padded = String(cur.ComplaintNo || '').padStart(3, '0');
      const tempCompNo = `TEMP/${padded}/${year}`;
      let hardCopyEmailSent = false;
      try {
        const mail = hardCopyPendingEmail({
          name: b.name || cur.Name,
          compNo: tempCompNo,
          compId: id,
        });
        hardCopyEmailSent = await sendMail(b.email || cur.EmailID, mail.subject, mail.html);
      } catch (mailErr) {
        console.warn('hard copy pending email failed:', mailErr.message);
      }
      await executeNonQuery(
        `UPDATE tbl_NewComplaint SET IsTemp=0, StatusID=@pendingStatus, CompNo=@compNo WHERE CompID=@id`,
        { id, pendingStatus: HARD_COPY_PENDING_STATUS, compNo: tempCompNo }
      );
      await executeNonQuery(
        `INSERT INTO tbl_ComplaintStatus (CompaintID, StatusID, UserID, UserToID, StatusDate, Remarks)
         VALUES (@id, @pendingStatus, @userId, @userToId, GETDATE(), 'Complaint submitted online - awaiting hard copy')`,
        { id, pendingStatus: HARD_COPY_PENDING_STATUS, userId, userToId: fixedSO }
      );
      await writeAudit(req, {
        compId: id,
        compNo: tempCompNo,
        action: 'COMPLAINT_SUBMITTED',
        entity: 'COMPLAINT',
        entityId: id,
        oldValues: { StatusID: Number(cur.StatusID), IsTemp: 1, CompNo: cur.CompNo },
        newValues: { StatusID: HARD_COPY_PENDING_STATUS, IsTemp: 0, CompNo: tempCompNo, AssignedTo: fixedSO },
        details: 'Draft complaint submitted online; awaiting hard copy.',
      });
      return res.json({
        message: 'Complaint submitted successfully. Awaiting hard copy.',
        CompID: id,
        CompNo: tempCompNo,
        StatusID: HARD_COPY_PENDING_STATUS,
        IsTemp: 0,
        HardCopyPending: true,
        HardCopyEmailSent: hardCopyEmailSent,
      });
    }

    // ----- Move back to the SO for re-scrutiny (Status 4) -----
    await executeNonQuery('UPDATE tbl_NewComplaint SET StatusID=4 WHERE CompID=@id', { id });

    // Route back to the same SO who flagged the defect (latest Status-3 record)
    const soRow = await query(
      `SELECT TOP 1 UserID FROM tbl_ComplaintStatus
       WHERE CompaintID=@id AND StatusID=3 ORDER BY CompStatusID DESC`,
      { id }
    );
    const soUserId = soRow.length ? soRow[0].UserID : null;

    await executeNonQuery(
      `INSERT INTO tbl_ComplaintStatus (CompaintID, StatusID, UserID, UserToID, StatusDate, Remarks)
       VALUES (@id, 4, @userId, @userToId, GETDATE(), 'Complaint Modified')`,
      { id, userId, userToId: soUserId }
    );

    await writeAudit(req, {
      compId: id,
      compNo: cur.CompNo,
      action: 'COMPLAINT_MODIFIED',
      entity: 'COMPLAINT',
      entityId: id,
      oldValues: { ...changes.oldValues, StatusID: Number(cur.StatusID) },
      newValues: {
        ...changes.newValues,
        StatusID: 4,
        AssignedTo: soUserId,
        ChangedFields: changes.changed,
      },
      details: 'Defect-returned complaint modified and resubmitted to the SO.',
    });

    res.json({ message: 'Complaint updated and resubmitted successfully', StatusID: 4 });
  } catch (e) {
    console.error('update complaint error:', e);
    res.status(500).json({ error: 'Server error' });
  }
});

/**
 * PUT /api/complaints/:id/scrutiny
 * Save SO scrutiny details: Entity involved,
 * Nature of allegation, and the full 19-point Scrutiny Sheet (JSON).
 * Mirrors ASPX btnMisconductAlleged_Click + btnSaveNatureOfAllegation_Click
 * (both write to tbl_NewComplaint). Only the fields provided are updated, so a
 * sheet-only save does not wipe previously entered scrutiny details.
 * Body: { entityMisconduct?, natureOfAllegation?, natureDetails?, scrutinySheet?,
 *         isAudioVideo?, audioVideo?, digitalEvidenceCert? }
 */
router.put('/:id/scrutiny', async (req, res) => {
  try {
    const id = req.params.id;
    const entityMisconduct = (req.body.entityMisconduct || '').trim();
    const hasEntityField = Object.prototype.hasOwnProperty.call(req.body, 'entityMisconduct');
    const natureOfAllegation = (req.body.natureOfAllegation || '').trim();
    const natureDetails = (req.body.natureDetails || '').trim();
    const scrutinySheet =
      req.body.scrutinySheet !== undefined && req.body.scrutinySheet !== null
        ? JSON.stringify(req.body.scrutinySheet)
        : null;
    const sheetValues = req.body.scrutinySheet && typeof req.body.scrutinySheet === 'object'
      ? req.body.scrutinySheet
      : null;
    if (sheetValues && String(sheetValues.hasEntity || '0') === '1' && !entityMisconduct) {
      return res.status(400).json({ error: 'Please enter Entity involved' });
    }
    const audioVideo = Array.isArray(req.body.audioVideo) ? req.body.audioVideo : null;
    const digitalEvidenceCert =
      req.body.digitalEvidenceCert !== undefined && req.body.digitalEvidenceCert !== null
        ? String(req.body.digitalEvidenceCert).trim()
        : null;

    const beforeScrutiny = await query(
      'SELECT CompNo, EntityMisconduct, NatureOfAllegation, NatureDatails FROM tbl_NewComplaint WHERE CompID=@id',
      { id }
    );

    const sets = [];
    const p = { id };
    if (hasEntityField) {
      sets.push('EntityMisconduct=@entity');
      p.entity = entityMisconduct;
    }
    if (natureOfAllegation) {
      sets.push('NatureOfAllegation=@nature');
      p.nature = natureOfAllegation;
    }
    if (natureDetails) {
      sets.push('NatureDatails=@natureDetails');
      p.natureDetails = natureDetails;
    }
    if (audioVideo !== null || req.body.isAudioVideo !== undefined) {
      const hasAudio = (audioVideo && audioVideo.length > 0) || Number(req.body.isAudioVideo) === 1;
      sets.push('IsAudioVideo=@isAudioVideo');
      p.isAudioVideo = hasAudio ? '1' : '0';
    }
    if (scrutinySheet !== null) {
      sets.push('ScrutinySheet=@sheet');
      p.sheet = scrutinySheet;
    }
    if (!sets.length) {
      return res.status(400).json({ error: 'Nothing to save' });
    }
    await executeNonQuery(
      `UPDATE tbl_NewComplaint SET ${sets.join(', ')} WHERE CompID=@id`,
      p
    );

    if (audioVideo !== null) {
      await executeNonQuery('DELETE FROM tbl_AudioVideoAttachment WHERE ComplaintID=@id', { id });
      for (const av of audioVideo) {
        const attachment = av.attachment || av.path || null;
        if (!attachment) continue;
        await executeNonQuery(
          `INSERT INTO tbl_AudioVideoAttachment (ComplaintID, Attachment, EntryDate, UserID)
           VALUES (@compId, @attachment, GETDATE(), @userId)`,
          { compId: id, attachment, userId: req.user?.UserID || null }
        );
      }
    }

    if (digitalEvidenceCert !== null) {
      await executeNonQuery(
        `DELETE FROM tbl_ComplaintDocument WHERE CompID=@id AND DocumentID=@docId`,
        { id, docId: 'Digital Evidence Certificate' }
      );
      if (digitalEvidenceCert) {
        await executeNonQuery(
          `INSERT INTO tbl_ComplaintDocument (CompID, DocumentID, DocURL, EntryDate)
           VALUES (@id, @docId, @docUrl, GETDATE())`,
          { id, docId: 'Digital Evidence Certificate', docUrl: digitalEvidenceCert }
        );
      }
    }

    const beforeS = beforeScrutiny[0] || {};
    await writeAudit(req, {
      compId: id,
      compNo: beforeS.CompNo,
      action: 'SCRUTINY_SAVED',
      entity: 'COMPLAINT',
      entityId: id,
      oldValues: {
        EntityMisconduct: beforeS.EntityMisconduct ?? null,
        NatureOfAllegation: beforeS.NatureOfAllegation ?? null,
        NatureDatails: beforeS.NatureDatails ?? null,
      },
      newValues: {
        EntityMisconduct: entityMisconduct || beforeS.EntityMisconduct || null,
        NatureOfAllegation: natureOfAllegation || beforeS.NatureOfAllegation || null,
        NatureDatails: natureDetails || beforeS.NatureDatails || null,
        ScrutinySheetUpdated: scrutinySheet !== null,
        IsAudioVideo: audioVideo !== null ? (audioVideo.length > 0 ? '1' : '0') : undefined,
        AudioVideoCount: audioVideo !== null ? audioVideo.length : undefined,
        DigitalEvidenceCertificate: digitalEvidenceCert || undefined,
      },
      details: 'SO scrutiny details saved.',
    });
    res.json({ message: 'Scrutiny details saved' });
  } catch (e) {
    console.error('save scrutiny error:', e);
    res.status(500).json({ error: 'Server error' });
  }
});

/**
 * POST /api/complaints/:id/defects/respond
 * The complainant responds to every defect flagged by the SO. Each response can
 * carry a document and/or a remark. The complaint returns to the SO only after
 * every defect of the latest defect cycle has been answered.
 * Body: { responses: [{ complaintDefectId, remark?, attachment? }] }
 */
router.post('/:id/defects/respond', async (req, res) => {
  try {
    const id = Number(req.params.id);
    const access = await getComplaintAccess(req, id);
    if (!access.allowed) return res.status(403).json({ error: access.reason || 'Not allowed' });
    if (await isInformantRecord(id)) {
      return res.status(400).json({ error: 'Information records do not have a defect cycle' });
    }
    if (!access.directComplainant) {
      return res.status(403).json({ error: 'Only the complainant can respond to these defects' });
    }
    const compRow = await query('SELECT CompNo FROM tbl_NewComplaint WHERE CompID=@id', { id });
    const compNo = compRow.length ? compRow[0].CompNo : id;

    const latestRow = await query(
      'SELECT TOP 1 CompStatusID, StatusID FROM tbl_ComplaintStatus WHERE CompaintID=@id ORDER BY CompStatusID DESC',
      { id }
    );
    if (!latestRow.length || Number(latestRow[0].StatusID) !== 3) {
      return res.status(400).json({ error: 'This complaint is not awaiting defect rectification' });
    }

    const lastDefectStatus = await query(
      `SELECT TOP 1 CompStatusID FROM tbl_ComplaintStatus
       WHERE CompaintID=@id AND StatusID=3 ORDER BY CompStatusID DESC`,
      { id }
    );
    const compStatusId = lastDefectStatus.length ? Number(lastDefectStatus[0].CompStatusID) : null;
    if (!compStatusId) return res.status(400).json({ error: 'No defect communication found' });

    const defects = await query(
      `SELECT * FROM tbl_ComplaintDefect
       WHERE CompID=@id AND CompStatusID=@csid ORDER BY ComplaintDefectID`,
      { id, csid: compStatusId }
    );
    if (!defects.length) return res.status(400).json({ error: 'No defects are pending for this complaint' });

    const bodyResponses = Array.isArray(req.body?.responses) ? req.body.responses : [];
    const invalidAttachment = bodyResponses.find((response) => {
      const value = String(response.attachment || '').replace(/\\/g, '/');
      return value && !/^DefectResponse\//i.test(value);
    });
    if (invalidAttachment) {
      return res.status(400).json({ error: 'The supporting document path is not valid.' });
    }
    const byId = new Map(bodyResponses.map((response) => [Number(response.complaintDefectId), response]));
    const submitted = [];
    const fieldUpdates = {};
    const allowedDefectColumns = new Set([
      'IsFirm', 'NameofFirm', 'FirmNo', 'ResName', 'ResRegistrationNo',
      'ResMobileNo', 'ResEmailID', 'ResCountryCode', 'ResSTDCode', 'ResLandlineNo',
      'ResProfAddress', 'ResCommAddress', 'RStateID', 'RCityID', 'RStateName', 'RCityName', 'RCityname', 'RRegion', 'RComRegion',
      'FirmProfStateID', 'FirmProfCityID', 'FirmProfAddress', 'FirmCommAddress',
      'Name', 'EmailID', 'MobileNo', 'CountryCode', 'STDCode', 'LandlineNo',
      'Address', 'Area', 'Landmark', 'Pincode', 'PinCode', 'StateID', 'CityID', 'Region',
      'ParticularMisconduct', 'BriefStatement', 'BriefAttachment', 'MisconductAttachment',
      'VerificationDate', 'VerificationTime', 'VerificationPlace', 'ComplaintantSignature',
      'AadharNo', 'AadharPhoto', 'IdentityType', 'CompMembershipNo',
      'RegulatorAttachment', 'PersonName',
    ]);

    // Load the current Form I values once. Every defect response is audited
    // individually with the "before" value of each field it overwrites (text or
    // document), so the previous value always survives in tbl_AuditTrail.
    const beforeRows = await query('SELECT * FROM tbl_NewComplaint WHERE CompID=@id', { id });
    const beforeRow = beforeRows[0] || {};
    const runningValues = { ...beforeRow };

    for (const defect of defects) {
      const response = byId.get(Number(defect.ComplaintDefectID)) || {};
      let remark = String(response.remark || defect.ResponseRemark || '').trim();
      const attachment = String(response.attachment || defect.ResponseAttachment || '').trim();
      const fieldValues = (response.fieldValues && typeof response.fieldValues === 'object' && !Array.isArray(response.fieldValues))
        ? response.fieldValues
        : null;
      const hasFieldValues = !!(fieldValues && Object.keys(fieldValues).length > 0);
      if (!remark && !attachment && !hasFieldValues) continue;
      if (!remark && !attachment && hasFieldValues) remark = 'Form I details updated.';
      await executeNonQuery(
        `UPDATE tbl_ComplaintDefect
         SET ResponseRemark=@remark,
             ResponseAttachment=@attachment,
             RespondedBy=@userId,
             RespondedDate=GETDATE()
         WHERE ComplaintDefectID=@cdid AND CompID=@id`,
        {
          remark: remark || null,
          attachment: attachment || null,
          userId: req.user.UserID,
          cdid: Number(defect.ComplaintDefectID),
          id,
        }
      );
      if (attachment) {
        const existingDoc = await query(
          'SELECT TOP 1 CompAttachID FROM tbl_ComplaintDocument WHERE CompID=@id AND DocURL=@docUrl',
          { id, docUrl: attachment }
        );
        if (!existingDoc.length) {
          await executeNonQuery(
            `INSERT INTO tbl_ComplaintDocument (CompID, DocumentID, DocURL, EntryDate)
             VALUES (@id, @docId, @docUrl, GETDATE())`,
            {
              id,
              docId: `Defect: ${String(defect.DefectText || '').slice(0, 42)}`,
              docUrl: attachment,
            }
          );
        }
      }
      submitted.push({
        code: defect.DefectCode,
        defect: defect.DefectText,
        remark,
        attachment,
        fieldValues: hasFieldValues ? fieldValues : undefined,
      });

      // Map the answer to the Form I field(s) the defect refers to, recording
      // the previous value of every field this response overwrites.
      const targets = getDefectTargets(defect.DefectCode);
      const oldFieldValues = {};
      const newFieldValues = {};
      if (targets) {
        if (hasFieldValues) {
          for (const [rawCol, rawVal] of Object.entries(fieldValues)) {
            let col = rawCol;
            if (col === 'ResProfessionalAddress') col = 'ResProfAddress';
            if (col === 'RCityname') col = 'RCityName';
            if (col === 'PinCode') col = 'Pincode';
            if (!allowedDefectColumns.has(col)) continue;
            let val = rawVal;
            if (col === 'IsFirm') val = (val === 1 || val === '1' || val === true || String(val).toLowerCase() === 'firm') ? 1 : 0;
            else if (val === undefined) val = null;
            else if (typeof val === 'string') val = val.trim() === '' ? null : val.trim();
            oldFieldValues[col] = runningValues[col] ?? null;
            newFieldValues[col] = val;
            fieldUpdates[col] = val;
            runningValues[col] = val;
          }
        } else {
          if (remark) (targets.texts || []).forEach((col) => {
            oldFieldValues[col] = runningValues[col] ?? null;
            newFieldValues[col] = remark;
            fieldUpdates[col] = remark;
            runningValues[col] = remark;
          });
          if (attachment) (targets.attachments || []).forEach((col) => {
            oldFieldValues[col] = runningValues[col] ?? null;
            newFieldValues[col] = attachment;
            fieldUpdates[col] = attachment;
            runningValues[col] = attachment;
          });
        }
      } else if (hasFieldValues) {
        for (const [rawCol, rawVal] of Object.entries(fieldValues)) {
          let col = rawCol;
          if (col === 'ResProfessionalAddress') col = 'ResProfAddress';
          if (col === 'RCityname') col = 'RCityName';
          if (col === 'PinCode') col = 'Pincode';
          if (!allowedDefectColumns.has(col)) continue;
          let val = rawVal;
          if (col === 'IsFirm') val = (val === 1 || val === '1' || val === true || String(val).toLowerCase() === 'firm') ? 1 : 0;
          else if (val === undefined) val = null;
          else if (typeof val === 'string') val = val.trim() === '' ? null : val.trim();
          oldFieldValues[col] = runningValues[col] ?? null;
          newFieldValues[col] = val;
          fieldUpdates[col] = val;
          runningValues[col] = val;
        }
      }

      // One audit row per defect response - mapped or not - so the defect code,
      // the value the complainant submitted and the previous Form I value (if
      // any) are all preserved in the database.
      await writeAudit(req, {
        compId: id,
        compNo,
        action: 'DEFECT_RESPONSE_RECORDED',
        entity: 'COMPLAINT_DEFECT',
        entityId: defect.ComplaintDefectID,
        oldValues: {
          DefectCode: defect.DefectCode,
          Defect: defect.DefectText,
          RelevantColumn: defect.RelevantColumn || null,
          ...oldFieldValues,
        },
        newValues: {
          remark: remark || null,
          attachment: attachment || null,
          ...newFieldValues,
        },
        details: (targets || hasFieldValues)
          ? `Defect ${defect.DefectCode} response recorded; Form I field(s) updated: ${Object.keys(newFieldValues).join(', ') || 'none'}.`
          : `Defect ${defect.DefectCode} response recorded (no Form I field mapped).`,
      });
    }

    const pendingRows = await query(
      `SELECT COUNT(*) AS Pending FROM tbl_ComplaintDefect
       WHERE CompID=@id AND CompStatusID=@csid
         AND RespondedDate IS NULL`,
      { id, csid: compStatusId }
    );
    const pending = Number(pendingRows[0]?.Pending || 0);
    if (submitted.length === 0 && pending > 0) {
      return res.status(400).json({ error: 'Please respond to at least one defect.' });
    }

    // Write the corrected values back onto Form I. History is preserved in the
    // audit trail; a failed write must not lose the saved defect responses.
    if (Object.keys(fieldUpdates).length) {
      try {
        const cols = Object.keys(fieldUpdates);
        const oldValues = {};
        const newValues = {};
        const updatedCols = [];
        for (const col of cols) {
          try {
            await executeNonQuery(`UPDATE tbl_NewComplaint SET ${col}=@value WHERE CompID=@id`, {
              id,
              value: fieldUpdates[col],
            });
            oldValues[col] = beforeRow[col] ?? null;
            newValues[col] = fieldUpdates[col];
            updatedCols.push(col);
          } catch (colErr) {
            console.error(`defect response field mapping failed for ${col}:`, colErr.message);
          }
        }
        if (updatedCols.length) {
          await writeAudit(req, {
            compId: id,
            compNo,
            action: 'DEFECT_RESPONSE_MAPPED',
            entity: 'COMPLAINT',
            entityId: id,
            oldValues,
            newValues,
            details: `Complainant's defect response written back to Form I field(s): ${updatedCols.join(', ')}.`,
          });
        }
      } catch (mapErr) {
        console.error('defect response field mapping error:', mapErr.message);
      }
    }

    if (pending > 0) {
      await writeAudit(req, {
        compId: id,
        compNo,
        action: 'DEFECT_RESPONSES_SUBMITTED',
        entity: 'COMPLAINT_DEFECT',
        entityId: compStatusId,
        oldValues: { StatusID: 3 },
        newValues: { StatusID: 3, Pending: pending, Responses: submitted },
        details: `Complainant submitted responses for ${submitted.length} defect(s); ${pending} still pending.`,
      });
      return res.json({
        message: 'Defect responses saved. Please respond to the remaining defects.',
        statusId: 3,
        allResponded: false,
        pending,
      });
    }

    const soRow = await query(
      `SELECT TOP 1 UserID FROM tbl_ComplaintStatus
       WHERE CompaintID=@id AND StatusID=3 ORDER BY CompStatusID DESC`,
      { id }
    );
    const soUserId = soRow.length ? Number(soRow[0].UserID) : null;
    await executeNonQuery('UPDATE tbl_NewComplaint SET StatusID=4 WHERE CompID=@id', { id });
    await executeNonQuery(
      `INSERT INTO tbl_ComplaintStatus (CompaintID, StatusID, UserID, UserToID, StatusDate, Remarks)
       VALUES (@id, 4, @userId, @userToId, GETDATE(), 'Defect rectification submitted by complainant')`,
      { id, userId: req.user.UserID, userToId: soUserId }
    );

    await writeAudit(req, {
      compId: id,
      compNo,
      action: 'DEFECT_RECTIFICATION_SUBMITTED',
      entity: 'COMPLAINT_DEFECT',
      entityId: compStatusId,
      oldValues: { StatusID: 3 },
      newValues: { StatusID: 4, Responses: submitted },
      details: 'Complainant responded to every defect; complaint returned to the SO for re-scrutiny.',
    });

    res.json({
      message: 'All defect responses submitted. The complaint has been returned to the SO.',
      statusId: 4,
      allResponded: true,
      pending: 0,
    });
  } catch (e) {
    console.error('defect response error:', e);
    res.status(500).json({ error: 'Server error' });
  }
});

/**
 * POST /api/complaints/:id/status
 * Change a complaint's status (audit trail insert).
 * Mirrors ASPX UpdateStatus() semantics.
 * Body: { statusId, remarks, userToId?, attachment?, commonField?, extensionTime?, decisionValue?, defects? }
 *   - extensionTime: days requested (persisted to tbl_ComplaintStatus.ExtensionTime)
 *   - decisionValue: e.g. "Case Closed - AFRA" -> also logged in tbl_ComplaintSubStatus
 *   - defects: array of catalogue codes when statusId is 3 (defect rectification)
 */
router.post('/:id/status', async (req, res) => {
  try {
    const id = req.params.id;
    let { statusId, remarks, userToId, attachment, commonField, extensionTime, decisionValue, clubbedWithCompId, clubRule, defects, customDefects } = req.body;
    const userId = req.user.UserID;

    const beforeRow = await query(
      'SELECT CompID, CompNo, IsInformant, StatusID, ClubbedWithCompID, ClubRule FROM tbl_NewComplaint WHERE CompID=@id',
      { id }
    );
    if (!beforeRow.length) return res.status(404).json({ error: 'Complaint not found' });
    const isInfoRecord = Number(beforeRow[0].IsInformant) === 1;
    const ut = Number(req.user.UserType);
    if (isInfoRecord) {
      if (![1, 16].includes(ut)) {
        return res.status(403).json({ error: 'Only Info SO can update an information record' });
      }
      if (INFORMATION_EXCLUDED_STATUSES.includes(Number(statusId))) {
        return res.status(400).json({ error: 'Rejoinder is not applicable to information records' });
      }
      // The Info SO takes every decision in the Information Portal. Never let
      // an information record be assigned to a Complaint Portal staff account.
      if (userToId === undefined || userToId === null || userToId === '') {
        userToId = userId;
      }
    } else if (INFORMATION_ROLES.includes(ut)) {
      return res.status(403).json({ error: 'Info users can only update information records' });
    }
    const compNo = beforeRow[0].CompNo;
    const oldStatusId = Number(beforeRow[0].StatusID);
    const oldClubbedWith = beforeRow[0].ClubbedWithCompID ?? null;
    const oldClubRule = beforeRow[0].ClubRule ?? null;

    const isAutoForward = Number(statusId) === 124;
    const effectiveStatusId = isAutoForward ? 5 : Number(statusId);
    let woUserId = null;
    let ddUserId = null;
    if (isAutoForward) {
      if (isInfoRecord) {
        // No Working Officer / Director Discipline in the Information Portal:
        // the recommendation goes straight back to the Info SO for approval.
        woUserId = Number(userId);
        ddUserId = Number(userId);
      } else {
        woUserId = await resolveFixedWO();
        ddUserId = await resolveFixedDD();
      }
    }

    // Rule 5(4): link / unlink the previous complaint the Director is acting on.
    // A complaint that is already clubbed or in closure cannot take another
    // complaint on board - in either direction, including Rule 5(4)(c) closure.
    if (clubbedWithCompId !== undefined) {
      const linkId = clubbedWithCompId === null || clubbedWithCompId === '' ? null : Number(clubbedWithCompId);
      if (linkId !== null) {
        if (linkId === Number(id)) {
          return res.status(400).json({ error: 'A complaint cannot be clubbed with itself' });
        }
        const self = await query('SELECT CompNo, IsInformant, StatusID, ClubbedWithCompID FROM tbl_NewComplaint WHERE CompID=@id', { id });
        if (!self.length) {
          return res.status(404).json({ error: 'Complaint not found' });
        }
        const selfLinked = self[0].ClubbedWithCompID ? Number(self[0].ClubbedWithCompID) : null;
        if (selfLinked && selfLinked !== linkId) {
          return res.status(400).json({
            error: `Complaint ${self[0].CompNo || id} is already clubbed with another complaint. No other complaint can be clubbed or closed with it.`,
          });
        }
        if (!selfLinked && CLUBBING_BLOCKED_STATUSES.includes(Number(self[0].StatusID))) {
          return res.status(400).json({
            error: `Complaint ${self[0].CompNo || id} is already clubbed/closed. No other complaint can be clubbed or closed with it.`,
          });
        }
        if (selfLinked !== linkId) {
          const selfClubbedAgainst = await query(
            'SELECT TOP 1 CompNo FROM tbl_NewComplaint WHERE ClubbedWithCompID=@id AND CompID<>@id AND (IsTemp IS NULL OR IsTemp=0)',
            { id }
          );
          if (selfClubbedAgainst.length) {
            return res.status(400).json({
              error: `Complaint ${self[0].CompNo || id} is already clubbed with ${selfClubbedAgainst[0].CompNo}. No other complaint can be clubbed or closed with it.`,
            });
          }
        }
        const target = await query('SELECT CompNo, IsInformant, StatusID, ClubbedWithCompID FROM tbl_NewComplaint WHERE CompID=@t', { t: linkId });
        if (!target.length) {
          return res.status(400).json({ error: 'The previous complaint could not be found' });
        }
        if (Number(self[0].IsInformant) !== Number(target[0].IsInformant)) {
          return res.status(400).json({ error: 'Information records can only be clubbed with other information records' });
        }
        if (target[0].ClubbedWithCompID) {
          return res.status(400).json({
            error: `Complaint ${target[0].CompNo} is already clubbed with another complaint. No other complaint can be clubbed or closed with it.`,
          });
        }
        const targetClubbedAgainst = await query(
          'SELECT TOP 1 CompNo FROM tbl_NewComplaint WHERE ClubbedWithCompID=@t AND CompID<>@id AND (IsTemp IS NULL OR IsTemp=0)',
          { t: linkId, id }
        );
        if (targetClubbedAgainst.length) {
          return res.status(400).json({
            error: `Complaint ${target[0].CompNo} is already clubbed with ${targetClubbedAgainst[0].CompNo}. No other complaint can be clubbed or closed with it.`,
          });
        }
        if (CLUBBING_BLOCKED_STATUSES.includes(Number(target[0].StatusID))) {
          return res.status(400).json({
            error: `Complaint ${target[0].CompNo} is already clubbed/closed. No other complaint can be clubbed or closed with it.`,
          });
        }
      }
      await executeNonQuery(
        'UPDATE tbl_NewComplaint SET ClubbedWithCompID=@c, ClubRule=@r WHERE CompID=@id',
        { c: linkId, r: clubRule || null, id }
      );
    }
    const ext = extensionTime != null && extensionTime !== '' ? Number(extensionTime) : null;

    let selectedDefects = [];
    let finalRemarks = remarks || null;
    if (Number(statusId) === 3) {
      const codes = [
        ...new Set(
          (Array.isArray(defects) ? defects : [])
            .map((code) => String(code || '').trim())
            .filter(Boolean)
        ),
      ];
      const otherDefects = normalizeCustomDefects(customDefects);
      if (codes.length === 0 && otherDefects.length === 0) {
        return res.status(400).json({ error: 'Please select at least one defect.' });
      }
      if (otherDefects.some((defect) => !FORM_I_COLUMNS.includes(defect.relevantColumn))) {
        return res.status(400).json({
          error: 'Please select a valid Form I column for the Other defect.',
        });
      }
      selectedDefects = codes.map((code) => findDefect(code));
      if (selectedDefects.some((defect) => !defect)) {
        return res.status(400).json({ error: 'One or more selected defects are not valid.' });
      }
      selectedDefects = [...selectedDefects, ...otherDefects];
      finalRemarks = String(remarks || '').trim()
        ? remarks
        : buildDefectCommunication(codes, otherDefects);
    }

    // No duplicate entries for the same status at the same level (mirrors the
    // ASPX UpdateStatus() guard). If the complaint is already parked at the
    // submitted status, only touch the latest entry instead of inserting a new
    // history row. This keeps link/unlink and re-submission functional without
    // accumulating duplicated rows.
    const latestRow = await query(
      'SELECT TOP 1 CompStatusID, StatusID FROM tbl_ComplaintStatus WHERE CompaintID=@id ORDER BY CompStatusID DESC',
      { id }
    );
    const alreadyParked = latestRow.length && Number(latestRow[0].StatusID) === effectiveStatusId;

    if (alreadyParked) {
      const parkedUserToId = isAutoForward ? ddUserId : (userToId || null);
      await executeNonQuery(
        `UPDATE tbl_ComplaintStatus
           SET UserToID=@userToId,
               Remarks=COALESCE(@remarks, Remarks),
               Attachment=COALESCE(@attachment, Attachment),
               CommonField=COALESCE(@commonField, CommonField),
               ExtensionTime=COALESCE(@extensionTime, ExtensionTime)
         WHERE CompStatusID=@csid`,
        {
          userToId: parkedUserToId,
          remarks: finalRemarks,
          attachment: attachment || null,
          commonField: commonField || null,
          extensionTime: ext,
          csid: Number(latestRow[0].CompStatusID),
        }
      );
      if (Number(statusId) === 3) {
        await saveComplaintDefects({
          compId: id,
          compStatusId: Number(latestRow[0].CompStatusID),
          defects: selectedDefects,
          userId,
        });
      }
      await writeAudit(req, {
        compId: id,
        compNo,
        action: isAutoForward ? 'WO_AUTO_APPROVAL_ALREADY_CURRENT' : 'STATUS_ALREADY_CURRENT',
        entity: 'COMPLAINT_STATUS',
        entityId: latestRow[0].CompStatusID,
        oldValues: { StatusID: oldStatusId },
        newValues: {
          StatusID: effectiveStatusId,
          UserToID: parkedUserToId,
          CommonField: commonField || null,
          Defects: selectedDefects.map((defect) => defect.code),
        },
        details: `Status already at ${effectiveStatusId}; latest history row updated.`,
      });
      res.json({
        message: isAutoForward
          ? 'Recommendation is already with the Director Discipline (auto-approved by the Working Officer).'
          : 'Status updated',
        updated: true,
      });
      return;
    }

    // Recommendation to the Working Officer (124) is auto-approved at the WO
    // level and forwarded straight to the Director Discipline (5). Both history
    // rows are written so the SO, WO and DD steps remain visible in the trail.
    let autoAttachment = null;
    let rejoinderMail = null;
    if (!isAutoForward && Number(statusId) === 22) {
      try {
        const letter = await generateRejoinderLetterPdf(id);
        autoAttachment = await saveGeneratedLetter(letter.buffer, 'rejoinder-query');
        rejoinderMail = letter;
      } catch (letterErr) {
        console.error('auto rejoinder letter error:', letterErr.message);
      }
    }
    let autoWs = null;
    const primaryStatusId = isAutoForward ? 124 : Number(statusId);
    const primaryUserToId = isAutoForward ? woUserId : (userToId || null);
    await executeNonQuery('UPDATE tbl_NewComplaint SET StatusID=@s WHERE CompID=@id', { s: effectiveStatusId, id });
    await executeNonQuery(
      `INSERT INTO tbl_ComplaintStatus (CompaintID, StatusID, UserID, UserToID, StatusDate, Remarks, Attachment, CommonField, ExtensionTime)
       VALUES (@id, @s, @userId, @userToId, GETDATE(), @remarks, @attachment, @commonField, @extensionTime)`,
      {
        id,
        s: primaryStatusId,
        userId,
        userToId: primaryUserToId,
        remarks: finalRemarks,
        attachment: attachment || autoAttachment,
        commonField: commonField || null,
        extensionTime: ext,
      }
    );
    if (Number(statusId) === 3) {
      const statusRow = await query(
        `SELECT TOP 1 CompStatusID FROM tbl_ComplaintStatus
         WHERE CompaintID=@id AND StatusID=3 ORDER BY CompStatusID DESC`,
        { id }
      );
      await saveComplaintDefects({
        compId: id,
        compStatusId: statusRow.length ? Number(statusRow[0].CompStatusID) : null,
        defects: selectedDefects,
        userId,
      });
    }
    if (isAutoForward) {
      await executeNonQuery(
        `INSERT INTO tbl_ComplaintStatus (CompaintID, StatusID, UserID, UserToID, StatusDate, Remarks, Attachment, CommonField, ExtensionTime)
         VALUES (@id, 5, @userId, @userToId, DATEADD(second, 1, GETDATE()), @remarks, NULL, @commonField, NULL)`,
        {
          id,
          userId: woUserId || userId,
          userToId: ddUserId,
          remarks: isInfoRecord
            ? 'Info SO recommendation auto-approved for Info SO decision.'
            : 'Auto-approved at the Working Officer level and forwarded to the Director Discipline.',
          commonField: commonField || null,
        }
      );
    }

    // Registration flow: when the DD agrees (status 50) the written-statement
    // query is generated from the predefined member / firm template, auto
    // approved at the SO level (status 15) and e-mailed to the respondent.
    if (!isAutoForward && Number(statusId) === 50) {
      try {
        let soId = userToId ? Number(userToId) : null;
        if (!soId) {
          const rec = await query(
            `SELECT TOP 1 UserID FROM tbl_ComplaintStatus
             WHERE CompaintID=@id AND StatusID=124 ORDER BY CompStatusID DESC`,
            { id }
          );
          soId = rec.length ? Number(rec[0].UserID) : null;
        }
        const letter = await generateWsLetterPdf(id);
        const filename = await saveGeneratedLetter(letter.buffer, 'ws-query');
        await executeNonQuery(
          `INSERT INTO tbl_ComplaintStatus
             (CompaintID, StatusID, UserID, UserToID, StatusDate, Remarks, Attachment, CommonField)
           VALUES (@id, 15, @userId, NULL, DATEADD(second, 1, GETDATE()), @remarks, @attachment, 'AutoWS=1')`,
          {
            id,
            userId: soId || userId,
            remarks: 'Auto-approved at the SO level. Written statement query generated and sent to the respondent.',
            attachment: filename,
          }
        );
        await executeNonQuery('UPDATE tbl_NewComplaint SET StatusID=15 WHERE CompID=@id', { id });
        autoWs = { sent: true, attachment: filename, toEmail: letter.toEmail };

        let mailed = false;
        try {
          mailed = await sendMail(
            letter.toEmail,
            `Written Statement sought - ${isInfoRecord ? 'Information' : 'Complaint'} ${letter.compNo || compNo}`,
            `<p>Dear Sir/Madam,</p>
             <p>The Disciplinary Directorate has sought your Written Statement in the matter of ${isInfoRecord ? 'information' : 'complaint'} <b>${letter.compNo || compNo}</b>.</p>
             <p>The written statement, duly signed in original, is required to be submitted within 21 days of receipt of the attached letter. A copy of the letter is attached herewith.</p>
             <p>Regards,<br/>ICAI Disciplinary Directorate</p>`,
            [{ filename: `WS-Query-${letter.compNo || compNo}.pdf`, content: letter.buffer }]
          );
        } catch (mailErr) {
          console.error('auto WS mail error:', mailErr.message);
        }

        await writeAudit(req, {
          compId: id,
          compNo,
          action: 'WS_QUERY_AUTO_SENT',
          entity: 'COMPLAINT_STATUS',
          entityId: 15,
          oldValues: { StatusID: 50 },
          newValues: {
            StatusID: 15,
            AssignedTo: soId,
            Attachment: filename,
            RespondentEmail: letter.toEmail,
            MailSent: mailed,
            LetterType: letter.isFirm ? 'FIRM' : 'MEMBER',
          },
          details: 'DD agreed to registration; written-statement query auto-generated, auto-approved at SO level, attached and e-mailed to the respondent.',
        });
      } catch (letterErr) {
        console.error('auto WS query error:', letterErr.message);
        autoWs = { sent: false, error: letterErr.message };
        await writeAudit(req, {
          compId: id,
          compNo,
          action: 'WS_QUERY_AUTO_FAILED',
          entity: 'COMPLAINT_STATUS',
          entityId: 50,
          oldValues: { StatusID: 50 },
          newValues: { StatusID: 50, Error: letterErr.message },
          details: 'DD agreed to registration but the automatic written-statement query could not be generated.',
        });
      }
    }

    // Rejoinder flow: the SO calling for the rejoinder gets the predefined
    // rejoinder letter attached automatically and the complainant is e-mailed.
    if (!isAutoForward && Number(statusId) === 22 && rejoinderMail) {
      let mailed = false;
      try {
        mailed = await sendMail(
          rejoinderMail.toEmail,
          `Rejoinder sought - Complaint ${rejoinderMail.compNo || compNo}`,
          `<p>Dear Sir/Madam,</p>
           <p>The Written Statement filed by the respondent in the matter of complaint <b>${rejoinderMail.compNo || compNo}</b> is enclosed.</p>
           <p>You are requested to submit your Rejoinder, if any, duly signed, within 21 days of receipt of the attached letter.</p>
           <p>Regards,<br/>ICAI Disciplinary Directorate</p>`,
          [{ filename: `Rejoinder-Query-${rejoinderMail.compNo || compNo}.pdf`, content: rejoinderMail.buffer }]
        );
      } catch (mailErr) {
        console.error('auto rejoinder mail error:', mailErr.message);
      }
      await writeAudit(req, {
        compId: id,
        compNo,
        action: 'REJOINDER_QUERY_AUTO_SENT',
        entity: 'COMPLAINT_STATUS',
        entityId: 22,
        oldValues: { StatusID: oldStatusId },
        newValues: {
          StatusID: 22,
          AssignedTo: primaryUserToId,
          Attachment: autoAttachment,
          ComplainantEmail: rejoinderMail.toEmail,
          MailSent: mailed,
        },
        details: 'Rejoinder query letter generated, attached and e-mailed to the complainant.',
      });
    }

    if (decisionValue) {
      await executeNonQuery(
        `INSERT INTO tbl_ComplaintSubStatus (StatusID, UserID, Remarks, CompID, Decision, Decisiondate)
         VALUES (@s, @userId, @remarks, @id, @decisionValue, GETDATE())`,
        {
          s: effectiveStatusId,
          userId,
          remarks: remarks || null,
          id,
          decisionValue,
        }
      );
    }

    const linkChanged =
      clubbedWithCompId !== undefined &&
      (Number(clubbedWithCompId || 0) || null) !== (Number(oldClubbedWith || 0) || null);
    if (isAutoForward) {
      await writeAudit(req, {
        compId: id,
        compNo,
        action: 'SO_RECOMMENDATION',
        entity: 'COMPLAINT_STATUS',
        entityId: primaryStatusId,
        oldValues: { StatusID: oldStatusId },
        newValues: {
          StatusID: 124,
          Recommendation: commonField || null,
          AssignedTo: woUserId,
          Remarks: remarks || null,
          Attachment: attachment || null,
          ClubbedWithCompID: clubbedWithCompId !== undefined ? (clubbedWithCompId || null) : oldClubbedWith,
          ClubRule: clubRule || oldClubRule,
        },
        details: isInfoRecord
          ? `Info SO recommended ${commonField || 'registration'} for Info SO decision.`
          : `SO recommended ${commonField || 'the complaint'} to the Working Officer.`,
      });
      await writeAudit(req, {
        compId: id,
        compNo,
        userId: woUserId || userId,
        userType: woUserId ? 13 : req.user.UserType,
        action: 'WO_AUTO_APPROVAL',
        entity: 'COMPLAINT_STATUS',
        entityId: 5,
        oldValues: { StatusID: 124 },
        newValues: {
          StatusID: 5,
          Recommendation: commonField || null,
          AssignedTo: ddUserId,
          Remarks: isInfoRecord
            ? 'Info SO recommendation auto-approved for Info SO decision.'
            : 'Auto-approved at the Working Officer level and forwarded to the Director Discipline.',
        },
        details: isInfoRecord
          ? 'Info SO recommendation applied automatically; awaiting Info SO decision.'
          : 'Working Officer approval applied automatically; forwarded to Director Discipline.',
      });
    } else {
      await writeAudit(req, {
        compId: id,
        compNo,
        action: 'STATUS_CHANGED',
        entity: 'COMPLAINT_STATUS',
        entityId: primaryStatusId,
        oldValues: { StatusID: oldStatusId, ClubbedWithCompID: oldClubbedWith, ClubRule: oldClubRule },
        newValues: {
          StatusID: primaryStatusId,
          AssignedTo: primaryUserToId,
          Remarks: finalRemarks,
          Attachment: attachment || autoAttachment,
          CommonField: commonField || null,
          Defects: selectedDefects.map((defect) => defect.code),
          ClubbedWithCompID: clubbedWithCompId !== undefined ? (clubbedWithCompId || null) : oldClubbedWith,
          ClubRule: clubRule || oldClubRule,
        },
        details: linkChanged ? 'Status changed and Rule 5(4) complaint link updated.' : 'Status changed.',
      });
    }

    let responseMessage = 'Status updated';
    if (isAutoForward) {
      responseMessage = isInfoRecord
        ? 'Info SO recommendation recorded and forwarded for Info SO decision.'
        : 'Recommendation auto-approved by the Working Officer and forwarded to the Director Discipline.';
    } else if (Number(statusId) === 50) {
      responseMessage = autoWs && autoWs.sent
        ? 'Registration agreed. The written-statement query was auto-approved at the SO level, attached and e-mailed to the respondent.'
        : 'Registration agreed. The automatic written-statement letter could not be generated; please send the query manually.';
    } else if (Number(statusId) === 22 && autoAttachment) {
      responseMessage = 'Rejoinder query letter attached and e-mailed to the complainant.';
    }

    res.json({
      message: responseMessage,
      autoForwarded: isAutoForward,
      autoWsSent: !!(autoWs && autoWs.sent),
    });
  } catch (e) {
    console.error('update status error:', e);
    res.status(500).json({ error: 'Server error' });
  }
});

/**
 * POST /api/complaints
 * Create a new complaint (mirrors FileNewComplaint.aspx final save).
 * Body: full complaint payload with nested grid arrays.
 */
router.post('/', async (req, res) => {
  try {
    const b = req.body;
    const userId = req.user.UserID;
    const year = new Date().getFullYear();
    const userType = Number(req.user.UserType);
    const isSubSO = userType === 14;
    const isInformant = userType === 15;
    if (![1, 2, 3, 4, 14, 15].includes(userType)) {
      return res.status(403).json({ error: 'Your account is not allowed to file a complaint' });
    }
    // A preview is persisted as a draft (IsTemp=1). Drafts are hidden from the
    // complaint register and are NOT auto-assigned to an SO; assignment happens
    // only when the complainant later submits the complaint.
    const isDraft = b.isDraft === true || b.isDraft === 1 || b.isDraft === '1';
    const isOnlineHardCopy = !isDraft && !isSubSO && !isInformant;
    // Brief facts and particulars of misconduct each need either the signed PDF
    // or a remark; submitting both is allowed. Informant records keep every
    // field optional.
    if (!isDraft && !isInformant) {
      if (!b.briefAttachment && !String(b.briefStatement || '').trim()) {
        return res.status(400).json({ error: 'Please upload Particulars of Allegations or enter a remark' });
      }
    }

    // Determine gov prefix from complaint type
    const compType = await query('SELECT CompTypeID, CompTypeName, IsGov FROM tbl_CompType WHERE CompTypeID=@id', {
      id: b.compTypeId || 0,
    });
    const isGov = compType.length > 0 && Number(compType[0].IsGov) === 1;
    const submissionError = validateSubmissionFields(b, {
      isDraft,
      isInformant,
      compTypeName: compType[0]?.CompTypeName || '',
    });
    if (submissionError) return res.status(400).json({ error: submissionError });
    const { compNo: finalCompNo, complaintNo } = await generateComplaintNo(isGov, year, isInformant);
    const tempCompNo = `TEMP/${String(complaintNo).padStart(3, '0')}/${year}`;
    const compNo = (isOnlineHardCopy || isDraft) ? tempCompNo : finalCompNo;
    const initialStatus = isInformant
      ? (isDraft ? 1 : INFORMATION_SUBMITTED_STATUS)
      : (isOnlineHardCopy ? HARD_COPY_PENDING_STATUS : 1);

    // Complainant details: DD (UserType 4) and Sub SO (UserType 14) file for
    // someone else, so the body fields describe the complainant. Everyone else
    // files for themselves.
    let complainant;
    if (userType === 4 || isSubSO || isInformant) {
      complainant = [{
        NameOfTheUser: b.name || null,
        Email: b.email || null,
        Mob: b.mobile || null,
        CountryCode: b.countryCode || '91',
        Address: b.address || null,
        Area: b.area || null,
        Landmark: b.landmark || null,
        StateID: b.stateId || null,
        CityID: b.cityId || null,
        Pincode: b.pincode || null,
        STDCode: b.stdCode || null,
        LandlineNo: b.landlineNo || null,
        AadharNo: b.aadharNo || null,
        CompMembershipNo: b.compMembershipNo || null,
        AadharPhoto: b.aadharPhoto || null,
        ComplaintantSignature: b.complaintantSignature || null,
        Region: b.complainantRegion || null,
      }];
    } else {
      complainant = await query(
        'SELECT NameOfTheUser, Email, Mob, CountryCode, Address, Area, Landmark, StateID, CityID, Pincode, STDCode, LandlineNo, Region FROM tbl_Users WHERE UserID=@id',
        { id: userId }
      );
    }
    const c = complainant.length ? complainant[0] : {};

    // The Sub SO's complaint is owned by the complainant's own login, not by the
    // Sub SO. Create (or reuse) that UserType-3 account before saving the case.
    let complaintUserId = userId;
    let complainantLogin = null;
    if (isSubSO && !isDraft) {
      if (!String(c.NameOfTheUser || '').trim() || !String(c.Email || '').trim()) {
        return res.status(400).json({ error: 'Complainant name and email are required to create the complainant login' });
      }
      if (String(c.Email).trim().length > 50) {
        return res.status(400).json({ error: 'Complainant email must be 50 characters or fewer' });
      }
      complainantLogin = await ensureComplainantUserForSubSO({
        name: c.NameOfTheUser,
        email: c.Email,
        mobile: c.Mob,
        countryCode: c.CountryCode,
        address: c.Address,
        area: c.Area,
        landmark: c.Landmark,
        stateId: c.StateID,
        cityId: c.CityID,
        pincode: c.Pincode,
        stdCode: c.STDCode,
        landlineNo: c.LandlineNo,
        membershipNo: c.CompMembershipNo || b.compMembershipNo,
        region: c.Region || b.complainantRegion,
      });
      if (!complainantLogin || !complainantLogin.user) {
        return res.status(400).json({ error: 'Unable to create the complainant login' });
      }
      complaintUserId = Number(complainantLogin.user.UserID);
      if (complainantLogin.created) {
        try {
          complainantLogin.otpEmailSent = await sendOTPEmail(c.Email, complainantLogin.otp);
        } catch (mailErr) {
          complainantLogin.otpEmailSent = false;
          console.warn('complainant OTP email failed:', mailErr.message);
        }
      }
    }

    // Lookup region from state if complainant state is provided
    let complainantRegion = b.complainantRegion || c.Region || null;
    const complainantStateId = b.stateId || c.StateID || null;
    if (complainantStateId && !complainantRegion) {
      try {
        const regionRow = await query('SELECT Region FROM tbl_StateMaster WHERE StateID=@sid', { sid: complainantStateId });
        if (regionRow.length) complainantRegion = regionRow[0].Region;
      } catch (_) {}
    }

    // Lookup respondent region from state
    let resRegion = b.resRegion || null;
    if (b.resStateId && !resRegion) {
      try {
        const rr = await query('SELECT Region FROM tbl_StateMaster WHERE StateID=@sid', { sid: b.resStateId });
        if (rr.length) resRegion = rr[0].Region;
      } catch (_) {}
    }
    const professionalPlaces = await resolveProfessionalPlaceNames(b, null);

    const result = await query(
      `INSERT INTO tbl_NewComplaint
        (ComplaintNo, CompType, Name, EmailID, CountryCode, MobileNo, STDCode, LandlineNo,
         Address, Area, Landmark, AadharNo, CompMembershipNo, AadharPhoto, ComplaintantSignature, SignedFormICopy, IdentityType,
         ResName, ResRegistrationNo, ResCountryCode, ResMobileNo, ResSTDCode, ResLandlineNo,
         ResProfAddress, ResCommAddress, ResEmailID,
         BriefStatement, BriefAttachment, ParticularMisconduct, MisconductAttachment,
         PaymentMode, PaymentDate, TransRefNo, GSTINNo, InstrumentNo, InstrumentDate,
         TaxableAmount, TaxRate, PaymentDetails,
          UserID, EntryDate, StatusID, StateID, CityID, PinCode, Region,
          CompNo, Year, IsInformant,
         RStateName, RCityName, RStateID, RCityID, RRegion, RComRegion,
         Salutation, RelationName,
         RegulatorName, RegulatorDesignation, RegulatorID, RegulatorAttachment, PersonName,
         IsFirm, NameofFirm, FirmNo, FirmProfAddress, FirmCommAddress,
         FirmProfStateID, FirmProfCityID,
         IsTemp, FormType,
         InvestigatingReport, IsInvestigatingReportAvailable,
         GSTType, IsAnswerable, Declaration, IsAudioVideo,
         EntityMisconduct, isChkSameAddress,
         NatureOfAllegation, NatureDatails,
         VerificationDate, VerificationTime, VerificationPlace)
       OUTPUT INSERTED.CompID
       VALUES
        (@complaintNo, @compType, @name, @email, @countryCode, @mobile, @stdCode, @landlineNo,
         @address, @area, @landmark, @aadharNo, @compMembershipNo, @aadharPhoto, @signature, @signedFormICopy, @identityType,
         @resName, @resReg, @resCountry, @resMobile, @resStd, @resLandline,
         @resProfAddr, @resCommAddr, @resEmail,
         @brief, @briefAttach, @misconduct, @misconductAttach,
         @paymentMode, @paymentDate, @transRef, @gstIn, @instrumentNo, @instrumentDate,
         @taxable, @taxRate, @paymentDetails,
          @userId, GETDATE(), @initialStatus, @stateId, @cityId, @pincode, @region,
          @compNo, @year, @isInformant,
         @rStateName, @rCityName, @rStateId, @rCityId, @rRegion, @rComRegion,
         @salutation, @relationName,
         @regulatorName, @regulatorDesignation, @regulatorId, @regulatorAttach, @personName,
         @isFirm, @nameOfFirm, @firmNo, @firmProfAddr, @firmCommAddr,
         @firmProfStateId, @firmProfCityId,
         @isTemp, @formType,
         @investReport, @isInvestReport,
         @gstType, @isAnswerable, @declaration, @isAudioVideo,
         @entityMisconduct, @isChkSameAddress,
         @nature, @natureDetails,
         @verificationDate, @verificationTime, @verificationPlace)`,
      {
        complaintNo,
        isInformant: isInformant ? 1 : 0,
        compType: b.compTypeId || null,
        name: c.NameOfTheUser || null,
        email: c.Email || null,
        countryCode: c.CountryCode || '91',
        mobile: c.Mob || null,
        stdCode: b.stdCode || null,
        landlineNo: b.landlineNo || null,
        address: b.address || c.Address || null,
        area: b.area || c.Area || null,
        landmark: b.landmark || c.Landmark || null,
        aadharNo: b.aadharNo || null,
        compMembershipNo: b.compMembershipNo || null,
        aadharPhoto: b.aadharPhoto || null,
        signature: b.complaintantSignature || null,
        signedFormICopy: b.signedFormICopy || null,
        identityType: b.identityType || null,
        resName: b.resName || null,
        resReg: b.isFirm ? null : b.resRegistrationNo || null,
        resCountry: b.resCountryCode || '91',
        resMobile: b.resMobile || null,
        resStd: b.resStdCode || null,
        resLandline: b.resLandlineNo || null,
        resProfAddr: b.resProfessionalAddress || null,
        resCommAddr: b.resCommunicationAddress || null,
        resEmail: b.resEmail || null,
        brief: b.briefStatement || null,
        briefAttach: b.briefAttachment || null,
        misconduct: b.particularMisconduct || null,
        misconductAttach: b.misconductAttachment || null,
        paymentMode: isInformant ? null : b.paymentMode || null,
        paymentDate: isInformant ? null : b.paymentDate || null,
        transRef: isInformant ? null : b.transRefNo || null,
        gstIn: isInformant ? null : b.gstinNo || null,
        instrumentNo: isInformant ? null : b.instrumentNo || null,
        instrumentDate: isInformant ? null : b.instrumentDate || null,
        taxable: isInformant || isGov ? 0 : b.taxableAmount || null,
        taxRate: isInformant || isGov ? 0 : b.taxRate || null,
        paymentDetails: isInformant ? null : b.paymentDetails || null,
        userId: complaintUserId,
        initialStatus,
        stateId: complainantStateId,
        cityId: b.cityId || c.CityID || null,
        pincode: b.pincode || c.Pincode || null,
        region: complainantRegion,
        compNo,
        year,
        rStateName: professionalPlaces.stateName,
        rCityName: professionalPlaces.cityName,
        rStateId: b.resStateId || null,
        rCityId: b.resCityId || null,
        rRegion: resRegion || b.resRegion || null,
        rComRegion: b.resComRegion || resRegion || null,
        salutation: b.salutation || null,
        relationName: b.relationName || null,
        regulatorName: b.regulatorName || null,
        regulatorDesignation: b.regulatorDesignation || null,
        regulatorId: b.regulatorId || null,
        regulatorAttach: b.regulatorAttachment || null,
        personName: b.personName || null,
        isFirm: b.isFirm ? 1 : 0,
        nameOfFirm: b.nameOfFirm || (b.isFirm ? b.resName : null),
        firmNo: b.firmNo || null,
        firmProfAddr: b.firmProfAddress || null,
        firmCommAddr: b.firmCommAddress || null,
        firmProfStateId: b.firmProfStateId || null,
        firmProfCityId: b.firmProfCityId || null,
        isTemp: isDraft ? 1 : 0,
        formType: isInformant ? 'I' : b.formType || null,
        investReport: b.investigatingReport || null,
        isInvestReport: b.isInvestigatingReportAvailable ? 1 : 0,
        gstType: b.gstType || null,
        isAnswerable: b.isAnswerable || 0,
        declaration: b.declaration ? 1 : 0,
        isAudioVideo: b.isAudioVideo || 0,
        entityMisconduct: b.entityMisconduct || null,
        isChkSameAddress: b.isChkSameAddress ? 1 : 0,
        nature: b.natureOfAllegation || null,
        natureDetails: b.natureOfAllegation || null,
        verificationDate: b.verificationDate || null,
        verificationTime: b.verificationTime || null,
        verificationPlace: b.verificationPlace || null,
      }
    );

    const compId = result[0].CompID;
    // A Sub SO's offline submission is kept as a distinct history entry so the
    // complainant can see that the case was filed offline on their behalf.
    const OFFLINE_SUBMITTED_STATUS = 134;

    let assignedSO = null;
    if (isDraft) {
      await executeNonQuery(
        `INSERT INTO tbl_ComplaintStatus (CompaintID, StatusID, UserID, StatusDate, Remarks)
         VALUES (@id, 1, @userId, GETDATE(), 'Saved as draft')`,
        { id: compId, userId }
      );
    } else if (isInformant) {
      await executeNonQuery(
        `INSERT INTO tbl_ComplaintStatus (CompaintID, StatusID, UserID, StatusDate, Remarks)
         VALUES (@id, @infoStatus, @userId, GETDATE(), 'Information submitted by Info Sub SO')`,
        { id: compId, infoStatus: INFORMATION_SUBMITTED_STATUS, userId }
      );
    } else if (isSubSO) {
      await executeNonQuery(
        `INSERT INTO tbl_ComplaintStatus (CompaintID, StatusID, UserID, StatusDate, Remarks)
         VALUES (@id, @offlineStatus, @userId, GETDATE(), 'Offline complaint submitted by Sub SO')`,
        { id: compId, offlineStatus: OFFLINE_SUBMITTED_STATUS, userId }
      );
    } else if (isOnlineHardCopy) {
      assignedSO = await resolveFixedSO();
      await executeNonQuery(
        `INSERT INTO tbl_ComplaintStatus (CompaintID, StatusID, UserID, UserToID, StatusDate, Remarks)
         VALUES (@id, @pendingStatus, @userId, @userToId, GETDATE(), 'Complaint submitted online - awaiting hard copy')`,
        { id: compId, pendingStatus: HARD_COPY_PENDING_STATUS, userId, userToId: assignedSO }
      );
    } else {
      await executeNonQuery(
        `INSERT INTO tbl_ComplaintStatus (CompaintID, StatusID, UserID, StatusDate, Remarks)
         VALUES (@id, @initialStatus, @userId, GETDATE(), 'New Complaint')`,
        { id: compId, initialStatus, userId }
      );
    }

    // DC Flow step 1: the DP auto-assigns the received complaint to the fixed SO
    // for scrutiny (Status 2). If no SO is resolvable, the complaint stays at
    // Status 1 (Complaint Received) for a manual assignment by the DD.
    // Drafts are never assigned - they wait until the complainant submits.
    // A Sub SO's offline complaint is submitted and forwarded in one step.
    if (!isDraft && isInformant) {
      // Information Portal follows the same process flow as the Complaint
      // Portal (minus Rejoinder): enter Status 2 (Scrutiny) assigned to the
      // Info SO, and let the Info SO drive every subsequent stage.
      const fixedInfoSO = await resolveFixedInfoSO();
      if (fixedInfoSO) {
        assignedSO = fixedInfoSO;
        await executeNonQuery(
          `INSERT INTO tbl_ComplaintStatus (CompaintID, StatusID, UserID, UserToID, StatusDate, Remarks)
           VALUES (@id, 2, @userId, @userToId, GETDATE(), 'Forwarded to the Info SO for scrutiny')`,
          { id: compId, userId, userToId: fixedInfoSO }
        );
        await executeNonQuery('UPDATE tbl_NewComplaint SET StatusID=2 WHERE CompID=@id', {
          id: compId,
        });
      }
    } else if (!isDraft && !isOnlineHardCopy) {
      const fixedSO = await resolveFixedSO();
      if (fixedSO) {
        assignedSO = fixedSO;
        await executeNonQuery(
          `INSERT INTO tbl_ComplaintStatus (CompaintID, StatusID, UserID, UserToID, StatusDate, Remarks)
           VALUES (@id, 2, @userId, @userToId, GETDATE(), @remarks)`,
          {
            id: compId,
            userId,
            userToId: fixedSO,
            remarks: isSubSO
              ? 'Forwarded to the SO for scrutiny (offline complaint submitted by Sub SO)'
              : 'Auto-assigned to fixed SO as per DC Flow',
          }
        );
        await executeNonQuery('UPDATE tbl_NewComplaint SET StatusID=2 WHERE CompID=@id', { id: compId });
      } else if (isSubSO) {
        // No SO was resolvable - keep the case at the offline-submission status
        // so it is visible for manual assignment.
        await executeNonQuery('UPDATE tbl_NewComplaint SET StatusID=@offlineStatus WHERE CompID=@id', {
          id: compId,
          offlineStatus: OFFLINE_SUBMITTED_STATUS,
        });
      }
    }

    // --- Insert grid/detail records ---

    // Documents
    if (Array.isArray(b.documents)) {
      for (const doc of b.documents) {
        await executeNonQuery(
          `INSERT INTO tbl_ComplaintDocument (CompID, DocumentID, DocURL, EntryDate)
           VALUES (@compId, @docId, @docUrl, GETDATE())`,
          { compId, docId: doc.documentId || doc.name || null, docUrl: doc.docUrl || doc.path || null }
        );
      }
    }
    const digitalEvidenceCert = String(b.digitalEvidenceCert || '').trim();
    if (digitalEvidenceCert) {
      await executeNonQuery(
        `INSERT INTO tbl_ComplaintDocument (CompID, DocumentID, DocURL, EntryDate)
         VALUES (@compId, @docId, @docUrl, GETDATE())`,
        { compId, docId: 'Digital Evidence Certificate', docUrl: digitalEvidenceCert }
      );
    }

    // Fact Persons
    if (Array.isArray(b.factPersons)) {
      for (const p of b.factPersons) {
        await executeNonQuery(
          `INSERT INTO tbl_FactPersons (CompID, PersonName, PersonMobile, PersonEmail, UserID)
           VALUES (@compId, @name, @mobile, @email, @userId)`,
          { compId, name: p.personName || null, mobile: p.personMobile || null, email: p.personEmail || null, userId }
        );
      }
    }

    // Schedules (Misconduct)
    if (Array.isArray(b.schedules)) {
      for (const s of b.schedules) {
        await executeNonQuery(
          `INSERT INTO tbl_ScheduleList (CompID, Schedule, PartNo, ItemNo, MisconductDate, MisconductDateTo, Miscondate, UserID)
           VALUES (@compId, @schedule, @partNo, @itemNo, @misconDate, @misconDateTo, @misconDate, @userId)`,
          {
            compId,
            schedule: s.schedule || null,
            partNo: s.partNo || null,
            itemNo: s.itemNo || null,
            misconDate: s.misconductDate || null,
            misconDateTo: s.misconductDateTo || null,
            userId,
          }
        );
      }
    }

    // Answerable Members (for firms)
    if (Array.isArray(b.answerableMembers)) {
      for (const m of b.answerableMembers) {
        await executeNonQuery(
          `INSERT INTO tbl_AnswerableMember
            (CompID, MemName, MemRegistrationNo, MemCountryCode, MemMobileNo, MemSTDCode, MemLandlineNo,
             MemProAddress, MemCommAddress, MemStateName, MemCityName, MemCommStateID, MemCommCityID,
             MemProRegion, MemCommRegion, MemEmailID, FirmNo, UserID)
           VALUES
            (@compId, @name, @regNo, @countryCode, @mobile, @stdCode, @landline,
             @proAddr, @commAddr, @stateName, @cityName, @commStateId, @commCityId,
             @proRegion, @commRegion, @email, @firmNo, @userId)`,
          {
            compId,
            name: m.memName || null,
            regNo: m.memRegistrationNo || null,
            countryCode: m.memCountryCode || null,
            mobile: m.memMobileNo || null,
            stdCode: m.memSTDCode || null,
            landline: m.memLandlineNo || null,
            proAddr: m.memProAddress || null,
            commAddr: m.memCommAddress || null,
            stateName: m.memProState || null,
            cityName: m.memProCity || null,
            commStateId: m.memCommStateId || null,
            commCityId: m.memCommCityId || null,
            proRegion: m.memProRegion || null,
            commRegion: m.memCommRegion || null,
            email: m.memEmailID || null,
            firmNo: m.firmNo || null,
            userId,
          }
        );
      }
    }

    // Give every answerable member their own login so they can file the
    // written statement for the firm complaint.
    await ensureAnswerableUsersForComplaint(compId);

    // A firm respondent gets its own login as soon as the complaint is
    // submitted, so the firm can add / assign answerable members and the OTP
    // for that login is delivered to the firm's email address.
    const isFirmComplaint = b.isFirm === true || b.isFirm === 1 || b.isFirm === '1';
    if (!isDraft && isFirmComplaint) {
      try {
        await ensureRespondentUserForComplaint(compId);
      } catch (loginErr) {
        console.error('firm login creation failed:', loginErr);
      }
    }

    // Audio/Video attachments
    if (Array.isArray(b.audioVideo)) {
      for (const av of b.audioVideo) {
        await executeNonQuery(
          `INSERT INTO tbl_AudioVideoAttachment (ComplaintID, Attachment, EntryDate, UserID)
           VALUES (@compId, @attachment, GETDATE(), @userId)`,
          { compId, attachment: av.attachment || av.path || null, userId }
        );
      }
    }

    let hardCopyEmailSent = false;
    if (isOnlineHardCopy) {
      try {
        const mail = hardCopyPendingEmail({
          name: c.NameOfTheUser || c.Email,
          compNo,
          compId,
        });
        hardCopyEmailSent = await sendMail(c.Email, mail.subject, mail.html);
      } catch (mailErr) {
        console.warn('hard copy pending email failed:', mailErr.message);
      }
    }

    await writeAudit(req, {
      compId,
      compNo,
      action: isDraft ? 'COMPLAINT_DRAFT_CREATED' : (isInformant ? 'INFORMATION_CREATED' : (isSubSO ? 'OFFLINE_COMPLAINT_CREATED' : 'COMPLAINT_CREATED')),
      entity: 'COMPLAINT',
      entityId: compId,
      oldValues: null,
      newValues: {
        CompNo: compNo,
        IsTemp: isDraft ? 1 : 0,
        StatusID: isDraft ? 1 : (isInformant ? (assignedSO ? 2 : INFORMATION_SUBMITTED_STATUS) : (isSubSO ? (assignedSO ? 2 : OFFLINE_SUBMITTED_STATUS) : HARD_COPY_PENDING_STATUS)),
        AssignedTo: assignedSO,
        CompTypeID: b.compTypeId || null,
        Complainant: b.name || complainant?.[0]?.NameOfTheUser || null,
        Respondent: b.resName || null,
        VerificationDate: b.verificationDate || null,
        VerificationTime: b.verificationTime || null,
        VerificationPlace: b.verificationPlace || null,
      },
      details: isDraft
        ? (isInformant ? 'Information draft created.' : 'Complaint draft created.')
        : (isInformant
          ? (assignedSO
            ? 'Information submitted by Info Sub SO and forwarded to the Info SO for scrutiny.'
            : 'Information submitted by Info Sub SO; no Info SO resolved so it awaits manual assignment.')
          : (isSubSO
            ? 'Offline complaint submitted by Sub SO and forwarded to the fixed SO for scrutiny.'
            : 'Complaint filed online and awaiting hard copy. Temporary complaint number generated.')),
    });

    res.status(201).json({
      CompID: compId,
      CompNo: compNo,
      FinalCompNo: isOnlineHardCopy ? finalCompNo : compNo,
      HardCopyPending: isOnlineHardCopy,
      HardCopyEmailSent: hardCopyEmailSent,
      IsTemp: isDraft ? 1 : 0,
      ...(isSubSO ? {
        ComplainantUserID: complaintUserId,
        ComplainantLoginCreated: !!(complainantLogin && complainantLogin.created),
        ComplainantOtpEmailSent: !!(complainantLogin && complainantLogin.otpEmailSent),
        ComplainantEmail: c.Email || null,
      } : {}),
    });
  } catch (e) {
    console.error('create complaint error:', e);
    res.status(500).json({ error: 'Server error' });
  }
});


/**
 * GET /api/complaints/:id/clubbed-list
 * All complaints clubbed with this complaint (where ClubbedWithCompID = :id)
 */
router.get('/:id/clubbed-list', async (req, res) => {
  try {
    const id = req.params.id;
    const infoRecord = await isInformantRecord(id);
    const ut = Number(req.user.UserType);
    if (infoRecord && ![1, 15, 16].includes(ut)) {
      return res.status(403).json({ error: 'You are not authorised to view this information record' });
    }
    if (!infoRecord && INFORMATION_ROLES.includes(ut)) {
      return res.status(403).json({ error: 'Info users can only access information records' });
    }
    const rows = await query(
      `SELECT nc.CompID, nc.CompNo, nc.Name AS ComplainantName, nc.ResName, nc.ResEmailID,
              nc.StatusID, sm.StatusName, nc.EntryDate, nc.ClubRule, nc.UserID,
              nc.ClubbedWithCompID, pc.CompNo AS PreviousCompNo,
              pc.StatusID AS PreviousStatusID, pcs.StatusName AS PreviousStatusName
       FROM tbl_NewComplaint nc
       LEFT JOIN tbl_StatusMaster sm ON nc.StatusID = sm.StatusID
       LEFT JOIN tbl_NewComplaint pc ON nc.ClubbedWithCompID = pc.CompID
       LEFT JOIN tbl_StatusMaster pcs ON pc.StatusID = pcs.StatusID
       WHERE nc.ClubbedWithCompID = @id AND (nc.IsTemp IS NULL OR nc.IsTemp=0)
         AND ISNULL(nc.IsInformant, 0) = ${infoRecord ? 1 : 0}
       ORDER BY nc.EntryDate ASC`,
      { id }
    );
    res.json(rows);
  } catch (e) {
    console.error('clubbed list error:', e);
    res.status(500).json({ error: 'Server error' });
  }
});

module.exports = router;
