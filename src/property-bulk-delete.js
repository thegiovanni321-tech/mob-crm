// Admin bulk-delete of properties by id list. Preview first, then apply.
// Safety checks are re-run at apply time: never delete a property with activity,
// last_contacted, a lead, a document, a same-person owner contacted elsewhere,
// or a linked sale/lease/listing comp (those tables are not touched).
// Blank or zero building SF, or SF at or above 2,300, is also kept.
// Orphan owners are deleted only if they have no remaining property and no activities.
const People = require('./same-person');

const SF_LIMIT = 2300;

function parseIds(input) {
  const raw = String(input || '');
  const ids = [];
  const seen = new Set();
  for (const part of raw.split(/[^0-9]+/)) {
    if (!part) continue;
    const id = Number(part);
    if (!Number.isInteger(id) || id <= 0 || seen.has(id)) continue;
    seen.add(id);
    ids.push(id);
  }
  return ids;
}

function buildingSf(value) {
  if (value == null || String(value).trim() === '') return null;
  const n = Number(String(value).replace(/[,\s]/g, ''));
  return Number.isFinite(n) ? n : null;
}

function isUnderLimit(sf) {
  return sf != null && sf > 0 && sf < SF_LIMIT;
}

function personKeysOnProperty(pid, ownersByProp, keyOf) {
  const keys = new Set();
  for (const oid of ownersByProp.get(Number(pid)) || []) {
    const key = keyOf.get(Number(oid));
    if (key) keys.add(key);
  }
  return keys;
}

function engagedPropertyIds(properties, actsByProp) {
  const engaged = new Set();
  for (const p of properties) {
    const id = Number(p.id);
    if ((actsByProp.get(id) || []).length) engaged.add(id);
    if (p.last_contacted) engaged.add(id);
    if (p.lead_at) engaged.add(id);
  }
  return engaged;
}

function contactedPersonKeys(engaged, ownersByProp, keyOf, actsByOwner) {
  const keys = new Set();
  for (const pid of engaged) {
    for (const key of personKeysOnProperty(pid, ownersByProp, keyOf)) keys.add(key);
  }
  for (const [oid, acts] of actsByOwner) {
    if (!acts.some((a) => a.property_id != null)) continue;
    const key = keyOf.get(Number(oid));
    if (key) keys.add(key);
  }
  return keys;
}

function samePersonContactedElsewhere(pid, keys, contactedKeys, engaged, ownersByProp, keyOf, actsByOwner) {
  for (const key of keys) {
    if (!contactedKeys.has(key)) continue;
    for (const otherId of engaged) {
      if (Number(otherId) === Number(pid)) continue;
      if (personKeysOnProperty(otherId, ownersByProp, keyOf).has(key)) return true;
    }
    for (const [oid, acts] of actsByOwner) {
      if (keyOf.get(Number(oid)) !== key) continue;
      if (acts.some((a) => a.property_id != null && Number(a.property_id) !== Number(pid))) return true;
    }
  }
  return false;
}

async function loadContext(db) {
  const properties = await db.query('SELECT id, address, city, state, rba, last_contacted, lead_at, status FROM properties');
  const owners = await db.query('SELECT id, name, entity, phone1, phone2, phone3, phone4, phone5 FROM owners');
  const links = await db.query('SELECT property_id, owner_id FROM property_owners');
  const activities = await db.query('SELECT id, property_id, owner_id, kind, parent_activity_id FROM activities');
  const docs = await db.query('SELECT property_id FROM property_documents');
  const saleComps = await db.query('SELECT id, property_id FROM sale_comps WHERE property_id IS NOT NULL');
  const leaseComps = await db.query('SELECT id, property_id FROM lease_comps WHERE property_id IS NOT NULL');
  const listings = await db.query('SELECT id, property_id FROM listings WHERE property_id IS NOT NULL').catch(() => []);

  const propsById = new Map(properties.map((p) => [Number(p.id), p]));
  const ownersByProp = new Map();
  const propsByOwner = new Map();
  for (const link of links) {
    const pid = Number(link.property_id);
    const oid = Number(link.owner_id);
    if (!ownersByProp.has(pid)) ownersByProp.set(pid, []);
    ownersByProp.get(pid).push(oid);
    if (!propsByOwner.has(oid)) propsByOwner.set(oid, []);
    propsByOwner.get(oid).push(pid);
  }
  const actsByProp = new Map();
  const actsByOwner = new Map();
  for (const act of activities) {
    if (act.property_id) {
      const pid = Number(act.property_id);
      if (!actsByProp.has(pid)) actsByProp.set(pid, []);
      actsByProp.get(pid).push(act);
    }
    if (act.owner_id) {
      const oid = Number(act.owner_id);
      if (!actsByOwner.has(oid)) actsByOwner.set(oid, []);
      actsByOwner.get(oid).push(act);
    }
  }
  const docsByProp = new Set(docs.map((d) => Number(d.property_id)).filter(Boolean));
  const salesByProp = new Set(saleComps.map((c) => Number(c.property_id)).filter(Boolean));
  const leasesByProp = new Set(leaseComps.map((c) => Number(c.property_id)).filter(Boolean));
  const listingsByProp = new Set((listings || []).map((c) => Number(c.property_id)).filter(Boolean));
  const keyOf = People.personIndex(owners);
  const engaged = engagedPropertyIds(properties, actsByProp);
  const contactedKeys = contactedPersonKeys(engaged, ownersByProp, keyOf, actsByOwner);
  return {
    propsById, owners, ownersByProp, propsByOwner, actsByProp, actsByOwner,
    docsByProp, salesByProp, leasesByProp, listingsByProp, keyOf, engaged, contactedKeys,
  };
}

