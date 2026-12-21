'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const {randomUUID} = require('node:crypto');
const {read} = require('./helpers/lead-cache-fixture');
const {syncFixture} = require('./helpers/sync-fixture');

function setup() {
  const f = syncFixture(), {c} = f;
  const getLock = c.LockService.getScriptLock;
  c.LockService.getScriptLock = () => {
    const lock = getLock();
    return {
      tryLock(ms) { assert.equal(ms,0); return !f.state.busy && lock.tryLock(ms); },
      releaseLock: () => lock.releaseLock()
    };
  };
  c._validateNextPlannedDateLimit_ = c._validateLeadStageMove_ = c._validateCustomFieldValue = () => {
    throw Error('Unexpected form validation');
  };
  c.findRowIndexWithoutIndex_ = (name, key, id) => {
    const grid = f.tables.get(name).data;
    return grid.findIndex(row => row[grid[0].indexOf(key)] === id) + 1;
  };
  c.Sheets.Spreadsheets.batchUpdate = (batch, id) => {
    assert.equal(id, 'book');
    f.requests.push(batch);
    if (f.state.delay) { f.state.delay = false; f.state.pending = batch; throw Error('Lost response'); }
    f.apply(batch);
    if (f.state.after) { f.state.after = false; throw Error('Timed out after commit'); }
  };
  c._fsrWebhookConfig_ = () => ({url:'https://example.invalid',secret:'test'});
  f.submit = (data, id=randomUUID()) => c.apiSaveFollowupRemark('valid', 'F1', data, id);
  f.save = (...args) => {
    const response = f.submit(...args);
    assert.ok(response.success, response.error);
    return response.data;
  };
  return f;
}

test('contended commits never wait or acknowledge a missing entry',()=>{
  const f=setup(), id=randomUUID();
  f.state.busy=true;
  const busy=f.submit({Remark:'retry'},id);
  assert.equal(busy.success,false);
  assert.equal(busy.code,'REMARK_BUSY');
  assert.equal(f.requests.length,0);
  f.state.busy=false;
  f.save({Remark:'retry'},id);
  f.save({Remark:'retry'},id);
  assert.equal(f.rows('FOLLOWUP_HISTORY').length,1);
});

test('full follow-up actions save together without waiting for a lock or field validation, also on non-first rows', () => {
  const f = setup();
  for (const [table,key] of [['LEAD_MASTER','Lead ID'],['FOLLOWUPS','Follow-up ID']]) {
    const grid=f.tables.get(table).data;
    const other = grid[1].slice();
    other[grid[0].indexOf(key)] = 'other';
    grid.splice(1,0,other);
  }
  const stages=f.rows('PIPELINE_STAGES');
  f.add('PIPELINE_STAGES', f.tables.get('PIPELINE_STAGES').data[0], [...stages,{'Stage ID':'S3','Stage Name':'Order','Is Active':true}]);
  f.add('FIELD_CONFIG',['Field ID','Sheet Name','Column Key','Field Type','Stage ID','Is Required'],[
    {'Field ID':'x','Sheet Name':'Leads','Column Key':'colour','Field Type':'Text','Stage ID':'S3'},
    {'Field ID':'y','Sheet Name':'Leads','Column Key':'size','Field Type':'Text','Stage ID':'S3','Is Required':true}
  ]);
  const result=f.save({Remark:'=text',Issues:'Pricing','Contact Mode':'Not Picked','Was Productive':'Yes',
    'Updated Stage ID':'S3','Next Follow-up Date':'2027-03-01',colour:'blue'});
  assert.equal(result.history.Issues,'Pricing');
  assert.equal(f.requests.length,1);
  assert.equal(f.rows('FOLLOWUP_HISTORY')[0].Remark,'=text');
  assert.equal(f.rows('FOLLOWUP_HISTORY')[0]['Contact Mode'],'Not Picked');
  assert.equal(f.rows('FOLLOWUP_HISTORY')[0]['Was Productive'],'Yes');
  assert.equal(f.rows('LEAD_MASTER')[0]['Stage ID'],'S1');
  assert.equal(f.rows('LEAD_MASTER')[1]['Stage ID'],'S3');
  assert.equal(f.rows('LEAD_FIELD_VALUES')[0]['Field Value'],'blue');
  assert.equal(f.rows('FOLLOWUPS')[1]['Planned Date'],'2027-03-01');
  assert.equal(f.rows('IDX_FOLLOWUPS')[0]['Row Number'],3);
  assert.equal(f.rows('IDX_LEADS')[0]['Row Number'],3);
  assert.equal(f.rows('LEAD_ACTIVITY_LOGS').length,1);
  assert.equal(f.rows('FSR_SYNC_QUEUE').length,1);
  f.save({'Next Follow-up Date':'2025-10-10'});
  assert.equal(f.rows('IDX_FOLLOWUPS')[0]['Planned Date'],'2025-10-10');
  assert.equal(f.rows('FOLLOWUPS')[0]['Planned Date'],'2026-10-24');
});

