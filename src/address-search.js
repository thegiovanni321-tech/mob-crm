// Token matching for pasted and partial addresses across address / city / state / zip.
// Canonicalizes St/Street, Rd/Road, directions, and drops suite/unit text and punctuation.
const { STATE_NAMES } = require('./views');
const { normAddr } = require('./comps-core');

const SUFFIX = {
  street: 'st', avenue: 'ave', av: 'ave', road: 'rd', drive: 'dr', boulevard: 'blvd', bl: 'blvd', blv: 'blvd',
  parkway: 'pkwy', pw: 'pkwy', pky: 'pkwy', lane: 'ln', court: 'ct', circle: 'cir', place: 'pl', highway: 'hwy',
  terrace: 'ter', trail: 'trl', square: 'sq', point: 'pt', pointe: 'pt', crossing: 'xing', north: 'n', south: 's',
  east: 'e', west: 'w', northeast: 'ne', northwest: 'nw', southeast: 'se', southwest: 'sw', expressway: 'expy',
  freeway: 'fwy', way: 'way', loop: 'lp', cove: 'cv', center: 'ctr', centre: 'ctr', plaza: 'plz', run: 'run',
  commons: 'cmns',
};
const SUFFIX_SHORT = new Set(Object.values(SUFFIX));
const SUITE_WORDS = new Set(['suite', 'ste', 'unit', 'apt', 'apartment', 'bldg', 'building', 'fl', 'floor', 'rm', 'room', 'spc', 'space']);
const STATE_CODES = new Set(Object.keys(STATE_NAMES).map((s) => s.toLowerCase()));
const STATE_NAME_RE = new RegExp('\\b(' + Object.values(STATE_NAMES).map((n) => n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).sort((a, b) => b.length - a.length).join('|') + ')\\b', 'gi');
const STATE_LOOKUP = Object.fromEntries(Object.entries(STATE_NAMES).map(([code, name]) => [name.toLowerCase(), code.toLowerCase()]));

function foldStates(s) {
  return String(s || '').replace(STATE_NAME_RE, (m) => STATE_LOOKUP[m.toLowerCase()] || m);
}

function foldQueryStates(s) {
  const str = String(s || '').replace(/\s+/g, ' ').trim();
  const comma = str.indexOf(',');
  // Only fold state names after the first comma so "West Virginia Ave" stays a street name.
  if (comma >= 0) return str.slice(0, comma + 1) + foldStates(str.slice(comma + 1));
  return str.replace(new RegExp('\\b(' + Object.values(STATE_NAMES).map((n) => n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).sort((a, b) => b.length - a.length).join('|') + ')\\s*$', 'i'),
    (m) => STATE_LOOKUP[m.toLowerCase()] || m);
}
function tokenize(s) {
  const raw = foldQueryStates(s).toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim().split(/\s+/).filter(Boolean);
  const out = [];
  for (let i = 0; i < raw.length; i++) {
    const w = raw[i];
    if (SUITE_WORDS.has(w)) {
      if (i + 1 < raw.length && /^(?:[a-z]\d+[a-z]?|\d+[a-z]?|[a-z])$/i.test(raw[i + 1])) i += 1;
      continue;
    }
    out.push(SUFFIX[w] || w);
  }
  return out;
}

function significantTokens(tokens) {
  return tokens.filter((t) => !SUFFIX_SHORT.has(t) && !STATE_CODES.has(t) && (t.length > 2 || /\d/.test(t)));
}

function queryParts(q) {
  const raw = String(q || '').trim();
  const tokens = tokenize(raw);
  return { raw, tokens, significant: significantTokens(tokens), digits: raw.replace(/\D/g, '') };
}

function addressHaystack(row) {
  return tokenize([row.address, row.city, row.state, row.zip].filter(Boolean).join(' '));
}

function textHaystack(row) {
  return tokenize([
    row.notes, row.tenancy, row.owner_names, row.entities, row.tenant_names,
    row.buyer, row.seller, row.tenants, row.tenant, row.source, row.escalations,
  ].filter(Boolean).join(' '));
}

function containsAll(hay, tokens) {
  if (!tokens.length) return false;
  const set = new Set(hay);
  return tokens.every((t) => set.has(t));
}

function streetKeyFromQuery(q) {
  const first = String(q || '').split(',')[0] || '';
  const key = normAddr(first);
  return key && /\d/.test(key) ? key : '';
}

function streetKeyFromRow(row) {
  const key = normAddr(row && row.address);
  return key && /\d/.test(key) ? key : '';
}

function isPhoneLike(q) {
  const p = queryParts(q);
  const letters = p.tokens.filter((t) => /[a-z]/.test(t));
  return p.digits.length >= 7 && letters.length === 0;
}

function scoreRecord(row, q) {
  const { tokens, raw } = queryParts(q);
  if (!tokens.length) return null;
  if (containsAll(addressHaystack(row), tokens)) {
    const qKey = streetKeyFromQuery(q);
    const rKey = streetKeyFromRow(row);
    const exact = !!(qKey && rKey && qKey === rKey);
    return exact ? 0 : 1;
  }
  const text = textHaystack(row);
  const blob = [row.notes, row.tenancy, row.owner_names, row.entities, row.tenant_names, row.buyer, row.seller, row.tenants, row.tenant, row.source].filter(Boolean).join(' ').toLowerCase();
  if (containsAll(text, tokens) || (raw && blob.includes(raw.toLowerCase()))) return 2;
  return null;
}

function rankRecords(rows, q) {
  const scored = [];
  const rest = [];
  for (const row of rows || []) {
    const s = scoreRecord(row, q);
    if (s == null) rest.push(row);
    else scored.push({ s, row });
  }
  scored.sort((a, b) => a.s - b.s);
  const ranked = scored.map((x) => x.row);
  return isPhoneLike(q) ? ranked.concat(rest) : ranked;
}

function currentWholeStringHit(row, q) {
  const needle = String(q || '').trim().toLowerCase();
  if (!needle) return false;
  for (const k of ['address', 'city', 'zip', 'notes', 'tenancy', 'state']) {
    if (String(row[k] || '').toLowerCase().includes(needle)) return true;
  }
  return false;
}

module.exports = {
  SUFFIX, tokenize, significantTokens, queryParts, addressHaystack, scoreRecord, rankRecords,
  streetKeyFromQuery, streetKeyFromRow, currentWholeStringHit, isPhoneLike,
};
