const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const Imp = require('../src/property-owner-import');

test('parses a full Pinehurst address, unit ranges, and a city with no zip', () => {
  assert.deepEqual(Imp.parseAddressLine('205 Page Rd N, Pinehurst NC 28374'),
    { address: '205 Page Rd N', city: 'Pinehurst', state: 'NC', zip: '28374' });
  assert.deepEqual(Imp.parseAddressLine('200 Westgate Dr Units A-C, West End NC 27376'),
    { address: '200 Westgate Dr Units A-C', city: 'West End', state: 'NC', zip: '27376' });
  assert.deepEqual(Imp.parseAddressLine('305 Pavilion Way, Southern Pines NC'),
    { address: '305 Pavilion Way', city: 'Southern Pines', state: 'NC', zip: null });
});

test('merges a split first-and-last name and leaves a real second contact alone', () => {
  const merged = Imp.combineContacts('Francis T.', 'Maser');
  assert.equal(merged.name1, 'Francis T. Maser');
  assert.equal(merged.name2, null);
  assert.equal(merged.merged, true);
  const two = Imp.combineContacts('William M. Edsel', 'Angela Lazardo');
  assert.equal(two.name1, 'William M. Edsel');
  assert.equal(two.name2, 'Angela Lazardo');
  assert.equal(two.merged, false);
});

test('parses owner-of-record entity, mailing, GIS person name, and no-owner rows', () => {
  const llc = Imp.parseOwnerOfRecord('ALMONY SURGERY LLC (mail 160 Courtland Cir, Jackson Springs NC 27281)');
  assert.equal(llc.entity, 'ALMONY SURGERY LLC');
  assert.equal(llc.mailing, '160 Courtland Cir, Jackson Springs NC 27281');
  const person = Imp.parseOwnerOfRecord('MASER, FRANCIS T (mail PO Box 1133)');
  assert.equal(person.name, 'Francis T Maser');
  assert.equal(person.entity, null);
  const none = Imp.parseOwnerOfRecord('(no owner shown; condo cluster)');
  assert.equal(none.skip, true);
});

test('cells come first, max five phones, and notes are tenant names only', () => {
  const phones = Imp.extractPhones('cell: 910-638-1863; 910-690-2371 | other: 910-692-1868 (res); 910-695-9000 (res); 910-695-9015; 910-684-8887; 910-111-2222');
  assert.equal(phones[0], '(910) 638-1863');
  assert.equal(phones[1], '(910) 690-2371');
  assert.equal(phones.length, 5);
  assert.equal(Imp.tenantNotes('Pinehurst Medical Clinic — PMC East'), 'Pinehurst Medical Clinic — PMC East');
  assert.equal(Imp.tenantNotes('Not identified in the NPI org pull this pass.'), null);
  assert.equal(Imp.tenantNotes(''), null);
});

test('Walter S. Morris III matches the existing Dr. Walter S Morris on a shared phone', () => {
  assert.equal(Imp.sameImportPerson(
    { name: 'Dr. Walter S Morris', phone1: '(910) 690-2371' },
    { name: 'Walter S. Morris III', phone1: '910-690-2371', phone2: '910-638-1863' }
  ), true);
  assert.equal(Imp.sameImportPerson(
    { name: 'Dr. Walter S Morris', phone1: '(910) 690-2371' },
    { name: 'William M. Edsel', phone1: '910-690-2371' }
  ), false);
});

test('mapRow caps people at two, keeps agent phones off owner fields, and flags Almony', () => {
  const two = Imp.mapRow({
    address: '5 First Village Dr, Pinehurst NC 28374',
    tenant: 'Pinehurst Surgical Clinic, PA',
    owner_of_record: 'PINEHURST SURGICAL CLINIC REALTY LLC',
    contact1_name: 'William M. Edsel',
    contact1_age: '84',
    contact1_phones: 'cell: 910-603-7403',
    contact2_name: 'Angela Lazardo',
  }, 2);
  assert.equal(two.people.length, 2);
  assert.equal(two.property.notes, 'Pinehurst Surgical Clinic, PA');
  assert.equal(two.people[0].phone1, '(910) 603-7403');
  assert.equal(two.people[1].name, 'Angela Lazardo');

  const agent = Imp.mapRow({
    address: '12 Aviemore Dr, Pinehurst NC 28374',
    tenant: 'FirstHealth Outpatient Rehab Services',
    owner_of_record: 'OAKLEY PROPERTIES LLC (mail PO Box 2226, Pinehurst NC 28370)',
    contact1_phones: '910-295-2612; 910-295-0209 (LightBox contact, Ward Oakley)',
  }, 3);
  assert.equal(agent.people.length, 1);
  assert.equal(agent.people[0].name, null);
  assert.equal(agent.people[0].entity, 'OAKLEY PROPERTIES LLC');
  assert.equal(agent.people[0].phone1, undefined);
  assert.match(agent.people[0].notes, /LightBox contact, Ward Oakley/);
  assert.match(agent.people[0].notes, /not owner/i);

  const almony = Imp.mapRow({
    address: '160 Turnberry Way, Pinehurst NC 28374',
    tenant: 'Michael S. Almony, D.D.S., P.A.',
    owner_of_record: 'ALMONY SURGERY LLC',
    contact1_name: 'Jeffrey S. Almony',
    contact1_phones: 'cell: 910-691-2790',
  }, 4);
  assert.equal(almony.people[0].age, Imp.DECEASED_FLAG);
  assert.equal(almony.people[0].age_source, 'FOREWARN');
  assert.equal(almony.property.notes, 'Michael S. Almony, D.D.S., P.A.');
  assert.doesNotMatch(almony.property.notes, /deceased/i);
});

