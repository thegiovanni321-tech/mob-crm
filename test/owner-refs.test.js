const test = require('node:test');
const assert = require('node:assert/strict');
const Refs = require('../src/owner-refs');
const People = require('../src/same-person');

const properties = [
  { id: 2118, address: '3202 Boone Trl', city: 'Fayetteville', state: 'NC', notes: 'Digestive Health Endoscopy Center' },
  { id: 2100, address: '1880 Quiet Cv', city: 'Fayetteville', state: 'NC', notes: 'Cape Fear Valley Gastroenterology - Quiet Cove' },
  { id: 263, address: '5680 Bridgetown Rd C', city: 'Cincinnati', state: 'OH', notes: 'Dermatologists of Southwest Ohio' },
  { id: 604, address: '21 Barkley Cir', city: 'Fort Myers', state: 'FL', notes: 'General Vascular Surgery' },
  { id: 2243, address: '3333 Brookview Hills Blvd Ste 105', city: 'Winston-Salem', state: 'NC', notes: '' },
  { id: 2221, address: '730 Highland Oaks Dr', city: 'Winston-Salem', state: 'NC', notes: '' },
  { id: 2104, address: '3601 Cape Center Dr', city: 'Fayetteville', state: 'NC', notes: '' },
  { id: 2204, address: '522 Sandhurst Dr', city: 'Fayetteville', state: 'NC', notes: 'MCPC-19 LLC' },
];
const owners = [
  { id: 2257, name: 'See Page #263 / 1880 Quiet Cv (same CFG Realty members; contacts not duplicated)', entity: 'CFG REALTY LLC' },
  { id: 2230, name: 'Dr. Christian Y Chung MD (also RA as Chung Christian Youngmin)', entity: 'CFG REALTY LLC', phone1: '910-977-3335' },
  { id: 2231, name: 'Dr. Slehria Sanjeev MD (Sanjeev Slehria)', entity: 'CFG REALTY LLC', phone1: '(910) 229-9341' },
  { id: 2374, name: 'Reference only: same owner contact as Page #268 (Dr. Andre F Hall); contacts not duplicated', entity: 'STORK PROPERTIES LLC' },
  { id: 2236, name: 'Dr. Andre F Hall MD', entity: 'STORK PROPERTIES LLC', phone1: '(910) 303-1979' },
  { id: 2423, name: 'Dr. Alexander Hadley MD, Member/Registered Agent (no phones here; see #604)', entity: 'SWEET 205 LLC', phone1: '(336) 464-6246' },
  { id: 2393, name: 'Dr. Alexander C Hadley MD, Member/Registered Agent', entity: 'HIGHLAND OAKS MEDICAL BUILDING LLC', phone1: '(336) 464-6246' },
  { id: 527, name: 'Dr. Thomas E Kowalsky', entity: 'FORT MYERS MEDICAL BUILDING', phone1: '(239) 849-0060' },
];
const links = [
  { property_id: 2118, owner_id: 2257, address: '3202 Boone Trl', city: 'Fayetteville', state: 'NC' },
  { property_id: 2100, owner_id: 2230, address: '1880 Quiet Cv', city: 'Fayetteville', state: 'NC' },
  { property_id: 2100, owner_id: 2231, address: '1880 Quiet Cv', city: 'Fayetteville', state: 'NC' },
  { property_id: 2204, owner_id: 2374, address: '522 Sandhurst Dr', city: 'Fayetteville', state: 'NC' },
  { property_id: 2104, owner_id: 2236, address: '3601 Cape Center Dr', city: 'Fayetteville', state: 'NC' },
  { property_id: 2243, owner_id: 2423, address: '3333 Brookview Hills Blvd Ste 105', city: 'Winston-Salem', state: 'NC' },
  { property_id: 2221, owner_id: 2393, address: '730 Highland Oaks Dr', city: 'Winston-Salem', state: 'NC' },
  { property_id: 604, owner_id: 527, address: '21 Barkley Cir', city: 'Fort Myers', state: 'FL' },
  { property_id: 263, owner_id: 527, address: '5680 Bridgetown Rd C', city: 'Cincinnati', state: 'OH' },
];

test('Page #263 is not a CRM id, and 1880 Quiet Cv resolves to the Fayetteville building', () => {
  const t = 'See Page #263 / 1880 Quiet Cv (same CFG Realty members; contacts not duplicated)';
  assert.equal(Refs.isPointerOwner({ name: t, entity: 'CFG REALTY LLC' }), true);
  assert.deepEqual(Refs.extractCrmIds(t), []);
  assert.deepEqual(Refs.extractAmbiguousSeeIds(t), []);
  assert.ok(Refs.extractAddresses(t).some((a) => /1880 quiet/i.test(a)));
  const refs = Refs.resolveRefs({
    property: properties[0],
    ownersOnProperty: [owners[0]],
    properties, links, owners,
  });
  assert.equal(refs.length, 1);
  assert.equal(refs[0].property.id, 2100);
  assert.ok(refs[0].owners.some((o) => o.id === 2230));
  assert.ok(!refs.some((r) => r.property.id === 263));
});

test('ambiguous see #604 does not point at an unrelated Fort Myers property', () => {
  const refs = Refs.resolveRefs({
    property: properties.find((p) => p.id === 2243),
    ownersOnProperty: [owners.find((o) => o.id === 2423)],
    properties, links, owners,
  });
  assert.ok(!refs.some((r) => r.property.id === 604));
});

test('explicit property #id in notes is used, and same-owner copies are merged into alsoApplies', () => {
  const prop = { id: 9, address: '1 Main St', city: 'Fayetteville', state: 'NC', notes: 'Same owner as property #2104' };
  const refs = Refs.resolveRefs({ property: prop, ownersOnProperty: [], properties, links, owners });
  assert.equal(refs.length, 1);
  assert.equal(refs[0].property.id, 2104);
  const groups = People.alsoApplies(2118, [owners[0]], owners, links, People.personIndex(owners));
  assert.equal(groups.length, 0, 'pointer owner is not the same person as Chung/Slehria');
  const merged = Refs.mergeAlsoGroups(groups, Refs.alsoFromRefs(2118, Refs.resolveRefs({
    property: properties[0], ownersOnProperty: [owners[0]], properties, links, owners,
  })), 'Same owner');
  assert.equal(merged.length, 1);
  assert.deepEqual(merged[0].properties.map((p) => p.id), [2100]);
});

test('same owner_id already covers multiple buildings, and count finds pointer properties', () => {
  const chung = owners.find((o) => o.id === 2230);
  const linksAfter = links.concat([{ property_id: 2118, owner_id: 2230, address: '3202 Boone Trl', city: 'Fayetteville', state: 'NC' }]);
  const groups = People.alsoApplies(2118, [chung], owners, linksAfter, People.personIndex(owners));
  assert.equal(groups[0].properties.some((p) => p.id === 2100), true);
  const rows = Refs.countReferencedProperties(properties, owners, links);
  const ids = rows.map((r) => r.id).sort((a, b) => a - b);
  assert.ok(ids.includes(2118));
  assert.ok(ids.includes(2204));
});
