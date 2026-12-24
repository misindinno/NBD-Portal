const test = require('node:test'), assert = require('node:assert/strict');
const vm = require('node:vm'), fs = require('node:fs'), path = require('node:path');
const { leadIntakeFixture, indiamartPayload, metaNotification, INDIAMART_KEY, CUSTOM_KEY, PAGE_ID } = require('./helpers/lead-intake-fixture');

const newLeads = x => x.f.rows('LEAD_MASTER').filter(row => row['Lead ID'] !== 'L1');
const graphLead = (id, fields, extra = {}) => ({ status: 200, body: Object.assign({ id, created_time: '2026-12-09T06:00:00+0000', form_id: '555000111', field_data: fields }, extra) });

test('IndiaMART push creates one lead through saveLead with mapped fields, source and initial follow-up', () => {
  const x = leadIntakeFixture();
  const receipt = x.post({ webhook: 'indiamart', key: INDIAMART_KEY }, indiamartPayload());
  assert.deepEqual([receipt.success, receipt.code, receipt.accepted], [true, 'RECEIVED', 1]);
  assert.equal(x.inbox()[0].Status, 'RECEIVED', 'acknowledged only after the event row exists');
  assert.ok(x.triggers.some(t => t.getHandlerFunction() === 'processLeadIntakeQueue_'));

  x.work();
  const [lead] = newLeads(x);
  assert.equal(lead['Company Name'], 'Sample Enterprises');
  assert.equal(lead['Contact Person'], 'Sample Customer');
  assert.equal(lead.Phone, '9999999999');
  assert.equal(lead.Email, 'customer@example.com');
  assert.equal(lead.Source, 'IndiaMART');
  assert.equal(lead['Product Interest'], 'Sofa Fabric');
  assert.equal(lead['Stage ID'], 'S1');
  assert.equal(lead['Assigned To'], 'u1');
  assert.match(lead['Client Description'], /^Required upholstery fabric/);
  assert.match(lead['Client Description'], /Lead type: Buy Lead/);
  assert.match(lead['Client Description'], /Pincode: 110001/);
  assert.match(lead['Client Description'], /Reference: INDIAMART:621654886/);
  const event = x.inbox()[0];
  assert.deepEqual([event.Status, event.Outcome, event['Lead ID']], ['SUCCESS', 'CREATED', lead['Lead ID']]);
  assert.equal(x.f.rows('FOLLOWUPS').filter(row => row['Lead ID'] === lead['Lead ID']).length, 1, 'existing initial follow-up rule applies');
  assert.equal(x.f.rows('_SYNC_OPERATIONS').length, 1, 'commit receipt is the durable duplicate registry');
});

test('duplicate deliveries, same-request duplicates and re-delivery after cleanup never create a second lead', () => {
  const x = leadIntakeFixture();
  const params = { webhook: 'indiamart', key: INDIAMART_KEY };
  x.post(params, indiamartPayload());
  const second = x.post(params, indiamartPayload());
  assert.deepEqual([second.success, second.code, second.accepted, second.duplicates], [true, 'DUPLICATE', 0, 1]);
  assert.equal(Number(x.inbox()[0].Deliveries), 2);
  const other = { UNIQUE_QUERY_ID: '700', SENDER_MOBILE: '+91-9811100700', SENDER_EMAIL: 'other@example.com', SENDER_COMPANY: 'Other Traders' };
  const batch = x.post(params, [indiamartPayload(other), indiamartPayload(other)]);
  assert.deepEqual([batch.accepted, batch.duplicates], [1, 1]);
  x.work();
  assert.equal(newLeads(x).length, 2);
  assert.equal(x.post(params, indiamartPayload()).code, 'DUPLICATE');

  // Retention removed the queue rows; the commit receipt still blocks a new lead.
  x.aux.get('LEAD_INTAKE_INBOX').rows.splice(1);
  assert.equal(x.post(params, indiamartPayload()).accepted, 1);
  x.work();
  assert.equal(newLeads(x).length, 2);
  assert.equal(x.inbox()[0].Status, 'DUPLICATE');
});

