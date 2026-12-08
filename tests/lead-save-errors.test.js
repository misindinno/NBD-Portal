const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { syncFixture } = require('./helpers/sync-fixture');

function diagnostics() {
  const context = vm.createContext({});
  for (const file of ['ArchitectureCore', 'DebugService', 'Utils']) {
    vm.runInContext(fs.readFileSync(path.join(__dirname, '../src/server/' + file + '.js'), 'utf8'), context);
  }
  return context;
}

test('known duplicate lead rejections survive the real response sanitizer', () => {
  const c = diagnostics();
  for (const message of [
    ...['company', 'phone', 'alternate phone', 'email'].map(field => `Duplicate lead blocked: ${field} already exists.`),
    'Duplicate lead blocked: client and product already exist.'
  ]) {
    const response = c.respond(null, message);
    assert.equal(response.error, message);
    assert.equal(response.code, 'VALIDATION_ERROR');
    assert.equal(c.diagnosticErrorCategory_(new Error(message)), 'VALIDATION.INVALID_INPUT');
    assert.equal(c.safeClientErrorMessage_(response.error), message);
  }
});

test('unrecognized duplicate-like errors remain private', () => {
  const c = diagnostics();
  for (const message of ['Duplicate lead blocked: private company details',
    'Duplicate lead blocked: company already exists. secret=private-value',
    'Unexpected storage error secret=private-value']) {
    assert.equal(c.safeClientErrorMessage_(message), 'Request failed. Please retry or contact an administrator.');
  }
});

test('CS duplicate names reject clearly without writing; unique names still save and replay safely', () => {
  const f = syncFixture(), c = diagnostics();
  f.c.CLIENT_CONFIG.PORTAL_KEY = 'CS';
  f.c.safeClientErrorMessage_ = c.safeClientErrorMessage_;
  f.c.errorCodeFrom_ = c.errorCodeFrom_;
  const original = f.rows('LEAD_MASTER')[0];
  const duplicate = f.command('apiSaveLead', [{ 'Company Name': original['Company Name'], Phone: '9000000001', 'Stage ID': 'S1' }]);
  const rejected = f.call(duplicate);
  assert.equal(rejected.data.state, 'invalid');
  assert.equal(rejected.data.message, 'Duplicate lead blocked: client and product already exist.');
  assert.equal(rejected.data.code, 'VALIDATION_ERROR');
  assert.equal(f.requests.length, 0);
  assert.equal(f.rows('LEAD_MASTER').length, 1);
  const unique = f.command('apiSaveLead', [{ 'Company Name': 'Synthetic Unique CS Company', Phone: original.Phone, 'Stage ID': 'S1' }]);
  assert.equal(f.call(unique).data.state, 'committed');
  assert.equal(f.rows('LEAD_MASTER').length, 2);
  assert.equal(f.rows('FOLLOWUPS').length, 2);
  assert.equal(f.call(unique).data.repeated, true);
  assert.equal(f.rows('LEAD_MASTER').length, 2);
});

test('CS product entries save as separate lead IDs and repeated requests cannot duplicate them', () => {
  const f = syncFixture(), c = diagnostics();
  f.c.CLIENT_CONFIG.PORTAL_KEY = 'CS';
  f.c.safeClientErrorMessage_ = c.safeClientErrorMessage_;
  f.c.errorCodeFrom_ = c.errorCodeFrom_;
  const create = name => f.command('apiSaveLead', [{
    'Company Name': name, Phone: '9000000002', Email: 'same@example.test', 'Stage ID': 'S1'
  }]);
  const dublin = create('Synthetic Client Dublin'), apple = create('Synthetic Client Apple Berry');
  const first = f.call(dublin), second = f.call(apple);
  assert.equal(first.data.state, 'committed');
  assert.equal(second.data.state, 'committed');
  assert.notEqual(first.data.result, second.data.result);
  assert.equal(f.call(apple).data.repeated, true);
  const repeatedName = f.call(create(' SYNTHETIC  CLIENT APPLE BERRY '));
  assert.equal(repeatedName.data.state, 'invalid');
  assert.equal(repeatedName.data.message, 'Duplicate lead blocked: client and product already exist.');
  assert.equal(f.rows('LEAD_MASTER').length, 3);
  assert.equal(f.rows('FOLLOWUPS').length, 3);
});
