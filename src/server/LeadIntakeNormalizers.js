// ─── LeadIntakeNormalizers.js ────────────────────────────────────────────────
// Source detection, per-source parsing into queue events, normalization into the
// internal lead structure, and configurable mapping onto the portal lead schema.
// Everything here is pure (no sheet access) so it can run in dry-run previews.

const LI_INDIAMART_TYPES_ = { W: 'Direct Enquiry', B: 'Buy Lead', P: 'PNS Call', BIZ: 'Catalog View', WA: 'WhatsApp Enquiry' };
const LI_MAX_EVENTS_PER_REQUEST_ = 1000;
const LI_MAX_TEXT_ = 20000;
// Meta standard question keys → normalized keys. Anything else is a custom question.
const LI_META_STANDARD_FIELDS_ = {
  full_name: 'clientName', email: 'email', phone_number: 'mobile', city: 'city', state: 'state',
  province: 'state', country: 'country', zip_code: 'pincode', zip: 'pincode', post_code: 'pincode',
  postal_code: 'pincode', street_address: 'address', company_name: 'companyName',
  work_email: 'alternateEmail', work_phone_number: 'alternateMobile', whatsapp_number: 'alternateMobile'
};

// ── Small value helpers ─────────────────────────────────────────────────────
function _liText_(value, limit) {
  if (value === null || value === undefined) return '';
  if (typeof value === 'number' || typeof value === 'boolean') value = String(value);
  if (typeof value !== 'string') return '';
  return value.replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '').trim().slice(0, limit || 2000);
}

