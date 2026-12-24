// ─── LeadIntakeService.js ────────────────────────────────────────────────────
// Durable multi-source lead intake.
//
//   doPost ?webhook=leads|indiamart|meta|facebook|instagram|custom-lead
//     → authenticate → parse events → LEAD_INTAKE_INBOX (acknowledged only after
//       the rows are written) → time-driven worker → Meta Graph fetch (outside
//       locks) → normalize/map → one atomic Sheets commit through
//       syncAtomicWrite_, which reuses saveLead (validation, duplicate rules,
//       initial follow-up, FSR, stamps) and records a receipt keyed by
//       SOURCE:EXTERNAL_LEAD_ID. That receipt is the durable duplicate registry:
//       retries and re-deliveries can never create a second lead.
//
// The existing Callyzer (bare URL / ?webhook=callyzer) and ECS routes are untouched.

const LI_INBOX_SHEET_ = 'LEAD_INTAKE_INBOX';
const LI_INBOX_HEADERS_ = [
  'Event ID', 'Request ID', 'Idempotency Key', 'Source', 'Platform', 'External Lead ID', 'Status', 'Outcome',
  'Attempts', 'Deliveries', 'Received At', 'Next Attempt At', 'Processing Started At', 'Processed At',
  'Duration Ms', 'Lead ID', 'Error Code', 'Error', 'Detail', 'API Status', 'Page ID', 'Form ID', 'Payload', 'Prepared'
];
const LI_TEXT_ID_COLUMNS_ = ['External Lead ID', 'Page ID', 'Form ID', 'Event ID', 'Request ID'];
const LI_DELIVERIES_SHEET_ = 'LEAD_INTAKE_DELIVERIES';
const LI_DELIVERY_HEADERS_ = ['Request ID', 'Received At', 'Endpoint', 'Source', 'Result', 'Accepted', 'Duplicates', 'Rejected', 'Duration Ms', 'Detail'];
const LI_ROUTES_ = { leads: '', indiamart: 'INDIAMART', meta: 'META', facebook: 'META', instagram: 'META', 'custom-lead': 'CUSTOM' };
const LI_WORKER_HANDLER_ = 'processLeadIntakeQueue_';
const LI_LEASE_PROP_ = 'LEAD_INTAKE_WORKER_LEASE';
const LI_WORKER_LAST_PROP_ = 'LEAD_INTAKE_WORKER_LAST';
const LI_CLEANUP_PROP_ = 'LEAD_INTAKE_CLEANUP_AT';
const LI_BACKFILL_PROP_ = 'LEAD_INTAKE_META_BACKFILL_AT';
const LI_BATCH_SIZE_ = 10;
const LI_MAX_PENDING_ = 10000;
const LI_STALE_PROCESSING_MS_ = 10 * 60 * 1000;
const LI_CELL_LIMIT_ = 45000;
const LI_STATUSES_FOR_UI_ = ['RECEIVED', 'PROCESSING', 'RETRY_PENDING', 'SUCCESS', 'DUPLICATE', 'FAILED'];

function _isLeadIntakeRoute_(route) {
  return Object.prototype.hasOwnProperty.call(LI_ROUTES_, String(route || ''));
}

// ── Webhook entry (doPost) ──────────────────────────────────────────────────
// Apps Script always answers HTTP 200; the JSON receipt says whether the events
// were durably recorded. HtmlService is used so senders get a direct 200 rather
// than ContentService's redirect (append &format=json for a JSON body).
function _leadIntakeWebhook_(e) {
  return withRequestContext_('leadIntakeWebhook', () => withServerContext_(() => {
    const started = _liClock_();
    const params = e && e.parameter || {};
    const route = String(params.webhook || '');
    let result;
    try {
      result = _liReceive_(route, params, e && e.postData && e.postData.contents || '');
    } catch (error) {
      logServerError_(error, { api: 'leadIntakeWebhook' });
      result = { success: false, code: 'PROCESSING_FAILED', retry: true };
    }
    result.requestId = result.requestId || requestMeta_().requestId || Utilities.getUuid();
    try { _liRecordDelivery_(route, result, _liClock_() - started); }
    catch (error) { logServerError_(error, { api: 'leadIntakeDeliveryLog' }); }
    const receipt = {
      success: !!result.success, code: result.code || (result.success ? 'RECEIVED' : 'REJECTED'),
      requestId: result.requestId, accepted: Number(result.accepted || 0), duplicates: Number(result.duplicates || 0),
      rejected: Number(result.rejected || 0)
    };
    if (params.format === 'json') return ContentService.createTextOutput(JSON.stringify(receipt)).setMimeType(ContentService.MimeType.JSON);
    return HtmlService.createHtmlOutput('<pre>' + _serverHtmlEscape_(JSON.stringify(receipt)) + '</pre>');
  }));
}

function _liReceive_(route, params, raw) {
  const routeSource = LI_ROUTES_[route] || '';
  const requestId = requestMeta_().requestId || Utilities.getUuid();
  const reject = (code, extra) => Object.assign({ success: false, code, requestId, source: routeSource }, extra || {});
  if (_liAuthThrottled_(routeSource || 'ANY')) return reject('RATE_LIMITED');
  if (typeof raw !== 'string' || !raw.trim()) return reject('EMPTY_PAYLOAD');
  if (raw.length > 1000000) return reject('PAYLOAD_TOO_LARGE');
  let body;
  try { body = JSON.parse(raw); } catch (_) { return reject('INVALID_JSON'); }
  const detected = _liDetectSource_(body);
  // Graph lead objects carry personal data directly; only authenticated admin
  // imports may supply them. Webhooks must send notifications or source records.
  const source = routeSource || (detected === 'META_LEAD' ? '' : detected);
  if (!source) return reject('UNSUPPORTED_PAYLOAD');
  if (routeSource && routeSource !== 'CUSTOM' && detected !== routeSource) return reject('PAYLOAD_SOURCE_MISMATCH');
  const config = _liConfig_();
  const sourceConfig = config.sources[source];
  if (!sourceConfig || !sourceConfig.enabled) return reject('SOURCE_DISABLED', { source });
  if (!_liAuthenticate_(source, params)) {
    _liNoteAuthFailure_(routeSource || 'ANY');
    return reject('UNAUTHORIZED', { source });
  }
  const parsed = source === 'INDIAMART' ? _liIndiamartEvents_(body, sourceConfig)
    : source === 'META' ? _liMetaEvents_(body, sourceConfig)
    : _liCustomEvents_(body);
  if (parsed.error) return reject(parsed.error, { source });
  const result = _liEnqueue_(source, parsed.events, { requestId, endpoint: route || 'leads' });
  return Object.assign({}, result, { requestId, source, rejected: Number(parsed.rejected || 0) + Number(result.rejected || 0), ignored: Number(parsed.ignored || 0) });
}

// URL keys authenticate IndiaMART and custom senders. Meta cannot sign anything
// Apps Script can read; an optional URL key plus the Page allowlist and Graph
// re-fetch protect it (see LeadIntakeMeta.js).
function _liAuthenticate_(source, params) {
  const key = String(params && params.key || '');
  if (source === 'INDIAMART') return _liSafeEqual_(key, _liSecret_('INDIAMART_KEY'));
  if (source === 'CUSTOM') return _liSafeEqual_(key, _liSecret_('CUSTOM_KEY'));
  if (source === 'META') {
    const urlKey = _liSecret_('META_URL_KEY');
    return !urlKey || _liSafeEqual_(key, urlKey);
  }
  return false;
}

function _liAuthBucket_(scope) {
  return 'LI_AUTH_FAIL_' + scope + '_' + Math.floor(_liClock_() / 60000);
}

