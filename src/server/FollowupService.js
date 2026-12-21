// ─── FollowupService.js ──────────────────────────────────────────────────────

function ensureFollowupSheets_() {
  safeInitHeaders(SHEET_NAMES.FOLLOWUPS, [
    'Follow-up ID','Lead ID','Planned Date','Follow-up Date','Follow-up Type',
    'Discussion','Outcome','Next Follow-up Date','Next Action','Status',
    'Done Date','Done By','Stage ID','Updated Stage ID','Created By','Created At','Updated At'
  ]);
  safeInitHeaders(SHEET_NAMES.FOLLOWUP_HISTORY, [
    'History ID','Follow-up ID','Lead ID','Planned Date','Done Date','Done By',
    'Follow-up Type','Contact Mode','Was Productive','Remark','Outcome','Next Planned Date','Status After','Stage ID','Updated Stage ID','Created At'
  ]);
  safeInitHeaders(SHEET_NAMES.LEAD_ACTIVITY_LOGS, [
    'Log ID','Lead ID','Action Type','Old Value','New Value','Remark','Created By','Created At'
  ]);
}

function getFollowups(filters, withCustomFields) {
  let rows = _followupRows(withCustomFields);
  rows = _filterFollowupsWithExistingLeads_(rows);
  if (filters && filters.leadId) rows = rows.filter(r => r['Lead ID'] === filters.leadId);
  const status = String(filters && filters.status || '').trim().toLowerCase();
  const includeClosed = !!(filters && (filters.includeClosed || status === 'all'));
  if (status && status !== 'all') {
    rows = rows.filter(r => String(r['Status'] || 'Open').toLowerCase() === status);
  } else if (!includeClosed) {
    rows = rows.filter(_isOpenFollowup);
  }
  return rows.sort(_sortFollowupsByCreated);
}

function _filterFollowupsWithExistingLeads_(rows) {
  const leadIds = _existingVisibleLeadIdSet_();
  return (rows || []).filter(row => {
    const leadId = String(row && row['Lead ID'] || '').trim();
    return !!leadId && !!leadIds[leadId];
  });
}

function _existingVisibleLeadIdSet_() {
  const sourceRows = isAggregatePortal()
    ? getAggregatedRows(SHEET_NAMES.LEADS)
    : getAllRows(SHEET_NAMES.LEADS);
  return (sourceRows || []).reduce((map, lead) => {
    const leadId = String(lead && lead['Lead ID'] || '').trim();
    if (leadId && !leadOnHold_(lead) && !_isArchivedLead_(lead)) map[leadId] = true;
    return map;
  }, {});
}

function getFollowupHistory(filters) {
  let rows = _followupHistoryRows();
  if (filters && filters.leadId) rows = rows.filter(r => r['Lead ID'] === filters.leadId);
  if (filters && filters.followupId) rows = rows.filter(r => r['Follow-up ID'] === filters.followupId);
  return rows.sort((a, b) => _timeValue(b['Created At'] || b['Done Date']) - _timeValue(a['Created At'] || a['Done Date']));
}

function getLeadActivityLogs(filters) {
  let rows = _leadActivityRows();
  if (filters && filters.leadId) rows = rows.filter(r => r['Lead ID'] === filters.leadId);
  return rows.sort((a, b) => _timeValue(b['Created At']) - _timeValue(a['Created At']));
}

