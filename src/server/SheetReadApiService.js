// Fast read helpers backed by the Advanced Google Sheets service.
// Keep browser calls behind Api.js so auth and row scoping still apply.

// ─── Unified row reader ────────────────────────────────────────────────────────
// getAllRows() delegates here. By default it reads via SpreadsheetApp; it uses the
// Advanced Sheets service ONLY during the initial bootstrap (_bootstrapReadMode_) so the
// app stays well under the Sheets API quota. Either path yields the same row shape
// (UNFORMATTED/SERIAL is normalised to match getValues()+normalizeSheetValue(): dates as
// 'yyyy-MM-dd HH:mm:ss', numbers/booleans/strings preserved), so consumers don't care which ran.

function _sheetsServiceReady_() {
  return typeof Sheets !== 'undefined' && Sheets.Spreadsheets && Sheets.Spreadsheets.Values;
}

// ── Sheets API circuit breaker ─────────────────────────────────────────────────
// When the Advanced Sheets service hits its per-minute quota it throws on every call
// for the rest of that minute. Retrying just keeps burning the exhausted quota, so the
// first quota/rate error trips a short cooldown (CacheService, shared across executions);
// while it is active every read and write skips the Sheets API and uses SpreadsheetApp.
const _SHEETS_API_COOLDOWN_KEY_ = 'SHEETS_API_COOLDOWN';
let _sheetsApiCooldownChecked_ = false;
let _sheetsApiCooldownActive_ = false;

// Bootstrap, targeted identity reads and selected transactions use the advanced service.
// Ordinary list reads default to SpreadsheetApp.
let _bootstrapReadMode_ = false;

function _sheetsApiAvailable_() {
  if (!_sheetsServiceReady_()) return false;
  if (!_sheetsApiCooldownChecked_) {
    _sheetsApiCooldownChecked_ = true;
    try {
      _sheetsApiCooldownActive_ = CacheService.getScriptCache().get(_SHEETS_API_COOLDOWN_KEY_) === '1';
    } catch (e) {
      _sheetsApiCooldownActive_ = false;
    }
  }
  return !_sheetsApiCooldownActive_;
}

function _isQuotaError_(e) {
  const msg = String(e && e.message || e || '').toLowerCase();
  return /quota|rate.?limit|too many|429|user rate|limit exceeded|resource has been exhausted|exceeded/.test(msg);
}

// Trips the cooldown so the rest of the window uses SpreadsheetApp instead of retrying a
// failing Sheets API. Quota/rate errors clear within a minute (short cooldown); every other
// failure — most importantly the Google Sheets API not being enabled in a newly-switched GCP
// project, plus permission/config errors — is persistent, so back off much longer to avoid
// slow failed API calls on every single read/write.
function _noteSheetsApiError_(e) {
  _sheetsApiCooldownActive_ = true;
  const ttl = _isQuotaError_(e) ? 90 : 600;
  try { CacheService.getScriptCache().put(_SHEETS_API_COOLDOWN_KEY_, '1', ttl); } catch (_) {}
}

// Routes user/auth sheets to the user-database spreadsheet, everything else to the
// portal spreadsheet. Returns '' when unconfigured so the caller skips the API path.
function _spreadsheetIdForSheet_(sheetName) {
  return isUserDatabaseSheet(sheetName)
    ? String(USER_DATABASE_SPREADSHEET_ID || '')
    : String(SPREADSHEET_ID || '');
}

// Columns that hold date/time values in the schema. The "… At"/"… Date" suffix rule
// auto-covers new timestamp columns; the exception set lists the few that don't follow it.
const _DATE_COLUMN_EXCEPTIONS_ = { 'Lease Until': true, 'Timestamp': true };
function _isDateColumnHeader_(header) {
  const h = String(header || '').trim();
  if (!h) return false;
  if (_DATE_COLUMN_EXCEPTIONS_[h]) return true;
  return /[\s_\-](At|Date)$/i.test(h);
}

// Google Sheets serial number → 'yyyy-MM-dd HH:mm:ss', preserving the cell's wall-clock
// (25569 = days between the 1899-12-30 serial epoch and the Unix epoch).
function _serialToDateTimeString_(serial) {
  const n = Number(serial);
  if (!isFinite(n)) return String(serial);
  const d = new Date(Math.round((n - 25569) * 86400000));
  if (isNaN(d.getTime())) return String(serial);
  const p = x => (x < 10 ? '0' : '') + x;
  return d.getUTCFullYear() + '-' + p(d.getUTCMonth() + 1) + '-' + p(d.getUTCDate()) +
    ' ' + p(d.getUTCHours()) + ':' + p(d.getUTCMinutes()) + ':' + p(d.getUTCSeconds());
}

