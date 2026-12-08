// Analyst campus property import (Pinehurst 2026-11-20 and the same CSV shape).
// Preview, then insert new properties or fill blanks on existing ones. At most two
// people per property (contact1, plus contact2 if filled). Property notes are only
// tenant name(s). No emails, no dates of birth. Third-party / registered-agent
// phones (a phone cell with no contact1 name) keep their label and are not stored
// as owner phones. Same person = normalized name plus a shared phone (titles and
// generation suffixes do not create a second owner when the phone matches).
const { parse } = require('csv-parse/sync');
const C = require('./comps-core');
const People = require('./same-person');

const SOURCE_DEFAULT = 'Pinehurst NC campus sweep 2026-11-20';
const DECEASED_FLAG = 'possibly deceased (FOREWARN)';
const AGENT_NOTE_PREFIX = 'Third-party / registered-agent phones (not owner): ';
const PROP_FILL = ['city', 'state', 'zip', 'sale_date', 'price', 'source'];
const OWNER_FILL = ['name', 'entity', 'age', 'age_source', 'mailing_address', 'notes', 'phone1', 'phone2', 'phone3', 'phone4', 'phone5'];

function headerKey(h) {
  return String(h || '').trim().toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '');
}
function parseCsv(text) {
  const raw = String(text || '').replace(/^\uFEFF/, '');
  if (!raw.trim()) return [];
  return parse(raw, { columns: (headers) => headers.map(headerKey), skip_empty_lines: true, relax_column_count: true, trim: true });
}
function text(v) {
  const s = String(v == null ? '' : v).replace(/\s+/g, ' ').trim();
  return s || null;
}
function num(v) {
  if (v == null || String(v).trim() === '') return null;
  const n = Number(String(v).replace(/[$,\s]/g, ''));
  return Number.isFinite(n) ? n : null;
}
function isoDate(v) {
  const s = String(v || '').trim();
  if (!s) return null;
  if (/^\d{4}-\d{2}-\d{2}/.test(s)) return s.slice(0, 10);
  const us = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
  if (us) {
    const mm = String(us[1]).padStart(2, '0');
    const dd = String(us[2]).padStart(2, '0');
    return us[3] + '-' + mm + '-' + dd;
  }
  return null;
}
function parseAddressLine(line) {
  const raw = text(line);
  if (!raw) return null;
  const m = raw.match(/^(.*?),\s*(.+?)\s+([A-Za-z]{2})(?:\s+(\d{5}(?:-\d{4})?))?\s*$/);
  if (m) {
    return { address: text(m[1]), city: text(m[2]), state: m[3].toUpperCase(), zip: text(m[4]) };
  }
  return { address: raw, city: null, state: null, zip: null };
}
function tenantNotes(v) {
  const s = text(v);
  if (!s) return null;
  if (/not identified/i.test(s)) return null;
  return s;
}
function titleName(s) {
  return String(s || '').toLowerCase().replace(/(^|[\s'-])([a-z])/g, (m, a, b) => a + b.toUpperCase());
}
function parseOwnerOfRecord(raw) {
  let s = text(raw);
  if (!s) return { entity: null, name: null, mailing: null, skip: false };
  if (/no owner shown/i.test(s)) return { entity: null, name: null, mailing: null, skip: true };
  let mailing = null;
  const mail = s.match(/\(\s*mail\s+([^)]+)\)/i);
  if (mail) {
    mailing = text(mail[1]);
    s = s.replace(mail[0], ' ').replace(/\s+/g, ' ').trim();
  }
  s = s.replace(/\s*\((per county GIS|unit;?[^)]*|todo[^)]*|[^)]* only)\)\s*/ig, ' ').replace(/\s+/g, ' ').trim();
  s = s.replace(/[,\s]+$/, '').trim();
  if (!s) return { entity: null, name: null, mailing, skip: false };
  if (People.isEntityName(s) || /\b(llc|l\.l\.c\.?|inc\.?|llp|l\.p\.?|lp|p\.c\.?|p\.a\.?|pllc|ltd|company|partners|realty|holdings|properties|trust|assoc(?:iates)?)\b/i.test(s)) {
    return { entity: s, name: null, mailing, skip: false };
  }
  const lastFirst = s.match(/^([A-Z][A-Z'’\-]+(?:\s+[A-Z][A-Z'’\-]+)*),\s+([A-Za-z][A-Za-z.'’\-]*(?:\s+[A-Za-z][A-Za-z.'’\-]*)*)$/);
  if (lastFirst) {
    return { entity: null, name: text(titleName(lastFirst[2]) + ' ' + titleName(lastFirst[1])), mailing, skip: false };
  }
  return { entity: s, name: null, mailing, skip: false };
}
function combineContacts(c1, c2) {
  const a = text(c1);
  const b = text(c2);
  if (!a && !b) return { name1: null, name2: null, merged: false };
  if (!b) return { name1: a, name2: null, merged: false };
  if (!a) return { name1: b, name2: null, merged: false };
  // "Francis T." + "Maser" is one person split across columns, not two people.
  if (/^[A-Za-z][A-Za-z.'’\-]+(?:\s+[A-Za-z]\.?)?$/.test(a) && /^[A-Za-z][A-Za-z'’\-]+$/.test(b)) {
    return { name1: text(a.replace(/\.$/, '.') + (/\.$/.test(a) ? ' ' : ' ') + b), name2: null, merged: true };
  }
  return { name1: a, name2: b, merged: false };
}
function extractPhones(raw) {
  const s = String(raw || '');
  if (!s.trim()) return [];
  const cellPart = s.includes('|') ? (s.split('|').find((p) => /^\s*cell\s*:/i.test(p)) || '') : (/^\s*cell\s*:/i.test(s) ? s : '');
  const otherPart = s.includes('|') ? s.split('|').filter((p) => !/^\s*cell\s*:/i.test(p)).join('; ') : (/^\s*cell\s*:/i.test(s) ? '' : s);
  const ordered = [cellPart, otherPart].filter(Boolean).join(' ; ');
  const out = [];
  const seen = new Set();
  const re = /\(?\d{3}\)?[-.\s]?\d{3}[-.\s]?\d{4}/g;
  let m;
  while ((m = re.exec(ordered)) && out.length < 5) {
    const digits = m[0].replace(/\D/g, '');
    if (digits.length !== 10) continue;
    if (seen.has(digits)) continue;
    seen.add(digits);
    out.push('(' + digits.slice(0, 3) + ') ' + digits.slice(3, 6) + '-' + digits.slice(6));
  }
  return out;
}
function phoneSet(owner) {
  return People.phoneKeys(owner);
}
function coreName(name) {
  let t = People.normName(name);
  t = t.replace(/^(dr|mr|mrs|ms|miss|prof)\s+/, '');
  t = t.replace(/\s+(ii|iii|iv|jr|sr)$/, '');
  return t;
}
function firstLastName(name) {
  const parts = String(coreName(name) || '').split(/\s+/).filter(Boolean);
  if (parts.length < 2) return '';
  return parts[0] + ' ' + parts[parts.length - 1];
}
function givenFirst(name) {
  const parts = String(name || '').split(/\s+/).filter(Boolean);
  while (parts.length && /^(dr\.?|mr\.?|mrs\.?|ms\.?|miss|prof\.?)$/i.test(parts[0])) parts.shift();
  return parts[0] ? parts[0].replace(/[.,]$/, '') : '';
}
function sharedPhone(a, b) {
  const phones = phoneSet(a);
  if (!phones.size) return false;
  for (const p of phoneSet(b)) if (phones.has(p)) return true;
  return false;
}
function sameImportPerson(a, b) {
  if (People.samePerson(a, b)) return true;
  if (!a || !b) return false;
  if (!sharedPhone(a, b)) return false;
  const left = coreName(a.name);
  const right = coreName(b.name);
  if (left && left === right) return true;
  const fl = firstLastName(a.name);
  const fr = firstLastName(b.name);
  return !!(fl && fl === fr);
}
// Same person without a shared phone: used only to avoid adding the GIS owner-of-record
// as a second person when contact1 is clearly that same name.
function sameNameLoose(a, b) {
  const left = coreName(a);
  const right = coreName(b);
  if (!left || !right) return false;
  if (left === right) return true;
  const A = left.split(/\s+/).filter(Boolean);
  const B = right.split(/\s+/).filter(Boolean);
  // First and last name match, with or without a middle initial: "Anna Goodrich" ~ "Anna F. Goodrich".
  // Two different middle initials (Timothy E vs Timothy G) are not the same person.
  if (!(A.length >= 2 && B.length >= 2 && A[0] === B[0] && A[A.length - 1] === B[B.length - 1] && A.length <= 3 && B.length <= 3)) return false;
  if (A.length === 3 && B.length === 3) {
    const ma = A[1], mb = B[1];
    if (ma === mb) return true;
    if (ma.length === 1 && mb.startsWith(ma)) return true;
    if (mb.length === 1 && ma.startsWith(mb)) return true;
    return false;
  }
  return true;
}
function splitAges(raw, name1, name2) {
  const s = text(raw);
  const out = { age1: null, age2: null };
  if (!s) return out;
  if (/^\d{1,3}$/.test(s)) { out.age1 = s; return out; }
  const parts = s.split(';').map((x) => x.trim()).filter(Boolean);
  const pick = (name) => {
    if (!name) return null;
    const first = givenFirst(name);
    for (const part of parts) {
      if (new RegExp('\\b' + first.replace(/[.*+?^${}()|[\\]\\]/g, '\\$&') + '\\b', 'i').test(part)) {
        const m = part.match(/\d{1,3}/);
        return m ? m[0] : null;
      }
    }
    return null;
  };
  out.age1 = pick(name1);
  out.age2 = pick(name2);
  if (!out.age1 && parts.length === 1) {
    const m = s.match(/^(\d{1,3})\b/);
    if (m) out.age1 = m[1];
  }
  return out;
}
function extractPhonesFor(raw, name, allNames) {
  const s = String(raw || '');
  if (!s.trim() || !name) return [];
  const firsts = (allNames || []).filter(Boolean).map((n) => givenFirst(n)).filter(Boolean);
  const labeled = firsts.filter((f) => new RegExp('\\b' + f.replace(/[.*+?^${}()|[\\]\\]/g, '\\$&') + '\\s+cell\\s*:', 'i').test(s));
  if (labeled.length >= 2) {
    const first = givenFirst(name);
    const re = new RegExp('\\b' + first.replace(/[.*+?^${}()|[\\]\\]/g, '\\$&') + '\\s+cell\\s*:', 'i');
    const idx = s.search(re);
    if (idx < 0) return [];
    let end = s.length;
    for (const other of labeled) {
      if (other.toLowerCase() === first.toLowerCase()) continue;
      const o = new RegExp('\\b' + other.replace(/[.*+?^${}()|[\\]\\]/g, '\\$&') + '\\s+cell\\s*:', 'i');
      const at = s.slice(idx + 1).search(o);
      if (at >= 0) end = Math.min(end, idx + 1 + at);
    }
    return extractPhones(s.slice(idx, end));
  }
  // Unlabeled phone lists belong to contact1 only, not to contact2.
  const isFirst = !allNames || !allNames[0] || sameNameLoose(name, allNames[0]) || coreName(name) === coreName(allNames[0]);
  return isFirst ? extractPhones(s) : [];
}
function isFromThisImport(p) {
  if (!p) return false;
  if (/Pinehurst NC campus sweep 2026-11-20/i.test(String(p.source || ''))) return true;
  const id = Number(p.id);
  if (id >= 2518 && id <= 2565) return true;
  const addr = C.normAddr(p.address);
  return ['205 Page Rd N', '12 Aviemore Dr', '145 Applecross Rd'].some((a) => C.normAddr(a) === addr);
}
function isDeceasedFlagAddress(address) {
  return /160\s+turnberry\s+way/i.test(String(address || ''));
}
function thirdPartyLabel(raw) {
  const s = text(raw);
  return s ? AGENT_NOTE_PREFIX + s : null;
}