function _liIsObject_(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

// IndiaMART enquiry messages can carry <br> and HTML entities. Keep the text and
// its line breaks; drop markup.
function _liPlainText_(value, limit) {
  const text = typeof value === 'string' ? value : _liText_(value, limit);
  const decoded = text
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li)>/gi, '\n')
    .replace(/<[^>]{0,500}>/g, '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&#(\d{1,7});/g, (match, code) => { const n = Number(code); return n > 0 && n < 0x110000 ? String.fromCodePoint(n) : match; })
    .replace(/&#x([0-9a-f]{1,6});/gi, (match, code) => { const n = parseInt(code, 16); return n > 0 && n < 0x110000 ? String.fromCodePoint(n) : match; })
    .replace(/&quot;/gi, '"').replace(/&#39;|&apos;/gi, "'").replace(/&lt;/gi, '<').replace(/&gt;/gi, '>').replace(/&amp;/gi, '&');
  return _liText_(decoded.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n'), limit || LI_MAX_TEXT_);
}

// Portal phone convention: Indian numbers as 10 national digits (matches
// leadPhoneKey_); other countries as +<digits>. Returns '' when not a phone.
function _liPhone_(value, countryIso) {
  const raw = _liText_(value, 60);
  if (!raw || !/^[+\d\s().\-\/]+$/.test(raw)) return '';
  let digits = raw.replace(/\D/g, '');
  if (digits.startsWith('00')) digits = digits.slice(2);
  if (digits.length < 7 || digits.length > 15) return '';
  const country = String(countryIso || '').trim().toUpperCase();
  if (!country || country === 'IN') {
    const key = leadPhoneKey_(digits);
    if (key.length === 10) return key;
  }
  return (raw.charAt(0) === '+' || digits.length > 10 ? '+' : '') + digits;
}

function _liEmail_(value) {
  const text = _liText_(value, 254);
  return /^[^\s@<>"']+@[^\s@<>"']+\.[^\s@<>"']+$/.test(text) ? text : '';
}

function _liUnique_(values) {
  const seen = new Set();
  return values.filter(value => {
    const key = String(value || '').toLowerCase();
    if (!key || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

// Accepts 'yyyy-MM-dd HH:mm:ss', ISO 8601 (with +0000 offsets) and Unix seconds
// or milliseconds. Returns script-timezone 'yyyy-MM-dd HH:mm:ss' or ''.
function _liDateText_(value) {
  if (value === null || value === undefined || value === '') return '';
  let date = null;
  if (typeof value === 'number' || /^\d{9,13}$/.test(String(value).trim())) {
    const n = Number(value);
    date = new Date(n < 1e12 ? n * 1000 : n);
  } else {
    const text = String(value).trim().slice(0, 40);
    const local = text.match(/^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2})(:\d{2})?$/);
    if (local) return local[1] + ' ' + local[2] + (local[3] || ':00');
    if (/^\d{4}-\d{2}-\d{2}$/.test(text)) return text + ' 00:00:00';
    date = new Date(text.replace(/([+-]\d{2})(\d{2})$/, '$1:$2'));
  }
  if (!date || isNaN(date.getTime())) return '';
  return Utilities.formatDate(date, Session.getScriptTimeZone(), 'yyyy-MM-dd HH:mm:ss');
}

function _liPath_(object, path) {
  const parts = String(path || '').replace(/\[(\d+)\]/g, '.$1').split('.').filter(Boolean);
  let current = object;
  for (const part of parts) {
    if (current === null || current === undefined || typeof current !== 'object') return '';
    if (['__proto__', 'constructor', 'prototype'].indexOf(part) >= 0) return '';
    current = current[part];
  }
  if (Array.isArray(current)) return current.map(item => _liText_(item, 2000)).filter(Boolean).join(', ');
  return _liIsObject_(current) ? '' : _liText_(current, LI_MAX_TEXT_);
}

// ── Detection ───────────────────────────────────────────────────────────────
function _liLooksIndiamart_(value) {
  if (!_liIsObject_(value)) return false;
  if (_liIsObject_(value.RESPONSE) || Array.isArray(value.RESPONSE)) return true;
  if (_liIsObject_(value.body) && ('RESPONSE' in value.body)) return true;
  return 'UNIQUE_QUERY_ID' in value;
}

// Returns INDIAMART, META, META_LEAD (a Graph lead object: admin import/test only),
// CUSTOM, or '' when the structure is not recognised.
function _liDetectSource_(body) {
  if (Array.isArray(body)) {
    if (!body.length) return '';
    if (body.every(_liLooksIndiamart_)) return 'INDIAMART';
    if (body.every(item => _liIsObject_(item) && Array.isArray(item.field_data))) return 'META_LEAD';
    return body.every(_liIsObject_) ? 'CUSTOM' : '';
  }
  if (!_liIsObject_(body)) return '';
  if (body.object === 'page' && Array.isArray(body.entry)) return 'META';
  if (_liLooksIndiamart_(body)) return 'INDIAMART';
  if (Array.isArray(body.field_data) || (Array.isArray(body.data) && body.data.length && body.data.every(item => _liIsObject_(item) && Array.isArray(item.field_data)))) return 'META_LEAD';
  if (Array.isArray(body.leads)) return 'CUSTOM';
  const customKeys = ['externalLeadId', 'clientName', 'companyName', 'mobile', 'email', 'name', 'phone', 'company'];
  return customKeys.some(key => key in body) ? 'CUSTOM' : '';
}

// ── Queue events ────────────────────────────────────────────────────────────
// An event is the unit of idempotency: { key, source, platform, externalLeadId,
// pageId, formId, payload }. Payload is what the worker normalizes later.
function _liIdempotencyKey_(source, externalLeadId) {
  return (source === 'INDIAMART' ? 'INDIAMART' : source === 'CUSTOM' ? 'CUSTOM' : 'META') + ':' + externalLeadId;
}

function _liIndiamartRecords_(body, wrappers) {
  const allowed = new Set(wrappers && wrappers.length ? wrappers : ['standard']);
  const fromStandard = value => {
    if (!_liIsObject_(value)) return null;
    if (_liIsObject_(value.RESPONSE)) return [value.RESPONSE];
    if (Array.isArray(value.RESPONSE)) return value.RESPONSE;
    return null;
  };
  let records = null;
  if (Array.isArray(body)) {
    if (!allowed.has('array')) return { error: 'UNSUPPORTED_WRAPPER' };
    records = [];
    for (const item of body) {
      const unwrapped = fromStandard(item) || (allowed.has('flat') && _liIsObject_(item) && 'UNIQUE_QUERY_ID' in item ? [item] : null);
      if (!unwrapped) return { error: 'INVALID_PAYLOAD' };
      records = records.concat(unwrapped);
    }
  } else if (_liIsObject_(body)) {
    records = fromStandard(body);
    if (!records && _liIsObject_(body.body) && allowed.has('body')) records = fromStandard(body.body);
    if (!records && allowed.has('flat') && 'UNIQUE_QUERY_ID' in body) records = [body];
    if (!records && 'UNIQUE_QUERY_ID' in body) return { error: 'UNSUPPORTED_WRAPPER' };
  }
  if (!records) return { error: 'INVALID_PAYLOAD' };
  if (records.length > LI_MAX_EVENTS_PER_REQUEST_) return { error: 'BATCH_LIMIT' };
  return { records };
}

function _liIndiamartEvents_(body, sourceConfig) {
  const parsed = _liIndiamartRecords_(body, sourceConfig && sourceConfig.wrappers);
  if (parsed.error) return parsed;
  const events = [];
  let rejected = 0;
  parsed.records.forEach(record => {
    const externalLeadId = _liIsObject_(record) ? _liText_(record.UNIQUE_QUERY_ID, 120) : '';
    if (!externalLeadId || !/^[A-Za-z0-9_.:\-]{1,120}$/.test(externalLeadId)) { rejected++; return; }
    events.push({ key: _liIdempotencyKey_('INDIAMART', externalLeadId), source: 'INDIAMART', platform: 'INDIAMART', externalLeadId, pageId: '', formId: '', payload: record });
  });
  return { events, rejected };
}

// Meta notifications carry IDs only; lead data is fetched from the Graph API by
// the worker. Pages outside the configured allowlist are rejected here.
function _liMetaEvents_(body, sourceConfig) {
  if (!_liIsObject_(body) || body.object !== 'page' || !Array.isArray(body.entry)) return { error: 'INVALID_PAYLOAD' };
  const allowedPages = new Set((sourceConfig && sourceConfig.pageIds) || []);
  const events = [];
  let rejected = 0, ignored = 0, total = 0;
  for (const entry of body.entry) {
    const changes = _liIsObject_(entry) && Array.isArray(entry.changes) ? entry.changes : [];
    for (const change of changes) {
      total++;
      if (total > LI_MAX_EVENTS_PER_REQUEST_) return { error: 'BATCH_LIMIT' };
      if (!_liIsObject_(change) || change.field !== 'leadgen' || !_liIsObject_(change.value)) { ignored++; continue; }
      const value = change.value;
      const leadgenId = _liText_(value.leadgen_id, 30);
      const pageId = _liText_(value.page_id || entry.id, 30);
      if (!/^\d{5,25}$/.test(leadgenId) || !/^\d{1,25}$/.test(pageId)) { rejected++; continue; }
      if (allowedPages.size && !allowedPages.has(pageId)) { rejected++; continue; }
      const formId = /^\d{1,25}$/.test(_liText_(value.form_id, 30)) ? _liText_(value.form_id, 30) : '';
      events.push({
        key: _liIdempotencyKey_('META', leadgenId), source: 'META', platform: '', externalLeadId: leadgenId, pageId, formId,
        payload: {
          leadgen_id: leadgenId, page_id: pageId, form_id: formId,
          ad_id: _liText_(value.ad_id, 30), adgroup_id: _liText_(value.adgroup_id, 30),
          created_time: typeof value.created_time === 'number' ? value.created_time : _liText_(value.created_time, 40),
          entry_time: typeof entry.time === 'number' ? entry.time : ''
        }
      });
    }
  }
  return { events, rejected, ignored };
}

function _liCustomRecords_(body) {
  if (Array.isArray(body)) return body;
  if (_liIsObject_(body) && Array.isArray(body.leads)) return body.leads;
  return _liIsObject_(body) ? [body] : null;
}

function _liCustomEvents_(body) {
  const records = _liCustomRecords_(body);
  if (!records) return { error: 'INVALID_PAYLOAD' };
  if (records.length > LI_MAX_EVENTS_PER_REQUEST_) return { error: 'BATCH_LIMIT' };
  const events = [];
  let rejected = 0;
  records.forEach(record => {
    if (!_liIsObject_(record)) { rejected++; return; }
    let externalLeadId = _liText_(record.externalLeadId || record.id || record.leadId || record.lead_id || record.reference, 120);
    // Without a sender ID, an exact re-delivery of the same record still dedupes.
    if (!externalLeadId) externalLeadId = 'H' + leadCacheDigest_(leadCacheCanonicalValue_(record)).slice(0, 32);
    if (!/^[^\u0000-\u001f]{1,120}$/.test(externalLeadId)) { rejected++; return; }
    events.push({ key: _liIdempotencyKey_('CUSTOM', externalLeadId), source: 'CUSTOM', platform: _liText_(record.platform, 40).toUpperCase(), externalLeadId, pageId: '', formId: _liText_(record.formId, 40), payload: record });
  });
  return { events, rejected };
}

// ── Normalization ───────────────────────────────────────────────────────────
function _liEmptyLead_(source, receivedAt) {
  const lead = {};
  LI_NORMALIZED_KEYS_.forEach(key => { lead[key] = ''; });
  lead.source = source;
  lead.receivedAt = receivedAt || '';
  lead.customFields = {};
  lead.status = 'NEW';
  return lead;
}

function _liNormalizeIndiamart_(record, receivedAt) {
  if (!_liIsObject_(record)) return { error: 'INVALID_RECORD' };
  const lead = _liEmptyLead_('INDIAMART', receivedAt);
  const consumed = new Set();
  const take = (key, limit) => { consumed.add(key); return _liText_(record[key], limit); };
  lead.externalLeadId = take('UNIQUE_QUERY_ID', 120);
  if (!lead.externalLeadId) return { error: 'MISSING_EXTERNAL_ID' };
  lead.platform = 'INDIAMART';
  const country = take('SENDER_COUNTRY_ISO', 10).toUpperCase();
  const typeCode = take('QUERY_TYPE', 10).toUpperCase();
  lead.leadType = LI_INDIAMART_TYPES_[typeCode] || typeCode;
  lead.leadCreatedAt = _liDateText_(take('QUERY_TIME', 40));
  lead.clientName = take('SENDER_NAME', 200);
  lead.companyName = take('SENDER_COMPANY', 200);
  const primaryRaw = take('SENDER_MOBILE', 60);
  lead.mobile = _liPhone_(primaryRaw, country);
  if (primaryRaw && !lead.mobile) lead.customFields.SENDER_MOBILE = primaryRaw;
  const alternates = ['SENDER_MOBILE_ALT', 'SENDER_PHONE', 'SENDER_PHONE_ALT'].map(key => {
    const raw = take(key, 60), phone = _liPhone_(raw, country);
    if (raw && !phone) lead.customFields[key] = raw;
    return phone;
  });
  lead.alternateMobile = _liUnique_(alternates.filter(phone => phone && leadPhoneKey_(phone) !== leadPhoneKey_(lead.mobile))).join('\n');
  const emailRaw = take('SENDER_EMAIL', 254), altEmailRaw = take('SENDER_EMAIL_ALT', 254);
  lead.email = _liEmail_(emailRaw);
  lead.alternateEmail = _liEmail_(altEmailRaw);
  if (emailRaw && !lead.email) lead.customFields.SENDER_EMAIL = emailRaw;
  if (altEmailRaw && !lead.alternateEmail) lead.customFields.SENDER_EMAIL_ALT = altEmailRaw;
  lead.address = _liPlainText_(take('SENDER_ADDRESS', 2000), 2000);
  lead.city = take('SENDER_CITY', 120);
  lead.state = take('SENDER_STATE', 120);
  lead.pincode = take('SENDER_PINCODE', 20);
  lead.country = country;
  const product = take('QUERY_PRODUCT_NAME', 300), category = take('QUERY_MCAT_NAME', 300);
  lead.productName = product || category;
  if (product && category && product !== category) lead.customFields.QUERY_MCAT_NAME = category;
  consumed.add('QUERY_MESSAGE');
  lead.requirement = _liPlainText_(record.QUERY_MESSAGE, LI_MAX_TEXT_);
  lead.subject = take('SUBJECT', 500);
  Object.keys(record).forEach(key => {
    if (consumed.has(key) || lead.customFields[key]) return;
    const value = _liIsObject_(record[key]) || Array.isArray(record[key]) ? _liText_(JSON.stringify(record[key]), 2000) : _liText_(record[key], 2000);
    if (value) lead.customFields[key] = value;
  });
  return { lead };
}

function _liMetaPlatform_(value) {
  const text = String(value || '').trim().toLowerCase();
  if (text === 'fb' || text === 'facebook') return 'FACEBOOK';
  if (text === 'ig' || text === 'instagram') return 'INSTAGRAM';
  return '';
}

// leadBody: Graph API lead object. event: stored notification payload. extras:
// optional form/ad metadata fetched separately. Unknown questions are preserved.
function _liNormalizeMeta_(leadBody, event, extras, receivedAt) {
  if (!_liIsObject_(leadBody)) return { error: 'INVALID_RECORD' };
  const lead = _liEmptyLead_('META', receivedAt);
  const info = extras || {};
  const ev = event || {};
  lead.externalLeadId = _liText_(leadBody.id || ev.leadgen_id, 30);
  if (!lead.externalLeadId) return { error: 'MISSING_EXTERNAL_ID' };
  lead.platform = _liMetaPlatform_(leadBody.platform);
  lead.leadType = leadBody.is_organic === true ? 'Organic lead form' : 'Lead ad';
  lead.leadCreatedAt = _liDateText_(leadBody.created_time || ev.created_time);
  lead.formId = _liText_(leadBody.form_id || ev.form_id, 30);
  lead.formName = _liText_(info.formName, 200);
  lead.pageId = _liText_(ev.page_id || leadBody.page_id, 30);
  lead.adId = _liText_(leadBody.ad_id || ev.ad_id, 30);
  lead.adName = _liText_(leadBody.ad_name || info.adName, 300);
  lead.adSetId = _liText_(leadBody.adset_id || ev.adgroup_id || info.adSetId, 30);
  lead.adSetName = _liText_(leadBody.adset_name || info.adSetName, 300);
  lead.campaignId = _liText_(leadBody.campaign_id || info.campaignId, 30);
  lead.campaignName = _liText_(leadBody.campaign_name || info.campaignName, 300);
  let firstName = '', lastName = '';
  (Array.isArray(leadBody.field_data) ? leadBody.field_data : []).slice(0, 200).forEach(field => {
    if (!_liIsObject_(field)) return;
    const name = _liText_(field.name, 150);
    if (!name) return;
    const values = (Array.isArray(field.values) ? field.values : [field.values]).map(value => _liText_(value, 5000)).filter(Boolean);
    const value = values.join(', ');
    if (!value) return;
    const key = LI_META_STANDARD_FIELDS_[name.toLowerCase()];
    if (name.toLowerCase() === 'first_name') { firstName = value; return; }
    if (name.toLowerCase() === 'last_name') { lastName = value; return; }
    if (key === 'mobile' || key === 'alternateMobile') {
      const phone = _liPhone_(value, '');
      if (!phone) { lead.customFields[name] = value; return; }
      if (key === 'mobile' && !lead.mobile) lead.mobile = phone;
      else lead.alternateMobile = _liUnique_(lead.alternateMobile.split('\n').concat(phone)).join('\n');
      return;
    }
    if (key === 'email' || key === 'alternateEmail') {
      const email = _liEmail_(value);
      if (!email) { lead.customFields[name] = value; return; }
      if (key === 'email' && !lead.email) lead.email = email;
      else if (!lead.alternateEmail) lead.alternateEmail = email;
      return;
    }
    if (key && !lead[key]) { lead[key] = value; return; }
    lead.customFields[name] = values.length > 1 ? values.join(', ') : value;
  });
  if (!lead.clientName && (firstName || lastName)) lead.clientName = (firstName + ' ' + lastName).trim();
  if (lead.mobile && lead.alternateMobile) {
    lead.alternateMobile = lead.alternateMobile.split('\n').filter(phone => phone && leadPhoneKey_(phone) !== leadPhoneKey_(lead.mobile)).join('\n');
  }
  return { lead };
}

const LI_CUSTOM_ALIASES_ = {
  externalLeadId: ['externalLeadId', 'id', 'leadId', 'lead_id', 'reference'],
  clientName: ['clientName', 'name', 'fullName', 'full_name', 'contactPerson', 'contact_person'],
  companyName: ['companyName', 'company', 'company_name', 'organisation', 'organization'],
  mobile: ['mobile', 'phone', 'phoneNumber', 'phone_number', 'mobileNumber', 'mobile_number'],
  alternateMobile: ['alternateMobile', 'alternatePhone', 'alternate_phone', 'alternate_mobile'],
  email: ['email', 'emailAddress', 'email_address'],
  alternateEmail: ['alternateEmail', 'alternate_email'],
  address: ['address'], city: ['city'], state: ['state'],
  pincode: ['pincode', 'zip', 'zipCode', 'postalCode', 'postal_code'], country: ['country'],
  productName: ['productName', 'product', 'product_name'],
  requirement: ['requirement', 'message', 'enquiry', 'inquiry', 'query', 'comments'],
  subject: ['subject'], leadType: ['leadType', 'lead_type', 'type'],
  leadCreatedAt: ['leadCreatedAt', 'createdAt', 'created_at', 'created_time'],
  campaignId: ['campaignId'], campaignName: ['campaignName', 'campaign'], adSetId: ['adSetId'], adSetName: ['adSetName'],
  adId: ['adId'], adName: ['adName'], formId: ['formId'], formName: ['formName'], pageId: ['pageId'], platform: ['platform']
};

function _liNormalizeCustom_(record, receivedAt, externalLeadId) {
  if (!_liIsObject_(record)) return { error: 'INVALID_RECORD' };
  const lead = _liEmptyLead_('CUSTOM', receivedAt);
  const consumed = new Set(['customFields']);
  Object.keys(LI_CUSTOM_ALIASES_).forEach(key => {
    const alias = LI_CUSTOM_ALIASES_[key].find(name => record[name] !== undefined && record[name] !== null && record[name] !== '');
    if (!alias) return;
    consumed.add(alias);
    lead[key] = key === 'requirement' ? _liPlainText_(record[alias], LI_MAX_TEXT_) : _liText_(record[alias], key === 'address' ? 2000 : 300);
  });
  lead.externalLeadId = externalLeadId || lead.externalLeadId;
  if (!lead.externalLeadId) return { error: 'MISSING_EXTERNAL_ID' };
  const country = lead.country;
  const primaryRaw = lead.mobile;
  lead.mobile = _liPhone_(primaryRaw, country.length === 2 ? country : '');
  if (primaryRaw && !lead.mobile) lead.customFields.mobile = primaryRaw;
  lead.alternateMobile = _liUnique_(String(lead.alternateMobile || '').split(/[,;\n]+/).map(value => _liPhone_(value, '')).filter(phone => phone && leadPhoneKey_(phone) !== leadPhoneKey_(lead.mobile))).join('\n');
  const emailRaw = lead.email;
  lead.email = _liEmail_(emailRaw);
  if (emailRaw && !lead.email) lead.customFields.email = emailRaw;
  lead.alternateEmail = _liEmail_(lead.alternateEmail);
  lead.leadCreatedAt = _liDateText_(lead.leadCreatedAt);
  lead.platform = lead.platform.toUpperCase();
  const extra = _liIsObject_(record.customFields) ? record.customFields : {};
  Object.keys(extra).slice(0, 100).forEach(key => { const value = _liText_(extra[key], 5000); if (value) lead.customFields[_liText_(key, 150)] = value; });
  Object.keys(record).forEach(key => {
    if (consumed.has(key) || lead.customFields[key]) return;
    const raw = record[key];
    const value = _liIsObject_(raw) || Array.isArray(raw) ? _liText_(JSON.stringify(raw), 2000) : _liText_(raw, 5000);
    if (value) lead.customFields[_liText_(key, 150)] = value;
  });
  return { lead };
}

// ── Classification (Meta recruitment vs sales) ──────────────────────────────
// Returns { kind: sales|recruitment|review|ignore, form, reason }.
function _liClassify_(lead, sourceConfig, forceKind) {
  if (forceKind) return { kind: forceKind, form: null, reason: 'Set by an administrator' };
  if (lead.source !== 'META') return { kind: 'sales', form: null, reason: '' };
  const form = (sourceConfig.forms || []).find(item => item.formId === lead.formId) || null;
  if (form) return { kind: form.kind || 'sales', form, reason: 'Form setting: ' + (form.name || form.formId) };
  const name = String(lead.formName || '').toLowerCase();
  const keyword = (sourceConfig.recruitmentKeywords || []).find(word => word && new RegExp('(^|[^a-z0-9])' + word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '([^a-z0-9]|$)').test(name));
  if (keyword) return { kind: 'recruitment', form: null, reason: 'Form name contains "' + keyword + '"' };
  return sourceConfig.unknownFormKind === 'review'
    ? { kind: 'review', form: null, reason: 'Form not configured' }
    : { kind: 'sales', form: null, reason: '' };
}

// ── Mapping onto the portal lead schema ─────────────────────────────────────
function _liResolveSource_(lead, raw, from) {
  if (from.indexOf('custom.') === 0) return _liText_(lead.customFields[from.slice(7)], LI_MAX_TEXT_);
  if (from.indexOf('raw.') === 0) return _liPath_(raw, from.slice(4));
  return _liText_(lead[from], LI_MAX_TEXT_);
}

function _liSourceLabel_(lead, sourceConfig) {
  if (lead.source === 'META' && lead.platform && sourceConfig.platformLabels && sourceConfig.platformLabels[lead.platform]) {
    return sourceConfig.platformLabels[lead.platform];
  }
  return sourceConfig.label || lead.source;
}

// Returns { payload, errors, companyIsFallback, sourceLabel, consumed }.
// Stage and assignee are added by the caller.
function _liMapLead_(lead, raw, sourceConfig, form, catalog) {
  const targets = new Set((catalog || []).map(field => field.key));
  const payload = {};
  const consumed = new Set();
  const rules = (sourceConfig.mapping || []).concat(form && form.mapping ? form.mapping : []);
  rules.forEach(rule => {
    if (!rule || !targets.has(rule.to)) return;
    const value = _liResolveSource_(lead, raw, rule.from);
    if (!value) return;
    consumed.add(rule.from);
    if (rule.mode === 'append' && payload[rule.to]) payload[rule.to] = payload[rule.to] + '\n' + value;
    else if (rule.mode === 'fallback') { if (!payload[rule.to]) payload[rule.to] = value; }
    else payload[rule.to] = value;
  });
  let companyIsFallback = false;
  if (!payload['Company Name'] && sourceConfig.companyFallback !== false && lead.clientName && targets.has('Company Name')) {
    payload['Company Name'] = lead.clientName;
    companyIsFallback = true;
  }
  (sourceConfig.defaults || []).forEach(item => {
    if (targets.has(item.to) && !payload[item.to]) payload[item.to] = item.value;
  });
  const sourceLabel = _liSourceLabel_(lead, sourceConfig);
  if (!payload.Source && targets.has('Source')) payload.Source = sourceLabel;

  // Preserve everything not explicitly mapped in one readable block.
  const target = sourceConfig.unmappedTarget;
  if (target && targets.has(target)) {
    const skip = new Set(['source', 'receivedAt', 'externalLeadId']);
    const lines = [];
    LI_NORMALIZED_KEYS_.forEach(key => {
      if (skip.has(key) || consumed.has(key) || !lead[key]) return;
      if (key === 'clientName' && companyIsFallback) return;
      if (key === 'platform' && lead.platform === lead.source) return;
      lines.push(LI_NORMALIZED_LABELS_[key] + ': ' + lead[key]);
    });
    Object.keys(lead.customFields || {}).forEach(name => {
      if (!consumed.has('custom.' + name)) lines.push(name + ': ' + lead.customFields[name]);
    });
    lines.push('Reference: ' + _liIdempotencyKey_(lead.source, lead.externalLeadId));
    const block = 'Enquiry details (' + sourceLabel + ')\n' + lines.join('\n');
    const combined = [payload[target], block].filter(Boolean).join('\n\n');
    payload[target] = combined.length > 45000 ? combined.slice(0, 44980) + '\n[truncated]' : combined;
  }

  const errors = [];
  (sourceConfig.required || []).forEach(key => {
    if (key === 'contact') {
      if (!lead.mobile && !lead.email && !lead.alternateMobile) errors.push('A mobile number or email address is required.');
    } else if (!lead[key]) {
      errors.push((LI_NORMALIZED_LABELS_[key] || key) + ' is required.');
    }
  });
  return { payload, errors, companyIsFallback, sourceLabel, consumed: Array.from(consumed) };
}

// ── Masking for diagnostics and the admin inspector ─────────────────────────
// Personal fields are masked whole; IDs, timestamps and product data stay readable.
const LI_PII_KEY_PATTERN_ = /^(?:name|full_?name|first_?name|last_?name|sender_?name|client_?name|contact[ _]?person)$|mobile|phone|email|address|pincode|zip|post_?code|postal|street|birth|gender|whatsapp|marital|national_?id|alternate[ _]?no/i;

// Free text can still contain contact details: mask emails and mobile-like numbers.
function _liMaskString_(value) {
  return String(value)
    .replace(/([A-Za-z0-9._%+-])[A-Za-z0-9._%+-]*@([A-Za-z0-9.-]+)/g, '$1***@$2')
    .replace(/\+\d[\d\s-]{6,}\d|\b(?:91)?[6-9]\d{9}\b/g, match => '***' + match.replace(/\D/g, '').slice(-4));
}

function _liMask_(value, key, depth) {
  if ((depth || 0) > 8) return '[…]';
  if (Array.isArray(value)) return value.slice(0, 200).map(item => _liMask_(item, key, (depth || 0) + 1));
  if (_liIsObject_(value)) {
    const result = {};
    const isMetaField = typeof value.name === 'string' && 'values' in value;
    Object.keys(value).slice(0, 300).forEach(name => {
      if (isMetaField && name === 'name') { result[name] = value[name]; return; }
      const fieldName = isMetaField && name === 'values' ? value.name : name;
      result[name] = _liMask_(value[name], fieldName, (depth || 0) + 1);
    });
    return result;
  }
  if (typeof value !== 'string') return value;
  if (key && LI_PII_KEY_PATTERN_.test(key) && value) {
    return value.length <= 2 ? '**' : value.charAt(0) + '***' + (/\d{4}$/.test(value) ? value.slice(-4) : '');
  }
  return _liMaskString_(value);
}