function saveFollowup(data, email) {
  const user = requireRoleForEmail_(['ADMIN'], email);
  ensureFollowupSheets_();
  let lead = null;
  let stage = null;
  let preparedLeadForStage = null;
  if (data['Lead ID']) {
    lead = getRowByIndexedId_(SHEET_NAMES.LEADS, 'Lead ID', data['Lead ID']);
    if (!lead) return respond(null, 'Lead not found.');
    if (!_canWriteFollowupForLead(lead, user)) return respond(null, 'Permission denied.');
  }
  const id = generateUUID();
  const payload = _prepareFollowupPayload(data);
  const skipped = payload['__stage_skipped'] === 'true' || payload['__stage_skipped'] === true;
  if (lead && payload['Updated Stage ID'] && payload['Updated Stage ID'] !== lead['Stage ID']) {
    if (_isLeadPushedToNbd_(lead)) return respond(null, 'Lead is already pushed to NBD and cannot be moved in LQ.');
    stage = queryRows(SHEET_NAMES.STAGES, r => r['Stage ID'] === payload['Updated Stage ID'])[0];
    if (!stage) return respond(null, 'Selected stage not found.');
    const moveCheck = _validateLeadStageMove_(lead['Stage ID'], payload['Updated Stage ID']);
    if (!moveCheck.ok) return respond(null, moveCheck.message);
    preparedLeadForStage = _prepareLeadPayload(payload, payload['Updated Stage ID'], lead, skipped);
  }
  const plannedDate = _plannedDate(payload) || today();
  const plannedCheck = _validateNextPlannedDateLimit_(plannedDate);
  if (!plannedCheck.ok) return respond(null, plannedCheck.message);
  const row = {
    ...payload,
    'Follow-up ID': id,
    'Planned Date': plannedDate,
    'Follow-up Date': payload['Follow-up Date'] || plannedDate,
    'Next Follow-up Date': plannedDate,
    'Status': 'Open',
    'Outcome': payload['Outcome'] || '',
    'Stage ID': lead && lead['Stage ID'] || payload['Stage ID'] || '',
    'Created By': user.id,
    'Created At': now(),
    'Updated At': now()
  };
  try {
    insertRow(SHEET_NAMES.FOLLOWUPS, pickFollowupMasterFields_(row));
    upsertCustomFieldValues_('Followups', id, payload, user.id);
  } catch (e) {
    deleteRow(SHEET_NAMES.FOLLOWUPS, 'Follow-up ID', id);
    deleteCustomFieldValuesForEntity_('Followups', id);
    throw e;
  }
  if (lead) {
    const updates = { 'Next Follow-up Date': plannedDate, 'Updated At': now() };
    let activityLog = null;
    if (stage) {
      upsertCustomFieldValues_('Leads', lead['Lead ID'], preparedLeadForStage, user.id, payload['Updated Stage ID']);
      updates['Stage ID'] = payload['Updated Stage ID'];
      updates['Stage Updated At'] = now();
      const nextStatus = _leadStatusForStage(stage);
      if (nextStatus) {
        updates['Lead Status'] = nextStatus;
        updates['Next Follow-up Date'] = '';
      }
      activityLog = {
        leadId: lead['Lead ID'],
        oldStageId: lead['Stage ID'] || '',
        newStageId: payload['Updated Stage ID'],
        remark: payload['Discussion'] || payload['Remark'] || ''
      };
    }
    const leadUpdated = updateRow(SHEET_NAMES.LEADS, 'Lead ID', payload['Lead ID'], updates);
    if (!leadUpdated) {
      // Follow-up was saved; log that the linked lead could not be updated (may have been deleted concurrently)
      Logger.log('saveFollowup: follow-up saved but lead row not found for Lead ID ' + payload['Lead ID']);
    } else if (activityLog) {
      insertLeadActivityLog_(
        activityLog.leadId,
        'Stage Change',
        activityLog.oldStageId,
        activityLog.newStageId,
        activityLog.remark,
        user.id
      );
    }
    _bumpStamp('leads');
  }
  _bumpStamp('followups');
  if (lead) pushFsrLeadById_(lead['Lead ID'], 'client.updated');
  return respond(id);
}

// Validate before changing an existing lead; historical/closed tasks do not count.
function _assertNonFinalLeadHasOpenFollowup_(lead, stage) {
  if (!lead || leadOnHold_(lead) || _isArchivedLead_(lead)) return;
  const targetStage = stage || queryRows(SHEET_NAMES.STAGES,
    r => String(r['Stage ID']) === String(lead['Stage ID']))[0];
  if (_leadStageIsFinal_(targetStage)) return;
  const rows = getRowsByIndexedColumn_(SHEET_NAMES.FOLLOWUPS, 'Lead ID', lead['Lead ID']);
  const hasOpenTask = rows.some(row => row['Follow-up ID'] &&
    _isFollowupTaskRow(row) &&
    String(_normalizeFollowupRow(row)['Status']).trim().toLowerCase() === 'open' &&
    formatDate(_plannedDate(row)));
  if (!hasOpenTask) {
    throw new Error('This lead is not in a final stage. Add an open follow-up with a planned date before saving the lead or changing its stage.');
  }
}

