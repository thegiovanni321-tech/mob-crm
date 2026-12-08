// Property previous/next follows the same filter and sort as the list the user opened.
// The order is not the raw id sequence. A direct link with no list query uses newest-added.
const LIST_KEYS = ['q', 'state', 'tenant', 'status', 'cb', 'sort', 'owner'];
const SORT_SQL = {
  added: 'p.created_at DESC NULLS LAST, p.state NULLS LAST, p.city NULLS LAST, p.address NULLS LAST, p.id DESC',
  addr: 'p.state NULLS LAST, p.city NULLS LAST, p.address NULLS LAST, p.id ASC',
  cb: 'p.callback_date NULLS LAST, p.address NULLS LAST, p.id ASC',
  cbdesc: 'p.callback_date DESC NULLS LAST, p.address NULLS LAST, p.id ASC',
  recent: 'p.updated_at DESC NULLS LAST, p.id DESC',
  city: 'p.city NULLS LAST, p.address NULLS LAST, p.id ASC',
};
function sortSql(sort) { return SORT_SQL[sort] || SORT_SQL.added; }
function cleanListValue(v) {
  const s = v == null ? '' : String(v).trim();
  if (!s || s.length > 80) return '';
  return s;
}
function listFromQuery(q) {
  const src = q || {};
  const out = {};
  for (const k of LIST_KEYS) {
    const v = cleanListValue(src[k]);
    if (v) out[k] = v;
  }
  return out;
}
function neighborsOf(rows, id) {
  const idx = rows.findIndex((r) => Number(r.id) === Number(id));
  if (idx < 0) return { index: -1, total: rows.length, prev: null, next: null, inList: false };
  return {
    index: idx,
    total: rows.length,
    prev: idx > 0 ? rows[idx - 1] : null,
    next: idx < rows.length - 1 ? rows[idx + 1] : null,
    inList: true,
  };
}
// After deleting the current row: the next record in this list, or the previous one
// when this was the last row. Null means the list has no remaining records.
function recordAfterDelete(walk) {
  if (!walk) return null;
  return walk.next || walk.prev || null;
}

// Where to go after deleting property `id`. Uses the same list the record page walked:
// ordered lists (Callbacks, Leads, Listings, Buyer, Buyer Need) by their own ranking, every other
// list (Properties filters, a State page, search, tenant, owner) by the filter + sort in `list`.
// It keeps every filter, sort and return key, and falls back to the filtered list (never the full list).
async function deleteTarget({ id, list, ret, ordered, orderedRows, filteredWalk, Return, qs }) {
  if (ordered) {
    const walk = Return.neighborsInCallbackList(await orderedRows(), id, ret.cb_at);
    const target = recordAfterDelete(walk);
    if (!target) {
      const back = Return.backTarget(list, { ...ret, cb_at: null }, null);
      return back ? back.href : Return.listUrl({ ...ret, cb_at: null }, null);
    }
    const at = walk.next && Number(target.id) === Number(walk.next.id) ? walk.index : Math.max(0, walk.index - 1);
    return `/properties/${target.id}${qs({ ...list, ...Return.returnQuery({ ...ret, cb_at: at }) })}`;
  }
  const walk = await filteredWalk();
  const target = recordAfterDelete(walk);
  if (target) {
    const keep = ret ? Return.returnQuery({ ...ret, cb_at: null }) : {};
    if (keep.ret && Number(keep.ret) === Number(id)) delete keep.ret;
    return `/properties/${target.id}${qs({ ...list, ...keep })}`;
  }
  const back = Return.backTarget(list, ret, null);
  return back ? back.href : '/properties' + qs(list);
}

module.exports = { LIST_KEYS, SORT_SQL, sortSql, listFromQuery, neighborsOf, recordAfterDelete, deleteTarget };