test('an existing client (phone match) gets a New Enquiry log entry; their lead and history are untouched', () => {
  const x = leadIntakeFixture();
  const before = JSON.stringify(x.f.rows('LEAD_MASTER'));
  x.post({ webhook: 'indiamart', key: INDIAMART_KEY }, indiamartPayload({ UNIQUE_QUERY_ID: '900', SENDER_MOBILE: '+91-9000000000', SENDER_COMPANY: 'Another Name' }));
  x.work();
  assert.equal(JSON.stringify(x.f.rows('LEAD_MASTER')), before);
  const event = x.inbox()[0];
  assert.deepEqual([event.Status, event.Outcome, event['Lead ID']], ['SUCCESS', 'EXISTING_CLIENT', 'L1']);
  const log = x.f.rows('LEAD_ACTIVITY_LOGS').find(row => row['Lead ID'] === 'L1');
  assert.equal(log['Action Type'], 'New Enquiry');
  assert.match(log.Remark, /New IndiaMART enquiry \(Buy Lead\)/);
  assert.match(log.Remark, /Reference: INDIAMART:900/);
});

test('authentication, payload validation, detection and disabled sources are enforced before queueing', () => {
  const x = leadIntakeFixture();
  assert.equal(x.post({ webhook: 'indiamart', key: 'wrong' }, indiamartPayload()).code, 'UNAUTHORIZED');
  assert.equal(x.post({ webhook: 'indiamart' }, indiamartPayload()).code, 'UNAUTHORIZED');
  assert.equal(x.post({ webhook: 'indiamart', key: INDIAMART_KEY }, '{not json').code, 'INVALID_JSON');
  assert.equal(x.post({ webhook: 'leads', key: INDIAMART_KEY }, { hello: 'world' }).code, 'UNSUPPORTED_PAYLOAD');
  assert.equal(x.post({ webhook: 'indiamart', key: INDIAMART_KEY }, metaNotification([{ leadgenId: '12345678' }])).code, 'PAYLOAD_SOURCE_MISMATCH');
  assert.equal(x.post({ webhook: 'leads', key: CUSTOM_KEY }, indiamartPayload()).code, 'UNAUTHORIZED', 'a key for another source is rejected');
  assert.equal(x.post({ webhook: 'leads', key: INDIAMART_KEY }, indiamartPayload()).accepted, 1, 'universal endpoint detects IndiaMART');
  x.configure(config => { config.sources.CUSTOM.enabled = false; });
  assert.equal(x.post({ webhook: 'custom-lead', key: CUSTOM_KEY }, { name: 'A', phone: '9811111111' }).code, 'SOURCE_DISABLED');
  assert.equal(x.inbox().length, 1);
  const log = x.deliveries();
  assert.ok(log.some(row => row.Result === 'UNAUTHORIZED'));
  assert.ok(log.every(row => !JSON.stringify(row).includes('customer@example.com')), 'request log holds no personal data');
});

test('IndiaMART wrappers, alternate contacts, HTML line breaks, Unicode and missing optional fields', () => {
  const x = leadIntakeFixture();
  const record = indiamartPayload({
    UNIQUE_QUERY_ID: '42', QUERY_TYPE: 'WA', SENDER_MOBILE_ALT: '+91-9811122233', SENDER_PHONE: '+91-11-23456789',
    SENDER_EMAIL_ALT: 'Second@Example.com', SENDER_COMPANY: '', SENDER_NAME: 'राम कुमार',
    QUERY_MESSAGE: 'पर्दे का कपड़ा<br>Qty: 50 m &amp; samples', SENDER_CITY: undefined, SENDER_PINCODE: undefined, CALL_DURATION: '35'
  }).RESPONSE;
  const parsed = x.c._liIndiamartEvents_({ body: { CODE: 200, STATUS: 'SUCCESS', RESPONSE: record } }, { wrappers: ['standard', 'body'] });
  assert.equal(parsed.events.length, 1);
  assert.equal(x.c._liIndiamartEvents_(record, { wrappers: ['standard'] }).error, 'UNSUPPORTED_WRAPPER');
  assert.equal(x.c._liIndiamartEvents_([{ RESPONSE: record }, record], { wrappers: ['standard', 'flat', 'array'] }).events.length, 2);
  const { lead } = x.c._liNormalizeIndiamart_(record, '2026-12-09 11:31:00');
  assert.equal(lead.leadType, 'WhatsApp Enquiry');
  assert.equal(lead.alternateMobile, '9811122233\n1123456789', 'Indian landlines use the national form leadPhoneKey_ matches');
  assert.equal(lead.alternateEmail, 'Second@Example.com');
  assert.equal(lead.clientName, 'राम कुमार');
  assert.equal(lead.requirement, 'पर्दे का कपड़ा\nQty: 50 m & samples');
  assert.equal(lead.city, '');
  assert.equal(lead.customFields.CALL_DURATION, '35');
  const mapped = x.c._liMapLead_(lead, record, x.c._liConfig_().sources.INDIAMART, null, x.c._liFieldCatalog_());
  assert.equal(mapped.payload['Company Name'], 'राम कुमार', 'person name stands in for a missing company');
  assert.equal(mapped.companyIsFallback, true);
  assert.equal(mapped.errors.length, 0);
  const noContact = x.c._liMapLead_(Object.assign({}, lead, { mobile: '', alternateMobile: '', email: '' }), record, x.c._liConfig_().sources.INDIAMART, null, x.c._liFieldCatalog_());
  assert.match(noContact.errors[0], /mobile number or email/);
});