// Each click owns a single Sheets batch. The unique range and all changes
// commit together. Only retries of that exact click share its operation ID.
function appendFollowupRemark_(user, operation, followupId, data) {
  if (!/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(operation || '')) throw new Error('Invalid operation ID.');
  const key = 'remark_' + leadCacheDigest_([user.id, operation]);
  const historyId = key + '_' + leadCacheDigest_([followupId, leadCacheCanonicalValue_(data)]);
  const table = SHEET_NAMES.FOLLOWUP_HISTORY;
  let requests, result, stamps;
  SYNC_TX_ = {tables: {}, stamps: {}, remark: {historyId, followupId, user}};
  try {
    primeRemarkRows_(followupId, data);
    const saved = markFollowupDone(followupId, data, user.email);
    if (!saved.success) throw new Error(saved.error);
    result = saved.data;
    syncTxIndexes_();
    requests = syncTxRequests_();
    const historySheet = syncTxTable_(table).sheet;
    const sheetId = historySheet ? historySheet.getSheetId() :
      requests.find(r => r.addSheet?.properties.title === table).addSheet.properties.sheetId;
    requests.push({addNamedRange: {namedRange: {namedRangeId: key, name: key,
      range: {sheetId, startRowIndex: 0, endRowIndex: 1, startColumnIndex: 0, endColumnIndex: 1}}}});
    stamps = SYNC_TX_.stamps;
  } finally {
    SYNC_TX_ = null;
  }
  // Concurrent appendCells batches can both return success while one
  // history row disappears. Never wait on the lock or hold it during reads.
  const commit = LockService.getScriptLock();
  if (!commit.tryLock(0)) {
    const error = new Error('Remark commit busy. Retry the same operation.');
    error.code = 'REMARK_BUSY';
    throw error;
  }
  try {
    try {
      Sheets.Spreadsheets.batchUpdate({requests}, SPREADSHEET_ID);
    } finally {
      commit.releaseLock();
    }
  } catch (error) {
    // Check the receipt only after an uncertain write. Never repeat its
    // stage change or return an old patch over a newer follow-up.
    const existing = getRowByIndexedId_(table, 'History ID', historyId);
    if (!existing || existing['Done By'] !== user.id || existing['Follow-up ID'] !== followupId ||
        existing['Lead ID'] !== result.leadId) throw error;
    result = {history: existing, leadId: result.leadId, repeated: true};
  }
  _invalidateReadCache_();
  Object.keys(stamps).forEach(_bumpStamp);
  return result;
}

function _followupDoneStep_(step, fn) {
  try {
    return typeof withDiagnosticSpan_ === 'function'
      ? withDiagnosticSpan_('followup.done', { step }, fn) : fn();
  } catch (error) {
    error.followupDoneStep = step;
    throw error;
  }
}