test('plan and apply keep existing records, fill blanks only, link Walter, and do not add Ward Oakley', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mob-poi-'));
  process.env.DATA_DIR = dataDir;
  process.env.DATABASE_URL = '';
  delete require.cache[require.resolve('../src/db')];
  const db = await require('../src/db').migrate();

  const [p1] = await db.query("INSERT INTO properties (address, city, state, zip, notes, tenancy, status, source) VALUES ('205 Page Rd N','Pinehurst','NC','28374','Call notes stay','Single Tenant','Attempted','Spreadsheet: FirstHealth row 19') RETURNING id");
  const [p2] = await db.query("INSERT INTO properties (address, city, state, zip, notes, tenancy, status, source) VALUES ('12 Aviemore Dr','Pinehurst','NC','28374','FirstHealth Outpatient Rehab Services','Single Tenant','Attempted','Spreadsheet: FirstHealth row 5') RETURNING id");
  const [p3] = await db.query("INSERT INTO properties (address, city, state, zip, notes, tenancy, status, source) VALUES ('145 Applecross Rd','Pinehurst','NC','28374','Southern Pine Women''s Health Center','Single Tenant','Attempted','Spreadsheet: FirstHealth row 17') RETURNING id");
  const [p4] = await db.query("INSERT INTO properties (address, city, state, zip, notes, status, source) VALUES ('10 Page Dr','Pinehurst','NC','28374','Pinehurst Neurology','Attempted','Spreadsheet: FirstHealth row 13') RETURNING id");
  const [walter] = await db.query("INSERT INTO owners (name, entity, age, phone1) VALUES ('Dr. Walter S Morris','PINEHURST MEDICAL GROUP LLC','59','(910) 690-2371') RETURNING id");
  const [collins] = await db.query("INSERT INTO owners (name, age, phone1) VALUES ('Dr. Francis F Collins','79','(910) 295-9209') RETURNING id");
  const [lea] = await db.query("INSERT INTO owners (name, entity, age, phone1) VALUES ('Robert T Lea','OAKLEY PROPERTIES LLC','74','(919) 995-3496') RETURNING id");
  const [barry] = await db.query("INSERT INTO owners (name, entity, age, phone1) VALUES ('Dr. Barry K Buchele','SOUTHERN PINES PROPERTIES, LLC','76','(919) 624-9872') RETURNING id");
  await db.query('INSERT INTO property_owners (property_id, owner_id) VALUES ($1,$2),($1,$3)', [p1.id, walter.id, collins.id]);
  await db.query('INSERT INTO property_owners (property_id, owner_id) VALUES ($1,$2)', [p2.id, lea.id]);
  await db.query('INSERT INTO property_owners (property_id, owner_id) VALUES ($1,$2)', [p3.id, barry.id]);

  const csv = fs.readFileSync('/workspace/output/pinehurst-crm-import-2026-11-20.csv', 'utf8');
  const rows = Imp.parseCsv(csv);
  assert.equal(rows.length, 51);
  const plan = await Imp.planImport(db, { rows });
  assert.equal(plan.counts.insert, 48);
  assert.equal(plan.counts.update, 3);
  assert.equal(plan.counts.skip, 0);

  const page = plan.rows.find((r) => r.property && r.property.address === '205 Page Rd N');
  assert.equal(page.action, 'update');
  assert.ok(page.fillProperty.includes('sale_date'));
  assert.ok(page.ownerPlans.every((o) => o.action !== 'create'));
  assert.ok(page.ownerPlans.some((o) => o.existingId === walter.id));
  assert.ok(!page.ownerPlans.some((o) => /collins/i.test(o.name || ''))); // does not add more officers from the file (Collins is already there, not in the CSV)

  const aviemore = plan.rows.find((r) => r.property && r.property.address === '12 Aviemore Dr');
  assert.ok(!(aviemore.ownerPlans || []).some((o) => /Ward Oakley/i.test(o.name || '')));
  assert.ok(aviemore.thirdParty);
  assert.ok(!(aviemore.ownerPlans || []).some((o) => (o.phones || []).some((ph) => /295-2612/.test(ph))));

  const almony = plan.rows.find((r) => r.property && r.property.address === '160 Turnberry Way');
  assert.equal(almony.action, 'insert');
  assert.equal(almony.ownerPlans[0].action, 'create');
  assert.equal(almony.ownerPlans[0].age, Imp.DECEASED_FLAG);
  assert.equal(almony.ownerPlans.length, 1);

  const maserRows = plan.rows.filter((r) => (r.ownerPlans || []).some((o) => /Francis T\. Maser/.test(o.name || '')));
  assert.ok(maserRows.length >= 4);
  assert.ok(maserRows.every((r) => r.ownerPlans.filter((o) => o.action === 'create' || o.action === 'link' || o.action === 'fill').every((o) => o.name !== 'Maser')));
  const maserCreates = maserRows.flatMap((r) => r.ownerPlans).filter((o) => o.action === 'create' && /Maser/.test(o.name || ''));
  assert.equal(maserCreates.length, 1);

  const result = await Imp.applyImport(db, plan);
  assert.equal(result.failed, 0);
  assert.equal(result.inserted, 48);
  assert.equal(result.updated, 3);
  assert.ok(result.flaggedOwnerId);

  const [pageAfter] = await db.query('SELECT * FROM properties WHERE id=$1', [p1.id]);
  assert.equal(pageAfter.notes, 'Call notes stay');
  assert.equal(pageAfter.status, 'Attempted');
  assert.equal(String(pageAfter.sale_date).slice(0, 10), '1999-02-26');
  const walterAfter = (await db.query('SELECT * FROM owners WHERE id=$1', [walter.id]))[0];
  assert.equal(walterAfter.age, '59'); // do not overwrite
  assert.ok(walterAfter.phone2); // filled a blank slot from the import cells
  const pageOwners = await db.query('SELECT o.name FROM property_owners po JOIN owners o ON o.id=po.owner_id WHERE po.property_id=$1 ORDER BY o.id', [p1.id]);
  assert.equal(pageOwners.length, 2); // Walter + Collins, no extra person
  assert.ok(pageOwners.some((o) => /Walter/.test(o.name)));
  assert.ok(pageOwners.some((o) => /Collins/.test(o.name)));

  const [ten] = await db.query("SELECT notes FROM properties WHERE address='10 Page Dr'");
  assert.equal(ten.notes, 'Pinehurst Neurology');
  const tenOwners = await db.query('SELECT 1 FROM property_owners po JOIN properties p ON p.id=po.property_id WHERE p.address=$1', ['10 Page Dr']);
  assert.equal(tenOwners.length, 0);

  const [flag] = await db.query('SELECT * FROM owners WHERE id=$1', [result.flaggedOwnerId]);
  assert.match(flag.name, /Almony/);
  assert.equal(flag.age, Imp.DECEASED_FLAG);
  const [alProp] = await db.query("SELECT notes FROM properties WHERE address='160 Turnberry Way'");
  assert.equal(alProp.notes, 'Michael S. Almony, D.D.S., P.A.');
  assert.doesNotMatch(alProp.notes, /deceased/i);

  const oakley = await db.query("SELECT o.* FROM owners o JOIN property_owners po ON po.owner_id=o.id JOIN properties p ON p.id=po.property_id WHERE p.address='12 Aviemore Dr'");
  assert.ok(!oakley.some((o) => /Ward Oakley/i.test(o.name || '')));
  assert.ok(!oakley.some((o) => (o.phone1 || '').includes('295-2612')));

  const [{ n }] = await db.query('SELECT count(*)::int n FROM properties');
  assert.equal(n, 52); // 4 seeded + 48 new
});

