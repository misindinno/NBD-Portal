const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

const src = fs.readFileSync('src/server/Code.js', 'utf8');
const base = 'https://script.google.com/a/indinno.com/macros/s/demo-123/exec';
function portal(enabled = true) {
  const ctx = vm.createContext({
    CLIENT_CONFIG: { INDINNO_LEGAL_PAGES: enabled, APP_TITLE: 'LQ Portal' },
    withServerContext_: fn => fn(),
    _leadIntakeMetaVerification_: () => 'challenge',
    ScriptApp: { getService: () => ({ getUrl: () => base }) },
    HtmlService: {
      createTemplateFromFile(name) {
        return {
          name, evaluate() { return this; },
          setTitle(title) { this.title = title; return this; },
          addMetaTag() { return this; }
        };
      }
    },
    dqEnsureWorker_() { ctx.booted = true; }
  });
  vm.runInContext(src, ctx);
  return ctx;
}

test('both public notices bypass login, Sheets and worker setup', () => {
  const ctx = portal();
  for (const page of ['privacy', 'terms']) {
    const doc = ctx.doGet({ parameter: { page, google_token: 'ignored' } });
    assert.equal(doc.name, 'IndinnoLegal');
    assert.equal(doc.isPrivacy, page === 'privacy');
    assert.equal(doc.title, (doc.isPrivacy ? 'Privacy Policy' : 'Terms of Service') + ' | Indinno');
    assert.equal(ctx.booted, undefined);
  }
  assert.equal(ctx.doGet({ parameter: { page: 'privacy', 'hub.mode': 'subscribe' } }), 'challenge');
  assert.equal(ctx.doGet({ parameter: { page: 'other' } }).name, 'Index');
  assert.equal(portal(false).doGet({ parameter: { page: 'terms' } }).name, 'Index');
});

test('external links omit domain, authentication, webhook and development details', () => {
  const ctx = portal();
  const canonical = 'https://script.google.com/macros/s/demo-123/exec';
  for (const url of [canonical, base, base.replace('a/indinno.com/macros', 'a/macros/indinno.com')]) {
    const links = ctx._indinnoLegalUrls_(url + '?webhook=meta&key=private');
    assert.equal(links.privacyPolicy, canonical + '?page=privacy');
    assert.equal(links.termsOfService, canonical + '?page=terms');
  }
  assert.equal(ctx._indinnoLegalUrls_(base.replace('/exec', '/dev')).privacyPolicy, undefined);
  assert.equal(portal(false)._indinnoLegalUrls_(base).privacyPolicy, undefined);
  const html = fs.readFileSync('src/IndinnoLegal.html', 'utf8');
  assert.doesNotMatch(html, /<script|<form|google\.script\.run|CLIENT_CONFIG|PropertiesService/i);
  assert.match(html, /Request data deletion/);
});