function markFollowupDone(followupId, data, email) {
  _followupDoneStep_('checking follow-up sheets', () => ensureFollowupSheets_());
  // Already queued legacy completions keep their original validation contract.
  const entry = typeof SYNC_TX_ !== 'undefined' && SYNC_TX_ && SYNC_TX_.remark;
  const user = entry ? entry.user : _followupDoneStep_('checking access', () => requireRoleForEmail_(['ADMIN', 'MANAGER', 'SALES', 'USER'], email));
  const row = _followupDoneStep_('loading the follow-up', () => getRowByIndexedId_(SHEET_NAMES.FOLLOWUPS, 'Follow-up ID', followupId));
  if (!row) return respond(null, 'Follow-up not found.');
  if (entry) entry.leadId = row['Lead ID'];

  const lead = row['Lead ID']
    ? _followupDoneStep_('loading the lead', () => getRowByIndexedId_(SHEET_NAMES.LEADS, 'Lead ID', row['Lead ID']))
    : null;
  if (row['Lead ID'] && !lead) return respond(null, 'Linked lead not found.');
  if (entry && lead && (!_canReadAssignedRow(lead, user) || _isArchivedLead_(lead))) return respond(null, 'Permission denied.');
  if (!_canWriteFollowupRow(row, lead, user)) return respond(null, 'Permission denied.');

  const doneDate = entry ? today() : formatDate(data['Done Date'] || today());
  let nextDate = formatDate(data['Next Follow-up Date'] || data['Next Planned Date'] || '');
  const remark = String(data['Remark'] || '').trim();
  const wasProductive = String(data['Was Productive'] || '').trim();
  if (!entry && !remark) return respond(null, 'Done remark is required.');
  if (!entry && !['Yes', 'No'].includes(wasProductive)) return respond(null, 'Was the call Productive is required.');

  // Pre-validate stage before any writes to avoid partial-write inconsistency
  const skipped = data['__stage_skipped'] === 'true' || data['__stage_skipped'] === true;
  let stage = null;
  let preparedLeadForStage = null;
  if (lead && data['Updated Stage ID'] && data['Updated Stage ID'] !== lead['Stage ID']) {
    if (_isLeadPushedToNbd_(lead)) return respond(null, 'Lead is already pushed to NBD and cannot be moved in LQ.');
    stage = queryRows(SHEET_NAMES.STAGES, r => r['Stage ID'] === data['Updated Stage ID'])[0];
    if (!stage) return respond(null, 'Selected stage not found.');
    if (!entry) {
      const moveCheck = _validateLeadStageMove_(lead['Stage ID'], data['Updated Stage ID']);
      if (!moveCheck.ok) return respond(null, moveCheck.message);
      preparedLeadForStage = _prepareLeadPayload(data, data['Updated Stage ID'], lead, skipped);
    }
  }

  const currentStage = lead && !stage
    ? queryRows(SHEET_NAMES.STAGES, r => r['Stage ID'] === lead['Stage ID'])[0]
    : null;
  const finalStageAfterSave = Boolean(lead && _leadStageIsFinal_(stage || currentStage));
  const keepSchedule = entry && !finalStageAfterSave && !nextDate;
  if (entry && finalStageAfterSave) nextDate = '';
  if (!entry && !finalStageAfterSave && !nextDate) {
    return respond(null, 'Next planned date is required until the lead reaches a final stage.');
  }
  if (!entry && nextDate) {
    const nextCheck = _validateNextPlannedDateLimit_(nextDate);
    if (!nextCheck.ok) return respond(null, nextCheck.message);
  }

  const statusAfter = keepSchedule ? row.Status || 'Open' : nextDate ? 'Open' : 'Closed';
  if (entry) syncTxInit_(SHEET_NAMES.FOLLOWUP_HISTORY, ['Issues']);
  const history = {
    'History ID': entry ? entry.historyId : generateUUID(),
    ...(entry ? {Issues: String(data.Issues || '')} : {}),
    'Follow-up ID': followupId,
    'Lead ID': row['Lead ID'] || '',
    'Planned Date': _plannedDate(row),
    'Done Date': doneDate,
    'Done By': user.id,
    'Follow-up Type': row['Follow-up Type'] || '',
    'Contact Mode': String(data['Contact Mode'] || ''),
    'Was Productive': wasProductive,
    'Remark': remark,
    'Outcome': data['Outcome'] || row['Outcome'] || '',
    'Next Planned Date': keepSchedule ? row['Next Follow-up Date'] || row['Planned Date'] || '' : nextDate,
    'Status After': statusAfter,
    'Stage ID': row['Stage ID'] || lead && lead['Stage ID'] || '',
    'Updated Stage ID': data['Updated Stage ID'] || row['Updated Stage ID'] || '',
    'Created At': now()
  };

  const followupPatch = {
    'Status': statusAfter,
    'Outcome': nextDate ? '' : (data['Outcome'] || row['Outcome'] || ''),
    'Updated At': now()
  };
  if (keepSchedule) {
    delete followupPatch.Outcome;
    if (stage) followupPatch['Stage ID'] = stage['Stage ID'];
  } else if (nextDate) {
    followupPatch['Planned Date'] = nextDate;
    followupPatch['Next Follow-up Date'] = nextDate;
    followupPatch['Next Action'] = data['Next Action'] || row['Next Action'] || '';
    followupPatch['Stage ID'] = data['Updated Stage ID'] || lead && lead['Stage ID'] || row['Stage ID'] || '';
    followupPatch['Done Date'] = '';
    followupPatch['Done By'] = '';
  } else {
    followupPatch['Planned Date'] = '';
    followupPatch['Next Follow-up Date'] = '';
    followupPatch['Done Date'] = doneDate;
    followupPatch['Done By'] = user.id;
  }
  if (data['Updated Stage ID']) followupPatch['Updated Stage ID'] = data['Updated Stage ID'];
  const updated = _followupDoneStep_('saving the follow-up', () => updateRow(SHEET_NAMES.FOLLOWUPS, 'Follow-up ID', followupId, followupPatch));
  if (!updated) return respond(null, 'Follow-up record not found — it may have been deleted. Please refresh and try again.');

  // Write history only after the followup row update succeeds. If this fails,
  // restore the follow-up row so "done" and history do not drift apart.
  try {
    _followupDoneStep_('saving follow-up history', () => insertRow(SHEET_NAMES.FOLLOWUP_HISTORY, history));
  } catch (e) {
    _followupDoneStep_('restoring the follow-up after a failed history write', () => updateRow(SHEET_NAMES.FOLLOWUPS, 'Follow-up ID', followupId, pickFollowupMasterFields_(row)));
    throw e;
  }

  let leadPatch = null;
  let activityLog = null;
  if (lead) {
    leadPatch = {
      'Last Follow-up Date': doneDate,
      'Next Follow-up Date': nextDate,
      'Updated At': now()
    };
    if (keepSchedule) delete leadPatch['Next Follow-up Date'];
    // Concurrent entries may select the same stage. The second still owns
    // its supplied field values even if the first has already moved the lead.
    if (entry && data['Updated Stage ID']) {
      preparedLeadForStage = Object.fromEntries(Object.entries(data).filter(([,v]) => v !== '' && v != null));
    }
    if (preparedLeadForStage) {
      _followupDoneStep_('saving stage fields', () => upsertCustomFieldValues_('Leads', lead['Lead ID'], preparedLeadForStage, user.id, data['Updated Stage ID']));
    }
    if (stage) {
      leadPatch['Stage ID'] = data['Updated Stage ID'];
      leadPatch['Stage Updated At'] = now();
      const nextStatus = _leadStatusForStage(stage);
      if (nextStatus) {
        leadPatch['Lead Status'] = nextStatus;
        leadPatch['Next Follow-up Date'] = '';
      }
      activityLog = {
        leadId: lead['Lead ID'],
        oldStageId: lead['Stage ID'] || '',
        newStageId: data['Updated Stage ID'],
        remark
      };
    }
    const leadUpdated = _followupDoneStep_('updating the lead', () => updateRow(SHEET_NAMES.LEADS, 'Lead ID', lead['Lead ID'], leadPatch));
    if (!leadUpdated) {
      Logger.log('markFollowupDone: follow-up saved but lead row not found for Lead ID ' + lead['Lead ID']);
      activityLog = null;
    } else if (activityLog) {
      activityLog = insertLeadActivityLog_(
        activityLog.leadId,
        'Stage Change',
        activityLog.oldStageId,
        activityLog.newStageId,
        activityLog.remark,
        user.id
      );
    }
    _bumpStamp('leads');
  }

  _bumpStamp('followups');
  _bumpStamp('followup_history');
  if (lead) _followupDoneStep_('queueing client sync', () => pushFsrLeadById_(lead['Lead ID'], 'client.updated'));
  return respond({
    followup: { ...row, ...followupPatch },
    history,
    leadId: row['Lead ID'] || '',
    leadPatch,
    activityLog
  });
}

