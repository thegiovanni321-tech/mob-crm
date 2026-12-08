// Crexi property-records import: preview, then insert new sale comps or fill blank fields on existing ones.
// Never overwrites a filled value, never creates properties or owners, never marks records verified.
const { parse } = require('csv-parse/sync');
const C = require('./comps-core');

const SOURCE_LABEL = 'Crexi property records 2026-11-19';
const DATE_TOLERANCE_DAYS = 62;
const PRICE_ABS_TOLERANCE = 100;
const UNMAPPED_NOTE_FIELDS = [
  ['property_name', 'property_name'],
  ['apn', 'APN'],
  ['county', 'county'],
  ['lease_commencement', 'lease_commencement'],
  ['lease_term_years', 'lease_term_years'],
  ['lease_options', 'lease_options'],
  ['lease_rate_psf', 'lease_rate_psf'],
  ['price_per_sf', 'price_per_sf'],
];
const FILL_FIELDS = ['zip', 'price', 'rba', 'cap_rate', 'noi', 'year_built', 'acres', 'lease_type', 'lease_expiration', 'listing_url', 'property_id'];

function headerKey(h) {
  return String(h || '').trim().toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '');
}
function parseCsv(text) {
  const raw = String(text || '').replace(/^\uFEFF/, '');
  if (!raw.trim()) return [];
  return parse(raw, { columns: (headers) => headers.map(headerKey), skip_empty_lines: true, relax_column_count: true, trim: true });
}
function num(v) {
  if (v == null || String(v).trim() === '') return null;
  const n = Number(String(v).replace(/[$,%\s]/g, ''));
  return Number.isFinite(n) ? n : null;
}
function capRate(v) {
  const n = num(v);
  if (n == null) return null;
  return Math.abs(n) > 1 ? n / 100 : n;
}
function isoDate(v) {
  const s = String(v || '').trim();
  if (!s) return null;
  if (/^\d{4}-\d{2}-\d{2}/.test(s)) return s.slice(0, 10);
  const m = s.match(/^(\d{1,2})[\/\-.](\d{1,2})[\/\-.](\d{2,4})$/);
  if (!m) return null;
  let year = Number(m[3]);
  if (year < 100) year += 2000;
  const iso = `${year}-${String(m[1]).padStart(2, '0')}-${String(m[2]).padStart(2, '0')}`;
  return /^\d{4}-\d{2}-\d{2}$/.test(iso) ? iso : null;
}
function text(v) {
  const s = String(v == null ? '' : v).replace(/\s+/g, ' ').trim();
  return s || null;
}
function normApn(v) {
  const s = String(v || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  return s || null;
}
function normCity(c) {
  let s = String(c || '').toLowerCase();
  s = s.replace(/\bsaint\b/g, 'st').replace(/\bfort\b/g, 'ft').replace(/\bmount\b/g, 'mt');
  return s.replace(/[^a-z]/g, '');
}
function parseDay(iso) {
  if (!iso || !/^\d{4}-\d{2}-\d{2}$/.test(iso)) return null;
  return new Date(iso + 'T12:00:00Z');
}
function daysBetween(a, b) {
  const da = parseDay(a); const db = parseDay(b);
  if (!da || !db) return null;
  return Math.abs((da - db) / 86400000);
}
function pricesClose(a, b) {
  if (a == null || b == null) return false;
  if (Math.round(a) === Math.round(b)) return true;
  return Math.abs(a - b) <= PRICE_ABS_TOLERANCE;
}
function extractApns(comp) {
  const out = new Set();
  const notes = String(comp.notes || '');
  for (const m of notes.matchAll(/\b(?:parcel|apn|folio)\s*=\s*([A-Za-z0-9\-]+)/gi)) {
    const v = normApn(m[1]); if (v) out.add(v);
  }
  const url = String(comp.listing_url || '');
  const um = url.match(/property-records\/([A-Za-z0-9\-]+)-/i);
  if (um) {
    const v = normApn(um[1]);
    // Crexi URLs often start with APN then city; keep only long token-like APNs (not city names)
    if (v && v.length >= 6) out.add(v);
  }
  return out;
}
function incomingRecord(row, source) {
  const address = text(row.address);
  return {
    address,
    city: text(row.city),
    state: text(row.state) ? String(row.state).trim().toUpperCase() : null,
    zip: text(row.zip),
    sale_date: isoDate(row.sale_date),
    price: num(row.price),
    rba: num(row.rba != null && row.rba !== '' ? row.rba : row.building_sf),
    cap_rate: capRate(row.cap_rate),
    noi: num(row.noi),
    year_built: text(row.year_built),
    acres: num(row.lot_acres != null && row.lot_acres !== '' ? row.lot_acres : row.acres),
    lease_type: text(row.lease_type),
    lease_expiration: isoDate(row.lease_expiration),
    listing_url: text(row.source_url || row.listing_url || row.crexi_url),
    source,
    verified: false,
    norm_addr: C.normAddr(address || ''),
    apn: normApn(row.apn),
    property_name: text(row.property_name),
    county: text(row.county),
    lease_commencement: text(row.lease_commencement) || isoDate(row.lease_commencement),
    lease_term_years: text(row.lease_term_years),
    lease_options: text(row.lease_options),
    lease_rate_psf: text(row.lease_rate_psf) || (num(row.lease_rate_psf) != null ? String(num(row.lease_rate_psf)) : null),
    price_per_sf: text(row.price_per_sf) || (num(row.price_per_sf) != null ? String(num(row.price_per_sf)) : null),
    raw: row,
  };
}
function fileKey(rec) {
  const city = normCity(rec.city);
  const st = rec.state || '';
  const dt = rec.sale_date || '';
  if (rec.norm_addr) return `addr:${rec.norm_addr}|${city}|${st}|${dt}`;
  if (rec.apn) return `apn:${rec.apn}|${city}|${dt}`;
  return `name:${(rec.property_name || '').toLowerCase()}|${city}|${st}|${dt}|${rec.price == null ? '' : rec.price}`;
}
function mergeIncoming(a, b) {
  const out = { ...a };
  for (const k of Object.keys(b)) {
    if (k === 'raw') continue;
    if (out[k] == null || out[k] === '') out[k] = b[k];
  }
  return out;
}
function notesBlock(rec) {
  const lines = [SOURCE_LABEL];
  for (const [key, label] of UNMAPPED_NOTE_FIELDS) {
    if (rec[key]) lines.push(`${label}: ${rec[key]}`);
  }
  if (rec.listing_url) lines.push(`source_url: ${rec.listing_url}`);
  if (rec.sale_date) lines.push(`crexi_sale_date: ${rec.sale_date}`);
  return lines.join('\n');
}
function appendNotes(existing, rec, keptDiffs) {
  const parts = [];
  const block = notesBlock(rec);
  if (block && !(existing || '').includes(SOURCE_LABEL) && !(rec.listing_url && (existing || '').includes(rec.listing_url))) {
    parts.push(block);
  } else if (block) {
    // Add only lines not already present
    const fresh = block.split('\n').filter((line) => line && !(existing || '').includes(line));
    if (fresh.length) parts.push(fresh.join('\n'));
  }
  if (keptDiffs && keptDiffs.length) parts.push(keptDiffs.join('\n'));
  if (!parts.length) return existing || null;
  return existing ? `${existing}\n\n${parts.join('\n')}` : parts.join('\n');
}
function isBlank(v) {
  return v == null || v === '';
}
function displayAddress(rec) {
  if (rec.address) return rec.address;
  const bits = [rec.property_name, rec.apn ? `APN ${rec.apn}` : null].filter(Boolean);
  return bits.join(' · ') || null;
}
function sourceKeyFor(rec) {
  const addr = rec.norm_addr || `noaddr:${rec.apn || rec.property_name || 'unknown'}`;
  const price = rec.price == null ? '' : String(Math.round(rec.price));
  return `crexi-pr:2026-11-19:${addr}|${rec.state || ''}|${rec.sale_date || ''}|${price}`;
}
function vacantFields(existing, rec) {
  const fills = {};
  const kept = [];
  for (const k of FILL_FIELDS) {
    if (k === 'property_id') continue;
    const incoming = rec[k];
    if (isBlank(incoming)) continue;
    const cur = existing[k];
    if (isBlank(cur)) fills[k] = incoming;
    else if (k === 'listing_url' && String(cur) !== String(incoming) && !(existing.notes || '').includes(incoming)) {
      kept.push(`Crexi listing_url=${incoming} (existing URL kept)`);
    } else if (k !== 'listing_url' && k !== 'zip' && String(cur) !== String(incoming)) {
      const a = num(cur); const b = num(incoming);
      const sameNum = a != null && b != null && Math.abs(a - b) < 1e-9;
      if (!sameNum) kept.push(`Crexi ${k}=${incoming} (existing ${cur} kept)`);
    }
  }
  return { fills, kept };
}

function indexExisting(comps) {
  const exact = new Map();
  const byAddr = new Map();
  const byApn = new Map();
  const add = (map, key, c) => {
    if (!map.has(key)) map.set(key, []);
    map.get(key).push(c);
  };
  for (const c of comps) {
    const na = c.norm_addr || C.normAddr(c.address || '');
    const city = normCity(c.city);
    const st = (c.state || '').toUpperCase();
    const dt = c.sale_date ? String(c.sale_date).slice(0, 10) : null;
    add(exact, `${na}|${city}|${st}|${dt || ''}`, c);
    add(byAddr, `${na}|${city}|${st}`, c);
    for (const apn of extractApns(c)) add(byApn, `${apn}|${city}|${dt || ''}`, c);
  }
  return { exact, byAddr, byApn };
}

function uniqueComps(list) {
  const seen = new Map();
  for (const c of list || []) {
    if (!seen.has(c.id)) seen.set(c.id, c);
  }
  return [...seen.values()];
}

function matchExisting(rec, idx) {
  const city = normCity(rec.city);
  const st = rec.state || '';
  const dt = rec.sale_date || '';
  if (!rec.norm_addr) {
    if (!rec.apn) return { matches: [], reason: 'blank address and no APN' };
    return { matches: uniqueComps(idx.byApn.get(`${rec.apn}|${city}|${dt}`) || []), reason: 'apn+city+date' };
  }
  const exact = uniqueComps(idx.exact.get(`${rec.norm_addr}|${city}|${st}|${dt}`) || []);
  if (exact.length) return { matches: exact, reason: 'address+city+state+date' };
  const nearby = [];
  for (const c of idx.byAddr.get(`${rec.norm_addr}|${city}|${st}`) || []) {
    const cds = c.sale_date ? String(c.sale_date).slice(0, 10) : null;
    const diff = daysBetween(dt, cds);
    if (diff != null && diff <= DATE_TOLERANCE_DAYS && pricesClose(rec.price, num(c.price))) nearby.push(c);
  }
  return { matches: uniqueComps(nearby), reason: nearby.length ? 'address+price date-tolerance' : 'none' };
}

async function planImport(db, { rows, source = SOURCE_LABEL } = {}) {
  const comps = await db.query('SELECT * FROM sale_comps');
  const idx = indexExisting(comps);
  const props = await C.propertyIndex(db);
  const grouped = new Map();
  const planRows = [];
  (rows || []).forEach((row, i) => {
    const line = i + 2;
    const rec = incomingRecord(row, source);
    if (!rec.sale_date) {
      planRows.push({ line, action: 'skip', reason: 'sale date is missing or not a date', address: rec.address || rec.property_name || '', rec });
      return;
    }
    const key = fileKey(rec);
    if (!grouped.has(key)) grouped.set(key, { line, rec, lines: [line] });
    else {
      const g = grouped.get(key);
      g.rec = mergeIncoming(g.rec, rec);
      g.lines.push(line);
    }
  });

  const counts = { insert: 0, update: 0, skip: 0, ambiguous: 0, failed: 0 };
  const fieldFills = {};
  for (const g of grouped.values()) {
    const rec = g.rec;
    rec.address = displayAddress(rec);
    rec.norm_addr = C.normAddr(rec.address && rec.raw && text(rec.raw.address) ? rec.raw.address : (text(rec.raw && rec.raw.address) || ''));
    // Keep a true street norm_addr only when the CSV had a street address; otherwise leave blank so we don't key off the property name.
    const street = text(rec.raw && rec.raw.address);
    rec.norm_addr = street ? C.normAddr(street) : '';
    rec.address = street || displayAddress(rec);
    const found = matchExisting(rec, idx);
    if (found.matches.length > 1) {
      counts.ambiguous++;
      planRows.push({
        line: g.line, action: 'ambiguous', reason: 'multiple existing comps match; not updating', address: rec.address || '',
        existingIds: found.matches.map((c) => c.id), rec, lines: g.lines, matchHow: found.reason,
      });
      continue;
    }
    if (found.matches.length === 1) {
      const existing = found.matches[0];
      const { fills, kept } = vacantFields(existing, rec);
      if (isBlank(existing.property_id) && street) {
        const p = props.match(street, rec.city, rec.state);
        if (p) fills.property_id = p.id;
      }
      const notes = appendNotes(existing.notes, rec, kept);
      const notesChanged = (notes || '') !== (existing.notes || '');
      const filledKeys = Object.keys(fills);
      if (!filledKeys.length && !notesChanged) {
        counts.skip++;
        planRows.push({
          line: g.line, action: 'skip', reason: 'duplicate with nothing to add', address: rec.address || '',
          existingId: existing.id, rec, lines: g.lines, matchHow: found.reason,
        });
        continue;
      }
      for (const k of filledKeys) fieldFills[k] = (fieldFills[k] || 0) + 1;
      if (notesChanged) fieldFills.notes = (fieldFills.notes || 0) + 1;
      counts.update++;
      planRows.push({
        line: g.line, action: 'update', address: rec.address || existing.address || '',
        existingId: existing.id, fills, notes: notesChanged ? notes : undefined, rec, lines: g.lines,
        matchHow: found.reason, filledKeys, notesChanged,
      });
      continue;
    }
    // insert
    if (street) {
      const p = props.match(street, rec.city, rec.state);
      if (p) rec.property_id = p.id;
    }
    rec.notes = appendNotes(null, rec, []);
    rec.source_key = sourceKeyFor(rec);
    counts.insert++;
    planRows.push({
      line: g.line, action: 'insert', address: rec.address || '', propertyId: rec.property_id || null,
      rec, lines: g.lines, matchHow: 'new',
    });
  }

  const planned = planRows.slice().sort((a, b) => a.line - b.line);
  return { source, rows: planned, counts, fieldFills, unmapped: UNMAPPED_NOTE_FIELDS.map((x) => x[0]).concat(['county']) };
}

const INSERT_COLS = [
  'property_id', 'address', 'city', 'state', 'zip', 'sale_date', 'price', 'rba', 'cap_rate', 'noi',
  'year_built', 'acres', 'lease_type', 'lease_expiration', 'listing_url', 'source', 'source_key',
  'verified', 'notes', 'norm_addr',
];

async function applyImport(db, plan) {
  const result = { inserted: 0, updated: 0, skipped: 0, failed: 0, ids: { inserted: [], updated: [] } };
  await db.tx(async (t) => {
    for (const row of plan.rows) {
      if (row.action === 'skip' || row.action === 'ambiguous') { result.skipped++; continue; }
      try {
        if (row.action === 'insert') {
          const rec = row.rec;
          const vals = [
            rec.property_id || null, rec.address, rec.city, rec.state, rec.zip, rec.sale_date, rec.price, rec.rba,
            rec.cap_rate, rec.noi, rec.year_built, rec.acres, rec.lease_type, rec.lease_expiration, rec.listing_url,
            rec.source, rec.source_key, false, rec.notes, rec.norm_addr || null,
          ];
          const placeholders = INSERT_COLS.map((_, i) => `$${i + 1}`).join(',');
          const [made] = await t.query(
            `INSERT INTO sale_comps (${INSERT_COLS.join(', ')}) VALUES (${placeholders})
             ON CONFLICT (source_key) DO NOTHING RETURNING id`,
            vals
          );
          if (!made) { result.skipped++; row.reason = 'source_key already imported'; continue; }
          result.inserted++;
          result.ids.inserted.push(made.id);
          row.compId = made.id;
          continue;
        }
        if (row.action === 'update') {
          const [cur] = await t.query('SELECT * FROM sale_comps WHERE id=$1', [row.existingId]);
          if (!cur) { result.failed++; row.reason = 'existing comp disappeared'; continue; }
          const sets = [];
          const vals = [];
          for (const [k, v] of Object.entries(row.fills || {})) {
            if (!isBlank(cur[k])) continue; // never overwrite if a value appeared since preview
            sets.push(`${k}=$${sets.length + 2}`);
            vals.push(v);
          }
          if (row.notesChanged && row.notes !== undefined) {
            sets.push(`notes=$${sets.length + 2}`);
            vals.push(row.notes);
          }
          if (!sets.length) { result.skipped++; continue; }
          sets.push('updated_at=now()');
          await t.query(`UPDATE sale_comps SET ${sets.join(', ')} WHERE id=$1`, [row.existingId, ...vals]);
          result.updated++;
          result.ids.updated.push(row.existingId);
          row.compId = row.existingId;
        }
      } catch (err) {
        result.failed++;
        row.reason = err.message;
      }
    }
  });
  return result;
}

module.exports = {
  SOURCE_LABEL,
  DATE_TOLERANCE_DAYS,
  parseCsv,
  capRate,
  isoDate,
  normCity,
  pricesClose,
  incomingRecord,
  planImport,
  applyImport,
  notesBlock,
  vacantFields,
  matchExisting,
  indexExisting,
  sourceKeyFor,
};