const SOURCE_PREFIX_RE = /^.+\bcampus sweep \d{4}-\d{2}-\d{2}\s*\([^)]*\)\s*;?\s*/i;

function sourceMarkingBlock(source) {
  const s = text(source);
  if (!s) return null;
  const rest = s.replace(SOURCE_PREFIX_RE, '').trim();
  if (!rest || rest === s) return null;
  return rest;
}

function lastNameToken(name) {
  const parts = String(name || '').replace(/\([^)]*\)/g, ' ').split(/\s+/).filter(Boolean)
    .filter((p) => !/^(dr\.?|mr\.?|mrs\.?|ms\.?|miss|jr\.?|sr\.?|ii|iii|iv)$/i.test(p));
  return parts.length ? parts[parts.length - 1].replace(/[.,]/g, '') : '';
}

// Match-quality text after the sweep citation belongs on the owner record, never on property Notes.
function extractMatchMarkings(source, names) {
  const list = (names || []).map(text).filter(Boolean);
  const out = {};
  for (const n of list) out[n] = null;
  const block = sourceMarkingBlock(source);
  if (!block) return out;
  if (list.length === 1) {
    out[list[0]] = block;
    return out;
  }
  const clauses = block.split(';').map((x) => x.trim()).filter(Boolean);
  const used = new Set();
  for (const name of list) {
    const last = lastNameToken(name);
    if (!last || last.length < 3) continue;
    const re = new RegExp('\\b' + last.replace(/[.*+?^${}()|[\\]\\]/g, '\\$&') + '\\b', 'i');
    const mine = clauses.filter((c) => re.test(c));
    if (mine.length) {
      out[name] = mine.join('; ');
      mine.forEach((c) => used.add(c));
    }
  }
  const leftover = clauses.filter((c) => !used.has(c));
  for (const name of list) {
    if (!out[name]) out[name] = list.length === 1 ? block : (leftover.length ? leftover.join('; ') : null);
  }
  return out;
}