function _canWriteFollowupForLead(lead, user) {
  if (leadOnHold_(lead)) return false;
  return ['ADMIN', 'MANAGER'].includes(user.role) || lead['Assigned To'] === user.id;
}

function _canWriteFollowupRow(row, lead, user) {
  if (leadOnHold_(lead)) return false;
  if (['ADMIN', 'MANAGER'].includes(user.role)) return true;
  if (lead) return _canWriteFollowupForLead(lead, user);
  return row['Created By'] === user.id;
}

function getFollowupCustomFields() {
  return queryRows(SHEET_NAMES.FIELD_CONFIG, r =>
      r['Sheet Name'] === 'Followups' &&
      (r['Is Visible'] !== false && r['Is Visible'] !== 'FALSE')
    )
    .sort((a, b) => Number(a['Display Order']) - Number(b['Display Order']));
}

function _prepareFollowupPayload(data) {
  const payload = { ...data };
  const fields = getFollowupCustomFields();
  fields.forEach(field => {
    const key = field['Column Key'];
    let value = payload[key];
    if (field['Field Type'] === 'Formula') return;
    if (field['Field Type'] === 'Checkbox') value = value === true || value === 'TRUE' || value === 'on' ? 'TRUE' : '';
    if (field['Field Type'] === 'Multi Select' && Array.isArray(value)) value = value.join(', ');
    if (field['Field Type'] === 'File' && value && typeof value === 'object') value = _uploadCustomFieldFile(value, field);
    _validateCustomFieldValue(field, value);
    if (value !== undefined) payload[key] = value;
  });
  return payload;
}

