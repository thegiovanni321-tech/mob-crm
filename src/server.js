const express = require('express'); const path = require('path'); const crypto = require('crypto');
const multer = require('multer');
const { migrate } = require('./db');
const auth = require('./auth');
const V = require('./views');
const { esc, layout, propertyRows, groupedPropertyRows, filterForm, badge, newBadge, leadBadge, fmtDate, isoDate, money, numf, pct, telHref, firstEmail, qs, STATUSES, OUTCOMES, STATE_NAMES } = V;
const { IS_NEW_SQL } = require('./property-flags');
const Nav = require('./property-nav');
const Follow = require('./followups');
const Ages = require('./owner-ages');
const Return = require('./callback-return');
const People = require('./same-person');
const Crexi = require('./crexi-weekly');
const CrexiRecords = require('./crexi-records-import');
const AnalystLeases = require('./analyst-lease-import');
const BulkDelete = require('./property-bulk-delete');
const OwnerRefs = require('./owner-refs');
const AddressSearch = require('./address-search');
const PropertyOwnerImport = require('./property-owner-import');
const TZ = process.env.TZ_NAME || 'America/New_York';
const today = () => new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
const plusDays = (d, n) => { const x = new Date(d + 'T12:00:00Z'); x.setUTCDate(x.getUTCDate() + n); return x.toISOString().slice(0, 10); };
const nz = (v) => { if (v === undefined || v === null) return null; const s = String(v).trim(); return s === '' ? null : s; };
const nnum = (v) => { const s = nz(v); if (s === null) return null; const n = Number(s.replace(/[$,%\s]/g, '')); return Number.isFinite(n) ? n : null; };
const ndate = (v) => { const s = nz(v); return s && /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : null; };
const STATE_CODES = new Set(Object.keys(STATE_NAMES));
const nstate = (v) => { const s = (nz(v) || '').toUpperCase(); if (STATE_CODES.has(s)) return s; const hit = Object.entries(STATE_NAMES).find(([, n]) => n.toUpperCase() === s); return hit ? hit[0] : null; };

let db;
const app = express();
app.set('trust proxy', 1);
app.disable('x-powered-by');
app.use((req, res, next) => { res.setHeader('X-Frame-Options', 'DENY'); res.setHeader('Referrer-Policy', 'same-origin'); res.setHeader('X-Content-Type-Options', 'nosniff'); next(); });
app.use('/static', express.static(path.join(__dirname, '..', 'public'), { maxAge: '1d' }));
app.use(express.urlencoded({ extended: false, limit: '200kb' }));
const ageUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 8 * 1024 * 1024 } });
const crexiUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 100 * 1024 * 1024, files: 80 } });
const crexiPlans = new Map();
const ageImports = new Map();
const wrap = (fn) => (req, res, next) => fn(req, res, next).catch(next);

