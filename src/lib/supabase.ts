import 'react-native-url-polyfill/auto';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { createClient } from '@supabase/supabase-js';

const supabaseUrl = process.env.EXPO_PUBLIC_SUPABASE_URL as string;
const supabaseAnonKey = process.env.EXPO_PUBLIC_SUPABASE_ANON_KEY as string;

// EXPO_PUBLIC_API_BASE points the app at the self-hosted ServiceHub API
// (web: same-origin '/api' path proxied by the preview nginx; native staging
// builds: the absolute staging URL). Builds without it keep using hosted
// Supabase unchanged — production mobile never sets the variable.
import type { SupabaseClient } from '@supabase/supabase-js';
import { apiFacade } from './apiFacade';

const useApiBackend = !!process.env.EXPO_PUBLIC_API_BASE;

// Only warn when the real Supabase client would actually be created; the
// staging web build intentionally ships without hosted-Supabase vars.
if (!useApiBackend && (!supabaseUrl || !supabaseAnonKey)) {
  console.error(
    '[Supabase] CRITICAL: Missing EXPO_PUBLIC_SUPABASE_URL or EXPO_PUBLIC_SUPABASE_ANON_KEY. ' +
    'Set these as EAS Secrets before building: eas secret:create --scope project'
  );
}

// Typed as SupabaseClient so call sites keep their inference; the facade
// implements the subset of the surface the app uses.
// True when the app talks to the self-hosted ServiceHub API instead of
// hosted Supabase — lets callers skip Supabase-only RPCs the API stubs out.
export const isApiBackend = useApiBackend;

export const supabase = (useApiBackend
  ? apiFacade
  : createClient(supabaseUrl, supabaseAnonKey, {
  auth: {
    storage: AsyncStorage,
    autoRefreshToken: true,
    persistSession: true,
    detectSessionInUrl: false,
    flowType: 'pkce',
  },
})) as unknown as SupabaseClient;
