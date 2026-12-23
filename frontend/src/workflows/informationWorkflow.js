/**
 * Information Portal workflow.
 *
 * Follows the same process stages as the Complaint Portal with two rules:
 *   1. Rejoinder (statuses 22 / 23 / 61 / 122) is NOT applicable. After the
 *      respondent submits the Written Statement (status 16), the case goes
 *      straight back to the Info SO and continues with the examination and
 *      subsequent Complaint Portal stages.
 *   2. All decisions are taken by the Info SO (UserType 16). No Working
 *      Officer, Vetting Officer, Officer, Reporting Officer, DD or BOD account
 *      from the Complaint Portal is involved.
 *
 * Status IDs are deliberately identical to the Complaint Portal so dashboard,
 * status history, letters and reports stay in step.
 */

export const INFO_SO_USER_TYPE = 16;
export const INFO_SUB_SO_USER_TYPE = 15;
export const INFO_ADMIN_USER_TYPES = [1, 16];

export const INFORMATION_WORKFLOW_PANELS = [
  {
    statuses: [135, 136, 2, 4],
    icon: 'bi-clipboard-check',
    title: 'Scrutiny of Information',
    caption: 'Examine the information and decide whether to recommend registration, communicate a defect or close it.',
    controls: [
      { label: 'Recommend Registration (No Defect)', statusId: 124, commonField: 'Registration' },
      { label: 'Defect Communicated', statusId: 3, defects: true },
      { label: 'Close Recommendation', statusId: 10 },
    ],
  },
  {
    statuses: [3],
    icon: 'bi-exclamation-triangle',
    title: 'Defect Awaiting Rectification',
    caption: 'The defect has been communicated. Once the information is rectified, send it back to scrutiny.',
    controls: [
      { label: 'Defects Rectified - Back to Scrutiny', statusId: 4 },
    ],
  },
  {
    statuses: [5],
    icon: 'bi-patch-check',
    title: 'Registration Recommendation - Info SO Decision',
    caption: 'Agree to registration to auto-generate the Written Statement query, or recommend closure.',
    controls: [
      { label: 'Agree - Seek Written Statement from the Respondent', statusId: 50 },
      { label: 'Disagree - Send Back to Scrutiny', statusId: 2 },
      { label: 'Club with the previous information', statusId: 66, commonField: 'Rule 5(4)(b)' },
      { label: 'Place before the Board of Discipline for Clubbing', statusId: 69 },
      { label: 'Place before the Board of Discipline for Closure', statusId: 68 },
      { label: 'Close Recommendation', statusId: 10 },
      { label: 'Communicate Closure', statusId: 13 },
    ],
  },
  {
    statuses: [50],
    icon: 'bi-envelope-paper',
    title: 'Seek Written Statement from the Respondent',
    caption: 'Send the query to the respondent to obtain their written statement.',
    controls: [
      { label: 'Send Query to take Written Statement from the Respondent', statusId: 15, attach: true },
    ],
  },
  {
    statuses: [15],
    icon: 'bi-hourglass-split',
    title: 'Written Statement Awaiting the Respondent',
    caption: 'The written statement query has been issued to the respondent. Awaiting their reply.',
    controls: [
      { label: 'Resend Written Statement Query', statusId: 15, attach: true },
    ],
  },
  {
    statuses: [16],
    icon: 'bi-file-earmark-text',
    title: 'Written Statement Submitted by the Respondent',
    caption: 'Rejoinder is not applicable to information records. Proceed directly to examination.',
    controls: [
      { label: 'Proceed for Examination (No Rejoinder)', statusId: 133 },
    ],
  },
  {
    statuses: [133, 23],
    icon: 'bi-search',
    title: 'Assigned for Examination',
    caption: 'Proceed with the examination of the information and the written statement.',
    controls: [
      { label: 'Proceed to Examination', statusId: 53 },
    ],
  },
  {
    statuses: [53],
    icon: 'bi-clipboard-data',
    title: 'Information under Examination',
    caption: 'Examine the information and written statement. Call for an additional document or proceed to the draft PFO.',
    controls: [
      { label: 'Additional Document Required (Yes)', statusId: 54, attach: true, commonField: 'Additional Document Required' },
      { label: 'Additional Document Not Required (No)', statusId: 54, commonField: 'Additional Document Not Required' },
      { label: 'Upload Draft PFO and Send for Review', statusId: 49, attach: true },
    ],
  },
  {
    statuses: [54],
    icon: 'bi-check2-square',
    title: 'Review of Additional Document Requirement',
    caption: 'Decide whether an additional document is required.',
    controls: [
      { label: 'Agree - Call for Additional Document', statusId: 55 },
      { label: 'Disagree - Send back for Examination', statusId: 53, commonField: 'Review for Additional Document' },
    ],
  },
  {
    statuses: [55],
    icon: 'bi-patch-check',
    title: 'Approval of Additional Document Required',
    caption: 'Approve the call for an additional document or send it back.',
    controls: [
      { label: 'Agree - Call for Additional Document', statusId: 56 },
      { label: 'Disagree - Send back for Review', statusId: 54, commonField: 'Review for Additional Document' },
    ],
  },
  {
    statuses: [56],
    icon: 'bi-envelope-paper',
    title: 'Call for Additional Document',
    caption: 'Select the party to call the additional document from and upload the query letter.',
    action: 'additionalDocumentRequest',
  },
  {
    statuses: [51],
    icon: 'bi-hourglass-split',
    title: 'Additional Document - Awaiting the Parties',
    caption: 'The additional document was called for from the respondent / answerable members. Once received, move the information forward for drafting the PFO.',
    controls: [
      { label: 'Additional Document Received - Assign for Drafting PFO', statusId: 59 },
    ],
  },
  {
    statuses: [52, 131, 132, 59, 62],
    icon: 'bi-briefcase',
    title: 'Assigned to Info SO After Additional Documents',
    caption: 'Assign the information for drafting the Preliminary Fact Finding Report (PFO).',
    controls: [
      { label: 'Assign for Drafting PFO', statusId: 27 },
    ],
  },
  {
    statuses: [27, 28, 70],
    icon: 'bi-file-earmark-richtext',
    title: 'Draft Preliminary Fact Finding Report (PFO)',
    caption: 'Upload the draft PFO and forward it for review.',
    controls: [
      { label: 'Upload PFO and Send for Review', statusId: 49, attach: true },
    ],
  },
  {
    statuses: [49],
    icon: 'bi-clipboard-check',
    title: 'Draft PFO Submitted to Reporting Officer',
    caption: 'Forward the draft PFO or resend it for modification.',
    controls: [
      { label: 'Send PFO to Director Discipline', statusId: 24 },
      { label: 'Resend for Modification', statusId: 27 },
    ],
  },
  {
    statuses: [57],
    icon: 'bi-inboxes',
    title: 'Review of Additional Document',
    caption: 'Accept or reject the additional document furnished by the party.',
    controls: [
      { label: 'Agree', statusId: 58 },
      { label: 'Disagree', statusId: 53 },
    ],
  },
  {
    statuses: [24],
    icon: 'bi-bank',
    title: 'Draft PFO - Info SO Decision',
    caption: 'Accept the PFO and place the matter before the Board of Discipline, or recommend closure.',
    controls: [
      { label: 'Accept PFO and Place before Board of Discipline', statusId: 18 },
      { label: 'Send for Approval', statusId: 31 },
      { label: 'Close Information', statusId: 10 },
    ],
  },
  {
    statuses: [17, 18],
    icon: 'bi-bank',
    title: 'Placed before Board of Discipline',
    caption: 'Mark the decision of the Board of Discipline.',
    controls: [
      { label: 'Mark Decision As Agree', statusId: 19 },
      { label: 'Mark Decision As Disagree', statusId: 20 },
    ],
  },
  {
    statuses: [31],
    icon: 'bi-patch-check',
    title: 'Send for Approval',
    caption: 'Approve the recommendation or reject it back for further action.',
    controls: [
      { label: 'Approved - Seek Written Statement', statusId: 50 },
      { label: 'Rejected - Send Back', statusId: 59 },
    ],
  },
  {
    statuses: [10],
    icon: 'bi-x-circle',
    title: 'Close Recommendation',
    caption: 'Forward the closure recommendation to the Board of Discipline or ask for modification.',
    controls: [
      { label: 'Close Recommendation to BOD', statusId: 11 },
      { label: 'Modification Required', statusId: 59 },
    ],
  },
  {
    statuses: [11],
    icon: 'bi-shield-check',
    title: 'Closure Recommendation with the Board of Discipline',
    caption: 'Accept or reject the closure recommendation.',
    controls: [
      { label: 'Accept Closure', statusId: 13, decisionValue: 'ACCEPTED' },
      { label: 'Reject Closure', statusId: 13, decisionValue: 'REJECTED' },
    ],
  },
  {
    statuses: [7],
    icon: 'bi-check-square',
    title: 'Faulty + BOD Decision Communicated',
    caption: 'Decide the closure matter referred by the Board of Discipline.',
    controls: [
      { label: 'Closed', statusId: 9 },
      { label: 'Proceed Further', statusId: 15 },
      { label: 'Close the Information', statusId: 14 },
      { label: 'Assign To Info SO', statusId: 8 },
    ],
  },
  {
    statuses: [13],
    icon: 'bi-envelope-paper',
    title: 'Communicate Closure Decision',
    caption: 'Attach the letter conveying the closure decision.',
    controls: [
      { label: 'Communicate Closure', statusId: 14, attach: true },
    ],
  },
  {
    statuses: [125],
    icon: 'bi-diagram-3',
    title: 'Rule 5(4)(b) - Clubbing Decision',
    caption: 'Club the information with a previous information record, close it, or deal with it separately.',
    controls: [
      { label: 'Club with the previous information - Rule 5(4)(b)', statusId: 66, commonField: 'Rule 5(4)(b)' },
      { label: 'Close this information - Rule 5(4)(b)', statusId: 13, commonField: 'Rule 5(4)(b)' },
      { label: 'Deal with it as a separate information - Rule 5(4)(b)', statusId: 5, clearClubbing: true },
    ],
  },
  {
    statuses: [126],
    icon: 'bi-x-octagon',
    title: 'Rule 5(4)(c) - Closure',
    caption: 'Orders have already been passed on the previous information. Close this information or deal with it separately.',
    controls: [
      { label: 'Close this information - Rule 5(4)(c)', statusId: 13, commonField: 'Rule 5(4)(c)' },
      { label: 'Deal with it as a separate information', statusId: 5, clearClubbing: true },
    ],
  },
  {
    statuses: [66, 123],
    icon: 'bi-diagram-3',
    title: 'Clubbing Decision Communication',
    caption: 'Attach the letter conveying the clubbing decision.',
    controls: [
      { label: 'Communicate Clubbing Decision', statusId: 123, attach: true },
    ],
  },
  {
    statuses: [128, 129],
    icon: 'bi-box-arrow-right',
    title: 'Withdrawal placed before the Board of Discipline',
    caption: 'Permit the withdrawal of the information or decline it and continue.',
    controls: [
      { label: 'Permit the withdrawal of the information', statusId: 130, decisionValue: 'WITHDRAWAL_PERMITTED' },
      { label: 'Decline the withdrawal - continue', statusId: 'RETURN_TO_PREV', decisionValue: 'WITHDRAWAL_DECLINED' },
    ],
  },
];