function mergeOwnerNotes(existing, incoming) {
  const cur = text(existing);
  const inc = text(incoming);
  if (!inc) return { notes: cur, changed: false };
  if (!cur) return { notes: inc, changed: true };
  if (cur.toLowerCase().includes(inc.toLowerCase())) return { notes: cur, changed: false };
  return { notes: cur + ' | ' + inc, changed: true };
}

function findExistingProperty(properties, parsed) {
  if (!parsed || !parsed.address) return null;
  const key = C.normAddr(parsed.address);
  if (!key) return null;
  const state = (parsed.state || '').toUpperCase();
  const hits = properties.filter((p) => C.normAddr(p.address) === key && (!state || String(p.state || '').toUpperCase() === state));
  if (!hits.length) return null;
  if (parsed.city) {
    const cityHits = hits.filter((p) => C.normCity(p.city) === C.normCity(parsed.city));
    if (cityHits.length) return cityHits[0];
  }
  return hits[0];
}

function fillBlanks(target, source, keys) {
  const filled = [];
  const next = { ...target };
  for (const key of keys) {
    const cur = next[key];
    const inc = source[key];
    const empty = cur == null || String(cur).trim() === '';
    if (empty && inc != null && String(inc).trim() !== '') {
      next[key] = inc;
      filled.push(key);
    }
  }
  return { next, filled };
}

