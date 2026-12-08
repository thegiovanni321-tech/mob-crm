// Analyst lease-comp import: preview, then insert new lease comps or fill blank fields on existing ones.
// Never overwrites a filled value, never creates properties or owners, never marks records verified.
// Dedupes on normalized address + suite + city + state. Rows that are really sale comps (rent derived
// from NOI) are skipped unless they already exist as a lease (in which case blanks may be filled).
const { parse } = require('csv-parse/sync');
const C = require('./comps-core');

const SOURCE_PREFIX = 'Analyst lease research 2026-11-19';
const FILL_FIELDS = [
  'zip', 'tenant', 'sf_leased', 'rent_psf', 'lease_type', 'term_months', 'start_date',
  'expiration_date', 'escalations', 'listing_url', 'listing_source', 'listed_at', 'for_sale', 'property_id',
];
const INSERT_COLS = [
  'property_id', 'tenant_id', 'address', 'city', 'state', 'zip', 'tenant', 'sf_leased', 'rent_psf',
  'lease_type', 'term_months', 'start_date', 'escalations', 'source', 'source_key', 'verified', 'notes',
  'norm_addr', 'expiration_date', 'for_sale', 'listing_url', 'listing_source', 'listed_at',
];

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
  const m = s.match(/^(\d{1,2})[\/\-.](\d{1,2})[\/\-.](\d{2,4})$/);
  if (!m) return null;
  let year = Number(m[3]);
  if (year < 100) year += 2000;
  const iso = `${year}-${String(m[1]).padStart(2, '0')}-${String(m[2]).padStart(2, '0')}`;
  return /^\d{4}-\d{2}-\d{2}$/.test(iso) ? iso : null;
}
function stateOf(v) {
  const s = String(v || '').trim().toUpperCase().replace(/\./g, '');
  if (/^[A-Z]{2}$/.test(s)) return s;
  return null;
}
function sourceLabel(rawSource) {
  return `${SOURCE_PREFIX} (${text(rawSource) || 'unspecified'})`;
}
function isSaleCompSource(rawSource) {
  // Only the row's source label, not notes (notes may mention a nearby sale comp).
  return /sale\s*comp/i.test(String(rawSource || ''));
}
function yesFlag(v) {
  const s = String(v || '').trim().toLowerCase();
  return s === 'yes' || s === 'y' || s === 'true' || s === '1';
}
function isAsking(v) {
  return /^ask/i.test(String(v || '').trim());
}
function mapLeaseType(v) {
  const s = text(v);
  if (!s) return null;
  const u = s.toUpperCase();
  if (u === 'NNN' || /triple\s*net|absolute\s*nnn/i.test(s)) return 'NNN';
  if (u === 'FS' || /full\s*service/i.test(s)) return 'Full Service';
  if (u === 'MG' || /modified\s*gross/i.test(s)) return 'Modified Gross';
  if (u === 'NN' || u === 'N' || /^net$/i.test(s)) return u === 'N' ? 'N' : (u === 'NN' || /^net$/i.test(s) ? 'NN' : s);
  return s;
}
function parseTermMonths(term) {
  const s = text(term);
  if (!s) return null;
  let m = s.match(/^(\d+(?:\.\d+)?)\s*years?\b/i);
  if (m) return Math.round(Number(m[1]) * 12);
  m = s.match(/^(\d+)\s*(?:months?|mos?\.?)\b/i);
  if (m) return Number(m[1]);
  return null;
}
function escalationsFromTerm(term) {
  const s = text(term);
  if (!s) return null;
  if (/10%\s*increases every 5 years/i.test(s) || /10%\s*bumps every 5 years/i.test(s)) return '10% increases every 5 years';
  return null;
}
function leaseDedupeKey(address, city, state) {
  const st = stateOf(state) || '';
  return C.fullAddr(address) + '|' + C.normCity(city) + '|' + st;
}
function sourceKeyFor(rec) {
  return 'analyst-lease:2026-11-19:' + leaseDedupeKey(rec.address, rec.city, rec.state);
}
function isBlank(v) {
  return v == null || v === '';
}
function conflictNote(address, notes) {
  const blob = `${address || ''} ${notes || ''}`;
  if (/bascom\s*norris/i.test(address || '')) return 'CONFLICT: $27 MLS vs $21.99 Crexi';
  if (/21\.99/.test(blob) && /mls/i.test(blob) && /(\$27\b|\b27\.00\b)/.test(blob) && /crexi/i.test(blob)) {
    return 'CONFLICT: $27 MLS vs $21.99 Crexi';
  }
  return null;
}
function askingLabel(v) {
  const s = text(v);
  if (!s) return null;
  if (isAsking(s)) return 'ASKING';
  return s.toUpperCase();
}
function composeNotes(row) {
  const parts = [];
  const asking = askingLabel(row.asking_vs_executed);
  if (asking) parts.push(asking);
  if (row.source_url) parts.push('Listing URL: ' + text(row.source_url));
  const conflict = conflictNote(row.address, row.notes);
  if (conflict) parts.push(conflict);
  if (text(row.term)) parts.push('Term: ' + text(row.term));
  if (text(row.notes)) parts.push(text(row.notes));
  return parts.join(' | ') || null;
}
function incomingRecord(row) {
  const address = text(row.address);
  const city = text(row.city);
  const state = stateOf(row.state) || text(row.state);
  const asking = text(row.asking_vs_executed);
  const dt = isoDate(row.listing_or_lease_date || row.start_date || row.lease_date);
  const rec = {
    address,
    city,
    state,
    zip: text(row.zip),
    tenant: text(row.tenant),
    sf_leased: num(row.sf || row.sf_leased),
    rent_psf: num(row.rent_psf),
    lease_type: mapLeaseType(row.lease_type),
    term_months: parseTermMonths(row.term),
    term_raw: text(row.term),
    start_date: asking && isAsking(asking) ? null : dt,
    listed_at: asking && isAsking(asking) ? dt : null,
    escalations: escalationsFromTerm(row.term),
    listing_url: text(row.source_url || row.listing_url),
    listing_source: text(row.source),
    for_sale: yesFlag(row.for_sale) ? true : null,
    asking_vs_executed: asking,
    source_raw: text(row.source),
    source: sourceLabel(row.source),
    notes: composeNotes(row),
    raw_notes: text(row.notes),
    verified: false,
    norm_addr: address ? C.normAddr(address) : '',
    key: address ? leaseDedupeKey(address, city, state) : '',
  };
  rec.source_key = rec.key ? sourceKeyFor(rec) : null;
  return rec;
}