function _sheetsApiCellValue_(value, isDateCol) {
  if (value === null || value === undefined) return '';
  if (isDateCol && typeof value === 'number') return _serialToDateTimeString_(value);
  return value;
}

// Turns a raw UNFORMATTED_VALUE/SERIAL_NUMBER value matrix into row objects matching
// rowObjectFromHeaders_(). opts.skipBlankRows mirrors the batch reader's blank filtering.
function _objectsFromSheetsApiValues_(values, opts) {
  const data = values || [];
  if (data.length < 2) return [];
  const rawHeaders = (data[0] || []).map(h => String(h || '').trim());
  const sheetName = opts && opts.sheetName || '';
  const headers = sheetName && typeof validateSheetHeaders_ === 'function'
    ? validateSheetHeaders_(sheetName, rawHeaders)
    : rawHeaders;
  const dateFlags = headers.map(_isDateColumnHeader_);
  const skipBlank = !!(opts && opts.skipBlankRows);
  const out = [];
  for (let r = 1; r < data.length; r++) {
    const row = data[r] || [];
    if (skipBlank && !row.some(v => String(v == null ? '' : v).trim() !== '')) continue;
    const obj = {};
    for (let c = 0; c < headers.length; c++) {
      if (!headers[c]) continue;
      const value = _sheetsApiCellValue_(row[c], dateFlags[c]);
      obj[headers[c]] = sheetName && typeof parseSheetCell_ === 'function'
        ? parseSheetCell_(sheetName, headers[c], value)
        : value;
    }
    out.push(obj);
  }
  return out;
}

// ── Per-execution read cache ───────────────────────────────────────────────────
// Read-mostly sheets (config + users) are read several times per request while
// building lookup maps. Cache them for the life of this GAS execution and hand back
// shallow copies so callers can mutate freely. Any write helper calls
// _invalidateReadCache_() to drop the cache, keeping reads consistent with writes.
let _READ_CACHE_ = {};
// Built lazily on first use — must NOT reference SHEET_NAMES/normalizeSheetName at load
// time, since GAS evaluates files alphabetically and Utils.js (SHEET_NAMES) loads later.
let _CACHEABLE_READ_SHEETS_ = null;

function _isCacheableReadSheet_(sheetName) {
  if (!_CACHEABLE_READ_SHEETS_) {
    _CACHEABLE_READ_SHEETS_ = [
      SHEET_NAMES.CONFIG, SHEET_NAMES.STAGES, SHEET_NAMES.FIELD_CONFIG,
      SHEET_NAMES.USERS, SHEET_NAMES.USER_PORTAL_ACCESS,
      // Leads/Followups are large and read multiple times within a single request
      // (e.g. getNavigationSummary_ reads Leads directly, then again via
      // getFollowups -> _existingVisibleLeadIdSet_). Cache within the execution;
      // every write path calls _invalidateReadCache_() so this stays consistent.
      SHEET_NAMES.LEADS, SHEET_NAMES.FOLLOWUPS
    ].reduce((m, name) => { m[normalizeSheetName(name)] = true; return m; }, {});
  }
  return !!_CACHEABLE_READ_SHEETS_[normalizeSheetName(sheetName)];
}
function _invalidateReadCache_(sheetName) {
  if (sheetName) delete _READ_CACHE_[normalizeSheetName(sheetName)];
  else _READ_CACHE_ = {};
  const ctx = typeof REQUEST_CONTEXT_ !== 'undefined' && REQUEST_CONTEXT_;
  if (!ctx) return;
  if (!sheetName || isUserDatabaseSheet(sheetName)) {
    delete ctx.actors;
    delete ctx.apiActor;
    delete ctx.staffMap;
    delete ctx.ecsDirectory;
    delete ctx.visitDirectory;
  }
  if (!sheetName || sheetName === SHEET_NAMES.LEADS || sheetName === SHEET_NAMES.IDX_LEADS) delete ctx.scopeRows;
}