function mergePhones(existing, incoming) {
  const have = new Set();
  const slots = ['phone1', 'phone2', 'phone3', 'phone4', 'phone5'];
  const out = { ...existing };
  const filled = [];
  for (const slot of slots) {
    const digits = String(out[slot] || '').replace(/\D/g, '');
    if (digits.length >= 10) have.add(digits.slice(-10));
  }
  for (const phone of incoming || []) {
    const digits = String(phone || '').replace(/\D/g, '');
    if (digits.length < 10) continue;
    const last10 = digits.slice(-10);
    if (have.has(last10)) continue;
    const empty = slots.find((slot) => !out[slot] || String(out[slot]).trim() === '');
    if (!empty) break;
    out[empty] = phone;
    have.add(last10);
    filled.push(empty);
  }
  return { next: out, filled };
}

function mapRow(raw, line) {
  const parsed = parseAddressLine(raw.address);
  if (!parsed || !parsed.address) return { line, action: 'skip', reason: 'no address', raw };
  const contacts = combineContacts(raw.contact1_name, raw.contact2_name);
  const hasNamedContact = !!contacts.name1;
  const phoneRaw = text(raw.contact1_phones);
  const thirdParty = !hasNamedContact && phoneRaw ? thirdPartyLabel(phoneRaw) : null;
  const recOwner = parseOwnerOfRecord(raw.owner_of_record);
  const notes = tenantNotes(raw.tenant);
  const saleDate = isoDate(raw.last_sale_date);
  const price = num(raw.last_sale_price);
  const source = text(raw.source) || SOURCE_DEFAULT;
  const flagDeceased = isDeceasedFlagAddress(parsed.address);
  const ages = splitAges(raw.contact1_age, contacts.name1, contacts.name2);
  const markings = extractMatchMarkings(source, [contacts.name1, contacts.name2]);
  const people = [];
  if (contacts.name1) {
    const phones = extractPhonesFor(phoneRaw, contacts.name1, [contacts.name1, contacts.name2]);
    const owner = {
      name: contacts.name1,
      entity: recOwner.entity || null,
      mailing_address: recOwner.mailing || null,
      age: flagDeceased && /almony/i.test(contacts.name1) ? DECEASED_FLAG : ages.age1,
      age_source: flagDeceased && /almony/i.test(contacts.name1) ? 'FOREWARN' : (ages.age1 ? 'FOREWARN' : null),
      notes: markings[contacts.name1] || null,
    };
    phones.forEach((p, i) => { owner['phone' + (i + 1)] = p; });
    people.push(owner);
  }
  if (contacts.name2) {
    const phones2 = extractPhonesFor(phoneRaw, contacts.name2, [contacts.name1, contacts.name2]);
    const owner2 = {
      name: contacts.name2,
      entity: recOwner.entity || null,
      mailing_address: recOwner.mailing || null,
      age: ages.age2,
      age_source: ages.age2 ? 'FOREWARN' : null,
      notes: markings[contacts.name2] || null,
    };
    phones2.forEach((p, i) => { owner2['phone' + (i + 1)] = p; });
    people.push(owner2);
  }
  if (!people.length && !recOwner.skip) {
    if (recOwner.name && recOwner.entity) {
      people.push({ name: recOwner.name, entity: recOwner.entity, mailing_address: recOwner.mailing, age: null, notes: thirdParty, age_source: null });
    } else if (recOwner.name) {
      people.push({ name: recOwner.name, entity: null, mailing_address: recOwner.mailing, age: null, notes: thirdParty, age_source: null });
    } else if (recOwner.entity) {
      people.push({ name: null, entity: recOwner.entity, mailing_address: recOwner.mailing, age: null, notes: thirdParty, age_source: null });
    } else if (thirdParty) {
      people.push({ name: null, entity: null, mailing_address: recOwner.mailing, age: null, notes: thirdParty, age_source: null });
    }
  } else if (people.length && recOwner.mailing && !people[0].mailing_address) {
    people[0].mailing_address = recOwner.mailing;
  }
  // Never a third person: drop GIS-person when they are the same as contact1, otherwise ignore extra officers.
  if (people.length > 2) people.length = 2;
  if (contacts.name1 && recOwner.name && !sameNameLoose(contacts.name1, recOwner.name)) {
    // GIS person is not contact1; do not add them — only contact1/contact2.
  }
  return {
    line,
    action: null,
    parsed,
    property: {
      address: parsed.address,
      city: parsed.city,
      state: parsed.state,
      zip: parsed.zip,
      notes,
      tenancy: null,
      rba: null,
      sale_date: saleDate,
      price,
      source,
      status: 'New',
    },
    people,
    thirdParty,
    mergedContact: contacts.merged,
    recOwner,
    flagDeceased,
    assessed_value: num(raw.assessed_value),
    ignored: ['building_sf', 'assessed_value', 'tier', 'email', 'dob'].filter(() => true),
    raw,
  };
}