function _liAuthThrottled_(scope) {
  try { return Number(CacheService.getScriptCache().get(_liAuthBucket_(scope)) || 0) >= 30; }
  catch (_) { return false; }
}

function _liNoteAuthFailure_(scope) {
  try {
    const cache = CacheService.getScriptCache(), key = _liAuthBucket_(scope);
    cache.put(key, String(Number(cache.get(key) || 0) + 1), 120);
  } catch (_) {}
}

// ── Sheet helpers ───────────────────────────────────────────────────────────
// One clock for queue scheduling so retries, leases and retention agree.
function _liClock_() {
  return Date.now();
}

function _liNow_() {
  return _liStamp_(_liClock_());
}

function _liStamp_(ms) {
  return Utilities.formatDate(new Date(ms), Session.getScriptTimeZone(), 'yyyy-MM-dd HH:mm:ss');
}

function _liTable_(name, headers, create) {
  let sheet = getSpreadsheet(name).getSheetByName(name);
  if (!sheet) {
    if (!create) return { sheet: null, headers: headers.slice(), index: {} };
    safeInitHeaders(name, headers);
    sheet = getSheet(name);
  }
  const read = () => {
    const width = sheet.getLastColumn();
    return width ? sheet.getRange(1, 1, 1, width).getValues()[0].map(header => String(header == null ? '' : header).trim()) : [];
  };
  let current = read();
  if (headers.some(header => current.indexOf(header) < 0)) {
    safeInitHeaders(name, headers);
    current = read();
  }
  const index = {};
  current.forEach((header, i) => { if (header && !(header in index)) index[header] = i; });
  return { sheet, headers: current, index };
}

function _liInboxTable_(create) {
  return _liTable_(LI_INBOX_SHEET_, LI_INBOX_HEADERS_, create);
}

function _liCellValue_(header, value) {
  if (value === null || value === undefined) return '';
  if (LI_TEXT_ID_COLUMNS_.indexOf(header) >= 0 && /^\d+$/.test(String(value))) return "'" + value;
  return value;
}

function _liRowValues_(table, record) {
  const row = table.headers.map(header => _liCellValue_(header, record[header]));
  return sanitizeSheetRowValues_(row);
}

function _liRecordFromRow_(table, values, rowNumber) {
  const record = { _row: rowNumber };
  table.headers.forEach((header, i) => {
    if (!header) return;
    const value = values[i];
    record[header] = value instanceof Date ? normalizeSheetValue(value) : (value === null || value === undefined ? '' : value);
  });
  return record;
}

// Reads every row without the two large JSON columns when they sit at the end.
function _liReadInbox_(table) {
  const last = table.sheet ? table.sheet.getLastRow() : 0;
  if (last < 2) return [];
  const needed = LI_INBOX_HEADERS_.filter(header => header !== 'Payload' && header !== 'Prepared');
  const width = Math.max.apply(null, needed.map(header => table.index[header])) + 1;
  const values = table.sheet.getRange(2, 1, last - 1, width).getValues();
  const partial = { headers: table.headers.slice(0, width) };
  return values.map((row, i) => _liRecordFromRow_(partial, row, i + 2)).filter(record => record['Event ID']);
}

function _liReadFullRow_(table, rowNumber) {
  const values = table.sheet.getRange(rowNumber, 1, 1, table.headers.length).getValues()[0];
  return _liRecordFromRow_(table, values, rowNumber);
}

// Writes field changes to the row holding eventId. Rows are verified by Event ID
// because a manual edit could have moved them.
function _liUpdateEvents_(table, updates) {
  let idColumn = null;
  updates.forEach(update => {
    let record = _liReadFullRow_(table, update.row);
    if (String(record['Event ID']) !== String(update.eventId)) {
      if (!idColumn) {
        const last = table.sheet.getLastRow();
        idColumn = last > 1 ? table.sheet.getRange(2, table.index['Event ID'] + 1, last - 1, 1).getValues().map(row => String(row[0])) : [];
      }
      const index = idColumn.indexOf(String(update.eventId));
      if (index < 0) return;
      record = _liReadFullRow_(table, index + 2);
    }
    Object.assign(record, update.fields);
    table.sheet.getRange(record._row, 1, 1, table.headers.length).setValues([_liRowValues_(table, record)]);
  });
}

// ── Enqueue ─────────────────────────────────────────────────────────────────
// Deduplicates by idempotency key (queue + this request), then appends in one
// write and flushes before the caller acknowledges.
function _liEnqueue_(source, events, meta) {
  if (!events || !events.length) return { success: true, code: 'NO_EVENTS', accepted: 0, duplicates: 0, rejected: 0, eventIds: [] };
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(15000)) return { success: false, code: 'BUSY', retry: true, accepted: 0, duplicates: 0 };
  try {
    const table = _liInboxTable_(true);
    const last = table.sheet.getLastRow();
    const existing = new Map();
    let pending = 0;
    if (last > 1) {
      const keyColumn = table.index['Idempotency Key'], statusColumn = table.index.Status, idColumn = table.index['Event ID'];
      const first = Math.min(keyColumn, statusColumn, idColumn), width = Math.max(keyColumn, statusColumn, idColumn) - first + 1;
      table.sheet.getRange(2, first + 1, last - 1, width).getValues().forEach((row, i) => {
        const key = String(row[keyColumn - first] || '');
        if (key && !existing.has(key)) existing.set(key, i + 2);
        if (['RECEIVED', 'RETRY_PENDING', 'PROCESSING'].indexOf(String(row[statusColumn - first])) >= 0) pending++;
      });
    }
    if (pending + events.length > LI_MAX_PENDING_) return { success: false, code: 'INBOX_FULL', retry: true, accepted: 0, duplicates: 0 };
    const receivedAt = _liNow_();
    const seen = new Set();
    const rows = [], eventIds = [], duplicateRows = [];
    let duplicates = 0, rejected = 0;
    events.forEach(event => {
      if (existing.has(event.key) || seen.has(event.key)) {
        duplicates++;
        if (existing.has(event.key)) duplicateRows.push(existing.get(event.key));
        return;
      }
      const payload = JSON.stringify(event.payload);
      if (payload.length > LI_CELL_LIMIT_) { rejected++; return; }
      seen.add(event.key);
      const eventId = generateUUID();
      eventIds.push(eventId);
      rows.push(_liRowValues_(table, {
        'Event ID': eventId, 'Request ID': meta.requestId || '', 'Idempotency Key': event.key, Source: source,
        Platform: event.platform || '', 'External Lead ID': event.externalLeadId, Status: 'RECEIVED', Outcome: '',
        Attempts: 0, Deliveries: 1, 'Received At': receivedAt, 'Next Attempt At': receivedAt,
        'Page ID': event.pageId || '', 'Form ID': event.formId || '', Payload: payload, Prepared: ''
      }));
    });
    if (rows.length) table.sheet.getRange(last + 1, 1, rows.length, table.headers.length).setValues(rows);
    // Count re-deliveries for monitoring; bounded so a retry storm stays cheap.
    const deliveriesColumn = table.index.Deliveries + 1;
    duplicateRows.slice(0, 50).forEach(row => {
      const cell = table.sheet.getRange(row, deliveriesColumn, 1, 1);
      cell.setValues([[Number(cell.getValues()[0][0] || 0) + 1]]);
    });
    SpreadsheetApp.flush();
    if (rows.length) _liEnsureWorker_();
    return {
      success: true, code: rows.length ? 'RECEIVED' : (duplicates ? 'DUPLICATE' : 'NO_EVENTS'),
      accepted: rows.length, duplicates, rejected, eventIds
    };
  } finally { lock.releaseLock(); }
}

