const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mob-same-person-norm-'));
process.env.DATA_DIR = dataDir;
process.env.DATABASE_URL = '';

const People = require('../src/same-person');

const norbertoA = {
  id: 1786,
  name: 'Norberto Benitez MD, Mgr (pediatrician, NPI 1700879772; no LightBox contacts)',
  entity: 'BENITEZ PROPERTIES LLC (Sunbiz L05000030724)',
  phone1: '(904) 249-9337',
};
const norbertoB = {
  id: 1788,
  name: 'Norberto Benitez MD, Mgr (pediatrician; no LightBox contacts)',
  entity: 'SHANNON PROPERTIES LLC (Sunbiz L05000051231)',
  phone1: '(904) 249-9337',
};
const annaA = {
  id: 1787,
  name: 'Anna Shannon Benitez, Manager (LightBox contact)',
  entity: 'BENITEZ PROPERTIES LLC (Sunbiz L05000030724)',
  phone1: '(904) 333-6305',
  phone2: '(904) 273-1996',
  phone3: '(904) 238-4639',
  phone4: '(904) 249-1209',
  phone5: '(904) 249-3373',
};
const annaB = {
  id: 1789,
  name: 'Anna Shannon Benitez, Director/Manager (LightBox contact)',
  entity: 'SHANNON PROPERTIES LLC (Sunbiz L05000051231)',
  phone1: '(904) 333-6305',
  phone2: '(904) 273-1996',
  phone3: '(904) 238-4639',
  phone4: '(904) 249-1209',
  phone5: '(904) 249-3373',
};

test('normName strips parentheticals, credentials, and comma role suffixes', () => {
  assert.equal(People.normName(norbertoA.name), 'norberto benitez');
  assert.equal(People.normName(norbertoB.name), 'norberto benitez');
  assert.equal(People.normName(annaA.name), 'anna shannon benitez');
  assert.equal(People.normName(annaB.name), 'anna shannon benitez');
  assert.equal(People.normName('Norberto Benitez M.D.'), 'norberto benitez');
  assert.equal(People.normName('John Smith, MD'), 'john smith');
  assert.equal(People.normName('John Smith Ph.D.'), 'john smith');
  assert.equal(People.normName('Ada Sample'), 'ada sample');
});

test('Jr/Sr stay in the key, ordinary last names like Do are kept, and entity names are not stripped', () => {
  assert.equal(People.normName('John Smith Jr'), 'john smith jr');
  assert.equal(People.normName('John Smith, Jr.'), 'john smith jr');
  assert.equal(People.normName('John Smith Sr'), 'john smith sr');
  assert.notEqual(People.normName('John Smith Jr'), People.normName('John Smith'));
  assert.equal(People.normName('Jennifer Do'), 'jennifer do');
  assert.equal(People.normName('Jennifer Do, Manager'), 'jennifer do');
  assert.equal(People.normName('Robert Manager'), 'robert manager');
  assert.equal(People.normName('BENITEZ PROPERTIES LLC (Sunbiz L05000030724)'), 'benitez properties llc');
  assert.equal(People.normName('Smith Holdings LLC, Manager'), 'smith holdings llc manager');
  assert.equal(People.isEntityName('BENITEZ PROPERTIES LLC (Sunbiz L05000030724)'), true);
  assert.equal(People.isEntityName(norbertoA.name), false);
});

test('the live Benitez owner pairs match on normalized name plus a shared phone', () => {
  assert.equal(People.samePerson(norbertoA, norbertoB), true);
  assert.equal(People.samePerson(annaA, annaB), true);
  // Different people, even in the same family, do not match.
  assert.equal(People.samePerson(norbertoA, annaA), false);
  const index = People.personIndex([norbertoA, norbertoB, annaA, annaB]);
  assert.equal(index.get(1786), index.get(1788));
  assert.equal(index.get(1787), index.get(1789));
  assert.notEqual(index.get(1786), index.get(1787));
  const norbertoAlso = People.alsoApplies(
    1765,
    [norbertoA],
    [norbertoA, norbertoB],
    [
      { property_id: 1765, owner_id: 1786, address: '274 3rd Ave S', city: 'Jacksonville Beach', state: 'FL' },
      { property_id: 1766, owner_id: 1788, address: '8990 R G Skinner Pkwy', city: 'Jacksonville', state: 'FL' },
    ],
  );
  assert.equal(norbertoAlso.length, 1);
  assert.deepEqual(norbertoAlso[0].properties.map((row) => row.id), [1766]);
  const annaAlso = People.alsoApplies(
    1766,
    [annaB],
    [annaA, annaB],
    [
      { property_id: 1765, owner_id: 1787, address: '274 3rd Ave S', city: 'Jacksonville Beach', state: 'FL' },
      { property_id: 1766, owner_id: 1789, address: '8990 R G Skinner Pkwy', city: 'Jacksonville', state: 'FL' },
    ],
  );
  assert.equal(annaAlso.length, 1);
  assert.deepEqual(annaAlso[0].properties.map((row) => row.id), [1765]);
});