test('Meta notifications: every entry/change processed, Graph data mapped dynamically, platform attribution kept', () => {
  const x = leadIntakeFixture();
  x.state.graph.set('11111111', graphLead('11111111', [
    { name: 'full_name', values: ['Meta Customer'] }, { name: 'phone_number', values: ['+919812345678'] },
    { name: 'email', values: ['meta@example.com'] }, { name: 'city', values: ['Jaipur'] },
    { name: 'product_requirement', values: ['Sofa Fabric'] }, { name: 'preferred_time', values: ['Morning', 'Evening'] }
  ], { platform: 'ig', campaign_name: 'Winter Sale', ad_name: 'Carousel A', adset_name: 'Rajasthan' }));
  x.state.graph.set('22222222', graphLead('22222222', [{ name: 'first_name', values: ['Asha'] }, { name: 'last_name', values: ['Rao'] }, { name: 'phone_number', values: ['9876501234'] }]));
  x.state.graph.set('555000111', { status: 200, body: { id: '555000111', name: 'Fabric Enquiry Form' } });
  const notification = metaNotification([{ leadgenId: '11111111' }, { leadgenId: '22222222' }, { leadgenId: '33333333', pageId: '999999999' }, { leadgenId: '44444444', field: 'feed' }]);
  const receipt = x.post({ webhook: 'meta' }, notification);
  assert.deepEqual([receipt.accepted, receipt.rejected], [2, 1], 'unlisted Page rejected, non-lead change ignored');
  x.work();
  const leads = newLeads(x);
  assert.equal(leads.length, 2);
  const ig = leads.find(lead => lead['Contact Person'] === 'Meta Customer');
  assert.equal(ig.Source, 'Instagram Lead Ads');
  assert.equal(ig.Phone, '9812345678');
  assert.equal(ig.City, 'Jaipur');
  assert.match(ig['Client Description'], /product_requirement: Sofa Fabric/);
  assert.match(ig['Client Description'], /preferred_time: Morning, Evening/);
  assert.match(ig['Client Description'], /Campaign: Winter Sale/);
  assert.match(ig['Client Description'], /Form: Fabric Enquiry Form/);
  const unknown = leads.find(lead => lead['Contact Person'] === 'Asha Rao');
  assert.equal(unknown.Source, 'Meta Lead Ads', 'platform is not assumed when Meta does not report it');
  assert.ok(x.inbox().every(row => row.Status === 'SUCCESS' && row['Idempotency Key'].startsWith('META:')));
});

test('Meta Graph failures: expired token and rate limits retry with backoff; missing leads fail; recovery works', () => {
  const x = leadIntakeFixture();
  x.state.graph.set('51515151', { status: 400, body: { error: { code: 190, error_subcode: 463, message: 'Error validating access token: Session has expired' } } });
  x.state.graph.set('52525252', { status: 400, body: { error: { code: 17, message: 'User request limit reached' } } });
  x.post({ webhook: 'meta' }, metaNotification([{ leadgenId: '51515151' }, { leadgenId: '52525252' }, { leadgenId: '53535353' }]));
  x.work();
  const byId = id => x.inbox().find(row => String(row['External Lead ID']) === id);
  assert.deepEqual([byId('51515151').Status, byId('51515151')['Error Code']], ['RETRY_PENDING', 'META_AUTH']);
  assert.equal(byId('51515151')['Next Attempt At'], x.stamp(x.state.clock + 60 * 60000));
  assert.deepEqual([byId('52525252').Status, byId('52525252')['Error Code']], ['RETRY_PENDING', 'META_RATE_LIMIT']);
  assert.deepEqual([byId('53535353').Status, byId('53535353')['Error Code']], ['FAILED', 'META_NOT_FOUND']);
  assert.equal(JSON.parse(x.props.get('LEAD_INTAKE_META_HEALTH')).kind, 'META_AUTH');

  x.state.graph.set('51515151', graphLead('51515151', [{ name: 'full_name', values: ['Later Lead'] }, { name: 'phone_number', values: ['9822200011'] }]));
  x.advance(30); x.work();
  assert.equal(byId('51515151').Status, 'RETRY_PENDING', 'not retried before its backoff');
  x.advance(31); x.work();
  assert.deepEqual([byId('51515151').Status, Number(byId('51515151').Attempts)], ['SUCCESS', 2]);
  assert.equal(newLeads(x).length, 1);
});