// Best-effort request log (no payloads, no personal data), trimmed to 500 rows.
function _liRecordDelivery_(route, result, durationMs) {
  const table = _liTable_(LI_DELIVERIES_SHEET_, LI_DELIVERY_HEADERS_, true);
  const record = {
    'Request ID': result.requestId || '', 'Received At': _liNow_(), Endpoint: route || 'leads', Source: result.source || '',
    Result: result.code || (result.success ? 'RECEIVED' : 'REJECTED'), Accepted: Number(result.accepted || 0),
    Duplicates: Number(result.duplicates || 0), Rejected: Number(result.rejected || 0), 'Duration Ms': durationMs,
    Detail: result.ignored ? result.ignored + ' non-lead change(s) ignored' : ''
  };
  table.sheet.appendRow(_liRowValues_(table, record));
  if (table.sheet.getLastRow() > 600) {
    const lock = LockService.getScriptLock();
    if (lock.tryLock(500)) {
      try { if (table.sheet.getLastRow() > 600) table.sheet.deleteRows(2, table.sheet.getLastRow() - 501); }
      finally { lock.releaseLock(); }
    }
  }
}

function _liDeliveryRows_(limit) {
  const table = _liTable_(LI_DELIVERIES_SHEET_, LI_DELIVERY_HEADERS_, false);
  if (!table.sheet || table.sheet.getLastRow() < 2) return [];
  const last = table.sheet.getLastRow(), count = Math.min(limit || 30, last - 1);
  return table.sheet.getRange(last - count + 1, 1, count, table.headers.length).getValues().reverse()
    .map((row, i) => _liRecordFromRow_(table, row, last - i));
}

// ── Setup and worker trigger ────────────────────────────────────────────────
function _liEnsureWorker_() {
  if (!ScriptApp.getProjectTriggers().some(trigger => trigger.getHandlerFunction() === LI_WORKER_HANDLER_)) {
    ScriptApp.newTrigger(LI_WORKER_HANDLER_).timeBased().everyMinutes(1).create();
  }
}

// Creates the intake sheets and the tables the atomic commit writes to. It does
// not turn on browser two-way sync; only the receipt sheet is shared.
function _liSetup_(config) {
  const lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    safeInitHeaders(LI_INBOX_SHEET_, LI_INBOX_HEADERS_);
    safeInitHeaders(LI_DELIVERIES_SHEET_, LI_DELIVERY_HEADERS_);
    safeInitHeaders(LI_AUDIT_SHEET_, LI_AUDIT_HEADERS_);
    safeInitHeaders(SYNC_RECEIPTS_, SYNC_RECEIPT_HEADERS_);
    ensureFollowupSheets_();
    ensureCustomFieldValueSheets_();
    safeInitHeaders(FSR_SYNC_QUEUE_SHEET_, FSR_SYNC_QUEUE_HEADERS_);
  } finally { lock.releaseLock(); }
  _liEnsureLeadSourceValues_(config || _liConfig_());
  _liEnsureWorker_();
}

// Adds the intake source labels to the Lead Source dropdown so filters list them.
function _liEnsureLeadSourceValues_(config) {
  const labels = [];
  LI_SOURCES_.forEach(source => {
    const sourceConfig = config.sources[source];
    if (!sourceConfig.enabled) return;
    labels.push(sourceConfig.label);
    if (source === 'META') labels.push(sourceConfig.platformLabels.FACEBOOK, sourceConfig.platformLabels.INSTAGRAM);
  });
  const existing = new Set(getAllRows(SHEET_NAMES.CONFIG)
    .filter(row => String(row['Config Type']) === 'Lead Source')
    .map(row => String(row.Value || '').trim().toLowerCase()));
  let added = 0;
  _liUnique_(labels).forEach(label => {
    if (!label || existing.has(label.toLowerCase())) return;
    insertRow(SHEET_NAMES.CONFIG, { 'Config ID': generateUUID(), 'Config Type': 'Lead Source', Value: label, Status: 'Active' });
    added++;
  });
  if (added) { invalidateAppConfigCache(); _bumpStamp('config'); }
}

// ── Worker ──────────────────────────────────────────────────────────────────
// Private time-trigger entry point (every minute). One worker at a time via a
// lease; each batch claims rows under the script lock, does Graph calls without
// it, and commits each lead atomically.
function processLeadIntakeQueue_() {
  return withServerContext_(() => withRequestContext_('leadIntakeWorker', () => _liRunWorker_({ budgetMs: 240000 })));
}

function _liRunWorker_(options) {
  const lease = _liAcquireLease_();
  if (!lease) return { skipped: true, reason: 'Another worker is running.' };
  const started = _liClock_();
  const summary = { processed: 0, created: 0, existing: 0, review: 0, duplicate: 0, retry: 0, failed: 0 };
  try {
    _liRecoverStale_();
    const budget = options && options.budgetMs || 240000;
    while (_liClock_() - started < budget) {
      if (!_liProcessBatch_(summary)) break;
    }
    if (!(options && options.skipMaintenance)) {
      try { _liMaybeBackfill_(); } catch (error) { logServerError_(error, { api: 'leadIntakeBackfill' }); }
      try { _liMaybeCleanup_(); } catch (error) { logServerError_(error, { api: 'leadIntakeCleanup' }); }
    }
  } finally {
    _liReleaseLease_(lease);
    try {
      PropertiesService.getScriptProperties().setProperty(LI_WORKER_LAST_PROP_, JSON.stringify(Object.assign({ at: _liNow_(), durationMs: _liClock_() - started }, summary)));
    } catch (_) {}
  }
  return summary;
}

function _liAcquireLease_() {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(5000)) return null;
  try {
    const props = PropertiesService.getScriptProperties();
    let current = null;
    try { current = JSON.parse(props.getProperty(LI_LEASE_PROP_) || 'null'); } catch (_) { current = null; }
    if (current && Number(current.until) > _liClock_()) return null;
    const lease = { id: Utilities.getUuid(), until: _liClock_() + 330000 };
    props.setProperty(LI_LEASE_PROP_, JSON.stringify(lease));
    return lease;
  } finally { lock.releaseLock(); }
}

function _liReleaseLease_(lease) {
  try {
    const props = PropertiesService.getScriptProperties();
    const current = JSON.parse(props.getProperty(LI_LEASE_PROP_) || 'null');
    if (current && current.id === lease.id) props.deleteProperty(LI_LEASE_PROP_);
  } catch (_) {}
}

// Rows left PROCESSING by a crashed or timed-out execution go back to the queue.
function _liRecoverStale_() {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(10000)) return 0;
  try {
    const table = _liInboxTable_(false);
    if (!table.sheet) return 0;
    const cutoff = _liStamp_(_liClock_() - LI_STALE_PROCESSING_MS_);
    const maxAttempts = _liConfig_().maxAttempts;
    const stale = _liReadInbox_(table).filter(record => record.Status === 'PROCESSING' && String(record['Processing Started At'] || '') < cutoff);
    _liUpdateEvents_(table, stale.map(record => ({
      row: record._row, eventId: record['Event ID'],
      fields: Number(record.Attempts || 0) >= maxAttempts
        ? { Status: 'FAILED', 'Error Code': 'INTERRUPTED', Error: 'Processing was interrupted too many times.', 'Processed At': _liNow_() }
        : { Status: 'RETRY_PENDING', 'Error Code': 'INTERRUPTED', Error: 'Processing was interrupted and will be retried.', 'Next Attempt At': _liNow_() }
    })));
    if (stale.length) SpreadsheetApp.flush();
    return stale.length;
  } finally { lock.releaseLock(); }
}

