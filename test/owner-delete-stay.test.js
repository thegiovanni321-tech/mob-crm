const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const PORT = 3492;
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
async function post(cookie, url, fields) {
  const res = await fetch(BASE + url, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', origin: BASE, cookie }, body: new URLSearchParams(fields), redirect: 'manual' });
  return { status: res.status, location: res.headers.get('location') || '' };
}
function params(url) {
  const q = (url.split('?')[1] || '').split('#')[0];
  return new URLSearchParams(q);
}
function pathOf(url) {
  return url.split('?')[0].split('#')[0];
}

test('deleting or unlinking an owner from a property page returns to that property with list context; Owners-tab delete still goes to /owners', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mob-owner-stay-'));
  const child = await startServer(dataDir);
  try {
    const cookie = await login();
    const created = await post(cookie, '/properties', { address: '100 Stay Put Ave', city: 'Fayetteville', state: 'NC', o_name: 'Delete Me Contact', rba: '8000' });
    const pid = created.location.match(/\/properties\/(\d+)/)[1];
    const page = await (await fetch(`${BASE}/properties/${pid}?from=cb&cb_at=0&state=NC`, { headers: { cookie } })).text();
    const editHref = page.match(/href="(\/owners\/\d+\/edit\?[^"]+)"/)[1];
    const decodedBack = decodeURIComponent((editHref.split('back=')[1] || '').split('&')[0]);
    assert.equal(pathOf(decodedBack), `/properties/${pid}`);
    assert.equal(params(decodedBack).get('from'), 'cb');
    assert.equal(params(decodedBack).get('cb_at'), '0');
    assert.equal(params(decodedBack).get('state'), 'NC');
    assert.match(page, /name="from" value="cb"/);
    assert.match(page, /name="cb_at" value="0"/);
    assert.match(page, /name="state" value="NC"/);
    assert.match(page, /id="owners"/);

    const oid = editHref.match(/\/owners\/(\d+)\/edit/)[1];
    const edit = await (await fetch(BASE + editHref, { headers: { cookie } })).text();
    assert.match(edit, /name="back"/);
    const hiddenBack = edit.match(/action="\/owners\/\d+\/delete"[\s\S]*?name="back" value="([^"]*)"/)[1];
    assert.equal(hiddenBack.replace(/&amp;/g, '&'), decodedBack);

    const other = await post(cookie, '/properties', { address: '200 Other St', city: 'Fayetteville', state: 'NC', o_name: 'Keep Tab Owner', rba: '9000' });
    const otherPid = other.location.match(/\/properties\/(\d+)/)[1];
    const otherPage = await (await fetch(`${BASE}/properties/${otherPid}`, { headers: { cookie } })).text();
    const otherOid = otherPage.match(/href="\/owners\/(\d+)\/edit/)[1];
    const fromOwners = await post(cookie, `/owners/${otherOid}/delete`, {});
    assert.equal(pathOf(fromOwners.location), '/owners');
    assert.equal((await fetch(`${BASE}/owners/${otherOid}`, { headers: { cookie }, redirect: 'manual' })).status, 404);
    assert.equal((await fetch(`${BASE}/properties/${otherPid}`, { headers: { cookie } })).status, 200);

    const fromProp = await post(cookie, `/owners/${oid}/delete`, { back: `/properties/${pid}?from=cb&cb_at=0&state=NC` });
    assert.equal(fromProp.status, 302);
    assert.equal(pathOf(fromProp.location), `/properties/${pid}`);
    const locParams = params(fromProp.location);
    assert.equal(locParams.get('from'), 'cb');
    assert.equal(locParams.get('cb_at'), '0');
    assert.equal(locParams.get('state'), 'NC');
    assert.equal(locParams.get('notice'), 'owner-deleted');
    assert.match(fromProp.location, /#owners/);

    const after = await (await fetch(BASE + fromProp.location.replace(/#.*$/, ''), { headers: { cookie } })).text();
    assert.match(after, /Owner contact deleted/);
    assert.match(after, /100 Stay Put Ave/);
    assert.match(after, /from=cb/);
    assert.doesNotMatch(after, /Delete Me Contact/);

    const linked = await post(cookie, '/properties', { address: '300 Unlink St', city: 'Fayetteville', state: 'NC', o_name: 'Unlink Me', rba: '7000' });
    const linkPid = linked.location.match(/\/properties\/(\d+)/)[1];
    const linkPage = await (await fetch(`${BASE}/properties/${linkPid}?from=cb&cb_at=2`, { headers: { cookie } })).text();
    const linkOid = linkPage.match(/href="\/owners\/(\d+)\/edit/)[1];
    const unlinked = await post(cookie, `/properties/${linkPid}/owners/${linkOid}/unlink`, { from: 'cb', cb_at: '2' });
    assert.equal(pathOf(unlinked.location), `/properties/${linkPid}`);
    assert.equal(params(unlinked.location).get('from'), 'cb');
    assert.equal(params(unlinked.location).get('cb_at'), '2');
    assert.equal(params(unlinked.location).get('notice'), 'owner-unlinked');
    const unlinkedPage = await (await fetch(BASE + unlinked.location.replace(/#.*$/, ''), { headers: { cookie } })).text();
    assert.match(unlinkedPage, /Owner unlinked from this property/);
    assert.equal((await fetch(`${BASE}/owners/${linkOid}`, { headers: { cookie } })).status, 200);
  } finally {
    child.kill('SIGTERM');
  }
});
