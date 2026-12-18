// Each hold has one immutable identity. A transfer is published by the source
// in the same commit that freezes the lead. The receiving portal records its
// claim together with the new lead. No second workbook write can go missing.
const HOLD_TABLE_ = '_LEAD_HOLDS';
const HOLD_COLUMNS_ = ['Hold ID','Lead ID','State','Held At','Held By','Owner','Stage','Reason','Remarks',
  'Previous Due','Tasks','Contact','Destination','Transferred At','Transferred By','Transfer Note',
  'Origin','Reopened At','Reopened By','New Owner','Resume Note','Stage ID','Trail','Decision By','Decision At','Decision Note'];
const HOLD_PORTALS_ = [
  {
    "key": "cs-portal",
    "name": "CS Portal",
    "book": "1FbrQ-IPnWuxtZBbdSWHVlDF2ri4WHUdV_P6gIm_FR38"
  },
  {
    "key": "dead-portal",
    "name": "Dormant Portal",
    "book": "19nD4wIW8O3uwlsEMkErBWqiKJLh94nBJfudtJu0AErk"
  },
  {
    "key": "lq-lamination",
    "name": "LQ Lamination Portal",
    "book": "1EKUMWJ_zyoPQ9tbV-PGySMFBm-jsbx6NWO9x6R6slK8"
  },
  {
    "key": "lq-portal",
    "name": "LQ Portal",
    "book": "1LeALluP02bd37clVesulu1JY7HeJjVNA4J067-QUM5w"
  },
  {
    "key": "nbd-client1",
    "name": "NBD Portal",
    "book": "1X3ltwu9Etf9FjG2gxoCSHfw8sEDQcvXtWJTugEcUz8U"
  },
  {
    "key": "nbd-lamination",
    "name": "NBD Lamination Portal",
    "book": "1_INBusaKi3TdGe-1MjlOdnTL-XdRdhWnBxwE5_3HBpw"
  }
];

function holdPortal_(key) {
  const portal = HOLD_PORTALS_.find(p => key ? p.key === key : p.book === SPREADSHEET_ID);
  if (!portal) throw new Error('Invalid portal.');
  return portal;
}

function holdAuth_() {
  const user = _requireModule('HoldLeads');
  if (!['ADMIN','MANAGER','SALES'].includes(user.role)) throw new Error('Permission denied.');
  return user;
}

function holdCanReceive_(row) {
  const role = normalizeStaffPermission(row.Permission || row.Role);
  if (role === 'ADMIN') return true;
  if (!['MANAGER','SALES','USER'].includes(role)) return false;
  return getEffectiveUserModules(row,role).includes('Followups');
}

function holdUsers_() {
  const settings = getPortalSettings_();
  return getUsersWithPortalAccess_(currentPortalKey_()).filter(row =>
    isActiveUserValue(row['Is Active']) && _userMatchesDepartmentSettings_(row, settings) &&
    holdCanReceive_(row))
    .map(row => ({id:String(getStaffUserId(row, row['Email Address']) || ''), name:String(row.Name || row['Email Address'] || '')}))
    .filter(u => u.id);
}

function holdCheck_(ok, message) {
  if (!ok) {
    const error = new Error(message);
    error.holdValidation = true;
    throw error;
  }
}

function holdRead_(portal, table, optional) {
  if (portal.book === SPREADSHEET_ID && syncTxHandles_(table)) return syncTxRows_(table);
  const book = portal.book === SPREADSHEET_ID ? getSpreadsheet(table) : SpreadsheetApp.openById(portal.book);
  const sheet = book.getSheetByName(table);
  if (!sheet && optional) return [];
  if (!sheet) throw new Error('Required sheet not found: ' + table);
  const [headers, ...rows] = sheet.getDataRange().getValues();
  const keys = validateSheetHeaders_(table, headers || []);
  return rows.map(row => rowObjectFromHeaders_(keys, row, true, table));
}

