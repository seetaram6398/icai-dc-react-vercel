const express = require('express');
const { query, executeScalar, executeNonQuery } = require('../config/db');
const { generateToken, generateOTP, authMiddleware } = require('../services/auth');
const { sendOTPEmail } = require('../services/mailer');
const { lookupMember } = require('../services/member');
const { ensureRespondentUserByEmail } = require('../services/respondent');

const router = express.Router();

// Cloudflare Turnstile captcha verification (DC login).
const TURNSTILE_SECRET_KEY = process.env.NODE_ENV !== 'production'
  ? '1x0000000000000000000000000000000AA'
  : (process.env.TURNSTILE_SECRET_KEY || '0x4AAAAAAGayDQ0dECXq9RTdUUJ6EKDTGEM');
const TURNSTILE_VERIFY_URL = 'https://challenges.cloudflare.com/turnstile/v0/siteverify';
// Temporarily disabled. Set to true to re-enable the login CAPTCHA check.
const LOGIN_CAPTCHA_ENABLED = false;

async function verifyTurnstile(token, remoteip) {
  if (!token) return false;
  try {
    const body = new URLSearchParams({
      secret: TURNSTILE_SECRET_KEY,
      response: String(token),
    });
    if (remoteip) body.append('remoteip', remoteip);
    const resp = await fetch(TURNSTILE_VERIFY_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body,
    });
    const data = await resp.json();
    return !!data.success;
  } catch (e) {
    console.error('Turnstile verification failed:', e);
    return false;
  }
}

/**
 * POST /api/auth/member-lookup
 * Body: { membershipNo, dob } (dob as yyyy-MM-dd)
 * Validates an ICAI member via the ICAI e-services and returns their profile
 * (name, email, mobile, registrationDate, registrationNumber, city, membershipType).
 */
router.post('/member-lookup', async (req, res) => {
  try {
    const membershipNo = String(req.body.membershipNo || '').trim();
    const dob = String(req.body.dob || '').trim();
    if (!membershipNo) return res.status(400).json({ error: 'Membership No is required' });

    const dobYMD = dob ? `${dob.slice(0, 4)}/${dob.slice(5, 7)}/${dob.slice(8, 10)}` : '';
    const member = await lookupMember(membershipNo, dobYMD);
    res.json(member);
  } catch (e) {
    console.error('member lookup error:', e);
    if (e.notFound) return res.status(404).json({ error: 'Please enter valid Membership No. or Date of Birth' });
    res.status(502).json({ error: 'Unable to connect to the ICAI member service. Please try again later.' });
  }
});

/**
 * POST /api/auth/request-otp
 * Body: { email }
 * Sends OTP to the email if the user exists.
 */
router.post('/request-otp', async (req, res) => {
  try {
    const email = (req.body.email || '').trim();
    if (!email) return res.status(400).json({ error: 'Email is required' });

    // Server-side Cloudflare Turnstile check (single-use token).
    if (LOGIN_CAPTCHA_ENABLED) {
      const turnstileOk = await verifyTurnstile(req.body.turnstileToken, req.ip);
      if (!turnstileOk) {
        return res.status(400).json({ error: 'Captcha verification failed. Please try again.' });
      }
    }

    let user = (await query(
      'SELECT UserID, Email, NameOfTheUser, IsDeactivated FROM tbl_Users WHERE LOWER(LTRIM(RTRIM(Email)))=LOWER(LTRIM(RTRIM(@email)))',
      { email }
    ))[0];

    // No existing account? If the email belongs to a respondent on a complaint
    // (tbl_NewComplaint.ResEmailID), create (or repair) their UserType-2 account
    // so they can log in and respond to the written-statement / Rule-12 query.
    let created = false;
    if (!user) {
      const resp = await ensureRespondentUserByEmail(email);
      if (resp && resp.user) {
        user = resp.user;
        created = !!resp.created;
        if (resp.repaired) {
          // Re-fetch so the login uses the repaired email address
          user = (await query('SELECT UserID, Email, NameOfTheUser, IsDeactivated FROM tbl_Users WHERE UserID=@id', { id: resp.user.UserID }))[0];
        }
      }
    }

    if (!user) {
      return res.status(404).json({ error: 'User not found...' });
    }
    if (Number(user.IsDeactivated) === 1) {
      return res.status(403).json({ error: 'Account is deactivated' });
    }

    const otp = generateOTP();
    // ASPX stores OTP in tbl_Users and sends it via email; no expiry column is used
    await executeNonQuery('UPDATE tbl_Users SET OTP=@otp WHERE UserID=@id', {
      otp,
      id: user.UserID,
    });

    let emailSent = true;
    try {
      await sendOTPEmail(email, otp);
    } catch (e) {
      emailSent = false;
      // If email fails (e.g. missing SMTP credentials), still store OTP; client can fall back
      console.warn('OTP email failed, but OTP stored', e.message);
    }

    res.json({
      message: created
        ? 'Respondent login created. OTP has been sent to your email id'
        : emailSent
          ? 'OTP has been sent to your email id'
          : 'OTP stored, but email delivery failed.',
      emailSent,
      created,
      // Expose OTP to the client in development so login/testing works without a working SMTP
      otp: process.env.NODE_ENV !== 'production' ? otp : undefined,
    });
  } catch (e) {
    console.error('request-otp error:', e);
    res.status(500).json({ error: 'Server error' });
  }
});

