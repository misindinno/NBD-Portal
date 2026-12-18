const test = require('node:test');
const assert = require('node:assert/strict');
const {randomUUID} = require('node:crypto');
const vm = require('node:vm');
const fs = require('node:fs');
const {syncFixture} = require('./helpers/sync-fixture');
const service = fs.readFileSync('src/server/HoldService.js','utf8');

function setup() {
  const from = syncFixture(), to = syncFixture();
  const books = [from,to].map(f => f.c.SpreadsheetApp.openById());
  for (const [i,f] of [from,to].entries()) {
    const c = f.c;
    vm.runInContext(service,c);
    vm.runInContext(fs.readFileSync('src/server/HoldTransfers.js','utf8'),c);
    c.getEffectiveUserModules = row => row['Allowed Modules']==='NONE' ? [] : ['Leads','Followups'];
    const sheetApi=c.Sheets.Spreadsheets, batch=sheetApi.batchUpdate;
    sheetApi.batchUpdate=(payload,id)=>{
      if (id==='book') return batch(payload,id);
      assert.equal(id,'other');
      const remote=i ? from : to;
      remote.apply(payload);
      remote.cancellations ||= new Set();
      remote.cancellations.add(payload.requests[0].addNamedRange.namedRange.name);
    };
    books[i].getRangeByName=name=>f.requests.some(batch=>batch.requests.some(op=>op.addNamedRange?.namedRange.name===name)) ||
      (f.cancellations || new Set()).has(name);
    vm.runInContext("HOLD_PORTALS_.splice(0,6,{key:'a',name:'Portal A',book:'" + (i?'other':'book') +
      "'},{key:'b',name:'Portal B',book:'" + (i?'book':'other') + "'});",c);
    c.SpreadsheetApp.openById = id => books[id === 'book' ? i : 1-i];
    c._buildUserMapById_ = () => ({});
    c.currentPortalKey_ = () => 'local';
    c.getUsersWithPortalAccess_ = () => [{ID:'u2',Name:'Assignee',Role:'SALES'}, {ID:'u3',Role:'VIEWER'}, {ID:'u4',disabled:true,'Is Active':false}];
    c.isActiveUserValue = flag => flag !== false;
    c.normalizeStaffPermission = role => role;
    c._userMatchesDepartmentSettings_ = () => true;
    f.run = args => c.apiUpdateHoldLead('valid',{operation:randomUUID(),...args});
    f.save = args => {
      const result = f.run(args);
      assert.ok(result.success,result.error);
      return result.data;
    };
    f.list = () => {
      const result = c.apiGetHoldLeads('valid');
      assert.ok(result.success,result.error);
      return result.data.rows;
    };
  }
  to.tables.get('LEAD_MASTER').data.length=1;
  to.tables.get('FOLLOWUPS').data.length=1;
  return {from,to};
}
const hold = {action:'hold',recordKey:'L1',stage:'S1',owner:'u1',reason:'Call after season',note:'Client requested'};
const assign = {action:'assign',source:'a',assignee:'u2',date:'2026-10-25'};

test('six distinct destinations map to the configured portal workbooks', () => {
  const portals = vm.runInNewContext(service+'\nHOLD_PORTALS_');
  assert.equal(new Set(portals.map(p=>p.book)).size,6);
  for(const p of portals) {
    const cfg = fs.readFileSync('clients/'+p.key+'/ClientConfig.js','utf8');
    assert.equal(p.book,cfg.match(/^\s*SPREADSHEET_ID:\s*'([^']+)'/m)[1]);
  }
});

