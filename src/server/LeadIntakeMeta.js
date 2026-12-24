// ─── LeadIntakeMeta.js ───────────────────────────────────────────────────────
// Meta Lead Ads: Graph API lead retrieval, error classification, attribution
// metadata, the webhook verification handshake and missed-lead backfill.
//
// Apps Script cannot read request headers, so X-Hub-Signature-256 cannot be
// verified here. Notifications are treated as hints: every lead is re-read from
// the Graph API with the portal's Page token, and only allowlisted Pages are
// accepted. See docs/LEAD_INTAKE_WEBHOOKS.md for the security model.

const LI_META_LEAD_FIELDS_ = 'id,created_time,field_data,form_id,ad_id,ad_name,adset_id,adset_name,campaign_id,campaign_name,platform,is_organic';
const LI_META_BASE_FIELDS_ = 'id,created_time,field_data,form_id,ad_id';
const LI_META_HEALTH_PROP_ = 'LEAD_INTAKE_META_HEALTH';
const LI_META_SEEN_FORMS_PROP_ = 'LEAD_INTAKE_META_SEEN_FORMS';

function _liHex_(bytes) {
  return bytes.map(byte => ('0' + ((byte + 256) % 256).toString(16)).slice(-2)).join('');
}

function _liSafeEqual_(given, expected) {
  const a = String(given || ''), b = String(expected || '');
  if (!a || !b) return false;
  let diff = a.length ^ b.length;
  const length = Math.max(a.length, b.length);
  for (let i = 0; i < length; i++) diff |= (a.charCodeAt(i % a.length) || 0) ^ (b.charCodeAt(i % b.length) || 0);
  return diff === 0;
}

// Builds a Graph request. The token travels as a query parameter (documented
// Graph usage); URLs are never logged. appsecret_proof is added when the app
// secret is configured, which stops a leaked token being used from elsewhere.
function _liMetaRequest_(path, params, apiVersion) {
  const token = _liSecret_('META_PAGE_TOKEN');
  if (!token) throw _liFailure_('META_TOKEN_MISSING', 'A Meta Page access token is required (Integrations → Meta Lead Ads).', false);
  const query = Object.assign({}, params || {}, { access_token: token });
  const appSecret = _liSecret_('META_APP_SECRET');
  if (appSecret) query.appsecret_proof = _liHex_(Utilities.computeHmacSha256Signature(token, appSecret));
  const version = /^v\d{1,3}\.\d$/.test(String(apiVersion || '')) ? apiVersion : 'v27.0';
  const url = 'https://graph.facebook.com/' + version + '/' + String(path).split('/').map(encodeURIComponent).join('/') + '?' +
    Object.keys(query).map(key => encodeURIComponent(key) + '=' + encodeURIComponent(query[key])).join('&');
  return { url, method: 'get', muteHttpExceptions: true, followRedirects: false };
}

function _liFailure_(code, message, retry, delayMinutes, apiStatus) {
  const error = new Error(message);
  error.leadIntakeCode = code;
  error.leadIntakeRetry = !!retry;
  error.leadIntakeDelay = delayMinutes || 0;
  error.leadIntakeApiStatus = apiStatus || '';
  return error;
}

// Classifies a Graph response. Token problems and throttling retry later; a lead
// that does not exist or a missing permission needs an administrator.
function _liMetaResult_(response) {
  const status = Number(response && response.getResponseCode && response.getResponseCode()) || 0;
  let body = null;
  try { body = JSON.parse(response.getContentText()); } catch (_) { body = null; }
  if (status === 200 && body && !body.error) return { ok: true, status, body };
  const error = body && body.error || {};
  const code = Number(error.code || 0), subcode = Number(error.error_subcode || 0);
  const detail = _liText_(error.message, 240);
  let kind = 'META_ERROR', retry = false, delay = 0;
  if (code === 100 && /non-?existing field \(leads\)/i.test(detail)) kind = 'META_FORM';
  else if (code === 100 && /nonexisting field|non-existing field|Tried accessing nonexisting/i.test(detail)) { kind = 'META_FIELD'; retry = true; }
  else if (code === 190 || code === 102 || [458, 459, 460, 463, 464, 467].indexOf(subcode) >= 0) { kind = 'META_AUTH'; retry = true; delay = 60; }
  else if ([4, 17, 32, 613].indexOf(code) >= 0 || (code >= 80000 && code <= 80014) || status === 429) { kind = 'META_RATE_LIMIT'; retry = true; delay = 15; }
  else if (code === 100 || code === 803 || status === 404) { kind = 'META_NOT_FOUND'; }
  else if (code === 10 || (code >= 200 && code <= 299)) { kind = 'META_PERMISSION'; }
  else if (status >= 500 || status === 0 || code === 1 || code === 2) { kind = 'META_UNAVAILABLE'; retry = true; }
  const message = 'Meta Graph API ' + {
    META_FORM: 'could not read leads for this form. Check that the Instant Form belongs to the connected Page.',
    META_FIELD: 'rejected a requested field',
    META_AUTH: 'rejected the Page access token. Replace the token, then reprocess.',
    META_RATE_LIMIT: 'rate limit reached. The lead will be retried.',
    META_NOT_FOUND: 'could not find this lead. Check the Page token belongs to the Page that owns the form.',
    META_PERMISSION: 'denied access. The token needs leads_retrieval, pages_show_list, pages_read_engagement and ads_management.',
    META_UNAVAILABLE: 'is temporarily unavailable. The lead will be retried.',
    META_ERROR: 'returned an error.'
  }[kind] + ' (HTTP ' + status + (code ? ', code ' + code : '') + (subcode ? '/' + subcode : '') + ')' + (detail ? ' — ' + detail : '');
  return { ok: false, status, kind, retry, delayMinutes: delay, message };
}