test('split ages and labeled phones go to the right person; middle initials still match', () => {
  const ages = Imp.splitAges('82 (Anna); 80 (Ronald)', 'Anna F. Goodrich', 'Ronald H. Goodrich');
  assert.equal(ages.age1, '82');
  assert.equal(ages.age2, '80');
  assert.equal(Imp.sameNameLoose('Anna Goodrich', 'Anna F. Goodrich'), true);
  assert.equal(Imp.sameNameLoose('Joel G Puleo', 'Joel G. Puleo'), true);
  const raw = 'Anna cell: 910-603-7425; 910-639-1936 | other: 910-692-9147. Ronald cell: 910-603-7424; 910-603-7425 | other: 843-497-7278';
  const anna = Imp.extractPhonesFor(raw, 'Anna F. Goodrich', ['Anna F. Goodrich', 'Ronald H. Goodrich']);
  const ron = Imp.extractPhonesFor(raw, 'Ronald H. Goodrich', ['Anna F. Goodrich', 'Ronald H. Goodrich']);
  assert.ok(anna.includes('(910) 603-7425'));
  assert.ok(anna.includes('(910) 639-1936'));
  assert.ok(!anna.includes('(843) 497-7278'));
  assert.ok(ron.includes('(910) 603-7424'));
  assert.ok(ron.includes('(843) 497-7278'));
});