function holdContact_(lead) {
  const keys = ['Company Name','Contact Person','Phone','Alternate No','WhatsApp No','Email','City',
    'State','Address','GST No','Category','Client Description','Source','Product Interest','Priority','Last Follow-up Date'];
  return Object.fromEntries(keys.map(k => [k, lead[k] || '']));
}

function holdEntry_(h, portal, incoming) {
  const contact = JSON.parse(h.Contact);
  return {
    id:h['Hold ID'], source:portal.key, portal:portal.name, incoming,
    state:incoming ? 'Hold' : h.State, destination:h.Destination ? holdPortal_(h.Destination).name : '',
    company:contact['Company Name'], person:contact['Contact Person'], phone:contact.Phone,
    owner:h.Owner, stage:h.Stage, at:h['Held At'], by:h['Held By'], reason:h.Reason,
    notes:h.Remarks, due:h['Previous Due'], transferNote:h['Transfer Note'], transferred:h['Transferred At']
  };
}

// Some workbooks already offered Hold in the status dropdown. Surface those
// records without changing data on read. Only adopt open tasks on first action.
function holdLocal_(portal) {
  const records = holdRead_(portal, HOLD_TABLE_, true);
  const current = new Set(records.filter(h => h.State === 'Hold').map(h => h['Lead ID']));
  const legacy = holdSelect_(portal, SHEET_NAMES.LEADS,['Lead Status'],l=>/^hold$/i.test(String(l['Lead Status']).trim())).filter(l =>
    /^hold$/i.test(String(l['Lead Status']).trim()) && !_isArchivedLead_(l) && !current.has(l['Lead ID']));
  if (!legacy.length) return records;
  const stages = getAllStages();
  return records.concat(legacy.map(l => ({
    'Hold ID':'legacy-' + l['Lead ID'], 'Lead ID':l['Lead ID'], State:'Hold', legacy:true,
    Owner:l['Assigned To'], Stage:(stages.find(s => s['Stage ID'] === l['Stage ID']) || {})['Stage Name'] || '',
    Reason:'Previous hold', 'Held At':l['Updated At'] || l['Created At'], 'Previous Due':l['Next Follow-up Date'],
    Tasks:'[]', Contact:JSON.stringify(holdContact_(l))
  })));
}

function apiGetHoldLeads(token, known) {
  _currentApiToken_ = token || '';
  return apiGuard_('apiGetHoldLeads', () => {
    const user = holdAuth_(), manage = user.role !== 'SALES', here = holdPortal_();
    const records = holdLocal_(here);
    const claimed = new Set(records.map(h => h['Hold ID']));
    const visible = _scopeAssignedRows(records.filter(h => ['Hold','Transferred'].includes(h.State))
      .map(h => ({...h,'Assigned To':h.Owner})), user);
    const rows = visible.map(h => holdEntry_(h, here, false));
    const others = HOLD_PORTALS_.filter(p => p.key !== here.key), unavailable = [];
    if (manage) others.forEach(portal => {
      const outgoing=rows.filter(r=>r.state==='Transferred' && r.destination===portal.name);
      try {
        const peer=holdPeer_(portal,here,claimed,new Set(outgoing.map(r=>r.id)));
        peer.incoming.forEach(h=>rows.push(holdEntry_(h,portal,true)));
        outgoing.forEach(r=>{
          const state=peer.decisions.get(r.id);
          r.delivery=state==='Reopened'?'Assigned':state==='Returned'?'Returned':'Pending assignment';
          if (!state && holdCancelled_(portal,r.id)) r.delivery='Cancelled';
        });
      } catch (error) {
        outgoing.forEach(r=>r.delivery='Unavailable');
        unavailable.push(portal.name);
        logServerError_(error, {api:'apiGetHoldLeads', source:portal.key});
      }
    });
    const summary={manage,unavailable,today:today(),users:manage ? holdUsers_() : [],
      portals:manage ? others.map(({key,name}) => ({key,name})) : []};
    // Reauthorize every read. The client can only omit rows from the response,
    // never introduce IDs into the set of records it is permitted to see.
    const previous=new Set(Array.isArray(known) ? known.slice(0,10000) : []);
    const manifest=[], changed=[];
    rows.forEach(row=>{
      const revision=leadCacheDigest_(row);
      manifest.push(revision);
      if (!previous.has(revision)) changed.push({...row,revision});
    });
    return respond({...summary,manifest,rows:changed});
  });
}

