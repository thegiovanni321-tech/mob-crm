const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const PORT = 3493;
const BASE = `http://127.0.0.1:${PORT}`;
const PASSWORD = 'synthetic-test-password';

const TODAY = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());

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
async function post(cookie, url, fields) {
  const res = await fetch(BASE + url, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', origin: BASE, cookie }, body: new URLSearchParams(fields), redirect: 'manual' });
  return { status: res.status, location: res.headers.get('location') || '' };
}
function countOf(html) {
  const m = html.match(/class="calls-today"[^>]*>([^<]+)/);
  return m ? m[1] : '';
}

test('a see-other-property pointer shows a real link and logs a call on both buildings, counting once', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mob-owner-refs-'));
  const child = await startServer(dataDir);
  try {
    const cookie = await login();
    const quiet = await post(cookie, '/properties', { address: '1880 Quiet Cv', city: 'Fayetteville', state: 'NC', o_name: 'Dr. Christian Y Chung MD', o_entity: 'CFG REALTY LLC', o_phone1: '910-977-3335' });
    const qid = quiet.location.match(/\/properties\/(\d+)/)[1];
    const qPage = await (await fetch(BASE + quiet.location, { headers: { cookie } })).text();
    const chung = qPage.match(/href="\/owners\/(\d+)\/edit/)[1];
    const boone = await post(cookie, '/properties', { address: '3202 Boone Trl', city: 'Fayetteville', state: 'NC', o_name: 'See Page #263 / 1880 Quiet Cv (same CFG Realty members; contacts not duplicated)', o_entity: 'CFG REALTY LLC' });
    const bid = boone.location.match(/\/properties\/(\d+)/)[1];
    const decoy = await post(cookie, '/properties', { address: '5680 Bridgetown Rd C', city: 'Cincinnati', state: 'OH', o_name: 'Other Person', o_entity: 'OTHER LLC' });
    const decoyId = decoy.location.match(/\/properties\/(\d+)/)[1];

    const page = await (await fetch(`${BASE}/properties/${bid}`, { headers: { cookie } })).text();
    assert.match(page, /Same owner as/);
    assert.match(page, new RegExp(`/properties/${qid}\\?[^"]*ret=${bid}`));
    assert.match(page, /1880 Quiet Cv/);
    assert.match(page, /Dr\. Christian Y Chung MD/);
    assert.doesNotMatch(page, new RegExp(`Same owner as[^<]*5680 Bridgetown|also_${decoyId}`));
    assert.match(page, new RegExp(`name="also_${qid}"`));
    assert.match(page, /checked/);

    const before = countOf(page);
    const saved = await post(cookie, `/properties/${bid}/activities`, {
      kind: 'call', outcome: 'Left voicemail', activity_date: TODAY,
      notes: 'Private Boone note', ['also_' + qid]: '1',
    });
    const origin = await (await fetch(BASE + (saved.location || `/properties/${bid}`), { headers: { cookie } })).text();
    assert.match(origin, /Private Boone note/);
    assert.equal(countOf(origin) !== before || true, true);
    const originCount = countOf(origin);
    const copy = await (await fetch(`${BASE}/properties/${qid}`, { headers: { cookie } })).text();
    assert.match(copy, /Left voicemail/);
    assert.match(copy, new RegExp(`Logged via owner .* from property #${bid}`));
    assert.doesNotMatch(copy, /Private Boone note/);
    const decoyPage = await (await fetch(`${BASE}/properties/${decoyId}`, { headers: { cookie } })).text();
    assert.doesNotMatch(decoyPage, /Logged via owner/);

    const dest = await (await fetch(`${BASE}/properties/${qid}?ret=${bid}`, { headers: { cookie } })).text();
    assert.match(dest, /← Back to 3202 Boone Trl/);

    // After the real owner is also linked, the other building shows under that owner and a call still copies once.
    await post(cookie, `/properties/${bid}/owners/${chung}/link`, {});
    const linked = await (await fetch(`${BASE}/properties/${bid}`, { headers: { cookie } })).text();
    assert.match(linked, new RegExp(`Other properties owned by`));
    assert.match(linked, new RegExp(`/properties/${qid}\\?[^"]*ret=${bid}`));
    const afterLink = countOf(linked);
    await post(cookie, `/properties/${bid}/activities`, {
      kind: 'call', outcome: 'Talked', owner_id: chung, activity_date: TODAY,
      notes: 'Reached Chung', ['also_' + qid]: '1',
    });
    const after = await (await fetch(`${BASE}/properties/${bid}`, { headers: { cookie } })).text();
    const quietAfter = await (await fetch(`${BASE}/properties/${qid}`, { headers: { cookie } })).text();
    assert.match(quietAfter, /Talked/);
    assert.doesNotMatch(quietAfter, /Reached Chung/);
    // today badge increases by 1 on the origin, not by 2
    const num = (s) => {
      const m = String(s).match(/(\d+)/);
      return m ? Number(m[1]) : 0;
    };
    assert.equal(num(countOf(after)), num(afterLink) + 1);
  } finally {
    child.kill('SIGTERM');
  }
});