test('spreadsheet commit failures retry; a commit that landed before an error is recognised, never duplicated', () => {
  const x = leadIntakeFixture();
  x.state.failCommits = 5;
  x.post({ webhook: 'indiamart', key: INDIAMART_KEY }, indiamartPayload());
  x.work();
  assert.deepEqual([x.inbox()[0].Status, x.inbox()[0]['Error Code']], ['RETRY_PENDING', 'SHEETS_BUSY']);
  assert.equal(newLeads(x).length, 0);
  x.state.failCommits = 0; x.advance(2); x.work();
  assert.equal(x.inbox()[0].Status, 'SUCCESS');
  assert.equal(newLeads(x).length, 1);

  const y = leadIntakeFixture();
  y.f.state.after = true; // Sheets applies the batch, then the call errors.
  y.post({ webhook: 'indiamart', key: INDIAMART_KEY }, indiamartPayload());
  y.work();
  assert.deepEqual([y.inbox()[0].Status, y.inbox()[0].Outcome], ['SUCCESS', 'CREATED']);
  assert.equal(newLeads(y).length, 1);
});

test('interrupted processing is recovered; retries stop at the maximum attempts', () => {
  const x = leadIntakeFixture();
  x.post({ webhook: 'indiamart', key: INDIAMART_KEY }, indiamartPayload());
  const sheet = x.aux.get('LEAD_INTAKE_INBOX'), headers = sheet.rows[0];
  sheet.rows[1][headers.indexOf('Status')] = 'PROCESSING';
  sheet.rows[1][headers.indexOf('Attempts')] = 1;
  sheet.rows[1][headers.indexOf('Processing Started At')] = x.stamp(x.state.clock - 20 * 60000);
  x.work();
  assert.deepEqual([x.inbox()[0].Status, Number(x.inbox()[0].Attempts)], ['SUCCESS', 2]);

  const y = leadIntakeFixture();
  y.configure(config => { config.maxAttempts = 2; });
  y.state.failCommits = 100;
  y.post({ webhook: 'indiamart', key: INDIAMART_KEY }, indiamartPayload());
  y.work(); y.advance(5); y.work();
  assert.deepEqual([y.inbox()[0].Status, y.inbox()[0].Detail], ['FAILED', 'Stopped after 2 attempts.']);
  y.state.failCommits = 0;
  assert.equal(y.call('_liReprocess_', { allFailed: true, mode: 'retry' }).updated, 1);
  y.work();
  assert.equal(y.inbox()[0].Status, 'SUCCESS');
});

test('recruitment forms go to the review queue, not the sales pipeline, until approved', () => {
  const x = leadIntakeFixture();
  x.state.graph.set('61616161', graphLead('61616161', [{ name: 'full_name', values: ['Job Seeker'] }, { name: 'phone_number', values: ['9833300044'] }], { form_id: '777000111' }));
  x.state.graph.set('777000111', { status: 200, body: { name: 'Careers - Hiring 2026' } });
  x.post({ webhook: 'meta' }, metaNotification([{ leadgenId: '61616161', formId: '777000111' }]));
  x.work();
  assert.deepEqual([x.inbox()[0].Status, x.inbox()[0].Outcome], ['SUCCESS', 'REVIEW']);
  assert.match(x.inbox()[0].Detail, /Recruitment lead held for review/);
  assert.equal(newLeads(x).length, 0);
  x.call('_liReprocess_', { eventIds: [x.inbox()[0]['Event ID']], mode: 'sales' });
  x.work();
  assert.deepEqual([x.inbox()[0].Status, x.inbox()[0].Outcome], ['SUCCESS', 'CREATED']);
  assert.equal(newLeads(x).length, 1);
});

