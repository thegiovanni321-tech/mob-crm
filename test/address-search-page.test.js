const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const PORT = 3494;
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
async function get(cookie, url) {
  const res = await fetch(BASE + url, { headers: { cookie } });
  return { status: res.status, html: await res.text() };
}
function hrefRe(kind, id) {
  if (kind === 'prop') return new RegExp(`href="[^"]*/properties/${id}(?:\\?|")`);
  return new RegExp(`href="[^"]*/comps/${kind}/${id}(?:\\?|")`);
}

test('full-address search finds the property and sale comp; list filters are ignored; St/Street works', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mob-addr-search-'));
  const child = await startServer(dataDir);
  try {
    const cookie = await login();
    const created = await post(cookie, '/properties', {
      address: '1251 Oliver St', city: 'Fayetteville', state: 'NC', zip: '28304',
      o_name: 'Oliver Test Owner', status: 'Attempted', rba: '2916', notes: 'Carolina Vascular Institute',
    });
    const pid = created.location.match(/\/properties\/(\d+)/)[1];
    const page = await get(cookie, `/properties/${pid}`);
    assert.equal(page.status, 200);

    // Mark status Attempted if the create form defaulted to New
    await post(cookie, `/properties/${pid}`, {
      address: '1251 Oliver St', city: 'Fayetteville', state: 'NC', zip: '28304',
      status: 'Attempted', rba: '2916', notes: 'Carolina Vascular Institute',
    });

    const decoy = await post(cookie, '/properties', {
      address: '200 Other St', city: 'Fayetteville', state: 'NC', zip: '28304',
      o_name: 'Decoy Owner', status: 'New', rba: '8000',
    });
    const decoyId = decoy.location.match(/\/properties\/(\d+)/)[1];

    const sale = await post(cookie, '/comps/sales', {
      address: '1251 Oliver St', city: 'Fayetteville', state: 'NC', zip: '28304',
      sale_date: '2004-10-04', price: '80000', property_id: pid,
    });
    const saleId = sale.location.match(/\/comps\/sales\/(\d+)/)[1];

    const queries = [
      '1251 Oliver St',
      '1251 Oliver',
      'Oliver St',
      '1251 Oliver St, Fayetteville, NC 28304',
      '1251 Oliver Street, Fayetteville, NC 28304',
      '1251 Oliver Street',
      '  1251  Oliver St ,  Fayetteville , NC  28304  ',
    ];
    for (const q of queries) {
      const search = await get(cookie, '/search?q=' + encodeURIComponent(q));
      assert.equal(search.status, 200, q);
      assert.match(search.html, hrefRe('prop', pid), 'search property ' + q);
      const list = await get(cookie, '/properties?q=' + encodeURIComponent(q));
      assert.match(list.html, hrefRe('prop', pid), 'list property ' + q);
      const filtered = await get(cookie, '/properties?status=New&q=' + encodeURIComponent(q));
      assert.match(filtered.html, hrefRe('prop', pid), 'filtered list should ignore status=New for ' + q);
    }

    const full = await get(cookie, '/search?q=' + encodeURIComponent('1251 Oliver St, Fayetteville, NC 28304'));
    assert.match(full.html, hrefRe('sales', saleId), 'global search includes the sale comp');
    assert.match(full.html, /Sale comps/);
    // exact street should list 1251 before a different Oliver St if both matched a broader query
    const oliver = await get(cookie, '/search?q=' + encodeURIComponent('Oliver St'));
    const firstProp = oliver.html.match(/href="\/properties\/(\d+)/);
    // both may show; 1251 is not necessarily first for a partial "Oliver St" (not an exact unique street of the query)
    assert.match(oliver.html, hrefRe('prop', pid));

    const newOnly = await get(cookie, '/properties?status=New');
    assert.doesNotMatch(newOnly.html, hrefRe('prop', pid));
    assert.match(newOnly.html, hrefRe('prop', decoyId));

    const ownerHit = await get(cookie, '/search?q=' + encodeURIComponent('Oliver Test Owner'));
    assert.match(ownerHit.html, hrefRe('prop', pid));
    assert.match(ownerHit.html, /Oliver Test Owner/);
  } finally {
    child.kill('SIGTERM');
  }
});
