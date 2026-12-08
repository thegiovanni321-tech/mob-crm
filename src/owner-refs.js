// Resolve "see the other building" owner pointers and notes references so the
// property page can link to that record and call logging can include it.
// Workbook "Page #N" values are never treated as CRM property ids.
const { normAddr } = require('./comps-core');

const POINTER_RE = /contacts not duplicated|contacts in that row,\s*not duplicated|reference only:|same owner(?: contact)? as|\blinked(?:\s+to|\s*:)|\bsee page\s*#|\bno phones here;\s*see\s*#/i;
const CRM_ID_RE = /(?:\bpropert(?:y|ies)|crm|record)\s*#\s*(\d+)\b|\/properties\/(\d+)\b/ig;
const AMBIGUOUS_SEE_ID_RE = /(?:^|[^a-z])see\s*#\s*(\d+)\b/ig;
const PAGE_ID_RE = /\bpage\s*#\s*(\d+)\b/ig;
const ADDR_RE = /\b(\d{1,6}\s+(?:[nesw]\.?\s+)?(?:[a-z0-9.'-]+\s+){0,6}(?:trl|trail|cv|cove|dr|drive|rd|road|st|street|ave|avenue|blvd|boulevard|ln|lane|pkwy|parkway|ct|court|pl|place|cir|circle|way|hwy|highway|loop|run|pass|xing|crossing|ter|terrace))\b(?:\s*(?:ste|suite|unit|#)\s*[a-z0-9-]+)?/ig;
// Slightly looser: some pointers omit a suffix ("2711 Breezewood")
const BARE_ADDR_RE = /\b(\d{1,6}\s+[a-z][a-z0-9.'-]+(?:\s+[a-z][a-z0-9.'-]+){0,3})\b/ig;

function textOf(owner) {
  return [owner && owner.name, owner && owner.entity, owner && owner.notes].map((v) => String(v || '')).join(' ');
}

function isPointerOwner(owner) {
  return POINTER_RE.test(textOf(owner));
}

function uniqueInts(values) {
  const out = [];
  const seen = new Set();
  for (const v of values) {
    const n = Number(v);
    if (!Number.isInteger(n) || n <= 0 || seen.has(n)) continue;
    seen.add(n);
    out.push(n);
  }
  return out;
}

function extractCrmIds(text) {
  const ids = [];
  const s = String(text || '');
  // Never take "Page #123" as a CRM id, even if another pattern would catch it nearby.
  const pageIds = new Set();
  for (const m of s.matchAll(PAGE_ID_RE)) pageIds.add(Number(m[1]));
  for (const m of s.matchAll(CRM_ID_RE)) ids.push(m[1] || m[2]);
  return uniqueInts(ids).filter((id) => !pageIds.has(id));
}

function extractAmbiguousSeeIds(text) {
  const s = String(text || '');
  const pageIds = new Set();
  for (const m of s.matchAll(PAGE_ID_RE)) pageIds.add(Number(m[1]));
  const ids = [];
  for (const m of s.matchAll(AMBIGUOUS_SEE_ID_RE)) ids.push(m[1]);
  return uniqueInts(ids).filter((id) => !pageIds.has(id));
}

function extractAddresses(text) {
  const s = String(text || '');
  const found = [];
  const seen = new Set();
  const add = (raw) => {
    const trimmed = String(raw || '').replace(/\s+/g, ' ').trim();
    const key = normAddr(trimmed);
    if (!key || key.length < 5 || seen.has(key)) return;
    // Avoid catching "Page 263" / "same CFG Realty" as addresses
    if (/^page\s+\d+$/i.test(trimmed)) return;
    if (!/\d/.test(trimmed)) return;
    seen.add(key);
    found.push(trimmed);
  };
  for (const m of s.matchAll(ADDR_RE)) add(m[1] + (m[0].slice(m[1].length) || ''));
  // Reset lastIndex — these regexes are global
  ADDR_RE.lastIndex = 0;
  for (const m of s.matchAll(BARE_ADDR_RE)) add(m[1]);
  BARE_ADDR_RE.lastIndex = 0;
  return found;
}

function tokenSet(s) {
  return new Set(String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').split(/\s+/).filter((w) => w.length >= 3));
}

function ownersOverlap(a, b) {
  const aName = tokenSet([a && a.name, a && a.entity].join(' '));
  const bName = tokenSet([b && b.name, b && b.entity].join(' '));
  // Skip generic legal words
  const skip = new Set(['llc', 'inc', 'ltd', 'the', 'and', 'for', 'llp', 'pc', 'pa', 'md', 'do', 'dmd', 'llc', 'same', 'owner', 'contact', 'page', 'see', 'linked', 'only', 'reference', 'members', 'contacts', 'duplicated', 'not', 'row', 'here', 'phones', 'status', 'unknown', 'lightbox']);
  let hits = 0;
  for (const w of aName) {
    if (skip.has(w) || w.length < 4) continue;
    if (bName.has(w)) hits++;
  }
  return hits >= 1;
}

function addressMatches(query, property) {
  const q = normAddr(query);
  if (!q) return false;
  const p = normAddr([property.address, property.city, property.state].filter(Boolean).join(' '));
  const a = normAddr(property.address || '');
  if (!a) return false;
  // Exact or containment (query "1880 Quiet Cv" vs "1880 Quiet Cove", or "2711 Breezewood" vs "2711 Breezewood Ave")
  if (a === q || p === q) return true;
  if (a.startsWith(q) || q.startsWith(a)) return true;
  return false;
}

function uniqueAddressMatches(query, properties, subjectId) {
  const hits = (properties || []).filter((p) => Number(p.id) !== Number(subjectId) && addressMatches(query, p));
  return hits;
}

function propertyById(properties) {
  const map = new Map();
  for (const p of properties || []) map.set(Number(p.id), p);
  return map;
}

function collectText(property, ownersOnProperty) {
  const parts = [property && property.notes, property && property.address];
  for (const o of ownersOnProperty || []) parts.push(textOf(o));
  return parts.filter(Boolean).join('\n');
}

function resolveRefs({ property, ownersOnProperty, properties, links, owners }) {
  const subjectId = Number(property && property.id);
  const byId = propertyById(properties);
  const ownersById = new Map((owners || []).map((o) => [Number(o.id), o]));
  const ownersByProp = new Map();
  for (const link of links || []) {
    const pid = Number(link.property_id);
    if (!ownersByProp.has(pid)) ownersByProp.set(pid, []);
    ownersByProp.get(pid).push(ownersById.get(Number(link.owner_id)) || { id: link.owner_id, name: '', entity: '', address: link.address });
  }
  const text = collectText(property, ownersOnProperty);
  const resolved = new Map(); // pid -> { property, owners, reasons }

  const add = (pid, reason) => {
    const p = byId.get(Number(pid));
    if (!p || Number(p.id) === subjectId) return;
    if (!resolved.has(Number(p.id))) {
      resolved.set(Number(p.id), { property: p, owners: ownersByProp.get(Number(p.id)) || [], reasons: [] });
    }
    const row = resolved.get(Number(p.id));
    if (reason && !row.reasons.includes(reason)) row.reasons.push(reason);
  };

  for (const id of extractCrmIds(text)) add(id, 'property id in text');

  for (const addr of extractAddresses(text)) {
    const hits = uniqueAddressMatches(addr, properties, subjectId);
    if (hits.length === 1) add(hits[0].id, 'address "' + addr + '"');
  }

  // Ambiguous "see #123" only if that property's owners overlap a subject owner, or an address already resolved it.
  for (const id of extractAmbiguousSeeIds(text)) {
    if (resolved.has(id)) continue;
    const target = byId.get(id);
    if (!target) continue;
    const targetOwners = ownersByProp.get(id) || [];
    const overlap = (ownersOnProperty || []).some((o) => targetOwners.some((t) => ownersOverlap(o, t)));
    if (overlap) add(id, 'see #' + id + ' (matching owner)');
  }

  return [...resolved.values()];
}

function alsoFromRefs(propertyId, refs) {
  const properties = [];
  const seen = new Set();
  for (const ref of refs || []) {
    const pid = Number(ref.property && ref.property.id);
    if (!pid || pid === Number(propertyId) || seen.has(pid)) continue;
    seen.add(pid);
    const owner = (ref.owners || []).find((o) => o && o.id) || {};
    properties.push({
      id: pid,
      address: ref.property.address || '',
      city: ref.property.city || '',
      state: ref.property.state || '',
      ownerId: owner.id ? Number(owner.id) : null,
    });
  }
  return properties;
}

function mergeAlsoGroups(groups, extraProperties, fallbackName, fallbackOwnerId) {
  const extras = extraProperties || [];
  const out = (groups || []).map((g) => {
    const properties = [...(g.properties || [])];
    const have = new Set(properties.map((p) => Number(p.id)));
    for (const p of extras) if (!have.has(Number(p.id))) properties.push(p);
    return { ...g, properties };
  });
  if (!out.length && extras.length) {
    out.push({ ownerId: fallbackOwnerId || 0, name: fallbackName || 'Same owner', properties: [...extras] });
  }
  return out;
}

function countReferencedProperties(properties, owners, links) {
  const ownersById = new Map((owners || []).map((o) => [Number(o.id), o]));
  const ownersByProp = new Map();
  for (const link of links || []) {
    const pid = Number(link.property_id);
    if (!ownersByProp.has(pid)) ownersByProp.set(pid, []);
    const o = ownersById.get(Number(link.owner_id));
    if (o) ownersByProp.get(pid).push(o);
  }
  const rows = [];
  for (const p of properties || []) {
    const on = ownersByProp.get(Number(p.id)) || [];
    const refs = resolveRefs({ property: p, ownersOnProperty: on, properties, links, owners });
    const pointerOwners = on.filter(isPointerOwner);
    if (refs.length || pointerOwners.length) {
      rows.push({ id: Number(p.id), address: p.address, city: p.city, state: p.state, refs: refs.map((r) => Number(r.property.id)), pointerOwnerIds: pointerOwners.map((o) => Number(o.id)) });
    }
  }
  return rows;
}

module.exports = {
  POINTER_RE,
  isPointerOwner,
  extractCrmIds,
  extractAmbiguousSeeIds,
  extractAddresses,
  addressMatches,
  resolveRefs,
  alsoFromRefs,
  mergeAlsoGroups,
  countReferencedProperties,
};
