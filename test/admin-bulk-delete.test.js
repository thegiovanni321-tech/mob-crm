const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const PASSWORD = 'synthetic-test-password';
const PORT = 3491;
const BASE = `http://127.0.0.1:${PORT}`;

function startServer(dataDir) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['src/server.js'], {
      cwd: path.join(__dirname, '..'),
      env: { ...process.env, DATA_DIR: dataDir, PORT: String(PORT), NODE_ENV: 'test', DELTA_WATCH: '0', APP_PASSWORD: PASSWORD, SESSION_SECRET: 'synthetic-test-secret-value', DATABASE_URL: '' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let log = '';
    const timer = setTimeout(() => reject(new Error('timeout\n' + log)), 30000);
    const onData = (buf) => { log += buf.toString(); if (log.includes('MOB CRM on')) { clearTimeout(timer); resolve(child); } };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    child.on('exit', (code) => reject(new Error('server exited ' + code + '\n' + log)));
  });
}
async function login() {
  const res = await fetch(BASE + '/login', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', origin: BASE }, body: new URLSearchParams({ password: PASSWORD }), redirect: 'manual' });
  return (res.headers.get('set-cookie') || '').split(';')[0];
}

test('bulk-delete admin page is registered, requires login, and can preview then apply', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mob-bulk-del-admin-'));
  const child = await startServer(dataDir);
  try {
    const anon = await fetch(BASE + '/admin/delete-properties', { redirect: 'manual' });
    assert.equal(anon.status, 302);
    assert.match(anon.headers.get('location') || '', /\/login/);

    const cookie = await login();
    const page = await fetch(BASE + '/admin/delete-properties', { headers: { cookie }, redirect: 'manual' });
    assert.equal(page.status, 200);
    const pageHtml = await page.text();
    assert.match(pageHtml, /Bulk delete properties/);
    assert.match(pageHtml, /\/admin\/delete-properties\/preview/);

    const created = await fetch(BASE + '/properties', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', origin: BASE, cookie }, body: new URLSearchParams({ address: '100 Tiny Test St', city: 'Huntsville', state: 'AL', rba: '1200', o_name: 'Orphan Bulk Owner' }), redirect: 'manual' });
    const id = (created.headers.get('location') || '').match(/\/properties\/(\d+)/)[1];
    const keep = await fetch(BASE + '/properties', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', origin: BASE, cookie }, body: new URLSearchParams({ address: '900 Big Test Ave', city: 'Huntsville', state: 'AL', rba: '8000', o_name: 'Keep Bulk Owner' }), redirect: 'manual' });
    const keepId = (keep.headers.get('location') || '').match(/\/properties\/(\d+)/)[1];

    const preview = await fetch(BASE + '/admin/delete-properties/preview', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', origin: BASE, cookie }, body: new URLSearchParams({ ids: `${id}, ${keepId}` }), redirect: 'manual' });
    assert.equal(preview.status, 200);
    const html = await preview.text();
    assert.match(html, /Will delete/);
    assert.match(html, new RegExp(`>${id}<`));
    assert.match(html, /100 Tiny Test St/);
    assert.match(html, /Will keep|building SF is not under 2,300/);
    const token = html.match(/name="token" value="([^"]+)"/)[1];
    const applied = await fetch(BASE + '/admin/delete-properties/apply', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', origin: BASE, cookie }, body: new URLSearchParams({ token }), redirect: 'manual' });
    assert.equal(applied.status, 200);
    const done = await applied.text();
    assert.match(done, /1 property deleted/);
    const gone = await fetch(`${BASE}/properties/${id}`, { headers: { cookie }, redirect: 'manual' });
    assert.ok(gone.status === 404 || gone.status === 302, 'deleted property should not still render, got ' + gone.status);
    const still = await fetch(`${BASE}/properties/${keepId}`, { headers: { cookie }, redirect: 'manual' });
    assert.equal(still.status, 200);
  } finally {
    child.kill('SIGTERM');
  }
});
