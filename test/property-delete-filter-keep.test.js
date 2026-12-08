const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const PORT = 3481;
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
const get = async (cookie, url) => (await fetch(BASE + url, { headers: { cookie } })).text();
const unesc = (s) => s.replace(/&amp;/g, '&');
// Property links on a list page, in the order shown.
function listLinks(html) {
  return [...html.matchAll(/href="(\/properties\/(\d+)(\?[^"#]*)?)"/g)].map((m) => ({ href: unesc(m[1]), id: m[2] }))
    .filter((l, i, all) => all.findIndex((x) => x.id === l.id) === i);
}
// Hidden fields inside the delete form on the edit page.
function deleteFields(html) {
  const m = html.match(/<form method="post" action="\/properties\/\d+\/delete"[^>]*>([\s\S]*?)<button/);
  assert.ok(m, 'delete form present');
  const out = {};
  for (const f of m[1].matchAll(/name="([^"]+)" value="([^"]*)"/g)) out[f[1]] = unesc(f[2]);
  return out;
}
async function deleteFrom(cookie, link) {
  const q = link.href.includes('?') ? link.href.slice(link.href.indexOf('?')) : '';
  const fields = deleteFields(await get(cookie, `/properties/${link.id}/edit${q}`));
  return { fields, ...(await post(cookie, `/properties/${link.id}/delete`, fields)) };
}
const idOf = (loc) => (loc.match(/^\/properties\/(\d+)/) || [])[1];
const params = (loc) => new URLSearchParams(loc.includes('?') ? loc.slice(loc.indexOf('?') + 1).split('#')[0] : '');

test('deleting keeps the State page, filtered list, search and Leads context instead of jumping to another state', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mob-delkeep-'));
  const child = await startServer(dataDir);
  try {
    const cookie = await login();
    const ids = {};
    const mk = async (address, city, state, callback_date = '') => {
      const r = await post(cookie, '/properties', { address, city, state, status: 'New', callback_date });
      ids[address] = r.location.match(/\/properties\/(\d+)/)[1];
    };
    for (const [a, c] of [['100 Alpha Medical', 'Ocala'], ['200 Bravo Medical', 'Tampa'], ['300 Charlie Medical', 'Naples'], ['400 Delta Medical', 'Destin']]) await mk(a, c, 'FL');
    // South Carolina records with callbacks so they rank on Callbacks (the old fallback list).
    for (const a of ['10 Palmetto Medical', '20 Palmetto Medical']) await mk(a, 'Columbia', 'SC', '2026-01-01');
    const stateOf = async (id) => (await get(cookie, `/properties/${id}`)).match(/<p class="muted">[^<]*?(FL|SC)/)[1];

    // 1) State page (from=state): delete goes to the next Florida row in the page order.
    let page = listLinks(await get(cookie, '/states/FL'));
    assert.equal(page.length, 4);
    const del1 = await deleteFrom(cookie, page[1]);
    assert.equal(del1.fields.state, 'FL');
    assert.equal(del1.fields.from, 'state');
    assert.equal(idOf(del1.location), page[2].id, 'lands on the row right after the deleted one');
    assert.equal(params(del1.location).get('state'), 'FL');
    assert.equal(params(del1.location).get('from'), 'state');
    assert.equal(await stateOf(idOf(del1.location)), 'FL');

    // Prev/next arrows on that record stay in Florida.
    const rec = await get(cookie, del1.location);
    for (const m of rec.matchAll(/class="prop-arrow" href="([^"]+)"/g)) {
      const href = unesc(m[1]);
      assert.equal(params(href).get('state'), 'FL');
      assert.equal(await stateOf(idOf(href)), 'FL');
    }

    // State page sorted by City/Address: sort is kept and order respected.
    page = listLinks(await get(cookie, '/states/FL?sort=city'));
    const cityOrder = [['400 Delta Medical', 'Destin'], ['300 Charlie Medical', 'Naples'], ['100 Alpha Medical', 'Ocala'], ['200 Bravo Medical', 'Tampa']]
      .map(([a]) => ids[a]);
    assert.deepEqual(page.map((l) => l.id), cityOrder.filter((id) => page.some((l) => l.id === id)));
    assert.equal(page.length, 3);
    const del2 = await deleteFrom(cookie, page[0]);
    assert.equal(idOf(del2.location), page[1].id);
    assert.equal(params(del2.location).get('sort'), 'city');
    assert.equal(params(del2.location).get('state'), 'FL');

    // Last row of the state list falls back to the previous Florida row; empty list returns to the state page.
    page = listLinks(await get(cookie, '/states/FL?sort=city'));
    assert.equal(page.length, 2);
    const del3 = await deleteFrom(cookie, page[1]);
    assert.equal(idOf(del3.location), page[0].id);
    const del4 = await deleteFrom(cookie, { href: del3.location, id: page[0].id });
    assert.equal(del4.location.split('?')[0], '/states/FL');
    assert.equal(params(del4.location).get('sort'), 'city');

    // 2) Properties list filtered by state + sort.
    for (const [a, c] of [['500 Echo Medical', 'Miami'], ['600 Foxtrot Medical', 'Orlando'], ['700 Golf Medical', 'Sarasota']]) await mk(a, c, 'FL');
    page = listLinks(await get(cookie, '/properties?state=FL&sort=addr'));
    assert.deepEqual(page.map((l) => l.id), [ids['500 Echo Medical'], ids['600 Foxtrot Medical'], ids['700 Golf Medical']]);
    const del5 = await deleteFrom(cookie, page[0]);
    assert.equal(del5.location, `/properties/${ids['600 Foxtrot Medical']}?state=FL&sort=addr`);

    // 3) Search results.
    page = listLinks(await get(cookie, '/search?q=' + encodeURIComponent('Medical Orlando')));
    assert.equal(page[0].id, ids['600 Foxtrot Medical']);
    const delS = await deleteFrom(cookie, page[0]);
    // One-match search: delete-next walks that property's state list (same fallback as the arrows).
    assert.equal(idOf(delS.location), ids['700 Golf Medical']);
    assert.equal(params(delS.location).get('state'), 'FL');
    assert.equal(params(delS.location).get('from'), 'state');

    // 4) Leads filtered to Florida: next lead stays in FL; last one returns to Leads?state=FL.
    await mk('800 Hotel Medical', 'Jupiter', 'FL');
    await post(cookie, `/properties/${ids['20 Palmetto Medical']}/lead`, {});
    await post(cookie, `/properties/${ids['700 Golf Medical']}/lead`, {});
    await post(cookie, `/properties/${ids['800 Hotel Medical']}/lead`, {});
    page = listLinks(await get(cookie, '/leads?state=FL'));
    assert.deepEqual(page.map((l) => l.id), [ids['800 Hotel Medical'], ids['700 Golf Medical']]);
    const delL = await deleteFrom(cookie, page[0]);
    assert.equal(idOf(delL.location), ids['700 Golf Medical']);
    assert.equal(params(delL.location).get('state'), 'FL');
    assert.equal(params(delL.location).get('from'), 'leads');
    const delL2 = await deleteFrom(cookie, { href: delL.location, id: ids['700 Golf Medical'] });
    assert.equal(delL2.location.split('#')[0], '/leads?state=FL');

    // South Carolina records were never deleted.
    assert.equal((await fetch(`${BASE}/properties/${ids['10 Palmetto Medical']}`, { headers: { cookie } })).status, 200);
    assert.equal((await fetch(`${BASE}/properties/${ids['20 Palmetto Medical']}`, { headers: { cookie } })).status, 200);
  } finally {
    child.kill('SIGTERM');
  }
});
