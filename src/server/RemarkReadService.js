// All caches here are execution-local except the four numeric row pointers.
// Always read current permissions, owner, stage and task from Google Sheets.
function primeRemarkAccess_() {
  if (typeof _READ_CACHE_ === 'undefined') return false;
  const names = [SHEET_NAMES.USERS, SHEET_NAMES.USER_PORTAL_ACCESS].map(normalizeSheetName);
  try {
    const data = Sheets.Spreadsheets.Values.batchGet(USER_DATABASE_SPREADSHEET_ID, {
      ranges: names.map(_a1Sheet_), valueRenderOption: 'UNFORMATTED_VALUE', dateTimeRenderOption: 'SERIAL_NUMBER'
    }).valueRanges;
    if (!data || data.length !== 2 || !data.every(item => item.values?.length)) return false;
    if (!portalAccessHeaders_().every(key => data[1].values[0].includes(key))) return false;
    const rows = names.map((sheetName,i) => _objectsFromSheetsApiValues_(data[i].values, {sheetName}));
    names.forEach((name,i) => { _READ_CACHE_[name] = rows[i]; });
    return true;
  } catch (_) { return false; } // Existing auth path still runs on any read failure.
}

function remarkRowNumbers_(names, id) {
  // Existing workbooks with a different column layout use the normal lookup.
  const columns = Sheets.Spreadsheets.Values.batchGet(SPREADSHEET_ID, {
    ranges: names.map((name,i) => _a1Sheet_(name) + (i === 0 ? '!A:B' : '!A:A')),
    valueRenderOption: 'UNFORMATTED_VALUE'
  }).valueRanges.map(v => v.values || []);
  if (columns.length !== 4 || columns[0][0]?.[1] !== 'Lead ID') return null;
  const positions = [];
  for (let i=0; i<4; i++) {
    const task = i < 2;
    if (columns[i][0]?.[0] !== (task ? 'Follow-up ID' : 'Lead ID')) return null;
    const wanted = task ? id : columns[0][positions[0]-1][1];
    if (!wanted) return null;
    const pos = columns[i].findIndex(r => String(r[0]) === String(wanted));
    if (pos < 1) return null;
    positions.push(pos+1);
  }
  return positions;
}