/**
 * POST /api/auth/verify-otp
 * Body: { email, otp }
 * Validates OTP and issues JWT.
 */
router.post('/verify-otp', async (req, res) => {
  try {
    const email = (req.body.email || '').trim();
    const otp = String(req.body.otp || '').trim();
    if (!email || !otp) return res.status(400).json({ error: 'Email and OTP are required' });

    const rows = await query(
      'SELECT UserID, LoginID, NameOfTheUser, Email, MembershipNo, UserType, OTP, IsDeactivated, IsVerify FROM tbl_Users WHERE LOWER(LTRIM(RTRIM(Email)))=LOWER(LTRIM(RTRIM(@email)))',
      { email }
    );
    if (rows.length === 0) return res.status(404).json({ error: 'User not found' });
    const user = rows[0];
    if (Number(user.IsDeactivated) === 1) return res.status(403).json({ error: 'Account is deactivated' });
    if (String(user.OTP) !== otp) {
      return res.status(401).json({ error: 'Invalid OTP' });
    }

    // Clear OTP after successful verification
    await executeNonQuery('UPDATE tbl_Users SET OTP=NULL WHERE UserID=@id', { id: user.UserID });

    const token = generateToken(user);
    res.cookie('icai_token', token, { httpOnly: true, sameSite: 'lax', maxAge: 60 * 60 * 1000 });
    res.json({ token, user: { ...user, OTP: undefined } });
  } catch (e) {
    console.error('verify-otp error:', e);
    res.status(500).json({ error: 'Server error' });
  }
});

/**
 * POST /api/auth/register
 * Body: { name, email, mobile, membershipNo?, isICAIMember, isGovEmp, registrationNumber? }
 * Creates a non-member / member account.
 */
router.post('/register', async (req, res) => {
  try {
    const { name, email: rawEmail, mobile, membershipNo, isICAIMember, isGovEmp, registrationNumber, dob, governmentFields } = req.body;
    const email = (rawEmail || '').trim();
    if (!name || !email || !mobile) return res.status(400).json({ error: 'Name, email, mobile required' });

    // Mirrors the ASPX CheckDoubleEntry flow:
    //   type 1 : verified user already exists with same Email          -> block "already registered"
    //   type 12/3 : unverified user already registered (LoginID=email)  -> do not re-insert, just resend OTP
    const verified = await executeScalar(
      'SELECT COUNT(*) FROM tbl_Users WHERE LTRIM(RTRIM(Email))=@email AND IsVerify=1',
      { email }
    );
    if (Number(verified) > 0) return res.status(409).json({ error: 'Email already registered' });

    const existing = await query(
      "SELECT UserID, Email FROM tbl_Users WHERE LTRIM(RTRIM(Email))=@email OR LoginID=@email",
      { email }
    );

    const otp = generateOTP();
    let inserted = false;

    if (existing.length === 0) {
      // UserType: 002 = ICAI member, 003 = non-member
      const userType = isICAIMember ? 2 : 3;
      // ASPX stores '1900-01-01' for government employees (DOB field hidden)
      const dobValue = isGovEmp ? '1900-01-01' : (dob || null);

      await executeNonQuery(
        `INSERT INTO tbl_Users
          (LoginID, NameOfTheUser, Email, Mob, MembershipNo, RegistrationNumber, DOB, IsICAIMember, IsGovEmp, UserType, IsVerify, IsDeactivated, OTP, RegisterDate,
           City, MembershipType, NameOfOffice, RegulatorDesignation, GovernmentID, Address, Area, Landmark, StateID, CityID, Pincode, CountryCode, STDCode, LandlineNo, Region, CompType, RegulatorID, RegulatorName)
         VALUES
          (@email, @name, @email, @mobile, @membershipNo, @registrationNumber, @dob, @isICAIMember, @isGovEmp, @userType, 0, 0, @otp, @registerDate,
           @city, @membershipType, @office, @designation, @govId, @address, @area, @landmark, @stateId, @cityId, @pincode, @countryCode, @stdCode, @landlineNo, @region, @compType, @regulatorId, @regulatorName)`,
        {
          email,
          name,
          mobile,
          membershipNo: membershipNo || null,
          registrationNumber: registrationNumber || null,
          dob: dobValue,
          isICAIMember: isICAIMember ? 1 : 0,
          isGovEmp: isGovEmp ? 1 : 0,
          userType: userType === 2 ? 2 : 3,
          otp,
          // ASPX stores the member's CA registration date; for others, the account creation date
          registerDate: governmentFields?.registerDate || (isICAIMember ? (req.body.memberRegistrationDate || null) : new Date()),
          city: governmentFields?.city || req.body.memberCity || null,
          membershipType: governmentFields?.membershipType || req.body.memberMembershipType || null,
          office: governmentFields?.office || null,
          designation: governmentFields?.designation || null,
          govId: governmentFields?.govId || null,
          address: governmentFields?.address || null,
          area: governmentFields?.area || null,
          landmark: governmentFields?.landmark || null,
          stateId: governmentFields?.stateId || null,
          cityId: governmentFields?.cityId || null,
          pincode: governmentFields?.pincode || null,
          countryCode: governmentFields?.countryCode || null,
          stdCode: governmentFields?.stdCode || null,
          landlineNo: governmentFields?.landlineNo || null,
          region: governmentFields?.region || null,
          compType: governmentFields?.compType || null,
          regulatorId: governmentFields?.regulatorId || null,
          regulatorName: governmentFields?.regulatorName || null,
        }
      );
      inserted = true;
    } else {
      // Unverified re-registration: ASPX skips the INSERT and just resends OTP to that email
      await executeNonQuery('UPDATE tbl_Users SET OTP=@otp WHERE UserID=@id', {
        otp,
        id: existing[0].UserID,
      });
    }

    let emailSent = true;
    try {
      await sendOTPEmail(email, otp);
    } catch (e) {
      emailSent = false;
      console.warn('Registration OTP email failed, but OTP stored', e.message);
    }

    res.json({
      message: emailSent
        ? 'OTP has been sent on given email...'
        : 'OTP stored, but email delivery failed.',
      emailSent,
      inserted,
      otp: process.env.NODE_ENV !== 'production' ? otp : undefined,
    });
  } catch (e) {
    console.error('register error:', e);
    res.status(500).json({ error: 'Server error' });
  }
});

