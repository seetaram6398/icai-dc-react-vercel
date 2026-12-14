/**
 * PINNACLE SMS gateway (Query String API).
 *
 * Docs: QSGenericReceiver. The DLT-approved message text must be sent exactly
 * as approved; changing it may cause delivery failure.
 *
 * Configuration lives in src/config/sms.js (env: backend/.env or Vercel
 * Project Settings). See backend/.env.example for the full list.
 */
const { sms } = require('../config/sms');

// Service - Implicit: the pre-approved compliance / login reminder. This text
// must stay unchanged to match the DLT template.
const APPROVED_TEMPLATE_MESSAGE =
  'Dear Sir/Madam, You are requested to visit the ICAI Disciplinary Portal using the credentials shared to your registered email and ensure compliance within the stipulated time.';

function isSmsConfigured() {
  return sms.accessKey.length > 0;
}

/**
 * Reduce a stored mobile number to the 10-digit MSISDN the gateway expects.
 * Strips spaces, dashes, a leading "+", and a leading country code (e.g. 91).
 * Returns null when no usable number remains.
 */
function normalizeMobile(mobile, countryCode) {
  let digits = String(mobile == null ? '' : mobile).replace(/\D/g, '');
  if (!digits) return null;
  const cc = String(countryCode == null ? '' : countryCode).replace(/\D/g, '');
  if (digits.length > 10) {
    if (cc && digits.startsWith(cc)) digits = digits.slice(cc.length);
    else if (digits.startsWith('91') && digits.length === 12) digits = digits.slice(2);
    else digits = digits.slice(-10);
  }
  return digits.length === 10 ? digits : null;
}

function buildQuery(params) {
  const qs = new URLSearchParams();
  Object.entries(params).forEach(([k, v]) => {
    if (v != null && String(v) !== '') qs.set(k, String(v));
  });
  return qs.toString();
}

/**
 * Send an SMS through the PINNACLE Query String API.
 *
 * @param {string} to            Recipient mobile number (any common format)
 * @param {string} message       Exact message text to deliver
 * @param {object} [opts]
 * @param {string} [opts.countryCode]  Defaults to '91'
 * @param {string} [opts.templateId]   Overrides SMS_DLT_TEMPLATE_ID
 * @returns {Promise<{sent: boolean, reason?: string, code?: string, info?: string, reqId?: string, httpStatus?: number}>}
 */
async function sendSms(to, message, opts = {}) {
  const dest = normalizeMobile(to, opts.countryCode || '91');
  const msg = String(message == null ? '' : message);
  if (!dest) {
    console.warn(`SMS skipped (invalid mobile): ${to}`);
    return { sent: false, reason: 'invalid_mobile' };
  }
  if (!msg.trim()) {
    console.warn(`SMS skipped (empty message): to=${dest}`);
    return { sent: false, reason: 'empty_message' };
  }
  const key = sms.accessKey;
  if (!key) {
    console.warn(`SMS skipped (SMS_ACCESS_KEY not configured): to=${dest}`);
    return { sent: false, reason: 'not_configured' };
  }

  const endpoint = sms.apiUrl;
  const query = buildQuery({
    version: sms.version,
    header: sms.header,
    type: sms.type,
    accesskey: key,
    dest,
    dlt_template_id: opts.templateId || sms.dltTemplateId,
    dlt_entity_id: sms.dltEntityId,
    msg,
  });
  const url = `${endpoint}${endpoint.includes('?') ? '&' : '?'}${query}`;

  const timeoutMs = Number(sms.timeoutMs || 15000);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const resp = await fetch(url, { method: 'GET', signal: controller.signal });
    const httpStatus = resp.status;
    let body = null;
    try {
      body = await resp.json();
    } catch (_) {
      try {
        body = { raw: await resp.text() };
      } catch (_e) {
        body = null;
      }
    }
    const status = body && body.status ? body.status : {};
    const code = status.code != null ? String(status.code) : undefined;
    const info = status.info;
    const reqId = body && body.req_id;
    const sent = code === '200';
    if (sent) {
      console.log(`SMS accepted: to=${dest} req_id=${reqId || 'N/A'}`);
    } else {
      console.warn(
        `SMS rejected: to=${dest} http=${httpStatus} code=${code || 'N/A'} reason=${status.reason || 'N/A'}`
      );
    }
    return { sent, code, info, reqId, httpStatus, reason: status.reason };
  } catch (e) {
    console.error(`SMS error: to=${dest} ${e && e.message ? e.message : e}`);
    return { sent: false, reason: e && e.name === 'AbortError' ? 'timeout' : 'request_failed' };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Send the DLT-approved compliance reminder to a mobile number.
 * @param {string} to
 * @param {object} [opts] { countryCode }
 */
function sendComplianceSms(to, opts = {}) {
  return sendSms(to, APPROVED_TEMPLATE_MESSAGE, opts);
}

module.exports = {
  sendSms,
  sendComplianceSms,
  isSmsConfigured,
  normalizeMobile,
  APPROVED_TEMPLATE_MESSAGE,
};