function holdFind_(request, user) {
  const here = holdPortal_(), portal = holdPortal_(request.source);
  const incoming = here.key !== portal.key;
  if (incoming && user.role === 'SALES') throw new Error('Permission denied.');
  const local = String(request.id).startsWith('legacy-') ? holdLocal_(here) : holdRead_(here, HOLD_TABLE_, true);
  const records = incoming ? holdSelect_(portal,HOLD_TABLE_,['Hold ID'],r=>r['Hold ID']===request.id) : local;
  if (incoming) {
    holdCheck_(!local.some(r=>r['Hold ID']===request.id) &&
      records.some(r=>r.State==='Transferred' && r.Destination===here.key) && !holdCancelled_(here,request.id),
      'Cannot act on an old transfer. Refresh Hold Leads.');
  }
  const h = records.find(row => row['Hold ID'] === request.id && ['Hold','Transferred'].includes(row.State));
  holdCheck_(h, 'Cannot act on an old hold. Refresh Hold Leads.');
  if (!incoming && !_canReadAssignedRow({'Assigned To':h.Owner}, user)) throw new Error('Permission denied.');
  return {portal, incoming, h};
}

function holdHistory_(portal, id) {
  const linked = name => holdSelect_(portal,name,['Lead ID'],row=>row['Lead ID']===id);
  return linked(SHEET_NAMES.FOLLOWUP_HISTORY).map(r => ({
    time:r['Done Date'] || r['Created At'], actor:r['Done By'], action:r.Outcome || r['Follow-up Type'] || 'Follow-up', note:r.Remark
  })).concat(linked(SHEET_NAMES.LEAD_ACTIVITY_LOGS).map(r => ({
    time:r['Created At'], actor:r['Created By'], action:r['Action Type'], note:r.Remark
  }))).sort((a,b) => String(b.time).localeCompare(String(a.time)));
}

function apiGetHoldDetail(token, request) {
  _currentApiToken_ = token || '';
  return apiGuard_('apiGetHoldDetail', () => {
    const {portal,h} = holdFind_(request, holdAuth_());
    return respond({contact:holdContact_(JSON.parse(h.Contact)), history:holdHistory_(portal,h['Lead ID']),
      tasks:JSON.parse(h.Tasks).map(t => ({date:t['Planned Date'], type:t['Follow-up Type'], note:t.Discussion}))});
  });
}

