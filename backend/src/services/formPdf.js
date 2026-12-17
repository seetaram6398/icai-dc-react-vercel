const fs = require('fs');
const fontkit = require('@pdf-lib/fontkit');
const { PDFDocument, StandardFonts, rgb } = require('pdf-lib');
const { query } = require('../config/db');
const { readDocumentBytes } = require('./documents');
const { buildDefectSheet } = require('./defectSheetPdf');
const { statusText } = require('../utils/statusText');
const A4 = [595.28, 841.89];
const M = 45;
const CW = A4[0] - M * 2;

const NAVY = rgb(0.13, 0.21, 0.31);
const DARK = rgb(0.15, 0.18, 0.22);
const GRAY = rgb(0.45, 0.45, 0.45);
const WHITE = rgb(1, 1, 1);
const LINE = rgb(0.6, 0.6, 0.6);

const PAY_MODE_LABELS = { 2: 'NEFT', 3: 'Net Banking', 4: 'DD' };
const IMAGE_EXT = ['png', 'jpg', 'jpeg'];
const PAD = 5;

function wrapLines(font, size, text, maxWidth) {
  const out = [];
  for (const raw of String(text == null ? '' : text).split('\n')) {
    const words = raw.split(/\s+/).filter(Boolean);
    if (!words.length) {
      out.push('');
      continue;
    }
    let line = '';
    for (const w of words) {
      const cand = line ? `${line} ${w}` : w;
      if (line && font.widthOfTextAtSize(cand, size) > maxWidth) {
        out.push(line);
        line = w;
      } else {
        line = cand;
      }
    }
    if (line) out.push(line);
  }
  return out.length ? out : [''];
}

const sanitize = (v) => {
  if (v === null || v === undefined || v === '') return '';
  return String(v);
};

const fmtD = (v) => (v ? new Date(v).toLocaleDateString('en-GB') : '');

function band(page, y, h, color) {
  page.drawRectangle({ x: 0, y: y - h, width: A4[0], height: h, color: color || NAVY });
}

function scaleToFit(imgWidth, imgHeight, maxW, maxH) {
  const scale = Math.min(maxW / imgWidth, maxH / imgHeight, 1);
  return { w: imgWidth * scale, h: imgHeight * scale };
}

/**
 * Build the merged PDF for one complaint:
 *   - The official APPENDIX-I / Form A template (Rule 3(1)) reproduced with the
 *     same bordered-table structure as the legacy ASPX ComplaintForm.html.
 *   - Every uploaded document appended, with the document's name printed
 *     at the top of each of its pages.
 * Footer "Page i of N" is stamped on every page.
 */
