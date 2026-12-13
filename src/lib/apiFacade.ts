// supabase-js-compatible facade backed by the self-hosted ServiceHub API.
// Active on web builds only (see ./supabase.ts): EXPO_PUBLIC_API_BASE is a
// same-origin path ('/api') proxied by the preview nginx to servicehub-api,
// so the browser needs exactly one SSH tunnel and zero hosted-Supabase calls.
// Auth lives here (JWT + rotating refresh in localStorage); data queries run
// through /v1/rest/:table — row scoping is enforced server-side, while
// filters/ordering/embeds are applied client-side (staging-size data).
import { Platform } from 'react-native';
import { guardWriteFilters } from './patchGuard';

const API_BASE = (process.env.EXPO_PUBLIC_API_BASE || '/api') + '/v1';
const STORE_KEY = 'servicehub-api-session';

type Session = { access_token: string; refresh_token: string; user: any; expires_at: number };
type Listener = (event: string, session: Session | null) => void;

let session: Session | null = null;
const listeners: Listener[] = [];

const webStorage = (): any => (globalThis as any).localStorage;
// On native the facade keeps a synchronous in-memory mirror, write-through
// to AsyncStorage so sessions survive restarts there too (the mirror is
// preloaded below; reads stay sync to preserve the store contract).
const memStore: Record<string, string> = {};
if (Platform.OS !== 'web') {
  try {
    const AsyncStorage = require('@react-native-async-storage/async-storage').default;
    AsyncStorage.getItem(STORE_KEY)
      .then((v: string | null) => { if (v != null) memStore[STORE_KEY] = v; })
      .catch(() => {});
  } catch { /* AsyncStorage unavailable — in-memory sessions only */ }
}
const nativeSet = (k: string, v: string | null) => {
  try {
    const AsyncStorage = require('@react-native-async-storage/async-storage').default;
    if (v == null) AsyncStorage.removeItem(k).catch(() => {});
    else AsyncStorage.setItem(k, v).catch(() => {});
  } catch { /* in-memory only */ }
};
const store = {
  getItem: (k: string) =>
    Platform.OS === 'web' ? webStorage()?.getItem(k) ?? null : memStore[k] ?? null,
  setItem: (k: string, v: string) => {
    if (Platform.OS === 'web') webStorage()?.setItem(k, v);
    else { memStore[k] = v; nativeSet(k, v); }
  },
  removeItem: (k: string) => {
    if (Platform.OS === 'web') webStorage()?.removeItem(k);
    else { delete memStore[k]; nativeSet(k, null); }
  },
};

function loadSession() {
  try {
    const raw = store.getItem(STORE_KEY);
    session = raw ? JSON.parse(raw) : null;
  } catch {
    session = null;
  }
}
loadSession();

function setSession(s: Session | null) {
  session = s;
  if (s) store.setItem(STORE_KEY, JSON.stringify(s));
  else store.removeItem(STORE_KEY);
}

function emit(event: string) {
  listeners.forEach((cb) => {
    try { cb(event, session); } catch { /* listener errors must not break auth */ }
  });
}

async function api(path: string, opts: any = {}, useAuth = true): Promise<any> {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (useAuth && session?.access_token) headers['Authorization'] = `Bearer ${session.access_token}`;
  const res = await fetch(API_BASE + path, { ...opts, headers: { ...headers, ...(opts.headers || {}) } });
  const body = await res.json().catch(() => ({}));
  return { status: res.status, body };
}

async function ensureFresh(): Promise<boolean> {
  if (!session) return false;
  if (session.expires_at - 30 > Date.now() / 1000) return true;
  return refresh();
}

function readStoredSession(): Session | null {
  try {
    const raw = store.getItem(STORE_KEY);
    return raw ? JSON.parse(raw) : null;
  } catch { return null; }
}

// Another tab can rotate the refresh token first — adopt whatever is in
// storage instead of racing it and logging every tab out.
function adoptStoredSession(): boolean {
  const stored = readStoredSession();
  if (stored?.refresh_token && stored.refresh_token !== session?.refresh_token) {
    session = stored;
    return true;
  }
  return false;
}