test('a blank submission keeps the schedule, final stage closes it, access is still required',()=>{
  const f=setup();
  f.save({});
  assert.equal(f.rows('FOLLOWUPS')[0].Status,'Open');
  assert.equal(f.rows('FOLLOWUPS')[0]['Planned Date'],'2026-10-24');
  const stages=f.rows('PIPELINE_STAGES');
  f.add('PIPELINE_STAGES',f.tables.get('PIPELINE_STAGES').data[0],[...stages,{'Stage ID':'S4','Stage Name':'Won','Is Final Stage':true}]);
  f.c._leadStatusForStage = ()=>'Won';
  f.save({'Updated Stage ID':'S4','Next Follow-up Date':'2027-03-01'});
  assert.equal(f.rows('FOLLOWUPS')[0].Status,'Closed');
  assert.equal(f.rows('LEAD_MASTER')[0]['Next Follow-up Date'],'');
  f.state.user.role='SALES'; f.state.user.id='other';
  assert.equal(f.submit({Remark:'No'}).success,false);
  f.state.user.id='u1';
  const grid=f.tables.get('LEAD_MASTER').data;
  grid[1][grid[0].indexOf('Lead Status')]='Hold';
  assert.equal(f.submit({}).success,false);
  assert.equal(f.rows('FOLLOWUP_HISTORY').length,2);
});

test('same text in separate sync commands appends twice, retries after a lost response append once',()=>{
  const f=setup();
  const make=()=>f.command('apiSaveFollowupRemark',['F1',{Remark:'Same'}]);
  const first=make();
  f.state.after=true;
  let res=f.call(first);
  assert.equal(res.data?.state,'committed',res.error);
  assert.equal(res.data.result.repeated,true);
  assert.equal(f.call(first).data.state,'committed');
  assert.equal(f.call(make()).data.state,'committed');
  const history=f.rows('FOLLOWUP_HISTORY');
  assert.equal(history.length,2);
  assert.notEqual(history[0]['History ID'],history[1]['History ID']);
  assert.equal(f.rows('_SYNC_OPERATIONS').length,0);
  assert.equal(f.rows('FSR_SYNC_QUEUE').length,2);
});

test('a delayed entry and a later entry for the same follow-up retain both history rows',()=>{
  const f=setup();
  f.save({Remark:'Start'});
  f.state.delay=true;
  const id=randomUUID();
  assert.equal(f.submit({Remark:'Earlier'},id).success,false);
  f.save({Remark:'Later','Next Follow-up Date':'2027-05-12'});
  f.apply(f.state.pending);
  assert.equal(f.save({Remark:'Earlier'},id).repeated,true);
  assert.deepEqual(f.rows('FOLLOWUP_HISTORY').map(r=>r.Remark),['Start','Later','Earlier']);
  assert.equal(f.rows('FOLLOWUPS')[0]['Planned Date'],'2027-05-12');
});

