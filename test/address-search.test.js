const test = require('node:test');
const assert = require('node:assert/strict');
const Search = require('../src/address-search');

// Twenty real CRM addresses, pasted the way Giovanni does: street, city, state zip.
const SAMPLES = [
  { id: 1534, address: '1251 Oliver St', city: 'Fayetteville', state: 'NC', zip: '28304' },
  { id: 2118, address: '3202 Boone Trl', city: 'Fayetteville', state: 'NC', zip: '28306' },
  { id: 2100, address: '1880 Quiet Cv', city: 'Fayetteville', state: 'NC', zip: '28304' },
  { id: 1, address: '2974 N Alma School Rd, Suite 3', city: 'Chandler', state: 'AZ', zip: '85224' },
  { id: 2348, address: '1341 Westgate Center Dr, Unit A', city: 'Winston-Salem', state: 'NC', zip: '27103' },
  { id: 2037, address: '3505 Converse Rd Ste 100', city: 'Wilmington', state: 'NC', zip: '28403' },
  { id: 2053, address: '1911 S 17th St Ste 120', city: 'Wilmington', state: 'NC', zip: '28401' },
  { id: 822, address: '2815 W Virginia Ave STE A', city: 'Tampa', state: 'FL', zip: '33607' },
  { id: 1956, address: '1021 W H Smith Blvd Ste 100', city: 'Greenville', state: 'NC', zip: '27834' },
  { id: 1968, address: '1914 Meeting Ct Unit 7', city: 'Wilmington', state: 'NC', zip: '28401' },
  { id: 1323, address: '1455 US-61 suite A', city: 'Festus', state: 'MO', zip: '63028' },
  { id: 156, address: '7352 Stonerock Cir suite a', city: 'Orlando', state: 'FL', zip: '32819' },
  { id: 1169, address: '2340 Hemby Ln Ste 100', city: 'Greenville', state: 'NC', zip: '27834' },
  { id: 2267, address: '3000 Bethesda Pl Ste 100', city: 'Winston-Salem', state: 'NC', zip: '27103' },
  { id: 829, address: '280 N Sykes Creek Pkwy suite b', city: 'Merritt Island', state: 'FL', zip: '32953' },
  { id: 285, address: '5400 N Federal Hwy STE 102', city: 'Ft. Lauderdale', state: 'FL', zip: '33308' },
  { id: 16, address: '1814 W Laskey Rd', city: 'Toledo', state: 'OH', zip: '43613' },
  { id: 18, address: '485 W Dussel Dr', city: 'Maumee', state: 'OH', zip: '43637' },
  { id: 20, address: '750 N Grandstaff Dr', city: 'Auburn', state: 'IN', zip: '46706' },
  { id: 24, address: '710 S 13th St', city: 'Decatur', state: 'IN', zip: '46733' },
];

function fullPaste(p, { expand = false, messy = false, stateName = false } = {}) {
  let addr = p.address;
  if (expand) {
    addr = addr
      .replace(/\bSt\b/g, 'Street')
      .replace(/\bRd\b/g, 'Road')
      .replace(/\bDr\b/g, 'Drive')
      .replace(/\bAve\b/g, 'Avenue')
      .replace(/\bBlvd\b/g, 'Boulevard')
      .replace(/\bLn\b/g, 'Lane')
      .replace(/\bTrl\b/g, 'Trail')
      .replace(/\bCir\b/g, 'Circle')
      .replace(/\bCt\b/g, 'Court')
      .replace(/\bPl\b(?!\.)/g, 'Place')
      .replace(/\bPkwy\b/g, 'Parkway')
      .replace(/\bHwy\b/g, 'Highway')
      .replace(/\bCv\b/g, 'Cove')
      .replace(/\bN\b/g, 'North')
      .replace(/\bS\b/g, 'South')
      .replace(/\bE\b/g, 'East')
      .replace(/\bW\b/g, 'West');
  }
  const state = stateName
    ? ({ NC: 'North Carolina', FL: 'Florida', AZ: 'Arizona', MO: 'Missouri', OH: 'Ohio', IN: 'Indiana' }[p.state] || p.state)
    : p.state;
  let line = `${addr}, ${p.city}, ${state} ${p.zip || ''}`.trim();
  if (messy) line = line.replace(/,/g, ' ,  ').replace(/\s+/g, '  ').replace(/^\s+/, '  ') + ' ';
  return line;
}

