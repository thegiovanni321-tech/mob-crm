const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mob-crexi-pr-'));
process.env.DATA_DIR = dataDir;
process.env.DATABASE_URL = '';
const { migrate } = require('../src/db');
const Imp = require('../src/crexi-records-import');

async function db() {
  const database = await migrate();
  await database.query('DELETE FROM sale_comps');
  await database.query('DELETE FROM properties');
  await database.query('DELETE FROM owners');
  return database;
}

function row(over = {}) {
  return {
    address: '100 Medical Way',
    city: 'Tampa',
    state: 'FL',
    zip: '33602',
    apn: 'A123456789',
    property_name: 'Dialysis Center',
    sale_date: '2026-06-10',
    price: '2200000',
    rba: '12000',
    cap_rate: '0.065',
    noi: '143000',
    lease_type: 'NNN',
    lease_commencement: '2024-06-01',
    lease_term_years: '10',
    lease_expiration: '2034-06-01',
    lease_options: 'two 5-year options',
    lot_acres: '1.2',
    year_built: '1998',
    lease_rate_psf: '21.50',
    county: 'HILLSBOROUGH',
    source_url: 'https://www.crexi.com/property-records/A123456789-TAMPA-FL-33602/abc',
    ...over,
  };
}

test('cap_rate stays decimal (0.065 not 6.5 percent points)', () => {
  assert.equal(Imp.capRate('0.065'), 0.065);
  assert.equal(Imp.capRate('6.5'), 0.065);
  assert.equal(Imp.capRate('6.5%'), 0.065);
  assert.equal(Imp.capRate(''), null);
});

test('inserts a new unverified sale comp, links an existing property, and does not create properties or owners', async () => {
  const database = await db();
  const [prop] = await database.query(`INSERT INTO properties (address, city, state, source) VALUES ('100 Medical Way', 'Tampa', 'FL', 'synthetic') RETURNING id`);
  const ownersBefore = await database.query('SELECT count(*)::int n FROM owners');
  const propsBefore = await database.query('SELECT count(*)::int n FROM properties');
  const plan = await Imp.planImport(database, { rows: [row()] });
  assert.equal(plan.counts.insert, 1);
  assert.equal(plan.counts.update, 0);
  assert.equal(plan.rows[0].propertyId, prop.id);
  const result = await Imp.applyImport(database, plan);
  assert.equal(result.inserted, 1);
  const [comp] = await database.query('SELECT * FROM sale_comps WHERE id=$1', [result.ids.inserted[0]]);
  assert.equal(comp.property_id, prop.id);
  assert.equal(Number(comp.cap_rate), 0.065);
  assert.equal(Number(comp.noi), 143000);
  assert.equal(comp.lease_type, 'NNN');
  assert.equal(String(comp.lease_expiration).slice(0, 10), '2034-06-01');
  assert.equal(comp.listing_url, row().source_url);
  assert.equal(comp.source, Imp.SOURCE_LABEL);
  assert.equal(comp.verified, false);
  assert.match(comp.notes, /APN: A123456789/);
  assert.match(comp.notes, /lease_options: two 5-year options/);
  assert.match(comp.notes, /lease_commencement: 2024-06-01/);
  assert.equal((await database.query('SELECT count(*)::int n FROM properties'))[0].n, propsBefore[0].n);
  assert.equal((await database.query('SELECT count(*)::int n FROM owners'))[0].n, ownersBefore[0].n);
});

test('fills only blank fields on a duplicate and never overwrites existing values', async () => {
  const database = await db();
  const [existing] = await database.query(
    `INSERT INTO sale_comps (address, city, state, zip, sale_date, price, rba, cap_rate, source, source_key, verified, notes, norm_addr)
     VALUES ('100 Medical Way', 'Tampa', 'FL', NULL, '2026-06-01', 2200000, 12000, 0.07, 'Florida DOR medical', 'dor:100medicalway', true, 'src=FL DOR', '100medicalway')
     RETURNING id`
  );
  const plan = await Imp.planImport(database, { rows: [row({ cap_rate: '0.065', price: '2200000', rba: '99999', zip: '33602' })] });
  assert.equal(plan.counts.update, 1, JSON.stringify(plan.rows[0]));
  assert.equal(plan.rows[0].existingId, existing.id);
  assert.ok(plan.rows[0].filledKeys.includes('noi'));
  assert.ok(plan.rows[0].filledKeys.includes('lease_type'));
  assert.ok(plan.rows[0].filledKeys.includes('listing_url'));
  assert.ok(plan.rows[0].filledKeys.includes('zip'));
  assert.ok(!plan.rows[0].filledKeys.includes('cap_rate'), 'must not overwrite cap');
  assert.ok(!plan.rows[0].filledKeys.includes('price'));
  assert.ok(!plan.rows[0].filledKeys.includes('rba'));
  const result = await Imp.applyImport(database, plan);
  assert.equal(result.updated, 1);
  const [comp] = await database.query('SELECT * FROM sale_comps WHERE id=$1', [existing.id]);
  assert.equal(Number(comp.cap_rate), 0.07);
  assert.equal(Number(comp.price), 2200000);
  assert.equal(Number(comp.rba), 12000);
  assert.equal(Number(comp.noi), 143000);
  assert.equal(comp.zip, '33602');
  assert.equal(comp.source, 'Florida DOR medical');
  assert.equal(comp.verified, true);
  assert.equal(comp.source_key, 'dor:100medicalway');
  assert.match(comp.notes, /src=FL DOR/);
  assert.match(comp.notes, /Crexi property records 2026-11-19/);
  assert.match(comp.notes, /Crexi cap_rate=0.065 \(existing 0.07 kept\)/);
  assert.match(comp.notes, /Crexi rba=99999 \(existing 12000 kept\)/);
});