test('delta fills contacts on import records, caps at two people, and leaves no-person rows alone', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mob-poi-delta-'));
  process.env.DATA_DIR = dataDir;
  process.env.DATABASE_URL = '';
  delete require.cache[require.resolve('../src/db')];
  const People = require('../src/same-person');
  People.invalidate && People.invalidate();
  const db = await require('../src/db').migrate();

  const [avi] = await db.query("INSERT INTO properties (id, address, city, state, zip, notes, status, source, sale_date) OVERRIDING SYSTEM VALUE VALUES (1458,'12 Aviemore Dr','Pinehurst','NC','28374','FirstHealth Outpatient Rehab Services','Attempted','Spreadsheet: FirstHealth row 5','1999-01-28') RETURNING id");
  const [lea] = await db.query("INSERT INTO owners (name, entity, age, phone1) VALUES ('Robert T Lea','OAKLEY PROPERTIES LLC','74','(919) 995-3496') RETURNING id");
  await db.query('INSERT INTO property_owners (property_id, owner_id) VALUES ($1,$2)', [1458, lea.id]);

  const [pav] = await db.query("INSERT INTO properties (address, city, state, zip, notes, status, source, sale_date, price) VALUES ('100 Pavilion Way','Southern Pines','NC','28387','IH Physician Services PC','New','Pinehurst NC campus sweep 2026-11-20 (Moore Co GIS)','2015-01-30',976500) RETURNING id");
  const [llc] = await db.query("INSERT INTO owners (entity, notes, mailing_address) VALUES ('MORGANTON PARK LLC','Third-party / registered-agent phones (not owner): 704-996-6440','127 Ben Casey Dr') RETURNING id");
  await db.query('INSERT INTO property_owners (property_id, owner_id) VALUES ($1,$2)', [pav.id, llc.id]);

  const [reg] = await db.query("INSERT INTO properties (address, city, state, zip, notes, status, source) VALUES ('14 Regional Dr','Pinehurst','NC','28374','Allergy Partners, PLLC','New','Pinehurst NC campus sweep 2026-11-20') RETURNING id");
  const [offices] = await db.query("INSERT INTO owners (entity, mailing_address) VALUES ('PINEHURST MEDICAL OFFICES LLC','1978 Hendersonville Rd') RETURNING id");
  await db.query('INSERT INTO property_owners (property_id, owner_id) VALUES ($1,$2)', [reg.id, offices.id]);

  const [mem] = await db.query("INSERT INTO properties (address, city, state, status, source, notes) VALUES ('70 Memorial Dr','Pinehurst','NC','New','Pinehurst NC campus sweep 2026-11-20','Pinehurst Women''s Clinic, PA') RETURNING id");
  const [joel] = await db.query("INSERT INTO owners (name) VALUES ('Joel G Puleo') RETURNING id");
  await db.query('INSERT INTO property_owners (property_id, owner_id) VALUES ($1,$2)', [mem.id, joel.id]);

  const [mh] = await db.query("INSERT INTO properties (address, city, state, status, source, notes) VALUES ('125 Murray Hill Rd','Southern Pines','NC','New','Pinehurst NC campus sweep 2026-11-20','John F. Ceraso, DMD, P.A.') RETURNING id");
  const [anna] = await db.query("INSERT INTO owners (name) VALUES ('Anna Goodrich') RETURNING id");
  await db.query('INSERT INTO property_owners (property_id, owner_id) VALUES ($1,$2)', [mh.id, anna.id]);

  const [brae] = await db.query("INSERT INTO properties (address, city, state, status, source, notes) VALUES ('120 Braemar Ct','Pinehurst','NC','New','Pinehurst NC campus sweep 2026-11-20','Sandhills Orthopaedic and Spine Clinic, PA / Sandhills Ortho & Spine Holdings, PLLC') RETURNING id");
  const [sbc] = await db.query("INSERT INTO owners (entity) VALUES ('SANDHILLS BEST CARE LLC') RETURNING id");
  await db.query('INSERT INTO property_owners (property_id, owner_id) VALUES ($1,$2)', [brae.id, sbc.id]);

  // A property already at the two-person cap should not get a third.
  const [cap] = await db.query("INSERT INTO properties (address, city, state, status, source, notes) VALUES ('99 Cap Rd','Pinehurst','NC','New','Pinehurst NC campus sweep 2026-11-20','Cap notes stay') RETURNING id");
  const [a1] = await db.query("INSERT INTO owners (name) VALUES ('First Person') RETURNING id");
  const [a2] = await db.query("INSERT INTO owners (name) VALUES ('Second Person') RETURNING id");
  await db.query('INSERT INTO property_owners (property_id, owner_id) VALUES ($1,$2),($1,$3)', [cap.id, a1.id, a2.id]);

  const csv = [
    'address,tier,tenant,owner_of_record,contact1_name,contact1_age,contact1_phones,contact2_name,building_sf,last_sale_date,last_sale_price,assessed_value,source',
    '"100 Pavilion Way, Southern Pines NC 28387",t1,IH Physician Services PC,MORGANTON PARK LLC,,,,,,2015-01-30,976500,,test',
    '"14 Regional Dr, Pinehurst NC 28374",t1,Allergy Partners PLLC,PINEHURST MEDICAL OFFICES LLC,David A. Brown,69,cell: 828-242-5366,,,,,test',
    '"12 Aviemore Dr, Pinehurst NC 28374",t1,FirstHealth Outpatient Rehab Services,OAKLEY PROPERTIES LLC,Ward S. Oakley Jr,76,cell: 910-638-8369,,,,,test',
    '"70 Memorial Dr, Pinehurst NC 28374",t2,Pinehurst Women\'s Clinic PA,PULEO JOEL G,Joel G. Puleo,73,cell: 910-995-2524,,,,,test',
    '"125 Murray Hill Rd, Southern Pines NC 28387",t3,John F. Ceraso DMD,GOODRICH ANNA,Anna F. Goodrich,82 (Anna); 80 (Ronald),"Anna cell: 910-603-7425; 910-639-1936 | other: 910-692-9147. Ronald cell: 910-603-7424; 843-497-7278",Ronald H. Goodrich,,,,test',
    '"120 Braemar Ct, Pinehurst NC 28374",t1,Sandhills Orthopaedic,SANDHILLS BEST CARE LLC,Lynette T. Gainey,,,Gainey J. Ray,,,,test',
    '"99 Cap Rd, Pinehurst NC 28374",t3,Cap notes stay,SOME LLC,Third Person,50,cell: 910-555-0000,,,,,test',
    '"10 Page Dr, Pinehurst NC 28374",t1,Pinehurst Neurology,OTHER LLC,Should Not Appear,50,cell: 910-555-1111,,,,,test',
  ].join('\n');
  const rows = Imp.parseCsv(csv);
  const plan = await Imp.planImport(db, { rows, delta: true });
  const skip = plan.rows.filter((r) => r.action === 'skip');
  assert.ok(skip.some((r) => /100 Pavilion/.test((r.raw && r.raw.address) || '') && /contacts left as they are/.test(r.reason)));
  assert.ok(skip.some((r) => /10 Page Dr/.test((r.raw && r.raw.address) || '') && /not a record from this import|not found/.test(r.reason)));
  const capRow = plan.rows.find((r) => /99 Cap/.test((r.raw && r.raw.address) || ''));
  assert.ok((capRow.reason || '').includes('already has two people'));
  assert.ok(!(capRow.ownerPlans || []).some((o) => /Third Person/.test(o.name || '')));

  const result = await Imp.applyImport(db, plan);
  assert.equal(result.failed, 0);

  const pavOwners = await db.query('SELECT o.* FROM owners o JOIN property_owners po ON po.owner_id=o.id WHERE po.property_id=$1', [pav.id]);
  assert.equal(pavOwners.length, 1);
  assert.equal(pavOwners[0].name, null);
  assert.equal(pavOwners[0].entity, 'MORGANTON PARK LLC');

  const [david] = await db.query('SELECT * FROM owners WHERE id=$1', [offices.id]);
  assert.equal(david.name, 'David A. Brown');
  assert.equal(david.age, '69');
  assert.equal(david.phone1, '(828) 242-5366');

  const aviOwners = await db.query('SELECT o.name, o.age FROM owners o JOIN property_owners po ON po.owner_id=o.id WHERE po.property_id=1458 ORDER BY o.id');
  assert.equal(aviOwners.length, 2);
  assert.ok(aviOwners.some((o) => o.name === 'Robert T Lea' && o.age === '74'));
  assert.ok(aviOwners.some((o) => /Ward S\. Oakley Jr/.test(o.name) && o.age === '76'));
  const [aviNotes] = await db.query('SELECT notes FROM properties WHERE id=1458');
  assert.equal(aviNotes.notes, 'FirstHealth Outpatient Rehab Services');

  const [joelAfter] = await db.query('SELECT * FROM owners WHERE id=$1', [joel.id]);
  assert.equal(joelAfter.age, '73');
  assert.equal(joelAfter.phone1, '(910) 995-2524');

  const mhOwners = await db.query('SELECT o.* FROM owners o JOIN property_owners po ON po.owner_id=o.id WHERE po.property_id=$1 ORDER BY o.id', [mh.id]);
  assert.equal(mhOwners.length, 2);
  const annaAfter = mhOwners.find((o) => /Anna/.test(o.name));
  const ron = mhOwners.find((o) => /Ronald/.test(o.name));
  assert.equal(annaAfter.age, '82');
  assert.equal(ron.age, '80');
  assert.equal(annaAfter.phone1, '(910) 603-7425');
  assert.equal(ron.phone1, '(910) 603-7424');

  const braeOwners = await db.query('SELECT o.* FROM owners o JOIN property_owners po ON po.owner_id=o.id WHERE po.property_id=$1', [brae.id]);
  assert.equal(braeOwners.length, 2);
  assert.ok(braeOwners.some((o) => /Lynette T\. Gainey/.test(o.name) && o.entity === 'SANDHILLS BEST CARE LLC'));
  assert.ok(braeOwners.some((o) => /Gainey J\. Ray/.test(o.name)));

  const capOwners = await db.query('SELECT o.name FROM owners o JOIN property_owners po ON po.owner_id=o.id WHERE po.property_id=$1', [cap.id]);
  assert.equal(capOwners.length, 2);
  assert.ok(!capOwners.some((o) => /Third Person/.test(o.name)));
  const [capNotes] = await db.query('SELECT notes FROM properties WHERE id=$1', [cap.id]);
  assert.equal(capNotes.notes, 'Cap notes stay');

  assert.ok(result.contactsAdded >= 1);
  assert.ok(result.skippedRows.some((r) => /contacts left as they are/.test(r.reason)));
});


