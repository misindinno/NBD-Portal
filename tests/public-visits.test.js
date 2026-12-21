const test=require('node:test'), assert=require('node:assert/strict'), fs=require('node:fs'), vm=require('node:vm');
test('default visit pages load only IDs and the requested row span across gaps',()=>{
  const {c,rows,allow}=setup();
  allow();
  for(let i=1;i<=105;i++) rows.push([i===3?'':String(i),'','',String(i)]);
  const sheet=c.getSheet(), original=sheet.getRange, ranges=[];
  sheet.getRange=(...args)=>{ranges.push(args);return original(...args);};
  const data=c.apiVisitManagement('t',{page:3}).data;
  assert.equal(data.total,104);
  assert.deepEqual(Array.from(data.rows,r=>r['Visit ID']),['5','4','2','1']);
  assert.deepEqual(ranges,[[2,1,105,1],[2,1,5,11]]);
});
function setup(){
 const rows=[], props={}, cache={}, clients=[{'Lead ID':'client-1','Company Name':'Test Client',Phone:'PRIVATE',Email:'PRIVATE'}];let allowed=false;
 const sheet={getLastRow:()=>rows.length+1,getMaxRows:()=>1000,getRange(r,c,h,w){return {getDisplayValues:()=>rows.slice(r-2,r-2+h).map(a=>a.slice(c-1,c-1+w).map(String)),setValues(v){v.forEach((a,i)=>{rows[r-2+i]=rows[r-2+i]||[];a.forEach((x,j)=>rows[r-2+i][c-1+j]=x);});},createTextFinder(value){return {matchEntireCell(){return this;},matchCase(){return this;},useRegularExpression(){return this;},findNext(){const i=rows.findIndex(a=>String(a[c-1])===value);return i<0?null:{getRow:()=>i+2};}};}};}};
 const c=vm.createContext({assertServerContext_(){},safeInitHeaders(){},getSheet:()=>sheet,SHEET_NAMES:{LEADS:'leads'},getAllRows:()=>clients,_isArchivedLead_:()=>false,
  apiGuard_:(_,f)=>f(),respond:(data,error)=>({success:!error,data,error}),PropertiesService:{getScriptProperties:()=>({getProperty:k=>props[k],setProperty:(k,v)=>props[k]=v})},
  LockService:{getScriptLock:()=>({tryLock:()=>true,waitLock(){},releaseLock(){}})},CacheService:{getScriptCache:()=>({get:k=>cache[k],put:(k,v)=>cache[k]=v})},
  SpreadsheetApp:{flush(){}},generateUUID:()=> 'visit-'+rows.length,now:()=> '2026-10-16 12:00:00',ScriptApp:{getService:()=>({getUrl:()=> 'https://script.google.com/macros/s/test/exec'})},_requireModule(m){assert.equal(m,'VisitManagement');if(!allowed)throw Error('SESSION_EXPIRED');return {id:'u1'};}});
 c.leadOnHold_=vm.runInNewContext(fs.readFileSync('src/server/ArchitectureCore.js','utf8')+'\nleadOnHold_');
 vm.runInContext(fs.readFileSync('src/server/PublicVisitService.js','utf8'),c);
 return {c,rows,props,cache,allow:()=>allowed=true};
}
const payload={requestId:'abcdefghijklmnopqrstuvwx',clientId:'client-1',visitDate:'2026-10-16',remarks:'Visit requested'};
test('anonymous selector exposes only client IDs and names',()=>{const {c}=setup();const d=c.apiPublicVisitOptions().data;assert.deepEqual(Object.keys(d.clients[0]).sort(),['id','name']);assert.equal(d.clients[0].name,'Test Client');});
test('public create and retry persist one record and expose no record data',()=>{const {c,rows}=setup();for(let i=0;i<2;i++)assert.equal(c.apiSubmitPublicVisit(payload).success,true);assert.equal(rows.length,1);assert.equal(rows[0][6],'New');assert.deepEqual(Object.keys(c.apiSubmitPublicVisit(payload).data).sort(),['accepted','reference']);});
test('public cannot forge client name, status, manager notes or formulas',()=>{const {c,rows}=setup();c.apiSubmitPublicVisit({...payload,status:'Completed',clientName:'fake',notes:'fake',remarks:'=IMPORTXML("bad")'});assert.equal(rows[0][3],'Test Client');assert.equal(rows[0][6],'New');assert.equal(rows[0][7],'');assert.ok(rows[0][5].startsWith("'="));});
test('invalid dates, missing clients, oversize input, honeypot and pause do not write',()=>{const {c,rows,props}=setup();assert.throws(()=>c.apiSubmitPublicVisit({...payload,visitDate:'2026-02-30'}),/valid visit date/);assert.throws(()=>c.apiSubmitPublicVisit({...payload,remarks:'x'.repeat(2001)}));assert.throws(()=>c.apiSubmitPublicVisit({...payload,website:'spam'}));assert.equal(c.apiSubmitPublicVisit({...payload,clientId:'missing'}).success,false);props.PUBLIC_VISIT_PAUSED='true';assert.equal(c.apiSubmitPublicVisit(payload).success,false);assert.equal(c.apiPublicVisitOptions().data.clients.length,0);assert.equal(rows.length,0);});
test('management, updates and settings require permission before sheet access',()=>{const {c}=setup();assert.throws(()=>c.apiVisitManagement('',{}),/SESSION_EXPIRED/);assert.throws(()=>c.apiUpdateManagedVisit('',{}),/SESSION_EXPIRED/);assert.throws(()=>c.apiSetPublicVisitEnabled('',true),/SESSION_EXPIRED/);});
test('management filters visits and rejects stale updates',()=>{const {c,rows,allow}=setup();c.apiSubmitPublicVisit(payload);allow();assert.equal(c.apiVisitManagement('t',{search:'test'}).data.total,1);assert.equal(c.apiUpdateManagedVisit('t',{id:rows[0][0],status:'Completed',notes:'Done',updatedAt:'old'}).success,false);assert.equal(c.apiUpdateManagedVisit('t',{id:rows[0][0],status:'Completed',notes:'Done',updatedAt:rows[0][9]}).success,true);assert.equal(c.apiVisitManagement('t',{status:'New'}).data.total,0);});
test('new route is granted explicitly without reviving retired Visits permissions',()=>{const c=vm.createContext({});vm.runInContext(fs.readFileSync('src/server/AuthService.js','utf8'),c);assert.deepEqual(Array.from(c.parseUserModules('Visits,VisitManagement')),['VisitManagement']);const form=fs.readFileSync('src/PublicVisitForm.html','utf8');assert.match(form,/apiSubmitPublicVisit/);assert.doesNotMatch(form,/apiBootstrapData|AuthToken|type="password"/);});