function _liProcessBatch_(summary) {
  const config = _liConfig_();
  let table, claimed;
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(10000)) return 0;
  try {
    table = _liInboxTable_(false);
    if (!table.sheet) return 0;
    const due = _liNow_();
    const candidates = _liReadInbox_(table)
      .filter(record => (record.Status === 'RECEIVED' || record.Status === 'RETRY_PENDING') && String(record['Next Attempt At'] || '') <= due)
      .sort((a, b) => String(a['Received At']).localeCompare(String(b['Received At'])))
      .slice(0, LI_BATCH_SIZE_);
    if (!candidates.length) return 0;
    const startedAt = _liNow_();
    claimed = candidates.map(record => {
      const full = _liReadFullRow_(table, record._row);
      full.Attempts = Number(full.Attempts || 0) + 1;
      return full;
    });
    _liUpdateEvents_(table, claimed.map(record => ({ row: record._row, eventId: record['Event ID'], fields: { Status: 'PROCESSING', 'Processing Started At': startedAt, Attempts: record.Attempts } })));
    SpreadsheetApp.flush();
  } finally { lock.releaseLock(); }

  const context = _liWorkerContext_(config);
  const metaItems = claimed.filter(item => item.Source === 'META' && !_liPreparedPayload_(item) && !(_liJson_(item.Payload) || {}).lead);
  const fetched = new Map();
  if (metaItems.length && !context.error) {
    try {
      const results = _liMetaFetchLeads_(metaItems.map(item => _liJson_(item.Payload) || {}), config.sources.META);
      metaItems.forEach((item, i) => fetched.set(item['Event ID'], results[i]));
    } catch (error) {
      metaItems.forEach(item => fetched.set(item['Event ID'], {
        ok: false, retry: !!error.leadIntakeRetry, kind: error.leadIntakeCode || 'META_UNAVAILABLE', status: 0,
        delayMinutes: error.leadIntakeDelay || 0, message: error.message
      }));
    }
  }
  const updates = claimed.map(item => {
    const started = _liClock_();
    const outcome = _liProcessItem_(item, context, fetched.get(item['Event ID']));
    outcome.fields['Duration Ms'] = _liClock_() - started;
    _liCount_(summary, outcome.fields);
    return { row: item._row, eventId: item['Event ID'], fields: outcome.fields };
  });

  const writeLock = LockService.getScriptLock();
  writeLock.waitLock(30000);
  try {
    _liUpdateEvents_(table, updates);
    SpreadsheetApp.flush();
  } finally { writeLock.releaseLock(); }
  return claimed.length;
}

function _liCount_(summary, fields) {
  summary.processed++;
  if (fields.Status === 'RETRY_PENDING') summary.retry++;
  else if (fields.Status === 'FAILED') summary.failed++;
  else if (fields.Status === 'DUPLICATE') summary.duplicate++;
  else if (fields.Outcome === 'CREATED') summary.created++;
  else if (fields.Outcome === 'EXISTING_CLIENT') summary.existing++;
  else if (fields.Outcome === 'REVIEW') summary.review++;
}

function _liJson_(text) {
  if (!text || typeof text !== 'string') return null;
  try { return JSON.parse(text); } catch (_) { return null; }
}

function _liPreparedPayload_(item) {
  const prepared = _liJson_(item.Prepared);
  return prepared && prepared.version === 1 && prepared.payload ? prepared : null;
}

function _liWorkerContext_(config, options) {
  const users = _liActiveUsers_();
  const stages = getAllStages()
    .filter(stage => stage['Is Active'] !== false && stage['Is Active'] !== 'FALSE')
    .sort((a, b) => Number(a['Stage Order'] || 0) - Number(b['Stage Order'] || 0));
  const truthy = value => value === true || value === 'TRUE';
  const initial = stages.find(stage => truthy(stage['Is Initial Stage'])) || stages.find(stage => !truthy(stage['Is Final Stage'])) || stages[0];
  let actor = null, actorError = '';
  try { actor = _liAssertActor_(config.actorUserId, users); }
  catch (error) { actorError = 'Integration user: ' + error.message; }
  const allowMissing = !!(options && options.allowMissingActor);
  return {
    config, users, userIds: new Set(users.map(user => user.id)),
    stageIds: new Set(stages.map(stage => String(stage['Stage ID']))),
    initialStageId: initial ? String(initial['Stage ID']) : '',
    catalog: _liFieldCatalog_(),
    actor: actor || (allowMissing ? { id: '', email: '', name: '' } : null),
    error: allowMissing ? '' : actorError, actorError
  };
}

function _liProcessItem_(item, context, metaResult) {
  const maxAttempts = context.config.maxAttempts;
  const attempts = Number(item.Attempts || 1);
  const base = { 'Processed At': _liNow_(), 'Error Code': '', Error: '', Detail: '' };
  let prepared = null;
  try {
    if (context.error) throw _liFailure_('CONFIG', context.error, false);
    prepared = _liPreparedPayload_(item);
    if (!prepared) {
      const forced = (_liJson_(item.Prepared) || {}).forceKind || '';
      prepared = _liPrepare_(item, context, metaResult, forced);
      // Only the live worker may remember a form, and only from a Graph lead.
      // A pasted sample or a preview must never become a production form.
      if (item.Source === 'META' && metaResult && metaResult.ok && metaResult.body.form_id) {
        _liNoteMetaForm_(metaResult.body.form_id, prepared.lead.pageId, prepared.lead.formName);
      }
    }
    const preparedText = _liPreparedText_(prepared);
    const common = Object.assign({}, base, { Prepared: preparedText, Platform: prepared.platform || item.Platform || '', 'API Status': prepared.apiStatus || '' });
    if (prepared.kind === 'ignore') return { fields: Object.assign(common, { Status: 'SUCCESS', Outcome: 'IGNORED', Detail: prepared.reason }) };
    if (prepared.kind !== 'sales') {
      return { fields: Object.assign(common, { Status: 'SUCCESS', Outcome: 'REVIEW', Detail: (prepared.kind === 'recruitment' ? 'Recruitment lead held for review. ' : 'Held for review. ') + (prepared.reason || '') }) };
    }
    if (prepared.errors && prepared.errors.length) {
      return { fields: Object.assign(common, { Status: 'FAILED', Outcome: '', 'Error Code': 'MISSING_REQUIRED', Error: prepared.errors.join(' ') }) };
    }
    const saved = _liCommit_(context.actor, item['Idempotency Key'], prepared);
    if (saved.state === 'committed') {
      const result = saved.result || {};
      const duplicate = saved.repeated && attempts <= 1 && !saved.afterRetry;
      return { fields: Object.assign(common, {
        Status: duplicate ? 'DUPLICATE' : 'SUCCESS',
        Outcome: result.outcome || 'CREATED',
        'Lead ID': result.leadId || '',
        Detail: duplicate ? 'This lead was already processed earlier; no new record was created.'
          : result.outcome === 'EXISTING_CLIENT' ? 'Existing client matched by ' + (result.matchedOn || 'contact') + '; enquiry added to the lead activity log.'
          : 'Lead created' + (prepared.assignedBy ? ' and assigned by ' + prepared.assignedBy.toLowerCase() : '') + '.'
      }) };
    }
    if (saved.state === 'invalid') {
      return { fields: Object.assign(common, { Status: 'FAILED', Outcome: '', 'Error Code': 'VALIDATION', Error: _liText_(saved.message, 1000) }) };
    }
    throw _liFailure_('SHEETS_BUSY', saved.message || 'Google Sheets did not confirm the save.', true);
  } catch (error) {
    const known = !!error.leadIntakeCode;
    const message = _liText_(error && error.message || String(error), 1000);
    const retry = known ? error.leadIntakeRetry : !/required|invalid|must be|must have|duplicate|not allowed|outside|permission denied|cannot|not found/i.test(message);
    if (!known) logServerError_(error, { api: 'leadIntakeProcess', source: item.Source });
    const fields = Object.assign({}, base, {
      Prepared: prepared ? _liPreparedText_(prepared) : (item.Prepared || ''),
      'Error Code': known ? error.leadIntakeCode : (retry ? 'INTERNAL' : 'VALIDATION'),
      Error: message, 'API Status': error.leadIntakeApiStatus || (metaResult && metaResult.status) || ''
    });
    if (retry && attempts < maxAttempts) {
      const delay = error.leadIntakeDelay || Math.min(60, Math.pow(2, Math.max(0, attempts - 1)));
      return { fields: Object.assign(fields, { Status: 'RETRY_PENDING', 'Next Attempt At': _liStamp_(_liClock_() + delay * 60000), Detail: 'Retry ' + attempts + ' of ' + maxAttempts + ' in ' + delay + ' min.' }) };
    }
    return { fields: Object.assign(fields, { Status: 'FAILED', Detail: retry ? 'Stopped after ' + attempts + ' attempts.' : 'Needs attention before reprocessing.' }) };
  }
}

