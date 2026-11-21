const test = require('node:test'), assert = require('node:assert/strict'), vm = require('node:vm');
const { read } = require('./helpers/lead-cache-fixture');
const escapeHtml = value => String(value ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

function fixture() {
  const nodes = new Map(['content', 'dq-search', 'dq-count', 'dq-refresh', 'dq-status'].map(id => [id, { value: '', addEventListener() {} }]));
  const detail = {}, close = {};
  const modal = { style: {}, open: false, querySelector: selector => selector === '#dq-detail' ? detail : close,
    showModal() { this.open = true; }, close() { this.open = false; }, remove() {} };
  let table;
  const c = vm.createContext({ App: { currentPage: 'disqualified', user: { role: 'SALES' }, config: { users: [] } },
    el: id => nodes.get(id), escapeHtml, remarkHtml: escapeHtml, leadPhonesHTML: () => '',
    toast: message => { throw Error(message); }, document: { createElement: () => modal, body: { append() {} } },
    Tabulator: function(_selector, options) {
      table = this; this.options = options; nodes.set('dq-table', {});
      this.on = (_event, fn) => { this.ready = fn; };
      this.replaceData = async rows => { this.options.data = rows; };
      this.setFilter = matches => { this.visible = this.options.data.filter(matches); };
    }
  });
  vm.runInContext(read('src/Disqualified.html').replace(/^<script>\s*/, '').replace(/<\/script>\s*$/, ''), c);
  return { c, nodes, detail, table: () => table };
}

test('disqualified table exposes the stored lead source and source search stays correct after refresh', async () => {
  const f = fixture();
  const leads = [{ 'Lead ID': 'a', 'Company Name': 'Alpha', Source: 'Google' },
    { 'Lead ID': 'b', 'Company Name': 'Beta', Source: 'Referral' }, { 'Lead ID': 'c', 'Company Name': 'Gamma' }];
  await f.c.loadDisqualified({ leads }); f.table().ready();
  const column = f.table().options.columns.find(column => column.field === 'Source');
  assert.equal(column.title, 'Lead Source'); assert.equal(column.formatter, 'plaintext');
  f.nodes.get('dq-search').value = 'gOoGlE'; f.c.dqFilter();
  assert.equal(f.table().visible.length, 1); assert.equal(f.table().visible[0]['Lead ID'], 'a');
  assert.equal(f.nodes.get('dq-count').textContent, '1 leads');
  await f.c.loadDisqualified({ leads: [...leads, { 'Lead ID': 'd', Source: 'Google' }] });
  assert.equal(f.table().visible.length, 2); assert.equal(f.nodes.get('dq-count').textContent, '2 leads');
  f.nodes.get('dq-search').value = 'absent'; f.c.dqFilter();
  assert.equal(f.table().visible.length, 0); assert.equal(f.nodes.get('dq-count').textContent, '0 leads');
});

test('history detail displays the acquisition source safely, never the origin portal as a substitute', async () => {
  const f = fixture();
  f.c.pagePreviewRead = async () => ({ lead: { Source: '<img src=x onerror=alert(1)>', 'Origin Portal': 'LQ Portal' }, followups: [], history: [] });
  await f.c.openDisqualified('a');
  assert.match(f.detail.innerHTML, /<b>Source<\/b>/);
  assert.match(f.detail.innerHTML, /&lt;img src=x onerror=alert\(1\)&gt;/);
  assert.doesNotMatch(f.detail.innerHTML, /<img|LQ Portal/);
  f.c.pagePreviewRead = async () => ({ lead: { 'Origin Portal': 'LQ Portal' }, followups: [], history: [] });
  await f.c.openDisqualified('b');
  assert.doesNotMatch(f.detail.innerHTML, /<b>Source<\/b>|LQ Portal|undefined/);
});

test('pipeline cards render central lead sources as escaped text and omit genuinely absent values', () => {
  const source = read('src/Pipeline.html');
  const c = vm.createContext({ escapeHtml, _isOverdue: () => ({}), _priorityEdge: () => '', userMap: {},
    leadPhonesHTML: () => '', App: { user: { role: 'SALES' } }, hasModule: () => false });
  vm.runInContext(source.slice(source.indexOf('  function renderCard('), source.indexOf('  function _hexToRgb(')), c);
  const card = c.renderCard({ 'Lead ID': 'a', 'Company Name': 'Alpha', Source: 'Google <script>', _centralDisqualified: true });
  assert.match(card, /Lead Source:<\/b> Google &lt;script&gt;/);
  assert.doesNotMatch(card, /<script>|pc-act-delete|pc-act-archive/);
  assert.doesNotMatch(c.renderCard({ 'Lead ID': 'b' }), /Lead Source:|undefined/);
});