function _liFetchAll_(requests) {
  if (!requests.length) return [];
  try {
    return UrlFetchApp.fetchAll(requests).map(_liMetaResult_);
  } catch (error) {
    // Network-level failure for the whole batch: every lead retries later.
    return requests.map(() => ({ ok: false, status: 0, kind: 'META_UNAVAILABLE', retry: true, delayMinutes: 0, message: 'Could not reach the Meta Graph API. The lead will be retried.' }));
  }
}

function _liNoteMetaHealth_(result) {
  try {
    PropertiesService.getScriptProperties().setProperty(LI_META_HEALTH_PROP_, JSON.stringify({
      ok: !!result.ok, at: _liNow_(), kind: result.ok ? '' : result.kind, status: result.status || 0,
      message: result.ok ? '' : _liText_(result.message, 300)
    }));
  } catch (_) {}
}

// Fetches full lead details for queue items in parallel. Returns an array aligned
// with `events`: { ok, body, extras } or { ok:false, kind, retry, message, status }.
function _liMetaFetchLeads_(events, sourceConfig) {
  const version = sourceConfig.apiVersion;
  let results = _liFetchAll_(events.map(event => _liMetaRequest_(event.leadgen_id, { fields: LI_META_LEAD_FIELDS_ }, version)));
  // Older API versions or restricted apps may reject an optional field; retry
  // those leads with the always-available field set.
  const fallback = results.map((result, i) => result.kind === 'META_FIELD' ? i : -1).filter(i => i >= 0);
  if (fallback.length) {
    const retried = _liFetchAll_(fallback.map(i => _liMetaRequest_(events[i].leadgen_id, { fields: LI_META_BASE_FIELDS_ }, version)));
    fallback.forEach((index, i) => { results[index] = retried[i]; });
  }
  results.forEach(result => { if (result.ok || ['META_AUTH', 'META_PERMISSION'].indexOf(result.kind) >= 0) _liNoteMetaHealth_(result); });
  return results.map((result, i) => {
    if (!result.ok) return result;
    const extras = {};
    try { Object.assign(extras, _liMetaAttribution_(result.body, events[i], sourceConfig)); }
    catch (error) { extras.metadataError = _liText_(error.message, 200); }
    return { ok: true, status: result.status, body: result.body, extras };
  });
}

// Form names and ad/ad set/campaign names. Failures are non-fatal: the lead is
// still created with the IDs it has. Cached for six hours.
function _liMetaAttribution_(leadBody, event, sourceConfig) {
  const extras = {};
  const cache = CacheService.getScriptCache();
  const formId = _liText_(leadBody.form_id || event.form_id, 30);
  if (formId && sourceConfig.fetchFormName !== false) {
    const configured = (sourceConfig.forms || []).find(form => form.formId === formId);
    if (configured && configured.name) extras.formName = configured.name;
    else {
      const cached = cache.get('LI_META_FORM_' + formId);
      if (cached) extras.formName = cached;
      else {
        const result = _liFetchAll_([_liMetaRequest_(formId, { fields: 'name' }, sourceConfig.apiVersion)])[0];
        if (result.ok && result.body.name) {
          extras.formName = _liText_(result.body.name, 200);
          cache.put('LI_META_FORM_' + formId, extras.formName, 21600);
        }
      }
    }
  }
  const adId = _liText_(leadBody.ad_id || event.ad_id, 30);
  if (adId && sourceConfig.fetchAdNames !== false && !(leadBody.ad_name && leadBody.campaign_name)) {
    const cached = cache.get('LI_META_AD_' + adId);
    let ad = null;
    if (cached) { try { ad = JSON.parse(cached); } catch (_) { ad = null; } }
    if (!ad) {
      const result = _liFetchAll_([_liMetaRequest_(adId, { fields: 'name,adset{id,name},campaign{id,name}' }, sourceConfig.apiVersion)])[0];
      if (result.ok) {
        ad = {
          adName: _liText_(result.body.name, 300),
          adSetId: _liText_(result.body.adset && result.body.adset.id, 30), adSetName: _liText_(result.body.adset && result.body.adset.name, 300),
          campaignId: _liText_(result.body.campaign && result.body.campaign.id, 30), campaignName: _liText_(result.body.campaign && result.body.campaign.name, 300)
        };
        cache.put('LI_META_AD_' + adId, JSON.stringify(ad), 21600);
      } else {
        extras.metadataError = 'Ad names unavailable: ' + result.kind;
      }
    }
    if (ad) Object.assign(extras, ad);
  }
  return extras;
}