test('sale-date tolerance applies only when address and price match', async () => {
  const database = await db();
  await database.query(
    `INSERT INTO sale_comps (address, city, state, sale_date, price, source, source_key, norm_addr)
     VALUES ('987 SE Monterey Rd', 'Stuart', 'FL', '2025-11-01', 1230000, 'Florida DOR medical', 'dor:monterey', '987semontereyrd')`
  );
  const same = await Imp.planImport(database, { rows: [row({ address: '987 SE MONTEREY RD', city: 'Stuart', sale_date: '2025-12-02', price: '1230000', cap_rate: '0.08' })] });
  assert.equal(same.counts.update, 1);
  assert.equal(same.rows[0].matchHow, 'address+price date-tolerance');
  const differentPrice = await Imp.planImport(database, { rows: [row({ address: '987 SE MONTEREY RD', city: 'Stuart', sale_date: '2025-12-02', price: '999999' })] });
  assert.equal(differentPrice.counts.insert, 1);
});

test('treats St. Augustine and Saint Augustine as the same city', async () => {
  const database = await db();
  await database.query(
    `INSERT INTO sale_comps (address, city, state, sale_date, price, source, source_key, norm_addr)
     VALUES ('1750 Tree Blvd', 'Saint Augustine', 'FL', '2026-09-30', 1757000, 'Florida DOR medical', 'dor:tree', '1750treeblvd')`
  );
  const plan = await Imp.planImport(database, { rows: [row({ address: '1750 TREE BLVD', city: 'St. Augustine', sale_date: '2026-09-30', price: '1757000' })] });
  assert.equal(plan.counts.update, 1);
});

test('blank-address rows match on APN+city+sale date, otherwise insert with property name shown', async () => {
  const database = await db();
  await database.query(
    `INSERT INTO sale_comps (address, city, state, sale_date, price, source, source_key, notes, norm_addr)
     VALUES ('Unknown Street', 'Stow', 'OH', '2026-11-09', 2259999, 'other', 'other:stow', 'parcel=XYZ999888', 'unknownstreet')`
  );
  const matchPlan = await Imp.planImport(database, { rows: [row({ address: '', city: 'Stow', state: 'OH', sale_date: '2026-11-09', price: '2259999', apn: 'XYZ999888', property_name: 'Urgent Care NNN' })] });
  assert.equal(matchPlan.counts.update, 1);
  const insertPlan = await Imp.planImport(database, { rows: [row({ address: '', city: 'Pensacola', state: 'FL', sale_date: '2026-07-24', price: '1422000', apn: '', property_name: '15 Yr Abs NNN Dental' })] });
  assert.equal(insertPlan.counts.insert, 1);
  assert.equal(insertPlan.rows[0].address, '15 Yr Abs NNN Dental');
});

test('dedupes within the file and a second apply adds nothing overwriteable', async () => {
  const database = await db();
  const rows = [row(), row({ noi: '', lease_type: 'Absolute NNN' })];
  const plan = await Imp.planImport(database, { rows });
  assert.equal(plan.counts.insert, 1);
  const first = await Imp.applyImport(database, plan);
  assert.equal(first.inserted, 1);
  const again = await Imp.planImport(database, { rows: [row()] });
  assert.equal(again.counts.skip, 1);
  const second = await Imp.applyImport(database, again);
  assert.equal(second.updated, 0);
  assert.equal(second.inserted, 0);
  const all = await database.query('SELECT * FROM sale_comps');
  assert.equal(all.length, 1);
});

test('does not update when two existing comps match the same incoming row', async () => {
  const database = await db();
  await database.query(
    `INSERT INTO sale_comps (address, city, state, sale_date, price, source, source_key, norm_addr)
     VALUES ('100 Medical Way', 'Tampa', 'FL', '2026-06-10', 2200000, 'a', 'a:1', '100medicalway'),
            ('100 Medical Way', 'Tampa', 'FL', '2026-06-10', 2200000, 'b', 'b:1', '100medicalway')`
  );
  const plan = await Imp.planImport(database, { rows: [row()] });
  assert.equal(plan.counts.ambiguous, 1);
  assert.equal(plan.counts.update, 0);
  const result = await Imp.applyImport(database, plan);
  assert.equal(result.updated, 0);
  assert.equal(result.inserted, 0);
});

test('prices within $100 are treated as the same sale for date tolerance', async () => {
  const database = await db();
  await database.query(
    `INSERT INTO sale_comps (address, city, state, sale_date, price, source, source_key, norm_addr)
     VALUES ('5001 Overseas Hwy', 'Marathon', 'FL', '2026-06-01', 2417800, 'Florida DOR medical', 'dor:overseas', '5001overseashwy')`
  );
  const plan = await Imp.planImport(database, { rows: [row({ address: '5001 OVERSEAS HWY', city: 'Marathon', sale_date: '2026-06-11', price: '2417769' })] });
  assert.equal(plan.counts.update, 1);
});