function holdStart_(request, user, note, adopt) {
  const id = request.recordKey, lead = syncTxRow_(SHEET_NAMES.LEADS, 'Lead ID', id);
  if (!lead || !_canReadAssignedRow(lead,user) || (adopt ? user.role === 'SALES' : !_canWriteLead(lead,user))) throw new Error('Permission denied.');
  const stage = getAllStages().find(s => s['Stage ID'] === lead['Stage ID']);
  holdCheck_(stage && !_leadStageIsFinal_(stage) && !_leadStatusForStage(stage) && !_isArchivedLead_(lead) && !_isLeadPushedToNbd_(lead) &&
    (adopt ? /^hold$/i.test(lead['Lead Status']) : String(lead['Lead Status'] || 'Open') === 'Open'), 'Cannot hold an inactive or closed lead.');
  holdCheck_(request.owner === lead['Assigned To'] && request.stage === lead['Stage ID'] &&
    (!request.updated || request.updated === lead['Updated At']), 'Cannot save a changed lead. Refresh and review it first.');
  const reason = String(request.reason || '').trim();
  holdCheck_(reason && reason.length <= 160, 'A hold reason is required (maximum 160 characters).');
  const tasks = syncTxRows_(SHEET_NAMES.FOLLOWUPS).filter(t => t['Lead ID'] === id && _isFollowupTaskRow(t) && String(_normalizeFollowupRow(t).Status).trim().toLowerCase() === 'open');
  const ts = now(), holdId = generateUUID();
  const savedTasks = JSON.stringify(tasks.map(pickFollowupMasterFields_));
  const contact = JSON.stringify(holdContact_(lead));
  holdCheck_(savedTasks.length <= 50000 && contact.length <= 50000, 'Cannot hold this lead because its notes exceed the workbook cell limit.');
  tasks.forEach(t => {
    holdCheck_(t['Follow-up ID'], 'A follow-up ID is required on each open task.');
    syncTxUpdate_(SHEET_NAMES.FOLLOWUPS, 'Follow-up ID', t['Follow-up ID'], {
      Status:'Closed', 'Hold ID':holdId, 'Next Follow-up Date':'', 'Updated At':ts
    });
  });
  syncTxUpdate_(SHEET_NAMES.LEADS, 'Lead ID', id, {'Lead Status':'Hold','Next Follow-up Date':'','Updated At':ts});
  syncTxInsert_(HOLD_TABLE_, {
    'Hold ID':holdId, 'Lead ID':id, State:'Hold', 'Held At':ts, 'Held By':user.id, Owner:lead['Assigned To'],
    Stage:stage['Stage Name'], 'Stage ID':lead['Stage ID'], Trail:holdTrail_(id), Reason:reason, Remarks:note, 'Previous Due':lead['Next Follow-up Date'] || (tasks[0] || {})['Planned Date'] || '',
    Tasks:savedTasks, Contact:contact
  });
  pushFsrLeadById_(id,'client.updated');
  insertLeadActivityLog_(id,'Lead on hold','Open','Hold',[reason,note].filter(Boolean).join(' — '),user.id);
  return {id:holdId, closed:tasks.length};
}

function holdDuplicate_(target, contact, rows) {
  const company = _leadNormText_(contact['Company Name']), email = _leadNormEmail_(contact.Email);
  const phones = new Set(leadPhoneNumbers_(contact).map(leadPhoneKey_).filter(Boolean));
  const duplicate = rows.some(row => {
    if (company && company === _leadNormText_(row['Company Name'])) return true;
    if (target.key === 'cs-portal') return false;
    return (email && email === _leadNormEmail_(row.Email)) ||
      leadPhoneNumbers_(row).some(n => phones.has(leadPhoneKey_(n)));
  });
  holdCheck_(!duplicate, 'Cannot transfer a duplicate client. A match exists or is waiting for assignment in ' + target.name + '.');
}