test('custom webhook payloads, round-robin assignment, defaults and missing required fields', () => {
  const x = leadIntakeFixture();
  x.configure(config => {
    config.sources.CUSTOM.assignment = { mode: 'round_robin', userIds: ['u1', 'u2'], rules: [] };
    config.sources.CUSTOM.defaults = [{ to: 'Priority', value: 'Hot' }];
    config.sources.CUSTOM.mapping.push({ from: 'custom.budget', to: 'Category', mode: 'replace' });
  });
  const receipt = x.post({ webhook: 'custom-lead', key: CUSTOM_KEY }, { leads: [
    { id: 'W-1', name: 'Web One', phone: '9844400011', company: 'Web One Pvt', budget: 'Dealer' },
    { id: 'W-2', name: 'Web Two', phone: '9844400022' },
    { id: 'W-3', name: 'No Contact' }
  ] });
  assert.equal(receipt.accepted, 3);
  x.work();
  const leads = newLeads(x);
  assert.deepEqual(leads.map(lead => lead['Assigned To']).sort(), ['u1', 'u2']);
  assert.ok(leads.every(lead => lead.Priority === 'Hot' && lead.Source === 'Website'));
  assert.equal(leads.find(lead => lead['Contact Person'] === 'Web One').Category, 'Dealer');
  const failed = x.inbox().find(row => row['External Lead ID'] === 'W-3');
  assert.deepEqual([failed.Status, failed['Error Code']], ['FAILED', 'MISSING_REQUIRED']);
});

test('dry run previews mapping and duplicates without writing; admin import accepts Graph lead objects', () => {
  const x = leadIntakeFixture();
  const preview = x.call('_liTest_', { payload: JSON.stringify(indiamartPayload({ SENDER_MOBILE: '9000000000' })), mode: 'dry' });
  assert.equal(preview.source, 'INDIAMART');
  assert.equal(preview.previews[0].payload.Source, 'IndiaMART');
  assert.deepEqual([preview.previews[0].existing.leadId, preview.previews[0].existing.matchedOn], ['L1', 'phone']);
  assert.equal(x.inbox().length, 0);
  assert.equal(newLeads(x).length, 0);

  const metaPreview = x.call('_liTest_', { payload: JSON.stringify(metaNotification([{ leadgenId: '81818181' }])), mode: 'dry' });
  assert.match(metaPreview.previews[0].error, /Fetch from Meta/);
  const imported = x.call('_liTest_', { mode: 'import', payload: JSON.stringify({ id: '82828282', platform: 'fb', field_data: [{ name: 'full_name', values: ['Imported Lead'] }, { name: 'phone_number', values: ['9855500011'] }] }) });
  assert.deepEqual([imported.mode, imported.accepted], ['import', 1]);
  x.work();
  assert.equal(newLeads(x)[0].Source, 'Facebook Lead Ads');
  assert.equal(x.state.graphCalls.filter(call => call.path === '82828282').length, 0, 'imported Graph data is used as supplied');
  assert.equal(x.post({ webhook: 'leads' }, { id: '83838383', field_data: [] }).code, 'UNSUPPORTED_PAYLOAD', 'webhooks cannot inject Graph lead data');
});

test('event inspection masks personal data unless revealed, and reveals are audited', () => {
  const x = leadIntakeFixture();
  x.post({ webhook: 'indiamart', key: INDIAMART_KEY }, indiamartPayload());
  x.work();
  const id = x.inbox()[0]['Event ID'];
  const masked = x.call('_liEventDetail_', id, false);
  const text = JSON.stringify(masked);
  assert.ok(!text.includes('9999999999') && !text.includes('customer@example.com') && !text.includes('Sample Customer'));
  assert.equal(masked.payload.UNIQUE_QUERY_ID, '621654886', 'IDs stay readable');
  const revealed = x.call('_liEventDetail_', id, true);
  assert.equal(revealed.payload.SENDER_EMAIL, 'customer@example.com');
  assert.ok(x.audit().some(row => row.Action === 'event.revealed'));
});