test('hold suspends open tasks only, preserves history, restores same IDs once', () => {
  const {from:f} = setup();
  const task = f.rows('FOLLOWUPS')[0];
  f.add('FOLLOWUPS',f.tables.get('FOLLOWUPS').data[0],[task,{...task,'Follow-up ID':'F2',Discussion:'Remember me'},
    {...task,'Follow-up ID':'old',Status:'Closed','Done By':'u1'}]);
  const command = {...hold,operation:randomUUID()};
  const {id,closed} = f.save(command);
  assert.equal(closed,2);
  assert.equal(f.save(command).id,id);
  assert.equal(f.rows('LEAD_MASTER')[0]['Lead Status'],'Hold');
  assert.equal(f.rows('FOLLOWUP_HISTORY').length,0);
  assert.equal(f.rows('FOLLOWUPS').filter(r=>r.Status==='Open').length,0);
  assert.equal(f.list().length,1);
  assert.equal(f.c._canWriteLead(f.rows('LEAD_MASTER')[0],f.state.user),false);
  assert.equal(f.c._canWriteFollowupRow(task,f.rows('LEAD_MASTER')[0],f.state.user),false);
  assert.equal(f.run({...assign,id,assignee:'u4'}).success,false);
  assert.equal(f.run({...assign,id,assignee:'u3'}).success,false);
  assert.equal(f.save({...assign,id}).reopened,2);
  assert.equal(f.run({...assign,id}).success,false);
  const lead=f.rows('LEAD_MASTER')[0];
  assert.equal(lead['Assigned To'],'u2');
  assert.equal(lead['Lead Status'],'Open');
  assert.equal(lead['Stage ID'],'S1');
  assert.deepEqual(f.rows('FOLLOWUPS').filter(r=>r.Status==='Open').map(r=>r['Follow-up ID']),['F1','F2']);
  assert.equal(f.rows('FOLLOWUPS')[1].Discussion,'Remember me');
  assert.equal(f.rows('FOLLOWUPS')[1]['Planned Date'],f.c.today());
  assert.equal(f.list().length,0);
});

test('transfers are read-only at source and claimed once locally with previous history', () => {
  const {from,to} = setup();
  const {id} = from.save(hold);
  from.save({action:'push',source:'a',id,target:'b',note:'Team B'});
  assert.equal(from.list()[0].state,'Transferred');
  assert.equal(from.run({...assign,id}).success,false);
  assert.equal(to.list()[0].incoming,true);
  assert.equal(to.rows('LEAD_MASTER').length,0);
  assert.equal(to.run({action:'push',source:'a',id,target:'a'}).success,false);
  assert.equal(to.c.apiGetHoldDetail('valid',{id,source:'a'}).data.history.length,2);
  const result = to.save({...assign,id});
  assert.equal(to.rows('LEAD_MASTER')[0]['Source Lead ID'],'L1');
  assert.equal(to.rows('FOLLOWUPS')[0]['Lead ID'],result.leadId);
  assert.equal(to.rows('FOLLOWUPS')[0]['Planned Date'],assign.date);
  assert.equal(to.rows('LEAD_ACTIVITY_LOGS').length,3);
  assert.equal(to.list().length,0);
  assert.equal(to.run({...assign,id}).success,false);
  assert.equal(to.rows('LEAD_MASTER').length,1);
  assert.equal(from.rows('LEAD_MASTER')[0]['Lead Status'],'Transferred');
});

test('same-portal reassignment preserves lead and task data, using the server day even after midnight', () => {
  const {from:f}=setup();
  const lead = {...f.rows('LEAD_MASTER')[0],'Stage ID':'S2','Stage Updated At':'2026-09-01 12:00:00',
    'Last Follow-up Date':'2026-10-22',Priority:'High',Source:'Referral','Client Description':'Keep this description'};
  const task = {...f.rows('FOLLOWUPS')[0],'Stage ID':'S2','Created By':'u1',Discussion:'Discuss offer',
    'Next Action':'Prepare quote','Follow-up Type':'Visit','Planned Date':'2026-10-30'};
  f.add('PIPELINE_STAGES',f.tables.get('PIPELINE_STAGES').data[0],
    [...f.rows('PIPELINE_STAGES'),{'Stage ID':'S2','Stage Name':'Offer','Is Active':true}]);
  f.add('LEAD_MASTER',f.tables.get('LEAD_MASTER').data[0],[lead]);
  f.add('FOLLOWUPS',f.tables.get('FOLLOWUPS').data[0],[task]);
  const {id}=f.save({...hold,stage:'S2'});
  f.c.today=()=> '2026-10-26';
  f.c.now=()=> '2026-10-26 00:00:02';
  f.save({...assign,id});
  assert.deepEqual(f.rows('LEAD_MASTER'),[{...lead,'Assigned To':'u2','Next Follow-up Date':f.c.today(),'Updated At':f.c.now()}]);
  assert.deepEqual(f.rows('FOLLOWUPS'),[{...task,'Hold ID':id,'Planned Date':f.c.today(),'Follow-up Date':f.c.today(),
    'Next Follow-up Date':f.c.today(),'Updated At':f.c.now()}]);
});

