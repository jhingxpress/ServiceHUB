// Web-only resolution of ./supabase (Metro prefers *.web.ts on web builds).
// The staging web build always runs the self-hosted ServiceHub API backend
// (EXPO_PUBLIC_API_BASE is set by the deploy workflow), so the hosted
// Supabase client library is deliberately NOT bundled — it added ~700KB of
// dead code to the signed-in entry path. A web build without
// EXPO_PUBLIC_API_BASE logs loudly and exports the facade shape so screens
// still render instead of crashing at module init.
import type { SupabaseClient } from '@supabase/supabase-js';
import { apiFacade } from './apiFacade';

const useApiBackend = !!process.env.EXPO_PUBLIC_API_BASE;

if (!useApiBackend) {
  console.error(
    '[Supabase] CRITICAL: web build has no EXPO_PUBLIC_API_BASE and hosted ' +
    'Supabase is not bundled for web. Set EXPO_PUBLIC_API_BASE (or use the ' +
    'native build for hosted Supabase).'
  );
}

// True when the app talks to the self-hosted ServiceHub API instead of
// hosted Supabase — lets callers skip Supabase-only RPCs the API stubs out.
export const isApiBackend = useApiBackend;

// Typed as SupabaseClient so call sites keep their inference; the facade
// implements the subset of the surface the app uses.
export const supabase = apiFacade as unknown as SupabaseClient;