function qualify(id, ctx) {
  const p = ctx.propsById.get(Number(id));
  if (!p) return { action: 'skip', reason: 'property not found', id: Number(id) };
  const sf = buildingSf(p.rba);
  const reasons = [];
  if (!isUnderLimit(sf)) {
    if (sf == null) reasons.push('blank or unreadable building SF');
    else if (sf === 0) reasons.push('zero building SF');
    else reasons.push('building SF is not under 2,300');
  }
  if ((ctx.actsByProp.get(Number(id)) || []).length) reasons.push('has activity');
  if (p.last_contacted) reasons.push('has last_contacted');
  if (p.lead_at) reasons.push('is a lead');
  if (ctx.docsByProp.has(Number(id))) reasons.push('has a property document');
  const keys = personKeysOnProperty(id, ctx.ownersByProp, ctx.keyOf);
  if (samePersonContactedElsewhere(id, keys, ctx.contactedKeys, ctx.engaged, ctx.ownersByProp, ctx.keyOf, ctx.actsByOwner)) {
    reasons.push('same person contacted on another property');
  }
  if (ctx.salesByProp.has(Number(id))) reasons.push('linked sale comp (sale_comps would be touched)');
  if (ctx.leasesByProp.has(Number(id))) reasons.push('linked lease comp (lease_comps would be touched)');
  if (ctx.listingsByProp.has(Number(id))) reasons.push('linked listing');
  if (reasons.length) {
    return {
      action: 'skip', reason: reasons.join('; '), id: Number(p.id),
      address: p.address, city: p.city, state: p.state, rba: sf, keepReasons: reasons,
    };
  }
  return {
    action: 'delete', id: Number(p.id), address: p.address, city: p.city, state: p.state, rba: sf,
    ownerIds: ctx.ownersByProp.get(Number(p.id)) || [],
  };
}

function ownerDeletes(deleteIds, ctx) {
  const remaining = new Map();
  for (const [oid, pids] of ctx.propsByOwner) {
    const left = pids.filter((pid) => !deleteIds.has(Number(pid)));
    remaining.set(Number(oid), left);
  }
  const result = { delete: [], keepOtherProperty: [], keepActivity: [] };
  const ownerIds = new Set();
  for (const pid of deleteIds) {
    for (const oid of ctx.ownersByProp.get(Number(pid)) || []) ownerIds.add(Number(oid));
  }
  const byId = new Map(ctx.owners.map((o) => [Number(o.id), o]));
  for (const oid of ownerIds) {
    const o = byId.get(oid) || { id: oid };
    const left = remaining.get(oid) || [];
    const acts = ctx.actsByOwner.get(oid) || [];
    const rec = { id: oid, name: o.name || '', entity: o.entity || '' };
    if (left.length) result.keepOtherProperty.push({ ...rec, remainingProperties: left.length });
    else if (acts.length) result.keepActivity.push(rec);
    else result.delete.push(rec);
  }
  return result;
}

async function planDelete(db, ids) {
  const list = parseIds(Array.isArray(ids) ? ids.join(',') : ids);
  const ctx = await loadContext(db);
  const rows = list.map((id) => qualify(id, ctx));
  const deletes = rows.filter((r) => r.action === 'delete');
  const deleteIds = new Set(deletes.map((r) => r.id));
  const owners = ownerDeletes(deleteIds, ctx);
  const counts = {
    requested: list.length,
    delete: deletes.length,
    skip: rows.filter((r) => r.action === 'skip').length,
    ownersDelete: owners.delete.length,
    ownersKeepOtherProperty: owners.keepOtherProperty.length,
    ownersKeepActivity: owners.keepActivity.length,
  };
  return { rows, counts, owners };
}

async function applyDelete(db, plan) {
  const result = {
    deletedProperties: 0,
    deletedOwners: 0,
    skipped: 0,
    failed: 0,
    ids: { properties: [], owners: [] },
    skippedRows: [],
  };
  const planned = (plan.rows || []).filter((r) => r.action === 'delete').map((r) => r.id);
  await db.tx(async (t) => {
    const ctx = await loadContext(t);
    const still = [];
    for (const id of planned) {
      const q = qualify(id, ctx);
      if (q.action !== 'delete') {
        result.skipped++;
        result.skippedRows.push(q);
        continue;
      }
      still.push(id);
    }
    if (still.length) {
      await t.query('DELETE FROM properties WHERE id = ANY($1::int[])', [still]);
      result.deletedProperties = still.length;
      result.ids.properties = still;
    }
    const ownerIds = (plan.owners && plan.owners.delete ? plan.owners.delete : []).map((o) => Number(o.id));
    for (const oid of ownerIds) {
      const [left] = await t.query('SELECT count(*)::int n FROM property_owners WHERE owner_id=$1', [oid]);
      const [acts] = await t.query('SELECT count(*)::int n FROM activities WHERE owner_id=$1', [oid]);
      if ((left && left.n) || (acts && acts.n)) {
        result.skipped++;
        continue;
      }
      const [exists] = await t.query('SELECT id FROM owners WHERE id=$1', [oid]);
      if (!exists) continue;
      await t.query('DELETE FROM owners WHERE id=$1', [oid]);
      result.deletedOwners++;
      result.ids.owners.push(oid);
    }
  });
  People.invalidate();
  return result;
}

module.exports = {
  SF_LIMIT,
  parseIds,
  buildingSf,
  isUnderLimit,
  planDelete,
  applyDelete,
};