test('next planned date is mandatory until the current or selected stage is final',async()=>{
  const source=read('src/FollowupForms.html'), stages=read('src/Followups.html');
  const selected={value:''}, marker={}, help={}, saved=[];
  const date={value:'',reportValidity(){return !this.required || !!this.value;}};
  const controls={'#fu-next-date':date,'#fu-next-date-required':marker,'#fu-next-date-help':help,
    '[name="Updated Stage ID"]':selected,'[type=submit]':{}};
  let submit;
  const form={dataset:{currentFinalStage:'false'},querySelector:s=>controls[s],addEventListener:(_,fn)=>{submit=fn;}};
  const c=vm.createContext({crypto:{randomUUID}, App:{config:{allStages:[
    {'Stage ID':'S2','Is Final Stage':false},{'Stage ID':'S3','Is Final Stage':'TRUE'}
  ]}},setButtonLoading(){},collectLeadFormPayload:async()=>({'Next Follow-up Date':date.value}),
    api:{saveFollowupRemark:async(_,payload)=>saved.push(payload)}});
  vm.runInContext(stages.slice(stages.indexOf('function _fuIsFinalStage('),stages.indexOf('function _fuPlannedDate(')),c);
  vm.runInContext(source.replace(/^<script>\s*/,'').replace(/<\/script>\s*$/,''),c);
  c._finishFollowupDoneSave=()=>{};
  c._bindFollowupRemarkSubmit({dataset:{followupTab:'remark'},remove(){}},form,'F1');
  for(const stage of ['', 'S2']) {
    selected.value=stage;
    c._updateDoneNextDateRequirement(form);
    assert.equal(date.required,true);
    assert.equal(date.disabled,false);
    assert.equal(marker.hidden,false);
    assert.match(help.textContent,/Required/);
    await submit({preventDefault(){}});
    assert.equal(form.dataset.submitting,undefined);
    assert.equal(saved.length,0);
  }
  date.value='2027-01-05';
  selected.value='S3';
  c._updateDoneNextDateRequirement(form);
  assert.equal(date.required,false);
  assert.equal(date.disabled,true);
  assert.equal(marker.hidden,true);
  assert.equal(date.value,'');
  await submit({preventDefault(){}});
  assert.equal(saved.length,1);
  assert.equal('Next Follow-up Date' in saved[0],false);
  selected.value='';
  c._updateDoneNextDateRequirement(form);
  assert.equal(date.required,true);
  assert.equal(date.disabled,false);
  form.dataset.currentFinalStage='true';
  c._updateDoneNextDateRequirement(form);
  assert.equal(date.required,false);
  assert.equal(date.disabled,true);
  assert.equal(marker.hidden,true);
});

test('submit disables the clicked button immediately, forwards every action once and displays confirmation time',async()=>{
  const source=read('src/FollowupForms.html'), buttons=[], calls=[], notices=[];
  let submit, resolve;
  const form={dataset:{},addEventListener:(_,cb)=>{submit=cb;},querySelector:s=>s==='#fu-next-date'?{reportValidity:()=>true}:buttons[0]};
  const payload={Remark:'','Next Follow-up Date':'2027-01-05','Updated Stage ID':'S2',Issues:'Other',colour:'green'};
  const c=vm.createContext({crypto:{randomUUID},Date:{now:()=>1000},setButtonLoading:b=>{b.disabled=true;},
    collectLeadFormPayload:async()=>payload,_markDoneClosesFollowup:()=>false,toast:msg=>notices.push(msg),
    api:{saveFollowupRemark:(...args)=>{calls.push(args);return new Promise(r=>resolve=r);}},
    _applyFollowupDoneResult(){},App:{currentPage:'leads'}});
  vm.runInContext(source.slice(source.indexOf('function _bindFollowupRemarkSubmit('),source.indexOf('function _watchPendingFollowupSave(')),c);
  buttons.push({disabled:false});
  c._bindFollowupRemarkSubmit({dataset:{followupTab:'remark'},remove(){}},form,'F1');
  const event={preventDefault(){}};
  const pending=submit(event);
  assert.equal(buttons[0].disabled,true);
  await submit(event);
  assert.equal(calls.length,1);
  assert.equal(calls[0][1],payload);
  resolve({confirmedAtMs:2234});
  await pending;
  assert.match(notices[0],/1.23 s/);
});

