const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mob-analyst-lease-'));
process.env.DATA_DIR = dataDir;
process.env.DATABASE_URL = '';
const { migrate } = require('../src/db');
const Imp = require('../src/analyst-lease-import');

async function db() {
  const database = await migrate();
  await database.query('DELETE FROM lease_comps');
  await database.query('DELETE FROM sale_comps');
  await database.query('DELETE FROM property_owners');
  await database.query('DELETE FROM properties');
  await database.query('DELETE FROM owners');
  return database;
}

function row(over = {}) {
  return {
    address: '6420 W Newberry Rd, 1st Floor',
    city: 'Gainesville',
    state: 'FL',
    zip: '32605',
    rent_psf: '24.50',
    lease_type: '',
    sf: '',
    tenant: '',
    listing_or_lease_date: '2023-09-21',
    term: 'Negotiable',
    asking_vs_executed: 'asking',
    for_sale: 'no',
    source: 'LoopNet',
    source_url: 'https://www.loopnet.com/Listing/6420-W-Newberry-Rd-Gainesville-FL/27450957/',
    notes: 'Gainesville Medical Center asking lease',
    ...over,
  };
}

test('maps lease types and parses year terms', () => {
  assert.equal(Imp.mapLeaseType('NNN'), 'NNN');
  assert.equal(Imp.mapLeaseType('FS'), 'Full Service');
  assert.equal(Imp.mapLeaseType('MG'), 'Modified Gross');
  assert.equal(Imp.mapLeaseType('NN'), 'NN');
  assert.equal(Imp.parseTermMonths('15 years (exp 2034-06-13); early 5-year extension executed'), 180);
  assert.equal(Imp.parseTermMonths('36 months'), 36);
  assert.equal(Imp.parseTermMonths('Negotiable'), null);
  assert.equal(Imp.isSaleCompSource('Crexi property records (sale comp; Giovanni 2026-11-19 export)'), true);
  assert.equal(Imp.isSaleCompSource('LoopNet'), false);
});

test('inserts unverified analyst leases, keeps floors distinct, allows blank rent, and sets for_sale only when yes', async () => {
  const database = await db();
  const plan = await Imp.planImport(database, { rows: [
    row(),
    row({ address: '6420 W Newberry Rd, 2nd Floor', rent_psf: '', listing_or_lease_date: '2023-09-21' }),
    row({
      address: '1034 NW 57th St', rent_psf: '10.00', for_sale: 'yes',
      source: 'CommercialCafe', source_url: 'https://example.com/1034', asking_vs_executed: 'asking',
    }),
    row({
      address: '2051 NW 80th Ct, 1st Floor', city: 'Ocala', zip: '34482', rent_psf: '30.00', sf: '22500',
      source: 'LoopNet (World Equestrian Center Campus)', source_url: 'https://www.loopnet.com/a',
    }),
    row({
      address: '2051 NW 80th Ct, 2nd Floor', city: 'Ocala', zip: '34482', rent_psf: '30.00', sf: '31500',
      source: 'LoopNet (World Equestrian Center Campus)', source_url: 'https://www.loopnet.com/a',
    }),
    row({
      address: '1140 SW Bascom Norris Dr, Suite 101', city: 'Lake City', zip: '32025', rent_psf: '27.00', sf: '1801',
      source: 'Gelfand Realty (MLS GC534096)', source_url: 'https://www.gelfandrealty.com/listing/GC534096',
      listing_or_lease_date: '', notes: 'Updated office condo. Crexi showed $21.99/SF.',
    }),
  ] });
  assert.equal(plan.counts.insert, 6, JSON.stringify(plan.counts));
  const result = await Imp.applyImport(database, plan);
  assert.equal(result.inserted, 6);
  const comps = await database.query('SELECT * FROM lease_comps ORDER BY address');
  const byAddr = Object.fromEntries(comps.map((c) => [c.address, c]));
  const first = byAddr['6420 W Newberry Rd, 1st Floor'];
  const second = byAddr['6420 W Newberry Rd, 2nd Floor'];
  assert.ok(first && second);
  assert.notEqual(first.id, second.id);
  assert.equal(Number(first.rent_psf), 24.5);
  assert.equal(second.rent_psf, null);
  assert.equal(first.verified, false);
  assert.equal(first.source, 'Analyst lease research 2026-11-19 (LoopNet)');
  assert.match(first.notes, /^ASKING/);
  assert.match(first.notes, /Listing URL:/);
  assert.equal(first.for_sale, null);
  assert.equal(String(first.listed_at).slice(0, 10), '2023-09-21');
  assert.equal(first.start_date, null);
  const forSale = byAddr['1034 NW 57th St'];
  assert.equal(forSale.for_sale, true);
  const a = byAddr['2051 NW 80th Ct, 1st Floor'];
  const b = byAddr['2051 NW 80th Ct, 2nd Floor'];
  assert.equal(Number(a.sf_leased), 22500);
  assert.equal(Number(b.sf_leased), 31500);
  assert.notEqual(a.id, b.id);
  const lake = byAddr['1140 SW Bascom Norris Dr, Suite 101'];
  assert.equal(Number(lake.rent_psf), 27);
  assert.match(lake.notes, /CONFLICT: \$27 MLS vs \$21\.99 Crexi/);
});