function findOwnerMatch(owner, pool) {
  if (!owner || !pool || !pool.length) return null;
  if (owner.name) {
    const withPhone = pool.find((o) => sameImportPerson(owner, o));
    if (withPhone) return withPhone;
  }
  // Same entity plus the same person name, not a nameless entity-only record
  // (promoting those stays limited to the property itself, later in the planner).
  const ek = entityKey(owner.entity);
  if (ek && owner.name) {
    const named = pool.find((o) => o.name && entityKey(o.entity) === ek && sameNameLoose(owner.name, o.name));
    if (named) return named;
  }
  // Distinctive three-token names (first + middle + last) can link the same person
  // across properties even when phones or the entity string do not line up.
  if (owner.name && String(coreName(owner.name) || '').split(/\s+/).filter(Boolean).length >= 3) {
    const key = coreName(owner.name);
    const distinctive = pool.find((o) => o.name && coreName(o.name) === key);
    if (distinctive) return distinctive;
  }
  return null;
}

function entityKey(s) {
  return String(s || '').toLowerCase().replace(/\([^)]*\)/g, '').replace(/[^a-z0-9]+/g, '');
}

async function loadContext(db) {
  const properties = await db.query('SELECT * FROM properties');
  const owners = await db.query('SELECT * FROM owners');
  const links = await db.query('SELECT property_id, owner_id FROM property_owners');
  const tenants = await db.query('SELECT id, name FROM tenants');
  const byProp = new Map();
  for (const link of links) {
    const list = byProp.get(Number(link.property_id)) || [];
    list.push(owners.find((o) => Number(o.id) === Number(link.owner_id)));
    byProp.set(Number(link.property_id), list.filter(Boolean));
  }
  return { properties, owners, links, tenants, byProp };
}

