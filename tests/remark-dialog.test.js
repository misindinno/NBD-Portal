'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),vm=require('node:vm');
const {read}=require('./helpers/lead-cache-fixture');
const lead={'Lead ID':'lead','Company Name':'Client'}, followup={'Follow-up ID':'fu','Lead ID':'lead'};

test('remark form reuses its displayed snapshot, then IndexedDB, before any server request',async()=>{
  const source=read('src/Followups.html');
  const helper=source.slice(source.indexOf('async function _getFollowupDialogSnapshot'),source.indexOf('async function _getFollowupPageSnapshot'));
  for(const location of ['memory','disk','server']) {
    const snapshot={leads:[lead],followups:[followup]};let calls=0,reads=0;
    const c=vm.createContext({_fuPageSnapshot:location==='memory'?snapshot:null,
      PagePreview:{enabled:()=>true,get:async()=>{reads++;return location==='disk'?{data:snapshot}:null;}},
      _getFollowupPageSnapshot:async()=>{calls++;return snapshot;}});
    vm.runInContext(helper,c);assert.equal((await c._getFollowupDialogSnapshot('fu')).followups[0],followup);
    assert.equal(calls,location==='server'?1:0);if(location==='memory')assert.equal(reads,0);
  }
});

function assertSummary(html,connected,notPicked) {
  assert.ok(html.includes('aria-label="Connected calls: '+connected+'"'),html);
  assert.ok(html.includes('aria-label="Not picked calls: '+notPicked+'"'),html);
  assert.doesNotMatch(html,/>Connected:|>Not picked:/);
}

function dialogFixture(history=true) {
  const calls=[],modals=[];
  const nodes={'#tab-history':{innerHTML:''},'#tab-log':{innerHTML:''},'[data-lead-call-summary]':{textContent:'',innerHTML:''}};
  const overlay={isConnected:true,querySelector:s=>nodes[s]||null,remove(){this.isConnected=false;}};
  let generation=1;
  const c=vm.createContext({
    _fuPageSnapshot:{leads:[lead],followups:[followup],includeHistory:history,followupHistory:[{'Lead ID':'lead',Discussion:'Saved remark'}]},
    AppCache:{getRows:()=>[],isLoaded:()=>false},App:{config:{stages:[]},user:{role:'ADMIN'}},
    PagePreview:{generation:()=>generation,get:async()=>null},PortalSync:{observe(){}},
    api:{getLeadFieldValues:()=>new Promise(()=>{}),getFollowupHistory:async filter=>{calls.push(['history',filter]);return [{Discussion:'Fresh remark'}];},
      getLeadActivityLogs:async filter=>{calls.push(['logs',filter]);return [{Remark:'log'}];}},
    showModal:html=>{modals.push(html);return overlay;},hasModule:()=>true,_configOptionsMap:()=>({}),_buildFollowupContext:()=>({}),
    safeColor:()=>'',escapeHtml:String,leadPriorityLabel:String,buildLeadCustomFieldSummary:()=>'',_canAddFollowup:()=>false,_isNBDPortal:()=>false,
    _isArchivedLeadForUI:()=>false,buildLeadFormHTML:()=>'',_mountFsrVisitHistory:()=>{},initLeadCustomFields:()=>{},_initStateCityDropdowns:()=>{},
    renderIcons:()=>{},icon:name=>'<i data-lucide="'+name+'"></i>',_followupHistoryTable:rows=>'history:'+JSON.stringify(rows),_activityLogTable:rows=>'logs:'+JSON.stringify(rows)
  });
  vm.runInContext(read('src/LeadFormShared.html').split('function buildLeadFormHTML')[0].replace('<script>',''),c);
  vm.runInContext(read('src/LeadDetail.html').replace(/^<script>\s*/,'').replace(/<\/script>\s*$/,''),c);
  return {c,calls,modals,overlay,nodes,invalidate:()=>generation++};
}

test('lead history opens immediately from displayed rows, without waiting for activity logs',async()=>{
  const f=dialogFixture();const opened=f.c.openLeadDetail('lead');
  assert.equal(f.modals.length,1);assert.match(f.modals[0],/history:.*Saved remark/);
  await opened;assert.equal(f.calls.length,1);assert.equal(f.calls[0][0],'history');
  f.overlay._loadActivityLogs();await new Promise(setImmediate);
  assert.equal(f.calls.length,2);assert.equal(f.calls[1][0],'logs');assert.equal(f.calls[1][1].leadId,'lead');
  f.overlay._loadActivityLogs();assert.equal(f.calls.length,2);
});