function readAllRowsWithFallback_(sheetName) {
  assertServerContext_();
  const cacheable = _isCacheableReadSheet_(sheetName);
  if (cacheable) {
    const cached = _READ_CACHE_[normalizeSheetName(sheetName)];
    if (cached) return cached.map(r => ({ ...r }));
  }

  let rows = null;
  const ssId = _spreadsheetIdForSheet_(sheetName);
  if (ssId && _bootstrapReadMode_ && _sheetsApiAvailable_()) {
    try {
      const a1 = "'" + normalizeSheetName(sheetName).replace(/'/g, "''") + "'";
      const res = Sheets.Spreadsheets.Values.get(ssId, a1, {
        valueRenderOption: 'UNFORMATTED_VALUE',
        dateTimeRenderOption: 'SERIAL_NUMBER'
      });
      rows = _objectsFromSheetsApiValues_(res.values, { skipBlankRows: false, sheetName: normalizeSheetName(sheetName) });
    } catch (e) {
      _noteSheetsApiError_(e);
      Logger.log('[Read] Sheets API getAllRows fell back for ' + sheetName + ': ' + (e && e.message || e));
    }
  }
  if (rows === null) rows = _legacyGetAllRows_(sheetName);

  if (cacheable) {
    _READ_CACHE_[normalizeSheetName(sheetName)] = rows;
    return rows.map(r => ({ ...r }));
  }
  return rows;
}

function sheetApiBatchGetRows_(sheetNames) {
  assertServerContext_();
  const specs = (sheetNames || [])
    .map(item => {
      if (typeof item === 'object') {
        return {
          sheetName: normalizeSheetName(item.sheetName || item.name || ''),
          range: String(item.range || 'A:ZZ')
        };
      }
      return { sheetName: normalizeSheetName(item), range: 'A:ZZ' };
    })
    .filter(spec => spec.sheetName);
  if (!specs.length) return {};

  if (_bootstrapReadMode_ && _sheetsApiAvailable_()) {
    try {
      const ranges = specs.map(spec => "'" + String(spec.sheetName).replace(/'/g, "''") + "'!" + spec.range);
      const result = Sheets.Spreadsheets.Values.batchGet(SPREADSHEET_ID, {
        ranges,
        valueRenderOption: 'UNFORMATTED_VALUE',
        dateTimeRenderOption: 'SERIAL_NUMBER'
      });
      const valueRanges = result.valueRanges || [];
      return specs.reduce((map, spec, i) => {
        map[spec.sheetName] = _objectsFromSheetsApiValues_(valueRanges[i] && valueRanges[i].values, { skipBlankRows: true, sheetName: spec.sheetName });
        return map;
      }, {});
    } catch (e) {
      _noteSheetsApiError_(e);
      Logger.log('[Read] Sheets API batchGet fell back to SpreadsheetApp: ' + (e && e.message || e));
    }
  }
  // Default (everything except the initial bootstrap): read each sheet via SpreadsheetApp.
  return specs.reduce((map, spec) => {
    map[spec.sheetName] = getAllRows(spec.sheetName);
    return map;
  }, {});
}

function _sheetApiValuesToRows_(values) {
  const data = values || [];
  if (data.length < 2) return [];
  const headers = (data[0] || []).map(String);
  return data.slice(1)
    .filter(row => (row || []).some(v => String(v || '').trim() !== ''))
    .map(row => headers.reduce((obj, header, i) => {
      if (header) obj[header] = row[i] !== undefined ? row[i] : '';
      return obj;
    }, {}));
}

function getTodayActivitySnapshotFast_(user) {
  // One-shot, per-navigation read: use the Sheets API batchGet path (a single call
  // for just these ranges) instead of full-sheet SpreadsheetApp reads. The circuit
  // breaker + SpreadsheetApp fallback still apply.
  _bootstrapReadMode_ = true;
  let rows;
  try {
    rows = sheetApiBatchGetRows_([
      { sheetName: SHEET_NAMES.LEADS, range: 'A:AZ' },
      { sheetName: SHEET_NAMES.FOLLOWUPS, range: 'A:AZ' },
      { sheetName: SHEET_NAMES.FOLLOWUP_HISTORY, range: 'A:AZ' },
      { sheetName: SHEET_NAMES.LEAD_ACTIVITY_LOGS, range: 'A:H' }
    ]);
  } finally { _bootstrapReadMode_ = false; }
  const leads = (rows[SHEET_NAMES.LEADS] || []).filter(lead => !leadOnHold_(lead) && !_isArchivedLead_(lead));
  if (typeof REQUEST_CONTEXT_ !== 'undefined' && REQUEST_CONTEXT_) REQUEST_CONTEXT_.scopeRows = rows[SHEET_NAMES.LEADS] || [];
  const validLeadMap = _rowsByKey_(leads, 'Lead ID');
  const followups = (rows[SHEET_NAMES.FOLLOWUPS] || [])
    .filter(_isFollowupTaskRow)
    .filter(row => !row['Lead ID'] || !!validLeadMap[row['Lead ID']])
    .map(_normalizeFollowupRow);
  const sourceHistory = _sheetApiFollowupHistoryRows_(rows[SHEET_NAMES.FOLLOWUP_HISTORY]);
  const followupHistory = _scopeFollowupHistoryRows(
    sourceHistory.filter(row => !row['Lead ID'] || !!validLeadMap[row['Lead ID']]), user
  );
  const retained = _todayDisqualifiedHistory_(sourceHistory, validLeadMap, user);
  const activityLogs = rows[SHEET_NAMES.LEAD_ACTIVITY_LOGS] || [];

  return {
    leads: _scopeAssignedRows(leads, user),
    followups: _scopeFollowupRows(followups, user),
    followupHistory: followupHistory.concat(retained),
    activityLogs: dqActivityDisplayRows_(_scopeActivityLogRows(activityLogs, user), user),
    source: 'sheets-api',
    fetchedAt: now()
  };
}

// The transfer keeps original history but removes the tasks and lead from the
// active sheets. Recover only completed remarks for DQ leads this user may see.
function _todayDisqualifiedHistory_(history, validLeadMap, user) {
  const candidates = history.filter(row => row['Lead ID'] && !validLeadMap[row['Lead ID']] &&
    row['History ID'] && row['Follow-up ID'] && row['Done Date'] &&
    String(row['Status After'] || '').trim().toLowerCase() === 'closed' &&
    String(row['Remark'] || '').trim());
  if (!candidates.length || !dqEnabled_()) return [];
  let authorized;
  try {
    authorized = new Map(dqVisibleLeads_(user).map(lead => [String(lead['Lead ID']), lead]));
  } catch (error) {
    // An unavailable central lookup must not hide ordinary live activity.
    Logger.log('[Today] Disqualified history context unavailable.');
    return [];
  }
  const seen = new Set(), retained = [];
  for (const row of candidates) {
    const id = String(row['History ID']), lead = authorized.get(String(row['Lead ID']));
    if (!lead || seen.has(id)) continue;
    seen.add(id);
    const display = {};
    for (const key of ['Company Name', 'City', 'Source']) display[key] = lead[key] || '';
    retained.push({ ...row, _leadDisplay: display, _retainedOwner: lead['Assigned To'] || '' });
  }
  return retained;
}

function getFollowupPageSnapshotFast_(user, options) {
  const started = Date.now();
  const includeHistory = !!(options && options.includeHistory);
  const specs = [
    { sheetName: SHEET_NAMES.LEADS, range: 'A:AZ' },
    { sheetName: SHEET_NAMES.FOLLOWUPS, range: 'A:AZ' }
  ];
  if (includeHistory) specs.push({ sheetName: SHEET_NAMES.FOLLOWUP_HISTORY, range: 'A:AZ' });
  // One-shot, per-navigation read (not the 15s poll): use the Sheets API batchGet
  // path — a single call for just these ranges — instead of three full-sheet
  // SpreadsheetApp reads. The circuit breaker + SpreadsheetApp fallback still apply.
  _bootstrapReadMode_ = true;
  let rows;
  try { rows = sheetApiBatchGetRows_(specs); }
  finally { _bootstrapReadMode_ = false; }
  const leads = (rows[SHEET_NAMES.LEADS] || []).filter(lead => !leadOnHold_(lead) && !_isArchivedLead_(lead));
  const validLeadMap = _rowsByKey_(leads, 'Lead ID');
  const followups = (rows[SHEET_NAMES.FOLLOWUPS] || [])
    .filter(_isFollowupTaskRow)
    .filter(row => !row['Lead ID'] || !!validLeadMap[row['Lead ID']])
    .map(_normalizeFollowupRow);
  const visibleLeads = _sheetApiScopeLeadRows_(leads, user);
  const visibleLeadMap = _rowsByKey_(visibleLeads, 'Lead ID');
  const scopedFollowups = _sheetApiScopeLinkedRows_(followups, user, visibleLeadMap, ['Created By', 'Done By']);
  const linkedLeadMap = scopedFollowups.reduce((map, row) => {
    if (row['Lead ID']) map[row['Lead ID']] = true;
    return map;
  }, {});

  return {
    leads: leads.filter(lead => visibleLeadMap[lead['Lead ID']] || linkedLeadMap[lead['Lead ID']]),
    followups: scopedFollowups,
    followupHistory: includeHistory
      ? _sheetApiScopeLinkedRows_(
          _sheetApiFollowupHistoryRows_(rows[SHEET_NAMES.FOLLOWUP_HISTORY])
            .filter(row => !row['Lead ID'] || !!validLeadMap[row['Lead ID']]),
          user,
          visibleLeadMap,
          ['Done By']
        )
      : [],
    source: 'sheets-api',
    fetchMs: Date.now() - started,
    fetchedAt: now()
  };
}

function _sheetApiScopeLeadRows_(leads, user) {
  if (_hasAdminFullRead(user)) return leads || [];
  if (!_hasGlobalRead(user)) return (leads || []).filter(lead => _sheetApiUserValueMatches_(lead['Assigned To'], user));
  const scope = _portalDepartmentScopeSet_();
  if (!scope) return leads || [];
  const userMap = _buildUserMapById_();
  return (leads || []).filter(lead => _rowMatchesDepartmentScope_(lead, userMap, scope));
}

function _sheetApiScopeLinkedRows_(rows, user, leadMap, actorFields) {
  if (_hasAdminFullRead(user)) return rows || [];
  if (!_hasGlobalRead(user)) {
    return (rows || []).filter(row =>
      !!leadMap[row['Lead ID']] || (!row['Hold ID'] && actorFields.some(field => _sheetApiUserValueMatches_(row[field], user)))
    );
  }
  const scope = _portalDepartmentScopeSet_();
  if (!scope) return rows || [];
  const userMap = _buildUserMapById_();
  return (rows || []).filter(row =>
    leadMap[row['Lead ID']]
      ? _rowMatchesDepartmentScope_(leadMap[row['Lead ID']], userMap, scope)
      : actorFields.some(field => {
          const department = _departmentForUserId_(row[field], userMap);
          return !!scope[String(department || '').trim().toLowerCase()];
        })
  );
}

function _sheetApiUserValueMatches_(value, user) {
  const raw = String(value || '').trim().toLowerCase();
  if (!raw) return false;
  return raw === String(user.id || '').trim().toLowerCase() ||
    raw === String(user.email || '').trim().toLowerCase();
}

function _rowsByKey_(rows, key) {
  return (rows || []).reduce((map, row) => {
    if (row && row[key]) map[row[key]] = row;
    return map;
  }, {});
}

function _sheetApiFollowupHistoryRows_(rows) {
  return (rows || []).filter(row =>
    String(row['History ID'] || row['Follow-up ID'] || row['Lead ID'] || '').trim()
  );
}

function runSheetsApiSampleWrite_(user, payload) {
  assertServerContext_();
  if (!canEditConfigPermission(user)) throw new Error('Permission denied.');
  if (typeof Sheets === 'undefined' || !Sheets.Spreadsheets || !Sheets.Spreadsheets.Values) {
    throw new Error('Google Sheets advanced service is not enabled.');
  }

  const totalStart = Date.now();
  const sheetName = 'SHEETS_API_WRITE_TEST';
  safeInitHeaders(sheetName, [
    'Test ID','Portal','Run By','Client Timestamp','Server Timestamp','Write Method','Note'
  ]);
  const note = String(payload && payload.note || 'Sample config-page Sheets API write test').slice(0, 300);
  const row = [
    generateUUID(),
    CLIENT_CONFIG.APP_TITLE || '',
    user.email || user.id || '',
    String(payload && payload.clientTimestamp || ''),
    now(),
    'Sheets API values.append',
    note
  ];

  const apiStart = Date.now();
  const response = Sheets.Spreadsheets.Values.append(
    { values: [row] },
    SPREADSHEET_ID,
    "'" + sheetName.replace(/'/g, "''") + "'!A:G",
    {
      valueInputOption: 'USER_ENTERED',
      insertDataOption: 'INSERT_ROWS'
    }
  );

  return {
    sheetName,
    testId: row[0],
    updatedRange: response.updates && response.updates.updatedRange || '',
    updatedRows: response.updates && response.updates.updatedRows || 0,
    apiWriteMs: Date.now() - apiStart,
    totalMs: Date.now() - totalStart,
    serverTimestamp: row[4]
  };
}

function getAllConfigsFast_() {
  return _configRowsFromSheetsApi_();
}

function getAllStagesFast_() {
  return _stageRowsFromSheetsApi_().sort(_stageOrderSort_);
}

function getAllFieldConfigsFast_(sheetName) {
  return _fieldConfigRowsFast_(sheetName, true);
}

function _fieldConfigRowsFast_(sheetName, includeHidden) {
  return _fieldRowsFromSheetsApi_()
    .filter(row =>
      (!sheetName || (row['Sheet Name'] || 'Leads') === sheetName) &&
      (includeHidden || (row['Is Visible'] !== false && row['Is Visible'] !== 'FALSE'))
    )
    .sort((a, b) => Number(a['Display Order'] || 0) - Number(b['Display Order'] || 0));
}

function _configRowsFromSheetsApi_() {
  return sheetApiBatchGetRows_([{ sheetName: SHEET_NAMES.CONFIG, range: 'A:D' }])[SHEET_NAMES.CONFIG] || [];
}

function _stageRowsFromSheetsApi_() {
  return sheetApiBatchGetRows_([{ sheetName: SHEET_NAMES.STAGES, range: 'A:K' }])[SHEET_NAMES.STAGES] || [];
}

function _fieldRowsFromSheetsApi_() {
  return sheetApiBatchGetRows_([{ sheetName: SHEET_NAMES.FIELD_CONFIG, range: 'A:U' }])[SHEET_NAMES.FIELD_CONFIG] || [];
}

function _stageOrderSort_(a, b) {
  return Number(a['Stage Order'] || 0) - Number(b['Stage Order'] || 0);
}

function getAppConfigFast_() {
  Logger.log('[Startup] config tables started');
  const rows = sheetApiBatchGetRows_([
    { sheetName: SHEET_NAMES.CONFIG, range: 'A:D' },
    { sheetName: SHEET_NAMES.STAGES, range: 'A:K' },
    { sheetName: SHEET_NAMES.FIELD_CONFIG, range: 'A:U' }
  ]);
  Logger.log('[Startup] config tables finished');
  const configRows = rows[SHEET_NAMES.CONFIG] || [];
  const stageRows = rows[SHEET_NAMES.STAGES] || [];
  const fieldRows = rows[SHEET_NAMES.FIELD_CONFIG] || [];
  const byType = type => configRows
    .filter(row => row['Config Type'] === type && row['Status'] === 'Active')
    .map(row => row['Value']);
  const fieldsFor = (sheetName, includeHidden) => fieldRows
    .filter(row =>
      (!sheetName || (row['Sheet Name'] || 'Leads') === sheetName) &&
      (includeHidden || (row['Is Visible'] !== false && row['Is Visible'] !== 'FALSE'))
    )
    .sort((a, b) => Number(a['Display Order'] || 0) - Number(b['Display Order'] || 0));
  const outcomes = byType('Outcome');
  const settings = getPortalSettings_();
  const allStages = stageRows.sort(_stageOrderSort_);
  return {
    stages: allStages.filter(stage => stage['Is Active'] === true || stage['Is Active'] === 'TRUE' || String(stage['Is Active']).toLowerCase() === 'true'),
    sources: byType('Lead Source'),
    priorities: byType('Priority'),
    followupTypes: byType('Follow-up Type'),
    outcomes: outcomes.length ? outcomes : [
      'Interested',
      'Not Interested',
      'Call Again',
      'Order Received',
      'Payment Received',
      'No Response'
    ],
    productInterests: byType('Product Interest'),
    categories: byType('Category'),
    statuses: byType('Lead Status'),
    states: byType('State'),
    settings,
    leadFields: fieldsFor('Leads', false),
    followupFields: fieldsFor('Followups', false),
    _allConfigs: configRows,
    users: getUsersWithPortalAccess_()
      .filter(user => isActiveUserValue(user['Is Active']) && _userMatchesDepartmentSettings_(user, settings))
      .map(user => {
        const email = String(user['Email Address'] || '').trim().toLowerCase();
        const role = normalizeStaffPermission(user['Permission'] || user['Role']);
        return {
          id: getStaffUserId(user, email),
          name: user['Name'],
          title: user['Title'] || user['Name'],
          role,
          department: user['Department'] || ''
        };
      }),
    departments: _activeUserDepartments_(),
    allStages,
    userNameMap: getAllRows(SHEET_NAMES.USERS).reduce((map, user) => {
      const email = String(user['Email Address'] || '').trim().toLowerCase();
      const id = getStaffUserId(user, email);
      if (id) map[id] = user['Name'] || email;
      if (email && id !== email) map[email] = user['Name'] || email;
      return map;
    }, {})
  };
}