test('different people who share a phone do not match', () => {
  const ada = { id: 1, name: 'Ada Sample', phone1: '(555) 010-1000' };
  const bea = { id: 2, name: 'Bea Sample', phone1: '555-010-1000' };
  assert.equal(People.samePerson(ada, bea), false);
  const index = People.personIndex([ada, bea]);
  assert.notEqual(index.get(1), index.get(2));
});

test('the same normalized name with no shared phone does not match', () => {
  const left = { id: 11, name: 'Norberto Benitez MD, Mgr (pediatrician, NPI 1700879772; no LightBox contacts)', phone1: '(904) 249-9337' };
  const right = { id: 12, name: 'Norberto Benitez MD, Mgr (pediatrician; no LightBox contacts)', phone1: '(904) 555-0100' };
  assert.equal(People.normName(left.name), People.normName(right.name));
  assert.equal(People.samePerson(left, right), false);
  const index = People.personIndex([left, right]);
  assert.notEqual(index.get(11), index.get(12));
});

test('loadRelated still finds suffix-decorated name variants so log-across can list both buildings', async () => {
  const { migrate } = require('../src/db');
  const db = await migrate();
  await db.query('DELETE FROM property_owners');
  await db.query('DELETE FROM properties');
  await db.query('DELETE FROM owners');
  await db.query(
    `INSERT INTO owners (id, name, entity, phone1, phone2, phone3, phone4, phone5)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
    [norbertoA.id, norbertoA.name, norbertoA.entity, norbertoA.phone1, null, null, null, null],
  );
  await db.query(
    `INSERT INTO owners (id, name, entity, phone1, phone2, phone3, phone4, phone5)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
    [norbertoB.id, norbertoB.name, norbertoB.entity, norbertoB.phone1, null, null, null, null],
  );
  await db.query(
    `INSERT INTO owners (id, name, entity, phone1, phone2, phone3, phone4, phone5)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
    [annaA.id, annaA.name, annaA.entity, annaA.phone1, annaA.phone2, annaA.phone3, annaA.phone4, annaA.phone5],
  );
  await db.query(
    `INSERT INTO owners (id, name, entity, phone1, phone2, phone3, phone4, phone5)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
    [annaB.id, annaB.name, annaB.entity, annaB.phone1, annaB.phone2, annaB.phone3, annaB.phone4, annaB.phone5],
  );
  await db.query(`INSERT INTO properties (id, address, city, state, status) VALUES
    (1765, '274 3rd Ave S', 'Jacksonville Beach', 'FL', 'New'),
    (1766, '8990 R G Skinner Pkwy', 'Jacksonville', 'FL', 'New')`);
  await db.query(`INSERT INTO property_owners (property_id, owner_id) VALUES
    (1765, 1786), (1765, 1787), (1766, 1788), (1766, 1789)`);

  const bundle = await People.loadRelated(db, [norbertoA, annaA]);
  const ids = bundle.owners.map((row) => Number(row.id)).sort((a, b) => a - b);
  assert.deepEqual(ids, [1786, 1787, 1788, 1789]);
  const also = People.alsoApplies(1765, [norbertoA, annaA], bundle.owners, bundle.links, bundle.keyOf);
  const byOwner = new Map(also.map((group) => [group.ownerId, group.properties.map((prop) => prop.id)]));
  assert.deepEqual(byOwner.get(1786), [1766]);
  assert.deepEqual(byOwner.get(1787), [1766]);
});