app.get('/healthz', (req, res) => res.send('ok'));
require('./sync-api')(app, () => db); // token-protected push API used by the box (no-op without SYNC_TOKEN)
app.get('/login', (req, res) => res.send(loginPage(req.query.next, req.query.e)));
app.post('/login', (req, res) => {
  const ip = req.ip; const next = typeof req.body.next === 'string' && req.body.next.startsWith('/') && !req.body.next.startsWith('//') ? req.body.next : '/';
  if (auth.rateLimited(ip)) return res.status(429).send(loginPage(next, 'Too many attempts. Try again in 15 minutes.'));
  if (!auth.checkPassword(req.body.password || '')) { auth.noteFail(ip); return res.status(401).send(loginPage(next, 'Wrong password.')); }
  auth.setSession(res, req.secure); res.redirect(next);
});
app.get('/logout', (req, res) => { auth.clearSession(res); res.redirect('/login'); });
app.use(auth.requireAuth);
const Calls = require('./calls');
// One DB hit per request: today's call count for the header (AsyncLocalStorage so layout() can read it).
app.use(async (req, res, next) => {
  let n = 0;
  let leads = 0;
  try { n = await Calls.todayCount(db); } catch (e) { console.error('[calls] today count', e.message); }
  try { const [r] = await db.query('SELECT count(*)::int n FROM properties WHERE lead_at IS NOT NULL'); leads = r ? r.n : 0; } catch (e) { console.error('[leads] count', e.message); }
  res.locals.callsToday = n;
  Calls.run({ callsToday: n, leadsCount: leads }, () => next());
});
const Att = require('./attachments');
app.get('/files/:id', wrap(async (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (!Number.isFinite(id)) return res.status(404).send('Not found');
  const row = await Att.getWithData(db, id);
  if (!row) return res.status(404).send(layout('Not found', '<h1>Not found</h1>'));
  const name = String(row.filename || 'file').replace(/[\r\n"]/g, '_');
  res.setHeader('Content-Type', row.mime_type || 'application/octet-stream');
  res.setHeader('Content-Length', row.size_bytes);
  res.setHeader('Content-Disposition', `inline; filename="${name}"; filename*=UTF-8''${encodeURIComponent(name)}`);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Cache-Control', 'private, no-store');
  const buf = Buffer.isBuffer(row.data) ? row.data : Buffer.from(row.data);
  res.end(buf);
}));
app.get('/documents/:id', wrap(async (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (!Number.isFinite(id)) return res.status(404).send('Not found');
  const [doc] = await db.query('SELECT filename, content_type, bytes, size FROM property_documents WHERE id=$1', [id]);
  if (!doc) return res.status(404).send(layout('Not found', '<h1>Document not found</h1>'));
  const name = String(doc.filename || 'offering-memorandum.pdf').replace(/[\r\n"]/g, '_');
  res.setHeader('Content-Type', doc.content_type || 'application/pdf');
  res.setHeader('Content-Length', doc.size || 0);
  res.setHeader('Content-Disposition', `inline; filename="${name}"`);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Cache-Control', 'private, no-store');
  const buf = Buffer.isBuffer(doc.bytes) ? doc.bytes : Buffer.from(doc.bytes);
  res.end(buf);
}));
// When .remote-sync.json exists (and no DATABASE_URL), this box copy is a read-only snapshot: the hosted app is live.
const REMOTE = require('./remote-sync').loadConfig();
if (REMOTE) {
  V.BANNER.html = `<div class="notlive" style="background:#b42318;color:#fff;padding:.6rem 1rem;font-weight:600">Not live: read-only snapshot on the box. Use the live CRM at <a style="color:#fff;text-decoration:underline" href="${esc(REMOTE.url)}">${esc(REMOTE.url.replace(/^https?:\/\//, ''))}</a>. Changes here are blocked.</div>`;
  app.use((req, res, next) => {
    if (req.method === 'GET' || req.method === 'HEAD') return next();
    res.status(403).send(layout('Read-only', `<h1>This copy is read-only</h1><p>Edits made here would not reach the live CRM. Make this change at <a href="${esc(REMOTE.url + req.originalUrl)}">${esc(REMOTE.url)}</a>.</p>`));
  });
}

// ---------- shared queries ----------
// "New" badge is derived (see property-flags.js): recent, still untouched, and not yet called.
const PROP_SELECT = `SELECT p.*, (p.callback_date IS NOT NULL AND p.callback_date <= $1::date) AS cb_due,
  ${IS_NEW_SQL} AS is_new,
  (SELECT string_agg(DISTINCT o.name, ', ') FROM property_owners po JOIN owners o ON o.id=po.owner_id WHERE po.property_id=p.id) AS owner_names,
  (SELECT string_agg(DISTINCT o.entity, ', ') FROM property_owners po JOIN owners o ON o.id=po.owner_id WHERE po.property_id=p.id) AS entities,
  (SELECT string_agg(t.name, ', ' ORDER BY t.name) FROM property_tenants pt JOIN tenants t ON t.id=pt.tenant_id WHERE pt.property_id=p.id) AS tenant_names
  FROM properties p`;
function searchFieldClause(alias, fields, i) {
  return fields.map((c) => `${alias}.${c} ILIKE $${i}`).join(' OR ');
}
function ownerSearchClause(i, phoneSql) {
  return `EXISTS (SELECT 1 FROM property_owners po JOIN owners o ON o.id=po.owner_id WHERE po.property_id=p.id AND
        (o.name ILIKE $${i} OR o.entity ILIKE $${i} OR o.email ILIKE $${i} OR o.mailing_address ILIKE $${i} OR ${phoneSql}))`;
}
function tenantSearchClause(i) {
  return `EXISTS (SELECT 1 FROM property_tenants pt JOIN tenants t ON t.id=pt.tenant_id WHERE pt.property_id=p.id AND t.name ILIKE $${i})`;
}
function buildFilter(f) {
  const where = ['$1::date IS NOT NULL']; const params = [today()]; // $1 = today (used by cb filters / cb_due)
  const add = (sql, v) => { params.push(v); where.push(sql.replace(/\?/g, '$' + params.length)); };
  const q = f.q && String(f.q).trim();
  // A typed search looks up the record itself, so leftover list filters (status, state, callback, tenant, owner) must not hide it.
  if (!q) {
    if (f.state) { if (f.state === 'Unknown') where.push('p.state IS NULL'); else add('p.state = ?', f.state); }
    if (f.tenant) add('EXISTS (SELECT 1 FROM property_tenants pt WHERE pt.property_id=p.id AND pt.tenant_id = ?::int)', f.tenant);
    if (f.status) add('p.status = ?', f.status);
    if (f.cb === 'due') where.push('p.callback_date <= $1::date');
    if (f.cb === 'week') where.push("p.callback_date <= $1::date + 7");
    if (f.cb === 'any') where.push('p.callback_date IS NOT NULL');
    if (f.cb === 'none') where.push('p.callback_date IS NULL');
    if (f.cb === 'upcoming') where.push("p.callback_date > $1::date AND p.callback_date <= $1::date + 14");
    if (f.owner) add('EXISTS (SELECT 1 FROM property_owners po WHERE po.property_id=p.id AND po.owner_id = ?::int)', f.owner);
  } else {
    const parts = AddressSearch.queryParts(q);
    const needles = parts.significant.length ? parts.significant : [q];
    const tokenClauses = needles.map((tok) => {
      params.push('%' + tok + '%');
      const i = params.length;
      return `(${searchFieldClause('p', ['address', 'city', 'state', 'zip', 'notes', 'tenancy'], i)}
      OR ${ownerSearchClause(i, 'false')}
      OR ${tenantSearchClause(i)})`;
    });
    let phone = '';
    if (parts.digits.length >= 4) {
      params.push('%' + parts.digits + '%');
      phone = ` OR EXISTS (SELECT 1 FROM property_owners po JOIN owners o ON o.id=po.owner_id WHERE po.property_id=p.id AND regexp_replace(concat_ws(' ',o.phone1,o.phone2,o.phone3,o.phone4,o.phone5),'\\D','','g') LIKE $${params.length})`;
    }
    where.push('((' + tokenClauses.join(' AND ') + ')' + phone + ')');
  }
  return { where: ' WHERE ' + where.join(' AND '), params };
}
const SORTS = Nav.SORT_SQL;
const sortLinks = (f, base, keep, addrKey = 'addr') => `<span class="sort small">Sort: ${[['added', 'Newest added'], [addrKey, addrKey === 'city' ? 'City/Address' : 'State/City'], ['cb', 'Callback'], ['recent', 'Recently updated']]
  .map(([k, l]) => `<a class="${(f.sort || 'added') === k ? 'on' : ''}" href="${base}${qs({ ...keep, sort: k, page: '' })}">${l}</a>`).join(' ')}</span>`;
async function listProps(f, limit = 200, offset = 0) {
  const { where, params } = buildFilter(f);
  const order = Nav.sortSql(f.sort); // default: newest added first (same-batch rows keep the State/City order)
  const q = f.q && String(f.q).trim();
  if (q) {
    const rows = await db.query(`${PROP_SELECT}${where} ORDER BY ${order}`, params);
    const ranked = AddressSearch.rankRecords(rows, q);
    return { n: ranked.length, rows: ranked.slice(offset, offset + limit) };
  }
  const [{ n }] = await db.query(`SELECT count(*)::int n FROM properties p${where}`, params);
  const rows = await db.query(`${PROP_SELECT}${where} ORDER BY ${order} LIMIT ${limit} OFFSET ${offset}`, params);
  return { n, rows };
}
const stateCounts = () => db.query(`SELECT COALESCE(state,'Unknown') state, count(*)::int n FROM properties GROUP BY 1 ORDER BY 1`);
const tenantList = () => db.query('SELECT id, name FROM tenants ORDER BY name');
const pick = (q) => ({ q: nz(q.q) || '', state: nz(q.state) || '', tenant: nz(q.tenant) || '', status: nz(q.status) || '', cb: nz(q.cb) || '', sort: nz(q.sort) || '', owner: nz(q.owner) || '' });
function pager(n, page, per, base) {
  const pages = Math.ceil(n / per); if (pages <= 1) return '';
  const link = (p, l) => `<a class="btn ghost" href="${base}${base.includes('?') ? '&' : '?'}page=${p}">${l}</a>`;
  return `<div class="pager">${page > 1 ? link(page - 1, '‹ Prev') : ''}<span class="muted">Page ${page} of ${pages}</span>${page < pages ? link(page + 1, 'Next ›') : ''}</div>`;
}

// ---------- pages ----------
app.get('/', wrap(async (req, res) => {
  const t = today();
  const [c] = await db.query(`SELECT count(*)::int props, count(*) FILTER (WHERE callback_date <= $1::date)::int due,
    count(*) FILTER (WHERE callback_date BETWEEN $1::date + 1 AND $1::date + 7)::int week, count(*) FILTER (WHERE status='New')::int fresh,
    (SELECT count(*) FROM owners)::int owners, (SELECT count(*) FROM tenants)::int tenants FROM properties`, [t]);
  const states = await stateCounts();
  const recent = await db.query(`SELECT a.*, p.address, p.city, p.state, o.name owner_name FROM activities a JOIN properties p ON p.id=a.property_id
    LEFT JOIN owners o ON o.id=a.owner_id WHERE a.kind <> 'import' ORDER BY a.created_at DESC LIMIT 8`);
  res.send(layout('Home', `<h1>Dashboard</h1>
  <div class="cards">
    <a class="card" href="/properties"><b>${c.props}</b><span>Properties</span></a>
    <a class="card warn" href="/callbacks"><b>${c.due}</b><span>Callbacks due</span></a>
    <a class="card" href="/properties?cb=week"><b>${c.week}</b><span>Due next 7 days</span></a>
    <a class="card" href="/properties?status=New"><b>${c.fresh}</b><span>Never called</span></a>
    <a class="card" href="/owners"><b>${c.owners}</b><span>Owners</span></a>
    <a class="card" href="/tenants"><b>${c.tenants}</b><span>Tenants</span></a>
  </div>
  <div class="actions"><a class="btn" href="/properties/new">+ Add property</a> <a class="btn ghost" href="/owners/new">+ Add owner</a> <a class="btn ghost" href="/export.csv">Export CSV</a> <a class="btn ghost" href="/admin/import-owner-ages">Import owner ages</a> <a class="btn ghost" href="/admin/import-crexi-weekly">Import Crexi week</a> <a class="btn ghost" href="/admin/import-crexi-records">Import Crexi records</a> <a class="btn ghost" href="/admin/import-analyst-leases">Import analyst leases</a> <a class="btn ghost" href="/admin/import-property-owners">Import properties</a> <a class="btn ghost" href="/admin/delete-properties">Bulk delete properties</a></div>
  <h2>Properties by state</h2>${stateGrid(states)}
  <h2>Recent activity</h2>${recent.length ? activityList(recent, true) : '<p class="muted">No calls logged in the app yet.</p>'}`, { active: 'home' }));
}));
function stateGrid(states) {
  return `<div class="states">${states.map((s) => `<a href="/states/${esc(s.state)}"><b>${esc(s.state)}</b><span>${esc(STATE_NAMES[s.state] || 'No state')}</span><em>${s.n}</em></a>`).join('')}</div>`;
}
app.get('/states', wrap(async (req, res) => {
  const states = await db.query(`SELECT COALESCE(state,'Unknown') state, count(*)::int n, count(*) FILTER (WHERE status <> 'New')::int worked,
    count(*) FILTER (WHERE callback_date <= $1::date)::int due FROM properties GROUP BY 1 ORDER BY n DESC, 1`, [today()]);
  res.send(layout('States', `<h1>Properties by state</h1><p class="muted">${states.length} states · ${states.reduce((a, s) => a + s.n, 0)} properties</p>
  <table class="tbl"><thead><tr><th>State</th><th class="num">Properties</th><th class="num">Contacted</th><th class="num">Callbacks due</th></tr></thead><tbody>
  ${states.map((s) => `<tr><td><a href="/states/${esc(s.state)}"><b>${esc(s.state)}</b> ${esc(STATE_NAMES[s.state] || '')}</a></td><td class="num">${s.n}</td><td class="num">${s.worked}</td><td class="num">${s.due ? `<a class="due" href="/properties?state=${esc(s.state)}&cb=due">${s.due}</a>` : 0}</td></tr>`).join('')}
  </tbody></table>`, { active: 'states' }));
}));
app.get('/states/:st', wrap(async (req, res) => {
  const st = req.params.st.toUpperCase() === 'UNKNOWN' ? 'Unknown' : req.params.st.toUpperCase();
  const f = { ...pick(req.query), state: st }; const page = Math.max(1, parseInt(req.query.page) || 1);
  const { n, rows } = await listProps(f, 200, (page - 1) * 200);
  const tenants = await db.query(`SELECT t.id, t.name, count(*)::int n FROM tenants t JOIN property_tenants pt ON pt.tenant_id=t.id JOIN properties p ON p.id=pt.property_id
    WHERE ${st === 'Unknown' ? 'p.state IS NULL' : 'p.state = $1'} GROUP BY t.id ORDER BY n DESC, t.name`, st === 'Unknown' ? [] : [st]);
  res.send(layout(st, `<p class="crumbs"><a href="/states">States</a> ›</p><h1>${esc(STATE_NAMES[st] || st)} <span class="muted">(${n})</span></h1>
  <details class="box"><summary>Tenants in ${esc(st)} (${tenants.length})</summary><div class="chips">${tenants.map((t) => `<a href="/states/${esc(st)}?tenant=${t.id}">${esc(t.name)} <em>${t.n}</em></a>`).join('')}</div></details>
  ${filterForm(f, await tenantList(), await stateCounts(), '/properties')}
  <p><a class="btn ghost small" href="/export.csv${qs({ ...f })}">Export these to CSV</a> ${sortLinks(f, '/states/' + encodeURIComponent(st), { ...f, state: '' }, 'city')}</p>
  ${propertyRows(rows, { showState: false, list: { ...f, from: 'state' } })}${pager(n, page, 200, '/states/' + encodeURIComponent(st) + qs({ ...f, state: '' }))}`, { active: 'states' }));
}));
app.get('/tenants', wrap(async (req, res) => {
  const q = nz(req.query.q);
  const rows = await db.query(`SELECT t.id, t.name, count(pt.property_id)::int n, count(DISTINCT p.state)::int states,
    count(*) FILTER (WHERE p.status <> 'New')::int worked FROM tenants t LEFT JOIN property_tenants pt ON pt.tenant_id=t.id LEFT JOIN properties p ON p.id=pt.property_id
    ${q ? 'WHERE t.name ILIKE $1' : ''} GROUP BY t.id ORDER BY t.name`, q ? ['%' + q + '%'] : []);
  res.send(layout('Tenants', `<h1>Tenants <span class="muted">(${rows.length})</span></h1>
  <form class="filters" action="/tenants"><input type="search" name="q" value="${esc(q)}" placeholder="Filter tenants…"><button>Filter</button> <a class="btn ghost" href="/tenants/new">+ Add tenant</a></form>
  <table class="tbl"><thead><tr><th>Tenant group</th><th class="num">Properties</th><th class="num">States</th><th class="num">Contacted</th></tr></thead><tbody>
  ${rows.map((t) => `<tr><td><a href="/tenants/${t.id}">${esc(t.name)}</a></td><td class="num">${t.n}</td><td class="num">${t.states}</td><td class="num">${t.worked}</td></tr>`).join('')}</tbody></table>`, { active: 'tenants' }));
}));
app.get('/tenants/new', (req, res) => res.send(layout('New tenant', `<h1>New tenant</h1><form method="post" action="/tenants" class="form">
  <label>Name<input name="name" required></label><label>Notes<textarea name="notes" rows="3"></textarea></label><button>Create</button></form>`, { active: 'tenants' })));
app.post('/tenants', wrap(async (req, res) => {
  const name = nz(req.body.name); if (!name) return res.redirect('/tenants/new');
  const [t] = await db.query('INSERT INTO tenants (name, notes) VALUES ($1,$2) ON CONFLICT (name) DO UPDATE SET name=EXCLUDED.name RETURNING id', [name, nz(req.body.notes)]);
  res.redirect('/tenants/' + t.id);
}));
app.get('/tenants/:id', wrap(async (req, res) => {
  const [t] = await db.query('SELECT * FROM tenants WHERE id=$1', [parseInt(req.params.id) || 0]); if (!t) return res.status(404).send(layout('Not found', '<h1>Not found</h1>'));
  const f = { ...pick(req.query), tenant: String(t.id) }; const { n, rows } = await listProps(f, 1000);
  const byState = await db.query(`SELECT COALESCE(p.state,'Unknown') state, count(*)::int n FROM property_tenants pt JOIN properties p ON p.id=pt.property_id WHERE pt.tenant_id=$1 GROUP BY 1 ORDER BY n DESC`, [t.id]);
  const tenancy = await db.query(`SELECT COALESCE(p.tenancy,'(blank)') tenancy, count(*)::int n FROM property_tenants pt JOIN properties p ON p.id=pt.property_id WHERE pt.tenant_id=$1 GROUP BY 1 ORDER BY n DESC`, [t.id]);
  res.send(layout(t.name, `<p class="crumbs"><a href="/tenants">Tenants</a> ›</p><h1>${esc(t.name)} <span class="muted">(${n})</span></h1>
  <div class="chips">${byState.map((s) => `<a href="/tenants/${t.id}?state=${esc(s.state)}">${esc(s.state)} <em>${s.n}</em></a>`).join('')}</div>
  <p class="muted small">Tenancy: ${tenancy.map((x) => `${esc(x.tenancy)} (${x.n})`).join(' · ')}</p>
  <details class="box"${t.notes ? ' open' : ''}><summary>Tenant notes</summary><form method="post" action="/tenants/${t.id}" class="form">
  <label>Name<input name="name" value="${esc(t.name)}" required></label><label>Notes<textarea name="notes" rows="3">${esc(t.notes)}</textarea></label><button>Save</button></form></details>
  <p><a class="btn ghost small" href="/export.csv?tenant=${t.id}">Export to CSV</a> <a class="btn ghost small" href="/properties/new?tenant=${t.id}">+ Add property for this tenant</a></p>
  ${propertyRows(rows, { list: f })}`, { active: 'tenants' }));
}));
app.post('/tenants/:id', wrap(async (req, res) => {
  await db.query('UPDATE tenants SET name=COALESCE($2,name), notes=$3 WHERE id=$1', [parseInt(req.params.id), nz(req.body.name), nz(req.body.notes)]);
  res.redirect('/tenants/' + parseInt(req.params.id));
}));
app.get('/properties', wrap(async (req, res) => {
  const f = pick(req.query); const page = Math.max(1, parseInt(req.query.page) || 1);
  const { n, rows } = await listProps(f, 100, (page - 1) * 100);
  res.send(layout('Properties', `<h1>Properties <span class="muted">(${n})</span></h1>
  ${filterForm(f, await tenantList(), await stateCounts())}
  <p><a class="btn small" href="/properties/new">+ Add property</a> <a class="btn ghost small" href="/export.csv${qs(f)}">Export ${n} to CSV</a>
  ${sortLinks(f, '/properties', f)}</p>
  ${propertyRows(rows, { list: f })}${pager(n, page, 100, '/properties' + qs(f))}`, { active: 'properties', q: f.q }));
}));
function compSearchWhere(q, params) {
  const parts = AddressSearch.queryParts(q);
  const needles = parts.significant.length ? parts.significant : [q];
  const clauses = needles.map((tok) => {
    params.push('%' + tok + '%');
    const i = params.length;
    return `(c.address ILIKE $${i} OR c.city ILIKE $${i} OR c.state ILIKE $${i} OR c.zip ILIKE $${i} OR c.notes ILIKE $${i} OR c.source ILIKE $${i})`;
  });
  return clauses.join(' AND ');
}
function compSearchRows(kind, rows) {
  const base = kind === 'sale' ? '/comps/sales/' : '/comps/leases/';
  return `<div class="list">${rows.map((c) => {
    const loc = [c.city, c.state, c.zip].filter(Boolean).join(', ');
    const extra = kind === 'sale'
      ? [money(c.price), fmtDate(c.sale_date)].filter(Boolean).join(' · ')
      : [c.tenant, fmtDate(c.start_date)].filter(Boolean).join(' · ');
    return `<a class="row" href="${base}${c.id}"><div class="r-main"><strong>${esc(c.address || (kind === 'sale' ? 'Sale comp' : 'Lease comp'))}</strong><span class="muted">${esc(loc)}</span></div>
  <div class="r-meta"><span>${esc(extra)}</span></div></a>`;
  }).join('')}</div>`;
}
async function searchComps(table, q, limit = 50) {
  const params = [];
  const sql = `SELECT * FROM ${table} c WHERE ${compSearchWhere(q, params)} LIMIT 500`;
  const rows = await db.query(sql, params);
  return AddressSearch.rankRecords(rows, q).slice(0, limit);
}
app.get('/search', wrap(async (req, res) => {
  const q = nz(req.query.q) || '';
  if (!q) return res.redirect('/properties');
  const { n, rows } = await listProps({ q }, 200);
  const digits = q.replace(/\D/g, ''); const like = '%' + q + '%';
  const owners = await db.query(`SELECT o.*, (SELECT count(*) FROM property_owners po WHERE po.owner_id=o.id)::int n FROM owners o
    WHERE o.name ILIKE $1 OR o.entity ILIKE $1 OR o.email ILIKE $1 ${digits.length >= 4 ? `OR regexp_replace(concat_ws(' ',phone1,phone2,phone3,phone4,phone5),'\\D','','g') LIKE $2` : ''}
    ORDER BY o.name LIMIT 50`, digits.length >= 4 ? [like, '%' + digits + '%'] : [like]);
  const tenants = await db.query('SELECT id, name FROM tenants WHERE name ILIKE $1 ORDER BY name LIMIT 20', [like]);
  const sales = await searchComps('sale_comps', q, 50);
  const leases = await searchComps('lease_comps', q, 50);
  res.send(layout('Search', `<h1>Results for “${esc(q)}”</h1>
  ${tenants.length ? `<h2>Tenants (${tenants.length})</h2><div class="chips">${tenants.map((t) => `<a href="/tenants/${t.id}">${esc(t.name)}</a>`).join('')}</div>` : ''}
  ${owners.length ? `<h2>Owners (${owners.length})</h2>${ownerRows(owners)}` : ''}
  <h2>Properties (${n})</h2>${propertyRows(rows, { list: { q } })}
  ${sales.length ? `<h2>Sale comps (${sales.length})</h2>${compSearchRows('sale', sales)}` : ''}
  ${leases.length ? `<h2>Lease comps (${leases.length})</h2>${compSearchRows('lease', leases)}` : ''}`, { q }));
}));
function ownerRows(owners) {
  return `<div class="list">${owners.map((o) => `<a class="row" href="/owners/${o.id}"><div class="r-main"><strong>${esc(o.name || o.entity || 'Unnamed')}</strong><span class="muted">${esc(o.name ? o.entity : '')}</span></div>
  <div class="r-meta"><span>${esc(o.phone1 || '')}</span><span class="muted small">${esc(firstEmail(o.email))}</span></div><div class="r-side"><span class="small muted">${o.n} propert${o.n === 1 ? 'y' : 'ies'}</span></div></a>`).join('')}</div>`;
}
async function followModel(fuState) {
  const t = today();
  const fuProps = await db.query('SELECT id, address, city, state, status, last_contacted, callback_date, notes, sale_date, tenancy, lead_at FROM properties');
  const fuActs = await db.query('SELECT id, property_id, owner_id, kind, outcome, notes, activity_date FROM activities');
  const fuOwners = await db.query('SELECT po.property_id, o.id, o.name, o.entity, o.age, o.notes, o.mailing_address, o.birth_year, o.age_source, o.age_confidence FROM property_owners po JOIN owners o ON o.id = po.owner_id ORDER BY o.id');
  const fuLeases = await db.query('SELECT property_id, expiration_date, start_date, term_months FROM lease_comps WHERE property_id IS NOT NULL');
  const fuListings = await db.query('SELECT property_id, lease_expiration, years_remaining FROM listings WHERE property_id IS NOT NULL');
  const ownersOf = new Map();
  for (const o of fuOwners) {
    if (!ownersOf.has(o.property_id)) ownersOf.set(o.property_id, []);
    ownersOf.get(o.property_id).push(o);
  }
  const leasesOf = new Map();
  for (const l of fuLeases) {
    if (!leasesOf.has(l.property_id)) leasesOf.set(l.property_id, []);
    leasesOf.get(l.property_id).push(l);
  }
  const listingsOf = new Map();
  for (const l of fuListings) {
    if (!listingsOf.has(l.property_id)) listingsOf.set(l.property_id, []);
    listingsOf.get(l.property_id).push(l);
  }
  for (const p of fuProps) {
    p.owners = ownersOf.get(p.id) || [];
    let exp = '';
    let years = null;
    for (const l of leasesOf.get(p.id) || []) {
      let e = l.expiration_date ? String(l.expiration_date).slice(0, 10) : '';
      if (!e && l.start_date && l.term_months) e = plusDays(String(l.start_date).slice(0, 10), Math.round(Number(l.term_months) * 30.4375));
      if (e && (!exp || e < exp)) exp = e;
    }
    for (const l of listingsOf.get(p.id) || []) {
      const e = l.lease_expiration ? String(l.lease_expiration).slice(0, 10) : '';
      if (e && (!exp || e < exp)) exp = e;
      if (l.years_remaining != null && l.years_remaining !== '' && (years == null || Number(l.years_remaining) < years)) years = Number(l.years_remaining);
    }
    p.leaseExpiration = exp;
    p.yearsRemaining = years;
  }
  const states = [...new Set(fuProps.map((p) => p.state).filter(Boolean))].sort();
  const peopleBundle = await People.loadPeople(db);
  return { t, states, people: peopleBundle.owners, links: peopleBundle.links, keyOf: peopleBundle.keyOf, follow: Follow.buildFollowUps({ today: t, properties: fuProps, activities: fuActs, state: fuState }) };
}
app.get('/callbacks/not-selling', wrap(async (req, res) => {
  const fuState = (nz(req.query.fu_state) || '').toUpperCase();
  const { follow, states, people, keyOf } = await followModel(fuState);
  res.send(layout('Not selling', `<h1>Not selling</h1><p class="muted"><a href="/callbacks">Back to Callbacks</a></p>
  ${Follow.renderNotSelling(follow, { state: fuState, states, owners: people, keyOf })}`, { active: 'callbacks' }));
}));
app.get('/callbacks', wrap(async (req, res) => {
  const t = today();
  const due = await listProps({ cb: 'due', sort: 'cbdesc' }, 2000);
  const soon = await db.query(`${PROP_SELECT} WHERE p.callback_date > $1::date AND p.callback_date <= $1::date + 14 ORDER BY p.callback_date`, [t]);
  const fuState = (nz(req.query.fu_state) || '').toUpperCase();
  const { follow, states, people, links, keyOf } = await followModel(fuState);
  const dueGroups = People.collapseProperties(due.rows, people, links, keyOf);
  const soonGroups = People.collapseProperties(soon, people, links, keyOf);
  res.send(layout('Callbacks', `<h1>Callbacks</h1><p class="muted">Today is ${fmtDate(t)} (${esc(TZ)}). Scheduled callbacks below are only dates set when a call was logged. Imported spreadsheet callback dates stay last-contacted and are not listed here. Each owner is listed once.</p>
  <h2 id="due">Due or overdue <span class="muted">(${dueGroups.length}, most recent first)</span></h2>${groupedPropertyRows(dueGroups, { list: { from: 'cbdue', fu_state: fuState } })}
  <h2 id="soon">Next 14 days <span class="muted">(${soonGroups.length})</span></h2>${groupedPropertyRows(soonGroups, { list: { from: 'cbsoon', fu_state: fuState } })}
  ${Follow.renderFollowUps(follow, { state: fuState, states, owners: people, keyOf })}`, { active: 'callbacks' }));
}));

function fmtStamp(d) {
  if (!d) return '';
  const dt = d instanceof Date ? d : new Date(d);
  if (Number.isNaN(dt.getTime())) return fmtDate(d);
  return new Intl.DateTimeFormat('en-US', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).format(dt);
}
app.get('/leads', wrap(async (req, res) => {
  const state = (nz(req.query.state) || '').toUpperCase();
  const q = nz(req.query.q) || '';
  const where = ['p.lead_at IS NOT NULL'];
  const params = [];
  if (state) {
    if (state === 'UNKNOWN') where.push('p.state IS NULL');
    else { params.push(state); where.push(`p.state = $${params.length}`); }
  }
  if (q) {
    params.push('%' + q + '%');
    const i = params.length;
    where.push(`(p.address ILIKE $${i} OR p.city ILIKE $${i} OR COALESCE(p.lead_note, '') ILIKE $${i} OR EXISTS (SELECT 1 FROM property_owners po JOIN owners o ON o.id = po.owner_id WHERE po.property_id = p.id AND (o.name ILIKE $${i} OR o.entity ILIKE $${i} OR COALESCE(o.phone1, '') ILIKE $${i})))`);
  }
  const rows = await db.query(`SELECT p.id, p.address, p.city, p.state, p.lead_at, p.lead_note, p.last_contacted, p.callback_date, p.notes, p.status, p.tenancy, p.sale_date,
    (SELECT string_agg(DISTINCT o.name, ', ') FROM property_owners po JOIN owners o ON o.id = po.owner_id WHERE po.property_id = p.id) AS owner_names,
    (SELECT string_agg(DISTINCT NULLIF(o.phone1, ''), ', ') FROM property_owners po JOIN owners o ON o.id = po.owner_id WHERE po.property_id = p.id) AS phones,
    (SELECT string_agg(t.name, ', ' ORDER BY t.name) FROM property_tenants pt JOIN tenants t ON t.id = pt.tenant_id WHERE pt.property_id = p.id) AS tenant_names
    FROM properties p WHERE ${where.join(' AND ')} ORDER BY p.lead_at DESC NULLS LAST, p.id DESC`, params);
  const ids = rows.map((r) => r.id);
  const acts = ids.length ? await db.query('SELECT id, property_id, kind, outcome, notes, activity_date FROM activities WHERE property_id = ANY($1::int[])', [ids]) : [];
  const owners = ids.length ? await db.query('SELECT po.property_id, o.id, o.name, o.entity, o.age, o.notes, o.mailing_address, o.birth_year, o.age_source, o.age_confidence, o.phone1 FROM property_owners po JOIN owners o ON o.id = po.owner_id WHERE po.property_id = ANY($1::int[])', [ids]) : [];
  const ownersOf = new Map();
  for (const o of owners) {
    if (!ownersOf.has(o.property_id)) ownersOf.set(o.property_id, []);
    ownersOf.get(o.property_id).push(o);
  }
  const clones = rows.map((r) => ({ ...r, lead_at: null, owners: ownersOf.get(r.id) || [] }));
  const scored = Follow.buildFollowUps({ today: today(), properties: clones, activities: acts });
  const tagOf = new Map(scored.ranked.map((r) => [r.propertyId, r.tags]));
  const latestCall = new Map();
  for (const a of acts) {
    if (a.kind !== 'call') continue;
    const prev = latestCall.get(a.property_id);
    const day = a.activity_date ? String(a.activity_date).slice(0, 10) : '';
    const prevDay = prev && prev.activity_date ? String(prev.activity_date).slice(0, 10) : '';
    if (!prev || day > prevDay || (day === prevDay && a.id > prev.id)) latestCall.set(a.property_id, a);
  }
  const states = [...new Set((await db.query('SELECT DISTINCT state FROM properties WHERE lead_at IS NOT NULL AND state IS NOT NULL')).map((r) => r.state))].sort();
  const list = { from: 'leads' };
  if (state && state !== 'UNKNOWN') list.state = state;
  if (q) list.q = q;
  const body = rows.map((r, i) => {
    const call = latestCall.get(r.id);
    const tags = (tagOf.get(r.id) || []).map((t) => `<span class="badge">${esc(t.label)}</span>`).join(' ');
    const href = `/properties/${r.id}${qs({ ...list, ld_at: i })}`;
    return `<tr id="p-${r.id}">
      <td><a href="${href}"><b>${esc(r.address || '')}</b></a><div class="muted small">${esc([r.city, r.state].filter(Boolean).join(', '))}</div></td>
      <td>${esc(r.owner_names || 'No owner')}${r.phones ? `<div class="small"><a href="${telHref(String(r.phones).split(',')[0].trim())}">${esc(r.phones)}</a></div>` : ''}</td>
      <td class="small">${esc(r.tenant_names || r.tenancy || '')}</td>
      <td>${esc(fmtStamp(r.lead_at))}</td>
      <td class="small">${esc(r.lead_note || '')}</td>
      <td>${esc(fmtDate(r.last_contacted))}${call && call.notes ? `<div class="small muted">${esc(String(call.notes).replace(/\\s+/g, ' ').trim().slice(0, 140))}</div>` : ''}</td>
      <td>${r.callback_date ? esc(fmtDate(r.callback_date)) : ''}</td>
      <td class="small">${tags}</td>
    </tr>`;
  }).join('');
  res.send(layout('Leads', `<h1>Leads <span class="muted">(${rows.length})</span></h1>
  <p class="muted">Locations where the owner confirmed initial interest in selling. Marking a lead does not change notes, callbacks, or call history.</p>
  <form class="filters" method="get" action="/leads">
    <input type="search" name="q" value="${esc(q)}" placeholder="Address, owner, phone, note">
    <select name="state"><option value="">All states</option>${states.map((s) => `<option${s === state ? ' selected' : ''}>${esc(s)}</option>`).join('')}</select>
    <button>Filter</button> <a class="btn ghost" href="/leads">Reset</a></form>
  ${rows.length ? `<div class="tblwrap"><table class="tbl"><thead><tr><th>Property</th><th>Owner</th><th>Tenant</th><th>Marked</th><th>Lead note</th><th>Last talked</th><th>Callback</th><th>Signals</th></tr></thead><tbody>${body}</tbody></table></div>` : '<p class="muted">No leads yet. Mark a property from its record.</p>'}`, { active: 'leads', q }));
}));

// ---------- property detail / edit ----------
async function loadProperty(id) {
  const [p] = await db.query(`${PROP_SELECT} WHERE p.id=$2`, [today(), id]); if (!p) return null;
  p.owners = await db.query('SELECT o.* FROM property_owners po JOIN owners o ON o.id=po.owner_id WHERE po.property_id=$1 ORDER BY o.id', [id]);
  p.tenants = await db.query('SELECT t.* FROM property_tenants pt JOIN tenants t ON t.id=pt.tenant_id WHERE pt.property_id=$1 ORDER BY t.name', [id]);
  p.activities = await db.query(`SELECT a.*, o.name owner_name FROM activities a LEFT JOIN owners o ON o.id=a.owner_id WHERE a.property_id=$1
    ORDER BY a.activity_date DESC NULLS LAST, a.id DESC`, [id]);
  return p;
}
function ownerCard(o, pid) {
  const phones = [o.phone1, o.phone2, o.phone3, o.phone4, o.phone5].filter(Boolean);
  const em = firstEmail(o.email);
  const web = o.website ? (/^https?:/i.test(o.website) ? o.website : 'https://' + o.website) : '';
  const born = Ages.ageLabel(o, today());
  const crmAge = Ages.crmAgeNote(o);
  const ageBit = crmAge ? ` <span class="muted">· ${esc(crmAge)}</span>` : (o.age ? ` <span class="muted">· ${/^\d+$/.test(String(o.age).trim()) ? 'Age ' : ''}${esc(o.age)}</span>` : '');
  return `<div class="owner"><div class="o-head"><a href="/owners/${o.id}"><strong>${esc(o.name || o.entity || 'Unnamed owner')}</strong></a>${ageBit}</div>
  ${born ? `<div class="small">${esc(born)}</div>` : ''}
  ${o.name && o.entity ? `<div class="muted small">${esc(o.entity)}</div>` : ''}
  <div class="phones">${phones.map((p) => `<a class="call" href="${telHref(p)}">📞 ${esc(p)}</a>`).join('') || '<span class="muted small">No phone on file</span>'}</div>
  ${em ? `<div><a href="mailto:${esc(em)}">✉️ ${esc(o.email)}</a></div>` : o.email ? `<div class="small">✉️ ${esc(o.email)}</div>` : ''}
  ${web ? `<div><a href="${esc(web)}" target="_blank" rel="noopener">🌐 ${esc(o.website)}</a></div>` : ''}
  ${o.mailing_address ? `<div class="small">📬 ${esc(o.mailing_address)}</div>` : ''}
  ${o.notes ? `<div class="small muted pre">${esc(o.notes)}</div>` : ''}
  ${(o._others || []).length ? `<div class="other-owned"><div class="small"><b>Other properties owned by ${esc(o.name || o.entity || 'this owner')}</b></div><ul>${o._others.map((prop) => `<li><a href="/properties/${prop.id}${o._otherQs || ''}">${esc([prop.address, prop.city, prop.state].filter(Boolean).join(', '))}</a></li>`).join('')}</ul></div>` : ''}${o._refHtml || ''}
  ${pid ? `<div class="o-actions small"><a href="/owners/${o.id}/edit?back=${encodeURIComponent(o._back || ('/properties/' + pid))}">Edit</a> · <form method="post" action="/properties/${pid}/owners/${o.id}/unlink" class="inline" onsubmit="return confirm('Unlink this owner from the property?')">${o._listFields || ''}<button class="link">Unlink</button></form></div>` : ''}</div>`;
}
function activityList(acts, withProp = false, edit = null) {
  const canEdit = edit && edit.propertyId;
  return `<ul class="acts">${acts.map((a) => `<li class="k-${esc(a.kind)}"><div><b>${esc(a.outcome || (a.kind === 'note' ? 'Note' : a.kind === 'lead' ? 'Marked as lead' : a.kind))}</b>
  <span class="muted small">${a.activity_date ? fmtDate(a.activity_date) : a.kind === 'import' ? 'date not recorded' : ''}${a.owner_name ? ' · ' + esc(a.owner_name) : ''}${a.phone_called ? ' · called ' + esc(a.phone_called) : ''}${a.callback_date ? ' · callback ' + fmtDate(a.callback_date) : ''}</span></div>
  ${withProp ? `<div class="small"><a href="/properties/${a.property_id}">${esc(a.address)}, ${esc(a.city || '')} ${esc(a.state || '')}</a></div>` : ''}
  ${a.notes ? `<div class="pre small">${esc(a.notes)}</div>` : ''}
  ${canEdit && a.kind === 'call' ? `<form method="post" action="/properties/${edit.propertyId}/activities/${a.id}/date" class="edit-date">${edit.hidden || ''}<label class="small">Edit date <input type="date" name="activity_date" value="${isoDate(a.activity_date)}" title="Eastern Time date" required></label> <button class="btn ghost small">Save</button></form>` : ''}
  ${canEdit && a.kind === 'call' && !a.parent_activity_id ? `<form method="post" action="/properties/${edit.propertyId}/activities/${a.id}/delete" class="inline" onsubmit="return confirm('Delete this call? Copies on the other properties of this owner will be deleted too.')">${edit.hidden || ''}<button class="btn ghost small">Delete call</button></form>` : ''}</li>`).join('')}</ul>`;
}
app.get('/properties/new', wrap(async (req, res) => {
  res.send(layout('New property', `<h1>New property</h1>${propertyForm({ status: 'New' }, await tenantList(), '/properties', req.query.tenant ? [String(req.query.tenant)] : [])}`, { active: 'properties' }));
}));
function propertyForm(p, tenants, action, selTenants = [], withOwner = true, extraHidden = '') {
  const v = (k) => esc(p[k]); const sel = new Set(selTenants.map(String));
  return `<form method="post" action="${action}" class="form grid">${extraHidden}
  <label class="wide">Building address<input name="address" value="${v('address')}" required></label>
  <label>City<input name="city" value="${v('city')}"></label>
  <label>State<input name="state" value="${esc(p.state || p.state_raw || '')}" maxlength="20" placeholder="FL"></label>
  <label>Zip<input name="zip" value="${v('zip')}" inputmode="numeric"></label>
  <label>Tenancy<input name="tenancy" value="${v('tenancy')}" list="tenancies" placeholder="Single Tenant / Multi Tenant…"></label>
  <datalist id="tenancies"><option>Single Tenant</option><option>Small Multi</option><option>Multi Tenant</option><option>Condo</option></datalist>
  <label>Status<select name="status">${STATUSES.map((s) => `<option${p.status === s ? ' selected' : ''}>${s}</option>`).join('')}</select></label>
  <label>Callback date<input type="date" name="callback_date" value="${isoDate(p.callback_date)}"></label>
  <label>RBA (sf)<input name="rba" value="${v('rba')}" inputmode="decimal"></label>
  <label>Acres<input name="acres" value="${v('acres')}" inputmode="decimal"></label>
  <label>Year built<input name="year_built" value="${v('year_built')}"></label>
  <label>Sale date<input type="date" name="sale_date" value="${isoDate(p.sale_date)}"></label>
  <label>Price<input name="price" value="${v('price')}" inputmode="decimal"></label>
  <label>Cap rate (e.g. 0.065)<input name="cap_rate" value="${v('cap_rate')}" inputmode="decimal"></label>
  <label class="wide">Tenants (tenant groups)<select name="tenants" multiple size="6">${tenants.map((t) => `<option value="${t.id}"${sel.has(String(t.id)) ? ' selected' : ''}>${esc(t.name)}</option>`).join('')}</select>
  <span class="muted small">Ctrl/Cmd-click to select several.</span></label>
  <label class="wide">New tenant group (optional)<input name="new_tenant" placeholder="Creates it if it doesn't exist"></label>
  <label class="wide">Notes<textarea name="notes" rows="4">${v('notes')}</textarea></label>
  ${withOwner ? `<fieldset class="wide"><legend>Owner (optional)</legend><div class="grid">
  <label>Owner name<input name="o_name"></label><label>Entity<input name="o_entity"></label><label>Phone<input name="o_phone1" type="tel"></label><label>Email<input name="o_email" type="email"></label></div></fieldset>` : ''}
  <div class="wide"><button>Save</button></div></form>`;
}
function propValues(b) {
  const stRaw = nz(b.state); const st = stRaw ? nstate(stRaw) : null;
  return [nz(b.address), nz(b.city), st, st ? null : stRaw, nz(b.zip), nz(b.tenancy), nnum(b.rba), nnum(b.acres), nz(b.year_built), ndate(b.sale_date), nnum(b.price), nnum(b.cap_rate), nz(b.notes), STATUSES.includes(b.status) ? b.status : 'New', ndate(b.callback_date)];
}
async function setTenants(t, pid, b) {
  const ids = [].concat(b.tenants || []).map((x) => parseInt(x)).filter(Boolean);
  if (nz(b.new_tenant)) { const [r] = await t.query('INSERT INTO tenants (name) VALUES ($1) ON CONFLICT (name) DO UPDATE SET name=EXCLUDED.name RETURNING id', [nz(b.new_tenant)]); ids.push(r.id); }
  await t.query('DELETE FROM property_tenants WHERE property_id=$1', [pid]);
  for (const id of new Set(ids)) await t.query('INSERT INTO property_tenants VALUES ($1,$2) ON CONFLICT DO NOTHING', [pid, id]);
}
app.post('/properties', wrap(async (req, res) => {
  const b = req.body; if (!nz(b.address)) return res.redirect('/properties/new');
  const id = await db.tx(async (t) => {
    const [p] = await t.query(`INSERT INTO properties (address, city, state, state_raw, zip, tenancy, rba, acres, year_built, sale_date, price, cap_rate, notes, status, callback_date, source)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,'Added in app') RETURNING id`, propValues(b));
    await setTenants(t, p.id, b);
    await saveCoords(t, p.id, b);
    if (nz(b.o_name) || nz(b.o_entity)) {
      const [o] = await t.query('INSERT INTO owners (name, entity, phone1, email) VALUES ($1,$2,$3,$4) RETURNING id', [nz(b.o_name), nz(b.o_entity), nz(b.o_phone1), nz(b.o_email)]);
      await t.query('INSERT INTO property_owners VALUES ($1,$2)', [p.id, o.id]);
    }
    return p.id;
  });
  People.invalidate();
  res.redirect('/properties/' + id);
}));
function contextQuery(src) {
  return { ...Nav.listFromQuery(src), ...Return.returnQuery(Return.returnFromQuery(src)) };
}
function propertiesFromLinks(links, extra) {
  const map = new Map();
  for (const row of extra || []) if (row && row.id) map.set(Number(row.id), { id: Number(row.id), address: row.address, city: row.city, state: row.state, notes: row.notes });
  for (const link of links || []) {
    const id = Number(link.property_id);
    if (!map.has(id)) map.set(id, { id, address: link.address, city: link.city, state: link.state });
  }
  return [...map.values()];
}
function refPropertyQs(pageQuery, fromId) {
  return qs({ ...pageQuery, ret: fromId });
}
function alsoCheckboxHtml(groups) {
  const seen = new Set();
  const union = [];
  for (const g of groups || []) {
    for (const prop of g.properties || []) {
      if (seen.has(Number(prop.id))) continue;
      seen.add(Number(prop.id));
      union.push(prop);
    }
  }
  const box = (ownerKey, props) => `<div class="also-apply wide" data-also-owner="${ownerKey}"><span class="small">Also applies to:</span>${props.map((prop) => `<label class="chk"><input type="checkbox" name="also_${prop.id}" value="1" checked> ${esc(prop.address)}${prop.city ? ', ' + esc(prop.city) : ''}</label>`).join('')}</div>`;
  if (!union.length) return '';
  const parts = [box('*', union)];
  for (const g of groups || []) if (g.properties && g.properties.length) parts.push(box(String(g.ownerId), g.properties));
  return parts.join('');
}
function sameOwnerRefHtml(refs, pageQuery, fromId) {
  if (!refs || !refs.length) return '';
  const q = refPropertyQs(pageQuery, fromId);
  return refs.map((ref) => {
    const prop = ref.property;
    const label = [prop.address, prop.city, prop.state].filter(Boolean).join(', ');
    const people = (ref.owners || []).filter((o) => o && (o.name || o.entity) && !OwnerRefs.isPointerOwner(o));
    const names = people.length
      ? people.map((o) => `<li><a href="/properties/${prop.id}${q}">${esc(o.name || o.entity)}</a>${o.entity && o.name ? ` <span class="muted">${esc(o.entity)}</span>` : ''}</li>`).join('')
      : '';
    return `<div class="other-owned same-owner-ref"><div class="small">Same owner as <a href="/properties/${prop.id}${q}">${esc(label)}</a></div>${names ? `<ul>${names}</ul>` : ''}</div>`;
  }).join('');
}
async function alsoForProperty(db, property, ownersOnProperty) {
  const people = await People.loadPeople(db);
  const groups = People.alsoApplies(property.id, ownersOnProperty || [], people.owners, people.links, people.keyOf);
  const refs = OwnerRefs.resolveRefs({
    property, ownersOnProperty: ownersOnProperty || [],
    properties: propertiesFromLinks(people.links, [property]),
    links: people.links, owners: people.owners,
  });
  const extra = OwnerRefs.alsoFromRefs(property.id, refs);
  const fallbackId = (ownersOnProperty && ownersOnProperty[0] && ownersOnProperty[0].id) || 0;
  return { groups: OwnerRefs.mergeAlsoGroups(groups, extra, 'Same owner', fallbackId), refs, people };
}

function listFields(f) {
  return [...Nav.LIST_KEYS, ...Return.KEYS].filter((k) => f && f[k] != null && String(f[k]) !== '').map((k) => `<input type="hidden" name="${esc(k)}" value="${esc(f[k])}">`).join('');
}
function dedupeIds(rows) {
  const out = [];
  const seen = new Set();
  for (const r of rows) {
    const id = Number(r.id);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push({ id, address: r.address || '' });
  }
  return out;
}
async function ownerRowsForNav(rows) {
  const { owners, links, keyOf } = await People.loadPeople(db);
  return People.collapseProperties(rows, owners, links, keyOf).map((row) => ({ id: row.propertyId || row.id, address: row.address || '' }));
}
async function callbackSection(ret, extra = {}) {
  if (ret.from === 'cbdue') {
    const { rows } = await listProps({ cb: 'due', sort: 'cbdesc' }, 2000);
    return ownerRowsForNav(rows);
  }
  if (ret.from === 'cbsoon') {
    const soon = await db.query(`${PROP_SELECT} WHERE p.callback_date > $1::date AND p.callback_date <= $1::date + 14 ORDER BY p.callback_date`, [today()]);
    return ownerRowsForNav(soon);
  }
  if (ret.from === 'listings') {
    const params = [];
    let where = 'WHERE l.property_id IS NOT NULL';
    if (ret.lst) { params.push(ret.lst); where += ' AND l.status=$1'; }
    const rows = await db.query(`SELECT l.property_id AS id, COALESCE(p.address, l.address) AS address FROM listings l LEFT JOIN properties p ON p.id=l.property_id ${where} ORDER BY CASE l.status WHEN 'Active' THEN 0 WHEN 'Under contract' THEN 1 WHEN 'Sold' THEN 2 ELSE 3 END, l.updated_at DESC, l.id DESC`, params);
    return dedupeIds(rows);
  }
  if (ret.from === 'leads') {
    const where = ['p.lead_at IS NOT NULL'];
    const params = [];
    if (extra.state) {
      if (extra.state === 'Unknown') where.push('p.state IS NULL');
      else { params.push(extra.state); where.push(`p.state = $${params.length}`); }
    }
    if (extra.q) {
      params.push('%' + extra.q + '%');
      const i = params.length;
      where.push(`(p.address ILIKE $${i} OR p.city ILIKE $${i} OR COALESCE(p.lead_note, '') ILIKE $${i} OR EXISTS (SELECT 1 FROM property_owners po JOIN owners o ON o.id = po.owner_id WHERE po.property_id = p.id AND (o.name ILIKE $${i} OR o.entity ILIKE $${i} OR COALESCE(o.phone1, '') ILIKE $${i})))`);
    }
    return db.query(`SELECT p.id, p.address FROM properties p WHERE ${where.join(' AND ')} ORDER BY p.lead_at DESC NULLS LAST, p.id DESC`, params);
  }
  if (ret.from === 'cb' || ret.from === 'cbhide') {
    const { follow, people, keyOf } = await followModel(ret.fu_state || '');
    const rows = People.collapseByOwner(ret.from === 'cbhide' ? follow.excluded : follow.ranked, people, keyOf);
    return rows.map((row) => ({ id: row.propertyId, address: row.address || '' }));
  }
  if (ret.from === 'bn' && ret.bn_id) {
    const [need] = await db.query('SELECT * FROM buyer_needs WHERE id=$1', [ret.bn_id]);
    if (!need) return [];
    const rows = await require('./buyer-needs').rankedMatches(db, need, { strict: !!ret.bn_strict, state: extra.state, q: extra.q });
    return rows.map((row) => ({ id: row.id, address: row.address || '' }));
  }
  if (ret.from === 'buyer' && ret.bid) {
    const Buyers = require('./buyers');
    const [b] = await Buyers.loadBuyers(db, { id: ret.bid });
    return dedupeIds((b && b.purchases || []).filter((c) => c.property_id).map((c) => ({ id: c.property_id, address: c.address })));
  }
  const { follow, people, keyOf } = await followModel(ret.fu_state || '');
  const rows = People.collapseByOwner(ret.from === 'cbhide' ? follow.excluded : follow.ranked, people, keyOf);
  return rows.map((row) => ({ id: row.propertyId, address: row.address || '' }));
}
function propArrow(dir, row, f) {
  const label = dir === 'prev' ? 'Previous' : 'Next';
  const mark = dir === 'prev' ? '‹' : '›';
  const inner = dir === 'prev' ? `${mark} <span>${label}</span>` : `<span>${label}</span> ${mark}`;
  if (!row) return `<span class="prop-arrow is-disabled" aria-disabled="true">${inner}</span>`;
  return `<a class="prop-arrow" href="/properties/${row.id}${qs(f)}" rel="${dir}" aria-label="${esc(label + ' property' + (row.address ? ', ' + row.address : ''))}">${inner}</a>`;
}
async function neighborNav(id, f) {
  const { where, params } = buildFilter(f);
  const q = f.q && String(f.q).trim();
  if (q) {
    // Search lists are shown in address-match rank order (listProps), so walk that same order.
    const ranked = AddressSearch.rankRecords(await db.query(`${PROP_SELECT}${where} ORDER BY ${Nav.sortSql(f.sort)}`, params), q)
      .map((r) => ({ id: r.id, address: r.address }));
    const nav = Nav.neighborsOf(ranked, id);
    if (nav.inList) return { ...nav, fellOut: false };
  }
  const rows = await db.query(`SELECT p.id, p.address FROM properties p ${where} OR p.id = $${params.length + 1} ORDER BY ${Nav.sortSql(f.sort)}`, [...params, id]);
  const nav = Nav.neighborsOf(rows, id);
  const [hit] = await db.query(`SELECT 1 FROM properties p ${where} AND p.id = $${params.length + 1}`, [...params, id]);
  return { ...nav, fellOut: !hit };
}
// A record opened from a search with one match (an exact address lookup) or that is not among the
// search matches has no search neighbors. Previous/next then walk that property's state list in the
// /states/XX default order, carrying state + from=state. The page keeps q, so logging a call and the
// reload that follows resolve the same fallback, and delete-next uses it too.
async function searchStateFallback(id, list, ret, state) {
  const q = list && list.q && String(list.q).trim();
  if (!q || (ret && Return.ORDERED.has(ret.from))) return null;
  const { where, params } = buildFilter(list);
  const ranked = AddressSearch.rankRecords(await db.query(`${PROP_SELECT}${where} ORDER BY ${Nav.sortSql(list.sort)}`, params), q);
  if (ranked.length > 1 && ranked.some((r) => Number(r.id) === Number(id))) return null;
  const stateList = { state: state || 'Unknown' };
  const stateRet = Return.returnFromQuery({ from: 'state', ret: ret && ret.ret ? ret.ret : '' });
  return { list: stateList, ret: stateRet, walk: await neighborNav(id, stateList), matches: ranked.length };
}
app.get('/properties/:id', wrap(async (req, res) => {
  const p = await loadProperty(parseInt(req.params.id) || 0); if (!p) return res.status(404).send(layout('Not found', '<h1>Not found</h1>'));
  const list = Nav.listFromQuery(req.query);
  const ret = Return.returnFromQuery(req.query);
  const ordered = ret && Return.ORDERED.has(ret.from);
  let walk;
  if (ordered) {
    const rows = await callbackSection(ret, list);
    walk = Return.neighborsInCallbackList(rows, p.id, ret.cb_at);
  }
  const searchFb = ordered ? null : await searchStateFallback(p.id, list, ret, p.state);
  if (!ordered) walk = searchFb ? searchFb.walk : await neighborNav(p.id, list);
  const keptAt = ordered ? (walk.fellOut ? ret.cb_at : walk.index) : null;
  const pageQuery = { ...list, ...Return.returnQuery(ret ? { ...ret, cb_at: keptAt } : null) };
  const fbQuery = searchFb ? { ...searchFb.list, ...Return.returnQuery(searchFb.ret) } : null;
  const prevQuery = ordered ? { ...list, ...Return.returnQuery({ ...ret, cb_at: walk.index - 1 }) } : (fbQuery || pageQuery);
  const nextQuery = ordered ? { ...list, ...Return.returnQuery({ ...ret, cb_at: walk.fellOut ? walk.index : walk.index + 1 }) } : (fbQuery || pageQuery);
  const backInfo = Return.backTarget(list, ret, ordered ? walk.anchorId : null);
  const facts = [['Tenancy', p.tenancy], ['RBA', p.rba ? numf(p.rba) + ' sf' : ''], ['Acres', numf(p.acres, 2)], ['Year built', p.year_built], ['Sale date', fmtDate(p.sale_date)], ['Price', money(p.price)], ['Cap rate', pct(p.cap_rate)], ['Last contacted', fmtDate(p.last_contacted)]].filter((x) => x[1]);
  const mapQ = encodeURIComponent([p.address, p.city, p.state, p.zip].filter(Boolean).join(', '));
  p._openComp = req.query.logcomp === '1'; const compsHtml = await comps.compsPanel(p);
  const compSaved = req.query.comp === 'sale' || req.query.comp === 'lease' ? `<p class="box ok">${req.query.comp === 'sale' ? 'Sale' : 'Lease'} comp saved.</p>` : '';
  const ownerNotice = req.query.notice === 'owner-deleted' ? '<p class="box ok">Owner contact deleted.</p>'
    : req.query.notice === 'owner-unlinked' ? '<p class="box ok">Owner unlinked from this property.</p>'
    : '';
  const hidden = listFields(pageQuery);
  const back = backInfo ? `<a class="back-callbacks" href="${backInfo.href}">${esc(backInfo.label)}</a>` : '';
  let originBack = '';
  if (ret && ret.ret && ret.ret !== p.id) {
    const [orig] = await db.query('SELECT id, address FROM properties WHERE id=$1', [ret.ret]);
    if (orig) {
      const backQs = qs(Return.returnQuery({ ...ret, ret: null }));
      originBack = `<p class="back-origin"><a class="back-callbacks" href="/properties/${orig.id}${backQs}">← Back to ${esc(orig.address)}</a></p>`;
    }
  }
  const bundle = await People.loadRelated(db, p.owners);
  const alsoInfo = await alsoForProperty(db, p, p.owners);
  const alsoGroups = alsoInfo.groups;
  const ownerRefs = alsoInfo.refs;
  const otherQs = qs({ ...pageQuery, ret: p.id });
  const othersOf = new Map(alsoGroups.map((g) => [g.ownerId, g.properties]));
  const alsoHtml = alsoCheckboxHtml(alsoGroups);
  const refHtml = sameOwnerRefHtml(ownerRefs, pageQuery, p.id);
  const oms = await db.query(`SELECT id, filename FROM property_documents WHERE property_id=$1
    OR sale_comp_id IN (SELECT id FROM sale_comps WHERE property_id=$1)
    OR lease_comp_id IN (SELECT id FROM lease_comps WHERE property_id=$1) ORDER BY id`, [p.id]);
  const omHtml = oms.length ? `<p class="om-links">${oms.map((d) => `<a href="/documents/${d.id}">Offering Memorandum</a>`).join(' · ')}</p>` : '';
  res.send(layout(p.address, `${originBack}<p class="crumbs">${back ? back + ' · ' : ''}<a href="/states/${esc(p.state || 'Unknown')}">${esc(p.state || p.state_raw || 'Unknown state')}</a> ›</p>
  <div class="ph"><div><h1>${esc(p.address)}${newBadge(p)}</h1><p class="muted">${esc([p.city, p.state || p.state_raw, p.zip].filter(Boolean).join(', '))} · <a href="https://www.google.com/maps/search/?api=1&query=${mapQ}" target="_blank" rel="noopener">Map</a></p>${omHtml}</div>
  <div class="ph-side"><div>${badge(p.status)} ${leadBadge(p)} ${p.lead_at ? `<span class="muted small">${esc(fmtStamp(p.lead_at))}</span>` : ''} ${p.callback_date ? `<span class="${p.cb_due ? 'due' : 'muted'}">Callback ${fmtDate(p.callback_date)}</span>` : ''}</div>
  <nav class="prop-nav" aria-label="Properties in this calling list">${propArrow('prev', walk.prev, prevQuery)}<span class="muted small">${walk.total ? `${Math.min(walk.index, walk.total - 1) + 1} of ${walk.total}` : ''}</span>${propArrow('next', walk.next, nextQuery)}</nav>
  ${searchFb ? `<p class="muted small nav-fallback">Search had ${searchFb.matches === 1 ? 'one match' : searchFb.matches ? 'other matches' : 'no other matches'}. Previous and next walk ${esc(searchFb.list.state)} properties.</p>` : ''}
  ${!searchFb && walk.fellOut ? `<p class="muted small">${ordered ? 'This record is no longer in that list. Previous and next use the neighboring rows.' : 'This record no longer matches the list filter. Previous and next stay in that list order.'}</p>` : ''}
  ${p.lead_at ? `<p class="small">${p.lead_note ? esc(p.lead_note) : ''}</p><form method="post" action="/properties/${p.id}/unlead">${hidden}<button class="btn ghost small">Remove from leads</button></form>` : `<form method="post" action="/properties/${p.id}/lead" class="form">${hidden}<label>Lead note (optional)<input name="lead_note" maxlength="280" placeholder="Confirmed initial interest"></label><button class="btn small">Mark as lead</button></form>`}</div></div>
  <div class="chips">${p.tenants.map((t) => `<a href="/tenants/${t.id}">${esc(t.name)}</a>`).join('')}</div>
  ${compSaved}${ownerNotice}<p class="actions"><a class="btn small" href="/properties/${p.id}${qs(pageQuery)}${qs(pageQuery) ? '&' : '?'}logcomp=1#comps">+ Log comp</a> <a class="btn ghost small" href="#comps">Comps</a></p>
  <div class="cols"><section>
   <h2 id="owners">Owner contacts</h2>${p.owners.map((o) => { o._listFields = hidden; o._others = othersOf.get(Number(o.id)) || []; o._otherQs = otherQs; o._back = '/properties/' + p.id + qs(pageQuery); o._refHtml = OwnerRefs.isPointerOwner(o) ? refHtml : ''; return ownerCard(o, p.id); }).join('') || (refHtml ? `<p class="muted">Owner contacts for this building are on the linked record:</p>${refHtml}` : '<p class="muted">No owner linked.</p>')}${p.owners.length && refHtml && !p.owners.some((o) => OwnerRefs.isPointerOwner(o)) ? refHtml : ''}
   <details class="box"><summary>+ Add / link owner</summary>
    <form method="post" action="/properties/${p.id}/owners" class="form grid">${hidden}
     <label class="wide">Link existing owner — search by name/entity/phone<input name="existing_q" placeholder="e.g. Smith or 813555"></label>
     <p class="wide muted small">…or create a new owner:</p>
     <label>Owner name<input name="name"></label><label>Entity<input name="entity"></label><label>Age<input name="age"></label>
     <label>Phone 1<input name="phone1" type="tel"></label><label>Phone 2<input name="phone2" type="tel"></label><label>Email<input name="email"></label>
     <label class="wide">Mailing address<input name="mailing_address"></label><div class="wide"><button>Add owner</button></div></form></details>
  </section><section>
   <h2>Log a call</h2>
   ${back ? `<p>${back}</p>` : ''}
   <form method="post" action="/properties/${p.id}/activities" class="form grid logcall">${hidden}
    <input type="hidden" name="kind" value="call">
    <label>Outcome<select name="outcome">${OUTCOMES.map((o) => `<option>${o}</option>`).join('')}</select></label>
    <label>Date<input type="date" name="activity_date" value="${today()}" data-call-date="auto" autocomplete="off"></label>
    <label>Contact<select name="owner_id"><option value="">—</option>${p.owners.map((o) => `<option value="${o.id}">${esc(o.name || o.entity)}</option>`).join('')}</select></label>
    <label>Number called<select name="phone_called"><option value="">—</option><option value="__other">Other / not listed</option></select></label>
    <label data-phone-other hidden>Other number<input name="phone_called_other" maxlength="40" placeholder="Number you dialed"></label>
    <label>Callback date<input type="date" name="callback_date"></label>
    <label class="wide">Notes<textarea name="notes" rows="3" placeholder="What did they say?"></textarea></label>
    <label class="wide chk"><input type="checkbox" name="clear_cb" value="1"> Clear existing callback</label>
    <label class="wide chk"><input type="checkbox" name="log_comp" value="1"> They shared rent or sale numbers — log a comp next</label>
    ${alsoHtml}
    <div class="wide"><button>Save call</button></div></form>
   <script>(function () {
    var form = document.querySelector('form.logcall'); if (!form) return;
    var sel = form.querySelector('select[name=owner_id]');
    var num = form.querySelector('select[name=phone_called]');
    var other = form.querySelector('[data-phone-other]');
    var phones = ${JSON.stringify(p.owners.map((o) => ({ id: String(o.id), phones: [o.phone1, o.phone2, o.phone3, o.phone4, o.phone5].filter(Boolean) }))).replace(/</g, '\\u003c')};
    function fillNumbers(reset) {
      if (!num) return;
      var id = sel ? sel.value : '';
      var list = (phones.find(function (row) { return row.id === id; }) || {}).phones || [];
      var prev = reset ? '' : num.value;
      num.innerHTML = '';
      if (!list.length) { var blank = document.createElement('option'); blank.value = ''; blank.textContent = '—'; num.appendChild(blank); }
      list.forEach(function (phone, i) { var opt = document.createElement('option'); opt.value = phone; opt.textContent = phone; if (i === 0) opt.selected = true; num.appendChild(opt); });
      var extra = document.createElement('option'); extra.value = '__other'; extra.textContent = 'Other / not listed'; num.appendChild(extra);
      if (prev && list.indexOf(prev) >= 0) num.value = prev;
      if (other) other.hidden = num.value !== '__other';
    }
    function sync(resetNumbers) {
      var id = sel ? sel.value : '';
      var hasUnion = !!form.querySelector('[data-also-owner="*"]');
      form.querySelectorAll('[data-also-owner]').forEach(function (el) { var key = el.getAttribute('data-also-owner'); var on = id ? key === id : (hasUnion ? key === '*' : true); el.hidden = !on; el.querySelectorAll('input').forEach(function (input) { input.disabled = !on; }); });
      fillNumbers(resetNumbers);
    }
    if (sel) sel.addEventListener('change', function () { sync(true); });
    if (num) num.addEventListener('change', function () { if (other) other.hidden = num.value !== '__other'; });
    if (sel && phones.length === 1 && !sel.value) sel.value = phones[0].id;
    sync(false);
  })();</script>
   <details class="box"><summary>+ Add a note</summary><form method="post" action="/properties/${p.id}/activities" class="form">${hidden}<input type="hidden" name="kind" value="note">
    <textarea name="notes" rows="3" required></textarea><button>Save note</button></form></details>
   <h2>Activity</h2>${p.activities.length ? activityList(p.activities, false, { propertyId: p.id, hidden }) : '<p class="muted">No activity yet.</p>'}
  </section></div>
  ${compsHtml}
  <h2>Property details</h2><dl class="facts">${facts.map(([k, v]) => `<div><dt>${k}</dt><dd>${esc(v)}</dd></div>`).join('') || '<p class="muted">No details.</p>'}</dl>
  ${p.notes ? `<h2>Notes</h2><div class="pre box">${esc(p.notes)}</div>` : ''}
  <p class="muted small">Source: ${esc(p.source || '')}</p>
  <p><a class="btn ghost" href="/properties/${p.id}/edit${qs(pageQuery)}">Edit property</a></p>
  ${await comps.areaCompsPanel(p)}`, { active: 'properties' }));
}));
app.get('/properties/:id/edit', wrap(async (req, res) => {
  const p = await loadProperty(parseInt(req.params.id) || 0); if (!p) return res.status(404).send('Not found');
  const pageQuery = contextQuery(req.query);
  const ret = Return.returnFromQuery(req.query);
  const backInfo = Return.backTarget(Nav.listFromQuery(req.query), ret, p.id);
  const back = backInfo ? `<a class="back-callbacks" href="${backInfo.href}">${esc(backInfo.label)}</a> · ` : '';
  res.send(layout('Edit ' + p.address, `<p class="crumbs">${back}<a href="/properties/${p.id}${qs(pageQuery)}">${esc(p.address)}</a> ›</p><h1>Edit property</h1>
  ${propertyForm(p, await tenantList(), `/properties/${p.id}`, p.tenants.map((t) => t.id), false, listFields(pageQuery))}
  <form method="post" action="/properties/${p.id}/delete" onsubmit="return confirm('Delete this property and its activity log? This cannot be undone.')">${listFields(pageQuery)}<button class="danger">Delete property</button></form>`, { active: 'properties' }));
}));
app.post('/properties/:id', wrap(async (req, res) => {
  const id = parseInt(req.params.id);
  await db.tx(async (t) => {
    await t.query(`UPDATE properties SET address=COALESCE($1,address), city=$2, state=$3, state_raw=$4, zip=$5, tenancy=$6, rba=$7, acres=$8, year_built=$9, sale_date=$10,
      price=$11, cap_rate=$12, notes=$13, status=$14, callback_date=$15, updated_at=now() WHERE id=$16`, [...propValues(req.body), id]);
    await setTenants(t, id, req.body);
    await saveCoords(t, id, req.body);
  });
  res.redirect('/properties/' + id + qs(contextQuery(req.body)));
}));
function saveCoords(t, id, b) {
  if (!b || (!Object.prototype.hasOwnProperty.call(b, 'lat') && !Object.prototype.hasOwnProperty.call(b, 'lng'))) return null;
  const lat = b.lat === '' || b.lat === undefined ? null : nnum(b.lat);
  const lng = b.lng === '' || b.lng === undefined ? null : nnum(b.lng);
  return t.query('UPDATE properties SET lat=$2, lng=$3 WHERE id=$1', [id, lat, lng]);
}
app.post('/properties/:id/delete', wrap(async (req, res) => {
  const id = parseInt(req.params.id);
  const list = Nav.listFromQuery(req.body);
  const ret = Return.returnFromQuery(req.body);
  const ordered = !!(ret && Return.ORDERED.has(ret.from));
  const [row] = await db.query('SELECT state FROM properties WHERE id=$1', [id]);
  const fb = row && !ordered ? await searchStateFallback(id, list, ret, row.state) : null;
  const target = await Nav.deleteTarget({ id, list: fb ? fb.list : list, ret: fb ? fb.ret : ret, ordered,
    orderedRows: () => callbackSection(ret, list), filteredWalk: async () => (fb ? fb.walk : neighborNav(id, list)), Return, qs });
  await db.query('DELETE FROM properties WHERE id=$1', [id]);
  People.invalidate();
  res.redirect(target);
}));
app.post('/properties/:id/lead', wrap(async (req, res) => {
  const id = parseInt(req.params.id);
  const note = nz(req.body.lead_note);
  const short = note ? note.slice(0, 280) : null;
  const [existing] = await db.query('SELECT id, lead_at FROM properties WHERE id=$1', [id]);
  if (existing && !existing.lead_at) {
    await db.query('UPDATE properties SET lead_at=now(), lead_note=$2, updated_at=now() WHERE id=$1', [id, short]);
    await db.query(`INSERT INTO activities (property_id, kind, notes, activity_date) VALUES ($1, 'lead', $2, $3)`, [id, short || 'Marked as lead', today()]);
    People.invalidate();
  }
  res.redirect('/properties/' + id + qs(contextQuery(req.body)));
}));
app.post('/properties/:id/unlead', wrap(async (req, res) => {
  const id = parseInt(req.params.id);
  await db.query('UPDATE properties SET lead_at=NULL, lead_note=NULL, updated_at=now() WHERE id=$1', [id]);
  res.redirect('/properties/' + id + qs(contextQuery(req.body)));
}));
const STATUS_FROM_OUTCOME = { Talked: 'Talked', Interested: 'Interested', 'Not interested': 'Not interested', 'Do not call': 'Do not call' };
function phoneCalled(body, owner) {
  const choice = String((body && body.phone_called) || '').trim();
  if (!choice) return null;
  if (choice === '__other') {
    const other = nz(body.phone_called_other);
    return other ? other.slice(0, 40) : null;
  }
  const phones = owner ? [owner.phone1, owner.phone2, owner.phone3, owner.phone4, owner.phone5].filter(Boolean) : [];
  return phones.includes(choice) ? choice.slice(0, 40) : null;
}
function applyCallTouch(t, propertyId, { date, outcome, cb, clear }) {
  const newStatus = STATUS_FROM_OUTCOME[outcome] || null;
  return t.query(`UPDATE properties SET last_contacted = GREATEST(COALESCE(last_contacted, $2::date), $2::date),
    status = CASE WHEN $3::text IS NOT NULL THEN $3::text WHEN status='New' THEN 'Attempted' ELSE status END,
    callback_date = CASE WHEN $4::date IS NOT NULL THEN $4::date WHEN $5::boolean THEN NULL ELSE callback_date END, updated_at=now() WHERE id=$1`,
    [propertyId, date, newStatus, cb, !!clear]);
}
app.post('/properties/:id/activities', wrap(async (req, res) => {
  const id = parseInt(req.params.id); const b = req.body;
  const kind = b.kind === 'note' ? 'note' : 'call';
  const outcome = kind === 'call' ? (OUTCOMES.includes(b.outcome) ? b.outcome : 'No answer') : null;
  const date = ndate(b.activity_date) || today(); const cb = kind === 'call' ? ndate(b.callback_date) : null;
  await db.tx(async (t) => {
    const ownerId = parseInt(b.owner_id, 10) || null;
    const [ownerRow] = (kind === 'call' && ownerId) ? await t.query('SELECT id, name, entity, phone1, phone2, phone3, phone4, phone5, notes FROM owners WHERE id=$1', [ownerId]) : [null];
    const dialed = kind === 'call' ? phoneCalled(b, ownerRow) : null;
    const [act] = await t.query('INSERT INTO activities (property_id, owner_id, kind, outcome, notes, activity_date, callback_date, phone_called) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id',
      [id, ownerId, kind, outcome, nz(b.notes), date, cb, dialed]);
    if (kind === 'call') {
      await applyCallTouch(t, id, { date, outcome, cb, clear: b.clear_cb === '1' });
      const [propRow] = await t.query('SELECT id, address, city, state, notes FROM properties WHERE id=$1', [id]);
      let ownersOnProperty = await t.query(`SELECT o.id, o.name, o.entity, o.phone1, o.phone2, o.phone3, o.phone4, o.phone5, o.notes
        FROM owners o JOIN property_owners po ON po.owner_id=o.id WHERE po.property_id=$1`, [id]);
      const selected = ownerRow ? [ownerRow] : ownersOnProperty;
      const alsoInfo = await alsoForProperty(t, propRow || { id }, selected.length ? selected : ownersOnProperty);
      const wanted = new Set(People.checkedAlso(b));
      const seen = new Set();
      const targets = [];
      for (const group of alsoInfo.groups || []) {
        for (const prop of group.properties || []) {
          if (!wanted.has(prop.id) || seen.has(Number(prop.id))) continue;
          seen.add(Number(prop.id));
          targets.push(prop);
        }
      }
      const who = (ownerRow && (ownerRow.name || ownerRow.entity)) || 'the owner';
      for (const prop of targets) {
        await t.query(`INSERT INTO activities (property_id, owner_id, kind, outcome, notes, activity_date, parent_activity_id, phone_called)
          VALUES ($1,$2,'call',$3,$4,$5,$6,$7)`, [prop.id, prop.ownerId || ownerId || null, outcome, `Logged via owner ${who} from property #${id}`, date, act.id, dialed]);
        await applyCallTouch(t, prop.id, { date, outcome, cb: null, clear: false });
      }
    } else await t.query('UPDATE properties SET updated_at=now() WHERE id=$1', [id]);
  });
  People.invalidate();
  const saved = contextQuery(b);
  if (kind === 'call' && b.log_comp === '1') {
    const extra = { ...saved };
    delete extra.from;
    const listQs = qs(extra);
    return res.redirect(`/comps/log?property_id=${id}&from=call${listQs ? '&' + listQs.slice(1) : ''}`);
  }
  res.redirect('/properties/' + id + qs(saved));
}));
app.post('/properties/:id/activities/:aid/date', wrap(async (req, res) => {
  const id = parseInt(req.params.id, 10);
  const aid = parseInt(req.params.aid, 10);
  const back = '/properties/' + id + qs(contextQuery(req.body));
  const date = ndate(req.body.activity_date);
  if (!date) return res.status(400).send(layout('Edit date', `<h1>Enter a date</h1><p><a href="${esc(back)}">Back</a></p>`));
  const [row] = await db.query('SELECT id, kind FROM activities WHERE id=$1 AND property_id=$2', [aid, id]);
  if (!row) return res.status(404).send(layout('Not found', `<h1>Activity not found</h1><p><a href="${esc(back)}">Back</a></p>`));
  if (row.kind !== 'call') return res.status(400).send(layout('Edit date', `<h1>That date stays as recorded</h1><p>Only a logged call can be redated. Import rows are left alone.</p><p><a href="${esc(back)}">Back</a></p>`));
  // last_contacted is stored when a call is logged (and by import). It is not derived from activity dates, so a redate does not rewrite it.
  await db.query('UPDATE activities SET activity_date=$1 WHERE id=$2 AND property_id=$3 AND kind=$4', [date, aid, id, 'call']);
  People.invalidate();
  res.redirect(back);
}));
app.post('/properties/:id/activities/:aid/delete', wrap(async (req, res) => {
  const id = parseInt(req.params.id, 10);
  const aid = parseInt(req.params.aid, 10);
  const back = '/properties/' + id + qs(contextQuery(req.body));
  const [row] = await db.query('SELECT id, kind, parent_activity_id FROM activities WHERE id=$1 AND property_id=$2', [aid, id]);
  if (!row) return res.status(404).send(layout('Not found', `<h1>Activity not found</h1><p><a href="${esc(back)}">Back</a></p>`));
  if (row.kind !== 'call' || row.parent_activity_id) return res.status(400).send(layout('Delete call', `<h1>That call stays in the log</h1><p>Only the original logged call can be deleted. Import rows are left alone.</p><p><a href="${esc(back)}">Back</a></p>`));
  await db.query('DELETE FROM activities WHERE id=$1 AND property_id=$2 AND kind=$3 AND parent_activity_id IS NULL', [aid, id, 'call']);
  People.invalidate();
  res.redirect(back);
}));
app.post('/properties/:id/owners', wrap(async (req, res) => {
  const id = parseInt(req.params.id); const b = req.body;
  const listQs = qs(contextQuery(b));
  if (nz(b.existing_q) && !nz(b.name) && !nz(b.entity)) return res.redirect(`/properties/${id}/link-owner?q=${encodeURIComponent(b.existing_q)}`);
  if (!nz(b.name) && !nz(b.entity)) return res.redirect('/properties/' + id + listQs);
  await db.tx(async (t) => {
    const [o] = await t.query('INSERT INTO owners (name, entity, age, phone1, phone2, email, mailing_address) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id',
      [nz(b.name), nz(b.entity), nz(b.age), nz(b.phone1), nz(b.phone2), nz(b.email), nz(b.mailing_address)]);
    await t.query('INSERT INTO property_owners VALUES ($1,$2)', [id, o.id]);
  });
  People.invalidate();
  res.redirect('/properties/' + id + listQs);
}));
app.get('/properties/:id/link-owner', wrap(async (req, res) => {
  const id = parseInt(req.params.id); const q = nz(req.query.q) || ''; const digits = q.replace(/\D/g, '');
  const owners = await db.query(`SELECT o.*, 0 n FROM owners o WHERE o.name ILIKE $1 OR o.entity ILIKE $1 ${digits.length >= 4 ? `OR regexp_replace(concat_ws(' ',phone1,phone2,phone3,phone4,phone5),'\\D','','g') LIKE $2` : ''} ORDER BY o.name LIMIT 50`,
    digits.length >= 4 ? ['%' + q + '%', '%' + digits + '%'] : ['%' + q + '%']);
  res.send(layout('Link owner', `<p class="crumbs"><a href="/properties/${id}">Back to property</a></p><h1>Link an existing owner</h1><p class="muted">Matches for “${esc(q)}”</p>
  <ul class="acts">${owners.map((o) => `<li><form method="post" action="/properties/${id}/owners/${o.id}/link" class="inline"><button>Link</button></form> <b>${esc(o.name || '')}</b> <span class="muted">${esc(o.entity || '')} ${esc(o.phone1 || '')}</span></li>`).join('') || '<li class="muted">No matches.</li>'}</ul>`));
}));
app.post('/properties/:id/owners/:oid/link', wrap(async (req, res) => { await db.query('INSERT INTO property_owners VALUES ($1,$2) ON CONFLICT DO NOTHING', [parseInt(req.params.id), parseInt(req.params.oid)]); People.invalidate(); res.redirect('/properties/' + parseInt(req.params.id)); }));
app.post('/properties/:id/owners/:oid/unlink', wrap(async (req, res) => { await db.query('DELETE FROM property_owners WHERE property_id=$1 AND owner_id=$2', [parseInt(req.params.id), parseInt(req.params.oid)]); People.invalidate(); res.redirect(withNotice('/properties/' + parseInt(req.params.id) + qs(contextQuery(req.body)), 'owner-unlinked')); }));

// ---------- owners ----------
app.get('/owners', wrap(async (req, res) => {
  const q = nz(req.query.q) || ''; const page = Math.max(1, parseInt(req.query.page) || 1); const like = '%' + q + '%'; const digits = q.replace(/\D/g, '');
  const where = q ? `WHERE o.name ILIKE $1 OR o.entity ILIKE $1 OR o.email ILIKE $1 ${digits.length >= 4 ? `OR regexp_replace(concat_ws(' ',phone1,phone2,phone3,phone4,phone5),'\\D','','g') LIKE $2` : ''}` : '';
  const params = q ? (digits.length >= 4 ? [like, '%' + digits + '%'] : [like]) : [];
  const [{ n }] = await db.query(`SELECT count(*)::int n FROM owners o ${where}`, params);
  const owners = await db.query(`SELECT o.*, (SELECT count(*) FROM property_owners po WHERE po.owner_id=o.id)::int n FROM owners o ${where} ORDER BY COALESCE(o.name, o.entity) LIMIT 100 OFFSET ${(page - 1) * 100}`, params);
  res.send(layout('Owners', `<h1>Owners <span class="muted">(${n})</span></h1>
  <form class="filters" action="/owners"><input type="search" name="q" value="${esc(q)}" placeholder="Name, entity, email, phone…"><button>Search</button> <a class="btn ghost" href="/owners/new">+ Add owner</a></form>
  ${ownerRows(owners)}${pager(n, page, 100, '/owners' + qs({ q }))}`, { active: 'owners' }));
}));
function ownerForm(o, action, back) {
  const v = (k) => esc(o[k]);
  return `<form method="post" action="${action}" class="form grid"><input type="hidden" name="back" value="${esc(back || '')}">
  <label>Owner name<input name="name" value="${v('name')}"></label><label>Entity (owner of record)<input name="entity" value="${v('entity')}"></label><label>Age note<input name="age" value="${v('age')}"></label>
  <label>Birth year<input name="birth_year" inputmode="numeric" value="${v('birth_year')}"></label><label>Age source<input name="age_source" value="${v('age_source')}"></label>
  <label>Age confidence<select name="age_confidence"><option value="">—</option>${['high', 'medium', 'low'].map((c) => `<option${o.age_confidence === c ? ' selected' : ''}>${c}</option>`).join('')}</select></label>
  ${[1, 2, 3, 4, 5].map((i) => `<label>Phone ${i}<input type="tel" name="phone${i}" value="${v('phone' + i)}"></label>`).join('')}
  <label>Email<input name="email" value="${v('email')}"></label><label>Website<input name="website" value="${v('website')}"></label>
  <label class="wide">Owner mailing address<input name="mailing_address" value="${v('mailing_address')}"></label>
  <label class="wide">Notes<textarea name="notes" rows="3">${v('notes')}</textarea></label><div class="wide"><button>Save</button></div></form>`;
}
const nyear = (v) => { const n = Number(nz(v)); return Number.isInteger(n) && n >= 1900 && n <= 2100 ? n : null; };
const nconf = (v) => { const s = (nz(v) || '').toLowerCase(); return s === 'high' || s === 'medium' || s === 'low' ? s : null; };
const ownerVals = (b) => [nz(b.name), nz(b.entity), nz(b.age), nyear(b.birth_year), nz(b.age_source), nconf(b.age_confidence), nz(b.phone1), nz(b.phone2), nz(b.phone3), nz(b.phone4), nz(b.phone5), nz(b.email), nz(b.website), nz(b.mailing_address), nz(b.notes)];
const safeBack = (b) => (typeof b === 'string' && /^\/[a-z]/.test(b) ? b : null);
const propertyBack = (b) => {
  const s = safeBack(b);
  if (!s || /[\r\n\\]/.test(s)) return null;
  const path = s.split('?')[0];
  return /^\/properties\/\d+$/.test(path) ? s : null;
};
const withNotice = (url, notice) => {
  const hashAt = String(url).indexOf('#');
  const hash = hashAt >= 0 ? url.slice(hashAt) : '#owners';
  const base = hashAt >= 0 ? url.slice(0, hashAt) : url;
  const sep = base.includes('?') ? '&' : '?';
  return `${base}${sep}notice=${encodeURIComponent(notice)}${hash}`;
};
app.get('/owners/new', (req, res) => res.send(layout('New owner', `<h1>New owner</h1>${ownerForm({}, '/owners')}`, { active: 'owners' })));
app.post('/owners', wrap(async (req, res) => {
  const [o] = await db.query('INSERT INTO owners (name, entity, age, birth_year, age_source, age_confidence, phone1, phone2, phone3, phone4, phone5, email, website, mailing_address, notes) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15) RETURNING id', ownerVals(req.body));
  People.invalidate();
  res.redirect('/owners/' + o.id);
}));
app.get('/owners/:id', wrap(async (req, res) => {
  const [o] = await db.query('SELECT * FROM owners WHERE id=$1', [parseInt(req.params.id) || 0]); if (!o) return res.status(404).send(layout('Not found', '<h1>Not found</h1>'));
  const { rows } = await listProps({ owner: String(o.id) }, 500);
  const acts = await db.query('SELECT a.*, p.address, p.city, p.state, $2::text owner_name FROM activities a JOIN properties p ON p.id=a.property_id WHERE a.owner_id=$1 ORDER BY a.activity_date DESC NULLS LAST, a.id DESC LIMIT 50', [o.id, o.name]);
  res.send(layout(o.name || o.entity || 'Owner', `<p class="crumbs"><a href="/owners">Owners</a> ›</p>
  <div class="cols"><section>${ownerCard(o, 0)}<p><a class="btn ghost" href="/owners/${o.id}/edit">Edit owner</a></p></section>
  <section><h2>Properties (${rows.length})</h2>${propertyRows(rows, { list: { owner: String(o.id) } })}<h2>Calls with this contact</h2>${acts.length ? activityList(acts, true) : '<p class="muted">None yet.</p>'}</section></div>`, { active: 'owners' }));
}));
app.get('/owners/:id/edit', wrap(async (req, res) => {
  const [o] = await db.query('SELECT * FROM owners WHERE id=$1', [parseInt(req.params.id) || 0]); if (!o) return res.status(404).send('Not found');
  const back = safeBack(req.query.back);
  res.send(layout('Edit owner', `<h1>Edit owner</h1>${ownerForm(o, '/owners/' + o.id, back)}
  <form method="post" action="/owners/${o.id}/delete" onsubmit="return confirm('Delete this owner? Their properties stay.')"><input type="hidden" name="back" value="${esc(back || '')}"><button class="danger">Delete owner</button></form>`, { active: 'owners' }));
}));
app.post('/owners/:id', wrap(async (req, res) => {
  const id = parseInt(req.params.id);
  await db.query('UPDATE owners SET name=$1, entity=$2, age=$3, birth_year=$4, age_source=$5, age_confidence=$6, phone1=$7, phone2=$8, phone3=$9, phone4=$10, phone5=$11, email=$12, website=$13, mailing_address=$14, notes=$15, updated_at=now() WHERE id=$16', [...ownerVals(req.body), id]);
  People.invalidate();
  res.redirect(safeBack(req.body.back) || '/owners/' + id);
}));
app.post('/owners/:id/delete', wrap(async (req, res) => { await db.query('DELETE FROM owners WHERE id=$1', [parseInt(req.params.id)]); People.invalidate(); const back = propertyBack(req.body.back); res.redirect(back ? withNotice(back, 'owner-deleted') : '/owners'); }));

// ---------- counts (used by scripts/verify.py) ----------
app.get('/api/counts', wrap(async (req, res) => {
  const st = await db.query(`SELECT COALESCE(state,'Unknown') k, count(*)::int n FROM properties GROUP BY 1`);
  const te = await db.query(`SELECT t.name k, count(pt.property_id)::int n FROM tenants t LEFT JOIN property_tenants pt ON pt.tenant_id=t.id GROUP BY t.name`);
  const [tot] = await db.query(`SELECT (SELECT count(*) FROM properties)::int p, (SELECT count(*) FROM owners)::int o, (SELECT count(*) FROM tenants)::int t, (SELECT count(*) FROM activities)::int a, (SELECT count(*) FROM property_owners)::int po`);
  res.json({ state: Object.fromEntries(st.map((r) => [r.k, r.n])), tenant: Object.fromEntries(te.map((r) => [r.k, r.n])), totals: tot });
}));

// ---------- CSV export ----------
app.get('/export.csv', wrap(async (req, res) => {
  const f = pick(req.query); const { where, params } = buildFilter(f);
  const rows = await db.query(`SELECT p.id, (SELECT string_agg(t.name, '; ' ORDER BY t.name) FROM property_tenants pt JOIN tenants t ON t.id=pt.tenant_id WHERE pt.property_id=p.id) tenants,
    p.tenancy, p.address, p.city, COALESCE(p.state, p.state_raw) state, p.zip, p.status, p.last_contacted, p.callback_date,
    o.entity, o.name owner, o.age, o.birth_year, o.age_source, o.age_confidence, o.phone1, o.phone2, o.phone3, o.phone4, o.phone5, o.email, o.website, o.mailing_address,
    p.cap_rate, p.sale_date, p.price, p.rba, p.acres, p.year_built, p.notes
    FROM properties p LEFT JOIN property_owners po ON po.property_id=p.id LEFT JOIN owners o ON o.id=po.owner_id ${where}
    ORDER BY p.state NULLS LAST, p.city, p.address, o.id`, params);
  const cols = ['id', 'tenants', 'tenancy', 'address', 'city', 'state', 'zip', 'status', 'last_contacted', 'callback_date', 'entity', 'owner', 'age', 'birth_year', 'age_source', 'age_confidence', 'phone1', 'phone2', 'phone3', 'phone4', 'phone5', 'email', 'website', 'mailing_address', 'cap_rate', 'sale_date', 'price', 'rba', 'acres', 'year_built', 'notes'];
  const cell = (v) => { const s = v === null || v === undefined ? '' : String(v); return /[",\n\r]/.test(s) || /^[=+\-@]/.test(s) ? '"' + (/^[=+\-@]/.test(s) ? "'" : '') + s.replace(/"/g, '""') + '"' : s; };
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="crm-export-${today()}.csv"`);
  res.send('\ufeff' + [cols.join(','), ...rows.map((r) => cols.map((c) => cell(r[c])).join(','))].join('\r\n'));
}));


app.get('/calls', wrap(async (req, res) => {
  const days = [30, 90, 365].includes(parseInt(req.query.days, 10)) ? parseInt(req.query.days, 10) : 90;
  const series = await Calls.dailyCounts(db, days);
  const total = series.reduce((a, r) => a + r.n, 0);
  const todayN = typeof res.locals.callsToday === 'number' ? res.locals.callsToday : await Calls.todayCount(db);
  const ranges = [30, 90, 365].map((d) => `<a href="/calls?days=${d}" class="${d === days ? 'on' : ''}">${d} days</a>`).join(' · ');
  const todayRows = await db.query(`SELECT a.outcome, a.phone_called, a.property_id, p.address FROM (
    SELECT outcome, phone_called, property_id, id FROM activities
    WHERE ${Calls.CALL_WHERE} AND ${Calls.CALL_DAY} = (now() AT TIME ZONE '${Calls.TZ}')::date
    ORDER BY id DESC LIMIT 40) a
    JOIN properties p ON p.id=a.property_id ORDER BY a.id DESC`);
  res.send(layout('Call activity', `<h1>Call activity</h1>
  <p class="muted">Every logged call counts, including no-answer and wrong number, from Properties or Callbacks. Notes do not. Days are Eastern Time (${esc(Calls.TZ)}). The number dialed is shown with each call and is not a separate count.</p>
  <p class="calls-ranges">${ranges}</p>
  <p><b>${esc(Calls.label(todayN))}</b> · <b>${total.toLocaleString('en-US')}</b> in the last ${days} days</p>
  <div class="calls-chart">${Calls.svgChart(series)}</div>
  <h2>Today</h2>
  ${todayRows.length ? `<ul class="acts">${todayRows.map((a) => `<li><div><b>${esc(a.outcome || 'Call')}</b> <span class="muted small"><a href="/properties/${a.property_id}">${esc(a.address)}</a>${a.phone_called ? ' · called ' + esc(a.phone_called) : ''}</span></div></li>`).join('')}</ul>` : '<p class="muted">No calls logged today.</p>'}
  <details class="box" style="margin-top:1rem"><summary>Daily totals</summary>
    <div class="tblwrap"><table class="tbl"><thead><tr><th>Date</th><th class="num">Calls</th></tr></thead>
    <tbody>${[...series].reverse().filter((r) => r.n > 0).slice(0, 60).map((r) => `<tr><td>${esc(fmtDate(r.d))}</td><td class="num">${r.n}</td></tr>`).join('') || '<tr><td colspan="2" class="muted">No calls in this range</td></tr>'}</tbody></table></div>
  </details>`, { active: '' }));
}));

const comps = require('./comps-routes')(app, () => db, wrap);
require('./buyers-routes')(app, () => db, wrap);
require('./buyer-needs-routes')(app, () => db, wrap);

app.get('/admin/import-owner-ages', (req, res) => {
  res.send(layout('Import owner ages', `<h1>Import owner ages</h1>
  <p class="muted">Upload a research CSV. Nothing is saved until you apply the preview. Only rows with a birth year and high or medium confidence are imported, and only when that owner is already linked to the property. An existing birth year is left as it is. The free-text age note is not changed, and no owner is created.</p>
  <form method="post" action="/admin/import-owner-ages/preview" enctype="multipart/form-data" class="form">
    <label>CSV file<input type="file" name="file" accept=".csv,text/csv" required></label>
    <button>Preview</button>
  </form>
  <p class="small muted">Columns: crm_property_id, crm_owner_id, owner_entity, person_name, birth_year, age_as_of_today, source, match_confidence, match_basis, notes.</p>`, { active: '' }));
});
app.post('/admin/import-owner-ages/preview', ageUpload.single('file'), wrap(async (req, res) => {
  if (!req.file) return res.status(400).send(layout('Import owner ages', '<h1>Choose a CSV file</h1><p><a href="/admin/import-owner-ages">Back</a></p>'));
  const rows = Ages.parseAgeCsv(req.file.buffer.toString('utf8'));
  const plan = await Ages.applyResearchAges(db, rows, { dryRun: true });
  const token = crypto.randomBytes(16).toString('hex');
  ageImports.set(token, { rows, expires: Date.now() + 30 * 60 * 1000 });
  const upd = plan.updates.map((u) => `<tr><td>${u.line}</td><td>${esc(u.name)} <span class="muted">#${u.ownerId}</span></td><td>${u.propertyId}</td><td>${u.birthYear}</td><td>${esc(u.source)}</td><td>${esc(u.confidence)}</td><td class="small">${u.warning ? esc(u.warning) : ''}</td></tr>`).join('');
  const skip = plan.skipped.map((s) => `<tr><td>${s.line}</td><td>${esc(s.reason)}</td><td class="small">${s.warning ? esc(s.warning) : ''}</td></tr>`).join('');
  res.send(layout('Preview owner ages', `<h1>Preview</h1>
  <p class="muted">${plan.updates.length} would update. ${plan.skipped.length} skipped. Nothing has been saved.</p>
  <h2>Would update</h2>
  ${plan.updates.length ? `<div class="tblwrap"><table class="tbl"><thead><tr><th>Row</th><th>Owner</th><th>Property</th><th>Birth year</th><th>Source</th><th>Confidence</th><th>Warning</th></tr></thead><tbody>${upd}</tbody></table></div>` : '<p class="muted">None.</p>'}
  <h2>Skipped</h2>
  ${plan.skipped.length ? `<div class="tblwrap"><table class="tbl"><thead><tr><th>Row</th><th>Reason</th><th>Warning</th></tr></thead><tbody>${skip}</tbody></table></div>` : '<p class="muted">None.</p>'}
  ${plan.updates.length ? `<form method="post" action="/admin/import-owner-ages/apply" class="form"><input type="hidden" name="token" value="${esc(token)}"><button>Apply ${plan.updates.length} update${plan.updates.length === 1 ? '' : 's'}</button></form>` : ''}
  <p><a href="/admin/import-owner-ages">Upload a different file</a></p>`, { active: '' }));
}));
app.post('/admin/import-owner-ages/apply', wrap(async (req, res) => {
  const token = String(req.body.token || '');
  const held = ageImports.get(token);
  if (!held || held.expires < Date.now()) return res.status(400).send(layout('Import owner ages', '<h1>Preview expired</h1><p>Upload the file again.</p><p><a href="/admin/import-owner-ages">Back</a></p>'));
  const plan = await Ages.applyResearchAges(db, held.rows, { dryRun: false });
  ageImports.delete(token);
  res.send(layout('Owner ages imported', `<h1>Import applied</h1>
  <p>${plan.updated} owner${plan.updated === 1 ? '' : 's'} updated. ${plan.skipped.length} row${plan.skipped.length === 1 ? '' : 's'} skipped.</p>
  <p class="muted">Running the same file again will not change birth years that are already set.</p>
  <p><a href="/admin/import-owner-ages">Import another file</a></p>`, { active: '' }));
}));

function crexiFiles(req) {
  const out = [];
  for (const file of (req.files && req.files.oms) || []) out.push({ filename: file.originalname, buffer: file.buffer, mimetype: file.mimetype || 'application/pdf' });
  return out;
}
app.get('/admin/import-crexi-weekly', (req, res) => {
  res.send(layout('Import Crexi week', `<h1>Import Crexi week</h1>
  <p class="muted">Upload the weekly sold comps CSV, the new listings CSV, and the offering memorandum PDFs. Nothing is saved until you apply the preview. Comps are matched to an existing property by address and are left unverified. Properties and owners are not created.</p>
  <form method="post" action="/admin/import-crexi-weekly/preview" enctype="multipart/form-data" class="form">
    <label>Week of<input type="date" name="week" value="${today()}" required></label>
    <label>sold_comps.csv<input type="file" name="sold" accept=".csv,text/csv"></label>
    <label>new_listings.csv<input type="file" name="listings" accept=".csv,text/csv"></label>
    <label>Offering memorandums<input type="file" name="oms" accept="application/pdf,.pdf" multiple></label>
    <button>Preview</button>
  </form>
  <p class="small muted">Each PDF may be up to 100 MB. If a week is larger, upload it in more than one batch. Uploading the same rows again adds nothing new.</p>`, { active: '' }));
});
app.post('/admin/import-crexi-weekly/preview', crexiUpload.fields([{ name: 'sold', maxCount: 1 }, { name: 'listings', maxCount: 1 }, { name: 'oms', maxCount: 60 }]), wrap(async (req, res) => {
  const sold = req.files && req.files.sold && req.files.sold[0];
  const listings = req.files && req.files.listings && req.files.listings[0];
  const files = crexiFiles(req);
  if (!sold && !listings && !files.length) return res.status(400).send(layout('Import Crexi week', '<h1>Choose a CSV or a PDF</h1><p><a href="/admin/import-crexi-weekly">Back</a></p>'));
  const plan = await Crexi.planCrexi(db, {
    soldRows: sold ? Crexi.parseCsv(sold.buffer.toString('utf8')) : [],
    listingRows: listings ? Crexi.parseCsv(listings.buffer.toString('utf8')) : [],
    files, week: req.body.week,
  });
  const token = crypto.randomBytes(16).toString('hex');
  crexiPlans.set(token, { plan, expires: Date.now() + 30 * 60 * 1000 });
  const line = (rows) => rows.map((r) => `<tr><td>${r.line || ''}</td><td>${esc(r.address || '')}</td><td>${esc(r.action)}</td><td class="small">${esc(r.reason || (r.propertyId ? 'linked to property #' + r.propertyId : ''))}</td></tr>`).join('');
  const docs = plan.documents.map((d) => `<tr><td>${esc(d.filename)}</td><td>${esc(d.action)}</td><td class="small">${esc(d.reason || d.address || '')}</td></tr>`).join('');
  const inserts = plan.sales.filter((r) => r.action === 'insert').length + plan.listings.filter((r) => r.action === 'insert').length;
  const fills = plan.sales.filter((r) => r.action === 'fill').length + plan.listings.filter((r) => r.action === 'fill').length;
  const forSale = plan.listings.filter((r) => r.action === 'insert' && r.forSale === true).length;
  const forLease = plan.listings.filter((r) => r.action === 'insert' && r.forSale !== true).length;
  res.send(layout('Preview Crexi week', `<h1>Preview ${esc(plan.source)}</h1>
  <p class="muted">${inserts} comp${inserts === 1 ? '' : 's'} would be added (${plan.sales.filter((r) => r.action === 'insert').length} sale, ${forSale} for sale, ${forLease} for lease). ${fills} existing record${fills === 1 ? '' : 's'} would be filled in blanks only. Nothing has been saved.</p>
  <h2>Sold comps</h2>
  ${plan.sales.length ? `<div class="tblwrap"><table class="tbl"><thead><tr><th>Row</th><th>Address</th><th></th><th>Note</th></tr></thead><tbody>${line(plan.sales)}</tbody></table></div>` : '<p class="muted">No sold file.</p>'}
  <h2>New listings</h2>
  ${plan.listings.length ? `<div class="tblwrap"><table class="tbl"><thead><tr><th>Row</th><th>Address</th><th></th><th>Note</th></tr></thead><tbody>${line(plan.listings)}</tbody></table></div>` : '<p class="muted">No listings file.</p>'}
  <h2>Offering memorandums</h2>
  ${plan.documents.length ? `<div class="tblwrap"><table class="tbl"><thead><tr><th>File</th><th></th><th>Note</th></tr></thead><tbody>${docs}</tbody></table></div>` : '<p class="muted">No PDFs.</p>'}
  ${inserts || fills || plan.documents.some((d) => d.action === 'link') ? `<form method="post" action="/admin/import-crexi-weekly/apply" class="form"><input type="hidden" name="token" value="${esc(token)}"><button>Apply</button></form>` : ''}
  <p><a href="/admin/import-crexi-weekly">Upload a different batch</a></p>`, { active: '' }));
}));
app.post('/admin/import-crexi-weekly/apply', wrap(async (req, res) => {
  const held = crexiPlans.get(String(req.body.token || ''));
  if (!held || held.expires < Date.now()) return res.status(400).send(layout('Import Crexi week', '<h1>Preview expired</h1><p><a href="/admin/import-crexi-weekly">Upload again</a></p>'));
  const result = await Crexi.applyCrexi(db, held.plan);
  crexiPlans.delete(String(req.body.token || ''));
  res.send(layout('Crexi week imported', `<h1>Import applied</h1>
  <p>${result.sales} sale comp${result.sales === 1 ? '' : 's'}, ${result.listings} listing${result.listings === 1 ? '' : 's'} (${result.forSale || 0} for sale, ${result.forLease || 0} for lease), and ${result.documents} offering memorandum${result.documents === 1 ? '' : 's'} added. ${result.salesFilled || 0} sale and ${result.listingsFilled || 0} listing record${(result.listingsFilled || 0) === 1 ? '' : 's'} filled (blanks only). ${result.skipped} row${result.skipped === 1 ? '' : 's'} skipped.</p>
  <p class="muted">Uploading this week again will not add a second copy.</p>
  <p><a href="/admin/import-crexi-weekly">Import another batch</a></p>`, { active: '' }));
}));


const crexiRecordPlans = new Map();
const crexiRecordsUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 8 * 1024 * 1024 } });
app.get('/admin/import-crexi-records', (req, res) => {
  res.send(layout('Import Crexi records', `<h1>Import Crexi property records</h1>
  <p class="muted">Inserts new sale comps, or fills blank fields on an existing comp with the same address, city, state, and sale date. Existing values are never overwritten. Properties and owners are not created.</p>
  <form method="post" action="/admin/import-crexi-records/preview" enctype="multipart/form-data" class="form">
    <label>CSV file<input type="file" name="file" accept=".csv,text/csv" required></label>
    <button>Preview</button>
  </form>`, { active: '' }));
});
app.post('/admin/import-crexi-records/preview', crexiRecordsUpload.single('file'), wrap(async (req, res) => {
  if (!req.file) return res.status(400).send(layout('Import Crexi records', '<h1>Choose a CSV file</h1><p><a href="/admin/import-crexi-records">Back</a></p>'));
  const rows = CrexiRecords.parseCsv(req.file.buffer.toString('utf8'));
  const plan = await CrexiRecords.planImport(db, { rows });
  const token = crypto.randomBytes(16).toString('hex');
  crexiRecordPlans.set(token, { plan, expires: Date.now() + 30 * 60 * 1000 });
  const c = plan.counts;
  const fills = Object.entries(plan.fieldFills || {}).sort((a, b) => b[1] - a[1]).map(([k, n]) => `${esc(k)} (${n})`).join(', ') || 'none';
  const sample = plan.rows.filter((r) => r.action === 'update' || r.action === 'insert').slice(0, 8);
  const skipN = plan.rows.filter((r) => r.action === 'skip' || r.action === 'ambiguous').length;
  res.send(layout('Preview Crexi records', `<p class="crumbs"><a href="/admin/import-crexi-records">Import Crexi records</a> ›</p>
  <h1>Preview</h1>
  <p>${c.insert} new · ${c.update} fill blanks · ${c.skip} skipped (dup, nothing to add) · ${c.ambiguous} ambiguous (not applied)</p>
  <p class="muted">Fields that would be filled: ${fills}. Unmapped columns (APN, county, property name, lease commencement/term/options, lease $/SF) are appended to notes. Cap rate is stored as a decimal. Existing values are not overwritten.</p>
  ${sample.length ? `<table class="data"><thead><tr><th>Action</th><th>Line</th><th>Address</th><th>Match</th><th>Detail</th></tr></thead><tbody>
  ${sample.map((r) => `<tr><td>${esc(r.action)}</td><td>${r.line}</td><td>${esc(r.address || '')}</td><td>${esc(r.matchHow || '')}${r.existingId ? ` · #${r.existingId}` : ''}</td><td>${esc((r.filledKeys || []).join(', ') || (r.propertyId ? 'property ' + r.propertyId : '') || r.reason || '')}</td></tr>`).join('')}
  </tbody></table>` : ''}
  ${c.ambiguous ? `<p>Ambiguous rows will be left untouched. ${c.ambiguous} row(s).</p>` : ''}
  ${c.insert || c.update ? `<form method="post" action="/admin/import-crexi-records/apply" class="form"><input type="hidden" name="token" value="${esc(token)}"><button>Apply ${c.insert} insert${c.insert === 1 ? '' : 's'} and ${c.update} update${c.update === 1 ? '' : 's'}</button></form>` : '<p>Nothing to apply.</p>'}
  <p><a href="/admin/import-crexi-records">Upload a different file</a></p>`, { active: '' }));
}));
app.post('/admin/import-crexi-records/apply', wrap(async (req, res) => {
  const held = crexiRecordPlans.get(String(req.body.token || ''));
  if (!held || held.expires < Date.now()) return res.status(400).send(layout('Import Crexi records', '<h1>Preview expired</h1><p><a href="/admin/import-crexi-records">Upload again</a></p>'));
  const result = await CrexiRecords.applyImport(db, held.plan);
  crexiRecordPlans.delete(String(req.body.token || ''));
  res.send(layout('Crexi records imported', `<h1>Import applied</h1>
  <p>${result.inserted} sale comp${result.inserted === 1 ? '' : 's'} added, ${result.updated} existing record${result.updated === 1 ? '' : 's'} filled (blanks only), ${result.skipped} skipped, ${result.failed} failed.</p>
  <p class="muted">Uploading this file again will not overwrite existing values.</p>
  <p><a href="/admin/import-crexi-records">Import another file</a> · <a href="/comps/sales">Sale comps</a></p>`, { active: '' }));
}));


const analystLeasePlans = new Map();
const analystLeaseUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 8 * 1024 * 1024 } });
app.get('/admin/import-analyst-leases', (req, res) => {
  res.send(layout('Import analyst leases', `<h1>Import analyst lease comps</h1>
  <p class="muted">Preview first. New rows are inserted unverified. Existing leases at the same address + suite + city are filled in blanks only. Sale comps with rent derived from NOI are skipped. Properties and owners are never created.</p>
  <form method="post" action="/admin/import-analyst-leases/preview" enctype="multipart/form-data" class="form">
    <label>CSV file<input type="file" name="file" accept=".csv,text/csv" required></label>
    <button>Preview</button>
  </form>`, { active: '' }));
});
app.post('/admin/import-analyst-leases/preview', analystLeaseUpload.single('file'), wrap(async (req, res) => {
  if (!req.file) return res.status(400).send(layout('Import analyst leases', '<h1>Choose a CSV file</h1><p><a href="/admin/import-analyst-leases">Back</a></p>'));
  const rows = AnalystLeases.parseCsv(req.file.buffer.toString('utf8'));
  const plan = await AnalystLeases.planImport(db, { rows });
  const token = crypto.randomBytes(16).toString('hex');
  analystLeasePlans.set(token, { plan, expires: Date.now() + 30 * 60 * 1000 });
  const c = plan.counts;
  const sample = plan.rows;
  res.send(layout('Preview analyst leases', `<p class="crumbs"><a href="/admin/import-analyst-leases">Import analyst leases</a> ›</p>
  <h1>Preview</h1>
  <p>${c.insert} new lease${c.insert === 1 ? '' : 's'}, ${c.update} existing lease${c.update === 1 ? '' : 's'} to fill (blanks only), ${c.skip} skipped.</p>
  ${sample.length ? `<div class="tblwrap"><table class="tbl"><thead><tr><th>Action</th><th>Line</th><th>Address</th><th>Rent $/SF</th><th>Detail</th></tr></thead><tbody>
  ${sample.map((r) => `<tr><td>${esc(r.action)}</td><td>${r.line}</td><td>${esc(r.address || '')}${r.rec && r.rec.city ? ', ' + esc(r.rec.city) : ''}</td><td>${r.rec && r.rec.rent_psf != null ? esc(String(r.rec.rent_psf)) : ''}</td><td>${esc((r.filledKeys || []).join(', ') || (r.propertyId ? 'property #' + r.propertyId : '') || r.reason || '')}${r.existingId ? ` · #${r.existingId}` : ''}</td></tr>`).join('')}
  </tbody></table></div>` : ''}
  ${c.insert || c.update ? `<form method="post" action="/admin/import-analyst-leases/apply" class="form"><input type="hidden" name="token" value="${esc(token)}"><button>Apply ${c.insert} insert${c.insert === 1 ? '' : 's'} and ${c.update} update${c.update === 1 ? '' : 's'}</button></form>` : '<p>Nothing to apply.</p>'}
  <p><a href="/admin/import-analyst-leases">Upload a different file</a></p>`, { active: '' }));
}));
app.post('/admin/import-analyst-leases/apply', wrap(async (req, res) => {
  const held = analystLeasePlans.get(String(req.body.token || ''));
  if (!held || held.expires < Date.now()) return res.status(400).send(layout('Import analyst leases', '<h1>Preview expired</h1><p><a href="/admin/import-analyst-leases">Upload again</a></p>'));
  const result = await AnalystLeases.applyImport(db, held.plan);
  analystLeasePlans.delete(String(req.body.token || ''));
  res.send(layout('Analyst leases imported', `<h1>Import applied</h1>
  <p>${result.inserted} lease comp${result.inserted === 1 ? '' : 's'} added, ${result.updated} existing record${result.updated === 1 ? '' : 's'} filled (blanks only), ${result.skipped} skipped, ${result.failed} failed.</p>
  <p class="muted">Uploading this file again will not overwrite existing values.</p>
  <p><a href="/admin/import-analyst-leases">Import another file</a> · <a href="/comps/leases">Lease comps</a></p>`, { active: '' }));
}));

const propertyOwnerPlans = new Map();
const propertyOwnerUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 8 * 1024 * 1024 } });
app.get('/admin/import-property-owners', (req, res) => {
  res.send(layout('Import properties', `<h1>Import properties and owners</h1>
  <p class="muted">Preview first. At most two people per property (contact1, plus contact2 if filled). Property notes are only the tenant name(s). No emails. Ages only, never dates of birth. Phones with no contact name are labeled third-party or registered-agent and are not stored as owner phones. Existing properties are kept and filled in blanks only. Same person (normalized name plus a shared phone) is linked, not duplicated. Building SF may be blank.</p>
  <form method="post" action="/admin/import-property-owners/preview" enctype="multipart/form-data" class="form">
    <label>CSV file<input type="file" name="file" accept=".csv,text/csv" required></label>
    <label><input type="checkbox" name="delta" value="1"> Contact delta: only fill blanks or update contacts on records from this import. Never add a third person. Rows with no person leave contacts as they are. Property notes are never overwritten.</label>
    <button>Preview</button>
  </form>`, { active: '' }));
});
app.post('/admin/import-property-owners/preview', propertyOwnerUpload.single('file'), wrap(async (req, res) => {
  if (!req.file) return res.status(400).send(layout('Import properties', '<h1>Choose a CSV file</h1><p><a href="/admin/import-property-owners">Back</a></p>'));
  const rows = PropertyOwnerImport.parseCsv(req.file.buffer.toString('utf8'));
  const delta = req.body && String(req.body.delta || '') === '1';
  const plan = await PropertyOwnerImport.planImport(db, { rows, delta });
  const token = crypto.randomBytes(16).toString('hex');
  propertyOwnerPlans.set(token, { plan, expires: Date.now() + 30 * 60 * 1000 });
  const c = plan.counts;
  res.send(layout('Preview property import', `<p class="crumbs"><a href="/admin/import-property-owners">Import properties</a> ›</p>
  <h1>Preview</h1>
  <p>${c.insert} new propert${c.insert === 1 ? 'y' : 'ies'}, ${c.update} existing record${c.update === 1 ? '' : 's'} to fill (blanks only), ${c.skip} skipped, ${c.ownersCreated} owner${c.ownersCreated === 1 ? '' : 's'} to create, ${c.ownersLinked} link${c.ownersLinked === 1 ? '' : 's'} to an existing owner.${c.contactsAdded || c.contactsUpdated || c.blanksFilled ? ` Contacts: ${c.contactsAdded} added, ${c.contactsUpdated} updated, ${c.blanksFilled} blank field${c.blanksFilled === 1 ? '' : 's'} filled.` : ''}</p>
  ${plan.rows.length ? `<div class="tblwrap"><table class="tbl"><thead><tr><th>Action</th><th>Line</th><th>Address</th><th>Owners</th><th>Detail</th></tr></thead><tbody>
  ${plan.rows.map((r) => `<tr><td>${esc(r.action || '')}</td><td>${r.line}</td><td>${esc((r.property && r.property.address) || r.raw && r.raw.address || '')}${r.existingId ? ` · #${r.existingId}` : ''}</td><td>${esc((r.ownerPlans || []).map((o) => `${o.action} ${o.name || o.entity || ''}`.trim()).join('; '))}</td><td>${esc(r.reason || '')}${r.flagDeceased ? ' · deceased flag on owner' : ''}${r.thirdParty ? ' · third-party phones kept off owner phone fields' : ''}${(r.ownerPlans||[]).filter((o)=>o.fields && o.fields.notes).map((o)=>' · owner marking on '+esc(o.name || o.entity || '')+': '+esc(o.fields.notes)).join('')}</td></tr>`).join('')}
  </tbody></table></div>` : ''}
  ${c.insert || c.update || c.ownersCreated || c.ownersLinked || c.contactsAdded || c.contactsUpdated ? `<form method="post" action="/admin/import-property-owners/apply" class="form"><input type="hidden" name="token" value="${esc(token)}"><button>Apply ${c.insert} insert${c.insert === 1 ? '' : 's'} and ${c.update} update${c.update === 1 ? '' : 's'}</button></form>` : '<p>Nothing to apply.</p>'}
  <p><a href="/admin/import-property-owners">Upload a different file</a></p>`, { active: '' }));
}));
app.post('/admin/import-property-owners/apply', wrap(async (req, res) => {
  const held = propertyOwnerPlans.get(String(req.body.token || ''));
  if (!held || held.expires < Date.now()) return res.status(400).send(layout('Import properties', '<h1>Preview expired</h1><p><a href="/admin/import-property-owners">Upload again</a></p>'));
  const result = await PropertyOwnerImport.applyImport(db, held.plan);
  propertyOwnerPlans.delete(String(req.body.token || ''));
  const idRange = result.ids.length ? `#${Math.min(...result.ids)}–#${Math.max(...result.ids)}` : 'none';
  res.send(layout('Properties imported', `<h1>Import applied</h1>
  <p>${result.inserted} new propert${result.inserted === 1 ? 'y' : 'ies'} (${esc(idRange)}), ${result.updated} existing record${result.updated === 1 ? '' : 's'} filled (blanks only), ${result.skipped} skipped, ${result.failed} failed.</p>
  <p>${result.ownersCreated} owner${result.ownersCreated === 1 ? '' : 's'} created, ${result.ownersLinked} linked to an existing record, ${result.ownersFilled} existing owner${result.ownersFilled === 1 ? '' : 's'} filled (blanks only).${result.contactsAdded != null ? ` Delta contacts: ${result.contactsAdded} added, ${result.contactsUpdated} updated, ${result.blanksFilled} blank field${result.blanksFilled === 1 ? '' : 's'} filled.` : ''}${result.flaggedOwnerId ? ` Flagged owner: <a href="/owners/${result.flaggedOwnerId}">#${result.flaggedOwnerId} ${esc(result.flaggedOwnerName || '')}</a> (possibly deceased, FOREWARN).` : ''}</p>
  <p class="muted">Uploading this file again will not overwrite existing values.</p>
  <p><a href="/admin/import-property-owners">Import another file</a> · <a href="/properties">Properties</a></p>`, { active: '' }));
}));

const propertyDeletePlans = new Map();
app.get('/admin/delete-properties', (req, res) => {
  res.send(layout('Bulk delete properties', `<h1>Bulk delete properties</h1>
  <p class="muted">Preview first. Only properties with building SF under 2,300 that have no calls or other contact, no lead, no documents, no same-person contact on another property, and no linked sale or lease comps will be deleted. Orphan owners are removed only when they have no remaining property and no activities. Sale comps, lease comps, buyers, and buyer needs are not changed.</p>
  <form method="post" action="/admin/delete-properties/preview" class="form">
    <label>Property IDs (comma, space, or line separated)<textarea name="ids" rows="12" required></textarea></label>
    <button>Preview</button>
  </form>`, { active: '' }));
});
app.post('/admin/delete-properties/preview', wrap(async (req, res) => {
  const plan = await BulkDelete.planDelete(db, req.body.ids);
  const token = crypto.randomBytes(16).toString('hex');
  propertyDeletePlans.set(token, { plan, expires: Date.now() + 30 * 60 * 1000 });
  const c = plan.counts;
  const delRows = plan.rows.filter((r) => r.action === 'delete');
  const skipRows = plan.rows.filter((r) => r.action === 'skip');
  const ownerList = (plan.owners.delete || []).map((o) => esc((o.name || o.entity || ('#' + o.id)))).join(', ');
  res.send(layout('Preview property deletions', `<p class="crumbs"><a href="/admin/delete-properties">Bulk delete properties</a> ›</p>
  <h1>Preview</h1>
  <p>Delete <b>${c.delete}</b> propert${c.delete === 1 ? 'y' : 'ies'} and <b>${c.ownersDelete}</b> orphan owner${c.ownersDelete === 1 ? '' : 's'}. Skip ${c.skip} of ${c.requested} id${c.requested === 1 ? '' : 's'}.</p>
  ${delRows.length ? `<h2>Will delete</h2><div class="tblwrap"><table class="tbl"><thead><tr><th>ID</th><th>Address</th><th>SF</th></tr></thead><tbody>
  ${delRows.map((r) => `<tr><td>${r.id}</td><td>${esc(r.address || '')}${r.city ? ', ' + esc(r.city) : ''} ${esc(r.state || '')}</td><td>${r.rba ?? ''}</td></tr>`).join('')}
  </tbody></table></div>` : ''}
  ${plan.owners.delete.length ? `<p class="muted">Orphan owners to delete (${plan.owners.delete.length}): ${ownerList || '—'}</p>` : ''}
  ${skipRows.length ? `<h2>Will keep</h2><div class="tblwrap"><table class="tbl"><thead><tr><th>ID</th><th>Address</th><th>Reason</th></tr></thead><tbody>
  ${skipRows.map((r) => `<tr><td>${r.id || ''}</td><td>${esc(r.address || '')}</td><td>${esc(r.reason || '')}</td></tr>`).join('')}
  </tbody></table></div>` : ''}
  ${c.delete ? `<form method="post" action="/admin/delete-properties/apply" class="form" onsubmit="return confirm('Delete ${c.delete} propert${c.delete === 1 ? 'y' : 'ies'} and ${c.ownersDelete} orphan owner${c.ownersDelete === 1 ? '' : 's'}? This cannot be undone.');"><input type="hidden" name="token" value="${esc(token)}"><button class="danger">Apply deletion</button></form>` : '<p>Nothing to delete.</p>'}
  <p><a href="/admin/delete-properties">Start over</a></p>`, { active: '' }));
}));
app.post('/admin/delete-properties/apply', wrap(async (req, res) => {
  const held = propertyDeletePlans.get(String(req.body.token || ''));
  if (!held || held.expires < Date.now()) return res.status(400).send(layout('Bulk delete properties', '<h1>Preview expired</h1><p><a href="/admin/delete-properties">Start over</a></p>'));
  const result = await BulkDelete.applyDelete(db, held.plan);
  propertyDeletePlans.delete(String(req.body.token || ''));
  res.send(layout('Properties deleted', `<h1>Deletion applied</h1>
  <p>${result.deletedProperties} propert${result.deletedProperties === 1 ? 'y' : 'ies'} deleted, ${result.deletedOwners} orphan owner${result.deletedOwners === 1 ? '' : 's'} deleted, ${result.skipped} skipped, ${result.failed} failed.</p>
  <p class="muted">Sale comps, lease comps, buyers, and buyer needs were not modified.</p>
  <p><a href="/admin/delete-properties">Delete another batch</a> · <a href="/properties">Properties</a></p>`, { active: '' }));
}));



app.use((err, req, res, next) => { console.error(err); res.status(500).send(layout('Error', `<h1>Something went wrong</h1><p class="muted">${esc(err.message)}</p>`)); });

function loginPage(next, err) {
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex"><title>Sign in · MOB CRM</title><link rel="stylesheet" href="/static/style.css"></head>
  <body class="login"><form method="post" action="/login" class="form card-login"><h1>MOB CRM</h1><p class="muted">Medical office building owner prospects</p>
  ${err ? `<p class="err">${esc(err)}</p>` : ''}<input type="hidden" name="next" value="${esc(next || '/')}">
  <label>Password<input type="password" name="password" autofocus required autocomplete="current-password"></label><button>Sign in</button></form></body></html>`;
}

const PORT = process.env.PORT || 3000;
migrate().then(async (d) => {
  db = d; await d.exec(require('./general-sync').SCHEMA);
  app.listen(PORT, () => console.log(`MOB CRM on http://localhost:${PORT} (db: ${d.kind})`));
  const log = (m) => console.log(new Date().toISOString(), m);
  d.query(`SELECT (SELECT count(*)::int FROM properties) properties, (SELECT count(*)::int FROM sale_comps) sales,
    (SELECT count(*)::int FROM lease_comps) leases, (SELECT count(*)::int FROM buyers) buyers`)
    .then(([c]) => log('[baseline] ' + JSON.stringify(c)))
    .catch((e) => log('[baseline] count failed: ' + e.message));
  if (!REMOTE) require('./buyers').syncBuyers(d).then((r) => log('[buyers] ' + JSON.stringify(r))).catch((e) => log('[buyers] sync failed: ' + e.message));
  if (REMOTE) require('./remote-sync').startRemoteWorker(REMOTE, { log }); // push deltas/workbook to the hosted app instead of importing locally
  else if (process.env.DELTA_WATCH !== '0') require('./general-sync').startWatcher(() => db, { log });
})
  .catch((e) => { console.error(e); process.exit(1); });