test('Meta verification echoes the challenge only for the configured token on an enabled source', () => {
  const x = leadIntakeFixture();
  const verify = params => x.c.withServerContext_(() => x.c._leadIntakeMetaVerification_(params)).body;
  assert.equal(verify({ 'hub.mode': 'subscribe', 'hub.verify_token': 'verify-me-123', 'hub.challenge': '1158201444' }), '1158201444');
  assert.equal(verify({ 'hub.mode': 'subscribe', 'hub.verify_token': 'nope', 'hub.challenge': '1158201444' }), 'Verification failed');
  x.store.setProperty('LEAD_INTAKE_META_URL_KEY', 'metaurlkey_' + 'c'.repeat(30));
  assert.equal(verify({ 'hub.mode': 'subscribe', 'hub.verify_token': 'verify-me-123', 'hub.challenge': '1' }), 'Verification failed', 'URL key enforced when set');
  assert.equal(x.post({ webhook: 'meta' }, metaNotification([{ leadgenId: '12121212' }])).code, 'UNAUTHORIZED');
  x.configure(config => { config.sources.META.enabled = false; });
  x.store.deleteProperty('LEAD_INTAKE_META_URL_KEY');
  assert.equal(verify({ 'hub.mode': 'subscribe', 'hub.verify_token': 'verify-me-123', 'hub.challenge': '1' }), 'Verification failed');
});

test('configuration validation rejects unsafe targets, unknown users and Meta without a Page allowlist', () => {
  const x = leadIntakeFixture();
  const context = { users: [{ id: 'u1' }], stages: [{ 'Stage ID': 'S1' }], catalog: x.c._liFieldCatalog_() };
  const base = () => JSON.parse(JSON.stringify(x.c._liDefaultConfig_()));
  const config = base(); config.sources.INDIAMART.mapping = [{ from: 'mobile', to: 'Assigned To' }];
  assert.throws(() => x.c._liSanitizeConfig_(config, context), /cannot receive intake values/);
  const meta = base(); meta.sources.META.enabled = true;
  assert.throws(() => x.c._liSanitizeConfig_(meta, context), /Page ID is required/);
  const users = base(); users.sources.CUSTOM.assignment = { mode: 'fixed', userIds: ['ghost'] };
  assert.throws(() => x.c._liSanitizeConfig_(users, context), /must be an active portal user/);
  const raw = base(); raw.sources.CUSTOM.mapping = [{ from: 'raw.__proto__.x', to: 'City' }];
  assert.equal(x.c._liSanitizeConfig_(raw, context).sources.CUSTOM.mapping.length, 1);
  assert.equal(x.c._liPath_({ a: { b: 'ok' } }, '__proto__.polluted'), '');
  assert.ok(!x.c._liFieldCatalog_().some(field => ['Lead ID', 'Stage ID', 'Assigned To', 'Lead Status'].includes(field.key)));
});

test('backward compatibility: Callyzer and ECS routes are unchanged; Meta verification precedes the app shell', () => {
  const calls = [];
  const context = vm.createContext({
    _ecsQueryWebhook_: () => { calls.push('ecs'); return 'ecs'; },
    _isLeadIntakeRoute_: route => ['leads', 'indiamart', 'meta', 'facebook', 'instagram', 'custom-lead'].includes(String(route || '')),
    _leadIntakeWebhook_: () => { calls.push('leads'); return 'leads'; },
    _enqueueCallyzer_: () => { calls.push('callyzer'); return { success: true }; },
    _recordCallWebhook_: () => {}, logServerError_: () => {}, _serverHtmlEscape_: v => v,
    withRequestContext_: (_, fn) => fn(), withServerContext_: fn => fn(),
    HtmlService: { createHtmlOutput: () => 'callyzer-html', createTemplateFromFile: () => ({ evaluate: () => ({ setTitle() { return this; }, addMetaTag() { return 'app'; } }) }) },
    ContentService: { MimeType: {}, createTextOutput: () => ({ setMimeType: () => 'json' }) },
    _leadIntakeMetaVerification_: () => 'verified', dqEnsureWorker_: () => calls.push('dq'), arEnsureWorker_: () => calls.push('ar'),
    CLIENT_CONFIG: { APP_TITLE: 'Test' }
  });
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../src/server/Code.js'), 'utf8'), context);
  const post = params => context.doPost({ parameter: params, postData: { contents: '[]' } });
  assert.equal(post({}), 'callyzer-html');
  assert.equal(post({ webhook: 'callyzer' }), 'callyzer-html');
  assert.equal(post({ webhook: 'ecs-query' }), 'ecs');
  for (const route of ['leads', 'indiamart', 'meta', 'facebook', 'instagram', 'custom-lead']) assert.equal(post({ webhook: route }), 'leads');
  assert.deepEqual(calls.filter(call => call !== 'leads'), ['callyzer', 'callyzer', 'ecs']);
  calls.length = 0;
  assert.equal(context.doGet({ parameter: { 'hub.mode': 'subscribe' } }), 'verified');
  assert.deepEqual(calls, [], 'verification does not provision workers or render the app');
});

