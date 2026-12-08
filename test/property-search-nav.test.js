const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const PORT = 3486;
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


function formFields(html, re) {
  const m = html.match(re);
  assert.ok(m, 'form present');
  const out = {};
  for (const f of m[1].matchAll(/<input type="hidden" name="([^"]+)" value="([^"]*)"/g)) out[f[1]] = unesc(f[2]);
  return out;
}
function arrows(html) {
  const out = {};
  for (const m of html.matchAll(/class="prop-arrow" href="([^"]+)" rel="(prev|next)"/g)) out[m[2]] = unesc(m[1]);
  out.disabled = (html.match(/prop-arrow is-disabled/g) || []).length;
  return out;
}

test('a record opened from the search bar always has clickable previous/next, also after logging a call, and delete-next matches', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mob-searchnav-'));
  const child = await startServer(dataDir);
  try {
    const cookie = await login();
    const ids = {};
    const mk = async (address, city, state) => {
      const r = await post(cookie, '/properties', { address, city, state, status: 'New' });
      ids[address] = r.location.match(/\/properties\/(\d+)/)[1];
    };
    await mk('100 Alpha Medical Way', 'Ocala', 'FL');
    await mk('200 Bravo Medical Way', 'Tampa', 'FL');
    await mk('300 Charlie Medical Way', 'Naples', 'FL');
    await mk('400 Palmetto Medical Way', 'Columbia', 'SC');
    await mk('500 Delta Medical Way', 'Tampa', 'FL');
    const statePage = listLinks(await get(cookie, '/states/FL')).map((l) => l.id);
    const at = statePage.indexOf(ids['200 Bravo Medical Way']);
    assert.ok(at > 0 && at < statePage.length - 1);

    // Exact full-address lookup: one search result.
    const q = '200 Bravo Medical Way, Tampa, FL';
    const res = listLinks(await get(cookie, '/search?q=' + encodeURIComponent(q)));
    assert.equal(res.length, 1);
    let page = await get(cookie, res[0].href);
    let nav = arrows(page);
    assert.equal(nav.disabled, 0, 'no disabled arrows');
    assert.equal(idOf(nav.prev), statePage[at - 1]);
    assert.equal(idOf(nav.next), statePage[at + 1]);
    for (const h of [nav.prev, nav.next]) { assert.equal(params(h).get('state'), 'FL'); assert.equal(params(h).get('from'), 'state'); }
    assert.match(page, /Back to search/);
    assert.match(page, /Previous and next walk FL properties/);
    // The arrow targets open and keep walking Florida.
    const nextPage = await get(cookie, nav.next);
    assert.equal(arrows(nextPage).prev && idOf(arrows(nextPage).prev), ids['200 Bravo Medical Way']);

    // Log a call attempt from that page, follow the redirect: arrows are still there.
    const callFields = formFields(page, /<form method="post" action="\/properties\/\d+\/activities" class="form grid logcall">([\s\S]*?)<label>/);
    assert.equal(callFields.q, q);
    const saved = await post(cookie, `/properties/${ids['200 Bravo Medical Way']}/activities`, { ...callFields, kind: 'call', outcome: 'No answer', activity_date: '2026-11-30', notes: 'synthetic' });
    assert.equal(idOf(saved.location), ids['200 Bravo Medical Way']);
    page = await get(cookie, saved.location);
    nav = arrows(page);
    assert.equal(nav.disabled, 0);
    assert.equal(idOf(nav.prev), statePage[at - 1]);
    assert.equal(idOf(nav.next), statePage[at + 1]);

    // Several search results: walk them in search-page order with q kept.
    const multi = listLinks(await get(cookie, '/search?q=Tampa'));
    assert.equal(multi.length, 2);
    const first = arrows(await get(cookie, multi[0].href));
    assert.equal(idOf(first.next), multi[1].id);
    assert.equal(params(first.next).get('q'), 'Tampa');
    assert.equal(first.disabled, 1, 'only Previous is disabled on the first of two results');

    // Delete from the one-result search lands on the next Florida state-list record.
    const edit = await get(cookie, `/properties/${ids['200 Bravo Medical Way']}/edit?q=${encodeURIComponent(q)}`);
    const delFields = formFields(edit, /<form method="post" action="\/properties\/\d+\/delete"[^>]*>([\s\S]*?)<button/);
    const del = await post(cookie, `/properties/${ids['200 Bravo Medical Way']}/delete`, delFields);
    assert.equal(idOf(del.location), statePage[at + 1]);
    assert.equal(params(del.location).get('state'), 'FL');
    assert.equal(params(del.location).get('from'), 'state');
    assert.equal((await fetch(`${BASE}/properties/${ids['400 Palmetto Medical Way']}`, { headers: { cookie } })).status, 200);
  } finally {
    child.kill('SIGTERM');
  }
});