function holdPush_(h, targetKey, user, note) {
  const target = holdPortal_(targetKey), here = holdPortal_();
  holdCheck_(target.key !== here.key, 'Use Assign & Reopen for this portal.');
  const contact=JSON.parse(h.Contact);
  const leads=holdRead_(target,SHEET_NAMES.LEADS);
  const receipts=holdRead_(target,HOLD_TABLE_,true);
  if (!h.Trail) h.Trail=holdTrail_(h['Lead ID']);
  const returning=holdReturnMatch_(h,target,leads,receipts);
  holdDuplicate_(target,contact,leads.filter(row=>!returning || row!==returning.original));
  const claimed=new Set(receipts.map(r=>r['Hold ID']));
  for (const p of HOLD_PORTALS_) {
    if (p.key===target.key) continue;
    let queued;
    try {
      queued=holdPeer_(p,target,claimed,new Set()).incoming;
    } catch (error) {
      if (p.key===here.key) throw error;
      // A peer outage cannot block this route. The recipient performs the
      // definitive duplicate check inside its own assignment transaction.
      logServerError_(error,{api:'apiUpdateHoldLead',source:p.key});
      continue;
    }
    holdDuplicate_(target,contact,queued.map(row=>JSON.parse(row.Contact)));
  }
  const ts = now(), id = h['Lead ID'];
  syncTxUpdate_(SHEET_NAMES.LEADS, 'Lead ID', id, {'Lead Status':'Transferred','Updated At':ts});
  syncTxUpdate_(HOLD_TABLE_, 'Hold ID', h['Hold ID'], {
    State:'Transferred', Trail:h.Trail, Destination:target.key, 'Transferred At':ts, 'Transferred By':user.id, 'Transfer Note':note
  });
  pushFsrLeadById_(id,'client.updated');
  insertLeadActivityLog_(id,'Lead transferred','Hold',target.name,'Transferred to ' + target.name + (note ? ' — ' + note : ''),user.id);
  return {destination:target.name};
}

function holdImport_(portal,h,patch,user) {
  const here=holdPortal_(),contact=holdContact_(JSON.parse(h.Contact));
  const leads=syncTxRows_(SHEET_NAMES.LEADS);
  const returning=holdReturnMatch_(h,here,leads,syncTxRows_(HOLD_TABLE_));
  holdDuplicate_(here,contact,leads.filter(l=>!returning || l!==returning.original));
  const stages=getActiveStages().filter(s=>!_leadStageIsFinal_(s) && !_leadStatusForStage(s));
  const stage=(returning && stages.find(s=>s['Stage ID']===returning.original['Stage ID'])) ||
    stages.find(s=>_leadNormText_(s['Stage Name'])===_leadNormText_(h.Stage)) || stages[0];
  holdCheck_(stage,'An active non-final stage is required.');
  const ts=now(), id=returning ? returning.original['Lead ID'] : generateUUID();
  if (returning) {
    if (!_canReadAssignedRow(returning.original,user)) throw new Error('Permission denied.');
    syncTxUpdate_(HOLD_TABLE_,'Hold ID',returning.sent['Hold ID'],{State:'Repatriated'});
    syncTxUpdate_(SHEET_NAMES.LEADS,'Lead ID',id,{...contact,...patch,'Stage ID':stage['Stage ID'],'Stage Updated At':ts});
  } else {
    syncTxInsert_(SHEET_NAMES.LEADS,{...contact,...patch,'Lead ID':id,'Source Portal':portal.name,
      'Source Lead ID':h['Lead ID'],'Stage ID':stage['Stage ID'],'Stage Updated At':ts,'Created At':ts});
  }
  // Calls count in their original workbook. Forward only new context on return.
  const trail=JSON.parse(h.Trail || '{}');
  trail[portal.key]={id:h['Lead ID'],send:h['Hold ID'],to:here.key};
  const history=holdHistory_(portal,h['Lead ID']);
  for (const item of history) {
    if (returning && (String(item.action).includes(here.name+' · ') ||
      String(item.time)<String(returning.sent['Transferred At']).slice(0,10))) continue;
    syncTxInsert_(SHEET_NAMES.LEAD_ACTIVITY_LOGS, {
      'Log ID':generateUUID(), 'Lead ID':id, 'Action Type':portal.name + ' · ' + item.action,
      Remark:item.note || item.action, 'Created By':item.actor, 'Created At':item.time || ts
    });
  }
  return {id,stageId:stage['Stage ID'],trail:JSON.stringify(trail),returning:!!returning};
}