function planImportFromContext(ctx, { rows, delta }) {
  const usedOwners = [...ctx.owners];
  const planned = [];
  const counts = { insert: 0, update: 0, skip: 0, ownersCreated: 0, ownersLinked: 0, flagged: 0, contactsAdded: 0, contactsUpdated: 0, blanksFilled: 0 };
  let createdTmp = 0;

  for (let i = 0; i < rows.length; i++) {
    const mapped = mapRow(rows[i], i + 2); // header is line 1
    if (mapped.action === 'skip') {
      counts.skip += 1;
      planned.push(mapped);
      continue;
    }
    const existing = findExistingProperty(ctx.properties, mapped.parsed);
    const row = { ...mapped, existingId: existing ? Number(existing.id) : null, fillProperty: [], ownerPlans: [] };
    if (delta) {
      if (!existing || !isFromThisImport(existing)) {
        row.action = 'skip';
        row.reason = existing ? ('existing property #' + existing.id + ' is not a record from this import') : 'address not found among the Pinehurst import records';
        counts.skip += 1;
        planned.push(row);
        continue;
      }
    }
    if (existing) {
      const { filled } = fillBlanks(existing, row.property, PROP_FILL);
      // notes / tenancy / rba / status are never overwritten; notes stay as they are on existing records
      row.fillProperty = filled;
      counts.blanksFilled += filled.length;
      row.reason = filled.length ? ('fill blanks on property #' + existing.id + ': ' + filled.join(', ')) : ('existing property #' + existing.id + ', nothing to fill on the property');
    } else {
      row.action = 'insert';
      row.reason = 'new property';
      counts.insert += 1;
    }

    const already = existing ? (ctx.byProp.get(Number(existing.id)) || []).slice() : [];
    const namedFromFile = !!(row.raw && (String(row.raw.contact1_name || '').trim() || String(row.raw.contact2_name || '').trim()));
    if (existing && already.length && !namedFromFile) {
      row.leaveContacts = true;
      if (!row.fillProperty.length) {
        row.action = 'skip';
        row.reason = 'no person in file; contacts left as they are';
        counts.skip += 1;
      } else {
        row.action = 'update';
        row.reason = (row.reason || '') + '; no person in file, contacts left as they are';
        counts.update += 1;
      }
      // Keep the existing people exactly as they are.
      planned.push(row);
      continue;
    }
    if (existing && !row.action) { row.action = 'update'; counts.update += 1; }
    const linkedThisRow = [];
    for (const person of row.people) {
      const phones = [person.phone1, person.phone2, person.phone3, person.phone4, person.phone5].filter(Boolean);
      const onProp = already.filter((o) => o && (o.id == null || already.includes(o)));
      let match = person.name ? already.find((o) => o.name && sameNameLoose(person.name, o.name)) : null;
      if (!match) match = findOwnerMatch(person, [...already, ...linkedThisRow, ...usedOwners]);
      if (!match && person.name) {
        const nameless = already.find((o) => !o.name);
        if (nameless) match = nameless;
      }
      if (!match && !person.name && person.entity) {
        const ek = entityKey(person.entity);
        match = already.find((o) => entityKey(o.entity) === ek) || usedOwners.find((o) => !o.name && entityKey(o.entity) === ek);
      }
      const currentCount = already.length;
      if (!match && currentCount >= 2) {
        row.skippedThird = (row.skippedThird || []);
        row.skippedThird.push(person.name || person.entity);
        if (!row.reason) row.reason = '';
        row.reason = (row.reason ? row.reason + '; ' : '') + 'already has two people; did not add ' + (person.name || person.entity);
        continue;
      }
      const isTemp = match && String(match.id).startsWith('new-');
      const isNumeric = match && Number.isFinite(Number(match.id));
      if (match && existing && isNumeric && already.some((o) => Number(o.id) === Number(match.id))) {
        const mergedPhones = mergePhones(match, phones);
        const { filled } = fillBlanks({ ...match, ...mergedPhones.next }, person, OWNER_FILL.filter((k) => !/^phone/.test(k) && k !== 'notes'));
        const noteMerge = mergeOwnerNotes(match.notes, person.notes);
        const allFilled = [...new Set(mergedPhones.filled.concat(filled))];
        if (noteMerge.changed) allFilled.push('notes');
        const fields = { ...person, notes: noteMerge.notes };
        const promoted = !match.name && !!person.name;
        row.ownerPlans.push({ action: 'fill', existingId: Number(match.id), name: match.name || person.name, entity: match.entity || person.entity, filled: allFilled, fields, phones, flagDeceased: !!(person.age && /deceased/i.test(person.age) && !(match.age && String(match.age).trim())), contactResult: promoted || allFilled.includes('name') ? 'added' : (allFilled.length ? 'updated' : 'none') });
        if (promoted || allFilled.includes('name')) {
          counts.contactsAdded += 1;
          if (allFilled.length) counts.blanksFilled += allFilled.length;
        } else if (allFilled.length) { counts.contactsUpdated += 1; counts.blanksFilled += allFilled.length; }
        counts.ownersLinked += 1;
        linkedThisRow.push({ ...match, ...person, name: match.name || person.name, id: match.id });
        const idx = already.findIndex((o) => Number(o.id) === Number(match.id));
        if (idx >= 0) already[idx] = { ...already[idx], ...person, name: match.name || person.name, id: match.id };
        if (person.age && /deceased/i.test(person.age) && !(match.age && String(match.age).trim())) counts.flagged += 1;
      } else if (match && isTemp) {
        row.ownerPlans.push({ action: 'link', tempId: match.id, name: match.name || person.name, entity: match.entity || person.entity, fields: person, phones, flagDeceased: false });
        linkedThisRow.push({ ...match, ...person, id: match.id });
        already.push({ ...match, ...person, id: match.id });
      } else if (match && isNumeric) {
        const mergedPhones = mergePhones(match, phones);
        const { filled } = fillBlanks({ ...match, ...mergedPhones.next }, person, OWNER_FILL.filter((k) => !/^phone/.test(k) && k !== 'notes'));
        const noteMerge = mergeOwnerNotes(match.notes, person.notes);
        const allFilled = [...new Set(mergedPhones.filled.concat(filled))];
        if (noteMerge.changed) allFilled.push('notes');
        const fields = { ...person, notes: noteMerge.notes };
        row.ownerPlans.push({ action: 'link', existingId: Number(match.id), name: match.name || person.name, entity: match.entity || person.entity, filled: allFilled, fields, phones, flagDeceased: !!(person.age && /deceased/i.test(person.age) && !(match.age && String(match.age).trim())), contactResult: 'added' });
        counts.ownersLinked += 1;
        counts.contactsAdded += 1;
        if (allFilled.length) counts.blanksFilled += allFilled.length;
        linkedThisRow.push({ ...match, ...person, name: match.name || person.name, id: match.id });
        already.push({ ...match, ...person, name: match.name || person.name, id: match.id });
        if (person.age && /deceased/i.test(person.age) && !(match.age && String(match.age).trim())) counts.flagged += 1;
      } else {
        createdTmp += 1;
        const tmpId = 'new-' + createdTmp;
        const created = { ...person, id: tmpId };
        row.ownerPlans.push({
          action: 'create',
          tempId: tmpId,
          name: person.name,
          entity: person.entity,
          age: person.age,
          mailing_address: person.mailing_address,
          notes: person.notes,
          phones: [person.phone1, person.phone2, person.phone3, person.phone4, person.phone5].filter(Boolean),
          flagDeceased: !!(person.age && /deceased/i.test(person.age)),
          fields: person,
        });
        counts.ownersCreated += 1;
        counts.contactsAdded += 1;
        row.ownerPlans[row.ownerPlans.length - 1].contactResult = 'added';
        if (person.age && /deceased/i.test(person.age)) counts.flagged += 1;
        usedOwners.push(created);
        linkedThisRow.push(created);
        already.push(created);
      }
    }
    if (row.thirdParty && existing) {
      row.agentPhonesKeptOff = true;
    }
    if (row.thirdParty && !row.people.some((p) => p.notes)) {
      row.agentPhonesKeptOff = true;
    }
    planned.push(row);
  }

  counts.flaggedOwner = planned.find((r) => r.flagDeceased && r.people.some((p) => /almony/i.test(p.name || '')));
  return { rows: planned, counts };
}