// ── Verification handshake (doGet) ───────────────────────────────────────────
// Echoes hub.challenge only for a matching verify token on an enabled Meta source.
// ContentService answers through Google's one-time redirect; see the docs.
function _leadIntakeMetaVerification_(params) {
  let ok = false;
  try {
    const config = _liConfig_();
    const challenge = String(params['hub.challenge'] || '');
    const urlKey = _liSecret_('META_URL_KEY');
    ok = String(params['hub.mode'] || '') === 'subscribe' &&
      config.sources.META.enabled &&
      _liSafeEqual_(params['hub.verify_token'], _liSecret_('META_VERIFY_TOKEN')) &&
      (!urlKey || _liSafeEqual_(params.key, urlKey)) &&
      /^[A-Za-z0-9_.\-]{1,200}$/.test(challenge);
    _liAudit_({ email: 'meta-webhook' }, 'meta.verification', ok ? 'Verified' : 'Rejected');
    return ContentService.createTextOutput(ok ? challenge : 'Verification failed').setMimeType(ContentService.MimeType.TEXT);
  } catch (error) {
    logServerError_(error, { api: 'leadIntakeMetaVerification' });
    return ContentService.createTextOutput('Verification failed').setMimeType(ContentService.MimeType.TEXT);
  }
}

// ── Connection test ──────────────────────────────────────────────────────────
function _liMetaConnectionTest_() {
  requireConfigEditor();
  const config = _liConfig_().sources.META;
  const checks = [];
  if (!_liSecret_('META_PAGE_TOKEN')) return { ok: false, checks: [{ check: 'Page access token', ok: false, message: 'Not configured.' }] };
  const me = _liFetchAll_([_liMetaRequest_('me', { fields: 'id,name' }, config.apiVersion)])[0];
  _liNoteMetaHealth_(me);
  checks.push({ check: 'Token', ok: me.ok, message: me.ok ? 'Valid for ' + _liText_(me.body.name, 120) + ' (' + _liText_(me.body.id, 30) + ')' : me.message });
  if (me.ok) {
    (config.pageIds || []).slice(0, 10).forEach(pageId => {
      const page = _liFetchAll_([_liMetaRequest_(pageId, { fields: 'id,name' }, config.apiVersion)])[0];
      checks.push({ check: 'Page ' + pageId, ok: page.ok, message: page.ok ? _liText_(page.body.name, 120) : page.message });
      const apps = _liFetchAll_([_liMetaRequest_(pageId + '/subscribed_apps', {}, config.apiVersion)])[0];
      const subscribed = apps.ok && Array.isArray(apps.body.data) && apps.body.data.some(app => Array.isArray(app.subscribed_fields) && app.subscribed_fields.indexOf('leadgen') >= 0);
      checks.push({ check: 'Page ' + pageId + ' leadgen subscription', ok: subscribed, message: subscribed ? 'An app receives leadgen events for this Page.' : (apps.ok ? 'No app is subscribed to leadgen for this Page.' : apps.message) });
    });
    if (!(config.pageIds || []).length) checks.push({ check: 'Pages', ok: false, message: 'Add the Facebook Page IDs that own your lead forms.' });
  }
  if (!_liSecret_('META_VERIFY_TOKEN')) checks.push({ check: 'Verify token', ok: false, message: 'Generate a verify token before adding the callback URL in Meta.' });
  if (!_liSecret_('META_APP_SECRET')) checks.push({ check: 'App secret proof', ok: true, message: 'Optional: add the app secret to send appsecret_proof with Graph calls.' });
  return { ok: checks.every(check => check.ok), checks };
}

// ── Seen forms and backfill ─────────────────────────────────────────────────
function _liNoteMetaForm_(formId, pageId, formName) {
  if (!formId) return;
  try {
    const props = PropertiesService.getScriptProperties();
    const seen = _liMetaSeenForms_();
    const previous = seen[formId] || {};
    if (previous.pageId === pageId && previous.name === formName && previous.day === today()) return;
    seen[formId] = { pageId: pageId || previous.pageId || '', name: formName || previous.name || '', day: today() };
    const ids = Object.keys(seen);
    if (ids.length > 200) ids.sort((a, b) => String(seen[a].day).localeCompare(String(seen[b].day))).slice(0, ids.length - 200).forEach(id => { delete seen[id]; });
    props.setProperty(LI_META_SEEN_FORMS_PROP_, JSON.stringify(seen));
  } catch (_) {}
}

