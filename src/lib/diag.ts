// Dev-only diagnostics. Expo inlines process.env.NODE_ENV at bundle time;
// production exports (including the deployed web build) evaluate to
// 'production', so these calls are no-ops there while staying verbose in
// development and native debug builds.
export function diag(...args: unknown[]): void {
  if (process.env.NODE_ENV === 'production') return;
  console.log(...args);
}