test('only incoming assignments offer a date picker', () => {
  const script=fs.readFileSync('src/Hold.html','utf8').split('<script>')[1].split('</script>')[0];
  let html;
  const form={querySelector:()=>({focus(){}})};
  const c=vm.createContext({window:{},App:{config:{}},escapeHtml:String,
    showModal:markup=>{html=markup;return {querySelector:()=>form};}});
  vm.runInContext(script,c);
  const row={company:'Test',stage:'Offer'}, data={today:'2026-10-24',users:[]};
  c.holdDialog('assign',row,data);
  assert.match(html,/Stage · Offer/);
  assert.match(html,/Next follow-up · Today/);
  assert.doesNotMatch(html,/name="date"/);
  c.holdDialog('assign',{...row,incoming:true},data);
  assert.match(html,/name="date"/);
});

test('duplicates blocked before sending and rechecked when claiming', () => {
  const {from,to} = setup();
  const {id} = from.save(hold);
  const headers = to.tables.get('LEAD_MASTER').data[0], row = {Phone:'9000000000','Lead ID':'conflict'};
  to.add('LEAD_MASTER',headers,[row]);
  const push = {action:'push',id,source:'a',target:'b'};
  assert.equal(from.run(push).success,false);
  assert.equal(from.list()[0].state,'Hold');
  to.add('LEAD_MASTER',headers);
  from.save(push);
  to.add('LEAD_MASTER',headers,[row]);
  assert.equal(to.run({...assign,id}).success,false);
  assert.equal(to.list().length,1);
});

test('permissions, stale owner and reason enforced. Missing follow-up gets one replacement', () => {
  const {from:f,to} = setup();
  f.tables.get('FOLLOWUPS').data.length=1;
  f.state.user.role='SALES';
  assert.equal(f.run(hold).success,false);
  f.state.user.modules.push('HoldLeads');
  assert.equal(f.run({...hold,reason:' '}).success,false);
  assert.equal(f.run({...hold,owner:'u2'}).success,false);
  const {id}=f.save(hold);
  assert.equal(f.list().length,1);
  assert.equal(f.run({...assign,id}).success,false);
  assert.equal(f.run({action:'push',id,source:'a',target:'b'}).success,false);
  f.state.user.id='u9';
  assert.equal(f.list().length,0);
  f.state.user.role='MANAGER';
  assert.equal(f.save({...assign,id}).created,true);
  assert.equal(f.rows('FOLLOWUPS').length,1);
  assert.equal(to.list().length,0);
});

test('previous holds remain visible without migrating or reopening historical tasks on read', () => {
  const {from:f}=setup();
  const lead = f.tables.get('LEAD_MASTER').data;
  lead[1][lead[0].indexOf('Lead Status')]='Hold';
  const [legacy]=f.list();
  assert.equal(legacy.reason,'Previous hold');
  assert.equal(f.requests.length,0);
  f.save({...assign,id:legacy.id});
  assert.equal(f.rows('FOLLOWUPS')[0]['Follow-up ID'],'F1');
  assert.equal(f.rows('LEAD_MASTER')[0]['Lead Status'],'Open');
  assert.equal(f.list().length,0);
});

test('the same operation retries safely after an unconfirmed commit and a second cycle restores only its tasks', () => {
  const {from:f}=setup();
  const request = {...hold,operation:randomUUID()};
  f.state.after=true;
  assert.equal(f.run(request).success,false);
  const {id}=f.save(request);
  assert.equal(f.list().length,1);
  f.save({...assign,id});
  const next=f.save({...hold,owner:'u2'});
  assert.notEqual(id,next.id);
  assert.equal(f.run({...assign,id}).success,false);
  assert.equal(f.save({...assign,id:next.id}).reopened,1);
  assert.equal(f.rows('FOLLOWUPS').length,1);
});