function reopenClosedNonFinalFollowupsFromMenu() {
  const ui = SpreadsheetApp.getUi();
  try {
    const result = reopenClosedNonFinalFollowupsNextMonday();
    ui.alert(
      'Reopen Follow-ups Complete',
      'Next planned date: ' + result.nextMonday + '\n' +
      'Reopened: ' + result.reopened + '\n' +
      'Skipped final-stage leads: ' + result.skippedFinalStage + '\n' +
      'Skipped without linked lead: ' + result.skippedNoLead + '\n' +
      'Skipped already open: ' + result.skippedOpen,
      ui.ButtonSet.OK
    );
    return result;
  } catch (e) {
    ui.alert('Reopen Follow-ups Failed', e.message || String(e), ui.ButtonSet.OK);
    throw e;
  }
}

function reopenClosedNonFinalFollowupsNextMonday() {
  requireContainerAdmin_(false);
  return withServerContext_(() => _reopenClosedNonFinalFollowupsNextMonday_());
}

function _reopenClosedNonFinalFollowupsNextMonday_() {
  ensureFollowupSheets_();

  const nextMonday = _nextMondayDateString_();
  const ts = now();
  const finalStageIds = getAllRows(SHEET_NAMES.STAGES).reduce((map, stage) => {
    const isFinal = stage['Is Final Stage'] === true ||
      String(stage['Is Final Stage'] || '').trim().toLowerCase() === 'true';
    if (isFinal && stage['Stage ID']) map[String(stage['Stage ID'])] = true;
    return map;
  }, {});
  const leadsById = getAllRows(SHEET_NAMES.LEADS).reduce((map, lead) => {
    if (lead['Lead ID']) map[String(lead['Lead ID'])] = lead;
    return map;
  }, {});

  let reopened = 0;
  let skippedFinalStage = 0;
  let skippedNoLead = 0;
  let skippedOpen = 0;
  const reopenedLeadIds = {};

  getAllRows(SHEET_NAMES.FOLLOWUPS).forEach(followup => {
    const followupId = String(followup['Follow-up ID'] || '').trim();
    const leadId = String(followup['Lead ID'] || '').trim();
    if (!followupId) return;
    if (String(followup['Status'] || '').trim().toLowerCase() !== 'closed') {
      skippedOpen++;
      return;
    }

    const lead = leadId ? leadsById[leadId] : null;
    if (!lead) {
      skippedNoLead++;
      return;
    }
    if (leadOnHold_(lead) || _isArchivedLead_(lead) || finalStageIds[String(lead['Stage ID'] || '').trim()]) {
      skippedFinalStage++;
      return;
    }

    updateRow(SHEET_NAMES.FOLLOWUPS, 'Follow-up ID', followupId, {
      'Status': 'Open',
      'Planned Date': nextMonday,
      'Follow-up Date': nextMonday,
      'Next Follow-up Date': nextMonday,
      'Outcome': '',
      'Done Date': '',
      'Done By': '',
      'Updated At': ts
    });
    updateRow(SHEET_NAMES.LEADS, 'Lead ID', leadId, {
      'Next Follow-up Date': nextMonday,
      'Updated At': ts
    });
    reopened++;
    reopenedLeadIds[leadId] = true;
  });

  if (reopened) {
    _bumpStamp('followups');
    _bumpStamp('leads');
    pushFsrLeadIds_(Object.keys(reopenedLeadIds), 'client.updated');
  }

  return { nextMonday, reopened, skippedFinalStage, skippedNoLead, skippedOpen };
}