test('dry runs do not add sample forms to recovery or move the live assignment cursor', () => {
  const x = leadIntakeFixture();
  x.configure(c => { c.sources.META.assignment = { mode: 'round_robin', userIds: ['u1', 'u2'] }; });
  const sample = graphLead('1234567890123456', [{ name: 'full_name', values: ['Sample Customer'] }], { form_id: '987654321098765' });
  const result = x.call('_liTest_', { source: 'META', mode: 'dry', payload: JSON.stringify(sample.body) });
  assert.equal(result.previews[0].assignedBy, 'Round robin');
  assert.ok(!x.store.getProperty('LEAD_INTAKE_RR_META'));
  assert.ok(!x.store.getProperty('LEAD_INTAKE_META_SEEN_FORMS'));
  assert.equal(x.inbox().length, 0);
});

test('24 hour check discovers real Page forms and handles ignored, stale and duplicate records', () => {
  const x = leadIntakeFixture();
  x.store.setProperty('LEAD_INTAKE_META_SEEN_FORMS', JSON.stringify({ '987654321098765': {}, '111111': {}, '222222': {} }));
  assert.ok(!x.c._liMetaSeenForms_()['987654321098765']);
  x.configure(c => { c.sources.META.forms = [{ formId: '222222', kind: 'ignore' }, { formId: '987654321098765', kind: 'sales' }]; });
  const page = (data, after) => ({ status: 200, body: { data, paging: after ? { next: 'https://graph.facebook.com/next', cursors: { after } } : {} } });
  x.state.graph.set(PAGE_ID + '/leadgen_forms', url => url.searchParams.get('after')
    ? page([{ id: '333333' }, { id: '444444' }]) : page([{ id: '222222' }, { id: '333333' }], 'page2'));
  const recent = { id: '600001', created_time: '2026-12-08T06:00:00+0000' };
  x.state.graph.set('333333/leads', url => {
    assert.equal(JSON.parse(url.searchParams.get('filtering'))[0].field, 'time_created');
    return url.searchParams.get('after') ? page([recent, { id: '600002', created_time: '2026-12-09T11:29:59+0530' }]) :
      page([recent, { id: '600003', created_time: '2026-12-08T05:59:59Z' }, { id: '600004', created_time: 'invalid' }], 'more');
  });
  x.state.graph.set('444444/leads', page([]));
  const preview = x.call('_liBackfillNow_', 24, true);
  assert.deepEqual([preview.forms, preview.checked, preview.found, preview.queued, preview.problems.length], [2, 2, 2, 0, 0]);
  assert.equal(x.inbox().length, 0);
  assert.equal(x.audit().length, 0);
  assert.ok(!x.state.graphCalls.some(c => /^(987654321098765|111111|222222)\//.test(c.path)));
  const result = x.call('_liBackfillNow_', 24);
  assert.equal(result.queued, 2);
  assert.ok(x.inbox().every(row => row['Page ID'] === PAGE_ID && row['Form ID'] === '333333'));
  assert.equal(x.call('_liBackfillNow_', 24).alreadyKnown, 2);
  assert.equal(x.inbox().length, 2);
});

test('Meta recovery keeps readable forms when another form fails and reports Page permission errors', () => {
  const x = leadIntakeFixture();
  x.state.graph.set(PAGE_ID + '/leadgen_forms', { status: 200, body: { data: [{ id: '123456' }, { id: '765432' }] } });
  x.state.graph.set('123456/leads', { status: 400, body: { error: { code: 100, message: 'Tried accessing nonexisting field (leads)' } } });
  x.state.graph.set('765432/leads', { status: 200, body: { data: [{ id: '998877', created_time: '2026-12-09T05:00:00Z' }] } });
  const result = x.call('_liBackfillNow_', 24);
  assert.deepEqual([result.checked, result.forms, result.queued, result.problems.length], [1, 2, 1, 1]);
  assert.match(result.problems[0], /Form 123456.*Instant Form/);
  x.state.graph.set(PAGE_ID + '/leadgen_forms', { status: 403, body: { error: { code: 10 } } });
  const denied = x.call('_liBackfillNow_', 24);
  assert.equal(denied.queued, 0);
  assert.match(denied.problems[0], /Page .*denied access/);
});

test('masking and Graph error classification helpers', () => {
  const x = leadIntakeFixture();
  const masked = x.c._liMask_({ field_data: [{ name: 'phone_number', values: ['+919812345678'] }], note: 'call 9812345678 or a@b.co', form_id: '555000111' });
  assert.equal(masked.field_data[0].name, 'phone_number');
  assert.equal(masked.field_data[0].values[0], '+***5678');
  assert.equal(masked.note, 'call ***5678 or a***@b.co');
  assert.equal(masked.form_id, '555000111');
  const classify = (status, error) => x.c._liMetaResult_({ getResponseCode: () => status, getContentText: () => JSON.stringify({ error }) });
  assert.equal(classify(400, { code: 190 }).kind, 'META_AUTH');
  assert.equal(classify(400, { code: 613 }).kind, 'META_RATE_LIMIT');
  assert.equal(classify(400, { code: 100, message: 'Tried accessing nonexisting field (platform)' }).kind, 'META_FIELD');
  assert.equal(classify(400, { code: 10 }).kind, 'META_PERMISSION');
  assert.equal(classify(503, {}).retry, true);
});

test('simultaneous duplicate deliveries that both reach the queue still create exactly one lead', () => {
  const x = leadIntakeFixture();
  x.post({ webhook: 'indiamart', key: INDIAMART_KEY }, indiamartPayload());
  // Simulate a race that bypassed queue de-duplication: two rows, same key.
  const sheet = x.aux.get('LEAD_INTAKE_INBOX');
  const copy = sheet.rows[1].slice();
  copy[sheet.rows[0].indexOf('Event ID')] = 'RACE-EVENT-0002';
  sheet.rows.push(copy);
  x.work();
  assert.equal(newLeads(x).length, 1);
  assert.deepEqual(x.inbox().map(row => row.Status).sort(), ['DUPLICATE', 'SUCCESS']);
  assert.equal(new Set(x.inbox().map(row => row['Lead ID'])).size, 1, 'both events point at the same lead');
});

test('lead intake admin endpoints require configuration rights inside the trusted write context', () => {
  const api = fs.readFileSync(path.join(__dirname, '../src/server/Api.js'), 'utf8');
  const guard = api.slice(api.indexOf('function _leadIntakeAdmin_('), api.indexOf('function apiGetLeadIntake('));
  assert.match(guard, /_requireConfigReader\(\)/);
  assert.match(guard, /withTrustedWriteUser_\(\s*user\.email\s*,/);
  const endpoints = [...api.matchAll(/^function (api\w*(?:LeadIntake|MetaLeads)\w*)\(token[^)]*\) \{\r?\n\s*return _leadIntakeAdmin_\('\1'/gm)].map(match => match[1]);
  assert.deepEqual(endpoints.sort(), ['apiBackfillMetaLeads', 'apiCheckLeadIntakeUrl', 'apiGetLeadIntake', 'apiGetLeadIntakeEvent', 'apiPreviewMetaLeads', 'apiReprocessLeadIntake',
    'apiRunLeadIntakeNow', 'apiSaveLeadIntakeConfig', 'apiSetLeadIntakeSecret', 'apiTestLeadIntake', 'apiTestLeadIntakeConnection']);
  const services = ['LeadIntakeConfig', 'LeadIntakeMeta', 'LeadIntakeService'].map(name => fs.readFileSync(path.join(__dirname, '../src/server/' + name + '.js'), 'utf8')).join('\n');
  for (const name of ['_liSaveConfig_', '_liSetSecret_', '_liAdminPage_', '_liEventDetail_', '_liReprocess_', '_liRunNow_', '_liBackfillNow_', '_liCheckAuth_', '_liTest_', '_liMetaConnectionTest_']) {
    const start = services.indexOf('function ' + name + '(');
    assert.ok(start >= 0, name);
    assert.match(services.slice(start, start + 400), /requireConfigEditor\(\)/, name + ' re-checks configuration rights');
  }
  assert.doesNotMatch(services, /Logger\.log\([^)]*(payload|Payload|token)/, 'payloads and tokens are never logged');
});
