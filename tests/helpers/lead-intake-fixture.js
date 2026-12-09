// Lead intake fixture: the real sync/lead services (syncFixture) plus writable
// intake sheets, Script Properties, cache, triggers, a controllable clock and a
// scripted Meta Graph API.
const vm = require('node:vm'), crypto = require('node:crypto'), assert = require('node:assert/strict');
const { syncFixture } = require('./sync-fixture');
const { read } = require('./lead-cache-fixture');

const INDIAMART_KEY = 'imkey_' + 'a'.repeat(32);
const CUSTOM_KEY = 'custom_' + 'b'.repeat(32);
const PAGE_ID = '100200300400';

function auxSheet(name) {
  const rows = [];
  const clean = value => (typeof value === 'string' && value.charAt(0) === "'" ? value.slice(1) : value);
  const sheet = {
    rows, getName: () => name, getSheetId: () => 9000 + name.length,
    getLastRow: () => rows.length,
    getLastColumn: () => rows.reduce((n, row) => Math.max(n, (row || []).length), 0),
    getMaxRows: () => 10000, getMaxColumns: () => 100,
    getDataRange: () => ({ getValues: () => rows.map(row => (row || []).slice()) }),
    getRange(r, c, h = 1, w = 1) {
      const range = {
        getValues: () => Array.from({ length: h }, (_, i) => Array.from({ length: w }, (_, j) => rows[r - 1 + i]?.[c - 1 + j] ?? '')),
        setValues(data) {
          assert.equal(data.length, h, name + ' row count');
          data.forEach((row, i) => {
            assert.equal(row.length, w, name + ' column count');
            rows[r - 1 + i] ||= [];
            row.forEach((value, j) => { rows[r - 1 + i][c - 1 + j] = clean(value); });
          });
          return range;
        },
        setBackground: () => range, setFontColor: () => range, setFontWeight: () => range, setNumberFormat: () => range
      };
      return range;
    },
    appendRow(values) { rows.push(values.map(clean)); },
    deleteRows(start, count) { rows.splice(start - 1, count); }
  };
  return sheet;
}