let refreshInflight: Promise<boolean> | null = null;
async function refresh(): Promise<boolean> {
  // In-tab dedupe: concurrent api() calls on an expired session share one
  // refresh instead of each rotating the token in turn.
  const inflight = refreshInflight;
  if (inflight) return inflight;
  // Web Locks serialize refreshes across tabs: without this, two tabs can
  // POST /auth/refresh with the same token — the loser gets a 401 before
  // the winner's rotation lands in storage and signs everyone out.
  const locks = (typeof navigator !== 'undefined' ? (navigator as any).locks : null);
  const p: Promise<boolean> = (locks?.request ? locks.request('servicehub-refresh', doRefresh) : doRefresh())
    .finally(() => { refreshInflight = null; });
  refreshInflight = p;
  return p;
}

async function doRefresh(): Promise<boolean> {
  if (adoptStoredSession()) return true;
  const rt = session?.refresh_token;
  if (!rt) return false;
  const { status, body } = await api('/auth/refresh', {
    method: 'POST',
    body: JSON.stringify({ refresh_token: rt }),
  }, false);
  if (status !== 200) {
    if (adoptStoredSession()) return true;
    setSession(null); emit('SIGNED_OUT'); return false;
  }
  // The response may land after a sign-out or another tab's rotation:
  // only commit when storage still holds the exact token we sent. A
  // cleared store means the user signed out and this response must not
  // resurrect the session.
  const stored = readStoredSession();
  if (!stored?.refresh_token) { session = null; return false; }
  if (stored.refresh_token !== rt) { session = stored; return true; }
  setSession({
    access_token: body.access_token,
    refresh_token: body.refresh_token,
    user: body.user,
    expires_at: Math.floor(Date.now() / 1000) + (body.expires_in || 900),
  });
  emit('TOKEN_REFRESHED');
  return true;
}

const auth = {
  async signInWithPassword({ email, password }: any) {
    const { status, body } = await api('/auth/login', {
      method: 'POST', body: JSON.stringify({ email, password }),
    }, false);
    if (status !== 200) return { data: { user: null, session: null }, error: { message: body.error || 'login failed', status } };
    setSession({
      access_token: body.access_token,
      refresh_token: body.refresh_token,
      user: { ...body.user, email_confirmed_at: 'confirmed' },
      expires_at: Math.floor(Date.now() / 1000) + (body.expires_in || 900),
    });
    emit('SIGNED_IN');
    return { data: { user: session!.user, session }, error: null };
  },
  async signOut() {
    if (session?.refresh_token) {
      await api('/auth/logout', { method: 'POST', body: JSON.stringify({ refresh_token: session.refresh_token }) }).catch(() => {});
    }
    setSession(null);
    emit('SIGNED_OUT');
    // On web the signed-out experience is the static login page — a
    // navigation returns to it (the bundle stays cached for re-entry).
    if (Platform.OS === 'web' && typeof window !== 'undefined') {
      window.location.assign('/');
    }
    return { error: null };
  },
  async getSession() {
    await ensureFresh();
    return { data: { session }, error: null };
  },
  async refreshSession() {
    const ok = await refresh();
    return { data: { session: ok ? session : null }, error: ok ? null : { message: 'refresh failed' } };
  },
  async getUser() {
    if (!(await ensureFresh())) return { data: { user: null }, error: { message: 'no session' } };
    const { status, body } = await api('/me');
    return status === 200
      ? { data: { user: { ...body.user, email_confirmed_at: 'confirmed' } }, error: null }
      : { data: { user: null }, error: { message: body.error || 'failed' } };
  },
  onAuthStateChange(cb: Listener) {
    listeners.push(cb);
    const subscription = { unsubscribe: () => listeners.splice(listeners.indexOf(cb), 1) };
    // supabase-js fires the initial event synchronously-ish
    setTimeout(() => cb(session ? 'SIGNED_IN' : 'SIGNED_OUT', session), 0);
    return { data: { subscription } };
  },
  async signUp() { return { data: { user: null, session: null }, error: { message: 'public signup disabled in staging' } }; },
  async signInWithOAuth() { return { data: {}, error: { message: 'oauth not yet available on self-hosted backend' } }; },
  async resetPasswordForEmail() { return { data: {}, error: { message: 'password reset not yet available on self-hosted backend' } }; },
  async updateUser() { return { data: { user: session?.user ?? null }, error: { message: 'user update not yet available on self-hosted backend' } }; },
  async resend() { return { data: {}, error: { message: 'email resend not yet available on self-hosted backend' } }; },
  async exchangeCodeForSession() { return { data: { session: null, user: null }, error: { message: 'oauth exchange not yet available on self-hosted backend' } }; },
};