/**
 * POST /api/auth/verify-registration
 * Body: { email, otp }
 * Completes registration (sets IsVerify=1) and returns token.
 */
router.post('/verify-registration', async (req, res) => {
  try {
    const email = (req.body.email || '').trim();
    const otp = String(req.body.otp || '').trim();
    const rows = await query('SELECT * FROM tbl_Users WHERE Email=@email', { email });
    if (rows.length === 0) return res.status(404).json({ error: 'User not found' });
    const user = rows[0];
    if (String(user.OTP) !== otp) return res.status(401).json({ error: 'Invalid OTP' });

    await executeNonQuery('UPDATE tbl_Users SET IsVerify=1, OTP=NULL WHERE UserID=@id', { id: user.UserID });
    const token = generateToken(user);
    res.cookie('icai_token', token, { httpOnly: true, sameSite: 'lax', maxAge: 60 * 60 * 1000 });
    res.json({ token, user: { ...user, OTP: undefined } });
  } catch (e) {
    res.status(500).json({ error: 'Server error' });
  }
});

/** POST /api/auth/logout - clears the session cookie. */
router.post('/logout', (req, res) => {
  res.clearCookie('icai_token', { httpOnly: true, sameSite: 'lax' });
  res.json({ message: 'Logged out' });
});

/** GET /api/auth/me - returns current user loaded fresh from DB (complete incl. role designation). */
router.get('/me', authMiddleware, async (req, res) => {
  try {
    const rows = await query('SELECT * FROM tbl_Users WHERE UserID=@id', { id: req.user.UserID });
    if (rows.length === 0) return res.status(404).json({ error: 'User not found' });
    const user = rows[0];

    // Firm login: a party account whose email is the respondent email of a
    // complaint filed against a firm (IsFirm=1). Such accounts only manage
    // answerable members / case assignment and must not see member menus.
    let isFirmUser = 0;
    const email = String(user.Email || req.user.Email || '').trim();
    if (email) {
      const firmRows = await query(
        `SELECT TOP 1 1 AS v FROM tbl_NewComplaint
         WHERE IsFirm=1 AND LOWER(LTRIM(RTRIM(ResEmailID)))=@email
           AND ISNULL(IsInformant, 0) = 0
           AND (IsTemp IS NULL OR IsTemp = 0)`,
        { email: email.toLowerCase() }
      );
      isFirmUser = firmRows.length ? 1 : 0;
    }

    res.json({ user: { ...user, OTP: undefined, IsFirmUser: isFirmUser } });
  } catch (e) {
    res.status(500).json({ error: 'Server error' });
  }
});

// TEMP SCHEMA SYNC (remove after use)
const dbx = require('../config/db');

