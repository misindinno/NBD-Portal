// The recipient's workbook serializes assignment, rejection and cancellation.
// A named range ID is unique within one workbook, including delayed/retried
// Sheets batches. A committed decision is permanent for this one hold cycle.
function holdBook_(portal) {
  return portal.book === SPREADSHEET_ID ? getSpreadsheet(HOLD_TABLE_) : SpreadsheetApp.openById(portal.book);
}

function holdFence_(portal, id, decision) {
  const key = leadCacheDigest_(id);
  const sheet = holdBook_(portal).getSheetByName(SHEET_NAMES.LEADS);
  return {addNamedRange:{namedRange:{
    namedRangeId:'hold_decision_' + key, name:'hold_' + decision + '_' + key,
    range:{sheetId:sheet.getSheetId(),startRowIndex:0,endRowIndex:1,startColumnIndex:0,endColumnIndex:1}
  }}};
}

function holdCancelled_(portal, id) {
  return !!holdBook_(portal).getRangeByName('hold_cancel_' + leadCacheDigest_(id));
}

// Read only the lookup columns, then fetch contiguous matching rows. Always
// re-check full rows in case a sheet was sorted between reads.
function holdSelect_(portal, table, columns, match) {
  if (portal.book === SPREADSHEET_ID && syncTxHandles_(table)) return syncTxRows_(table).filter(match);
  const sheet = holdBook_(portal).getSheetByName(table);
  if (!sheet && table !== SHEET_NAMES.LEADS) return [];
  if (!sheet) throw new Error('Required sheet not found: ' + table);
  const n = sheet.getLastRow()-1;
  if (n < 1) return [];
  const width = sheet.getLastColumn();
  const headers = validateSheetHeaders_(table,sheet.getRange(1,1,1,width).getValues()[0]);
  const keys = Array.from({length:n},()=>({}));
  for (const key of columns) {
    const column = headers.indexOf(key);
    if (column < 0) throw new Error('Missing required header: ' + key);
    sheet.getRange(2,column+1,n,1).getValues().forEach(([v],i) => keys[i][key]=v);
  }
  const selected = [];
  for (let i=0;i<n;) {
    if (!match(keys[i])) { i++; continue; }
    const start=i++;
    while (i<n && match(keys[i])) i++;
    sheet.getRange(start+2,1,i-start,width).getValues().forEach(values=>{
      const row=rowObjectFromHeaders_(headers,values,true,table);
      if (match(row)) selected.push(row);
    });
  }
  return selected;
}

function holdPeer_(portal, here, claimed, outbound) {
  // Read a compact routing index. Never download every client's tasks or
  // contact details from the other portals during a list refresh.
  const sheet = holdBook_(portal).getSheetByName(HOLD_TABLE_);
  const decisions = new Map(), incoming=[];
  if (sheet && sheet.getLastRow()>1) {
    const n=sheet.getLastRow()-1;
    const head=sheet.getRange(1,1,1,sheet.getLastColumn()).getValues()[0];
    const headers=validateSheetHeaders_(HOLD_TABLE_,head);
    const column=key=>{
      const index=headers.indexOf(key);
      if (index<0) throw new Error('Missing routing header: '+key);
      return sheet.getRange(2,index+1,n,1).getValues();
    };
    // One read for routing columns, never transfer contact/task payloads.
    let routing;
    if (typeof _sheetsApiAvailable_==='function' && _sheetsApiAvailable_()) {
      try {
        const ranges=['Hold ID','State','Destination'].map(key=>{
          const col=_columnLetter_(headers.indexOf(key)+1);
          if (!col) throw Error('Missing routing header');
          return _a1Sheet_(HOLD_TABLE_)+'!'+col+'2:'+col+(n+1);
        });
        const data=Sheets.Spreadsheets.Values.batchGet(portal.book,{ranges}).valueRanges;
        if (data?.length===3) routing=data.map(r=>Array.from({length:n},(_,i)=>r.values?.[i] || ['']));
      } catch (_) { /* Older peers use column reads. */ }
    }
    const [ids,states,targets]=routing || [column('Hold ID'),column('State'),column('Destination')];
    const pending=new Set();
    ids.forEach(([id],i)=>{
      const state=states[i][0];
      if (outbound.has(id) && ['Reopened','Returned'].includes(state)) decisions.set(id,state);
      if (state==='Transferred' && targets[i][0]===here.key && !claimed.has(id)) pending.add(id);
    });
    if (pending.size) {
      holdSelect_(portal,HOLD_TABLE_,['Hold ID'],h=>pending.has(h['Hold ID'])).forEach(h=>{
        if (h.State==='Transferred' && h.Destination===here.key && !holdCancelled_(here,h['Hold ID'])) incoming.push(h);
      });
    }
  }
  return {incoming,decisions};
}