function holdResume_(request, user, note, record, localLead) {
  const {h, incoming, portal} = record;
  const assignee = holdUsers_().find(u => u.id === request.assignee);
  holdCheck_(assignee, 'An active user from this portal is required.');
  _assertLeadAssignedUserAllowed_(assignee.id);
  // A cached list or dialog may predate midnight. Local reassignment always
  // uses the portal's calendar day at commit, regardless of the client date.
  const date = incoming && request.date ? request.date : today();
  const valid = _validateNextPlannedDateLimit_(date);
  holdCheck_(/^\d{4}-\d{2}-\d{2}$/.test(date) && Number.isFinite(Date.parse(date)) &&
    new Date(date).toISOString().slice(0,10) === date && valid.ok, valid.message || 'Invalid follow-up date.');
  const ts=now(), taskIds=new Map();
  const patch = {'Lead Status':'Open','Assigned To':assignee.id,'Next Follow-up Date':date,'Updated At':ts};
  let stageId,id=h['Lead ID'],imported;
  if (incoming) {
    SYNC_TX_.holdDecision=holdFence_(holdPortal_(),h['Hold ID'],'assign');
    imported=holdImport_(portal,h,patch,user);
    id=imported.id;
    stageId=imported.stageId;
  } else {
    stageId = h['Stage ID'] || localLead['Stage ID'];
    holdCheck_(stageId === localLead['Stage ID'], 'Cannot reopen a lead whose stage changed while on hold. Restore its original stage first.');
    holdCheck_(getAllStages().some(s => s['Stage ID'] === stageId && !_leadStageIsFinal_(s) && !_leadStatusForStage(s)), 'Cannot reopen into the original stage. Check the stage settings.');
    syncTxUpdate_(SHEET_NAMES.LEADS, 'Lead ID', id, patch);
  }
  const owned = syncTxRows_(SHEET_NAMES.FOLLOWUPS).filter(row => row['Lead ID'] === id);
  holdCheck_(!owned.some(t => _isFollowupTaskRow(t) && _isOpenFollowup(_normalizeFollowupRow(t))), 'Cannot reopen over an existing open follow-up. Refresh and review.');
  const tasks = JSON.parse(h.Tasks);
  let reopened = 0;
  const dates = {Status:'Open','Hold ID':h['Hold ID'],'Planned Date':date,'Follow-up Date':date,'Next Follow-up Date':date,'Updated At':ts};
  for (const task of tasks) {
    if (incoming) {
      const taskId=generateUUID();
      taskIds.set(task['Follow-up ID'],taskId);
      syncTxInsert_(SHEET_NAMES.FOLLOWUPS, {...pickFollowupMasterFields_(task), ...dates,
        'Follow-up ID':taskId,'Lead ID':id,'Stage ID':stageId,'Updated Stage ID':'','Created By':assignee.id,'Created At':ts});
    } else {
      const row = owned.find(r => r['Follow-up ID'] === task['Follow-up ID']);
      if (!row) {
        const taskId = task['Follow-up ID'];
        holdCheck_(taskId && !syncTxRow_(SHEET_NAMES.FOLLOWUPS,'Follow-up ID',taskId), 'Cannot restore a follow-up with a conflicting ID.');
        syncTxInsert_(SHEET_NAMES.FOLLOWUPS,{...pickFollowupMasterFields_(task),...dates,'Lead ID':id});
        reopened++;
        continue;
      }
      holdCheck_(row.Status === 'Closed' && (!row['Hold ID'] || row['Hold ID'] === h['Hold ID']) && row['Updated At'] === h['Held At'], 'Cannot reopen a changed follow-up. Review it first.');
      syncTxUpdate_(SHEET_NAMES.FOLLOWUPS, 'Follow-up ID', row['Follow-up ID'], dates);
    }
    reopened++;
  }
  if (!reopened) {
    syncTxInsert_(SHEET_NAMES.FOLLOWUPS, {...dates,'Follow-up ID':generateUUID(),'Lead ID':id,'Stage ID':stageId,
      'Follow-up Type':'Call','Created At':ts,'Created By':assignee.id,'Discussion':note});
  }
  const receipt = {State:'Reopened','Reopened At':ts,'Reopened By':user.id,'New Owner':assignee.id,'Resume Note':note};
  let unmapped=0;
  if (incoming) {
    unmapped=holdCopyFields_(portal,id,h['Lead ID'],taskIds,stageId,user.id,h['Stage ID']);
    syncTxInsert_(HOLD_TABLE_,{...h,...receipt,'Lead ID':id,Origin:portal.key,Trail:imported.trail});
  } else syncTxUpdate_(HOLD_TABLE_, 'Hold ID', h['Hold ID'], receipt);
  pushFsrLeadById_(id,incoming && !imported.returning ? 'client.created':'client.updated');
  insertLeadActivityLog_(id,'Assigned & reopened',h.Owner,assignee.id,
    'Assigned to ' + assignee.name + ' · Follow-up ' + date + (note ? ' — ' + note : ''),user.id);
  return {leadId:id,reopened,created:!reopened,unmapped};
}

