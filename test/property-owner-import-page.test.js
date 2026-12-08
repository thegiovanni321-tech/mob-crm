const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const PORT = 3495;
const BASE = `http://127.0.0.1:${PORT}`;
const PASSWORD = 'synthetic-test-password';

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

test('property-owner import page requires login, previews, and applies without overwriting existing notes', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mob-poi-page-'));
  const child = await startServer(dataDir);
  try {
    const anon = await fetch(BASE + '/admin/import-property-owners', { redirect: 'manual' });
    assert.equal(anon.status, 302);
    const cookie = await login();
    const page = await (await fetch(BASE + '/admin/import-property-owners', { headers: { cookie } })).text();
    assert.match(page, /At most two people/);
    const home = await (await fetch(BASE + '/', { headers: { cookie } })).text();
    assert.match(home, /\/admin\/import-property-owners/);

    const csv = [
      'address,tier,tenant,owner_of_record,contact1_name,contact1_age,contact1_phones,contact2_name,building_sf,last_sale_date,last_sale_price,assessed_value,source',
      '"205 Page Rd N, Pinehurst NC 28374",t1,Clinic,PINEHURST MEDICAL GROUP LLC,Walter S. Morris III,60,cell: 910-690-2371,,,,1999-02-26,,test',
      '"160 Turnberry Way, Pinehurst NC 28374",t3,Michael S. Almony D.D.S.,ALMONY SURGERY LLC,Jeffrey S. Almony,,cell: 910-691-2790,,,,2025-01-21,2100000,test',
    ].join('\n');
    // seed an existing 205 Page Rd N
    const created = await fetch(BASE + '/properties', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', origin: BASE, cookie }, body: new URLSearchParams({ address: '205 Page Rd N', city: 'Pinehurst', state: 'NC', zip: '28374', notes: 'Call notes stay', o_name: 'Dr. Walter S Morris', o_entity: 'PINEHURST MEDICAL GROUP LLC', o_phone1: '(910) 690-2371', status: 'Attempted' }), redirect: 'manual' });
    const pid = (created.headers.get('location') || '').match(/\/properties\/(\d+)/)[1];

    const form = new FormData();
    form.append('file', new Blob([csv], { type: 'text/csv' }), 'pinehurst.csv');
    const preview = await fetch(BASE + '/admin/import-property-owners/preview', { method: 'POST', headers: { cookie }, body: form });
    const previewHtml = await preview.text();
    assert.equal(preview.status, 200);
    assert.match(previewHtml, /1 new propert/);
    assert.match(previewHtml, /205 Page Rd N/);
    assert.match(previewHtml, /160 Turnberry Way/);
    assert.match(previewHtml, /deceased flag on owner/);
    const token = previewHtml.match(/name="token" value="([^"]+)"/)[1];
    const applied = await fetch(BASE + '/admin/import-property-owners/apply', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', origin: BASE, cookie }, body: new URLSearchParams({ token }) });
    const appliedHtml = await applied.text();
    assert.match(appliedHtml, /Import applied/);
    assert.match(appliedHtml, /1 new propert/);
    const existing = await (await fetch(BASE + '/properties/' + pid, { headers: { cookie } })).text();
    assert.match(existing, /Call notes stay/);
    const flagged = appliedHtml.match(/\/owners\/(\d+)/)[1];
    const ownerPage = await (await fetch(BASE + '/owners/' + flagged, { headers: { cookie } })).text();
    assert.match(ownerPage, /Almony/);
    assert.match(ownerPage, /possibly deceased \(FOREWARN\)/);
  } finally {
    child.kill('SIGTERM');
  }
});