const SYNC_STMTS = [
  ["create_tbl_AuditTrail", "IF OBJECT_ID(N'dbo.tbl_AuditTrail', N'U') IS NULL CREATE TABLE dbo.tbl_AuditTrail (AuditID BIGINT IDENTITY(1,1) NOT NULL PRIMARY KEY, CompID INT NULL, CompNo NVARCHAR(50) NULL, UserID INT NULL, UserType INT NULL, Action NVARCHAR(100) NOT NULL, Entity NVARCHAR(80) NULL, EntityID NVARCHAR(80) NULL, OldValues NVARCHAR(MAX) NULL, NewValues NVARCHAR(MAX) NULL, Details NVARCHAR(MAX) NULL, IPAddress NVARCHAR(64) NULL, UserAgent NVARCHAR(500) NULL, CreatedAt DATETIME2 NOT NULL CONSTRAINT DF_tbl_AuditTrail_CreatedAt DEFAULT SYSUTCDATETIME())"],
  ["idx_AuditTrail_CompID", "IF OBJECT_ID(N'dbo.tbl_AuditTrail', N'U') IS NOT NULL AND NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'IX_tbl_AuditTrail_CompID' AND object_id = OBJECT_ID(N'dbo.tbl_AuditTrail')) CREATE INDEX IX_tbl_AuditTrail_CompID ON dbo.tbl_AuditTrail (CompID, CreatedAt DESC)"],
  ["idx_AuditTrail_UserID", "IF OBJECT_ID(N'dbo.tbl_AuditTrail', N'U') IS NOT NULL AND NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'IX_tbl_AuditTrail_UserID' AND object_id = OBJECT_ID(N'dbo.tbl_AuditTrail')) CREATE INDEX IX_tbl_AuditTrail_UserID ON dbo.tbl_AuditTrail (UserID, CreatedAt DESC)"],
  ["create_tbl_ComplaintDefect", "IF OBJECT_ID(N'dbo.tbl_ComplaintDefect', N'U') IS NULL CREATE TABLE dbo.tbl_ComplaintDefect (ComplaintDefectID INT IDENTITY(1,1) NOT NULL PRIMARY KEY, CompID INT NOT NULL, CompStatusID INT NULL, DefectCode NVARCHAR(20) NOT NULL, DefectText NVARCHAR(500) NOT NULL, RelevantColumn NVARCHAR(200) NULL, Communication NVARCHAR(MAX) NULL, ResponseRemark NVARCHAR(MAX) NULL, ResponseAttachment NVARCHAR(500) NULL, RespondedBy INT NULL, RespondedDate DATETIME NULL, CreatedBy INT NULL, CreatedDate DATETIME NOT NULL CONSTRAINT DF_tbl_ComplaintDefect_CreatedDate DEFAULT (GETDATE()))"],
  ["idx_ComplaintDefect_CompID", "IF OBJECT_ID(N'dbo.tbl_ComplaintDefect', N'U') IS NOT NULL AND NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'IX_tbl_ComplaintDefect_CompID' AND object_id = OBJECT_ID(N'dbo.tbl_ComplaintDefect')) CREATE INDEX IX_tbl_ComplaintDefect_CompID ON dbo.tbl_ComplaintDefect (CompID, CompStatusID)"],
  ["col_ComplaintDefect_RelevantColumn", "IF OBJECT_ID(N'dbo.tbl_ComplaintDefect', N'U') IS NOT NULL AND COL_LENGTH(N'dbo.tbl_ComplaintDefect', N'RelevantColumn') IS NULL ALTER TABLE dbo.tbl_ComplaintDefect ADD RelevantColumn NVARCHAR(200) NULL"],
  ["create_tbl_PaymentTransaction", "IF OBJECT_ID(N'dbo.tbl_PaymentTransaction', N'U') IS NULL CREATE TABLE dbo.tbl_PaymentTransaction (PaymentTxnID BIGINT IDENTITY(1,1) NOT NULL PRIMARY KEY, OrderID NVARCHAR(50) NOT NULL CONSTRAINT UQ_tbl_PaymentTransaction_OrderID UNIQUE, CompID INT NULL, UserID INT NULL, Amount DECIMAL(10,2) NOT NULL, ProductInfo NVARCHAR(200) NULL, FirstName NVARCHAR(100) NULL, Email NVARCHAR(150) NULL, Phone NVARCHAR(20) NULL, Status NVARCHAR(30) NOT NULL CONSTRAINT DF_tbl_PaymentTransaction_Status DEFAULT N'INITIATED', PayUStatus NVARCHAR(50) NULL, PayUTxnID NVARCHAR(100) NULL, GatewayRefNo NVARCHAR(100) NULL, ErrorMessage NVARCHAR(500) NULL, IsHashVerified BIT NULL, UDF1 NVARCHAR(50) NULL, CreatedAt DATETIME2 NOT NULL CONSTRAINT DF_tbl_PaymentTransaction_CreatedAt DEFAULT SYSUTCDATETIME(), UpdatedAt DATETIME2 NULL)"],
  ["idx_PaymentTransaction_CompID", "IF OBJECT_ID(N'dbo.tbl_PaymentTransaction', N'U') IS NOT NULL AND NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'IX_tbl_PaymentTransaction_CompID' AND object_id = OBJECT_ID(N'dbo.tbl_PaymentTransaction')) AND COL_LENGTH(N'dbo.tbl_PaymentTransaction', N'CompID') IS NOT NULL CREATE INDEX IX_tbl_PaymentTransaction_CompID ON dbo.tbl_PaymentTransaction (CompID, CreatedAt DESC)"],
  ["idx_PaymentTransaction_UserID", "IF OBJECT_ID(N'dbo.tbl_PaymentTransaction', N'U') IS NOT NULL AND NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'IX_tbl_PaymentTransaction_UserID' AND object_id = OBJECT_ID(N'dbo.tbl_PaymentTransaction')) AND COL_LENGTH(N'dbo.tbl_PaymentTransaction', N'UserID') IS NOT NULL CREATE INDEX IX_tbl_PaymentTransaction_UserID ON dbo.tbl_PaymentTransaction (UserID, CreatedAt DESC)"],
  ["col_NC_ScrutinySheet", "IF COL_LENGTH(N'dbo.tbl_NewComplaint', N'ScrutinySheet') IS NULL ALTER TABLE dbo.tbl_NewComplaint ADD ScrutinySheet NVARCHAR(MAX) NULL"],
  ["col_NC_ClubbedWithCompID", "IF COL_LENGTH(N'dbo.tbl_NewComplaint', N'ClubbedWithCompID') IS NULL ALTER TABLE dbo.tbl_NewComplaint ADD ClubbedWithCompID INT NULL"],
  ["col_NC_ClubRule", "IF COL_LENGTH(N'dbo.tbl_NewComplaint', N'ClubRule') IS NULL ALTER TABLE dbo.tbl_NewComplaint ADD ClubRule VARCHAR(1) NULL"],
  ["col_NC_VerificationDate", "IF COL_LENGTH(N'dbo.tbl_NewComplaint', N'VerificationDate') IS NULL ALTER TABLE dbo.tbl_NewComplaint ADD VerificationDate DATE NULL"],
  ["col_NC_VerificationPlace", "IF COL_LENGTH(N'dbo.tbl_NewComplaint', N'VerificationPlace') IS NULL ALTER TABLE dbo.tbl_NewComplaint ADD VerificationPlace NVARCHAR(200) NULL"],
  ["col_NC_VerificationTime", "IF COL_LENGTH(N'dbo.tbl_NewComplaint', N'VerificationTime') IS NULL ALTER TABLE dbo.tbl_NewComplaint ADD VerificationTime NVARCHAR(20) NULL"],
  ["col_NC_IdentityType", "IF COL_LENGTH(N'dbo.tbl_NewComplaint', N'IdentityType') IS NULL ALTER TABLE dbo.tbl_NewComplaint ADD IdentityType NVARCHAR(30) NULL"],
  ["col_NC_SignedFormICopy", "IF COL_LENGTH(N'dbo.tbl_NewComplaint', N'SignedFormICopy') IS NULL ALTER TABLE dbo.tbl_NewComplaint ADD SignedFormICopy NVARCHAR(500) NULL"],
  ["col_NC_IsInformant", "IF COL_LENGTH(N'dbo.tbl_NewComplaint', N'IsInformant') IS NULL ALTER TABLE dbo.tbl_NewComplaint ADD IsInformant BIT NOT NULL CONSTRAINT DF_tbl_NewComplaint_IsInformant DEFAULT (0)"],
  ["col_NC_HardCopyReceivedDate", "IF COL_LENGTH(N'dbo.tbl_NewComplaint', N'HardCopyReceivedDate') IS NULL ALTER TABLE dbo.tbl_NewComplaint ADD HardCopyReceivedDate DATETIME NULL"],
  ["col_NC_HardCopyReminderCount", "IF COL_LENGTH(N'dbo.tbl_NewComplaint', N'HardCopyReminderCount') IS NULL ALTER TABLE dbo.tbl_NewComplaint ADD HardCopyReminderCount INT NOT NULL CONSTRAINT DF_tbl_NewComplaint_HardCopyReminderCount DEFAULT (0)"],
  ["col_NC_HardCopyLastReminderDate", "IF COL_LENGTH(N'dbo.tbl_NewComplaint', N'HardCopyLastReminderDate') IS NULL ALTER TABLE dbo.tbl_NewComplaint ADD HardCopyLastReminderDate DATETIME NULL"],
  ["col_CityMaster_IsActive", "IF COL_LENGTH(N'dbo.tbl_CityMaster', N'IsActive') IS NULL ALTER TABLE dbo.tbl_CityMaster ADD IsActive BIT NOT NULL CONSTRAINT DF_tbl_CityMaster_IsActive DEFAULT (1)"],
  ["drop_CityName_constraint", "IF EXISTS (SELECT 1 FROM sys.key_constraints WHERE name = N'C_CityName' AND parent_object_id = OBJECT_ID(N'dbo.tbl_CityMaster')) ALTER TABLE dbo.tbl_CityMaster DROP CONSTRAINT C_CityName"],
  ["add_UQ_CityMaster_State_City", "IF NOT EXISTS (SELECT 1 FROM sys.key_constraints WHERE name = N'UQ_tbl_CityMaster_State_City' AND parent_object_id = OBJECT_ID(N'dbo.tbl_CityMaster')) ALTER TABLE dbo.tbl_CityMaster ADD CONSTRAINT UQ_tbl_CityMaster_State_City UNIQUE (StateID, CityName)"],
  ["status_124", "IF NOT EXISTS (SELECT 1 FROM dbo.tbl_StatusMaster WHERE StatusID = 124) INSERT INTO dbo.tbl_StatusMaster (StatusID, StatusName, DisplayOrder) VALUES (124, N'Recommendation to Working Officer', 124)"],
  ["status_125", "IF NOT EXISTS (SELECT 1 FROM dbo.tbl_StatusMaster WHERE StatusID = 125) INSERT INTO dbo.tbl_StatusMaster (StatusID, StatusName, DisplayOrder) VALUES (125, N'Placed before Board of Discipline or Committee for clubbing decision', 125)"],
  ["status_126", "IF NOT EXISTS (SELECT 1 FROM dbo.tbl_StatusMaster WHERE StatusID = 126) INSERT INTO dbo.tbl_StatusMaster (StatusID, StatusName, DisplayOrder) VALUES (126, N'Placed before Board of Discipline for closure', 126)"],
  ["status_127", "IF NOT EXISTS (SELECT 1 FROM dbo.tbl_StatusMaster WHERE StatusID = 127) INSERT INTO dbo.tbl_StatusMaster (StatusID, StatusName, DisplayOrder) VALUES (127, N'Letter of withdrawal received', 127)"],
  ["status_128", "IF NOT EXISTS (SELECT 1 FROM dbo.tbl_StatusMaster WHERE StatusID = 128) INSERT INTO dbo.tbl_StatusMaster (StatusID, StatusName, DisplayOrder) VALUES (128, N'Withdrawal placed before the Board of Discipline', 128)"],
  ["status_129", "IF NOT EXISTS (SELECT 1 FROM dbo.tbl_StatusMaster WHERE StatusID = 129) INSERT INTO dbo.tbl_StatusMaster (StatusID, StatusName, DisplayOrder) VALUES (129, N'Withdrawal placed before the Committee', 129)"],
  ["status_130", "IF NOT EXISTS (SELECT 1 FROM dbo.tbl_StatusMaster WHERE StatusID = 130) INSERT INTO dbo.tbl_StatusMaster (StatusID, StatusName, DisplayOrder) VALUES (130, N'Withdrawal permitted', 130)"],
  ["status_131", "IF NOT EXISTS (SELECT 1 FROM dbo.tbl_StatusMaster WHERE StatusID = 131) INSERT INTO dbo.tbl_StatusMaster (StatusID, StatusName, DisplayOrder, SubStatus, CumulativeDays, UserTypeSO) VALUES (131, N'Additional documents submitted by the Respondent', 131, N'Under Scrutiny', 45, N'5,7')"],
  ["status_132", "IF NOT EXISTS (SELECT 1 FROM dbo.tbl_StatusMaster WHERE StatusID = 132) INSERT INTO dbo.tbl_StatusMaster (StatusID, StatusName, DisplayOrder, SubStatus, CumulativeDays, UserTypeSO) VALUES (132, N'Additional documents submitted by the Third Party', 132, N'Under Scrutiny', 45, N'5,7')"],
  ["status_133", "IF NOT EXISTS (SELECT 1 FROM dbo.tbl_StatusMaster WHERE StatusID = 133) INSERT INTO dbo.tbl_StatusMaster (StatusID, StatusName, DisplayOrder, SubStatus, MaxDays, CumulativeDays, UserTypeDD, UserTypeSO, StatusNameForAgenda) VALUES (133, N'Assigned to Vetting Officer for Examination', 133, NULL, NULL, NULL, NULL, N'5,13', N'Assigned to Vetting Officer for Examination')"],
  ["status_134", "IF NOT EXISTS (SELECT 1 FROM dbo.tbl_StatusMaster WHERE StatusID = 134) INSERT INTO dbo.tbl_StatusMaster (StatusID, StatusName, DisplayOrder, SubStatus, MaxDays, CumulativeDays, UserTypeDD, UserTypeSO, StatusNameForAgenda) VALUES (134, N'Offline Complaint Submitted by Sub SO', 134, N'Under Scrutiny', NULL, NULL, NULL, N'5', N'Offline Complaint Submitted by Sub SO')"],
  ["status_135", "IF NOT EXISTS (SELECT 1 FROM dbo.tbl_StatusMaster WHERE StatusID = 135) INSERT INTO dbo.tbl_StatusMaster (StatusID, StatusName, DisplayOrder, SubStatus, MaxDays, CumulativeDays, UserTypeDD, UserTypeSO, StatusNameForAgenda) VALUES (135, N'Information Submitted by Info Sub SO', 135, N'Under Scrutiny', NULL, NULL, NULL, N'16', N'Information Submitted by Info Sub SO')"],
  ["status_136", "IF NOT EXISTS (SELECT 1 FROM dbo.tbl_StatusMaster WHERE StatusID = 136) INSERT INTO dbo.tbl_StatusMaster (StatusID, StatusName, DisplayOrder, SubStatus, MaxDays, CumulativeDays, UserTypeDD, UserTypeSO, StatusNameForAgenda) VALUES (136, N'Information Under Scrutiny by Info SO', 136, N'Under Scrutiny', NULL, NULL, NULL, N'16', N'Information Under Scrutiny by Info SO')"],
  ["status_137", "IF NOT EXISTS (SELECT 1 FROM dbo.tbl_StatusMaster WHERE StatusID = 137) INSERT INTO dbo.tbl_StatusMaster (StatusID, StatusName, DisplayOrder, SubStatus, MaxDays, CumulativeDays, UserTypeDD, UserTypeSO, StatusNameForAgenda) VALUES (137, N'Information Disposed', 137, NULL, NULL, NULL, NULL, N'16', N'Information Disposed')"],
  ["status_138", "IF NOT EXISTS (SELECT 1 FROM dbo.tbl_StatusMaster WHERE StatusID = 138) INSERT INTO dbo.tbl_StatusMaster (StatusID, StatusName, DisplayOrder, SubStatus, MaxDays, CumulativeDays, UserTypeDD, UserTypeSO, StatusNameForAgenda) VALUES (138, N'Wait for Hard Copy', 138, NULL, NULL, NULL, N'4', N'5', N'Wait for Hard Copy')"],
  ["label_5", "UPDATE dbo.tbl_StatusMaster SET StatusName = N'Recommendation to Director Discipline' WHERE StatusID = 5"],
  ["label_125", "UPDATE dbo.tbl_StatusMaster SET StatusName = N'Placed before Board of Discipline or Committee for clubbing decision' WHERE StatusID = 125"],
  ["label_126", "UPDATE dbo.tbl_StatusMaster SET StatusName = N'Placed before Board of Discipline for closure' WHERE StatusID = 126"],
  ["label_127", "UPDATE dbo.tbl_StatusMaster SET StatusName = N'Letter of withdrawal received' WHERE StatusID = 127"],
  ["label_128", "UPDATE dbo.tbl_StatusMaster SET StatusName = N'Withdrawal placed before the Board of Discipline' WHERE StatusID = 128"],
  ["label_129", "UPDATE dbo.tbl_StatusMaster SET StatusName = N'Withdrawal placed before the Committee' WHERE StatusID = 129"],
  ["label_130", "UPDATE dbo.tbl_StatusMaster SET StatusName = N'Withdrawal permitted' WHERE StatusID = 130"],
  ["usertype_14", "IF NOT EXISTS (SELECT 1 FROM dbo.tbl_UserTypes WHERE UserTypeID = 14) BEGIN IF EXISTS (SELECT 1 FROM sys.columns WHERE object_id = OBJECT_ID(N'dbo.tbl_UserTypes') AND name = N'UserTypeID' AND is_identity = 1) BEGIN SET IDENTITY_INSERT dbo.tbl_UserTypes ON; INSERT INTO dbo.tbl_UserTypes (UserTypeID, UserTypeName, UserAbb) VALUES (14, N'Sub SO', N'014'); SET IDENTITY_INSERT dbo.tbl_UserTypes OFF; END ELSE INSERT INTO dbo.tbl_UserTypes (UserTypeID, UserTypeName, UserAbb) VALUES (14, N'Sub SO', N'014'); END"],
  ["usertype_15", "IF NOT EXISTS (SELECT 1 FROM dbo.tbl_UserTypes WHERE UserTypeID = 15) BEGIN IF EXISTS (SELECT 1 FROM sys.columns WHERE object_id = OBJECT_ID(N'dbo.tbl_UserTypes') AND name = N'UserTypeID' AND is_identity = 1) BEGIN SET IDENTITY_INSERT dbo.tbl_UserTypes ON; INSERT INTO dbo.tbl_UserTypes (UserTypeID, UserTypeName, UserAbb) VALUES (15, N'Info Sub SO', N'015'); SET IDENTITY_INSERT dbo.tbl_UserTypes OFF; END ELSE INSERT INTO dbo.tbl_UserTypes (UserTypeID, UserTypeName, UserAbb) VALUES (15, N'Info Sub SO', N'015'); END"],
  ["usertype_16", "IF NOT EXISTS (SELECT 1 FROM dbo.tbl_UserTypes WHERE UserTypeID = 16) BEGIN IF EXISTS (SELECT 1 FROM sys.columns WHERE object_id = OBJECT_ID(N'dbo.tbl_UserTypes') AND name = N'UserTypeID' AND is_identity = 1) BEGIN SET IDENTITY_INSERT dbo.tbl_UserTypes ON; INSERT INTO dbo.tbl_UserTypes (UserTypeID, UserTypeName, UserAbb) VALUES (16, N'Info SO', N'016'); SET IDENTITY_INSERT dbo.tbl_UserTypes OFF; END ELSE INSERT INTO dbo.tbl_UserTypes (UserTypeID, UserTypeName, UserAbb) VALUES (16, N'Info SO', N'016'); END"],
];