test('Lynda with a nickname and middle name matches Dr. Lynda B Mchutchison on a shared phone', () => {
  assert.equal(Imp.sameImportPerson(
    { name: 'Lynda (Lindy) Burt McHutchison', phone1: '(919) 451-6305', phone2: '(919) 519-9962' },
    { name: 'Dr. Lynda B Mchutchison', phone1: '(919) 451-6305', phone2: '(919) 519-9962' }
  ), true);
  assert.equal(Imp.sameImportPerson(
    { name: 'Lynda (Lindy) Burt McHutchison', phone1: '(919) 451-6305' },
    { name: 'Dr. Lynda B Mchutchison', phone1: '(919) 806-5373' }
  ), false);
});

test('weak-match markings from source land on the owner, not property notes, and split per person', () => {
  const src = 'Pinehurst NC campus sweep 2026-11-20 (Moore Co GIS, LightBox, Nexis business, FOREWARN); Nexis Comprehensive Business Search (NC) related persons; Grant weak match; Godwin no FOREWARN match';
  const marks = Imp.extractMatchMarkings(src, ['Martha Grant', 'Mindy Godwin']);
  assert.equal(marks['Martha Grant'], 'Grant weak match');
  assert.equal(marks['Mindy Godwin'], 'Godwin no FOREWARN match');

  const weakTie = Imp.mapRow({
    address: '105 Pavilion Way, Southern Pines NC 28387',
    tenant: 'Sandhills Pediatrics',
    owner_of_record: 'S & S PARTNERS LLP',
    contact1_name: 'Mark Stephen Thompson',
    contact1_age: '72',
    contact1_phones: 'cell: 910-476-8279',
    source: 'Pinehurst NC campus sweep 2026-11-20 (Moore Co GIS, LightBox, Nexis business, FOREWARN); Weak tie (Nexis person associate); RAs are attorneys and not listed',
  }, 2);
  assert.equal(weakTie.property.notes, 'Sandhills Pediatrics');
  assert.match(weakTie.people[0].notes, /Weak tie \(Nexis person associate\)/);
  assert.ok(!/Weak tie/.test(weakTie.property.notes));

  const merged = Imp.mergeOwnerNotes('Third-party / registered-agent phones (not owner): 704-996-6440', 'Strong; managing member');
  assert.match(merged.notes, /registered-agent phones/);
  assert.match(merged.notes, /Strong; managing member/);
  assert.equal(merged.changed, true);
  const again = Imp.mergeOwnerNotes(merged.notes, 'Strong; managing member');
  assert.equal(again.changed, false);
});