function holdTrail_(leadId) {
  const last=syncTxRows_(HOLD_TABLE_).reverse().find(h=>h['Lead ID']===leadId &&
    (h.Trail || (h.State==='Reopened' && h.Origin)));
  if (!last || last.Trail) return last ? last.Trail : '{}';
  // Legacy inbound receipts identify the immediate sender. The receiving
  // portal must still verify the exact ID and outbound record on return.
  const lead=syncTxRow_(SHEET_NAMES.LEADS,'Lead ID',leadId);
  if (!lead || !lead['Source Lead ID'] || lead['Source Portal']!==holdPortal_(last.Origin).name) return '{}';
  return JSON.stringify({[last.Origin]:{id:lead['Source Lead ID'],send:last['Hold ID'],to:holdPortal_().key}});
}

function holdReturnMatch_(h, target, leads, records) {
  const trail = JSON.parse(h.Trail || '{}');
  const previous = trail[target.key];
  if (!previous) return null;
  const sent = records.find(r => r['Hold ID'] === previous.send && r.State === 'Transferred' &&
    r['Lead ID'] === previous.id && r.Destination === previous.to);
  const original = leads.find(l=>l['Lead ID']===previous.id);
  if (!sent || !original || original['Lead Status']!=='Transferred' || _isArchivedLead_(original)) return null;
  return {original,sent};
}

function holdReject_(record, user, note) {
  const {portal,h,incoming}=record;
  holdCheck_(incoming && note,'A reason is required to return an incoming transfer.');
  SYNC_TX_.holdDecision=holdFence_(holdPortal_(),h['Hold ID'],'return');
  syncTxInsert_(HOLD_TABLE_,{'Hold ID':h['Hold ID'],Origin:portal.key,State:'Returned',
    'Decision By':user.id,'Decision At':now(),'Decision Note':note});
  return {returned:true};
}

function holdRecover_(h, user, note) {
  const id=h['Hold ID'], target=holdPortal_(h.Destination);
  const decision=holdSelect_(target,HOLD_TABLE_,['Hold ID'],r=>r['Hold ID']===id)[0];
  holdCheck_(!decision || decision.State==='Returned','Cannot cancel a transfer that was already assigned.');
  if (!decision && !holdCancelled_(target,id)) {
    // Reserve cancellation first. If the local commit fails or times out,
    // retrying recovers the same lead and cannot permit a remote assignment.
    try {
      Sheets.Spreadsheets.batchUpdate({requests:[holdFence_(target,id,'cancel')]},target.book);
    } catch (e) {
      if (!holdCancelled_(target,id)) throw new Error('Cannot confirm cancellation. Refresh and retry.');
    }
  }
  const state=decision ? 'Returned':'Cancelled', ts=now(), next=generateUUID();
  const reason=[decision && decision['Decision Note'],note].filter(Boolean).join(' — ');
  syncTxUpdate_(HOLD_TABLE_,'Hold ID',id,{State:state,'Decision At':ts,'Decision By':user.id,'Decision Note':reason});
  syncTxInsert_(HOLD_TABLE_,{...h,'Hold ID':next,State:'Hold',Destination:'','Transferred At':'','Transferred By':'','Transfer Note':''});
  syncTxUpdate_(SHEET_NAMES.LEADS,'Lead ID',h['Lead ID'],{'Lead Status':'Hold','Updated At':ts});
  JSON.parse(h.Tasks).forEach(t=>{
    const task=syncTxRow_(SHEET_NAMES.FOLLOWUPS,'Follow-up ID',t['Follow-up ID']);
    if (task && task['Lead ID']===h['Lead ID'] && task['Hold ID']===id) {
      syncTxUpdate_(SHEET_NAMES.FOLLOWUPS,'Follow-up ID',t['Follow-up ID'],{'Hold ID':next});
    }
  });
  insertLeadActivityLog_(h['Lead ID'],'Transfer '+state.toLowerCase(),target.name,'Hold',reason || 'Restored to Hold Leads',user.id);
  pushFsrLeadById_(h['Lead ID'],'client.updated');
  return {recovered:true,id:next};
}