// ---------- relation/embed resolution ----------
// FK inference: <singular>_id column on a row points at that table's id.
const FK_HINTS: Record<string, string> = {
  'bookings.provider_id': 'providers',
  'bookings.customer_id': 'users',
  'bookings.service_id': 'services',
  'services.provider_id': 'providers',
  'services.category_id': 'categories',
  'providers.category': 'categories',
  'reviews.booking_id': 'bookings',
  'reviews.provider_id': 'providers',
  'reviews.customer_id': 'users',
  'service_images.service_id': 'services',
  'service_options.service_id': 'services',
  'favorite_providers.provider_id': 'providers',
  'favorite_providers.customer_id': 'users',
  'availability.provider_id': 'providers',
  'messages.booking_id': 'bookings',
  'messages.sender_id': 'users',
  'messages.receiver_id': 'users',
  'saved_locations.user_id': 'users',
  'provider_views.provider_id': 'providers',
  'provider_views.user_id': 'users',
};

const rowCache = new Map<string, any[]>();
const rowCacheAt = new Map<string, number>();
const rowInflight = new Map<string, Promise<any[]>>();
const ROW_TTL_MS = 8000;
// Tables that change underneath us between renders (realtime is a stub on
// this backend) must never be served from the row cache.
const NO_ROW_CACHE = new Set(['messages']);
async function rowsFor(table: string): Promise<any[]> {
  if (!(await ensureFresh())) return [];
  // Short-TTL dedupe: a screen that issues several selects over the same
  // table in one render pass makes one HTTP request, not N.
  if (!NO_ROW_CACHE.has(table) &&
      Date.now() - (rowCacheAt.get(table) || 0) < ROW_TTL_MS) return cached(table);
  if (rowInflight.has(table)) return rowInflight.get(table)!;
  const p = api(`/rest/${table}`).then(({ body }) => {
    const rows = body.rows || [];
    rowCache.set(table, rows);
    rowCacheAt.set(table, Date.now());
    rowInflight.delete(table);
    return rows;
  }).catch((e) => { rowInflight.delete(table); throw e; });
  rowInflight.set(table, p);
  return p;
}
function invalidateTable(table: string) {
  rowCache.delete(table);
  rowCacheAt.delete(table);
}
const cached = (t: string) => rowCache.get(t) || [];

function singular(t: string) { return t.replace(/ies$/, 'y').replace(/s$/, ''); }

function guessTarget(table: string, rel: string): string {
  if (FK_HINTS[`${table}.${rel}`]) return FK_HINTS[`${table}.${rel}`];
  // `services(name)` -> services; `provider:providers(*)` handled by caller
  if (REST_TABLE_NAMES.has(rel)) return rel;
  return rel;
}
const REST_TABLE_NAMES = new Set(['users','categories','providers','services','service_images','service_options','provider_views','favorite_providers','reviews','saved_locations','availability','bookings','provider_checklist','provider_performance','provider_score','featured_requests','featured_payments','messages','notifications']);