test('cold detail dialogs show mirrored history and activity before pending network refreshes finish',async()=>{
  const f=dialogFixture(false);let releaseHistory,releaseLogs;
  f.c.SheetMirror={enabled:()=>true,previewLeadDetail:async()=>({data:{lead,
    followupHistory:[{'Lead ID':'lead',Remark:'IndexedDB history'}],activityLogs:[{'Lead ID':'lead',Remark:'IndexedDB activity'}]}})};
  f.c.api.getFollowupHistory=()=>new Promise(r=>releaseHistory=r);
  f.c.api.getLeadActivityLogs=()=>new Promise(r=>releaseLogs=r);
  await f.c.openLeadDetail('lead');
  assert.match(f.modals[0],/IndexedDB history/);assert.match(f.modals[0],/IndexedDB activity/);
  assert.doesNotMatch(f.modals[0],/>Loading…</);
  f.overlay._loadActivityLogs();await new Promise(setImmediate);
  releaseHistory([{Remark:'Updated history'}]);releaseLogs([{Remark:'Updated activity'}]);
  await new Promise(setImmediate);
  assert.match(f.nodes['#tab-history'].innerHTML,/Updated history/);assert.match(f.nodes['#tab-log'].innerHTML,/Updated activity/);
});

test('a session change during the IndexedDB join cannot open the previous user detail',async()=>{
  const f=dialogFixture(false);let release;
  f.c.SheetMirror={enabled:()=>true,previewLeadDetail:()=>new Promise(r=>release=r)};
  const opening=f.c.openLeadDetail('lead');await new Promise(setImmediate);f.invalidate();release({data:{lead,followupHistory:[],activityLogs:[]}});
  await opening;assert.equal(f.modals.length,0);assert.equal(f.calls.length,0);
});

test('empty loaded memory cannot hide IndexedDB history while the server is pending',async()=>{
  const f=dialogFixture(false);
  f.c.AppCache.isLoaded=()=>true;
  f.c.PagePreview.get=async endpoint=>({data:endpoint==='apiGetFollowupHistory'?[{Remark:'Restored saved history'}]:[]});
  f.c.api.getFollowupHistory=()=>new Promise(()=>{});
  await f.c.openLeadDetail('lead');
  assert.match(f.modals[0],/Restored saved history/);
  assert.doesNotMatch(f.modals[0],/No follow-up history yet/);
});

test('empty caches show a pending state until an authoritative empty response arrives',async()=>{
  const f=dialogFixture(false);let finish;
  f.c.AppCache.isLoaded=()=>true;
  f.c.PagePreview.get=async()=>({data:[]});
  f.c.SheetMirror={enabled:()=>true,previewLeadDetail:async()=>({data:{lead,followupHistory:[],activityLogs:[]}})};
  f.c.api.getFollowupHistory=()=>new Promise(r=>finish=r);
  await f.c.openLeadDetail('lead');
  assert.doesNotMatch(f.modals[0],/No follow-up history yet/);
  assert.doesNotMatch(f.modals[0],/history:\[\]/);
  await new Promise(setImmediate);finish([]);await new Promise(setImmediate);
  assert.equal(f.nodes['#tab-history'].innerHTML,'history:[]');
});

test('uncached history loads only this client and does not wait for a hidden tab',async()=>{
  const f=dialogFixture(false);await f.c.openLeadDetail('lead');await new Promise(setImmediate);
  assert.equal(f.calls.length,1);assert.equal(f.calls[0][0],'history');assert.equal(f.calls[0][1].leadId,'lead');
  assert.match(f.nodes['#tab-history'].innerHTML,/Fresh remark/);
});

test('a snapshot of active leads does not hide an archived client history',async()=>{
  const f=dialogFixture(true);
  await f.c.openLeadDetail('archived',{'Lead ID':'archived','Company Name':'Archived client'});
  await new Promise(setImmediate);
  assert.equal(f.calls.length,1);assert.equal(f.calls[0][0],'history');assert.equal(f.calls[0][1].leadId,'archived');
  assert.match(f.nodes['#tab-history'].innerHTML,/Fresh remark/);
});

test('late history cannot update a dismissed dialog or changed session',async()=>{
  for(const reason of ['closed','session']) {
    const f=dialogFixture(false);let release;
    f.c.api.getFollowupHistory=()=>new Promise(resolve=>release=resolve);
    await f.c.openLeadDetail('lead');await new Promise(setImmediate);
    if(reason==='closed') f.overlay.remove();else f.invalidate();
    release([{Discussion:'Late data'}]);await new Promise(setImmediate);
    assert.equal(f.nodes['#tab-history'].innerHTML,'');
    assert.equal(f.nodes['[data-lead-call-summary]'].textContent,'');
  }
});