function _liPreparedText_(prepared) {
  let text = JSON.stringify(prepared);
  if (text.length > LI_CELL_LIMIT_) {
    const slim = Object.assign({}, prepared, { lead: null, leadOmitted: true });
    text = JSON.stringify(slim);
  }
  return text.length > LI_CELL_LIMIT_ ? '' : text;
}

// Normalize, classify, map and assign one queue item.
function _liPrepare_(item, context, metaResult, forceKind) {
  const source = String(item.Source || '');
  const sourceConfig = context.config.sources[source];
  if (!sourceConfig) throw _liFailure_('INVALID_RECORD', 'Unknown lead source ' + source + '.', false);
  const payload = _liJson_(item.Payload);
  if (!payload) throw _liFailure_('INVALID_RECORD', 'The stored payload is not valid JSON.', false);
  let normalized;
  if (source === 'INDIAMART') normalized = _liNormalizeIndiamart_(payload, item['Received At']);
  else if (source === 'CUSTOM') normalized = _liNormalizeCustom_(payload, item['Received At'], String(item['External Lead ID'] || ''));
  else {
    let leadBody = _liIsObject_(payload.lead) ? payload.lead : null, extras = {};
    if (!leadBody) {
      if (!metaResult) throw _liFailure_('META_NOT_FETCHED', 'Lead details have not been fetched from Meta yet.', true);
      if (!metaResult.ok) throw _liFailure_(metaResult.kind, metaResult.message, metaResult.retry, metaResult.delayMinutes, metaResult.status);
      leadBody = metaResult.body;
      extras = metaResult.extras || {};
    }
    normalized = _liNormalizeMeta_(leadBody, payload, extras, item['Received At']);
  }
  if (normalized.error) throw _liFailure_('INVALID_RECORD', 'The lead record is invalid (' + normalized.error + ').', false);
  const lead = normalized.lead;
  const classification = _liClassify_(lead, sourceConfig, forceKind);
  const mapped = _liMapLead_(lead, payload, sourceConfig, classification.form, context.catalog);
  const stageId = sourceConfig.stageId && context.stageIds.has(sourceConfig.stageId) ? sourceConfig.stageId : context.initialStageId;
  if (!stageId) throw _liFailure_('CONFIG', 'No active pipeline stage is available for new leads.', false);
  mapped.payload['Stage ID'] = stageId;
  let assignedBy = '';
  if (classification.kind === 'sales') {
    const assignee = _liChooseAssignee_(lead, sourceConfig, classification.form, context);
    if (assignee.userId) mapped.payload['Assigned To'] = assignee.userId;
    assignedBy = assignee.reason;
  }
  return {
    version: 1, kind: classification.kind, reason: classification.reason, lead, payload: mapped.payload,
    errors: mapped.errors, companyIsFallback: mapped.companyIsFallback, sourceLabel: mapped.sourceLabel,
    assignedBy, platform: lead.platform || '', apiStatus: metaResult && metaResult.status || ''
  };
}

function _liChooseAssignee_(lead, sourceConfig, form, context) {
  const assignment = form && form.assignment ? form.assignment : (sourceConfig.assignment || { mode: 'actor' });
  const active = context.userIds;
  const rule = (assignment.rules || []).find(item =>
    String(lead[item.field] || '').trim().toLowerCase() === String(item.equals || '').trim().toLowerCase() && active.has(item.assignTo));
  if (rule) return { userId: rule.assignTo, reason: 'Rule (' + rule.field + ' = ' + rule.equals + ')' };
  const pool = (assignment.userIds || []).filter(id => active.has(id));
  if (assignment.mode === 'fixed' && pool.length) return { userId: pool[0], reason: 'Fixed user' };
  if (assignment.mode === 'round_robin' && pool.length) {
    const key = 'LEAD_INTAKE_RR_' + (form && form.assignment ? 'FORM_' + form.formId : lead.source);
    const props = PropertiesService.getScriptProperties();
    const next = Number(props.getProperty(key) || 0);
    if (!context.preview) props.setProperty(key, String((next + 1) % 1000000));
    return { userId: pool[next % pool.length], reason: 'Round robin' };
  }
  return { userId: context.actor && context.actor.id || '', reason: 'Integration user' };
}

// ── Atomic commit ───────────────────────────────────────────────────────────
// The operation ID is derived from the idempotency key, so the commit receipt
// makes every retry, re-delivery and reprocess of the same lead a no-op.
function _liOperationId_(key) {
  const hash = leadCacheDigest_('lead-intake:v1:' + key);
  return [hash.slice(0, 8), hash.slice(8, 12), hash.slice(12, 16), hash.slice(16, 20), hash.slice(20, 32)].join('-');
}

// `afterRetry` marks a receipt found after this call already attempted a commit
// (e.g. Sheets applied the batch but reported an error): that receipt is this
// event's own success, not a duplicate delivery.
function _liCommit_(actor, key, prepared) {
  const command = { id: _liOperationId_(key), action: 'leadIntake', args: [{ intakeKey: key }], bases: [] };
  let retried = false;
  for (let attempt = 0; attempt < 3; attempt++) {
    let saved;
    try {
      saved = syncAtomicWrite_(actor, command, () => _liApplyIntake_(actor, key, prepared));
    } catch (error) {
      const message = String(error && error.message || error);
      // A receipt from a different integration user: the lead already exists.
      if (/Invalid operation ID reuse/.test(message)) return Object.assign(_liReceiptResult_(command.id) || { state: 'committed', result: {}, repeated: true }, { afterRetry: retried });
      if (/SYNC_SETUP_REQUIRED/.test(message)) { safeInitHeaders(SYNC_RECEIPTS_, SYNC_RECEIPT_HEADERS_); retried = true; continue; }
      if (/SYNC_CONFLICT/.test(message)) { Utilities.sleep(1000); retried = true; continue; }
      throw error;
    }
    if (saved.state !== 'retry') return Object.assign(saved, { afterRetry: retried });
    retried = true;
    Utilities.sleep(1500 * (attempt + 1));
  }
  return { state: 'retry', message: 'Google Sheets is busy. The lead will be retried.' };
}

function _liReceiptResult_(operationId) {
  const sheet = getSpreadsheet(SYNC_RECEIPTS_).getSheetByName(SYNC_RECEIPTS_);
  if (!sheet || sheet.getLastRow() < 2) return null;
  const row = sheet.getRange(2, 1, sheet.getLastRow() - 1, 4).getValues().find(values => values[0] === operationId);
  if (!row) return null;
  return { state: 'committed', result: _liJson_(String(row[3])) || {}, repeated: true };
}