function findFk(row: any, targetTable: string): { local: string; remote: string } {
  // prefer `<singular(target)>_id`, then any key ending _id that resolves
  const keys = Object.keys(row);
  const want = `${singular(targetTable)}_id`;
  if (keys.includes(want) && row[want] != null) return { local: want, remote: 'id' };
  for (const k of keys) {
    if (k.endsWith('_id') && row[k] != null && cached(targetTable).some((r) => r.id === row[k])) {
      return { local: k, remote: 'id' };
    }
  }
  return { local: want, remote: 'id' };
}

function parseSelect(sel: string) {
  // split top-level commas (embeds may contain parens)
  const items: string[] = [];
  let depth = 0; let cur = '';
  for (const ch of sel) {
    if (ch === '(') depth++;
    if (ch === ')') depth--;
    if (ch === ',' && depth === 0) { items.push(cur.trim()); cur = ''; } else cur += ch;
  }
  if (cur.trim()) items.push(cur.trim());
  return { all: items.includes('*'), items: items.filter((i) => i !== '*') };
}

function expandEmbeds(table: string, rows: any[], items: string[]) {
  for (const item of items) {
    const m = item.match(/^([a-zA-Z_0-9]+(?::[a-zA-Z_0-9]+)?(?:![a-zA-Z_0-9]+)?)\((.*)\)$/);
    if (!m) continue;
    let head = m[1]; const inner = m[2];
    const alias = head.includes(':') ? head.split(':')[0] : null;
    const rel = alias ? head.split(':')[1] : head;
    const relClean = rel.split('!')[0];
    const target = guessTarget(table, relClean);
    const outKey = alias || relClean;
    const nested = parseSelect(inner);
    for (const row of rows) {
      const fk = findFk(row, target);
      const poolRows = cached(target);
      if (!poolRows.length) { row[outKey] = null; continue; }
      const match = poolRows.filter((r) => r.id === row[fk.local]);
      if (!match.length) { row[outKey] = null; continue; }
      if (nested.all) row[outKey] = match[0];
      else {
        const picked: any = {};
        for (const c of nested.items) {
          if (c.includes('(')) continue; // nested embeds resolved next pass
          picked[c.split(':').pop()!] = match[0][c.split(':').pop()!];
        }
        row[outKey] = picked;
      }
    }
    // second pass for nested embeds like providers(category:categories(name))
    for (const c of nested.items.filter((x) => x.includes('('))) {
      for (const row of rows) {
        const sub = row[outKey];
        if (!sub) continue;
        expandEmbeds(target, [sub], [c]);
      }
    }
  }
}

function getPath(r: any, col: string) {
  // supports dotted paths on embedded objects: 'provider.status'
  return col.split('.').reduce((o: any, k) => (o == null ? o : o[k]), r);
}

function applyFilters(rows: any[], ops: { type: string; args: any[] }[]): any[] {
  let out = rows;
  for (const { type, args } of ops) {
    const [col, val] = args;
    const v = (r: any) => getPath(r, col);
    switch (type) {
      case 'eq': out = out.filter((r) => v(r) === val || String(v(r)) === String(val)); break;
      case 'neq': out = out.filter((r) => v(r) !== val && String(v(r)) !== String(val)); break;
      case 'in': out = out.filter((r) => val.includes(v(r)) || val.map(String).includes(String(v(r)))); break;
      case 'is': out = out.filter((r) => (val === null ? v(r) == null : v(r) === val)); break;
      case 'gte': out = out.filter((r) => v(r) >= val); break;
      case 'lte': out = out.filter((r) => v(r) <= val); break;
      case 'gt': out = out.filter((r) => v(r) > val); break;
      case 'lt': out = out.filter((r) => v(r) < val); break;
      case 'order': {
        const dir = args[1]?.ascending === false ? -1 : 1;
        out = [...out].sort((a, b) => (v(a) > v(b) ? dir : v(a) < v(b) ? -dir : 0));
        break;
      }
      case 'limit': out = out.slice(0, args[0]); break;
      case 'range': out = out.slice(args[0], args[1] + 1); break;
      case 'or': {
        // minimal: "col.eq.val,col.eq.val" inside parens
        const exprs = val.replace(/^\(|\)$/g, '').split(',');
        out = out.filter((r) => exprs.some((e: string) => {
          const [c, op, vv] = e.split('.');
          return op === 'eq' ? String(getPath(r, c)) === vv : false;
        }));
        break;
      }
      case 'like': case 'ilike': {
        const re = new RegExp('^' + String(val).replace(/%/g, '.*') + '$', type === 'ilike' ? 'i' : '');
        out = out.filter((r) => re.test(String(v(r) ?? '')));
        break;
      }
      default: break;
    }
  }
  return out;
}