test('lead title counts only this client calls, excluding WhatsApp and duplicate history',async()=>{
  const f=dialogFixture();
  const event=(id,mode,leadId='lead')=>({'History ID':id,'Lead ID':leadId,'Contact Mode':mode});
  f.c._fuPageSnapshot.followupHistory=[event('c1','Call Connected'),event('c1','Call Connected'),event('c2','Call Connected'),event('n1','Not Picked'),event('w1','WhatsApp Chat'),event('other','Call Connected','another-lead')];
  f.c.api.getFollowupHistory=()=>new Promise(()=>{});
  await f.c.openLeadDetail('lead');
  assert.match(f.modals[0],/<h2[^>]*>Client <span[^>]*data-lead-call-summary/);
  assertSummary(f.modals[0],2,1);
  assert.match(f.modals[0],/data-lucide="phone"/);
  assert.match(f.modals[0],/data-lucide="phone-missed"/);
  assert.match(f.modals[0],/color:#16a34a/);
  assert.match(f.modals[0],/color:#dc2626/);
  assertSummary(f.c._leadDetailCallSummary([event('zero','Call Connected','001')],'1'),0,0);
});

test('title call counts refresh with history and show zero only after an empty response',async()=>{
  const f=dialogFixture(false);let finish;
  f.c.api.getFollowupHistory=()=>new Promise(resolve=>finish=resolve);
  await f.c.openLeadDetail('lead');await new Promise(setImmediate);
  assertSummary(f.modals[0],'loading','loading');
  finish([]);await new Promise(setImmediate);
  assertSummary(f.nodes['[data-lead-call-summary]'].innerHTML,0,0);

  const cached=dialogFixture();
  cached.c.api.getFollowupHistory=async()=>[{'Lead ID':'lead','Contact Mode':'Not Picked'}];
  await cached.c.openLeadDetail('lead');await new Promise(setImmediate);
  assertSummary(cached.nodes['[data-lead-call-summary]'].innerHTML,0,1);
});

test('title call counts use the lead endpoint when Followups permission is absent',async()=>{
  const f=dialogFixture(false);f.c.hasModule=()=>false;
  f.c.api.getLead=async id=>{assert.equal(id,'lead');return {followupHistory:[{'Lead ID':'lead','Contact Mode':'Call Connected'}]};};
  await f.c.openLeadDetail('lead');await new Promise(setImmediate);
  assertSummary(f.nodes['[data-lead-call-summary]'].innerHTML,1,0);
});

test('failed history shows unavailable counts instead of a misleading zero',async()=>{
  const f=dialogFixture(false);f.c.api.getFollowupHistory=async()=>{throw Error('Offline');};
  await f.c.openLeadDetail('lead');await new Promise(setImmediate);
  assert.equal(f.nodes['[data-lead-call-summary]'].textContent,'· Call counts unavailable');
});

function followupSummaryFixture() {
  const f=dialogFixture();
  vm.runInContext(read('src/FollowupForms.html').replace(/^<script>\s*/,'').replace(/<\/script>\s*$/,''),f.c);
  f.host=f.nodes['[data-lead-call-summary]'];
  return f;
}

test('follow-up counts display cached history immediately and refresh only the selected lead',async()=>{
  const f=followupSummaryFixture();let finish;
  f.c.api.getFollowupHistory=filter=>{assert.equal(filter.leadId,'lead');return new Promise(resolve=>finish=resolve);};
  const loading=f.c._refreshFollowupCallSummary(f.overlay,'lead',{followupHistory:[
    {'Lead ID':'lead','Contact Mode':'Call Connected'},
    {'Lead ID':'other','Contact Mode':'Not Picked'}
  ]});
  assertSummary(f.host.innerHTML,1,0);
  finish([{'Lead ID':'lead','Contact Mode':'Not Picked'}]);await loading;
  assertSummary(f.host.innerHTML,0,1);
});

test('switching or clearing the follow-up client ignores late call counts',async()=>{
  const f=followupSummaryFixture(),pending={};
  f.c.api.getFollowupHistory=({leadId})=>new Promise(resolve=>pending[leadId]=resolve);
  const first=f.c._refreshFollowupCallSummary(f.overlay,'first');await new Promise(setImmediate);
  const second=f.c._refreshFollowupCallSummary(f.overlay,'second');await new Promise(setImmediate);
  pending.second([]);await second;
  pending.first([{'Lead ID':'first','Contact Mode':'Call Connected'}]);await first;
  assertSummary(f.host.innerHTML,0,0);
  const third=f.c._refreshFollowupCallSummary(f.overlay,'third');await new Promise(setImmediate);
  await f.c._refreshFollowupCallSummary(f.overlay,'');
  pending.third([{'Lead ID':'third','Contact Mode':'Not Picked'}]);await third;
  assert.equal(f.host.hidden,true);assert.equal(f.host.innerHTML,'');
});

test('follow-up count refresh respects dismissal, session changes and failed reads',async()=>{
  for(const change of [f=>f.overlay.remove(),f=>f.invalidate()]) {
    const f=followupSummaryFixture();let finish;
    f.c.api.getFollowupHistory=()=>new Promise(resolve=>finish=resolve);
    const loading=f.c._refreshFollowupCallSummary(f.overlay,'lead');await new Promise(setImmediate);
    change(f);finish([]);await loading;
    assertSummary(f.host.innerHTML,'loading','loading');
  }
  const f=followupSummaryFixture();f.c.api.getFollowupHistory=async()=>{throw Error('Offline');};
  await f.c._refreshFollowupCallSummary(f.overlay,'lead');
  assert.equal(f.host.textContent,'· Call counts unavailable');
});
