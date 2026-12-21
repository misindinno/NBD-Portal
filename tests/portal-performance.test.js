const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const vm = require('node:vm');

test('only busy remark commits are retried immediately with the identical operation',async()=>{
  const app=fs.readFileSync('src/AppCore.html','utf8');
  const read=app.slice(app.indexOf('  async _read(fn,'),app.indexOf('  async _readOnce('));
  const ctx=vm.createContext({AuthToken:{generation:1},setTimeout:fn=>fn()});
  const api=vm.runInContext('const api={'+read+'};api',ctx);
  const command={action:'apiSaveFollowupRemark',id:'sample'};
  let calls=0;
  api._readOnce=async (_,token,item)=>{
    calls++;
    assert.equal(item,command);
    if(calls===1) throw Object.assign(new Error('busy'),{code:'REMARK_BUSY'});
    return 'ok';
  };
  assert.equal(await api._read('apiSyncPush','t',command),'ok');
  assert.equal(calls,2);
  api._readOnce=async()=>{calls++;throw Error('uncertain');};
  await assert.rejects(api._read('apiSyncPush','t',command),/uncertain/);
  assert.equal(calls,3);
});

function fixture(files, globals) {
  const ctx = vm.createContext(globals);
  for (const file of files) vm.runInContext(fs.readFileSync('src/server/' + file + '.js','utf8'),ctx);
  return ctx;
}

test('credentials verify for new and legacy records without a sheet write', () => {
  const row = {'Email Address':'user@example.test','Is Active':true};
  const c = fixture(['AuthService'], {getAllRows:()=>[row], SHEET_NAMES:{USERS:'users'},
    Utilities:{getUuid:crypto.randomUUID, DigestAlgorithm:{SHA_256:'sha256'},
      newBlob:value=>({getBytes:()=>Buffer.from(value)}),
      computeDigest:(algo,value)=>Array.from(crypto.createHash(algo).update(Array.isArray(value)?Buffer.from(value):value).digest())}});
  const password = 'sample-value';
  const record = c.staffPasswordRecord_(password);
  assert.match(record,/^v2\$/);
  for (const stored of [password,c._hashPassword(password),record]) {
    row.Password = stored;
    assert.equal(c.validateUserPassword_(row['Email Address'],password),row);
    assert.equal(c.validateUserPassword_(row['Email Address'],'wrong'),null);
    assert.equal(row.Password,stored);
  }
});

test('staff access is resolved once per request and rechecked after changes or row moves', () => {
  const email='user@example.test', cache=new Map(), calls=[];
  const staff=[['ID','Email Address','Permission','Is Active'],['u',email,'ADMIN',true]];
  const grants=[];
  const c=fixture(['AuthService','SheetReadApiService'], {
    CLIENT_CONFIG:{PORTAL_KEY:'LQ'}, SHEET_NAMES:{USERS:'users',USER_PORTAL_ACCESS:'access'},
    REQUEST_CONTEXT_:{}, USER_DATABASE_SPREADSHEET_ID:'staff', respond:(data,error)=>({data,error}),
    normalizeSheetName:x=>x, isUserDatabaseSheet:name=>name==='access', _a1Sheet_:x=>x,
    leadCacheDigest_:JSON.stringify, _columnLetter_:()=> 'B',
    CacheService:{getScriptCache:()=>({get:k=>cache.get(k),put:(k,v)=>cache.set(k,v)})},
    Sheets:{Spreadsheets:{Values:{batchGet:(id,{ranges})=>{
      calls.push(ranges.length);
      const rows=ranges.length===2 ? [staff,grants] :
        [[staff[0]],staff.map(r=>[r[1]]),[staff[1]],[grants[0]],grants.map(r=>r.slice(1,4)),[grants[1]]];
      return {valueRanges:rows.map(values=>({values}))};
    }}}}
  });
  grants.push(Array.from(c.portalAccessHeaders_()),['a','u',email,'LQ','SALES','','','','',true]);
  const read=()=>c.getCurrentUserByEmail_(email,false,'targeted');
  assert.equal(read().data.role,'SALES');
  assert.equal(read().data.role,'SALES');
  assert.deepEqual(calls,[2]);
  c.REQUEST_CONTEXT_={};
  grants[1][9]=false;
  assert.equal(read().error,'ACCESS_DENIED');
  grants[1][9]=true;
  grants.splice(1,0,['b','v','other@example.test','LQ','ADMIN','','','','',true]);
  assert.equal(read().data.role,'SALES');
  assert.deepEqual(calls,[2,6,6,2]);
  c._invalidateReadCache_('access');
  grants[2][9]=false;
  assert.equal(read().error,'ACCESS_DENIED');
  assert.equal([...cache.values()].some(v=>/ADMIN|SALES|example/.test(v)),false);
});

test('ECS client search shares one query read and excludes inaccessible clients',()=>{
  let reads=0;
  const c=fixture(['EcsService'],{apiGuard_:(_,fn)=>fn(),respond:data=>data});
  c.ecsUser_=()=>({role:'SALES',id:'staff',email:'user@example.test'});
  c.ecsClientDirectory_=()=>Array.from({length:100},(_,id)=>({id,name:'sample '+id}));
  c.ecsRows_=()=>{reads++;return [{clientId:42,assignedTo:'staff'},{clientId:43,assignedTo:'other'}];};
  c._hasGlobalRead=()=>false;
  assert.deepEqual(Array.from(c.apiEcsClients('t','sample'),r=>r.id),[42]);
  assert.equal(reads,1);
});