async function buildComplaintPdf(id, opts) {
  const includeHistory = !!(opts && opts.includeHistory);
  const rows = await query(
    `SELECT nc.*, sm.StatusName, ct.CompTypeName, ct.IsGov AS IsGovType, pm.PaymentModeName,
            u.NameOfTheUser AS ComplainantName, u.Email AS ComplainantEmail, u.Mob AS ComplainantMobile,
            u.MembershipNo AS CompMembershipNo, u.Address AS ComplainantAddress, u.Area AS ComplainantArea,
            u.Landmark AS ComplainantLandmark, u.City AS ComplainantCity, u.Pincode AS ComplainantPincode,
            u.CountryCode AS ComplainantCountryCode, u.STDCode AS ComplainantSTDCode, u.LandlineNo AS ComplainantLandline,
            sc.StateName AS CompStateName, cc.CityName AS CompCityName,
            sr.StateName AS ResCommStateName, cr.CityName AS ResCommCityName,
            pfState.StateName AS FirmProfStateName, pfCity.CityName AS FirmProfCityName
     FROM tbl_NewComplaint nc
     LEFT JOIN tbl_StatusMaster sm ON nc.StatusID = sm.StatusID
     LEFT JOIN tbl_CompType ct ON nc.CompType = ct.CompTypeID
     LEFT JOIN tbl_PaymentMode pm ON nc.PaymentMode = pm.PaymentModeID
     LEFT JOIN tbl_Users u ON nc.UserID = u.UserID
     LEFT JOIN tbl_StateMaster sc ON nc.StateID = sc.StateID
     LEFT JOIN tbl_CityMaster cc ON nc.CityID = cc.CityID
     LEFT JOIN tbl_StateMaster sr ON nc.RStateID = sr.StateID
     LEFT JOIN tbl_CityMaster cr ON nc.RCityID = cr.CityID
     LEFT JOIN tbl_StateMaster pfState ON nc.FirmProfStateID = pfState.StateID
     LEFT JOIN tbl_CityMaster pfCity ON nc.FirmProfCityID = pfCity.CityID
     WHERE nc.CompID=@id`,
    { id }
  );
  if (rows.length === 0) return null;
  const c = rows[0];
  const isInformation = Number(c.IsInformant) === 1;

  const factPersons = await query('SELECT * FROM tbl_FactPersons WHERE CompID=@id', { id });
  const answerable = await query('SELECT * FROM tbl_AnswerableMember WHERE CompID=@id', { id });
  const schedules = await query(
    `SELECT ScheduleName, PartNo, ItemName, Miscondate, MisconductDate, MisconductDateTo
     FROM vw_ScheduleList WHERE CompID=@id`,
    { id }
  );
  const docs = await query('SELECT CompAttachID, DocumentID, DocURL FROM tbl_ComplaintDocument WHERE CompID=@id', { id });
  let history = [];
  if (!isInformation && includeHistory) {
    history = await query(
      `SELECT cs.StatusDate, cs.StatusID, cs.Remarks, cs.Attachment, cs.CommonField, cs.ExtensionTime,
              sm.StatusName, u.NameOfTheUser AS ByUserName
       FROM tbl_ComplaintStatus cs
       INNER JOIN tbl_StatusMaster sm ON cs.StatusID = sm.StatusID
       LEFT JOIN tbl_Users u ON cs.UserID = u.UserID
       WHERE cs.CompaintID=@id ORDER BY cs.CompStatusID`,
      { id }
    );
  }

  // Rule 5(5) defects communicated by the SO and the complainant's rectification.
  // Only the latest defect cycle is shown on the form; older cycles stay on
  // record in tbl_ComplaintDefect and are never deleted.
  let defects = [];
  try {
    const latestDefectCycle = await query(
      'SELECT TOP 1 CompStatusID FROM tbl_ComplaintDefect WHERE CompID=@id ORDER BY CompStatusID DESC',
      { id }
    );
    if (latestDefectCycle.length) {
      defects = await query(
        `SELECT * FROM tbl_ComplaintDefect
         WHERE CompID=@id AND CompStatusID=@csid ORDER BY ComplaintDefectID`,
        { id, csid: Number(latestDefectCycle[0].CompStatusID) }
      );
    }
  } catch (defectErr) {
    console.error('load complaint defects for pdf error:', defectErr.message);
  }

  // Attachments appended after the form. Each one carries the caption of the
  // section it came from, so the merged PDF shows a meaningful title on every
  // appended page instead of the raw uploaded file name.
  const attachments = [];
  const seen = new Set();
  const addAttachment = (value, title) => {
    if (!value) return;
    const rel = String(value).replace(/\\/g, '/');
    if (!rel || seen.has(rel)) return;
    seen.add(rel);
    attachments.push({ rel, title });
  };
  // The signed "charges" / particulars-of-allegations document belongs
  // immediately after Form I. Add it before the general evidence documents so
  // the compiled PDF follows the same order as the form itself. The file is
  // only merged, never moved or deleted from storage.
  addAttachment(c.BriefAttachment, 'Particulars of Allegations');
  docs.forEach((r) => {
    const docName = sanitize(r.DocumentID).trim();
    addAttachment(r.DocURL, /^na$/i.test(docName) || !docName ? 'Document/Evidence' : `Document/Evidence - ${docName}`);
  });
  addAttachment(c.RegulatorAttachment, 'Authorization Letter');
  addAttachment(c.InvestigatingReport, 'Investigation Report');
  // The complainant's identity proof is embedded in the form itself; it and the
  // signature must not be appended again as full-page images at the end.
  const attach = attachments;

  const doc = await PDFDocument.create();
  doc.registerFontkit(fontkit);
  const fontB = await doc.embedFont(StandardFonts.HelveticaBold);
  const fontR = await doc.embedFont(StandardFonts.Helvetica);
  let infoFont = fontR;
  let infoFontB = fontB;
  if (isInformation) {
    const readFont = (p) => {
      try { return fs.readFileSync(p); } catch (_) { return null; }
    };
    const cal = readFont('C:/Windows/Fonts/calibri.ttf');
    const calB = readFont('C:/Windows/Fonts/calibrib.ttf');
    if (cal) infoFont = await doc.embedFont(cal, { subset: true });
    if (calB) infoFontB = await doc.embedFont(calB, { subset: true });
  }

  // ---- Embed form images (identity proof only) ----
  const readImage = async (value, kind) => {
    if (!value) return null;
    const read = await readDocumentBytes(String(value).replace(/\\/g, '/'));
    if (!read) return null;
    const ext = String(read.rel).split('.').pop().toLowerCase();
    if (!IMAGE_EXT.includes(ext)) return null;
    try {
      const img = ext === 'png' ? await doc.embedPng(read.bytes) : await doc.embedJpg(read.bytes);
      return { obj: img, w: img.width, h: img.height, kind };
    } catch (e) {
      return null;
    }
  };
  // Only the identity proof belongs in the generated Form I. The complainant's
  // signature stays on the physical hard copy and is never embedded here.
  const [aadharImg] = await Promise.all([
    readImage(c.AadharPhoto, 'aadhar'),
  ]);

  let page = doc.addPage(A4);
  let y = A4[1] - M;

  function ensureSpace(needed) {
    if (y - needed < M) {
      page = doc.addPage(A4);
      y = A4[1] - M;
    }
  }

  // ======================================================================
  // Table engine - mirrors ComplaintForm.html (bordered 3-column layout)
  // ======================================================================
  const COLS = [CW * 0.06, CW * 0.43, CW * 0.51]; // 6% | 43% | 51%
  const detail = (v) => sanitize(v) || '—';

  // Prepare a simple text cell (wrapped at build time).
  function tcell(w, text, opts) {
    const o = opts || {};
    const size = o.size || 8.5;
    const font = o.font || (o.bold ? fontB : fontR);
    const lines = wrapLines(font, size, text == null ? '' : String(text), Math.max(4, w - 2 * PAD));
    const h = Math.max(14, lines.length * (size + 1.5) + 2 * PAD);
    return {
      w, size, font, bold: !!o.bold, italic: !!o.italic, color: o.color || DARK, lines, h,
      align: o.align || 'l', noBorder: !!o.noBorder, borderColor: o.borderColor, borderWidth: o.borderWidth,
    };
  }

  // Image cell (single image or two side-by-side images).
  function icell(w, images, maxW, maxH) {
    const imgs = (images || []).filter(Boolean).map((im) => {
      const s = scaleToFit(im.w, im.h, maxW, maxH);
      return { ...im, ...s };
    });
    const h = imgs.length ? Math.max(...imgs.map((i) => i.h)) + 2 * PAD : 16;
    return { w, images: imgs, h };
  }

  // Nested bordered table cell.
  function ncell(w, colWs, dataRows) {
    const rowsLike = dataRows.map((r) => {
      const span = r.length === 1;
      const filled = span ? [r[0], ...colWs.slice(1).map(() => '')] : r;
      return {
        span,
        cells: filled.map((cellV, ci) => {
          const size = 8;
          const font = fontR;
          const cellW = span ? colWs.reduce((a, b) => a + b, 0) : colWs[ci];
          const lines = wrapLines(font, size, cellV == null ? '' : String(cellV), Math.max(4, cellW - 2 * PAD));
          return { size, font, lines };
        }),
      };
    });
    const rowHs = rowsLike.map((r) =>
      Math.max(...r.cells.map((cellV, i) => Math.max(12, cellV.lines.length * (cellV.size + 1.5) + 2 * PAD)))
    );
    const total = rowHs.reduce((a, b) => a + b, 0) + 2 * PAD;
    return { w, nested: { colWs, rowsLike, rowHs }, h: total };
  }

  // Row = { cells, span? } -> compute canvas height and draw.
  function drawCellBox(x, yTop, w, h, cell) {
    if (!cell.noBorder) {
      page.drawRectangle({
        x, y: yTop - h, width: w, height: h,
        borderColor: cell.borderColor || LINE,
        borderWidth: cell.borderWidth || 0.6,
      });
    }
    if (cell.images) {
      const totalW = cell.images.reduce((a, im) => a + im.w, 0) + Math.max(0, cell.images.length - 1) * 6;
      let ix = cell.align === 'r'
        ? x + w - PAD - totalW
        : x + Math.max((w - totalW) / 2, PAD);
      const top = yTop - PAD;
      cell.images.forEach((im) => {
        page.drawImage(im.obj, { x: ix, y: top - im.h, width: im.w, height: im.h });
        ix += im.w + 6;
      });
      return;
    }
    if (cell.nested) {
      const n = cell.nested;
      let yy = yTop - PAD;
      n.rowsLike.forEach((r, ri) => {
        let cx = x + PAD;
        const rowH = n.rowHs[ri];
        if (r.span) {
          const wAll = n.colWs.reduce((a, b) => a + b, 0);
          page.drawRectangle({ x: cx, y: yy - rowH, width: wAll, height: rowH, borderWidth: 0.5, borderColor: LINE });
          r.cells[0].lines.forEach((ln, li) => {
            page.drawText(ln, { x: cx + 3, y: yy - PAD - 8 - li * 9.5, size: 8, font: fontR, color: DARK });
          });
          yy -= rowH;
          return;
        }
        r.cells.forEach((cv, ci) => {
          page.drawRectangle({ x: cx, y: yy - rowH, width: n.colWs[ci], height: rowH, borderWidth: 0.5, borderColor: LINE });
          cv.lines.forEach((ln, li) => {
            page.drawText(ln, { x: cx + 3, y: yy - PAD - cv.size - li * (cv.size + 1.5), size: cv.size, font: cv.font, color: DARK });
          });
          cx += n.colWs[ci];
        });
        yy -= rowH;
      });
      return;
    }
    const lines = cell.lines || [];
    if (!lines.length) return;
    lines.forEach((ln, i) => {
      const textW = cell.font.widthOfTextAtSize(ln, cell.size);
      const tx = cell.align === 'c'
        ? x + (w - textW) / 2
        : cell.align === 'r'
          ? x + w - PAD - textW
          : x + PAD;
      page.drawText(ln, { x: tx, y: yTop - PAD - cell.size - i * (cell.size + 1.5), size: cell.size, font: cell.font, color: cell.color });
    });
  }

  function rowHeight(cells) {
    return Math.max(...cells.map((c) => c.h));
  }

  function renderRows(rowsArr) {
    for (const r of rowsArr) {
      const finalH = rowHeight(r.cells);
      ensureSpace(finalH + 2);
      let x = M;
      let drawn = 0;
      r.cells.forEach((c, i) => {
        const isLast = i === r.cells.length - 1;
        const w = isLast ? CW - drawn : c.w;
        drawCellBox(x, y, w, finalH, c);
        x += w;
        drawn += w;
      });
      y -= finalH;
    }
  }

  function headingRow(num, label) {
    renderRows([
      {
        cells: [num ? tcell(COLS[0], num, { bold: true }) : tcell(COLS[0], ''), tcell(COLS[1] + COLS[2], label, { bold: true })],
      },
    ]);
  }

  function historyTable(history) {
    const widths = [CW * 0.08, CW * 0.16, CW * 0.2, CW * 0.3, CW * 0.14, CW * 0.12];
    const rowsList = [
      {
        cells: widths.map((w, i) =>
          tcell(w, ['S.No', 'Date', 'Status', 'Remarks', 'File', 'By'][i], { bold: true })
        ),
      },
    ];
    history.forEach((h, i) => {
      rowsList.push({
        cells: [
          tcell(widths[0], String(i + 1)),
          tcell(widths[1], fmtD(h.StatusDate)),
          tcell(widths[2], statusText(String(h.StatusName || '')) || String(h.StatusName || '—')),
          tcell(widths[3], String(h.Remarks || '—')),
          tcell(widths[4], h.Attachment ? String(h.Attachment).split(/[\\/]/).pop() : '—'),
          tcell(widths[5], String(h.ByUserName || '—')),
        ],
      });
    });
    if (!history.length) rowsList.push({ cells: [tcell(CW, 'No status recorded.', {})] });
    renderRows(rowsList);
  }

  // ======================================================================
  // Form A - data preparation
  // ======================================================================
  // Use the master flag so every government/regulatory complaint type (including
  // 'Regulatory Authority') is treated consistently for the fee-exempt row.
  const isGovType = Number(c.IsGovType) === 1;
  const isIndividual = String(c.CompTypeName || '').trim().toLowerCase() === 'individual';
  const isFirm = Number(c.IsFirm) === 1;

  const verificationDate = c.VerificationDate ? new Date(c.VerificationDate) : (c.EntryDate ? new Date(c.EntryDate) : null);
  const verificationDay = verificationDate && !Number.isNaN(verificationDate.getTime())
    ? String(verificationDate.getDate()).padStart(2, '0')
    : '________';
  const verificationMonthYear = verificationDate && !Number.isNaN(verificationDate.getTime())
    ? verificationDate.toLocaleDateString('en-GB', { month: 'long', year: 'numeric' })
    : '________';
  const verificationTime = detail(c.VerificationTime) || '________';
  const verificationPlace = detail(c.VerificationPlace) || detail(c.CompCityName) || '________';

  const compAddressLines = [c.Address, c.Area, c.Landmark].filter((v) => sanitize(v));
  const compAddressFull = compAddressLines.join('\n');
  const compStateCity = [c.CompStateName, c.CompCityName].filter((v) => sanitize(v)).join(', ');
  const compPin = detail(c.Pincode);
  const mrn = sanitize(c.CompMembershipNo);

  const resNameCaption = isFirm ? 'Full Name of the Firm' : 'Full Name of the Member';
  const regMemNoCaption = isFirm ? 'Firm Registration number' : 'Membership Number';

  // ----- Nested tables -----
  const answerableRows = answerable.map((m, i) => [i + 1, sanitize(m.MemName), sanitize(m.MemMobileNo), sanitize(m.MemEmailID)]);
  const ansCols = ncell(COLS[2], [COLS[2] * 0.1, COLS[2] * 0.38, COLS[2] * 0.2, COLS[2] * 0.32], answerableRows.length ? answerableRows : [['No members answerable.']]);

  const scheduleRows = schedules.map((s, i) => [i + 1, sanitize(s.ScheduleName), sanitize(s.PartNo), sanitize(s.ItemName)]);
  const schCols = ncell(COLS[2], [COLS[2] * 0.1, COLS[2] * 0.34, COLS[2] * 0.16, COLS[2] * 0.4], scheduleRows.length ? scheduleRows : [['No schedule selected.']]);

  const dateRows = schedules.map((s, i) => [i + 1, s.MisconductDate ? fmtD(s.MisconductDate) : '—', s.MisconductDateTo ? fmtD(s.MisconductDateTo) : '—']);
  const dateCols = ncell(COLS[2], [COLS[2] * 0.12, COLS[2] * 0.42, COLS[2] * 0.46], dateRows.length ? dateRows : [['No dates recorded.']]);

  const personRows = factPersons.map((p, i) => [i + 1, sanitize(p.PersonName), sanitize(p.PersonMobile), sanitize(p.PersonEmail)]);
  const personCols = ncell(COLS[2], [COLS[2] * 0.1, COLS[2] * 0.38, COLS[2] * 0.2, COLS[2] * 0.32], personRows.length ? personRows : [['No person(s) recorded.']]);

  const evidenceLines = docs.length
    ? docs.map((d, i) => {
        const docName = sanitize(d.DocumentID).trim();
        const caption = /^na$/i.test(docName) || !docName ? 'Document/Evidence' : `Document/Evidence - ${docName}`;
        return `${['i', 'ii', 'iii', 'iv', 'v', 'vi', 'vii', 'viii', 'ix', 'x'][i] || `${i + 1}.`}  ${caption}`;
      })
    : [];

  const formRowsStart = isInformation
    ? [
        { cells: [tcell(CW, 'INFORMATION', { bold: true, size: 13, align: 'c' })], h: 24 },
        { cells: [tcell(CW, 'Register of Information', { bold: true, size: 12, align: 'c' })], h: 22 },
        { cells: [tcell(CW, `Information No. : ${detail(c.CompNo)}`, { bold: true, size: 10, align: 'c', color: NAVY })], h: 22 },
      ]
    : [
        { cells: [tcell(CW, 'APPENDIX – I', { bold: true, size: 13, align: 'c' })], h: 24 },
        { cells: [tcell(CW, `Form ${sanitize(c.FormType) || 'A'}`, { bold: true, size: 13, align: 'c' })], h: 22 },
        { cells: [tcell(CW, '[See Rule 3 (1)]', { italic: true, size: 10.5, align: 'c' })], h: 20 },
        { cells: [tcell(CW, 'Form for Filing a Complaint under Section 21', { bold: true, size: 11.5, align: 'c' })], h: 24 },
        { cells: [tcell(CW, `Complaint No. : ${detail(c.CompNo)}`, { bold: true, size: 10, align: 'c', color: NAVY })], h: 22 },
      ];

  const formRowsBody = [
    // 1. Particulars of the Complainant
    { cells: [tcell(COLS[0], '1.', { bold: true }), tcell(COLS[1] + COLS[2], isInformation ? 'Particulars of the Informant' : 'Particulars of the Complainant', { bold: true })] },
    { cells: [
      tcell(COLS[0], '(a)(*)'),
      tcell(COLS[1], 'Full Name:\nIf the Complainant is a Member of the Institute of the Chartered Accountants of India, specify MRN;\nIf the Complainant is a Firm registered with the Institute of the Chartered Accountants of India, specify FRN and attach a certified copy of authorization by the partners/ Managing partner, if he is empowered;\nIf the Complainant is a Firm other than a CA firm, specify Firm Registration number, if any and attach a certified copy of authorization by the partners/ Managing partner, if he is empowered;\nIf the Complainant is a Company registered under the Companies Act, specify CIN and attach a certified copy of Board resolution;\nIf the Complainant is a Government Department, Government Agency, Statutory Authority, attach the authorization in terms of Rule -----\nIf the Complainant is any other entity, specify Registration number of the entity, if any. Attach a certified copy of resolution of such governing body or managing committee of such entity;', { size: 7.5 }),
      tcell(COLS[2], [detail(c.Name), mrn ? `(MRN: ${mrn})` : '', c.RegulatorAttachment ? 'View Letter of Authority' : ''].filter(Boolean).join('\n'), { bold: true }),
    ]},
    { cells: [
      tcell(COLS[0], '(b)(*)'),
      tcell(COLS[1], 'Address'),
      tcell(COLS[2], `${compAddressFull ? `${compAddressFull}\n` : ''}${compStateCity ? `${compStateCity}\n` : ''}PIN: ${compPin}`),
    ]},
    { cells: [
      tcell(COLS[0], '(c)(*)'),
      tcell(COLS[1], 'Address for Communication'),
      tcell(COLS[2], `${compAddressFull ? `${compAddressFull}\n` : ''}${compStateCity ? `${compStateCity}\n` : ''}PIN : ${compPin}`),
    ]},
    { cells: [
      tcell(COLS[0], '(d)(*)'),
      tcell(COLS[1], 'Mobile Number (with Country Code) and / or Landline Number (STD Code)'),
      tcell(COLS[2], `${detail(c.CountryCode)} ${detail(c.MobileNo)} / (${detail(c.STDCode)}) ${detail(c.LandLineNo)}`),
    ]},
    { cells: [
      tcell(COLS[0], '(e)'),
      tcell(COLS[1], 'E-mail Id'),
      tcell(COLS[2], detail(c.EmailID)),
    ]},
    { cells: [
      tcell(COLS[0], '(f)(*)'),
      tcell(COLS[1], 'Photo Identity & Address Proof (along with ID number)\n(Please attach a self-attested copy of either of Aadhar card or Voter ID card or Passport or any document issued by Central or State Government)'),
      icell(COLS[2], [aadharImg], 96, 100),
    ]},

    // 2. Particulars of the Respondent
    { cells: [tcell(COLS[0], '2', { bold: true }), tcell(COLS[1] + COLS[2], 'Particulars of the Respondent', { bold: true })] },
    { cells: [
      tcell(COLS[0], '(a)(*)'),
      tcell(COLS[1], resNameCaption),
      tcell(COLS[2], detail(c.ResName)),
    ]},
    { cells: [
      tcell(COLS[0], '(b)'),
      tcell(COLS[1], regMemNoCaption),
      tcell(COLS[2], `${detail(isFirm ? c.FirmNo : c.ResRegistrationNo)}${isFirm ? ` ${detail(c.ResRegistrationNo)}` : ''}`),
    ]},
    { cells: [
      tcell(COLS[0], '(c)'),
      tcell(COLS[1], 'Professional Address'),
      tcell(COLS[2], detail(c.ResProfAddress)),
    ]},
    { cells: [
      tcell(COLS[0], '(d)(*)'),
      tcell(COLS[1], 'Address for Communication'),
      tcell(COLS[2], detail(c.ResCommAddress)),
    ]},
    { cells: [
      tcell(COLS[0], '(e)'),
      tcell(COLS[1], 'Mobile Number with Country code and / or Landline Number with STD Code'),
      tcell(COLS[2], `${detail(c.ResCountryCode)} ${detail(c.ResMobileNo)} / (${detail(c.ResSTDCode)}) ${detail(c.ResLandlineNo)}`),
    ]},
    { cells: [
      tcell(COLS[0], '(f)'),
      tcell(COLS[1], 'E-mail Id'),
      tcell(COLS[2], detail(c.ResEmailID)),
    ]},

    // 3. Members Answerable
    { cells: [tcell(COLS[0], '3', { bold: true }), tcell(COLS[1], 'Members Answerable', { bold: true }), ansCols] },

    // 4. Particulars of Complaint
    { cells: [tcell(COLS[0], '4', { bold: true }), tcell(COLS[1] + COLS[2], isInformation ? 'Particulars of Information' : 'Particulars of Allegations', { bold: true })] },
    { cells: [
      tcell(COLS[0], '(a)(*)'),
      tcell(COLS[1], 'Brief Statement of facts'),
      tcell(COLS[2], `${detail(c.BriefStatement)}${c.BriefAttachment ? '\nDocument: Particulars of Allegations' : ''}`),
    ]},
    { cells: [
      tcell(COLS[0], '(b)(*)'),
      tcell(COLS[1], 'Particulars of the alleged Professional or other misconduct'),
      tcell(COLS[2], `${detail(c.ParticularMisconduct)}${c.MisconductAttachment ? '\nDocument: Particular of Misconduct' : ''}`),
    ]},
    { cells: [
      tcell(COLS[0], '(c)'),
      tcell(COLS[1], 'Specify relevant Item number(s), Part number(s) and Schedule number(s) of the Act under which the allegations are made'),
      schCols,
    ]},

    // 5. Index of evidences
    { cells: [
      tcell(COLS[0], '5(*)'),
      tcell(COLS[1], 'An index enlisting all documentary evidences attached along with the Complaint in support of each of the alleged professional or other misconduct;'),
      tcell(COLS[2], evidenceLines.length ? evidenceLines.join('\n') : '—'),
    ]},

    // 6. Relevant dates
    { cells: [
      tcell(COLS[0], '6(*)'),
      tcell(COLS[1], 'Relevant dates and period of occurrence of alleged misconduct'),
      dateCols,
    ]},

    // 7. Complaint fee
    { cells: [
      tcell(COLS[0], isInformation ? '7' : '7(*)'),
      tcell(COLS[1], isInformation ? 'Particulars of the fee' : 'Particulars of the Complaint fee - Mode of Payment, DD No. and date or online transaction number, Date of payment'),
      tcell(COLS[2], isInformation
        ? 'Fee Not Applicable'
        : (isGovType
          ? 'Exempt'
          : `Mode - ${detail(PAY_MODE_LABELS[c.PaymentMode] || c.PaymentModeName || c.PaymentMode)}\nDate - ${fmtD(c.PaymentDate) || '—'}\nRef No. - ${detail(c.TransRefNo)}${c.PaymentDetails ? `\n${c.PaymentDetails}` : ''}`)),
    ]},

    // 8. Persons with knowledge
    { cells: [
      tcell(COLS[0], '8. (a)'),
      tcell(COLS[1], 'Name(s) of person who have knowledge of the facts of the case'),
      personCols,
    ]},

    // 9. Entity (moved to the SO-level Entity & Audio/Video details)

    // Date / Time / Place / Signature
    { cells: [tcell(COLS[0], ''), tcell(COLS[1], 'Date:'), tcell(COLS[2], fmtD(c.VerificationDate || c.EntryDate) || '—')] },
    { cells: [tcell(COLS[0], ''), tcell(COLS[1], 'Time:'), tcell(COLS[2], verificationTime)] },
    { cells: [tcell(COLS[0], ''), tcell(COLS[1], 'Place:'), tcell(COLS[2], verificationPlace)] },
    { cells: [
      tcell(COLS[0], ''),
      tcell(COLS[1], 'Signature of the Complainant:', { bold: true }),
      tcell(COLS[2], '', { noBorder: true }),
    ]},

    // ----- VERIFICATION -----
    { cells: [tcell(CW, 'VERIFICATION (*)', { bold: true, align: 'c', size: 9.5 })] },
    { cells: [
      tcell(COLS[0], '1.'),
      tcell(COLS[1] + COLS[2], `I,   ${detail(c.Name)}, ${isIndividual ? `${detail(c.Salutation)}  ${detail(c.RelationName)}` : ''}, authorized signatory on behalf of the Complainant do hereby declare that what is stated above is true to the best of my information and belief.`),
    ]},
    { cells: [
      tcell(COLS[0], '2.'),
      tcell(COLS[1] + COLS[2], 'I further declare that I have been duly authorized to file the complaint and the authorization/resolution in this regard has been enclosed along with this form.'),
    ]},
    { cells: [
      tcell(COLS[0], '3.'),
      tcell(COLS[1] + COLS[2], 'I understand that in case of any misstatement of facts or any misrepresentation/suppression of facts/false statements/furnishing of fabricated documents, I am liable to be proceeded with in accordance with the law.'),
    ]},
    { cells: [
      tcell(COLS[0], '4.'),
      tcell(COLS[1] + COLS[2], 'I further understand that in case the complaint is found to be frivolous or to bring disrepute to the Respondent or the organization thereof, I am liable to be proceeded with in accordance with the law.'),
    ]},
    {
      cells: [tcell(CW,
        `Verified today the ${verificationDay} day of ${verificationMonthYear} at ${verificationPlace}`, { align: 'c', size: 9 })],
    },
    { cells: [
      tcell(COLS[0], ''),
      tcell(COLS[1], 'Name of the Complainant\nDesignation of the Complainant\nSignature of the Complainant'),
      tcell(COLS[2], `${detail(c.Name)}\n${detail(c.RegulatorDesignation)}\nSignature:`),
    ]},
    { cells: [tcell(CW, '(*) Mandatory fields ..................................................', { align: 'c', size: 8.5, bold: true })] },
  ];

  // ======================================================================
  // Render the official Form I template; regular workflow sections follow below.
  // ======================================================================
  let templateRows;
  {
    const IC = [490, 3960, 605, 4824].map((w) => (CW * w) / 9879);
    const LABEL_W = IC[1] + IC[2];
    const plainA = [CW / 2, CW / 2];
    const plainB = [(CW * 4608) / 9792, (CW * 5184) / 9792];
    const INFO_BORDER = rgb(0.2, 0.2, 0.2);
    const EDGE = { borderColor: INFO_BORDER, borderWidth: 0.875 };
    const t = (w, text, opts = {}) => tcell(w, text, {
      size: opts.size || 11,
      font: opts.bold ? infoFontB : infoFont,
      ...opts,
    });
    const cbox = (w, text, opts = {}) => t(w, text, { ...EDGE, ...opts });
    const who = isInformation ? 'Informant' : 'Complainant';
    const matter = isInformation ? 'information' : 'complaint';
    const dotBlock = (count, w, prefix = '') => {
      const lines = [];
      let left = count;
      let lead = prefix;
      while (left > 0) {
        const limit = w - 2 * PAD - infoFont.widthOfTextAtSize(lead, 11);
        let take = 0;
        while (take < left && infoFont.widthOfTextAtSize('.'.repeat(take + 1), 11) <= limit) take += 1;
        if (!take) take = left;
        lines.push(lead + '.'.repeat(take));
        left -= take;
        lead = '';
      }
      return lines.join('\n');
    };
    const dot216 = dotBlock(216, IC[3]);
    const dot144 = dotBlock(144, IC[3]);
    const pin24 = '.'.repeat(24);
    const numDots = (n) => dotBlock(48, IC[3], `${n}. `);
    const spacer = (h) => ({ cells: [{ w: CW, h, lines: [], noBorder: true }] });
    // The respondent's firm name lives in NameofFirm (ResName holds a member's
    // name). Older records may only have the name in ResName, so fall back to it
    // rather than leaving column 2 blank.
    const respondentName = sanitize(c.NameofFirm) || sanitize(c.FirmName) || sanitize(c.ResName);
    const resRegNo = [isFirm ? c.FirmNo : '', c.ResRegistrationNo].filter((v) => sanitize(v)).join(', ');
    // Column 4 is the respondent's professional address. For members the labels
    // are stored in RStateName/RCityName; RStateID/RCityID are the separate
    // communication place IDs used in column 3.
    const profStateName = isFirm
      ? (sanitize(c.FirmProfStateName) || sanitize(c.RStateName))
      : sanitize(c.RStateName);
    const profCityName = isFirm
      ? (sanitize(c.FirmProfCityName) || sanitize(c.RCityName))
      : sanitize(c.RCityName);
    const resStateCity = [profStateName, profCityName].filter(Boolean).join(', ');
    const resProfFull = [sanitize(c.ResProfAddress) || dot216, resStateCity].filter(Boolean).join('\n');
    const allegationEntries = [];
    const seenAllegations = new Set();
    const addAllegation = (text) => {
      const value = String(text || '').trim();
      if (!value) return;
      const key = value.replace(/\s+/g, ' ').toLowerCase();
      if (seenAllegations.has(key)) return; // Column 5 must not repeat an allegation
      seenAllegations.add(key);
      allegationEntries.push(value);
    };
    // The filing form copies the allegation text into ParticularMisconduct. Older
    // records may only have BriefStatement, so use it as a fallback without
    // printing the same allegation twice.
    const allegationSource = sanitize(c.ParticularMisconduct) || sanitize(c.BriefStatement);
    if (allegationSource) addAllegation(detail(allegationSource));
    schedules.forEach((s) => {
      const parts = [
        sanitize(s.ScheduleName),
        sanitize(s.PartNo) ? `Part ${sanitize(s.PartNo)}` : '',
        sanitize(s.ItemName) ? `Item ${sanitize(s.ItemName)}` : '',
      ].filter(Boolean);
      addAllegation(parts.join(' - '));
    });
    const allegationText = Array.from({ length: 5 }, (_, i) => allegationEntries[i] ? `${i + 1}. ${allegationEntries[i]}` : numDots(i + 1)).join('\n');
    const evidenceText = evidenceLines.length ? evidenceLines.join('\n') : dot144;
    const personText = factPersons.length
      ? factPersons.map((p, i) => `${i + 1}. ${[sanitize(p.PersonName), sanitize(p.PersonMobile), sanitize(p.PersonEmail)].filter(Boolean).join(', ')}`).join('\n')
      : dot144;
    const infoPlace = sanitize(c.VerificationPlace) || sanitize(c.CompCityName) || '';
    const datePlace = `Date: ${fmtD(verificationDate) || ''}\nPlace: ${infoPlace}`;
    const verifName = sanitize(c.Name) || '.'.repeat(36);
    const verifDay = verificationDay || '.'.repeat(24);
    const verifPeriod = verificationMonthYear || `${'.'.repeat(24)} 20${'.'.repeat(8)}`;
    const verifPlace = infoPlace || '.'.repeat(24);
    const signatureCell = (w) => t(w, '\n\n\n\nSignature', { align: 'r', noBorder: true });
    // Organisation complaints must show the entity on whose behalf the
    // complaint is filed, followed by the authorised signatory's name and
    // designation. The signature itself stays blank.
    const orgNameLines = !isIndividual && (sanitize(c.RegulatorName) || sanitize(c.RegulatorDesignation))
      ? [
          ...(sanitize(c.RegulatorName) ? ['Organisation / Entity Name', detail(c.RegulatorName)] : []),
          ...(sanitize(c.RegulatorDesignation) ? [`Designation / Capacity: ${detail(c.RegulatorDesignation)}`] : []),
        ]
      : [];
    templateRows = [
      { cells: [t(CW, isInformation ? 'INFORMATION' : 'FORM I', { bold: true, align: 'c', noBorder: true })] },
      { cells: [t(CW, '[See sub-rule (1) of Rule 3]', { bold: true, size: 9, align: 'c', noBorder: true })] },
      {
        cells: [
          cbox(IC[0], '1.', { align: 'c' }),
          cbox(LABEL_W, `Name of the ${who}:(with membership number, if member of Institute of Chartered Accountants of India)`),
          cbox(IC[3], [sanitize(c.Name) || dot216, mrn ? `(Membership No.: ${mrn})` : '', ...orgNameLines].filter(Boolean).join('\n')),
        ],
      },
      {
        cells: [
          cbox(IC[0], '2.', { align: 'c' }),
          cbox(LABEL_W, `Name of the member/firm against whom ${matter} is being made:(with membership number/registration number of the firm, if known)`),
          cbox(IC[3], [respondentName || dot216, resRegNo ? `(${resRegNo})` : ''].filter(Boolean).join('\n')),
        ],
      },
      {
        cells: [
          cbox(IC[0], '3.', { align: 'c' }),
          cbox(LABEL_W, `Latest address of the ${who.toLowerCase()} for communication`),
          cbox(IC[3], [compAddressFull || dot216, compStateCity, `Pin Code: ${sanitize(c.Pincode) || pin24}`].filter(Boolean).join('\n')),
        ],
      },
      {
        cells: [
          cbox(IC[0], '4.', { align: 'c' }),
          cbox(LABEL_W, `Last available professional address of the Member or the firm against whom the ${matter} is made`),
          cbox(IC[3], `${resProfFull}\nPin Code: ${pin24}`),
        ],
      },
      {
        cells: [
          cbox(IC[0], '5.', { align: 'c' }),
          cbox(LABEL_W, 'Particulars of allegation(s) serially numbered together with corresponding clause/part of the relevant Schedule(s), or\nParticulars of allegation(s) serially numbered together with clause/part of the relevant Schedule(s) under which the alleged acts of commission or omission or both would fall'),
          cbox(IC[3], allegationText),
        ],
      },
      {
        cells: [
          cbox(IC[0], '6.', { align: 'c' }),
          cbox(LABEL_W, 'Particulars of evidence(s) adduced in support of the allegation(s) made'),
          cbox(IC[3], evidenceText),
        ],
      },
      ...(isInformation ? [] : [{
        cells: [
          cbox(IC[0], '7.', { align: 'c' }),
          cbox(LABEL_W, 'Name(s) of person who have knowledge of the facts of the case'),
          cbox(IC[3], personText),
        ],
      },
      {
        cells: [
          t(plainA[0], datePlace, { noBorder: true }),
          signatureCell(plainA[1]),
        ],
      },
      spacer(26),
      { cells: [t(CW, 'VERIFICATION', { bold: true, size: 10, align: 'c', noBorder: true })] },
      {
        cells: [t(CW, `I, ${verifName}, the ${who}, do hereby declare that what is stated above is true to the best of my information and belief.`, { noBorder: true })],
      },
      spacer(12),
      { cells: [t(CW, `Verified today the ${verifDay} day of ${verifPeriod} at ${verifPlace}`, { align: 'c', noBorder: true })] },
      spacer(14),
      {
        cells: [
          t(plainB[0], datePlace, { noBorder: true }),
          signatureCell(plainB[1]),
        ],
      }]),
    ];
  }
  renderRows(templateRows);

  // ---------- Defects (Rule 5(5)) + complainant's rectification ----------
  // Placed against the relevant Form I column so the latest defect cycle and the
  // complainant's response travel with the complaint form.
  if (!isInformation && defects.length) {
    const dWidths = [CW * 0.05, CW * 0.19, CW * 0.31, CW * 0.32, CW * 0.13];
    const defectRows = [
      {
        cells: [tcell(CW, 'Defects communicated under Rule 5(5) and rectification submitted by the Complainant', { bold: true, align: 'c', size: 9.5 })],
      },
      {
        cells: dWidths.map((w, i) =>
          tcell(w, ['S.No', 'Relevant Column of Form I', 'Defect', "Complainant's Response", 'Attachment'][i], { bold: true, size: 8 })
        ),
      },
    ];
    defects.forEach((d, i) => {
      const communication = String(d.Communication || '').trim();
      const defectText = [String(d.DefectText || '').trim(), communication ? `\nCommunication: ${communication}` : '']
        .filter(Boolean)
        .join('');
      const responseText = [
        String(d.ResponseRemark || '').trim(),
        d.RespondedDate ? `Responded on ${fmtD(d.RespondedDate)}` : '',
      ]
        .filter(Boolean)
        .join('\n') || '—';
      const attachment = d.ResponseAttachment
        ? String(d.ResponseAttachment).split(/[\\/]/).pop()
        : '—';
      defectRows.push({
        cells: [
          tcell(dWidths[0], String(i + 1)),
          tcell(dWidths[1], String(d.RelevantColumn || '—'), { size: 7.5 }),
          tcell(dWidths[2], defectText || '—', { size: 7.5 }),
          tcell(dWidths[3], responseText, { size: 7.5 }),
          tcell(dWidths[4], attachment, { size: 7.5 }),
        ],
      });
    });
    ensureSpace(24);
    y -= 10;
    renderRows(defectRows);
  }

  // ---------- Status history (compilation) ----------
  if (!isInformation && includeHistory) {
    renderRows([
      {
        cells: [tcell(COLS[0], ''), tcell(COLS[1] + COLS[2], 'Case Compilation — Status History', { bold: true })],
      },
    ]);
    historyTable(history);
  }

  // ---------- Attachments ----------
  const readableAttachments = [];
  for (const f of attach) {
    const read = await readDocumentBytes(f.rel);
    if (read && read.bytes) readableAttachments.push({ ...f, bytes: read.bytes });
  }
  if (readableAttachments.length) {
    page = doc.addPage(A4);
    y = A4[1] - M;
    headingRow('', isInformation ? 'Documents Attached to this Information' : 'Documents Attached to this Complaint');
    for (const f of readableAttachments) {
      const name = f.title || f.rel.split('/').pop();
      const ext = f.rel.split('.').pop().toLowerCase();
      const bytes = f.bytes;

      const stampDocs = (pages) => {
        for (const p of pages) {
          band(p, A4[1], 24, NAVY);
          let t = name;
          while (fontB.widthOfTextAtSize(t, 9) > A4[0] - 2 * M && t.length > 6) t = t.slice(0, -1) + '…';
          p.drawText(t, { x: M, y: A4[1] - 17, size: 9, font: fontB, color: WHITE });
        }
      };

      if (ext === 'pdf') {
        try {
          const src = await PDFDocument.load(bytes, { ignoreEncryption: true });
          const pages = await doc.copyPages(src, src.getPageIndices());
          stampDocs(pages);
          pages.forEach((p) => doc.addPage(p));
          y -= 14;
        } catch (e) {
          /* skip unreadable attachment */
        }
      } else if (IMAGE_EXT.includes(ext)) {
        try {
          const img = ext === 'png' ? await doc.embedPng(bytes) : await doc.embedJpg(bytes);
          const ipage = doc.addPage(A4);
          const scale = Math.min((A4[0] - 2 * M) / img.width, (A4[1] - 2 * M) / img.height);
          ipage.drawImage(img, {
            x: (A4[0] - img.width * scale) / 2,
            y: (A4[1] - img.height * scale) / 2,
            width: img.width * scale,
            height: img.height * scale,
          });
          stampDocs([ipage]);
          y -= 14;
        } catch (e) {
          /* skip unreadable image */
        }
      } else {
        /* unsupported format - skip */
      }
    }
  }

  if (!isInformation) {
    try {
      const defectSheet = await buildDefectSheet(id, { includeAttachments: false, skipFooters: true });
      if (defectSheet && defectSheet.data) {
        const sheetSrc = await PDFDocument.load(defectSheet.data, { ignoreEncryption: true });
        const sheetPages = await doc.copyPages(sheetSrc, sheetSrc.getPageIndices());
        sheetPages.forEach((p) => doc.addPage(p));
      }
    } catch (defectSheetErr) {
      console.error('merge defect sheet into form pdf error:', defectSheetErr.message);
    }
  }

  // ---------- Page footers ----------
  if (!isInformation) {
    const total = doc.getPageCount();
    for (let i = 0; i < total; i += 1) {
      const p = doc.getPage(i);
      const s = `Page ${i + 1} of ${total}`;
      p.drawText(s, { x: (A4[0] - fontR.widthOfTextAtSize(s, 8)) / 2, y: 18, size: 8, font: fontR, color: GRAY });
    }
  }

  const filenameBase = String(c.CompNo || id).replace(/[\\/]/g, '_');
  const buf = await doc.save();
  return { filename: `${filenameBase}.pdf`, data: buf };
}

module.exports = { buildComplaintPdf };