function leadIntakeFixture() {
  const f = syncFixture();
  const c = f.c;
  const aux = new Map();
  c.SpreadsheetApp.flush = () => {};
  const book = c.SpreadsheetApp.openById('book');
  const original = book.getSheetByName;
  book.getSheetByName = name => aux.has(name) ? aux.get(name) : original(name);
  book.insertSheet = name => {
    assert.match(name, /^LEAD_INTAKE_/, 'only intake sheets are created outside the atomic commit: ' + name);
    const sheet = auxSheet(name); aux.set(name, sheet); return sheet;
  };

  const props = new Map();
  const store = {
    getProperty: key => props.has(key) ? props.get(key) : null,
    setProperty: (key, value) => { props.set(key, String(value)); },
    setProperties: values => Object.entries(values).forEach(([key, value]) => props.set(key, String(value))),
    deleteProperty: key => { props.delete(key); }
  };
  c.PropertiesService = { getScriptProperties: () => store };
  const cache = new Map();
  c.CacheService = { getScriptCache: () => ({ get: key => cache.has(key) ? cache.get(key) : null, put: (key, value) => cache.set(key, String(value)), remove: key => cache.delete(key) }) };
  const triggers = [];
  c.ScriptApp = {
    getScriptId: () => 'portal', getProjectTriggers: () => triggers,
    newTrigger: name => ({ timeBased() { return this; }, everyMinutes() { return this; }, create() { triggers.push({ getHandlerFunction: () => name }); } }),
    getService: () => ({ getUrl: () => 'https://script.google.com/macros/s/DEPLOY/exec' })
  };
  c.Session = { getScriptTimeZone: () => 'Asia/Kolkata', getActiveUser: () => ({ getEmail: () => '' }) };
  const state = { clock: Date.parse('2026-12-09T06:00:00Z'), graph: new Map(), graphCalls: [], requestCount: 0, failCommits: 0 };
  const stamp = ms => new Date(ms + 330 * 60000).toISOString().slice(0, 19).replace('T', ' ');
  c.Utilities.formatDate = (date, tz, pattern) => { const text = stamp(date.getTime()); return pattern === 'yyyy-MM-dd' ? text.slice(0, 10) : text; };
  c.Utilities.sleep = () => {};
  c.Utilities.computeHmacSha256Signature = (value, key) => [...crypto.createHmac('sha256', key).update(value).digest()];
  c.now = () => stamp(state.clock);
  c.today = () => stamp(state.clock).slice(0, 10);
  c.ContentService = { MimeType: { JSON: 'json', TEXT: 'text' }, createTextOutput: body => ({ body, setMimeType() { return this; } }) };
  c.HtmlService = { createHtmlOutput: html => ({ html }) };
  c._serverHtmlEscape_ = value => String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  c.requestMeta_ = () => ({ requestId: 'req-' + (++state.requestCount) });
  c.invalidateAppConfigCache = () => {};
  c.requireConfigEditor = () => f.state.user;
  const users = [
    { ID: 'u1', Name: 'Synthetic Admin', 'Email Address': 'u1@example.test', Department: 'Sales' },
    { ID: 'u2', Name: 'Second Seller', 'Email Address': 'u2@example.test', Department: 'Sales' }
  ];
  c.getUsersWithPortalAccess_ = () => users;
  c.UrlFetchApp = {
    fetchAll: requests => requests.map(request => {
      const url = new URL(request.url);
      const path = url.pathname.replace(/^\/v\d+\.\d\//, '');
      state.graphCalls.push({ path, fields: url.searchParams.get('fields'), proof: url.searchParams.get('appsecret_proof') });
      assert.ok(url.searchParams.get('access_token'), 'Graph calls carry the Page token');
      const reply = state.graph.get(path) || { status: 404, body: { error: { code: 100, message: 'Unsupported get request.' } } };
      const resolved = typeof reply === 'function' ? reply(url) : reply;
      return { getResponseCode: () => resolved.status, getContentText: () => JSON.stringify(resolved.body) };
    })
  };
  const batchUpdate = c.Sheets.Spreadsheets.batchUpdate;
  c.Sheets.Spreadsheets.batchUpdate = (batch, id) => {
    if (state.failCommits > 0) { state.failCommits--; throw Error('Service Spreadsheets failed while accessing document'); }
    return batchUpdate(batch, id);
  };

  ['LeadIntakeConfig', 'LeadIntakeNormalizers', 'LeadIntakeMeta', 'LeadIntakeService']
    .forEach(name => vm.runInContext(read('src/server/' + name + '.js'), c));
  c._liClock_ = () => state.clock;

  function configure(mutate) {
    const config = c._liDefaultConfig_();
    config.actorUserId = 'u1';
    config.sources.INDIAMART.enabled = true;
    config.sources.CUSTOM.enabled = true;
    config.sources.META.enabled = true;
    config.sources.META.pageIds = [PAGE_ID];
    if (mutate) mutate(config);
    c._liWriteChunked_(store, 'LEAD_INTAKE_CONFIG', JSON.stringify(config));
    return config;
  }
  store.setProperty('LEAD_INTAKE_INDIAMART_KEY', INDIAMART_KEY);
  store.setProperty('LEAD_INTAKE_CUSTOM_KEY', CUSTOM_KEY);
  store.setProperty('LEAD_INTAKE_META_PAGE_TOKEN', 'EAAB-synthetic-page-token');
  store.setProperty('LEAD_INTAKE_META_VERIFY_TOKEN', 'verify-me-123');
  configure();

  const post = (params, body) => {
    const raw = typeof body === 'string' ? body : JSON.stringify(body);
    const response = c._leadIntakeWebhook_({ parameter: Object.assign({ format: 'json' }, params), postData: { contents: raw, type: 'application/json' } });
    return JSON.parse(response.body);
  };
  const sheetRows = name => {
    const sheet = aux.get(name);
    if (!sheet || !sheet.rows.length) return [];
    const [headers, ...rows] = sheet.rows;
    return rows.map(row => Object.fromEntries(headers.map((header, i) => [header, row?.[i] ?? ''])));
  };
  const work = () => c.processLeadIntakeQueue_();
  const advance = minutes => { state.clock += minutes * 60000; };
  const call = (name, ...args) => c.withServerContext_(() => c[name](...args));
  return { f, c, call, aux, props, store, cache, triggers, state, users, configure, post, inbox: () => sheetRows('LEAD_INTAKE_INBOX'), deliveries: () => sheetRows('LEAD_INTAKE_DELIVERIES'), audit: () => sheetRows('LEAD_INTAKE_AUDIT'), work, advance, stamp };
}

function indiamartPayload(overrides = {}) {
  return {
    CODE: 200, STATUS: 'SUCCESS',
    RESPONSE: Object.assign({
      UNIQUE_QUERY_ID: '621654886', QUERY_TYPE: 'B', QUERY_TIME: '2026-12-09 11:30:00',
      SENDER_NAME: 'Sample Customer', SENDER_MOBILE: '+91-9999999999', SENDER_MOBILE_ALT: '', SENDER_EMAIL: 'customer@example.com',
      SENDER_EMAIL_ALT: '', SENDER_COMPANY: 'Sample Enterprises', SENDER_ADDRESS: 'Sample Address', SENDER_CITY: 'Delhi',
      SENDER_STATE: 'Delhi', SENDER_PINCODE: '110001', SENDER_COUNTRY_ISO: 'IN', QUERY_PRODUCT_NAME: 'Sofa Fabric',
      QUERY_MESSAGE: 'Required upholstery fabric', QUERY_MCAT_NAME: 'Sofa Fabric', SUBJECT: 'Product Enquiry'
    }, overrides)
  };
}

function metaNotification(changes) {
  return { object: 'page', entry: changes.map(change => ({ id: change.pageId || PAGE_ID, time: 1796796000, changes: [{ field: change.field || 'leadgen', value: {
    leadgen_id: change.leadgenId, page_id: change.pageId || PAGE_ID, form_id: change.formId || '555000111', ad_id: change.adId || '', adgroup_id: '', created_time: 1796796000
  } }] })) };
}

module.exports = { leadIntakeFixture, indiamartPayload, metaNotification, INDIAMART_KEY, CUSTOM_KEY, PAGE_ID };
