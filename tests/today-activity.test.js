'use strict';
const test = require('node:test'), assert = require('node:assert/strict'), vm = require('node:vm'), fs = require('node:fs'), path = require('node:path');
const { todayData, todayConfig, escapeHtml } = require('./helpers/today-fixture');
const source = fs.readFileSync(path.join(__dirname, '../src/Today.html'), 'utf8').match(/<script>([\s\S]*?)<\/script>/)[1];
const plain = value => JSON.parse(JSON.stringify(value));
function fixture() {
  const data = todayData(), nodes = {};
  for (const id of ['today-page', 'today-wrap', 'content', 'td-from', 'td-to', 'td-user', 'td-type', 'td-group', 'td-tbody', 'td-cards', 'td-row-count', 'td-group-summary', 'td-card-filter-chip', 'td-range-tabs']) nodes[id] = { value: '', innerHTML: '', textContent: '', scrollIntoView() {} };
  const c = vm.createContext({ console, Intl, Date, Option: function(text, value) { return { text, value }; }, window: {}, document: { querySelector: () => null }, el: id => nodes[id] || null,
    App: { currentPage: 'today', user: { role: 'ADMIN', id: 'u1' }, config: todayConfig() }, AppCache: { getRows: k => data[k] || [], setRows: (k, v) => { data[k] = v; }, clear: () => { for (const k in data) data[k] = []; } }, AppLookup: { stageName: v => v },
    AuthToken: { get: () => 'synthetic' }, escapeHtml, remarkHtml: escapeHtml, icon: () => '', renderIcons() {}, _fmtDate: v => String(v || '').slice(0, 10), localDateInputValue: d => d ? d.toISOString().slice(0, 10) : '2026-11-20', formatDate: escapeHtml, formatDateTime: escapeHtml
  });
  vm.runInContext(source, c);
  c._todayChartType = c._todayChartTrend = c._todayChartContactMode = () => {};
  return { c, data, nodes, run: code => vm.runInContext(code, c) };
}
function card(f, key) {
  const start = f.nodes['td-cards'].innerHTML.indexOf(`_todayCardClick('${key}')`);
  assert.ok(start >= 0, 'card exists: ' + key);
  return Number(f.nodes['td-cards'].innerHTML.slice(start).match(/fu-kpi-value">(\d+)/)[1]);
}

test('disqualified activity retains company/source and source grouping without adding active leads or changing cards', () => {
  const f=fixture();
  f.data.activityLogs.push({'Lead ID':'moved','Log ID':'moved-log','Action Type':'Stage Change','Old Value':'Open','New Value':'Disqualified','Created At':'2026-11-20 10:00:00','Created By':'u1'});
  f.c._todayApply();
  const before=['pending','newleads','won','lost','disqualified'].map(key=>card(f,key));
  f.data.activityLogs.at(-1)._leadDisplay={'Company Name':'Moved <client>',Source:'Trade <show>',City:'Delhi'};
  f.nodes['td-group'].value='lead:Source';f.c._todayCardClick('disqualified');
  assert.match(f.nodes['td-tbody'].innerHTML,/Moved &lt;client&gt;/);
  assert.match(f.nodes['td-tbody'].innerHTML,/Trade &lt;show&gt;/);
  assert.equal(f.nodes['td-group-summary'].textContent,'1 groups · 1 records · 1 unique leads');
  assert.deepEqual(['pending','newleads','won','lost','disqualified'].map(key=>card(f,key)),before);
  assert.equal(f.data.leads.some(row=>row['Lead ID']==='moved'),false);
  delete f.data.activityLogs.at(-1)._leadDisplay;f.c._todayApply();
  assert.doesNotMatch(f.nodes['td-tbody'].innerHTML,/Moved &lt;client&gt;|Trade &lt;show&gt;/);
});
test('eleven main cards include dated outcomes; Won matches its drilldown', () => {
  const f = fixture(); f.c._todayApply();
  assert.equal((f.nodes['td-cards'].innerHTML.match(/<button /g) || []).length, 11);
  assert.equal(card(f, 'won'), 3); assert.equal(card(f, 'connected'), 4);
  f.c._todayCardClick('won'); assert.equal(f.nodes['td-row-count'].textContent, 3);
  assert.doesNotMatch(f.nodes['td-tbody'].innerHTML, /Example old/);
  f.nodes['td-user'].value = 'u1'; f.c._todayApply(); assert.equal(card(f, 'won'), 2); assert.equal(f.nodes['td-row-count'].textContent, 2);
  f.nodes['td-from'].value = f.nodes['td-to'].value = '2026-11-18'; f.c._todaySetRange('custom');
  assert.equal(card(f, 'won'), 1); assert.equal(f.run('_todayCardFilter'), 'won'); assert.match(f.nodes['td-tbody'].innerHTML, /Example old/);
});
test('Won excludes unrelated edits, no-op Won changes and old current status; resolves configured stages', () => {
  const f = fixture(), base = { 'Lead ID': '1', 'Action Type': 'Stage Change', 'Old Value': 'Open', 'New Value': 'won-stage', 'Created At': '2026-11-20 09:00:00' };
  const logs = [base, base, { ...base, 'Lead ID': '001' }, { ...base, 'Lead ID': 'x', 'Action Type': 'Edit', 'Field Name': 'Remark' }, { ...base, 'Lead ID': 'y', 'Old Value': 'won-stage' }, { ...base, 'Lead ID': 'z', 'New Value': 'Disqualified' }];
  assert.deepEqual(plain(f.c._todayStatusRows(logs, 'Won')).map(r => r['Lead ID']), ['1', '001']);
});

test('Lost and Disqualified count unique transitions in the selected dates and user scope, preserving grouping', () => {
  for (const [key, status] of [['lost', 'Lost'], ['disqualified', 'Disqualified']]) {
    const f = fixture();
    f.c.App.config.stages.push({ 'Stage ID': 'outcome-stage', 'Stage Name': 'Closed outcome', 'Stage Outcome': status });
    const row = { 'Lead ID': '001', 'Created By': 'u1', 'Created At': '2026-11-20 09:00:00', 'Action Type': 'Stage Change', 'Old Value': 'Open', 'New Value': 'outcome-stage' };
    f.data.activityLogs = [row, { ...row, 'Created At': '2026-11-20 12:00:00' }, { ...row, 'Lead ID': '1' }, { ...row, 'Lead ID': '002', 'Created By': 'u2' }, { ...row, 'Lead ID': 'old', 'Created At': '2026-11-18 10:00:00' }, { ...row, 'Lead ID': 'noop', 'Old Value': status }, { ...row, 'Lead ID': 'unrelated', 'Action Type': 'Edit Remark' }];
    f.nodes['td-group'].value = 'lead:City'; f.c._todayCardClick(key);
    assert.equal(card(f, key), 3); assert.equal(f.nodes['td-row-count'].textContent, 3);
    assert.equal(f.nodes['td-group-summary'].textContent, '3 groups · 3 records · 3 unique leads');
    assert.match(f.nodes['td-card-filter-chip'].innerHTML, new RegExp(status));
    f.nodes['td-user'].value = 'u1'; f.c._todayApply(); assert.equal(card(f, key), 2); assert.equal(f.nodes['td-row-count'].textContent, 2);
    f.nodes['td-from'].value = f.nodes['td-to'].value = '2026-11-18'; f.c._todaySetRange('custom');
    assert.equal(card(f, key), 1); assert.equal(f.nodes['td-row-count'].textContent, 1); assert.equal(f.nodes['td-group'].value, 'lead:City'); assert.equal(f.run('_todayCardFilter'), key);
    f.nodes['td-from'].value = f.nodes['td-to'].value = '2025-01-01'; f.c._todayApply(); assert.equal(card(f, key), 0); assert.match(f.nodes['td-tbody'].innerHTML, /No activity/);
  }
});
test('activity dates respect India midnight for ISO instants and preserve Sheet-local dates', () => {
  const { c } = fixture();
  assert.equal(c._todayActivityDay('2026-11-19T18:29:59Z'), '2026-11-19');
  assert.equal(c._todayActivityDay('2026-11-19T18:30:00Z'), '2026-11-20');
  assert.equal(c._todayActivityDay('2026-11-20T00:00:00+05:30'), '2026-11-20');
  assert.equal(c._todayActivityDay('2026-11-20 00:00:00'), '2026-11-20');
  assert.equal(c._todayActivityDay('invalidTtimeZ'), '');
});
test('grouping counts every filtered record and distinct stable lead IDs without merging names', () => {
  const f = fixture(); f.nodes['td-group'].value = 'lead:City'; f.c._todayCardClick('connected');
  assert.equal(f.nodes['td-group-summary'].textContent, '3 groups · 4 records · 3 unique leads');
  assert.match(f.nodes['td-tbody'].innerHTML, /Delhi<span>2 records · 1 unique leads/);
  assert.match(f.nodes['td-tbody'].innerHTML, /\(Not set\)/);
  f.nodes['td-user'].value = 'u1'; f.nodes['td-type'].value = 'Call'; f.c._todayApply();
  assert.equal(f.nodes['td-group-summary'].textContent, '1 groups · 2 records · 1 unique leads');
  f.c._todayCardClick('productive'); assert.equal(f.nodes['td-user'].value, 'u1'); assert.equal(f.nodes['td-type'].value, 'Call'); assert.equal(f.nodes['td-group'].value, 'lead:City');
  assert.equal(f.nodes['td-row-count'].textContent, 2);
  f.c._todayCardClick('productive'); assert.equal(f.run('_todayCardFilter'), ''); assert.equal(f.nodes['td-user'].value, 'u1');
});
test('group fields include available custom values and omit hidden/internal/secrets; hostile labels remain text', () => {
  const f = fixture(); Object.assign(f.data.leads[0], { 'Custom region': '<img src=x onerror=alert(1)>', Hidden: 'private', Token: 'sensitive', _metadata: 'internal' });
  f.c.App.config.leadFields = [{ 'Column Key': 'Hidden', 'Is Visible': false }];
  const keys = f.c._todayGroupFields().map(r => r.key);
  assert.ok(keys.includes('lead:Custom region')); assert.ok(!keys.includes('lead:Hidden')); assert.ok(!keys.includes('lead:Token')); assert.ok(!keys.includes('lead:_metadata'));
  f.nodes['td-group'].value = 'lead:Custom region'; f.c._todayCardClick('calls');
  assert.match(f.nodes['td-tbody'].innerHTML, /&lt;img/); assert.doesNotMatch(f.nodes['td-tbody'].innerHTML, /<img/);
});
test('group by raw activity fields keeps log metadata; zero results and explicit Clear work', () => {
  const f = fixture(); f.nodes['td-group'].value = 'activity:Log ID'; f.c._todayCardClick('won');
  assert.match(f.nodes['td-tbody'].innerHTML, /l2<span>/);
  f.nodes['td-from'].value = f.nodes['td-to'].value = '2025-01-01'; f.c._todaySetRange('custom');
  assert.equal(f.nodes['td-group-summary'].textContent, '0 groups · 0 records · 0 unique leads'); assert.match(f.nodes['td-tbody'].innerHTML, /No activity/);
  f.c._todayClearFilters(); assert.equal(f.run('_todayCardFilter'), ''); assert.equal(f.nodes['td-group'].value, ''); assert.equal(f.c.window._todayRange, 'today');
});
test('grouping by actor resolves IDs and emails; missing lead data stays unlinked', () => {
  const f = fixture(), groups = f.c._todayGroupRows([{ 'Created By': 'u1' }, { 'Done By': 'one@example.test' }], 'agent', {}, { u1: 'Agent One', 'one@example.test': 'Agent One' });
  assert.equal(groups.length, 1); assert.equal(groups[0].rows.length, 2);
  const missing = f.c._todayGroupRows([{ 'Lead ID': 'unavailable' }], 'lead:City', {}, {}); assert.equal(missing[0].label, '(Not set)');
});
test('out-of-order snapshot responses and navigation away cannot repaint or replace scoped data', async () => {
  const f = fixture(), pending = []; let renders = 0;
  f.c._renderToday = () => { renders++; }; f.c.pagePreviewRead = () => new Promise(resolve => pending.push(resolve));
  const first = f.c.loadToday(), second = f.c.loadToday();
  pending[1]({ leads: [{ 'Lead ID': 'newer' }] }); await second;
  pending[0]({ leads: [{ 'Lead ID': 'older' }] }); await first;
  assert.equal(f.data.leads[0]['Lead ID'], 'newer'); assert.equal(renders, 1);
  const third = f.c.loadToday(); f.c.App.currentPage = 'leads'; pending[2]({ leads: [] }); await third;
  assert.equal(f.data.leads[0]['Lead ID'], 'newer'); assert.equal(renders, 1);
});


test('Today retains closed disqualified remarks only for authorized moved leads', () => {
  const source=fs.readFileSync(path.join(__dirname,'../src/server/SheetReadApiService.js'),'utf8');
  const c=vm.createContext({Logger:{log(){}},dqEnabled_:()=>true,
    dqVisibleLeads_:user=>user.id==='owner'?[{'Lead ID':'moved','Assigned To':'owner','Company Name':'Moved client',City:'Delhi',Source:'Trade show',Phone:'private'}]:[]
  });
  vm.runInContext(source,c);
  const base={'Lead ID':'moved','Follow-up ID':'f','History ID':'h','Done Date':'2026-11-20','Status After':'Closed',Remark:'Saved remark'};
  const rows=[base,base,{...base,'History ID':'old','Status After':'Open'},{...base,'History ID':'foreign','Lead ID':'foreign'},{...base,'History ID':'pending','Done Date':''},{...base,'History ID':'blank',Remark:' '}];
  const result=plain(c._todayDisqualifiedHistory_(rows,{}, {id:'owner'}));
  assert.equal(result.length,1);
  assert.equal(result[0]._leadDisplay['Company Name'],'Moved client');
  assert.equal(result[0]._leadDisplay.Phone,undefined);
  assert.equal(result[0]._retainedOwner,'owner');
  assert.equal(c._todayDisqualifiedHistory_(rows,{}, {id:'other'}).length,0);
  assert.equal(c._todayDisqualifiedHistory_(rows,{moved:true}, {id:'owner'}).length,0);
  c.dqVisibleLeads_=()=>{throw Error('temporarily unavailable');};
  assert.equal(c._todayDisqualifiedHistory_(rows,{}, {id:'owner'}).length,0);
});
test('closed remark stays in Working, respects owner and is never pending',()=>{
  const f=fixture();
  f.c._todayApply();
  const before=card(f,'pending');
  f.data.followupHistory.push({'Lead ID':'moved','History ID':'h','Done By':'another-actor',
    'Created At':'2026-11-20 10:00:00','Done Date':'2026-11-20','Follow-up Type':'Call','Contact Mode':'Call Connected','Status After':'Closed',Remark:'Saved closed remark',
    _leadDisplay:{'Company Name':'Moved client',Source:'Trade show',City:'Delhi'},_retainedOwner:'u1'});
  f.nodes['td-user'].value='u1';f.nodes['td-group'].value='lead:Source';f.c._todayApply();
  assert.match(f.nodes['td-tbody'].innerHTML,/Saved closed remark/);
  assert.match(f.nodes['td-tbody'].innerHTML,/Moved client/);
  assert.doesNotMatch(f.nodes['td-tbody'].innerHTML,/data-lead-id="moved"/);
  assert.equal(f.data.leads.some(lead=>lead['Lead ID']==='moved'),false);
  f.nodes['td-user'].value='';f.c._todayApply();
  assert.equal(card(f,'pending'),before);
  f.c._todayCardClick('pending');
  assert.doesNotMatch(f.nodes['td-tbody'].innerHTML,/Saved closed remark/);
});