function _liApplyIntake_(actor, key, prepared) {
  return withTrustedWriteUser_(actor.email, () => {
    const payload = Object.assign({}, prepared.payload);
    const match = _liFindExistingLead_(payload, prepared);
    if (match) {
      insertLeadActivityLog_(match.leadId, 'New Enquiry', '', prepared.sourceLabel, _liEnquiryRemark_(prepared, key), actor.id);
      return respond({ leadId: match.leadId, outcome: 'EXISTING_CLIENT', matchedOn: match.on });
    }
    const point = syncTxSavepoint_();
    let result = saveLead(payload, actor.email);
    // A name used as the company can collide with an unrelated client; keep
    // the enquiry by making that fallback name distinct.
    if (!result.success && prepared.companyIsFallback && /company already exists|client and product already exist/i.test(String(result.error))) {
      syncTxRestore_(point);
      payload['Company Name'] = _liDistinctCompanyName_(prepared);
      result = saveLead(payload, actor.email);
    }
    if (!result.success) return result;
    return respond({ leadId: result.data, outcome: 'CREATED' });
  });
}

function _liDistinctCompanyName_(prepared) {
  const lead = prepared.lead || {};
  const suffix = String(lead.mobile || '').replace(/\D/g, '').slice(-4) || String(lead.city || '') || String(lead.externalLeadId || '').slice(-6);
  return String(prepared.payload['Company Name'] || lead.clientName || 'Lead') + ' (' + suffix + ')';
}

// Existing-client detection reuses the portal's duplicate map: phone and every
// alternate number, case-insensitive email, then exact company name (skipped
// when the company is only the person's name). CS keeps its company-only rule.
function _liFindExistingLead_(payload, prepared) {
  const map = _leadExistingDuplicateMap_('');
  const lead = prepared.lead || {};
  const nameOnly = typeof _leadNameOnlyDuplicates_ === 'function' && _leadNameOnlyDuplicates_();
  if (!nameOnly) {
    for (const number of leadPhoneNumbers_(payload).concat(lead.mobile ? [lead.mobile] : [], String(lead.alternateMobile || '').split('\n'))) {
      const key = leadPhoneKey_(number);
      if (key && map.phone[key]) return { leadId: map.phone[key], on: 'phone' };
    }
    for (const email of [payload.Email, lead.email, lead.alternateEmail]) {
      const key = _leadNormEmail_(email);
      if (key && map.email[key]) return { leadId: map.email[key], on: 'email' };
    }
  }
  if (!prepared.companyIsFallback) {
    const company = _leadNormText_(payload['Company Name']);
    if (company && map.company[company]) return { leadId: map.company[company], on: 'company name' };
  }
  return null;
}

function _liEnquiryRemark_(prepared, key) {
  const lead = prepared.lead || {};
  const lines = ['New ' + (prepared.sourceLabel || lead.source) + ' enquiry' + (lead.leadType ? ' (' + lead.leadType + ')' : '') + (lead.leadCreatedAt ? ' on ' + lead.leadCreatedAt : '')];
  if (lead.clientName || lead.companyName) lines.push('Contact: ' + [lead.clientName, lead.companyName].filter(Boolean).join(', '));
  if (lead.mobile) lines.push('Mobile: ' + lead.mobile);
  if (lead.email) lines.push('Email: ' + lead.email);
  if (lead.productName) lines.push('Product: ' + lead.productName);
  if (lead.requirement) lines.push('Requirement: ' + String(lead.requirement).slice(0, 2000));
  if (lead.formName || lead.campaignName) lines.push('Form/campaign: ' + [lead.formName, lead.campaignName].filter(Boolean).join(' / '));
  lines.push('Reference: ' + key);
  return lines.join('\n').slice(0, 5000);
}

// ── Maintenance ─────────────────────────────────────────────────────────────
function _liMaybeBackfill_() {
  const config = _liConfig_().sources.META;
  if (!config.enabled || !config.backfillHours || !_liSecret_('META_PAGE_TOKEN')) return;
  const props = PropertiesService.getScriptProperties();
  if (_liClock_() - Number(props.getProperty(LI_BACKFILL_PROP_) || 0) < 6 * 3600000) return;
  props.setProperty(LI_BACKFILL_PROP_, String(_liClock_()));
  _liMetaBackfill_(config.backfillHours);
}

// Hourly retention: completed rows after retentionDays; failed rows after twice
// that. Pending work is never removed.
function _liMaybeCleanup_(force) {
  const props = PropertiesService.getScriptProperties();
  if (!force && _liClock_() - Number(props.getProperty(LI_CLEANUP_PROP_) || 0) < 3600000) return 0;
  props.setProperty(LI_CLEANUP_PROP_, String(_liClock_()));
  const days = _liConfig_().retentionDays;
  const completedCutoff = _liStamp_(_liClock_() - days * 86400000);
  const failedCutoff = _liStamp_(_liClock_() - days * 2 * 86400000);
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(10000)) return 0;
  try {
    const table = _liInboxTable_(false);
    if (!table.sheet) return 0;
    const remove = _liReadInbox_(table).filter(record => {
      const received = String(record['Received At'] || '');
      if (['SUCCESS', 'DUPLICATE'].indexOf(record.Status) >= 0 || record.Outcome === 'DISMISSED') return received < completedCutoff;
      if (record.Status === 'FAILED') return received < failedCutoff;
      return false;
    }).map(record => record._row).sort((a, b) => b - a);
    const ranges = [];
    remove.forEach(row => {
      const previous = ranges[ranges.length - 1];
      if (previous && row === previous.start - 1) { previous.start = row; previous.count++; }
      else ranges.push({ start: row, count: 1 });
    });
    ranges.forEach(range => table.sheet.deleteRows(range.start, range.count));
    if (remove.length) SpreadsheetApp.flush();
    return remove.length;
  } finally { lock.releaseLock(); }
}