function buildQuery(table: string) {
  const state: any = {
    ops: [] as any[], select: '*', single: false, maybe: false,
    method: 'GET', body: null as any,
  };
  const exec = async (): Promise<any> => {
    if (state.method === 'POST') {
      invalidateTable(table);
      const { status, body } = await api(`/rest/${table}`, { method: 'POST', body: JSON.stringify(state.body) });
      if (status >= 400) return { data: null, error: { message: body.error || 'insert failed', status } };
      const rows = state.select === '*' || state.select ? body.rows : body.rows;
      return { data: state.single ? rows[0] || null : rows, error: null };
    }
    if (state.method === 'PATCH') {
      // Fail closed at the facade boundary: every predicate must be one
      // the server can honor (eq, incl. explicit id equality lifted to
      // `id`). Reject BEFORE sending — a dropped filter would otherwise
      // degrade the PATCH into an owner-wide write.
      const guard = guardWriteFilters(state.ops);
      if (!guard.ok) return { data: null, error: { message: guard.error } };
      invalidateTable(table);
      const { status, body } = await api(`/rest/${table}`, {
        method: 'PATCH',
        body: JSON.stringify({ id: guard.id, patch: state.body, filters: guard.filters }),
      });
      if (status >= 400) return { data: null, error: { message: body.error || 'update failed', status } };
      return { data: state.single ? body.rows[0] || null : body.rows, error: null };
    }
    if (state.method === 'DELETE') {
      const guard = guardWriteFilters(state.ops);
      if (!guard.ok) return { data: null, error: { message: guard.error } };
      invalidateTable(table);
      const { status, body } = await api(`/rest/${table}`, {
        method: 'DELETE', body: JSON.stringify({ id: guard.id, filters: guard.filters }),
      });
      if (status >= 400) return { data: null, error: { message: body.error || 'delete failed', status } };
      return { data: body, error: null };
    }
    const rows = await rowsFor(table);
    const { all, items } = parseSelect(state.select || '*');
    const embeds = items.filter((i) => i.includes('('));
    // Embeds first: dotted filters like 'provider.status' need them.
    if (embeds.length) expandEmbeds(table, rows, embeds);
    let picked = applyFilters(rows, state.ops);
    if (!all && items.length) {
      const cols = items.filter((i) => !i.includes('('));
      picked = picked.map((r) => {
        const o: any = {};
        for (const c of cols) {
          const name = c.split(':').pop()!.split('!')[0];
          o[name] = r[name];
        }
        for (const e of embeds) {
          const key = e.split('(')[0].split(':')[0];
          o[key] = r[key];
        }
        return o;
      });
    }
    if (state.single) {
      if (!picked.length) return { data: null, error: { message: 'JSON object requested, multiple (or no) rows', code: 'PGRST116' } };
      return { data: picked[0], error: null };
    }
    if (state.maybe) return { data: picked[0] || null, error: null };
    return { data: picked, error: null };
  };
  const q: any = new Proxy(() => {}, {
    get(_t, prop: string) {
      if (prop === 'then') {
        return (resolve: any, reject: any) => exec().then(resolve, reject);
      }
      return (...args: any[]) => {
        switch (prop) {
          case 'select': state.select = args[0] || '*'; break;
          case 'single': state.single = true; return exec();
          case 'maybeSingle': state.maybe = true; state.single = true; return exec();
          case 'insert': state.method = 'POST'; state.body = Array.isArray(args[0]) ? args[0][0] : args[0]; break;
          case 'upsert': state.method = 'POST'; state.body = Array.isArray(args[0]) ? args[0][0] : args[0]; break;
          case 'update': state.method = 'PATCH'; state.body = args[0]; break;
          case 'delete': state.method = 'DELETE'; break;
          case 'match': Object.entries(args[0]).forEach(([k, v]) => state.ops.push({ type: 'eq', args: [k, v] })); break;
          default: state.ops.push({ type: prop, args }); break;
        }
        return q;
      };
    },
    apply() { return exec(); },
  });
  return q;
}

