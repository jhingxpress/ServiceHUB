// One idempotency key per intentional submission (VPS backend only — the
// hosted Supabase tables have no client_key column). Reused verbatim across
// retries of an identical payload so a lost response replays instead of
// duplicating; a new intentional send/submission mints a new key.
export function newClientKey(): string {
  const c = (globalThis as any).crypto;
  if (c?.randomUUID) return c.randomUUID();
  return `ck-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
}
