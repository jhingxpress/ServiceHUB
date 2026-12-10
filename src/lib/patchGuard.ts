// Fail-closed guard for write-path filters (PATCH/DELETE through the API
// facade). Only predicates the REST server can honor are preserved —
// anything else rejects the request BEFORE it is sent so an unsupported
// filter can never silently degrade into an owner-wide write.
// Pure module (no React Native imports) so CI can exercise it directly.

export interface QOp {
  type: string;
  args: any[];
}

export interface GuardOk {
  ok: true;
  id?: any;
  filters: { col: string; op: string; val: any }[];
}

export interface GuardFail {
  ok: false;
  error: string;
}

// Chain shapers that carry no row predicate — harmless on writes.
const NON_PREDICATES = new Set(['order', 'limit', 'range', 'offset']);

export function guardWriteFilters(ops: QOp[] = []): GuardOk | GuardFail {
  const filters: GuardOk['filters'] = [];
  let id: any;
  for (const o of ops) {
    // .eq(col,val) and .filter(col,'eq',val) are the only predicates the
    // REST write path supports; explicit id equality is lifted to a
    // top-level `id` the server uses for single-row scoping.
    if (o.type === 'eq' || (o.type === 'filter' && o.args[1] === 'eq')) {
      const col = o.args[0];
      const val = o.type === 'eq' ? o.args[1] : o.args[2];
      if (col === 'id') id = val;
      else filters.push({ col, op: 'eq', val });
      continue;
    }
    if (NON_PREDICATES.has(o.type)) continue;
    return {
      ok: false,
      error: `unsupported write filter: ${o.type}(${o.args?.[0] ?? ''})`,
    };
  }
  return { ok: true, id, filters };
}