// ── Administration (called from Api.js inside withTrustedWriteUser_) ─────────
function _liAdminPage_(query) {
  requireConfigEditor();
  const config = _liConfig_();
  const context = _liConfigContext_();
  const filters = query && typeof query === 'object' ? query : {};
  const table = _liInboxTable_(false);
  const rows = table.sheet ? _liReadInbox_(table) : [];
  const counts = { total: rows.length, review: 0 };
  LI_STATUSES_FOR_UI_.forEach(status => { counts[status] = 0; });
  rows.forEach(record => {
    counts[record.Status] = (counts[record.Status] || 0) + 1;
    if (record.Outcome === 'REVIEW') counts.review++;
  });
  // Per-source totals and the latest events, for the Overview and source tabs.
  const summaryKeys = ['Event ID', 'Source', 'Platform', 'External Lead ID', 'Status', 'Outcome', 'Attempts', 'Received At',
    'Processed At', 'Lead ID', 'Error Code', 'Error', 'Detail', 'Next Attempt At', 'Deliveries'];
  const summarize = record => {
    const item = {};
    summaryKeys.forEach(key => { item[key] = typeof record[key] === 'number' ? record[key] : String(record[key] || ''); });
    return item;
  };
  const sourceStats = {}, recent = {};
  LI_SOURCES_.forEach(source => {
    sourceStats[source] = { total: 0, created: 0, existing: 0, review: 0, duplicate: 0, failed: 0, waiting: 0, lastReceivedAt: '' };
    recent[source] = [];
  });
  rows.forEach(record => {
    const stats = sourceStats[record.Source];
    if (!stats) return;
    stats.total++;
    if (record.Outcome === 'CREATED') stats.created++;
    if (record.Outcome === 'EXISTING_CLIENT') stats.existing++;
    if (record.Outcome === 'REVIEW') stats.review++;
    if (record.Status === 'DUPLICATE') stats.duplicate++;
    if (record.Status === 'FAILED' && record.Outcome !== 'DISMISSED') stats.failed++;
    if (['RECEIVED', 'RETRY_PENDING', 'PROCESSING'].indexOf(record.Status) >= 0) stats.waiting++;
    if (String(record['Received At'] || '') > stats.lastReceivedAt) stats.lastReceivedAt = String(record['Received At'] || '');
  });
  for (let i = rows.length - 1; i >= 0; i--) {
    const list = recent[rows[i].Source];
    if (list && list.length < 5) list.push(summarize(rows[i]));
  }
  const search = String(filters.search || '').trim().toLowerCase().slice(0, 120);
  const filtered = rows.filter(record =>
    (!filters.status || record.Status === filters.status) &&
    (!filters.source || record.Source === filters.source) &&
    (!filters.outcome || record.Outcome === filters.outcome) &&
    (!search || [record['External Lead ID'], record['Lead ID'], record['Idempotency Key'], record['Event ID'], record['Request ID']].some(value => String(value || '').toLowerCase().indexOf(search) >= 0))
  ).reverse();
  const pageSize = 50;
  const totalPages = Math.max(1, Math.ceil(filtered.length / pageSize));
  const page = Math.min(totalPages, Math.max(1, Number(filters.page) || 1));
  const items = filtered.slice((page - 1) * pageSize, page * pageSize).map(record => {
    const item = {};
    ['Event ID', 'Request ID', 'Idempotency Key', 'Source', 'Platform', 'External Lead ID', 'Status', 'Outcome', 'Attempts', 'Deliveries',
      'Received At', 'Next Attempt At', 'Processed At', 'Duration Ms', 'Lead ID', 'Error Code', 'Error', 'Detail', 'API Status', 'Form ID'].forEach(key => {
      item[key] = typeof record[key] === 'number' ? record[key] : String(record[key] || '');
    });
    return item;
  });
  const props = PropertiesService.getScriptProperties();
  return {
    config, secrets: _liSecretStatus_(), endpoints: _liEndpoints_(false),
    users: context.users.map(user => ({ id: user.id, name: user.name, department: user.department })),
    stages: context.stages.map(stage => ({ id: String(stage['Stage ID']), name: String(stage['Stage Name'] || ''), initial: stage['Is Initial Stage'] === true || stage['Is Initial Stage'] === 'TRUE' })),
    catalog: context.catalog, normalizedKeys: LI_NORMALIZED_KEYS_, labels: LI_NORMALIZED_LABELS_, ruleFields: LI_ASSIGNMENT_RULE_FIELDS_,
    counts, sourceStats, recent, queue: { items, page, pageSize, total: filtered.length, totalPages },
    deliveries: _liDeliveryRows_(30), audit: _liAuditRows_(20),
    health: {
      workerInstalled: ScriptApp.getProjectTriggers().some(trigger => trigger.getHandlerFunction() === LI_WORKER_HANDLER_),
      worker: _liJson_(props.getProperty(LI_WORKER_LAST_PROP_)), meta: _liJson_(props.getProperty(LI_META_HEALTH_PROP_)),
      metaSeenForms: _liMetaSeenForms_(), actorError: _liActorProblem_(config, context.users)
    },
    timeZone: Session.getScriptTimeZone()
  };
}

function _liActorProblem_(config, users) {
  if (!LI_SOURCES_.some(source => config.sources[source].enabled)) return '';
  try { _liAssertActor_(config.actorUserId, users); return ''; }
  catch (error) { return error.message; }
}

function _liFindEventRow_(table, eventId) {
  if (!/^[A-Za-z0-9-]{8,80}$/.test(String(eventId || ''))) throw new Error('Invalid event ID.');
  const last = table.sheet ? table.sheet.getLastRow() : 0;
  if (last < 2) throw new Error('Lead intake event not found.');
  const ids = table.sheet.getRange(2, table.index['Event ID'] + 1, last - 1, 1).getValues().map(row => String(row[0]));
  const index = ids.indexOf(String(eventId));
  if (index < 0) throw new Error('Lead intake event not found. It may have been removed by retention cleanup.');
  return _liReadFullRow_(table, index + 2);
}

// Payloads are masked unless the administrator explicitly reveals them; every
// reveal is written to the audit log.
function _liEventDetail_(eventId, reveal) {
  const user = requireConfigEditor();
  const record = _liFindEventRow_(_liInboxTable_(false), eventId);
  const payload = _liJson_(record.Payload), prepared = _liJson_(record.Prepared);
  if (reveal) _liAudit_(user, 'event.revealed', String(eventId));
  const summary = {};
  LI_INBOX_HEADERS_.filter(header => header !== 'Payload' && header !== 'Prepared').forEach(header => { summary[header] = record[header]; });
  return {
    event: summary, revealed: !!reveal,
    payload: reveal ? payload : _liMask_(payload),
    prepared: prepared ? (reveal ? prepared : _liMask_(prepared)) : null
  };
}

function _liReprocess_(input) {
  const user = requireConfigEditor();
  const mode = ['retry', 'sales', 'dismiss'].indexOf(input && input.mode) >= 0 ? input.mode : 'retry';
  const ids = new Set((Array.isArray(input && input.eventIds) ? input.eventIds : []).map(String).slice(0, 500));
  const allFailed = !!(input && input.allFailed);
  if (!ids.size && !allFailed) throw new Error('At least one event is required.');
  const lock = LockService.getScriptLock();
  lock.waitLock(15000);
  let updated = 0, skipped = 0;
  try {
    const table = _liInboxTable_(false);
    if (!table.sheet) return { updated: 0, skipped: 0 };
    const targets = _liReadInbox_(table).filter(record => ids.has(String(record['Event ID'])) || (allFailed && record.Status === 'FAILED' && record.Outcome !== 'DISMISSED'));
    const updates = [];
    targets.forEach(record => {
      const review = record.Outcome === 'REVIEW';
      let fields = null;
      if (mode === 'retry' && (record.Status === 'FAILED' || record.Status === 'RETRY_PENDING' || review)) {
        fields = { Status: 'RETRY_PENDING', Outcome: '', Attempts: 0, 'Next Attempt At': _liNow_(), Prepared: '', 'Error Code': '', Error: '', Detail: 'Reprocess requested.' };
      } else if (mode === 'sales' && review) {
        fields = { Status: 'RETRY_PENDING', Outcome: '', Attempts: 0, 'Next Attempt At': _liNow_(), Prepared: JSON.stringify({ forceKind: 'sales' }), 'Error Code': '', Error: '', Detail: 'Approved as a sales lead.' };
      } else if (mode === 'dismiss' && (review || record.Status === 'FAILED')) {
        fields = { Outcome: 'DISMISSED', Detail: 'Dismissed by ' + (user.email || user.id) + '.' };
      }
      if (fields) { updates.push({ row: record._row, eventId: record['Event ID'], fields }); updated++; }
      else skipped++;
    });
    _liUpdateEvents_(table, updates);
    if (updates.length) SpreadsheetApp.flush();
  } finally { lock.releaseLock(); }
  if (updated && mode !== 'dismiss') _liEnsureWorker_();
  _liAudit_(user, 'events.' + mode, updated + ' event(s)' + (allFailed ? ' (all failed)' : ''));
  return { updated, skipped };
}

function _liRunNow_() {
  const user = requireConfigEditor();
  const summary = _liRunWorker_({ budgetMs: 60000, skipMaintenance: true });
  _liAudit_(user, 'worker.run', JSON.stringify(summary));
  return summary;
}

