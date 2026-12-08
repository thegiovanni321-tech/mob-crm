const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const PORT = 3496;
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
    const onData = (buf) => { log += buf.toString(); if (log.includes('MOB CRM on')) resolve(child); };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    child.on('exit', (code) => reject(new Error('server exited ' + code + '\n' + log)));
    setTimeout(() => reject(new Error('timeout\n' + log)), 30000);
  });
}
async function login() {
  const res = await fetch(BASE + '/login', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', origin: BASE }, body: new URLSearchParams({ password: PASSWORD }), redirect: 'manual' });
  return (res.headers.get('set-cookie') || '').split(';')[0];
}
async function post(cookie, url, fields) {
  const res = await fetch(BASE + url, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', origin: BASE, cookie }, body: new URLSearchParams(fields), redirect: 'manual' });
  return { status: res.status, location: res.headers.get('location') || '' };
}
function countOf(html) {
  const match = html.match(/(\d+) calls? today/);
  if (!match) throw new Error('no call count');
  return Number(match[1]);
}

test('the call count query does not depend on the dialed number', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'calls.js'), 'utf8');
  assert.match(src, /parent_activity_id IS NULL/);
  assert.doesNotMatch(src, /phone_called/);
});

test('a logged call stores the owner phone that was dialed, and a note does not', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mob-phone-called-'));
  const child = await startServer(dataDir);
  try {
    const cookie = await login();
    const created = await post(cookie, '/properties', {
      address: '10 Dial Sample', city: 'Sampleville', state: 'FL', status: 'New',
      o_name: 'Alvaro Sample', o_entity: 'Alvaro LLC', o_phone1: '555-0101',
    });
    const id = created.location.match(/\/properties\/(\d+)/)[1];
    const first = await (await fetch(`${BASE}/properties/${id}`, { headers: { cookie } })).text();
    const ownerId = first.match(/name="owner_id"[\s\S]*?<option value="(\d+)">/)[1];
    await post(cookie, `/owners/${ownerId}`, { name: 'Alvaro Sample', entity: 'Alvaro LLC', phone1: '555-0101', phone2: '555-0102', phone3: '555-0103' });
    await post(cookie, `/properties/${id}/owners`, { name: 'Bea Sample', phone1: '555-0202' });
    const page = await (await fetch(`${BASE}/properties/${id}`, { headers: { cookie } })).text();
    assert.match(page, /Number called/);
    assert.match(page, /Other \/ not listed/);
    assert.match(page, /555-0101/);
    assert.match(page, /555-0103/);
    assert.match(page, /555-0202/);
    assert.match(page, /\+ Add a note/);
    assert.match(page, /<option value="">—<\/option>/);

    const before = countOf(await (await fetch(BASE + '/', { headers: { cookie } })).text());
    await post(cookie, `/properties/${id}/activities`, { kind: 'call', outcome: 'No answer', owner_id: ownerId, activity_date: '2026-12-08', notes: 'phone one', phone_called: '555-0101' });
    await post(cookie, `/properties/${id}/activities`, { kind: 'call', outcome: 'Talked', owner_id: ownerId, activity_date: '2026-12-08', notes: 'reached a woman', phone_called: '555-0103' });
    await post(cookie, `/properties/${id}/activities`, { kind: 'call', outcome: 'Left voicemail', owner_id: ownerId, activity_date: '2026-12-08', notes: 'typed number', phone_called: '__other', phone_called_other: '555-0199' });
    await post(cookie, `/properties/${id}/activities`, { kind: 'call', outcome: 'Wrong number', owner_id: ownerId, activity_date: '2026-12-08', notes: 'not on file', phone_called: '999-0000' });
    await post(cookie, `/properties/${id}/activities`, { kind: 'note', notes: 'desk note only' });

    const after = await (await fetch(`${BASE}/properties/${id}`, { headers: { cookie } })).text();
    assert.match(after, /called 555-0101[\s\S]{0,180}phone one/);
    assert.match(after, /called 555-0103/);
    assert.match(after, /called 555-0199/);
    assert.doesNotMatch(after, /called 999-0000/);
    const note = after.match(/<b>Note<\/b>[\s\S]*?<\/li>/);
    assert.ok(note);
    assert.doesNotMatch(note[0], /called/);
    assert.match(after, /\+ Add a note/);

    const home = await (await fetch(BASE + '/', { headers: { cookie } })).text();
    assert.equal(countOf(home), before + 4);
    assert.match(home, /called 555-0103/);

    const owner = await (await fetch(`${BASE}/owners/${ownerId}`, { headers: { cookie } })).text();
    assert.match(owner, /called 555-0101/);
    assert.match(owner, /called 555-0103/);

    const calls = await (await fetch(BASE + '/calls', { headers: { cookie } })).text();
    assert.match(calls, /4 calls today/);
    assert.match(calls, /called 555-0103/);
    assert.match(calls, /called 555-0199/);
  } finally {
    child.kill('SIGTERM');
  }
});