// Chosen storage path -> uploaded photo identity, for getPublicUrl/signedUrl.
const uploadPaths = new Map<string, { id: string; key: string }>();

const facade: any = {
  auth,
  from: (table: string) => buildQuery(table),
  rpc: async (fn: string, args?: any) => {
    if (!(await ensureFresh())) return { data: null, error: { message: 'unauthenticated' } };
    const { status, body } = await api(`/rpc/${fn}`, { method: 'POST', body: JSON.stringify(args || {}) });
    return { data: status < 400 ? body : null, error: status >= 400 ? { message: body.error || 'rpc failed' } : null };
  },
  channel: () => {
    // Realtime stub: returns a no-op channel. Supabase-js semantics are a
    // chainable object; subscription data arrives via refetch for now —
    // the SSE events endpoint lands with the realtime slice.
    const ch: any = {
      on: () => ch,
      subscribe: () => ch,
      unsubscribe: async () => 'ok',
      send: async () => 'ok',
      track: async () => {},
      presenceState: () => ({}),
    };
    return ch;
  },
  removeChannel: async () => ({ status: 'ok', error: null }),
  removeAllChannels: async () => [],
  getChannels: () => [],
  storage: {
    // All buckets map to the API's booking-photos store: upload returns the
    // caller-chosen path (Supabase semantics) and getPublicUrl hands back a
    // same-origin capability URL (?k=) usable from <img> tags without
    // Authorization headers — parity with the original public buckets.
    from: () => ({
      upload: async (path: string, file: any, opts?: any) => {
        if (!(await ensureFresh())) return { data: null, error: { message: 'unauthenticated' } };
        const buf = file?.arrayBuffer ? await file.arrayBuffer() : file;
        const res = await fetch(`${API_BASE}/uploads`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${session!.access_token}`,
            'content-type': opts?.contentType || 'image/jpeg',
          },
          body: buf,
        });
        const body = await res.json().catch(() => ({}));
        if (res.status >= 400)
          return { data: null, error: { message: body.error || 'upload failed', status: res.status } };
        uploadPaths.set(path, { id: body.photo.id, key: body.photo.access_key });
        return { data: { path }, error: null };
      },
      getPublicUrl: (path: string) => {
        const m = uploadPaths.get(path);
        return { data: { publicUrl: m ? `${API_BASE}/photos/${m.id}?k=${m.key}` : '' } };
      },
      createSignedUrl: async (path: string) => {
        const m = uploadPaths.get(path);
        const signedUrl = m ? `${API_BASE}/photos/${m.id}?k=${m.key}`
          : /^https?:|^\//.test(path) ? path : '';
        return { data: signedUrl ? { signedUrl } : null, error: null };
      },
      download: async () => ({ data: null, error: { message: 'storage not yet on self-hosted backend' } }),
      remove: async () => ({ data: null, error: null }),
    }),
  },
  functions: { invoke: async () => ({ data: null, error: { message: 'edge functions not yet on self-hosted backend' } }) },
};

export const apiFacade = facade;
export const isApiBackend = Platform.OS === 'web' && !!process.env.EXPO_PUBLIC_API_BASE;

// Logged once at module init — logcat evidence of which backend a native
// build contacts ('[API] base=' + API_BASE).
if (Platform.OS !== 'web') console.log('[API] base=' + API_BASE);