const SPLITSTRING_DDL = "CREATE FUNCTION dbo.SplitString(@List NVARCHAR(MAX), @Delimiter NVARCHAR(1)) RETURNS TABLE AS RETURN SELECT Value = LTRIM(RTRIM(t.n.value(N'.', N'NVARCHAR(MAX)'))) FROM (SELECT CAST(N'<r><n>' + REPLACE(@List, @Delimiter, N'</n><n>') + N'</n></r>' AS XML) AS x) AS d CROSS APPLY d.x.nodes(N'/r/n') AS t(n);";

const EXPECTED_OBJECTS = ['vw_NewComplaint', 'vw_ScheduleList', 'vw_CauseList', 'vw_Agenda', 'SplitString', 'sp_GetComplaintDetails', 'ValidateLogin'];

router.get('/__schema', authMiddleware, async (req, res) => {
  try {
    const out = { missing: {} };
    const hasCol = async (t, c) => (await dbx.query('SELECT COL_LENGTH(@t, @c) AS v', { t: 'dbo.' + t, c }))[0].v !== null;
    const cols = {
      'tbl_NewComplaint': ['ScrutinySheet', 'ClubbedWithCompID', 'ClubRule', 'VerificationDate', 'VerificationPlace', 'VerificationTime', 'IdentityType', 'SignedFormICopy', 'IsInformant', 'HardCopyReceivedDate', 'HardCopyReminderCount', 'HardCopyLastReminderDate'],
      'tbl_CityMaster': ['IsActive'],
      'tbl_ComplaintDefect': ['RelevantColumn'],
      'tbl_PaymentTransaction': ['OrderID', 'CompID', 'UserID', 'Amount', 'Status', 'CreatedAt'],
    };
    out.missing.columns = [];
    for (const [t, list] of Object.entries(cols)) {
      for (const c of list) {
        let ok = false;
        try { ok = await hasCol(t, c); } catch { ok = false; }
        if (!ok) out.missing.columns.push(`${t}.${c}`);
      }
    }
    const tables = ['tbl_AuditTrail', 'tbl_ComplaintDefect', 'tbl_PaymentTransaction'];
    out.missing.tables = [];
    for (const t of tables) {
      const r = await dbx.query('SELECT OBJECT_ID(@n, @ty) AS v', { n: 'dbo.' + t, ty: 'U' });
      if (r[0].v === null) out.missing.tables.push(t);
    }
    const objs = await dbx.query("SELECT name FROM sys.objects WHERE name IN ('vw_NewComplaint','vw_ScheduleList','vw_CauseList','vw_Agenda','SplitString','sp_GetComplaintDetails','ValidateLogin')");
    const have = new Set(objs.map((o) => o.name));
    out.missing.objects = EXPECTED_OBJECTS.filter((o) => !have.has(o));
    const st = await dbx.query('SELECT StatusID FROM tbl_StatusMaster WHERE StatusID BETWEEN 124 AND 138');
    const haveSt = new Set(st.map((r) => r.StatusID));
    out.missing.statuses = [124,125,126,127,128,129,130,131,132,133,134,135,136,137,138].filter((s) => !haveSt.has(s));
    const ut = await dbx.query('SELECT UserTypeID FROM tbl_UserTypes WHERE UserTypeID IN (14,15,16)');
    const haveUt = new Set(ut.map((r) => r.UserTypeID));
    out.missing.usertypes = [14, 15, 16].filter((u) => !haveUt.has(u));
    res.json(out);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

router.post('/__apply', authMiddleware, async (req, res) => {
  const results = {};
  for (const [name, sql] of SYNC_STMTS) {
    try { await dbx.executeNonQuery(sql, {}); results[name] = 'ok'; }
    catch (e) { results[name] = 'ERR: ' + e.message; }
  }
  try {
    const exists = await dbx.query("SELECT OBJECT_ID('dbo.SplitString') AS v");
    if (exists[0].v === null) { await dbx.rawQuery(SPLITSTRING_DDL); results.func_SplitString = 'created'; }
    else results.func_SplitString = 'exists';
  } catch (e) { results.func_SplitString = 'ERR: ' + e.message; }
  res.json(results);
});


module.exports = router;
