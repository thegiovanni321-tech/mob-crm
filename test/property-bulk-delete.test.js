const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mob-bulk-del-'));
process.env.DATA_DIR = dataDir;
process.env.DATABASE_URL = '';
const { migrate } = require('../src/db');
const Del = require('../src/property-bulk-delete');

async function db() {
  const database = await migrate();
  await database.query('DELETE FROM activities');
  await database.query('DELETE FROM property_documents');
  await database.query('DELETE FROM property_owners');
  await database.query('DELETE FROM property_tenants');
  await database.query('DELETE FROM lease_comps');
  await database.query('DELETE FROM sale_comps');
  await database.query('DELETE FROM properties');
  await database.query('DELETE FROM owners');
  return database;
}

async function prop(database, over = {}) {
  const row = {
    address: over.address || '100 Tiny St',
    city: over.city || 'Huntsville',
    state: over.state || 'AL',
    rba: over.rba === undefined ? 1200 : over.rba,
    status: over.status || 'New',
    last_contacted: over.last_contacted || null,
    lead_at: over.lead_at || null,
  };
  const [p] = await database.query(
    `INSERT INTO properties (address, city, state, rba, status, last_contacted, lead_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
    [row.address, row.city, row.state, row.rba, row.status, row.last_contacted, row.lead_at]
  );
  return p;
}

async function owner(database, over = {}) {
  const [o] = await database.query(
    `INSERT INTO owners (name, entity, phone1) VALUES ($1,$2,$3) RETURNING *`,
    [over.name || 'Ada Sample', over.entity || null, over.phone1 || null]
  );
  return o;
}

async function link(database, propertyId, ownerId) {
  await database.query('INSERT INTO property_owners (property_id, owner_id) VALUES ($1,$2)', [propertyId, ownerId]);
}

test('parseIds accepts mixed separators and drops duplicates', () => {
  assert.deepEqual(Del.parseIds('2362, 2363\n2363 2407'), [2362, 2363, 2407]);
  assert.deepEqual(Del.parseIds(''), []);
});

test('deletes an uncalled under-2300 property and an orphan owner, and does not touch comps, buyers, or activities on other properties', async () => {
  const database = await db();
  const keepProp = await prop(database, { address: '900 Big Ave', rba: 5000 });
  const delProp = await prop(database, { address: '100 Tiny St', rba: 1200 });
  const linked = await prop(database, { address: '200 Linked St', rba: 1500 });
  const noted = await prop(database, { address: '300 Noted Ave', rba: 8000 });
  const orphan = await owner(database, { name: 'Orphan Owner', phone1: '555-010-1000' });
  const shared = await owner(database, { name: 'Shared Owner', phone1: '555-010-2000' });
  const notedOwner = await owner(database, { name: 'Noted Owner', phone1: '555-010-3000' });
  await link(database, delProp.id, orphan.id);
  await link(database, delProp.id, shared.id);
  await link(database, keepProp.id, shared.id);
  await link(database, noted.id, notedOwner.id);
  await database.query(
    `INSERT INTO sale_comps (address, city, state, sale_date, price, property_id, source, source_key)
     VALUES ('200 Linked St','Huntsville','AL','2024-01-01',1000000,$1,'synthetic','syn:linked')`,
    [linked.id]
  );
  await database.query(
    `INSERT INTO activities (property_id, kind, notes, activity_date) VALUES ($1,'note','keep me','2026-11-01')`,
    [noted.id]
  );
  const salesBefore = await database.query('SELECT * FROM sale_comps ORDER BY id');
  const actsBefore = await database.query('SELECT count(*)::int n FROM activities');
  const plan = await Del.planDelete(database, [delProp.id, linked.id, keepProp.id]);
  assert.equal(plan.counts.delete, 1, JSON.stringify(plan.rows));
  assert.equal(plan.rows.find((r) => r.id === delProp.id).action, 'delete');
  assert.equal(plan.rows.find((r) => r.id === linked.id).action, 'skip');
  assert.match(plan.rows.find((r) => r.id === linked.id).reason, /sale comp/);
  assert.equal(plan.rows.find((r) => r.id === keepProp.id).action, 'skip');
  assert.equal(plan.counts.ownersDelete, 1);
  assert.equal(plan.owners.delete[0].id, orphan.id);
  assert.equal(plan.counts.ownersKeepOtherProperty, 1);
  const result = await Del.applyDelete(database, plan);
  assert.equal(result.deletedProperties, 1);
  assert.equal(result.deletedOwners, 1);
  assert.equal((await database.query('SELECT id FROM properties WHERE id=$1', [delProp.id])).length, 0);
  assert.equal((await database.query('SELECT id FROM owners WHERE id=$1', [orphan.id])).length, 0);
  assert.equal((await database.query('SELECT id FROM owners WHERE id=$1', [shared.id])).length, 1);
  assert.equal((await database.query('SELECT * FROM property_owners WHERE property_id=$1', [delProp.id])).length, 0);
  const salesAfter = await database.query('SELECT * FROM sale_comps ORDER BY id');
  assert.equal(salesAfter.length, salesBefore.length);
  assert.equal(Number(salesAfter[0].property_id), linked.id);
  assert.equal((await database.query('SELECT count(*)::int n FROM activities'))[0].n, actsBefore[0].n);
  assert.equal((await database.query('SELECT id FROM properties WHERE id=$1', [keepProp.id])).length, 1);
  assert.equal((await database.query('SELECT id FROM properties WHERE id=$1', [linked.id])).length, 1);
});

test('keeps blank, zero, and 2,300+ SF even when those ids are submitted', async () => {
  const database = await db();
  const blank = await prop(database, { address: '1 Blank', rba: null });
  const zero = await prop(database, { address: '2 Zero', rba: 0 });
  const big = await prop(database, { address: '3 Big', rba: 2300 });
  const justUnder = await prop(database, { address: '4 Under', rba: 2299 });
  const plan = await Del.planDelete(database, [blank.id, zero.id, big.id, justUnder.id]);
  const byId = Object.fromEntries(plan.rows.map((r) => [r.id, r]));
  assert.equal(byId[blank.id].action, 'skip');
  assert.equal(byId[zero.id].action, 'skip');
  assert.equal(byId[big.id].action, 'skip');
  assert.equal(byId[justUnder.id].action, 'delete');
});

test('keeps properties with activity, last_contacted, a lead, or a document', async () => {
  const database = await db();
  const called = await prop(database, { address: '10 Called', rba: 1100 });
  const contacted = await prop(database, { address: '11 Contacted', rba: 1100, last_contacted: '2026-11-09' });
  const lead = await prop(database, { address: '12 Lead', rba: 1100, lead_at: '2026-11-09T15:00:00Z' });
  const documented = await prop(database, { address: '13 Doc', rba: 1100 });
  await database.query(
    `INSERT INTO activities (property_id, kind, outcome, activity_date) VALUES ($1,'call','Left voicemail','2026-11-09')`,
    [called.id]
  );
  await database.query(
    `INSERT INTO property_documents (property_id, kind, filename, content_type, bytes, size)
     VALUES ($1,'om','om.pdf','application/pdf',$2,4)`,
    [documented.id, Buffer.from('%PDF')]
  );
  const plan = await Del.planDelete(database, [called.id, contacted.id, lead.id, documented.id]);
  assert.equal(plan.counts.delete, 0, JSON.stringify(plan.rows));
  assert.ok(plan.rows.every((r) => r.action === 'skip'));
});

test('keeps a small uncalled property whose owner is the same person contacted elsewhere', async () => {
  const database = await db();
  const called = await prop(database, { address: '50 Called', rba: 8000 });
  const small = await prop(database, { address: '51 Small', rba: 1400 });
  const a = await owner(database, { name: 'Norberto Benitez MD, Mgr (pediatrician, NPI 1)', phone1: '(904) 249-9337' });
  const b = await owner(database, { name: 'Norberto Benitez MD, Mgr (pediatrician)', phone1: '904-249-9337' });
  await link(database, called.id, a.id);
  await link(database, small.id, b.id);
  await database.query(
    `INSERT INTO activities (property_id, owner_id, kind, outcome, activity_date) VALUES ($1,$2,'call','Talked','2026-11-10')`,
    [called.id, a.id]
  );
  const plan = await Del.planDelete(database, [small.id]);
  assert.equal(plan.counts.delete, 0, JSON.stringify(plan.rows));
  assert.match(plan.rows[0].reason, /same person/);
  const result = await Del.applyDelete(database, plan);
  assert.equal(result.deletedProperties, 0);
  assert.equal((await database.query('SELECT id FROM properties WHERE id=$1', [small.id])).length, 1);
});

test('keeps an orphaned owner who still has activity, and does not change lease comps or buyers', async () => {
  const database = await db();
  const gone = await prop(database, { address: '70 Tiny', rba: 1250 });
  const other = await prop(database, { address: '71 Other', rba: 6000 });
  const withAct = await owner(database, { name: 'Pat Contact' });
  await link(database, gone.id, withAct.id);
  // Owner-level activity with no property (not "contacted on another property"), so the small
  // building can still be deleted, but the owner must be kept because they have an activity.
  await database.query(
    `INSERT INTO activities (owner_id, kind, notes, activity_date) VALUES ($1,'note','owner-level note','2026-11-01')`,
    [withAct.id]
  );
  await database.query(
    `INSERT INTO lease_comps (address, city, state, rent_psf, source, source_key) VALUES ('1 Lease','Gainesville','FL',24.5,'synthetic','syn:lease1')`
  );
  const leasesBefore = (await database.query('SELECT count(*)::int n FROM lease_comps'))[0].n;
  const buyersBefore = (await database.query('SELECT count(*)::int n FROM buyers'))[0].n;
  const actsBefore = (await database.query('SELECT count(*)::int n FROM activities'))[0].n;
  const plan = await Del.planDelete(database, [gone.id]);
  assert.equal(plan.counts.delete, 1);
  assert.equal(plan.counts.ownersKeepActivity, 1);
  const result = await Del.applyDelete(database, plan);
  assert.equal(result.deletedProperties, 1);
  assert.equal(result.deletedOwners, 0);
  assert.equal((await database.query('SELECT id FROM owners WHERE id=$1', [withAct.id])).length, 1);
  assert.equal((await database.query('SELECT count(*)::int n FROM activities'))[0].n, actsBefore);
  assert.equal((await database.query('SELECT count(*)::int n FROM lease_comps'))[0].n, leasesBefore);
  assert.equal((await database.query('SELECT count(*)::int n FROM buyers'))[0].n, buyersBefore);
});