// One grid read returns the exact rows, fresh headers and sheet IDs for the
// atomic writer. Never read the accumulated history, logs or sync receipts.
function remarkGrid_(names, positions, followupId, move, queue) {
  const ranges = [];
  names.forEach((name,i) => {
    const prefix = _a1Sheet_(name) + '!';
    ranges.push(prefix+'1:1', prefix+positions[i]+':'+positions[i]);
  });
  const append = [SHEET_NAMES.FOLLOWUP_HISTORY, SHEET_NAMES.LEAD_ACTIVITY_LOGS];
  if (queue) append.push('FSR_SYNC_QUEUE');
  const config = [SHEET_NAMES.STAGES];
  if (move) {
    config.push(SHEET_NAMES.FIELD_CONFIG);
    append.push(SHEET_NAMES.FOLLOWUP_FIELD_VALUES, SHEET_NAMES.LEAD_FIELD_VALUES);
    // Check only the owner column before paying for existing custom values.
    ranges.push(_a1Sheet_(SHEET_NAMES.LEAD_FIELD_VALUES)+'!B:B');
  }
  append.forEach(name => ranges.push(_a1Sheet_(name)+'!1:1'));
  config.forEach(name => ranges.push(_a1Sheet_(name)));
  const response = Sheets.Spreadsheets.get(SPREADSHEET_ID, {
    ranges,
    fields:'sheets(properties(sheetId,title,gridProperties(rowCount,columnCount)),data(startRow,startColumn,rowData(values(effectiveValue))))'
  });
  const tables = Object.create(null);
  let valueOwners = null;
  for (const part of response.sheets || []) {
    const {title, sheetId, gridProperties} = part.properties;
    const idx = names.indexOf(title);
    const number = idx < 0 ? 1 : positions[idx];
    const lines = new Map();
    for (const block of part.data || []) {
      if (title === SHEET_NAMES.LEAD_FIELD_VALUES && block.startColumn === 1) {
        valueOwners = new Set();
        for (const row of block.rowData || []) {
          const v = row.values?.[0]?.effectiveValue;
          if (v?.errorValue) throw Error('Unreadable custom value owner');
          valueOwners.add(String(v?.stringValue ?? v?.numberValue ?? v?.boolValue ?? ''));
        }
        continue;
      }
      (block.rowData || []).forEach((row,i) => {
        const values = (row.values || []).map(cell => {
          const v = cell.effectiveValue;
          if (v?.errorValue) throw Error('Unreadable remark cell');
          return v?.stringValue ?? v?.numberValue ?? v?.boolValue ?? '';
        });
        lines.set((block.startRow || 0)+i+1, values);
      });
    }
    const header = lines.get(1);
    if (!header?.length || !lines.has(number) || !Number.isInteger(sheetId)) return null;
    const values = [header];
    for (const [n,row] of lines) if (n > 1) {
      values.push(header.map((h,i) => _sheetsApiCellValue_(row[i], _isDateColumnHeader_(h))));
    }
    tables[title] = {values, rowOffset: Math.max(0,number-2), sheet:{
      getSheetId: () => sheetId, getMaxRows: () => gridProperties.rowCount,
      getMaxColumns: () => gridProperties.columnCount
    }};
  }
  if (![...names,...append,...config].every(n => tables[n])) return null;
  const cell = (i,key) => {
    const [header,row] = tables[names[i]].values;
    return row[header.indexOf(key)];
  };
  const leadId = cell(0,'Lead ID');
  if (!leadId || names.some((_,i) => i<2
    ? String(cell(i,'Follow-up ID')) !== String(followupId)
    : String(cell(i,'Lead ID')) !== String(leadId))) return null;
  if (move) {
    const fieldTable = tables[SHEET_NAMES.LEAD_FIELD_VALUES];
    // Header-only data is sufficient for appendCells only when absence is proven.
    if (fieldTable.values[0][1] !== 'Lead ID' || !valueOwners?.has('Lead ID') || valueOwners.has(String(leadId))) {
      delete tables[SHEET_NAMES.LEAD_FIELD_VALUES];
    }
  }
  for (const sheetName of config) {
    _READ_CACHE_[sheetName] = _objectsFromSheetsApiValues_(tables[sheetName].values,{sheetName});
  }
  return tables;
}

function primeRemarkRows_(followupId, data) {
  if (typeof Sheets === 'undefined' || typeof Sheets.Spreadsheets?.get !== 'function' || typeof _READ_CACHE_ === 'undefined') return;
  const names = [SHEET_NAMES.FOLLOWUPS,SHEET_NAMES.IDX_FOLLOWUPS,SHEET_NAMES.LEADS,SHEET_NAMES.IDX_LEADS];
  const key = 'remark-rows-v1-' + leadCacheDigest_([SPREADSHEET_ID,followupId]);
  let cache, positions;
  try {
    cache = CacheService.getScriptCache();
    positions = JSON.parse(cache.get(key) || 'null');
  } catch (_) {}
  try {
    const fsr = _fsrWebhookConfig_();
    const read = pos => remarkGrid_(names, pos, followupId, !!data['Updated Stage ID'], !!(fsr.url && fsr.secret));
    if (Array.isArray(positions) && positions.length === 4 && positions.every(n => Number.isInteger(n) && n >= 2)) {
      const found = read(positions);
      if (found) { SYNC_TX_.remark.tables = found; return; }
    }
    positions = remarkRowNumbers_(names,followupId);
    if (!positions) return;
    const fresh = read(positions);
    if (!fresh) return;
    SYNC_TX_.remark.tables = fresh;
    if (cache) cache.put(key,JSON.stringify(positions),600);
  } catch (_) {
    // Missing optional sheets and older schema versions use the original
    // transaction reader, which also handles initialization on first use.
  }
}