test('hold dialog buttons respect permissions and encode dynamic names safely', () => {
  const script = fs.readFileSync('src/Hold.html','utf8').split('<script>')[1].split('</script>')[0];
  const c = vm.createContext({window:{},App:{user:{role:'SALES',id:'u1'}},
    canNavigate:key => key==='holds',icon:()=>'',
    escapeHtml:text=>text.replaceAll('"','&quot;').replaceAll('<','&lt;')});
  vm.runInContext(script,c);
  const lead={'Lead ID':'L1','Company Name':'"<img>','Assigned To':'u1','Lead Status':'Open'};
  const html = c.holdButton(lead);
  assert.match(html,/Hold Lead/);
  assert.doesNotMatch(html,/<img>/);
  assert.equal(c.holdButton({...lead,'Assigned To':'another'}),'');
  assert.equal(c.holdButton({...lead,'Lead Status':'Transferred'}),'');
  c.canNavigate=()=>false;
  assert.equal(c.holdButton(lead),'');
  for(const file of ['LeadDetail','FollowupForms']) assert.match(fs.readFileSync('src/'+file+'.html','utf8'),/holdButton\(lead\)/);
});

test('late duplicate can be returned, recovered and assigned at source without a second activation',()=>{
  const {from,to}=setup(), {id}=from.save(hold);
  from.save({action:'push',source:'a',target:'b',id});
  assert.equal(from.list()[0].delivery,'Pending assignment');
  to.add('LEAD_MASTER',to.tables.get('LEAD_MASTER').data[0],[{'Lead ID':'D',Phone:'9000000000'}]);
  assert.equal(to.run({...assign,id}).success,false);
  const reject={action:'return',source:'a',id,note:'Duplicate client'};
  assert.equal(to.run({...reject,note:''}).success,false);
  to.save(reject);
  assert.equal(from.list()[0].delivery,'Returned');
  assert.equal(to.list().length,0);
  const restored=from.save({action:'cancel',source:'a',id});
  assert.notEqual(restored.id,id);
  assert.equal(from.list()[0].state,'Hold');
  assert.equal(from.save({...assign,id:restored.id}).leadId,'L1');
  assert.equal(from.rows('FOLLOWUPS')[0]['Follow-up ID'],'F1');
  assert.equal(to.run({...assign,id}).success,false);
});

test('cancellation fences a delayed assignment and survives an interrupted recovery',()=>{
  const {from,to}=setup(),{id}=from.save(hold);
  from.save({action:'push',source:'a',target:'b',id});
  to.state.delay=true;
  assert.equal(to.run({...assign,id}).success,false);
  from.state.before=true;
  const cancel={action:'cancel',id,source:'a',operation:randomUUID()};
  assert.equal(from.run(cancel).success,false);
  assert.equal(to.list().length,0);
  assert.throws(()=>to.apply(to.state.pending),/Named range already exists/);
  const result=from.save(cancel);
  assert.equal(from.save(cancel).id,result.id);
  assert.equal(from.list().length,1);
  assert.equal(to.rows('LEAD_MASTER').length,0);
});

test('an assigned lead can travel back through its exact original record, once',()=>{
  const {from,to}=setup(), {id}=from.save(hold);
  from.save({action:'push',source:'a',target:'b',id});
  const {leadId}=to.save({...assign,id});
  assert.equal(from.list()[0].delivery,'Assigned');
  assert.equal(from.run({action:'cancel',source:'a',id}).success,false);
  const next=to.save({...hold,recordKey:leadId,owner:'u2'});
  to.save({action:'push',source:'b',target:'a',id:next.id});
  const back={...assign,id:next.id,source:'b'};
  assert.equal(from.save(back).leadId,'L1');
  assert.equal(from.run(back).success,false);
  assert.equal(from.rows('LEAD_MASTER').length,1);
  assert.equal(from.rows('FOLLOWUPS').filter(t=>t.Status==='Open').length,1);
  assert.equal(to.rows('LEAD_MASTER')[0]['Lead Status'],'Transferred');
});

test('unrelated portal failure cannot block a push, and snapshots only send changes',()=>{
  const {from,to}=setup();
  const {id}=from.save(hold);
  const initial=from.c.apiGetHoldLeads('valid').data;
  assert.equal(from.c.apiGetHoldLeads('valid',initial.manifest).data.rows.length,0);
  const open=from.c.SpreadsheetApp.openById;
  from.c.SpreadsheetApp.openById=key=>{if(key==='down') throw Error('Unavailable');return open(key);};
  vm.runInContext("HOLD_PORTALS_.push({key:'c',name:'Portal C',book:'down'})",from.c);
  from.save({action:'push',source:'a',target:'b',id});
  const update=from.c.apiGetHoldLeads('valid',initial.manifest).data;
  assert.equal(update.rows[0].state,'Transferred');
  assert.equal(update.unavailable[0],'Portal C');
  to.save({...assign,id});
  assert.equal(to.list().length,0);
});