function _nextMondayDateString_() {
  const date = new Date();
  date.setHours(0, 0, 0, 0);
  let daysUntilMonday = (8 - date.getDay()) % 7;
  if (daysUntilMonday === 0) daysUntilMonday = 7;
  date.setDate(date.getDate() + daysUntilMonday);
  return Utilities.formatDate(date, Session.getScriptTimeZone(), 'yyyy-MM-dd');
}

function _validateNextPlannedDateLimit_(dateStr) {
  if (!dateStr) return { ok: true };
  const value = String(dateStr || '').slice(0, 10);
  const target = new Date(value + 'T00:00:00');
  if (isNaN(target.getTime())) return { ok: false, message: 'Next planned date is invalid.' };
  const base = new Date(today() + 'T00:00:00');
  const max = new Date(base);
  max.setDate(max.getDate() + 15);
  if (target < base) return { ok: false, message: 'Next planned date cannot be in the past.' };
  if (target > max) return { ok: false, message: 'Next planned date must be within the next 15 days.' };
  return { ok: true };
}

function _followupRows(withCustomFields) {
  if (isAggregatePortal()) {
    return getAggregatedRows(SHEET_NAMES.FOLLOWUPS)
      .filter(_isFollowupTaskRow)
      .map(_normalizeFollowupRow);
  }
  // withCustomFields === false skips the custom-field value join + formula engine
  // (used by the bootstrap, where only master fields feed the sidebar/Today view).
  const base = withCustomFields === false
    ? getAllRows(SHEET_NAMES.FOLLOWUPS)
    : getRowsWithCustomFieldValues_('Followups', getAllRows(SHEET_NAMES.FOLLOWUPS));
  return base
    .filter(_isFollowupTaskRow)
    .map(_normalizeFollowupRow);
}

function _followupHistoryRows() {
  return isAggregatePortal()
    ? getAggregatedRows(SHEET_NAMES.FOLLOWUP_HISTORY)
    : (typeof _mergeCallHistory_ === 'function' ? _mergeCallHistory_(getAllRows(SHEET_NAMES.FOLLOWUP_HISTORY)) : getAllRows(SHEET_NAMES.FOLLOWUP_HISTORY));
}

function _leadActivityRows() {
  return isAggregatePortal()
    ? getAggregatedRows(SHEET_NAMES.LEAD_ACTIVITY_LOGS)
    : getAllRows(SHEET_NAMES.LEAD_ACTIVITY_LOGS);
}

function _normalizeFollowupRow(row) {
  const status = row['Status'] || (row['Outcome'] || row['Done Date'] ? 'Closed' : 'Open');
  const isClosed = String(status || '').toLowerCase() === 'closed';
  const nextPlanned = row['Next Follow-up Date'] || row['Next Planned Date'] || '';
  const planned = nextPlanned || (isClosed ? _plannedDate(row) : '');
  return {
    ...row,
    'Planned Date': planned,
    'Follow-up Date': row['Follow-up Date'] || planned,
    'Next Follow-up Date': nextPlanned,
    'Status': status
  };
}

function _isFollowupTaskRow(row) {
  return String(row && row['Follow-up Type'] || '').toLowerCase() !== 'stage change';
}

function _isOpenFollowup(row) {
  const status = String(row && row['Status'] || 'Open').toLowerCase();
  return status !== 'closed' && status !== 'archived';
}

function _plannedDate(row) {
  return row && (row['Planned Date'] || row['Next Follow-up Date'] || row['Follow-up Date'] || '');
}

function _sortFollowupsByCreated(a, b) {
  return _timeValue(b['Created At']) - _timeValue(a['Created At']);
}

function _timeValue(value) {
  const raw = String(value || '').trim();
  if (!raw) return 0;
  const normalized = raw.includes(' ') && !raw.includes('T') ? raw.replace(' ', 'T') : raw;
  const time = new Date(normalized).getTime();
  return Number.isNaN(time) ? 0 : time;
}