function apiUpdateHoldLead(token, request) {
  _currentApiToken_ = token || '';
  return apiGuard_('apiUpdateHoldLead', () => {
    const user = holdAuth_();
    if (!request || !['hold','assign','push','cancel','return'].includes(request.action) ||
      !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(request.operation)) return respond(null,'Invalid hold request.');
    if (request.action !== 'hold' && user.role === 'SALES') throw new Error('Permission denied.');
    const note = String(request.note || '').trim();
    if (note.length > 2000) return respond(null,'Maximum remark length is 2,000 characters.');
    if (!getSpreadsheet(SYNC_RECEIPTS_).getSheetByName(SYNC_RECEIPTS_)) safeInitHeaders(SYNC_RECEIPTS_,SYNC_RECEIPT_HEADERS_);
    const result = syncAtomicWrite_(user, {id:request.operation, action:'apiUpdateHoldLead', args:[request]}, () => {
      try {
        syncTxInit_(HOLD_TABLE_,HOLD_COLUMNS_);
        syncTxInit_(SHEET_NAMES.LEADS,LEAD_MASTER_FIELDS);
        ensureFollowupSheets_();
        syncTxInit_(SHEET_NAMES.FOLLOWUPS,['Hold ID']);
        let output;
        if (request.action === 'hold') {
          output = holdStart_(request,user,note);
        } else {
          const record = holdFind_(request,user), {incoming} = record;
          let h = record.h;
          const lead = incoming ? null : syncTxRow_(SHEET_NAMES.LEADS, 'Lead ID', h['Lead ID']);
          if (h.legacy && lead) {
            const adopted = holdStart_({recordKey:h['Lead ID'],owner:h.Owner,stage:lead['Stage ID'],reason:h.Reason},user,'',true);
            record.h = h = syncTxRow_(HOLD_TABLE_,'Hold ID',adopted.id);
          }
          const cancel=request.action==='cancel';
          holdCheck_(incoming || (h.State===(cancel?'Transferred':'Hold') && lead &&
            String(lead['Lead Status']).trim().toLowerCase()===h.State.toLowerCase() &&
            lead['Assigned To']===h.Owner && !_isArchivedLead_(lead) && _canReadAssignedRow(lead,user)),
            'Cannot update a changed or transferred lead. Refresh Hold Leads.');
          holdCheck_(!incoming || ['assign','return'].includes(request.action),'Cannot redirect an incoming transfer.');
          if (cancel) output=holdRecover_(h,user,note);
          else if (request.action==='return') output=holdReject_(record,user,note);
          else output = request.action === 'push' ? holdPush_(h,request.target,user,note) : holdResume_(request,user,note,record,lead);
        }
        ['leads','followups','activity_logs'].forEach(key => _bumpStamp(key));
        return respond(output);
      } catch (error) {
        if (error.holdValidation) return respond(null,error.message);
        throw error;
      }
    });
    return result.state === 'committed' ? respond(result.result) : respond(null,result.message || 'Please retry.',result.code);
  });
}