test('delta promotes a nameless owner, links an existing same person, and keeps weak-match text on the owner', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mob-poi-delta3-'));
  process.env.DATA_DIR = dataDir;
  process.env.DATABASE_URL = '';
  delete require.cache[require.resolve('../src/db')];
  const People = require('../src/same-person');
  People.invalidate && People.invalidate();
  const db = await require('../src/db').migrate();

  const [turn] = await db.query("INSERT INTO properties (id, address, city, state, zip, notes, status, source, sale_date, price) OVERRIDING SYSTEM VALUE VALUES (2533,'165 Turnberry Way','Pinehurst','NC','28374','Center for Vein Restoration NC PLLC','New','Pinehurst NC campus sweep 2026-11-20 (Moore Co GIS, LightBox, Nexis business, FOREWARN)','2021-06-18',1245000) RETURNING id");
  const [llc] = await db.query("INSERT INTO owners (entity, mailing_address, notes) VALUES ('PHOENIX AND PHEASANT LLC','7474 Greenway Center Dr Ste 1000, Greenbelt MD','Third-party / registered-agent phones (not owner): 919-451-6305') RETURNING id");
  await db.query('INSERT INTO property_owners (property_id, owner_id) VALUES ($1,$2)', [turn.id, llc.id]);
  const [lynda] = await db.query("INSERT INTO owners (id, name, entity, age, phone1, phone2) OVERRIDING SYSTEM VALUE VALUES (1109,'Dr. Lynda B Mchutchison','LCK PROPERTIES LLC','66','(919) 451-6305','(919) 519-9962') RETURNING id");
  const [high] = await db.query("INSERT INTO properties (id, address, city, state, zip, status) OVERRIDING SYSTEM VALUE VALUES (1137,'5309 Highgate Dr','Durham','NC','27713','Attempted') RETURNING id");
  await db.query('INSERT INTO property_owners (property_id, owner_id) VALUES ($1,$2)', [high.id, lynda.id]);

  const [first] = await db.query("INSERT INTO properties (address, city, state, zip, notes, status, source) VALUES ('10 First Village Dr','Pinehurst','NC','28374','Surgery Center of Pinehurst, LLC','New','Pinehurst NC campus sweep 2026-11-20 (Moore Co GIS, LightBox, Nexis business, FOREWARN)') RETURNING id");
  const [scop] = await db.query("INSERT INTO owners (entity) VALUES ('SCOP PROPERTIES LLC') RETURNING id");
  await db.query('INSERT INTO property_owners (property_id, owner_id) VALUES ($1,$2)', [first.id, scop.id]);

  const csv = [
    'address,tier,tenant,owner_of_record,contact1_name,contact1_age,contact1_phones,contact2_name,building_sf,last_sale_date,last_sale_price,assessed_value,source',
    '"165 Turnberry Way, Pinehurst NC 28374",t1,Center for Vein Restoration NC PLLC,"PHOENIX AND PHEASANT LLC (mail 7474 Greenway Center Dr Ste 1000, Greenbelt MD)","Lynda (Lindy) Burt McHutchison",66,"cell: 919-451-6305; 919-519-9962 | other: 919-806-5373",,,2021-06-18,1245000,,"Pinehurst NC campus sweep 2026-11-20 (Moore Co GIS, LightBox, Nexis business, FOREWARN); Strong; managing member, same address"',
    '"10 First Village Dr, Pinehurst NC 28374",t1,Surgery Center of Pinehurst LLC,SCOP PROPERTIES LLC,Martha Grant,58,cell: 910-639-1827 | other: 910-281-5437; 910-692-2046,Mindy Godwin,,2011-06-08,,,"Pinehurst NC campus sweep 2026-11-20 (Moore Co GIS, LightBox, Nexis business, FOREWARN); Nexis Comprehensive Business Search (NC) related persons; Grant weak match; Godwin no FOREWARN match"',
  ].join('\n');
  const rows = Imp.parseCsv(csv);
  const plan = await Imp.planImport(db, { rows, delta: true });
  const result = await Imp.applyImport(db, plan);
  assert.equal(result.failed, 0);

  const turnOwners = await db.query('SELECT o.* FROM owners o JOIN property_owners po ON po.owner_id=o.id WHERE po.property_id=$1 ORDER BY o.id', [turn.id]);
  assert.equal(turnOwners.length, 2);
  const linked = turnOwners.find((o) => Number(o.id) === 1109);
  const entity = turnOwners.find((o) => /PHOENIX/.test(o.entity || ''));
  assert.ok(linked);
  assert.equal(linked.name, 'Dr. Lynda B Mchutchison');
  assert.equal(linked.entity, 'LCK PROPERTIES LLC');
  assert.equal(linked.age, '66');
  assert.equal(linked.phone1, '(919) 451-6305');
  assert.equal(linked.phone3, '(919) 806-5373');
  assert.match(linked.notes || '', /Strong; managing member, same address/);
  assert.equal(entity.name, null);
  assert.match(entity.notes, /registered-agent phones/);
  assert.ok(!/Strong/.test(entity.notes));
  const [turnNotes] = await db.query('SELECT notes FROM properties WHERE id=$1', [turn.id]);
  assert.equal(turnNotes.notes, 'Center for Vein Restoration NC PLLC');
  const dupes = await db.query("SELECT * FROM owners WHERE name ILIKE '%McHutchison%' OR name ILIKE '%Mchutchison%'");
  assert.equal(dupes.length, 1);

  const firstOwners = await db.query('SELECT o.* FROM owners o JOIN property_owners po ON po.owner_id=o.id WHERE po.property_id=$1 ORDER BY o.id', [first.id]);
  assert.equal(firstOwners.length, 2);
  const grant = firstOwners.find((o) => /Martha Grant/.test(o.name || ''));
  const godwin = firstOwners.find((o) => /Mindy Godwin/.test(o.name || ''));
  assert.equal(grant.notes, 'Grant weak match');
  assert.equal(godwin.notes, 'Godwin no FOREWARN match');
  assert.equal(grant.age, '58');
  assert.equal(grant.phone1, '(910) 639-1827');
  const [firstNotes] = await db.query('SELECT notes FROM properties WHERE id=$1', [first.id]);
  assert.equal(firstNotes.notes, 'Surgery Center of Pinehurst, LLC');
  assert.ok(result.contactsAdded >= 3);
});