function indexLeases(leases) {
  const byKey = new Map();
  for (const lc of leases || []) {
    if (!lc.address) continue;
    const key = leaseDedupeKey(lc.address, lc.city, lc.state);
    if (!byKey.has(key)) byKey.set(key, []);
    byKey.get(key).push(lc);
  }
  return byKey;
}

function vacantFields(existing, rec) {
  const fills = {};
  for (const field of FILL_FIELDS) {
    if (field === 'for_sale') {
      if (rec.for_sale === true && isBlank(existing.for_sale)) fills.for_sale = true;
      continue;
    }
    const val = rec[field];
    if (val == null || val === '') continue;
    if (isBlank(existing[field])) fills[field] = val;
  }
  return fills;
}

async function planImport(db, { rows } = {}) {
  const leases = await db.query('SELECT * FROM lease_comps');
  const byKey = indexLeases(leases);
  const props = await C.propertyIndex(db);
  const tenants = await C.tenantIndex(db);
  const counts = { insert: 0, update: 0, skip: 0 };
  const planned = [];

  (rows || []).forEach((row, i) => {
    const line = i + 2;
    const rec = incomingRecord(row);
    if (!rec.address || !rec.key) {
      counts.skip++;
      planned.push({ line, action: 'skip', reason: 'address is missing', address: rec.address || '', rec });
      return;
    }
    const matches = byKey.get(rec.key) || [];
    if (matches.length > 1) {
      counts.skip++;
      planned.push({
        line, action: 'skip', reason: 'multiple existing leases match this address + suite + city; not updating',
        address: rec.address, existingIds: matches.map((m) => m.id), rec,
      });
      return;
    }
    if (matches.length === 1) {
      const existing = matches[0];
      if (isBlank(existing.property_id)) {
        const p = props.match(rec.address, rec.city, rec.state);
        if (p) rec.property_id = p.id;
      }
      const fills = vacantFields(existing, rec);
      const filledKeys = Object.keys(fills);
      if (!filledKeys.length) {
        counts.skip++;
        planned.push({
          line, action: 'skip', reason: 'existing lease with nothing to add',
          address: rec.address, existingId: existing.id, rec,
        });
        return;
      }
      counts.update++;
      planned.push({
        line, action: 'update', address: rec.address, existingId: existing.id,
        fills, filledKeys, rec,
        reason: 'fill blanks on lease #' + existing.id,
      });
      return;
    }
    if (isSaleCompSource(rec.source_raw)) {
      counts.skip++;
      planned.push({
        line, action: 'skip',
        reason: 'sale comp with rent derived from NOI; not inserted as a lease',
        address: rec.address, rec,
      });
      return;
    }
    const p = props.match(rec.address, rec.city, rec.state);
    if (p) rec.property_id = p.id;
    rec.tenant_id = tenants.match(rec.tenant);
    counts.insert++;
    planned.push({
      line, action: 'insert', address: rec.address, propertyId: rec.property_id || null, rec,
    });
  });

  return { sourcePrefix: SOURCE_PREFIX, rows: planned, counts };
}

async function applyImport(db, plan) {
  const result = { inserted: 0, updated: 0, skipped: 0, failed: 0, ids: { inserted: [], updated: [] } };
  await db.tx(async (t) => {
    for (const row of plan.rows) {
      if (row.action === 'skip') { result.skipped++; continue; }
      try {
        if (row.action === 'insert') {
          const rec = row.rec;
          const vals = INSERT_COLS.map((k) => {
            if (k === 'verified') return false;
            if (k === 'for_sale') return rec.for_sale === true ? true : null;
            const v = rec[k];
            return v === undefined || v === '' ? null : v;
          });
          const placeholders = INSERT_COLS.map((_, i) => `$${i + 1}`).join(',');
          const [made] = await t.query(
            `INSERT INTO lease_comps (${INSERT_COLS.join(', ')}) VALUES (${placeholders})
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
          const [cur] = await t.query('SELECT * FROM lease_comps WHERE id=$1', [row.existingId]);
          if (!cur) { result.failed++; row.reason = 'existing lease disappeared'; continue; }
          const sets = [];
          const vals = [];
          for (const [k, v] of Object.entries(row.fills || {})) {
            if (!FILL_FIELDS.includes(k)) continue;
            if (!isBlank(cur[k])) continue;
            sets.push(`${k}=$${sets.length + 2}`);
            vals.push(v);
          }
          if (!sets.length) { result.skipped++; continue; }
          sets.push('updated_at=now()');
          await t.query(`UPDATE lease_comps SET ${sets.join(', ')} WHERE id=$1`, [row.existingId, ...vals]);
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
  SOURCE_PREFIX,
  sourceLabel,
  parseCsv,
  incomingRecord,
  leaseDedupeKey,
  isSaleCompSource,
  mapLeaseType,
  parseTermMonths,
  composeNotes,
  planImport,
  applyImport,
  vacantFields,
};
