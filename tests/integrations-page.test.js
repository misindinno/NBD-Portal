// The Integrations page must not re-render (blank and redraw) on every background
// sync: only when the active tab's data changed, and never while someone edits.
const test = require('node:test'), assert = require('node:assert/strict');
const vm = require('node:vm'), fs = require('node:fs'), path = require('node:path');
const read = file => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
const scripts = file => [...read(file).matchAll(/<script>([\s\S]*?)<\/script>/g)].map(match => match[1]).join('\n');

function page() {
  const nodes = new Map();
  let bodyWrites = 0;
  const node = id => {
    if (!nodes.has(id)) {
      let html = '';
      nodes.set(id, {
        id, dataset: {}, hidden: true, textContent: '', scrollTop: 0, children: [],
        get innerHTML() { return html; },
        set innerHTML(value) { if (id === 'int-body') bodyWrites++; html = String(value); },
        contains: target => target === nodes.get('focus-input') && id === 'int-body',
        querySelector: () => null, addEventListener() {}, scrollIntoView() {}
      });
    }
    return nodes.get(id);
  };
  const document = { activeElement: null, querySelector: () => null, body: { contains: () => true } };
  const leadData = {
    config: { sources: { INDIAMART: { enabled: true }, META: { enabled: false }, CUSTOM: { enabled: false } } },
    counts: { total: 1, SUCCESS: 1 }, sourceStats: {}, recent: {}, health: {}, queue: { items: [] }, deliveries: [], audit: [],
    users: [], stages: [], catalog: [], secrets: {}, endpoints: {}
  };
  const callyzer = { enabled: true, url: 'https://example.test/exec?webhook=callyzer', timeZone: 'Asia/Kolkata', users: [], deliveries: [] };
  const context = vm.createContext({
    console, JSON, Promise, setTimeout, clearInterval, setInterval: () => 1, Date, Object, Array, Number, String, Set, Map,
    document, window: { scrollY: 0, scrollTo() {} },
    App: { currentPage: 'webhooks' },
    el: id => (id === 'integrations-root' && !nodes.has('integrations-root') ? null : node(id)),
    escapeHtml: value => String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'),
    renderIcons() {}, toast() {}, setButtonLoading() {}, resetButtonLoading() {},
    pagePreviewRead: async () => JSON.parse(JSON.stringify(callyzer)),
    api: { getLeadIntake: async () => JSON.parse(JSON.stringify(leadData)), getCallWebhook: async () => JSON.parse(JSON.stringify(callyzer)) }
  });
  vm.runInContext(scripts('src/LeadIntake.html') + '\n' + scripts('src/Webhooks.html'), context);
  // The shell is built from markup in a real browser; register its nodes here.
  context._ensureIntegrationsShell = () => ['integrations-root', 'int-tabs', 'int-body', 'int-updated', 'int-savebar', 'content'].forEach(node);
  return { context, node, nodes, document, callyzer, leadData, writes: () => bodyWrites };
}

test('background syncs with unchanged data never redraw the Integrations page', async () => {
  const p = page();
  await p.context.loadWebhooks();
  const afterLoad = p.writes();
  assert.ok(afterLoad >= 1, 'initial render happens');
  for (let i = 0; i < 5; i++) {
    await p.context.loadWebhooks(JSON.parse(JSON.stringify(p.callyzer)));
    await p.context.loadLeadIntake({});
  }
  assert.equal(p.writes(), afterLoad, 'identical sync results leave the page untouched');
  assert.notEqual(p.node('int-body').innerHTML, '', 'the page is never blank');

  p.callyzer.deliveries.push({ deliveryId: 'd1', receivedAt: '2026-12-09 11:45:00', status: 'Completed' });
  await p.context.loadWebhooks(JSON.parse(JSON.stringify(p.callyzer)));
  assert.equal(p.writes(), afterLoad + 1, 'changed data updates the active tab once');
  assert.match(p.node('int-body').innerHTML, /11:45:00/);
});

test('syncs wait while lead source settings have unsaved edits, then apply on demand', async () => {
  const p = page();
  await p.context.loadWebhooks();
  vm.runInContext("IntegrationsPage.tab = 'INDIAMART'; LeadIntakeUI.dirty = true;", p.context);
  p.context.renderIntegrations({ force: true });
  const before = p.writes();
  p.leadData.sourceStats = { INDIAMART: { total: 9, created: 9, existing: 0, review: 0, failed: 0, waiting: 0 } };
  await p.context.loadLeadIntake({});
  assert.equal(p.writes(), before, 'no redraw while editing');
  assert.equal(vm.runInContext('IntegrationsPage.pending', p.context), true);
  assert.equal(p.node('int-savebar').hidden, false, 'the save bar shows unsaved changes');
  vm.runInContext('LeadIntakeUI.dirty = false;', p.context);
  p.context.renderIntegrations({});
  assert.equal(p.writes(), before + 1, 'the held update is applied once editing ends');
});