async function planImport(db, { rows, delta }) {
  const ctx = await loadContext(db);
  return planImportFromContext(ctx, { rows, delta });
}

async function applyImport(db, plan) {
  const result = {
    inserted: 0, updated: 0, skipped: 0, failed: 0,
    ownersCreated: 0, ownersLinked: 0, ownersFilled: 0,
    contactsAdded: (plan.counts && plan.counts.contactsAdded) || 0,
    contactsUpdated: (plan.counts && plan.counts.contactsUpdated) || 0,
    blanksFilled: (plan.counts && plan.counts.blanksFilled) || 0,
    skippedRows: (plan.rows || []).filter((r) => r.action === 'skip').map((r) => ({ line: r.line, address: (r.property && r.property.address) || (r.raw && r.raw.address) || '', reason: r.reason })),
    ids: [], flaggedOwnerId: null, flaggedOwnerName: null,
  };
  const tempToId = new Map();
  const run = async (t) => {
    const tenantsByName = new Map((await t.query('SELECT id, name FROM tenants')).map((x) => [String(x.name).toLowerCase(), x]));
    async function ensureTenant(name) {
      if (!name) return null;
      const key = name.toLowerCase();
      if (tenantsByName.has(key)) return tenantsByName.get(key).id;
      const [row] = await t.query('INSERT INTO tenants (name) VALUES ($1) ON CONFLICT (name) DO UPDATE SET name=EXCLUDED.name RETURNING id, name', [name]);
      tenantsByName.set(String(row.name).toLowerCase(), row);
      return row.id;
    }
    async function upsertOwner(op) {
      if (op.action === 'create' && !tempToId.has(op.tempId)) {
        const f = op.fields || {};
        const [o] = await t.query(
          `INSERT INTO owners (name, entity, age, age_source, phone1, phone2, phone3, phone4, phone5, mailing_address, notes)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING id`,
          [f.name || null, f.entity || null, f.age || null, f.age_source || null, f.phone1 || null, f.phone2 || null, f.phone3 || null, f.phone4 || null, f.phone5 || null, f.mailing_address || null, f.notes || null]
        );
        tempToId.set(op.tempId, o.id);
        result.ownersCreated += 1;
        if (op.flagDeceased) { result.flaggedOwnerId = o.id; result.flaggedOwnerName = f.name; }
        return o.id;
      }
      if (op.action === 'create') return tempToId.get(op.tempId);
      if (op.tempId && tempToId.has(op.tempId)) return tempToId.get(op.tempId);
      const id = op.existingId;
      if (op.action === 'fill' || op.action === 'link') {
        const [cur] = await t.query('SELECT * FROM owners WHERE id=$1', [id]);
        if (cur) {
          const incoming = op.fields || { name: op.name, entity: op.entity };
          const mergedPhones = mergePhones(cur, op.phones || [incoming.phone1, incoming.phone2, incoming.phone3, incoming.phone4, incoming.phone5].filter(Boolean));
          const { next, filled } = fillBlanks({ ...cur, ...mergedPhones.next }, incoming, OWNER_FILL.filter((k) => !/^phone/.test(k) && k !== 'notes'));
          const noteMerge = mergeOwnerNotes(cur.notes, incoming.notes);
          next.notes = noteMerge.notes;
          const allFilled = [...new Set(mergedPhones.filled.concat(filled))];
          if (noteMerge.changed) allFilled.push('notes');
          if (allFilled.length) {
            await t.query(
              `UPDATE owners SET name=COALESCE($2,name), entity=COALESCE($3,entity), age=COALESCE($4,age), age_source=COALESCE($5,age_source),
               phone1=$6, phone2=$7, phone3=$8, phone4=$9, phone5=$10, mailing_address=COALESCE($11,mailing_address), notes=COALESCE($12,notes), updated_at=now()
               WHERE id=$1`,
              [id, next.name, next.entity, next.age, next.age_source, next.phone1, next.phone2, next.phone3, next.phone4, next.phone5, next.mailing_address, next.notes]
            );
            result.ownersFilled += 1;
          }
          if (op.flagDeceased && (!cur.age || !String(cur.age).trim())) {
            await t.query('UPDATE owners SET age=$2, age_source=COALESCE(age_source,$3), updated_at=now() WHERE id=$1', [id, DECEASED_FLAG, 'FOREWARN']);
            result.flaggedOwnerId = id;
            result.flaggedOwnerName = cur.name || op.name;
          }
        }
      }
      return id;
    }
    async function linkOwner(propertyId, ownerId) {
      if (!propertyId || !ownerId) return;
      await t.query('INSERT INTO property_owners (property_id, owner_id) VALUES ($1,$2) ON CONFLICT DO NOTHING', [propertyId, ownerId]);
    }

    for (const row of plan.rows) {
      try {
        if (row.action === 'skip') { result.skipped += 1; continue; }
        let propertyId = row.existingId;
        if (row.action === 'insert') {
          const p = row.property;
          const [ins] = await t.query(
            `INSERT INTO properties (address, city, state, zip, notes, sale_date, price, source, status)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'New') RETURNING id`,
            [p.address, p.city, p.state, p.zip, p.notes, p.sale_date, p.price, p.source]
          );
          propertyId = ins.id;
          result.inserted += 1;
          result.ids.push(propertyId);
          if (p.notes) {
            const tid = await ensureTenant(p.notes);
            if (tid) await t.query('INSERT INTO property_tenants (property_id, tenant_id) VALUES ($1,$2) ON CONFLICT DO NOTHING', [propertyId, tid]);
          }
        } else if (row.action === 'update') {
          if (row.fillProperty && row.fillProperty.length) {
            const [cur] = await t.query('SELECT * FROM properties WHERE id=$1', [propertyId]);
            const { next } = fillBlanks(cur, row.property, PROP_FILL);
            await t.query(
              `UPDATE properties SET city=COALESCE(city,$2), state=COALESCE(state,$3), zip=COALESCE(zip,$4),
               sale_date=COALESCE(sale_date,$5), price=COALESCE(price,$6), source=COALESCE(source,$7), updated_at=now() WHERE id=$1`,
              [propertyId, next.city, next.state, next.zip, next.sale_date, next.price, next.source]
            );
          }
          result.updated += 1;
        }
        for (const op of row.ownerPlans || []) {
          if (op.action === 'link' && op.existingId) result.ownersLinked += 1;
          const ownerId = await upsertOwner(op);
          await linkOwner(propertyId, ownerId);
        }
      } catch (err) {
        result.failed += 1;
        result.lastError = err.message;
      }
    }
  };
  if (typeof db.tx === 'function') await db.tx(run);
  else await run(db);
  People.invalidate();
  return result;
}

module.exports = {
  parseCsv, parseAddressLine, parseOwnerOfRecord, combineContacts, extractPhones, extractPhonesFor, splitAges,
  tenantNotes, sameImportPerson, sameNameLoose, coreName, firstLastName, givenFirst, isoDate, mapRow, findExistingProperty, fillBlanks,
  mergePhones, mergeOwnerNotes, extractMatchMarkings, sourceMarkingBlock, findOwnerMatch, entityKey, planImport, planImportFromContext, applyImport, isFromThisImport, DECEASED_FLAG, AGENT_NOTE_PREFIX,
};