function insertLeadActivityLog_(leadId, actionType, oldValue, newValue, remark, userId) {
  ensureFollowupSheets_();
  const row = {
    'Log ID': generateUUID(),
    'Lead ID': leadId || '',
    'Action Type': actionType || 'Activity',
    'Old Value': oldValue || '',
    'New Value': newValue || '',
    'Remark': _leadActivityRemark_(actionType, newValue, remark),
    'Created By': userId || '',
    'Created At': now()
  };
  insertRow(SHEET_NAMES.LEAD_ACTIVITY_LOGS, row);
  _bumpStamp('activity_logs');
  return row;
}

function _leadActivityRemark_(actionType, newValue, remark) {
  const text = String(remark || '').trim();
  if (text) return text;
  if (String(actionType || '').toLowerCase().includes('stage')) {
    const stage = queryRows(SHEET_NAMES.STAGES, r => String(r['Stage ID']) === String(newValue))[0];
    return 'Stage updated to ' + (stage && stage['Stage Name'] || newValue || 'next stage');
  }
  return '';
}

function _migrateLegacyFollowupData_() {
  ensureFollowupSheets_();
  const followups = getAllRows(SHEET_NAMES.FOLLOWUPS);
  const existingLogs = getAllRows(SHEET_NAMES.LEAD_ACTIVITY_LOGS).reduce((m, r) => {
    m[r['Log ID']] = true;
    return m;
  }, {});
  // Earlier holds predate the task marker. Include all cycles, even after
  // reopening, so repeated setup never fabricates a second completion.
  const suspended = new Set();
  if (typeof HOLD_TABLE_ !== 'undefined' && getSpreadsheet(HOLD_TABLE_).getSheetByName(HOLD_TABLE_)) {
    getAllRows(HOLD_TABLE_).forEach(h => {
      JSON.parse(h.Tasks || '[]').forEach(t => suspended.add(t['Follow-up ID']));
    });
  }
  const existingHistory = getAllRows(SHEET_NAMES.FOLLOWUP_HISTORY).reduce((m, r) => {
    m[r['History ID']] = true;
    return m;
  }, {});
  let logsInserted = 0;
  let historyInserted = 0;

  followups.forEach(row => {
    const id = row['Follow-up ID'];
    if (!id) return;
    if (String(row['Follow-up Type'] || '').toLowerCase() === 'stage change') {
      const logId = 'LEGACY-' + id;
      if (!existingLogs[logId]) {
        insertRow(SHEET_NAMES.LEAD_ACTIVITY_LOGS, {
          'Log ID': logId,
          'Lead ID': row['Lead ID'] || '',
          'Action Type': 'Stage Change',
          'Old Value': '',
          'New Value': row['Updated Stage ID'] || '',
          'Remark': row['Discussion'] || '',
          'Created By': row['Created By'] || '',
          'Created At': row['Created At'] || row['Follow-up Date'] || now()
        });
        logsInserted++;
      }
      return;
    }

    const status = String(row['Status'] || '').toLowerCase();
    if (row['Hold ID'] || suspended.has(id)) return;
    const looksClosed = status === 'closed' || row['Outcome'] || row['Done Date'];
    if (!looksClosed) return;
    const historyId = 'LEGACY-' + id;
    if (existingHistory[historyId]) return;
    insertRow(SHEET_NAMES.FOLLOWUP_HISTORY, {
      'History ID': historyId,
      'Follow-up ID': id,
      'Lead ID': row['Lead ID'] || '',
      'Planned Date': _plannedDate(row),
      'Done Date': row['Done Date'] || row['Follow-up Date'] || row['Created At'] || '',
      'Done By': row['Done By'] || row['Created By'] || '',
      'Follow-up Type': row['Follow-up Type'] || '',
      'Remark': row['Discussion'] || '',
      'Outcome': row['Outcome'] || '',
      'Next Planned Date': row['Next Follow-up Date'] || '',
      'Status After': 'Closed',
      'Stage ID': row['Stage ID'] || '',
      'Updated Stage ID': row['Updated Stage ID'] || '',
      'Created At': row['Updated At'] || row['Created At'] || now()
    });
    historyInserted++;
  });

  if (logsInserted) _bumpStamp('activity_logs');
  if (historyInserted) _bumpStamp('followup_history');
}