test('current whole-string ILIKE misses every full pasted address (20/20)', () => {
  let miss = 0;
  for (const p of SAMPLES) {
    if (!Search.currentWholeStringHit(p, fullPaste(p))) miss += 1;
  }
  assert.equal(miss, 20);
  assert.equal(SAMPLES.length, 20);
});

test('token search finds all 20 full pastes, Street expansions, messy punctuation, and state names', () => {
  const variants = [
    (p) => fullPaste(p),
    (p) => fullPaste(p, { expand: true }),
    (p) => fullPaste(p, { messy: true }),
    (p) => fullPaste(p, { expand: true, messy: true, stateName: true }),
  ];
  for (const makeQ of variants) {
    let miss = 0;
    const missed = [];
    for (const p of SAMPLES) {
      const q = makeQ(p);
      const ranked = Search.rankRecords(SAMPLES, q);
      if (!ranked.length || ranked[0].id !== p.id) {
        miss += 1;
        missed.push({ id: p.id, q, first: ranked[0] && ranked[0].id, score: Search.scoreRecord(p, q) });
      }
    }
    assert.equal(miss, 0, `missed ${miss}: ${JSON.stringify(missed).slice(0, 500)}`);
  }
});

test('partials, St/Street, suite text, and exact street ranking', () => {
  const target = SAMPLES[0]; // 1251 Oliver St
  const decoy = { id: 9999, address: '200 Oliver St', city: 'Fayetteville', state: 'NC', zip: '28304' };
  const other = { id: 8888, address: '1251 Market St', city: 'Fayetteville', state: 'NC', zip: '28304' };
  const rows = [decoy, other, target];

  for (const q of ['1251 Oliver St', '1251 Oliver', 'Oliver St', '1251 Oliver Street']) {
    const ids = Search.rankRecords(rows, q).map((r) => r.id);
    assert.ok(ids.includes(1534), q);
  }

  const full = Search.rankRecords(rows, '1251 Oliver St, Fayetteville, NC 28304');
  assert.equal(full[0].id, 1534);
  assert.equal(Search.scoreRecord(target, '1251 Oliver Street, Fayetteville, NC 28304'), 0);

  const withSuite = Search.rankRecords(SAMPLES, '2974 North Alma School Road, Chandler, AZ 85224');
  assert.equal(withSuite[0].id, 1);
});

test('owner/notes text still matches when the query is not in the address', () => {
  const row = { id: 1534, address: '1251 Oliver St', city: 'Fayetteville', state: 'NC', zip: '28304', notes: 'Carolina Vascular Institute', owner_names: 'Jane Owner' };
  assert.equal(Search.scoreRecord(row, 'Carolina Vascular'), 2);
  assert.equal(Search.scoreRecord(row, 'Jane Owner'), 2);
  assert.equal(Search.scoreRecord(row, '1251 Oliver St, Fayetteville, NC 28304'), 0);
});

test('tokenize drops suite text and maps suffixes and directions', () => {
  assert.deepEqual(Search.tokenize('1251 Oliver Street, Fayetteville, North Carolina 28304'),
    ['1251', 'oliver', 'st', 'fayetteville', 'nc', '28304']);
  assert.deepEqual(Search.tokenize('2974 N Alma School Rd, Suite 3, Chandler, AZ 85224'),
    ['2974', 'n', 'alma', 'school', 'rd', 'chandler', 'az', '85224']);
  assert.deepEqual(Search.tokenize('  5400  North  Federal  Highway,  STE 102,  Ft. Lauderdale, FL 33308 '),
    Search.tokenize('5400 N Federal Hwy, Ft. Lauderdale, FL 33308'));
});