test('recreates every missing suspended task, skips migration and removes old creator access',()=>{
  const {from:f}=setup(),{c}=f;
  const task={...f.rows('FOLLOWUPS')[0],'Created By':'u1','Follow-up Date':'2026-10-24'};
  f.add('FOLLOWUPS',f.tables.get('FOLLOWUPS').data[0],[task,{...task,'Follow-up ID':'F2',Discussion:'Restore this'}]);
  const {id}=f.save(hold);
  c.withServerContext_(()=>c.syncAtomicWrite_(f.state.user,{id:randomUUID(),action:'test-setup',args:[{}]},()=>{
    c._migrateLegacyFollowupData_(); return c.respond({ok:true});
  }));
  assert.equal(f.rows('FOLLOWUP_HISTORY').length,0);
  f.tables.get('FOLLOWUPS').data.pop();
  assert.equal(f.save({...assign,id}).reopened,2);
  assert.equal(f.rows('FOLLOWUPS')[1].Discussion,'Restore this');
  assert.equal(f.rows('FOLLOWUPS')[1]['Created By'],'u1');
  const src=fs.readFileSync('src/server/SheetReadApiService.js','utf8');
  vm.runInContext(src.slice(src.indexOf('function getFollowupPageSnapshotFast_'),src.indexOf('function _rowsByKey_')),c);
  c._rowsByKey_=(rows,key)=>Object.fromEntries(rows.map(r=>[r[key],r]));
  c.sheetApiBatchGetRows_=specs=>Object.fromEntries(specs.map(({sheetName})=>[sheetName,f.rows(sheetName)]));
  for(const user of ['u1','u2']) {
    const who={id:user,role:'SALES'};
    const fast=c.getFollowupPageSnapshotFast_(who,{});
    assert.equal(fast.followups.length,user==='u1'?0:2);
    assert.equal(fast.leads.length,user==='u1'?0:1);
    assert.equal(c.withServerContext_(()=>c._scopeFollowupRows(f.rows('FOLLOWUPS'),who)).length,fast.followups.length);
  }
});

test('assignment cannot target an active staff member without Followups permission',()=>{
  const {from:f}=setup(),{id}=f.save(hold);
  f.c.getUsersWithPortalAccess_=()=>[{ID:'u2',Role:'SALES','Allowed Modules':'NONE'}];
  assert.equal(f.c.holdUsers_().length,0);
  assert.equal(f.run({...assign,id}).success,false);
  assert.equal(f.list().length,1);
});

test('transfer remaps custom IDs, preserves unmapped values and queues FSR events',()=>{
  const {from,to}=setup();
  for (const f of [from,to]) f.c._fsrWebhookConfig_=()=>({url:'https://example.invalid',secret:'mock'});
  const fields=['Value ID','Field ID','Column Key','Field Value','File URL'];
  from.add('LEAD_FIELD_VALUES',['Lead ID',...fields],[
    {'Lead ID':'L1','Value ID':'v1','Field ID':'old','Column Key':'colour','Field Value':'blue'},
    {'Lead ID':'L1','Value ID':'v2','Field ID':'missing','Column Key':'size','Field Value':'large'}]);
  from.add('FOLLOWUP_FIELD_VALUES',['Follow-up ID',...fields],[{'Follow-up ID':'F1','Value ID':'v3','Field ID':'old2','Column Key':'quote','File URL':'https://example.invalid/quote'}]);
  to.add('FIELD_CONFIG',['Field ID','Sheet Name','Column Key','Field Type'],[
    {'Field ID':'new','Sheet Name':'Leads','Column Key':'colour','Field Type':'Text'},
    {'Field ID':'new2','Sheet Name':'Followups','Column Key':'quote','Field Type':'File'}]);
  const {id}=from.save(hold);
  from.save({action:'push',source:'a',target:'b',id});
  const result=to.save({...assign,id});
  assert.equal(result.unmapped,1);
  assert.equal(to.rows('LEAD_FIELD_VALUES')[0]['Field ID'],'new');
  assert.equal(to.rows('LEAD_FIELD_VALUES')[0]['Field Value'],'blue');
  assert.equal(to.rows('FOLLOWUP_FIELD_VALUES')[0]['Follow-up ID'],to.rows('FOLLOWUPS')[0]['Follow-up ID']);
  assert.equal(to.rows('FOLLOWUP_FIELD_VALUES')[0]['File URL'],'https://example.invalid/quote');
  assert.ok(to.rows('LEAD_ACTIVITY_LOGS').some(r=>r.Remark.includes('large')));
  assert.equal(from.rows('FSR_SYNC_QUEUE').length,2);
  assert.equal(to.rows('FSR_SYNC_QUEUE')[0]['Event Type'],'client.created');
});