function _liMetaSeenForms_() {
  try {
    const seen = JSON.parse(PropertiesService.getScriptProperties().getProperty(LI_META_SEEN_FORMS_PROP_) || '{}') || {};
    // Remove the built-in sample left by previews in older deployments.
    delete seen['987654321098765'];
    return seen;
  } catch (_) { return {}; }
}

// Rebuild pagination requests with the Graph cursor, never a remote URL.
// Bound concurrency and report partial results instead of silently truncating.
function _liMetaCollections_(jobs, version, problems, visit) {
  const pending = jobs.slice();
  while (pending.length) {
    const group = pending.splice(0, 10);
    const results = _liFetchAll_(group.map(job => _liMetaRequest_(job.path, job.params, version)));
    results.forEach((result, i) => {
      const job = group[i];
      if (!result.ok || !Array.isArray(result.body.data)) {
        problems.push(job.label + ' — ' + (result.message || 'Meta returned an unexpected response.'));
        return;
      }
      visit(job, result.body.data);
      const paging = result.body.paging;
      if (!paging || !paging.next) return;
      const after = paging.cursors && paging.cursors.after;
      if (!after || after === job.params.after || (job.depth || 1) >= 20) {
        problems.push(job.label + ' — incomplete results. More records are available in Meta.');
        return;
      }
      pending.push(Object.assign({}, job, {
        depth: (job.depth || 1) + 1, params: Object.assign({}, job.params, { after })
      }));
    });
  }
}

// Query only Instant Forms returned by the configured Pages. This includes
// forms whose first notification never arrived and excludes stale preview IDs.
function _liMetaBackfill_(hours, requestId, preview) {
  const config = _liConfig_().sources.META;
  const until = _liClock_();
  const since = until - Math.min(168, Math.max(1, Number(hours) || 24)) * 3600000;
  const problems = [];
  const pages = _liUnique_(config.pageIds || []);
  if (!pages.length) throw new Error('Add the Facebook Page ID before checking for leads.');
  const ignored = new Set((config.forms || []).filter(f => f.kind === 'ignore').map(f => f.formId));
  const forms = new Map();
  const pageJobs = pages.map(pageId => ({ pageId, label: 'Page ' + pageId,
    path: pageId + '/leadgen_forms', params: { fields: 'id', limit: 100 } }));
  _liMetaCollections_(pageJobs, config.apiVersion, problems, (job, rows) => {
    rows.forEach(row => {
      const id = _liText_(row.id, 30);
      if (/^\d{5,25}$/.test(id)) forms.set(id, job.pageId);
    });
  });
  if (!forms.size && !problems.length) problems.push('No Instant Forms were visible. Check Page access and form permissions.');
  ignored.forEach(id => forms.delete(id));
  const filtering = JSON.stringify([{ field: 'time_created', operator: 'GREATER_THAN', value: Math.floor(since / 1000) - 1 }]);
  const formJobs = Array.from(forms, ([formId, pageId]) => ({
    formId, pageId, label: 'Form ' + formId, path: formId + '/leads',
    params: { fields: 'id,created_time', limit: 100, filtering }
  }));
  const unique = new Map(), checked = new Set();
  _liMetaCollections_(formJobs, config.apiVersion, problems, (job, rows) => {
    const { formId, pageId } = job;
    checked.add(formId);
    rows.forEach(lead => {
      const created = Date.parse(String(lead.created_time || '').replace(/([+-]\d{2})(\d{2})$/, '$1:$2'));
      const id = _liText_(lead.id, 30);
      if (!Number.isFinite(created) || created < since || created > until || !/^\d{5,25}$/.test(id)) return;
      unique.set(id, { key: _liIdempotencyKey_('META', id), source: 'META', platform: '', externalLeadId: id,
        pageId, formId, payload: { leadgen_id: id, page_id: pageId, form_id: formId,
          created_time: _liText_(lead.created_time, 40), backfill: true } });
    });
  });
  const result = { forms: forms.size, checked: checked.size, found: unique.size, queued: 0, alreadyKnown: 0, problems };
  if (preview || !unique.size) return result;
  const queued = _liEnqueue_('META', Array.from(unique.values()), { requestId: requestId || Utilities.getUuid(), endpoint: 'backfill' });
  if (!queued.success) problems.push('Leads could not be queued (' + queued.code + '). Retry after the queue clears.');
  result.queued = queued.accepted || 0;
  result.alreadyKnown = queued.duplicates || 0;
  return result;
}