function enableBatchReads(f) {
  const c=f.c, cache=new Map(), calls=[];
  const convert=read('src/server/SheetReadApiService.js');
  vm.runInContext(convert.slice(convert.indexOf('function _sheetsApiCellValue_'),convert.indexOf('// ── Per-execution read cache')),c);
  c._READ_CACHE_={};
  c.CacheService={getScriptCache:()=>({get:key=>cache.get(key),put:(key,value)=>cache.set(key,value)})};
  c.readAllRowsWithFallback_=name=>c._READ_CACHE_[name]||c._legacyGetAllRows_(name);
  c.Sheets.Spreadsheets.Values.batchGet=(_,opts)=>{
    calls.push('lookup');
    return {valueRanges:opts.ranges.map(r=>{
      const [,name,range]=r.match(/^'([^']+)'!(A:[AB])$/);
      return {values:f.tables.get(name).data.map(row=>row.slice(0,range==='A:B'?2:1))};
    })};
  };
  c.Sheets.Spreadsheets.get=(_,opts)=>{
    calls.push('grid');
    const map=new Map();
    for (const range of opts.ranges) {
      const [,name,start]=range.match(/^'([^']+)'(?:!(\d+):\d+)?$/);
      const {id,data}=f.tables.get(name);
      if(!map.has(name))map.set(name,{properties:{title:name,sheetId:id,gridProperties:{rowCount:5000,columnCount:60}},data:[]});
      const startRow=start ? Number(start)-1 : 0;
      const rows=start ? data.slice(startRow,startRow+1):data;
      map.get(name).data.push({startRow,rowData:rows.map(row=>({values:row.map(v=>v===''?{}:{effectiveValue:{
        [typeof v==='number'?'numberValue':typeof v==='boolean'?'boolValue':'stringValue']:v
      }})}))});
    }
    return {sheets:[...map.values()]};
  };
  return {calls, cache};
}
test('remark batches read verified pointers once, recover from sorting, and do not cache permissions or business data',()=>{
  const f=setup();
  f.save({Remark:'Seed tables'});
  const {calls,cache}=enableBatchReads(f);
  f.c.findRowIndexWithoutIndex_=()=>{throw Error('Unexpected fallback')};
  f.save({Remark:'First batched','Next Follow-up Date':'2027-02-01'});
  assert.deepEqual(calls,['lookup','grid']);
  assert.deepEqual(JSON.parse([...cache.values()][0]),[2,2,2,2]);
  f.save({Remark:'Second batched'});
  assert.deepEqual(calls,['lookup','grid','grid']);
  for(const [name,id] of [['FOLLOWUPS','Follow-up ID'],['LEAD_MASTER','Lead ID'],['IDX_LEADS','Lead ID'],['IDX_FOLLOWUPS','Follow-up ID']]) {
    const grid=f.tables.get(name).data, other=grid[1].slice();
    other[grid[0].indexOf(id)]='other';
    grid.splice(1,0,other);
  }
  f.save({Remark:'After sorting','Next Follow-up Date':'2027-03-12'});
  assert.deepEqual(calls.slice(-3),['grid','lookup','grid']);
  assert.equal(f.rows('LEAD_MASTER')[0]['Next Follow-up Date'],'2027-02-01');
  assert.equal(f.rows('LEAD_MASTER')[1]['Next Follow-up Date'],'2027-03-12');
  assert.equal(f.rows('IDX_FOLLOWUPS')[1]['Row Number'],3);
  const leads=f.tables.get('LEAD_MASTER').data;
  leads[2][leads[0].indexOf('Assigned To')]='other';
  f.state.user.role='SALES';
  assert.equal(f.submit({Remark:'Denied'}).success,false);
  assert.equal(f.rows('FOLLOWUP_HISTORY').length,4);
});

test('batch read failures and unsupported layouts use the existing reader before writing',()=>{
  const f=setup();
  f.save({Remark:'Seed'});
  enableBatchReads(f);
  f.c.Sheets.Spreadsheets.get=()=>{throw Error('Grid API unavailable')};
  f.save({Remark:'Safe fallback'});
  assert.equal(f.rows('FOLLOWUP_HISTORY').length,2);
  assert.equal(f.requests.length,2);
});

test('batched staff and portal roles are refreshed for every remark, including disabled accounts',()=>{
  const f=setup(), {c}=f;
  enableBatchReads(f);
  vm.runInContext(read('src/server/AuthService.js'),c);
  const access=c.portalAccessHeaders_();
  const email='qa@example.test';
  let active=true, reads=0;
  c.Sheets.Spreadsheets.Values.batchGet=(id,opts)=>{
    assert.equal(id,'staff');
    assert.equal(opts.ranges.length,2);
    reads++;
    const row={'User ID':'qa','Portal Key':c.currentPortalKey_(),'Is Active':active,'Permission':'SALES'};
    return {valueRanges:[{values:[['ID','Email Address','Is Active','Permission'],['qa',email,true,'USER']]},
      {values:[access,access.map(h=>row[h]??'')]}]};
  };
  const auth=()=>c.withServerContext_(()=>c.getCurrentUserByEmail_(email,undefined,c.primeRemarkAccess_()));
  assert.equal(auth().data?.role,'SALES');
  active=false;
  assert.equal(auth().success,false);
  assert.equal(reads,2);
});
