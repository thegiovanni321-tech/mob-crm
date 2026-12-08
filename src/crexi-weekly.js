// Weekly Crexi feed: preview, then insert unverified sale and lease comps plus OM PDFs.
// Never creates properties or owners. A second upload of the same rows adds nothing.
const { parse } = require('csv-parse/sync');
const C = require('./comps-core');

const SOLD_FIELDS = ['address', 'city', 'state', 'zip', 'sale_price', 'sale_date', 'building_sf', 'price_psf', 'cap_rate', 'noi', 'tenant', 'lease_type', 'lease_term', 'lease_expiration', 'year_built', 'buyer', 'seller', 'listing_broker', 'crexi_url', 'om_filename'];
const LISTING_FIELDS = SOLD_FIELDS.concat(['asking_price', 'asking_rent_psf', 'for_sale', 'listing_type', 'listed_at']);

function headerKey(h) {
  return String(h || '').trim().toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '');
}
function parseCsv(text) {
  const raw = String(text || '').replace(/^\uFEFF/, '');
  if (!raw.trim()) return [];
  const rows = parse(raw, { columns: (headers) => headers.map(headerKey), skip_empty_lines: true, relax_column_count: true, trim: true });
  return rows;
}
function num(v) {
  if (v == null || String(v).trim() === '') return null;
  const n = Number(String(v).replace(/[$,%\s]/g, ''));
  return Number.isFinite(n) ? n : null;
}
function capRate(v) {
  if (v == null || String(v).trim() === '') return null;
  const raw = String(v).trim();
  // Asking-only caps ("ask 7.28%") are not closed caps.
  if (/^ask\b/i.test(raw) && !/^\d/.test(raw)) return null;
  const pct = raw.match(/(\d+(?:\.\d+)?)\s*%/);
  const n = pct ? Number(pct[1]) : num(raw);
  if (n == null || !Number.isFinite(n)) return null;
  return Math.abs(n) > 1 ? n / 100 : n;
}
function isoDate(v) {
  const s = String(v || '').trim();
  if (!s) return null;
  if (/^\d{4}-\d{2}-\d{2}/.test(s)) return s.slice(0, 10);
  const m = s.match(/^(\d{1,2})[\/\-.](\d{1,2})[\/\-.](\d{2,4})$/);
  if (m) {
    let year = Number(m[3]);
    if (year < 100) year += 2000;
    const month = String(m[1]).padStart(2, '0');
    const day = String(m[2]).padStart(2, '0');
    const iso = `${year}-${month}-${day}`;
    return /^\d{4}-\d{2}-\d{2}$/.test(iso) ? iso : null;
  }
  const named = s.match(/^(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\s+(\d{1,2}),?\s+(\d{4})$/i);
  if (named) {
    const months = { jan: '01', feb: '02', mar: '03', apr: '04', may: '05', jun: '06', jul: '07', aug: '08', sep: '09', oct: '10', nov: '11', dec: '12' };
    const iso = named[3] + '-' + months[named[1].slice(0, 3).toLowerCase()] + '-' + String(named[2]).padStart(2, '0');
    return /^\d{4}-\d{2}-\d{2}$/.test(iso) ? iso : null;
  }
  return null;
}
function termMonths(v) {
  const s = String(v || '').trim().toLowerCase();
  if (!s) return null;
  const n = Number(s.replace(/[^0-9.]/g, ''));
  if (!Number.isFinite(n)) return null;
  if (/year|\byr\b/.test(s)) return Math.round(n * 12);
  if (/month|\bmo\b/.test(s)) return Math.round(n);
  return n <= 40 ? Math.round(n * 12) : Math.round(n);
}
function forSaleFlag(v) {
  const s = String(v || '').trim().toLowerCase();
  if (!s) return null;
  if (['y', 'yes', 'true', '1', 'for sale'].includes(s)) return true;
  if (['n', 'no', 'false', '0'].includes(s)) return false;
  return null;
}
function fileKey(name) {
  return String(name || '').trim().toLowerCase().split(/[/\\]/).pop();
}
function sourceLabel(week) {
  return 'Crexi weekly ' + (isoDate(week) || new Date().toISOString().slice(0, 10));
}
function saleRecord(row, source) {
  const tenant = row.tenant || null;
  return {
    address: row.address,
    city: row.city || null,
    state: row.state ? String(row.state).trim().toUpperCase() : null,
    zip: row.zip || null,
    sale_date: isoDate(row.sale_date),
    price: num(row.sale_price != null && row.sale_price !== '' ? row.sale_price : row.price),
    rba: num(row.building_sf),
    cap_rate: capRate(row.cap_rate),
    noi: num(row.noi),
    tenant: tenant || null,
    tenants: tenant || null,
    lease_type: row.lease_type || null,
    lease_expiration: isoDate(row.lease_expiration),
    year_built: row.year_built || null,
    buyer: row.buyer || null,
    seller: row.seller || null,
    listing_broker: row.listing_broker || null,
    listing_url: row.crexi_url || row.listing_url || null,
    source,
    verified: false,
    norm_addr: C.normAddr(row.address),
  };
}
function listingRecord(row, source) {
  const tenant = row.tenant || null;
  const notes = row.listing_type ? 'Listing type: ' + row.listing_type : null;
  return {
    address: row.address,
    city: row.city || null,
    state: row.state ? String(row.state).trim().toUpperCase() : null,
    zip: row.zip || null,
    tenant: tenant || null,
    sf_leased: num(row.building_sf),
    rent_psf: num(row.asking_rent_psf != null && row.asking_rent_psf !== '' ? row.asking_rent_psf : row.rent_psf),
    lease_type: row.lease_type || null,
    term_months: termMonths(row.lease_term),
    expiration_date: isoDate(row.lease_expiration),
    asking_price: num(row.asking_price != null && row.asking_price !== '' ? row.asking_price : row.sale_price),
    for_sale: forSaleFlag(row.for_sale),
    listing_url: row.crexi_url || row.listing_url || null,
    listing_source: source,
    listed_at: isoDate(row.listed_at),
    year_built: row.year_built || null,
    notes,
    source,
    verified: false,
    norm_addr: C.normAddr(row.address),
  };
}
function classifySold(row) {
  if (!String(row.address || '').trim()) return { action: 'skip', reason: 'address is blank' };
  const rec = saleRecord(row, '');
  if (!rec.sale_date) return { action: 'skip', reason: 'sale date is missing or not a date' };
  if (!rec.norm_addr) return { action: 'skip', reason: 'address could not be normalized' };
  return { action: 'insert', record: rec };
}
function classifyListing(row) {
  if (!String(row.address || '').trim()) return { action: 'skip', reason: 'address is blank' };
  const rec = listingRecord(row, '');
  if (!rec.norm_addr) return { action: 'skip', reason: 'address could not be normalized' };
  return { action: 'insert', record: rec };
}

const SALE_FILL = ['city', 'state', 'zip', 'price', 'rba', 'cap_rate', 'noi', 'tenant', 'tenants', 'lease_type', 'lease_expiration', 'year_built', 'buyer', 'seller', 'listing_broker', 'listing_url', 'property_id'];
const LEASE_FILL = ['city', 'state', 'zip', 'tenant', 'sf_leased', 'rent_psf', 'lease_type', 'term_months', 'expiration_date', 'asking_price', 'for_sale', 'listing_url', 'listed_at', 'notes', 'property_id'];

function emptyVal(v) {
  return v == null || (typeof v !== 'boolean' && String(v).trim() === '');
}
function fillBlanks(existing, incoming, keys) {
  const filled = [];
  const next = { ...existing };
  for (const key of keys) {
    if (emptyVal(existing[key]) && !emptyVal(incoming[key])) {
      next[key] = incoming[key];
      filled.push(key);
    }
  }
  return { next, filled };
}

async function findExistingSale(db, rec) {
  const rows = await db.query('SELECT * FROM sale_comps WHERE norm_addr=$1 AND sale_date IS NOT DISTINCT FROM $2::date', [rec.norm_addr, rec.sale_date]);
  if (!rows.length) return null;
  if (rows.length === 1) return rows[0];
  return { _ambiguous: true };
}

async function findExistingListing(db, rec) {
  if (rec.listing_url) {
    const rows = await db.query(
      'SELECT * FROM lease_comps WHERE (norm_addr=$1 AND listing_url IS NOT DISTINCT FROM $2) OR (listing_url IS NOT NULL AND lower(listing_url)=lower($2))',
      [rec.norm_addr, rec.listing_url]
    );
    if (!rows.length) return null;
    const exact = rows.filter((r) => r.norm_addr === rec.norm_addr && String(r.listing_url || '') === String(rec.listing_url || ''));
    if (exact.length === 1) return exact[0];
    if (rows.length === 1) return rows[0];
    return { _ambiguous: true };
  }
  const forSale = rec.for_sale === true;
  const rows = await db.query(
    'SELECT * FROM lease_comps WHERE norm_addr=$1 AND COALESCE(for_sale, false)=$2',
    [rec.norm_addr, forSale]
  );
  if (!rows.length) return null;
  if (rows.length === 1) return rows[0];
  if (rec.sf_leased != null) {
    const same = rows.filter((r) => r.sf_leased != null && Number(r.sf_leased) === Number(rec.sf_leased));
    if (same.length === 1) return same[0];
  }
  return { _ambiguous: true };
}
async function planCrexi(db, { soldRows, listingRows, files, week }) {
  const source = sourceLabel(week);
  const props = await C.propertyIndex(db);
  const fileMap = new Map();
  for (const file of files || []) {
    const key = fileKey(file.filename);
    if (key) fileMap.set(key, file);
  }
  const usedFiles = new Set();
  const sales = [];
  const listings = [];
  for (const row of soldRows || []) {
    const line = sales.length + 2;
    const found = classifySold(row);
    if (found.action === 'skip') { sales.push({ line, action: 'skip', reason: found.reason, address: row.address || '' }); continue; }
    const rec = { ...found.record, source };
    const om = fileKey(row.om_filename);
    const existing = await findExistingSale(db, rec);
    const match = props.match(rec.address, rec.city, rec.state);
    if (match && !rec.property_id) rec.property_id = match.id;
    if (existing && existing._ambiguous) {
      sales.push({ line, action: 'skip', reason: 'ambiguous existing sale comps for this address and sale date', address: rec.address, om });
      continue;
    }
    if (existing) {
      const { filled } = fillBlanks(existing, rec, SALE_FILL);
      if (!filled.length) {
        sales.push({ line, action: 'skip', reason: 'already on file for this address and sale date', address: rec.address, compId: existing.id, om });
        continue;
      }
      if (om) usedFiles.add(om);
      sales.push({ line, action: 'fill', address: rec.address, compId: existing.id, propertyId: existing.property_id || rec.property_id || null, om, record: rec, filled, reason: 'fill blanks on sale comp #' + existing.id + ': ' + filled.join(', ') });
      continue;
    }
    if (om) usedFiles.add(om);
    sales.push({ line, action: 'insert', address: rec.address, propertyId: rec.property_id || null, om, record: rec });
  }
  for (const row of listingRows || []) {
    const line = listings.length + 2;
    const found = classifyListing(row);
    if (found.action === 'skip') { listings.push({ line, action: 'skip', reason: found.reason, address: row.address || '' }); continue; }
    const rec = { ...found.record, source, listing_source: source };
    const om = fileKey(row.om_filename);
    const existing = await findExistingListing(db, rec);
    const match = props.match(rec.address, rec.city, rec.state);
    if (match && !rec.property_id) rec.property_id = match.id;
    if (existing && existing._ambiguous) {
      listings.push({ line, action: 'skip', reason: 'ambiguous existing lease comps for this address', address: rec.address, om, forSale: rec.for_sale });
      continue;
    }
    if (existing) {
      const { filled } = fillBlanks(existing, rec, LEASE_FILL);
      if (!filled.length) {
        listings.push({ line, action: 'skip', reason: rec.listing_url ? 'already on file for this address and listing URL' : 'already on file for this address', address: rec.address, compId: existing.id, om, forSale: rec.for_sale });
        continue;
      }
      if (om) usedFiles.add(om);
      listings.push({ line, action: 'fill', address: rec.address, compId: existing.id, propertyId: existing.property_id || rec.property_id || null, om, forSale: rec.for_sale, record: rec, filled, reason: 'fill blanks on lease comp #' + existing.id + ': ' + filled.join(', ') });
      continue;
    }
    if (om) usedFiles.add(om);
    listings.push({ line, action: 'insert', address: rec.address, propertyId: rec.property_id || null, om, forSale: rec.for_sale, record: rec });
  }
  const documents = [];
  for (const [key, file] of fileMap) {
    const sale = sales.find((row) => row.om === key && row.action === 'insert');
    const listing = listings.find((row) => row.om === key && row.action === 'insert');
    if (sale || listing) documents.push({ filename: file.filename, action: 'link', address: (sale || listing).address, kind: sale ? 'sale' : 'lease' });
    else documents.push({ filename: file.filename, action: 'unmatched', reason: 'no imported row has this om_filename' });
  }
  for (const row of sales.concat(listings)) {
    if (row.action === 'insert' && row.om && !fileMap.has(row.om)) documents.push({ filename: row.om, action: 'missing', reason: 'om_filename was not in the upload', address: row.address });
  }
  return { source, sales, listings, documents, files: fileMap };
}
async function applyCrexi(db, plan) {
  const inserted = { sales: 0, listings: 0, salesFilled: 0, listingsFilled: 0, forSale: 0, forLease: 0, documents: 0, skipped: 0, blanksFilled: 0 };
  await db.tx(async (t) => {
    for (const row of plan.sales) {
      if (row.action === 'fill' && row.compId) {
        const [cur] = await t.query('SELECT * FROM sale_comps WHERE id=$1', [row.compId]);
        if (!cur) { inserted.skipped++; continue; }
        const { next, filled } = fillBlanks(cur, row.record, SALE_FILL);
        if (filled.length) {
          await t.query(`UPDATE sale_comps SET
            city=COALESCE(city,$2), state=COALESCE(state,$3), zip=COALESCE(zip,$4), price=COALESCE(price,$5), rba=COALESCE(rba,$6),
            cap_rate=COALESCE(cap_rate,$7), noi=COALESCE(noi,$8), tenant=COALESCE(tenant,$9), tenants=COALESCE(tenants,$10),
            lease_type=COALESCE(lease_type,$11), lease_expiration=COALESCE(lease_expiration,$12), year_built=COALESCE(year_built,$13),
            buyer=COALESCE(buyer,$14), seller=COALESCE(seller,$15), listing_broker=COALESCE(listing_broker,$16),
            listing_url=COALESCE(listing_url,$17), property_id=COALESCE(property_id,$18)
            WHERE id=$1`,
            [row.compId, next.city, next.state, next.zip, next.price, next.rba, next.cap_rate, next.noi, next.tenant, next.tenants,
             next.lease_type, next.lease_expiration, next.year_built, next.buyer, next.seller, next.listing_broker, next.listing_url, next.property_id]);
          inserted.salesFilled += 1;
          inserted.blanksFilled += filled.length;
        } else inserted.skipped += 1;
        continue;
      }
      if (row.action !== 'insert') { inserted.skipped++; continue; }
      const rec = row.record;
      const sourceKey = 'crexi-weekly:sale:' + rec.norm_addr + '|' + rec.sale_date;
      const [made] = await t.query(`INSERT INTO sale_comps
        (property_id, address, city, state, zip, sale_date, price, rba, cap_rate, noi, tenant, tenants, lease_type, lease_expiration, year_built, buyer, seller, listing_broker, listing_url, source, source_key, verified, norm_addr)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,false,$22)
        ON CONFLICT (source_key) DO NOTHING RETURNING id`,
        [rec.property_id || null, rec.address, rec.city, rec.state, rec.zip, rec.sale_date, rec.price, rec.rba, rec.cap_rate, rec.noi, rec.tenant, rec.tenants, rec.lease_type, rec.lease_expiration, rec.year_built, rec.buyer, rec.seller, rec.listing_broker, rec.listing_url, rec.source, sourceKey, rec.norm_addr]);
      if (!made) { inserted.skipped++; row.action = 'skip'; row.reason = 'already imported'; continue; }
      inserted.sales++;
      row.compId = made.id;
    }
    for (const row of plan.listings) {
      if (row.action === 'fill' && row.compId) {
        const [cur] = await t.query('SELECT * FROM lease_comps WHERE id=$1', [row.compId]);
        if (!cur) { inserted.skipped++; continue; }
        const { next, filled } = fillBlanks(cur, row.record, LEASE_FILL);
        if (filled.length) {
          await t.query(`UPDATE lease_comps SET
            city=COALESCE(city,$2), state=COALESCE(state,$3), zip=COALESCE(zip,$4), tenant=COALESCE(tenant,$5), sf_leased=COALESCE(sf_leased,$6),
            rent_psf=COALESCE(rent_psf,$7), lease_type=COALESCE(lease_type,$8), term_months=COALESCE(term_months,$9), expiration_date=COALESCE(expiration_date,$10),
            asking_price=COALESCE(asking_price,$11), for_sale=COALESCE(for_sale,$12), listing_url=COALESCE(listing_url,$13), listed_at=COALESCE(listed_at,$14),
            notes=COALESCE(notes,$15), property_id=COALESCE(property_id,$16)
            WHERE id=$1`,
            [row.compId, next.city, next.state, next.zip, next.tenant, next.sf_leased, next.rent_psf, next.lease_type, next.term_months, next.expiration_date,
             next.asking_price, next.for_sale, next.listing_url, next.listed_at, next.notes, next.property_id]);
          inserted.listingsFilled += 1;
          inserted.blanksFilled += filled.length;
          if (next.for_sale === true) inserted.forSale += 0;
        } else inserted.skipped += 1;
        continue;
      }
      if (row.action !== 'insert') { inserted.skipped++; continue; }
      const rec = row.record;
      const sourceKey = rec.listing_url
        ? 'crexi-weekly:lease:' + rec.norm_addr + '|' + String(rec.listing_url || '').toLowerCase()
        : 'crexi-weekly:lease:' + rec.norm_addr + '|' + (rec.for_sale ? 'sale' : 'lease') + '|' + (rec.listed_at || '') + '|' + (rec.sf_leased != null ? String(rec.sf_leased) : '');
      const [made] = await t.query(`INSERT INTO lease_comps
        (property_id, address, city, state, zip, tenant, sf_leased, rent_psf, lease_type, term_months, expiration_date, asking_price, for_sale, listing_url, listing_source, listed_at, source, source_key, verified, norm_addr, notes)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,false,$19,$20)
        ON CONFLICT (source_key) DO NOTHING RETURNING id`,
        [rec.property_id || null, rec.address, rec.city, rec.state, rec.zip, rec.tenant, rec.sf_leased, rec.rent_psf, rec.lease_type, rec.term_months, rec.expiration_date, rec.asking_price, rec.for_sale, rec.listing_url, rec.listing_source, rec.listed_at, rec.source, sourceKey, rec.norm_addr, rec.notes]);
      if (!made) { inserted.skipped++; row.action = 'skip'; row.reason = 'already imported'; continue; }
      inserted.listings++;
      if (rec.for_sale === true) inserted.forSale++;
      else inserted.forLease++;
      row.compId = made.id;
    }
    const fileMap = plan.files || new Map();
    for (const row of plan.sales.concat(plan.listings)) {
      if (!row.compId || !row.om) continue;
      const file = fileMap.get(row.om);
      if (!file) continue;
      const saleId = plan.sales.includes(row) ? row.compId : null;
      const leaseId = saleId ? null : row.compId;
      const propertyId = row.record && row.record.property_id ? row.record.property_id : null;
      const buf = Buffer.isBuffer(file.buffer) ? file.buffer : Buffer.from(file.buffer || []);
      const [doc] = await t.query(`INSERT INTO property_documents
        (property_id, sale_comp_id, lease_comp_id, kind, filename, content_type, bytes, size, source_url)
        VALUES ($1,$2,$3,'om',$4,$5,$6,$7,$8)
        ON CONFLICT DO NOTHING RETURNING id`,
        [propertyId, saleId, leaseId, file.filename, file.mimetype || 'application/pdf', buf, buf.length, (row.record && row.record.listing_url) || null]);
      if (doc) inserted.documents++;
    }
  });
  return inserted;
}

function forSaleBadge(comp, money) {
  if (!comp || comp.for_sale !== true) return '';
  const price = comp.asking_price != null && comp.asking_price !== '' ? money(comp.asking_price) : '';
  return `<span class="badge for-sale">For sale${price ? ' · ' + price : ''}</span>`;
}
module.exports = {
  SOLD_FIELDS, LISTING_FIELDS, parseCsv, planCrexi, applyCrexi, forSaleBadge, sourceLabel, isoDate, capRate, forSaleFlag, fillBlanks, findExistingSale, findExistingListing,
};