function _liBackfillNow_(hours, preview) {
  const user = requireConfigEditor();
  if (!_liConfig_().sources.META.enabled) throw new Error('Meta leads must be enabled before checking for missed leads.');
  const result = _liMetaBackfill_(hours, null, preview === true);
  if (!preview) _liAudit_(user, 'meta.backfill', result.forms + ' forms, ' + result.queued + ' queued, ' + result.alreadyKnown + ' already known, ' + result.problems.length + ' issues');
  return result;
}

// Checks how a webhook URL would authenticate, without sending a lead.
function _liCheckAuth_(url) {
  requireConfigEditor();
  const text = String(url || '').trim();
  const query = text.indexOf('?') >= 0 ? text.slice(text.indexOf('?') + 1).split('#')[0] : '';
  const params = {};
  try {
    query.split('&').filter(Boolean).forEach(pair => {
      const index = pair.indexOf('=');
      const name = decodeURIComponent((index < 0 ? pair : pair.slice(0, index)).replace(/\+/g, ' '));
      params[name] = decodeURIComponent((index < 0 ? '' : pair.slice(index + 1)).replace(/\+/g, ' '));
    });
  } catch (_) {
    return { ok: false, message: 'The URL could not be read. Paste the full webhook URL.' };
  }
  const route = String(params.webhook || '');
  if (!_isLeadIntakeRoute_(route)) return { ok: false, message: 'This URL is not a lead intake endpoint. Use ?webhook=indiamart, meta, custom-lead or leads.' };
  const config = _liConfig_();
  const sources = LI_ROUTES_[route] ? [LI_ROUTES_[route]] : LI_SOURCES_;
  const results = sources.map(source => ({
    source, enabled: config.sources[source].enabled, authenticated: _liAuthenticate_(source, params)
  }));
  const ok = results.some(result => result.enabled && result.authenticated);
  return { ok, route, results, message: ok ? 'The URL authenticates for ' + results.filter(r => r.enabled && r.authenticated).map(r => r.source).join(', ') + '.' : 'The URL would be rejected (missing or wrong key, or the source is disabled).' };
}

// Dry run (no writes), or an authorised import that queues real leads.
function _liTest_(input) {
  const user = requireConfigEditor();
  const raw = String(input && input.payload || '');
  if (!raw.trim()) throw new Error('A JSON payload is required.');
  if (raw.length > 1000000) throw new Error('Test payloads cannot exceed 1 MB.');
  let body;
  try { body = JSON.parse(raw); }
  catch (error) { return { ok: false, code: 'INVALID_JSON', message: 'The payload is not valid JSON: ' + _liText_(error.message, 200) }; }
  const detected = _liDetectSource_(body);
  const requested = LI_SOURCES_.indexOf(input.source) >= 0 ? input.source : '';
  const source = requested || (detected === 'META_LEAD' ? 'META' : detected);
  if (!source) return { ok: false, code: 'UNSUPPORTED_PAYLOAD', message: 'The payload does not match IndiaMART, Meta or the custom lead format.' };
  const config = _liConfig_();
  const sourceConfig = config.sources[source];
  let parsed;
  if (source === 'META' && detected === 'META_LEAD') {
    const leads = Array.isArray(body) ? body : Array.isArray(body.data) ? body.data : [body];
    parsed = { events: [], rejected: 0 };
    leads.slice(0, LI_MAX_EVENTS_PER_REQUEST_).forEach(lead => {
      const id = _liText_(lead && lead.id, 30);
      if (!/^\d{5,25}$/.test(id)) { parsed.rejected++; return; }
      parsed.events.push({ key: _liIdempotencyKey_('META', id), source: 'META', platform: _liMetaPlatform_(lead.platform), externalLeadId: id, pageId: '', formId: _liText_(lead.form_id, 30), payload: { leadgen_id: id, form_id: _liText_(lead.form_id, 30), page_id: '', lead } });
    });
  } else {
    parsed = source === 'INDIAMART' ? _liIndiamartEvents_(body, sourceConfig) : source === 'META' ? _liMetaEvents_(body, sourceConfig) : _liCustomEvents_(body);
  }
  if (parsed.error) return { ok: false, code: parsed.error, source, message: 'The payload was rejected: ' + parsed.error };
  if (input.mode === 'import') {
    const result = _liEnqueue_(source, parsed.events, { requestId: requestMeta_().requestId || Utilities.getUuid(), endpoint: 'admin-import' });
    _liAudit_(user, 'events.imported', source + ': ' + result.accepted + ' queued, ' + result.duplicates + ' duplicate(s)');
    return Object.assign({ ok: !!result.success, mode: 'import', source, rejected: parsed.rejected || 0 }, result);
  }

  const context = _liWorkerContext_(config, { allowMissingActor: true });
  context.preview = true;
  const events = parsed.events.slice(0, 20);
  const fetchList = events.filter(event => event.source === 'META' && !event.payload.lead);
  const fetched = new Map();
  if (fetchList.length && input.fetchMeta === true) {
    const results = _liMetaFetchLeads_(fetchList.map(event => event.payload), sourceConfig);
    fetchList.forEach((event, i) => fetched.set(event.key, results[i]));
  }
  const inbox = _liInboxTable_(false);
  const queuedKeys = new Set(inbox.sheet ? _liReadInbox_(inbox).map(record => record['Idempotency Key']) : []);
  const receipts = getSpreadsheet(SYNC_RECEIPTS_).getSheetByName(SYNC_RECEIPTS_);
  const receiptIds = new Set(receipts && receipts.getLastRow() > 1 ? receipts.getRange(2, 1, receipts.getLastRow() - 1, 1).getValues().map(row => String(row[0])) : []);
  const previews = events.map(event => {
    const preview = { key: event.key, externalLeadId: event.externalLeadId, idempotency: { queued: queuedKeys.has(event.key), committed: receiptIds.has(_liOperationId_(event.key)) } };
    try {
      if (event.source === 'META' && !event.payload.lead && input.fetchMeta !== true) {
        throw _liFailure_('META_NOT_FETCHED', 'Tick "Fetch from Meta" to read this lead from the Graph API, or paste the Graph lead object instead.', false);
      }
      const item = { Source: source, Payload: JSON.stringify(event.payload), 'Received At': _liNow_(), 'External Lead ID': event.externalLeadId, 'Idempotency Key': event.key };
      const prepared = _liPrepare_(item, context, fetched.get(event.key), '');
      const assignee = context.users.find(u => u.id === prepared.payload['Assigned To']);
      Object.assign(preview, {
        kind: prepared.kind, reason: prepared.reason, normalized: prepared.lead, payload: prepared.payload,
        errors: prepared.errors, assignedTo: assignee ? assignee.name : (prepared.kind === 'sales' ? 'Integration user (not set)' : ''),
        assignedBy: prepared.assignedBy,
        existing: prepared.kind === 'sales' ? _liExistingPreview_(prepared) : null
      });
    } catch (error) {
      preview.error = _liText_(error.message, 500);
      preview.errorCode = error.leadIntakeCode || '';
    }
    return preview;
  });
  return {
    ok: true, mode: 'dry', source, detected, events: parsed.events.length, shown: previews.length,
    rejected: parsed.rejected || 0, ignored: parsed.ignored || 0, actorError: context.actorError, previews
  };
}

function _liExistingPreview_(prepared) {
  const match = _liFindExistingLead_(prepared.payload, prepared);
  if (!match) return null;
  const lead = _leadMasterLookupRows_().find(row => String(row['Lead ID']) === String(match.leadId)) || {};
  return { leadId: match.leadId, matchedOn: match.on, companyName: String(lead['Company Name'] || ''), status: String(lead['Lead Status'] || '') };
}
