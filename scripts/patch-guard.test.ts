// Facade-boundary write-guard tests (CI, no RN runtime):
//   npx tsx --tsconfig scripts/tsconfig.guard.json scripts/patch-guard.test.ts
// Proves unsupported mutation predicates are rejected BEFORE any request
// leaves the facade — so they can never degrade into owner-wide writes —
// while the app's supported eq shapes pass through unchanged.
import assert from 'node:assert/strict';
import { guardWriteFilters } from '../src/lib/patchGuard';

const R1 = '11111111-1111-4111-8111-111111111111';
const R2 = '22222222-2222-4222-8222-222222222222';

let n = 0;
const ok = (cond: any, label: string) => {
  assert.ok(cond, label);
  n += 1;
  console.log(`ok ${n} — ${label}`);
};

// ── pure guard unit checks ────────────────────────────────────────────
let g = guardWriteFilters([{ type: 'eq', args: ['id', R1] }]);
ok(g.ok && (g as any).id === R1 && (g as any).filters.length === 0,
  'eq(id) preserved as the single-row target, no filters sent');

g = guardWriteFilters([
  { type: 'eq', args: ['customer_id', 'u1'] },
  { type: 'eq', args: ['is_default', true] },
]);
ok(g.ok && (g as any).filters.length === 2 &&
  (g as any).filters[0].op === 'eq' && (g as any).filters[0].val === 'u1',
  'multi-column eq filters preserved with operator');

g = guardWriteFilters([{ type: 'filter', args: ['type', 'eq', 'chat_message'] }]);
ok(g.ok && (g as any).filters[0].col === 'type' &&
  (g as any).filters[0].op === 'eq',
  '.filter(col, eq, v) preserved');

g = guardWriteFilters([{ type: 'filter', args: ['id', 'eq', R1] }]);
ok(g.ok && (g as any).id === R1,
  '.filter(id, eq, v) still scopes to a single row');

// Id-predicate hygiene.
g = guardWriteFilters([{ type: 'eq', args: ['id', R1] },
                       { type: 'eq', args: ['id', R1] }]);
ok(g.ok && (g as any).id === R1,
  'duplicate eq(id) with the same value stays a single target');
g = guardWriteFilters([{ type: 'eq', args: ['id', R1] },
                       { type: 'eq', args: ['id', R2] }]);
ok(!g.ok, 'conflicting eq(id) predicates rejected');
g = guardWriteFilters([{ type: 'eq', args: ['id', R1] },
                       { type: 'filter', args: ['id', 'eq', R2] }]);
ok(!g.ok, 'conflicting id predicates across eq/filter rejected');
for (const bad of ['', 'not-a-uuid', 42, null, undefined, {}]) {
  g = guardWriteFilters([{ type: 'eq', args: ['id', bad] }]);
  ok(!g.ok, `malformed/empty id ${JSON.stringify(bad)} rejected`);
}

// Every non-eq op type is rejected — including write modifiers the
// backend cannot honor (dropping them would silently widen the write).
for (const op of ['neq', 'gt', 'gte', 'lt', 'lte', 'like', 'ilike',
                  'in', 'is', 'or', 'not', 'contains', 'textSearch',
                  'order', 'limit', 'range', 'offset']) {
  g = guardWriteFilters([{ type: 'eq', args: ['id', R1] },
                         { type: op, args: ['x', 'y'] }]);
  ok(!g.ok, `.${op}() on a write is rejected even beside a valid eq(id)`);
}
g = guardWriteFilters([{ type: 'filter', args: ['name', 'ilike', '%x%'] }]);
ok(!g.ok, '.filter(col, non-eq, v) rejected');
g = guardWriteFilters([]);
ok(g.ok && !(g as any).id && (g as any).filters.length === 0,
  'filterless write allowed — deliberate owner scope is the server\'s call');

// ── facade-level: rejected ops must never reach the network ───────────
async function facadeLevel() {
  const calls: any[] = [];
  (globalThis as any).fetch = async (url: string, opts: any) => {
    calls.push({ url, opts });
    return { status: 200, json: async () => ({ rows: [{ id: R1 }] }) };
  };
  const { apiFacade } = await import('../src/lib/apiFacade');

  let r = await apiFacade.from('saved_locations')
    .update({ is_default: true }).eq('id', R1);
  ok(!r.error && calls.length === 1, 'app set-default patch is sent');
  let sent = JSON.parse(calls[0].opts.body);
  ok(sent.id === R1 && sent.filters.length === 0
    && sent.patch.is_default === true,
    'eq(id) arrives as the top-level single-row target');

  calls.length = 0;
  r = await apiFacade.from('saved_locations')
    .update({ is_default: false }).eq('customer_id', 'u1').eq('is_default', true);
  ok(!r.error && calls.length === 1, 'app clear-default patch is sent');
  sent = JSON.parse(calls[0].opts.body);
  ok(sent.filters.length === 2 && sent.filters[0].col === 'customer_id'
    && sent.filters[0].op === 'eq' && sent.id === undefined,
    'app eq filters preserved verbatim on the wire');

  calls.length = 0;
  r = await apiFacade.from('saved_locations')
    .update({ is_read: true }).eq('user_id', 'u1').eq('is_read', false);
  ok(!r.error && calls.length === 1,
    'notification mark-read shape (user_id + is_read eqs) is sent');

  calls.length = 0;
  for (const op of ['neq', 'gt', 'in', 'or', 'is', 'limit', 'range']) {
    const res = await (apiFacade.from('saved_locations') as any)
      .update({ name: 'x' }).eq('id', R1)[op]('x', 'y');
    ok(!!res.error, `.update().eq(id).${op}() returns an error`);
  }
  ok(calls.length === 0,
    'unsupported predicates never produce a request — no silent owner-wide write');

  calls.length = 0;
  r = await apiFacade.from('saved_locations').delete().eq('id', R1);
  ok(!r.error && calls.length === 1
    && JSON.parse(calls[0].opts.body).id === R1,
    'id-scoped delete is sent');
  calls.length = 0;
  r = await (apiFacade.from('saved_locations') as any)
    .delete().eq('id', R1).neq('x', 'y');
  ok(!!r.error && calls.length === 0,
    'delete with an unsupported filter is rejected before sending');
  calls.length = 0;
  r = await apiFacade.from('saved_locations')
    .delete().eq('id', R1).eq('id', R2);
  ok(!!r.error && calls.length === 0,
    'delete with conflicting id predicates is rejected before sending');
}

facadeLevel()
  .then(() => console.log(`patch-guard: ${n} assertions passed`))
  .catch((e) => { console.error(e); process.exit(1); });