// Copy by configured column key rather than by portal-local field IDs. Preserve
// values without a compatible target as read-only context in the activity log.
function holdCopyFields_(portal, leadId, sourceLeadId, taskIds, stageId, actor, sourceStageId) {
  const defs=getAllRows(SHEET_NAMES.FIELD_CONFIG);
  const unmapped=[];
  const copy=(name,table,key,map)=>{
    if (!map.size) return;
    const values=holdSelect_(portal,table,[key],r=>map.has(r[key]));
    const fields=defs.filter(d=>(d['Sheet Name'] || 'Leads')===name && d['Field Type']!=='Formula');
    for (const row of values) {
      const raw=String(row['Column Key'] || ''), value=row['File URL'] || row['Field Value'];
      if (value==='' || value==null) continue;
      const matches=fields.filter(d=>d['Column Key'] && (raw===d['Column Key'] ||
        (sourceStageId && raw===d['Column Key']+'__'+sourceStageId && [true,'TRUE'].includes(d['Per Stage']))) &&
        (!d['Stage ID'] || d['Stage ID']===stageId) && (d['Field Type']==='File')===!!row['File URL']);
      const field=matches.length===1 && matches[0];
      const targetKey=field && _customEffectiveColumnKey_(field,stageId);
      const reserved=name==='Leads'?LEAD_MASTER_FIELDS:FOLLOWUP_MASTER_FIELDS;
      if (!field || !field['Field ID'] || !targetKey || reserved.includes(targetKey) ||
          /^(?:__proto__|constructor|prototype|Hold ID)$/i.test(targetKey)) {
        unmapped.push(name+' · '+(raw || row['Field ID'])+' — '+value);
        continue;
      }
      _upsertCustomValue_(name,map.get(row[key]),{...field,'Column Key':targetKey},value,actor);
    }
  };
  safeInitHeaders(SHEET_NAMES.LEAD_FIELD_VALUES,['Value ID','Lead ID','Field ID','Column Key','Field Value','File URL','Updated By','Updated At']);
  safeInitHeaders(SHEET_NAMES.FOLLOWUP_FIELD_VALUES,['Value ID','Follow-up ID','Field ID','Column Key','Field Value','File URL','Updated By','Updated At']);
  copy('Leads',SHEET_NAMES.LEAD_FIELD_VALUES,'Lead ID',new Map([[sourceLeadId,leadId]]));
  copy('Followups',SHEET_NAMES.FOLLOWUP_FIELD_VALUES,'Follow-up ID',taskIds);
  for (const text of unmapped) {
    for (let i=0;i<text.length;i+=45000) {
      insertLeadActivityLog_(leadId,'Imported fields · '+portal.name,'','',text.slice(i,i+45000),actor);
    }
  }
  return unmapped.length;
}
