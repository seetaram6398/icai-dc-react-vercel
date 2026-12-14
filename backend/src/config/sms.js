/**
 * PINNACLE SMS gateway configuration (Query String API).
 * Mirrors the other config modules (e.g. payment.js): env is read once at load.
 * See backend/.env.example -> "SMS (PINNACLE Query String API)".
 */
const sms = {
  apiUrl: process.env.SMS_API_URL || 'https://transapi.pinnacle.in/genericapi/QSGenericReceiver',
  accessKey: String(process.env.SMS_ACCESS_KEY || '').trim(),
  header: process.env.SMS_HEADER || 'HOICAI',
  type: process.env.SMS_TYPE || 'PM',
  version: process.env.SMS_VERSION || '1.0',
  dltTemplateId: process.env.SMS_DLT_TEMPLATE_ID || '1177179515745327380',
  dltEntityId: String(process.env.SMS_DLT_ENTITY_ID || '').trim(),
  timeoutMs: Number(process.env.SMS_TIMEOUT_MS || 15000),
};

module.exports = { sms };