test('isoDate accepts US month/day/year as well as ISO', () => {
  assert.equal(Imp.isoDate('06/09/2004'), '2004-06-09');
  assert.equal(Imp.isoDate('2024-05-13'), '2024-05-13');
  assert.equal(Imp.isoDate(''), null);
});

test('givenFirst skips titles so two doctors keep their own phones and ages', () => {
  assert.equal(Imp.givenFirst('Dr. David L. Cobb, MD'), 'David');
  assert.equal(Imp.givenFirst('Dr. Richard B. Councell, MD'), 'Richard');
  const raw = 'David cell: 828-111-1111; 828-222-2222; Richard cell: 828-333-3333';
  const names = ['Dr. David L. Cobb, MD', 'Dr. Richard B. Councell, MD'];
  assert.deepEqual(Imp.extractPhonesFor(raw, names[0], names), ['(828) 111-1111', '(828) 222-2222']);
  assert.deepEqual(Imp.extractPhonesFor(raw, names[1], names), ['(828) 333-3333']);
  const ages = Imp.splitAges('David 61; Richard 74', names[0], names[1]);
  assert.equal(ages.age1, '61');
  assert.equal(ages.age2, '74');
});

test('Asheville campus-sweep weak marks land on the owner, not property notes', () => {
  const src = 'Asheville NC Mission Hospital campus sweep 2026-11-23 (Buncombe GIS, LightBox, Nexis, FOREWARN); Thornhill weak match; Stephens weak match';
  const marks = Imp.extractMatchMarkings(src, ['Lester Thornhill', 'Aleksandra Stephens']);
  assert.equal(marks['Lester Thornhill'], 'Thornhill weak match');
  assert.equal(marks['Aleksandra Stephens'], 'Stephens weak match');
  const row = Imp.mapRow({
    address: '141 Asheland Ave, Asheville NC 28801',
    tenant: 'Albert B. Anderson MD PA; Asheville Acupuncture & Integrative Medicine, LLC',
    owner_of_record: '141 ASHELAND NC LLC (mail 101 Capital St, Jupiter FL 33458)',
    contact1_name: 'Lester Thornhill',
    contact2_name: 'Aleksandra Stephens',
    source: src,
  }, 2);
  assert.equal(row.property.notes, 'Albert B. Anderson MD PA; Asheville Acupuncture & Integrative Medicine, LLC');
  assert.equal(row.people[0].notes, 'Thornhill weak match');
  assert.equal(row.people[1].notes, 'Stephens weak match');
  assert.ok(!/weak match/i.test(row.property.notes));
  assert.equal(row.people[0].entity, '141 ASHELAND NC LLC');
  assert.equal(row.people[0].mailing_address, '101 Capital St, Jupiter FL 33458');
});