test('links an existing property and does not create properties or owners', async () => {
  const database = await db();
  const propsBefore = await database.query('SELECT count(*)::int n FROM properties');
  const ownersBefore = await database.query('SELECT count(*)::int n FROM owners');
  const [prop] = await database.query(`INSERT INTO properties (address, city, state, source) VALUES ('6717 NW 11th Pl STE A', 'Gainesville', 'FL', 'synthetic') RETURNING id`);
  const plan = await Imp.planImport(database, { rows: [
    row({ address: '6717 NW 11th Pl, Suite C', rent_psf: '', source: 'CommercialCafe' }),
  ] });
  assert.equal(plan.counts.insert, 1);
  assert.equal(plan.rows[0].propertyId, prop.id);
  const result = await Imp.applyImport(database, plan);
  assert.equal(result.inserted, 1);
  const [comp] = await database.query('SELECT * FROM lease_comps WHERE id=$1', [result.ids.inserted[0]]);
  assert.equal(comp.property_id, prop.id);
  assert.equal((await database.query('SELECT count(*)::int n FROM properties'))[0].n, propsBefore[0].n + 1);
  assert.equal((await database.query('SELECT count(*)::int n FROM owners'))[0].n, ownersBefore[0].n);
});

test('skips sale-comp rows with NOI-derived rent and fills blanks only on existing leases', async () => {
  const database = await db();
  const [banfield] = await database.query(
    `INSERT INTO lease_comps (address, city, state, zip, tenant, sf_leased, rent_psf, lease_type, term_months, start_date, expiration_date, source, source_key, verified, notes, norm_addr)
     VALUES ('4209 Northwest 37th Place', 'Gainesville', 'FL', '32606', 'Banfield - Gainesville, FL', 5454, 27.69, NULL, 180, '2019-06-13', '2034-06-13',
       'Crexi Inventory Export (medical office) 2026-11-06', 'crexi:inv:2587212', false, 'Annual rent/NOI $151,000 (rent $/SF = NOI÷SF; Crexi inventory)', '4209nw37thpl')
     RETURNING id`
  );
  const [oak] = await database.query(
    `INSERT INTO lease_comps (address, city, state, zip, sf_leased, rent_psf, source, source_key, verified, notes, norm_addr)
     VALUES ('1315 SE 25th Loop', 'Ocala', 'FL', '34471', 5338, 14.99, 'Crexi Inventory Export (medical office) 2026-11-06', 'crexi:inv:2719762', false, 'Oakhurst Professional Park', '1315se25thlp')
     RETURNING id`
  );
  const [asc] = await database.query(
    `INSERT INTO lease_comps (address, city, state, zip, tenant, sf_leased, rent_psf, start_date, source, source_key, verified, notes, norm_addr, property_id)
     VALUES ('208 SW Prosperity Place', 'Lake City', 'FL', '32025', 'Lake City Surgery Center', 7081, 33.63, '2025-06-13', 'Crexi Inventory Export (medical office) 2026-11-06', 'crexi:inv:2464431', false, 'Corporate-backed ASC', '208swprosperitypl', NULL)
     RETURNING id`
  );
  const saleSrc = 'Crexi property records (sale comp; Giovanni 2026-11-19 export)';
  const plan = await Imp.planImport(database, { rows: [
    row({
      address: '4627 NW 53rd Ave', rent_psf: '28.66', lease_type: 'NNN', sf: '5097', tenant: 'Pediatric Associates',
      listing_or_lease_date: '2024-06-25', asking_vs_executed: 'executed/in-place', source: saleSrc,
      source_url: 'https://www.crexi.com/property-records/4627', notes: 'Already in the CRM. Rent is derived NOI/SF.',
    }),
    row({
      address: '6800 NW 9th Blvd, Unit 1', rent_psf: '20.30', lease_type: 'NNN', sf: '9952',
      listing_or_lease_date: '2024-07-17', asking_vs_executed: 'executed/in-place', source: saleSrc,
      notes: 'Rent is derived NOI/SF.',
    }),
    row({
      address: '2415 SE 17th St', city: 'Ocala', rent_psf: '16.75', lease_type: 'NNN', sf: '13190',
      listing_or_lease_date: '2025-08-22', asking_vs_executed: 'executed/in-place', source: saleSrc,
      notes: 'Rent is derived NOI/SF.',
    }),
    row({
      address: '310 Longview Ave', city: 'Lady Lake', rent_psf: '30.26', lease_type: 'NN', sf: '7104',
      listing_or_lease_date: '2026-09-21', asking_vs_executed: 'executed/in-place', source: saleSrc,
      notes: 'Rent is derived NOI/SF.',
    }),
    row({
      address: '4209 NW 37th Pl', rent_psf: '27.69', lease_type: 'NNN', sf: '5454',
      tenant: 'Banfield Pet Hospital (Medical Management International, Inc.)',
      listing_or_lease_date: '2019-06-13',
      term: '15 years (exp 2034-06-13); early 5-year extension executed; 3 additional 5-year options; 10% increases every 5 years',
      asking_vs_executed: 'executed/in-place', for_sale: 'yes',
      source: 'Crexi lease inventory export (2026-11-06) and Sands Investment Group listing',
      source_url: 'https://www.crexi.com/properties/2587212/florida-banfield---gainesville-fl',
      notes: 'Already in the CRM.',
    }),
    row({
      address: '1315 SE 25th Loop', city: 'Ocala', rent_psf: '14.99', asking_vs_executed: 'executed/in-place',
      for_sale: 'yes', source: 'Crexi lease inventory export (2026-11-06)',
      source_url: 'https://www.crexi.com/properties/2719762/florida-oakhurst-professional-park',
    }),
    row({
      address: '208 SW Prosperity Pl', city: 'Lake City', rent_psf: '33.63', asking_vs_executed: 'executed/in-place',
      for_sale: 'yes', source: 'Crexi lease inventory export (2026-11-06)',
      source_url: 'https://www.crexi.com/properties/2464431/florida-lake-city-surgery-center-corporate-backed-asc',
    }),
    row(),
    row({
      address: '1329 SE 25th Loop, Suite 103', city: 'Ocala', rent_psf: '16.00', lease_type: 'MG', sf: '1100',
      asking_vs_executed: 'asking', source: 'CommercialCafe (Oakhurst Professional Park)',
      notes: 'Nearby 1315 SE 25th Loop is a separate in-place/sale comp in the same park.',
    }),
  ] });
  assert.equal(plan.counts.skip, 4, JSON.stringify(plan.rows.filter((r) => r.action === 'skip')));
  assert.equal(plan.counts.update, 3);
  assert.equal(plan.counts.insert, 2);
  const skips = plan.rows.filter((r) => r.action === 'skip').map((r) => r.address);
  assert.deepEqual(skips, [
    '4627 NW 53rd Ave',
    '6800 NW 9th Blvd, Unit 1',
    '2415 SE 17th St',
    '310 Longview Ave',
  ]);
  const banfieldPlan = plan.rows.find((r) => r.existingId === banfield.id);
  assert.deepEqual(banfieldPlan.filledKeys.sort(), ['escalations', 'for_sale', 'lease_type', 'listing_source', 'listing_url']);
  const result = await Imp.applyImport(database, plan);
  assert.equal(result.inserted, 2);
  assert.equal(result.updated, 3);
  assert.equal(result.skipped, 4);
  const [b2] = await database.query('SELECT * FROM lease_comps WHERE id=$1', [banfield.id]);
  assert.equal(b2.lease_type, 'NNN');
  assert.equal(b2.escalations, '10% increases every 5 years');
  assert.equal(b2.listing_url, 'https://www.crexi.com/properties/2587212/florida-banfield---gainesville-fl');
  assert.equal(b2.for_sale, true);
  assert.equal(b2.tenant, 'Banfield - Gainesville, FL');
  assert.equal(Number(b2.rent_psf), 27.69);
  assert.equal(b2.notes, 'Annual rent/NOI $151,000 (rent $/SF = NOI÷SF; Crexi inventory)');
  const [o2] = await database.query('SELECT * FROM lease_comps WHERE id=$1', [oak.id]);
  assert.equal(o2.for_sale, true);
  assert.match(o2.listing_url, /2719762/);
  const [a2] = await database.query('SELECT * FROM lease_comps WHERE id=$1', [asc.id]);
  assert.equal(a2.for_sale, true);
  assert.match(a2.listing_url, /2464431/);
  const again = await Imp.planImport(database, { rows: [row()] });
  assert.equal(again.counts.insert, 0);
  assert.equal(again.rows[0].action, 'skip');
});