test('existing receipts can still prove a round trip without a saved trail',()=>{
  const {from,to}=setup(),{id}=from.save(hold);
  from.save({action:'push',source:'a',target:'b',id});
  const {leadId}=to.save({...assign,id});
  const next=to.save({...hold,recordKey:leadId,owner:'u2'});
  const data=to.tables.get('_LEAD_HOLDS').data;
  for(const row of data.slice(1)) row[data[0].indexOf('Trail')]='';
  to.save({action:'push',source:'b',target:'a',id:next.id});
  assert.equal(from.save({...assign,id:next.id,source:'b'}).leadId,'L1');
});

test('a stage cannot be retired or closed while a held client needs it',()=>{
  const {from:f}=setup(),{c}=f;
  const config=fs.readFileSync('src/server/ConfigService.js','utf8');
  vm.runInContext(config.slice(config.indexOf('function saveStage('),config.indexOf('function reorderStages')),c);
  c.requireConfigEditor=()=>f.state.user;
  f.save(hold);
  for (const change of [{'Is Active':false},{'Is Final Stage':true},{'Stage Outcome':'Won'}]) {
    const result=c.withServerContext_(()=>c.saveStage({'Stage ID':'S1',...change}));
    assert.match(result.error,/on hold/);
  }
  assert.equal(c._moveLeadsFromInactiveStage_(f.rows('LEAD_MASTER'),{},{}),0);
  assert.equal(f.rows('LEAD_MASTER')[0]['Stage ID'],'S1');
});

test('call totals stay with the originating portal through hold, transfer and assignment',()=>{
  const {from,to}=setup();
  function counter(f){
    vm.runInContext(fs.readFileSync('src/server/ClientCallReportService.js','utf8'),f.c);
    f.c._bootstrapReadMode_=false;
    f.c.sheetApiBatchGetRows_=names=>Object.fromEntries(names.map(name=>[name,f.rows(name)]));
    return ()=>f.c.withServerContext_(()=>f.c._clientCallReport_(f.state.user,{archive:'all'}).totals.totalCalls);
  }
  const count=counter(from),other=counter(to);
  from.add('FOLLOWUP_HISTORY',['History ID','Follow-up ID','Lead ID','Contact Mode','Done By','Done Date','Remark'],
    [{'History ID':'H1','Lead ID':'L1','Contact Mode':'Call Connected','Done By':'u1','Done Date':'2026-10-20',Remark:'Connected'}]);
  assert.equal(count(),1);
  const {id}=from.save(hold);
  assert.equal(count(),1);
  from.save({action:'push',source:'a',target:'b',id});
  assert.equal(count(),1);
  to.save({...assign,id});
  assert.equal(count()+other(),1);
});

test('other stages cannot overwrite the imported field for the current stage',()=>{
  const {from,to}=setup();
  from.add('LEAD_FIELD_VALUES',['Lead ID','Value ID','Field ID','Column Key','Field Value'],['S1','S2'].map(stage=>({
    'Lead ID':'L1','Value ID':'v'+stage,'Field ID':'old','Column Key':'colour__'+stage,'Field Value':stage
  })));
  to.add('FIELD_CONFIG',['Field ID','Sheet Name','Column Key','Field Type','Per Stage'],[
    {'Field ID':'new','Sheet Name':'Leads','Column Key':'colour','Field Type':'Text','Per Stage':true}]);
  const {id}=from.save(hold);
  from.save({action:'push',source:'a',target:'b',id});
  assert.equal(to.save({...assign,id}).unmapped,1);
  assert.equal(to.rows('LEAD_FIELD_VALUES')[0]['Field Value'],'S1');
  assert.ok(to.rows('LEAD_ACTIVITY_LOGS').some(r=>r.Remark.includes('colour__S2')));
});