test('findOwnerMatch links by shared phone, by the same entity name, and by a distinctive three-token name', () => {
  const goebel = { id: 497, name: 'Dr. Michael J Goebel', entity: 'BRBJ ASHEVILLE LLC', phone1: '(828) 712-9212' };
  const burnworth = { id: 498, name: 'Dr. Craig M Burnworth', entity: 'BRBJ ASHEVILLE LLC', phone1: '(828) 772-6085' };
  const incoming = { name: 'Dr. Michael J. Goebel', entity: 'BRBJ ASHEVILLE LLC', phone1: '(828) 712-9212', phone2: '(213) 781-2544' };
  assert.equal(Imp.findOwnerMatch(incoming, [burnworth, goebel]).id, 497);

  const cole222 = { name: 'Dr. Toby C. Cole Jr., MD', entity: 'IMAGING PARTNERS PROPERTIES LLP' };
  const cole513 = { id: 9001, name: 'Dr. Toby C. Cole Jr., MD', entity: 'IMAGING PARTNERS PROPERTIES LLP' };
  assert.equal(Imp.findOwnerMatch(cole222, [cole513]).id, 9001);
  assert.equal(Imp.entityKey('AVETH LLC (largest unit holder)'), 'avethllc');
  const dockery2 = { id: 9002, name: 'Daniel Leslie Dockery', entity: 'AVETH LLC' };
  const dockery3 = { name: 'Daniel Leslie Dockery', entity: 'AVETH LLC (largest unit holder)' };
  assert.equal(Imp.findOwnerMatch(dockery3, [dockery2]).id, 9002);

  const owen4 = { id: 9003, name: 'Robert H. Owen Jr.' };
  const owen6 = { name: 'Robert H. Owen Jr.', entity: 'JGC Properties LLC' };
  assert.equal(Imp.findOwnerMatch(owen6, [owen4]).id, 9003);

  // Two-token names without a shared phone or entity must not merge.
  assert.equal(Imp.findOwnerMatch({ name: 'Jonathan Wood' }, [{ id: 1, name: 'Jonathan Wood', entity: 'OTHER LLC' }]), null);
});

test('different middle initials are not the same person, but an initial still matches the full middle name', () => {
  assert.equal(Imp.sameNameLoose('Dr. Timothy E. Gillespie, DMD', 'Dr. Timothy G Gillespie'), false);
  assert.equal(Imp.sameNameLoose('Anna F. Goodrich', 'Anna Goodrich'), true);
  assert.equal(Imp.sameNameLoose('Lynda B Mchutchison', 'Lynda Burt McHutchison'), true);
  const existing = { id: 79, name: 'Dr. Timothy G Gillespie', entity: 'OLIVE BRANCH PEDIATRIC VENTURE LLC', phone1: '(901) 371-1771' };
  const incoming = { name: 'Dr. Timothy E. Gillespie, DMD', entity: "YONAGUSKA'S PROPERTIES LLC", phone1: '(828) 230-5864' };
  assert.equal(Imp.findOwnerMatch(incoming, [existing]), null);
});
