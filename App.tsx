import './src/lib/urlPolyfill';
import { Platform } from 'react-native';
import React, { useEffect, useRef, useCallback, useState } from 'react';
import { StatusBar } from 'expo-status-bar';
import * as SplashScreen from 'expo-splash-screen';
import { NavigationContainer, NavigationState } from '@react-navigation/native';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import { GestureHandlerRootView } from 'react-native-gesture-handler';
import {
  StyleSheet,
  ActivityIndicator,
  View,
  AppState,
  AppStateStatus,
  Linking,
  Alert,
} from 'react-native';
import { useFonts } from 'expo-font';
import { Asset } from 'expo-asset';

// Web: react-native's Alert.alert ignores its button specs in the browser,
// so confirm dialogs (booking accept/reject, destructive actions) could
// never fire their callbacks. Polyfill with window.alert/confirm; the
// first non-cancel button becomes the affirmative action.
if (Platform.OS === 'web') {
  (Alert as any).alert = (title: string, message?: string, buttons?: any[]) => {
    const w = globalThis as any;
    if (!buttons || buttons.length === 0) {
      w.alert?.(message ? `${title}\n\n${message}` : title);
      return;
    }
    const ok = w.confirm?.(message ? `${title}\n\n${message}` : title);
    const target = ok
      ? buttons.find((b) => b.style !== 'cancel') ?? buttons[0]
      : buttons.find((b) => b.style === 'cancel');
    target?.onPress?.();
  };
}
import {
  Poppins_400Regular,
  Poppins_500Medium,
  Poppins_600SemiBold,
  Poppins_700Bold,
} from '@expo-google-fonts/poppins';
import RootNavigator from './src/navigation/RootNavigator';
import { useAuthStore } from './src/stores/authStore';
import ErrorBoundary from './src/components/ErrorBoundary';
import { ToastProvider } from './src/hooks/useToast';
import Toast from './src/components/ui/Toast';
import AnnouncementModal from './src/components/modals/AnnouncementModal';
import { useAnnouncementModal } from './src/hooks/useAnnouncementModal';
import EmailVerificationBanner from './src/components/auth/EmailVerificationBanner';
import { RecaptchaProvider } from './src/components/recaptcha/RecaptchaV3';
import { COLORS } from './src/constants/theme';
// notificationService (expo-notifications/expo-device) is native-only; it
// is loaded via import() inside the effects below so it stays out of the
// web entry chunk.
import { navigationRef } from './src/navigation/navigationRef';
import { supabase } from './src/lib/supabase';
import { diag } from './src/lib/diag';
import { debugLogger } from './src/services/debugLogger';

function AnnouncementOverlay() {
  const { visible, title, message, type, closeModal } = useAnnouncementModal();
  return (
    <AnnouncementModal
      visible={visible}
      title={title}
      message={message}
      type={type}
      onClose={closeModal}
    />
  );
}

async function handleNotificationTap(data: Record<string, unknown>) {
  if (!navigationRef.isReady()) {
    diag('[Notifications] Navigation not ready, deferring tap');
    return;
  }

  const type = data.type as string | undefined;
  const bookingId = data.booking_id as string | undefined;
  const senderId = data.sender_id as string | undefined;

  const user = useAuthStore.getState().user;
  if (!user) {
    diag('[Notifications] No authenticated user, ignoring tap');
    return;
  }

  const role = user.role;
  diag('[Notifications] Handling tap:', { type, bookingId, role });

  switch (type) {
    case 'booking_submitted':
    case 'booking_accepted':
    case 'booking_rejected':
    case 'booking_cancelled':
    case 'booking_in_progress':
    case 'booking_on_the_way':
    case 'booking_arrived':
    case 'booking_reminder':
    case 'provider_on_the_way':
    case 'provider_arrived':
    case 'service_completed':
    case 'booking_completed':
    case 'dispute_opened':
    case 'dispute_updated':
    case 'dispute_resolved':
      if (bookingId) {
        if (role === 'customer') {
          navigationRef.navigate('Customer', { screen: 'BookingDetail', params: { bookingId } });
        } else if (role === 'provider') {
          navigationRef.navigate('Provider', { screen: 'BookingDetail', params: { bookingId } });
        } else if (role === 'admin') {
          navigationRef.navigate('Admin', { screen: 'BookingDetail', params: { bookingId } });
        }
      }
      break;

    case 'new_message':
    case 'chat_message':
      if (bookingId && senderId) {
        const { data: sender } = await supabase
          .from('users')
          .select('full_name')
          .eq('id', senderId)
          .single();
        const otherUserName = (sender as any)?.full_name ?? 'Chat';
        if (role === 'customer') {
          navigationRef.navigate('Customer', {
            screen: 'ChatRoom',
            params: { bookingId, otherUserId: senderId, otherUserName },
          });
        } else if (role === 'provider') {
          navigationRef.navigate('Provider', {
            screen: 'ChatRoom',
            params: { bookingId, otherUserId: senderId, otherUserName },
          });
        }
      }
      break;

    case 'review_received':
      if (role === 'provider') {
        navigationRef.navigate('Provider', { screen: 'ProviderReviews' });
      }
      break;

    case 'featured_approved':
    case 'verification_approved':
    case 'verification_rejected':
      if (role === 'provider') {
        navigationRef.navigate('Provider', { screen: 'ProviderTabs', params: { screen: 'Dashboard' } } as never);
      }
      break;

    case 'platform_fee_added':
    case 'platform_fee_reminder':
    case 'platform_fee_overdue':
    case 'platform_fee_paid':
      if (role === 'provider') {
        navigationRef.navigate('Provider', { screen: 'PlatformFeeBalance' } as never);
      }
      break;

    default:
      diag('[Notifications] Unhandled notification type:', type);
  }
}

// Web: the four Poppins TTFs (~600KB) must not compete with the bundle on
// the startup critical path. The app paints on the system font stack;
// this mounts after navigation is ready and *registers* the FontFaces —
// without calling load(), so each weight downloads lazily only when
// rendered text actually uses it, then swaps in. Native keeps the eager
// map + splash-gated wait below.
function DeferredFonts() {
  useEffect(() => {
    const uriOf = (m: any) => {
      try { return Asset.fromModule(m).uri; } catch { return typeof m === 'string' ? m : null; }
    };
    const faces: [string, string | null][] = [
      ['Poppins_400Regular', uriOf(Poppins_400Regular)],
      ['Poppins_500Medium', uriOf(Poppins_500Medium)],
      ['Poppins_600SemiBold', uriOf(Poppins_600SemiBold)],
      ['Poppins_700Bold', uriOf(Poppins_700Bold)],
    ];
    for (const [family, url] of faces) {
      if (!url) continue;
      try {
        (document as any).fonts.add(new FontFace(family, `url(${url})`));
      } catch { /* FontFace unsupported — system fonts continue */ }
    }
  }, []);
  return null;
}

export default function App() {
  const { initialize, validateSession, setEmailJustVerified, setPasswordResetMode } = useAuthStore();
  const [fontsLoaded] = useFonts(
    Platform.OS === 'web' ? {} : {
      Poppins_400Regular,
      Poppins_500Medium,
      Poppins_600SemiBold,
      Poppins_700Bold,
    }
  );
  // expo-font's web loader races slow font downloads: its internal
  // timeout can expire before the .ttf files arrive on slow links,
  // leaving fontsLoaded stuck and the app hidden behind the splash.
  // Web renders without gating — text falls back to system fonts until
  // Poppins lands; native keeps the splash-gated wait with a 4s bound.
  const [fontWaitExpired, setFontWaitExpired] = useState(false);
  const [loadWebFonts, setLoadWebFonts] = useState(false);
  useEffect(() => {
    const t = setTimeout(() => setFontWaitExpired(true), 4000);
    const f = setTimeout(() => setLoadWebFonts(true), 30000);
    return () => { clearTimeout(t); clearTimeout(f); };
  }, []);
  const fontsReady = Platform.OS === 'web' ? true : fontsLoaded || fontWaitExpired;
  const appStateRef = useRef<AppStateStatus>(AppState.currentState);
  const handleNavigationReady = useCallback(() => {
    const initialRoute = navigationRef.current?.getCurrentRoute();
    diag('[NAV] Navigation ready — current route:', initialRoute?.name ?? 'unknown', 'params:', initialRoute?.params ?? null);
    // Register fonts well after the first screen is usable so their
    // downloads can't contend with startup data fetches on slow links
    // (40KB/s cold loads still had two TTFs land mid-boot at +8s).
    setTimeout(() => setLoadWebFonts(true), 20000);
  }, []);

  const handleNavigationStateChange = useCallback((state?: NavigationState) => {
    const currentRoute = navigationRef.current?.getCurrentRoute();
    diag('[NAV] State change', {
      routeStack: state?.routes?.map((r) => r.name) ?? [],
      index: state?.index ?? null,
      currentRoute: currentRoute?.name ?? null,
      currentParams: currentRoute?.params ?? null,
    });
  }, []);

  // Keep native splash visible while fonts + auth initialize
  useEffect(() => {
    SplashScreen.preventAutoHideAsync().catch(() => {});
  }, []);

  // 1. Initialize debug logger and auth on app launch
  useEffect(() => {
    debugLogger.initialize();
    initialize();
  }, [initialize]);

  // 2. Validate session when app returns from background
  useEffect(() => {
    const subscription = AppState.addEventListener('change', (nextAppState) => {
      if (
        appStateRef.current.match(/inactive|background/) &&
        nextAppState === 'active'
      ) {
        debugLogger.log('AppState_active_fired', { prev: appStateRef.current, next: nextAppState, t: Date.now() });
        diag('[AppState] background→active — calling validateSession');
        validateSession();
      }
      appStateRef.current = nextAppState;
    });
    return () => subscription.remove();
  }, [validateSession]);

  // 3. Setup Android notification channels on launch (APK requirement)
  useEffect(() => {
    if (Platform.OS === 'web') return;
    import('./src/services/notificationService').then((m) => m.setupNotificationChannels());
  }, []);

  // 4. Foreground notification listener
  useEffect(() => {
    if (Platform.OS === 'web') return;
    let unsubscribe: (() => void) | undefined;
    import('./src/services/notificationService').then((m) => {
      unsubscribe = m.addForegroundListener((notification) => {
        // Foreground alerts are handled by setNotificationHandler;
        // this listener can be used for analytics or custom in-app UI.
        const data = notification.request.content.data as Record<string, unknown> | undefined;
        diag('[Notifications] Foreground received:', data?.type ?? 'unknown');
      });
    });
    return () => unsubscribe?.();
  }, []);

  // 5. Notification tap / response listener (foreground + background)
  useEffect(() => {
    if (Platform.OS === 'web') return;
    let unsubscribe: (() => void) | undefined;
    import('./src/services/notificationService').then((m) => {
      unsubscribe = m.addTapListener((response) => {
        const data = response.notification.request.content.data as Record<string, unknown> | undefined;
        if (!data) return;
        handleNotificationTap(data);
      });
    });
    return () => unsubscribe?.();
  }, []);

  // 6. Cold-start notification deep-link check
  useEffect(() => {
    if (Platform.OS === 'web') return;
    import('./src/services/notificationService').then((m) => {
      m.getLastNotificationResponse().then((response) => {
        if (response) {
          const data = response.notification.request.content.data as Record<string, unknown> | undefined;
          if (data) {
            handleNotificationTap(data);
          }
        }
      });
    });
  }, []);

  // 7. Deep-link handler for email verification and password reset URLs
  useEffect(() => {
    diag('[DEEPLINK] Linking effect mounted');
    const handleUrl = async ({ url }: { url: string }) => {
      diag('[DEEPLINK] Received:', url);

      // Password reset: com.servicehub.app://reset-password?code=<PKCE_CODE>&type=recovery
      if (url.includes('reset-password')) {
        try {
          const parsed = new URL(url);

          // ── Forensic log — helps diagnose exactly what Supabase sent ──────
          const allParams: Record<string, string> = {};
          parsed.searchParams.forEach((v, k) => { allParams[k] = v; });
          const fragment = url.includes('#') ? url.split('#')[1] : '';
          diag('[RESET] Full URL received:', url);
          diag('[RESET] URL breakdown:', {
            scheme: parsed.protocol,
            host: parsed.host,
            pathname: parsed.pathname,
            queryParams: allParams,
            fragment: fragment || '(none)',
          });
          // ─────────────────────────────────────────────────────────────────

          // Case 1 — Supabase error redirect
          // e.g. ?error=unauthorized_client&error_description=Email+link+is+invalid
          const errorParam = parsed.searchParams.get('error');
          if (errorParam) {
            const desc = parsed.searchParams.get('error_description')?.replace(/\+/g, ' ') ?? errorParam;
            console.error('[RESET] Supabase error redirect:', errorParam, desc);
            Alert.alert(
              'Link Expired',
              'This password reset link has expired or was already used. Please request a new one from the login screen.',
              [{ text: 'OK' }]
            );
            return;
          }

          // Case 2 — PKCE flow: code= in query params (supabase-js v2 default)
          const code = parsed.searchParams.get('code');
          if (code) {
            diag('[RESET] PKCE code found — calling exchangeCodeForSession');
            // Set the flag BEFORE exchange so the SIGNED_IN listener (which starts
            // executing synchronously on the same microtask tick) can detect that we
            // are in a recovery flow and skip the email_confirmed_at enforcement that
            // would otherwise sign the user out and clear this flag.
            setPasswordResetMode(true);
            const { error: exchangeError } = await supabase.auth.exchangeCodeForSession(code);
            if (exchangeError) {
              console.error('[RESET] exchangeCodeForSession error:', exchangeError.message);
              setPasswordResetMode(false);
              Alert.alert(
                'Link Expired',
                'This password reset link has expired or has already been used. Please request a new one from the login screen.',
                [{ text: 'OK' }]
              );
            } else {
              diag('[RESET] PKCE session established — ResetPasswordScreen active');
              // Re-assert: bootstrapAuthenticatedUser runs in a deferred setTimeout and
              // may clear passwordResetMode via moderation/status paths before
              // RootNavigator re-renders. Re-setting here guarantees it survives.
              setPasswordResetMode(true);
              // Explicit navigation as a safety net — if RootNavigator already rendered
              // with passwordResetMode=false (race), navigate directly.
              setTimeout(() => {
                try {
                  if (navigationRef.isReady()) {
                    navigationRef.navigate('ResetPassword' as never);
                  }
                } catch {
                  // Screen already active — ignore
                }
              }, 200);
            }
            return;
          }

          // Case 3 — Implicit flow fallback: access_token in query params or # fragment
          // Fires when Supabase project is configured for implicit (non-PKCE) recovery
          const fragmentParams = new URLSearchParams(fragment);
          const accessToken =
            parsed.searchParams.get('access_token') ?? fragmentParams.get('access_token');
          const refreshToken =
            parsed.searchParams.get('refresh_token') ?? fragmentParams.get('refresh_token');

          if (accessToken && refreshToken) {
            diag('[RESET] Implicit flow tokens found — calling setSession');
            setPasswordResetMode(true);
            const { error: sessionError } = await supabase.auth.setSession({
              access_token: accessToken,
              refresh_token: refreshToken,
            });
            if (sessionError) {
              console.error('[RESET] setSession error:', sessionError.message);
              setPasswordResetMode(false);
              Alert.alert(
                'Link Expired',
                'This password reset link has expired or has already been used. Please request a new one from the login screen.',
                [{ text: 'OK' }]
              );
            } else {
              diag('[RESET] Implicit session established — ResetPasswordScreen active');
              // Re-assert after deferred bootstrap may have cleared the flag
              setPasswordResetMode(true);
              setTimeout(() => {
                try {
                  if (navigationRef.isReady()) {
                    navigationRef.navigate('ResetPassword' as never);
                  }
                } catch {
                  // Screen already active — ignore
                }
              }, 200);
            }
            return;
          }

          // Case 4 — No usable token found at all
          console.error('[RESET] No code, access_token, or error found in URL');
          console.error('[RESET] queryParams:', allParams, '| fragment:', fragment || '(none)');
          Alert.alert(
            'Invalid Link',
            'This password reset link is invalid. Please request a new one from the login screen.',
            [{ text: 'OK' }]
          );
        } catch (err) {
          console.error('[RESET] Deep link parsing error:', err);
        }
        return;
      }

      // PayMongo featured payment return — success
      // com.servicehub.app://featured/success
      if (url.includes('featured/success')) {
        diag('[DEEPLINK] featured/success received');
        if (navigationRef.isReady()) {
          navigationRef.navigate('Provider', {
            screen: 'ProviderTabs',
            params: { screen: 'Dashboard' },
          } as any);
        }
        Alert.alert(
          'Payment Received',
          'Your payment was successful. Your Featured Provider request is now awaiting admin approval.'
        );
        return;
      }

      // PayMongo featured payment return — cancel
      // com.servicehub.app://featured/cancel
      if (url.includes('featured/cancel')) {
        diag('[DEEPLINK] featured/cancel received');
        if (navigationRef.isReady()) {
          navigationRef.navigate('Provider', {
            screen: 'ProviderTabs',
            params: { screen: 'Dashboard' },
          } as any);
        }
        Alert.alert(
          'Payment Cancelled',
          'You cancelled the checkout. Your pending session is saved — tap "Open Checkout" on your Dashboard to complete payment.'
        );
        return;
      }

      // PayMongo platform fee payment return — success
      // com.servicehub.app://platform-fees/success
      if (url.includes('platform-fees/success')) {
        diag('[DEEPLINK] platform-fees/success received');
        if (navigationRef.isReady()) {
          navigationRef.navigate('Provider', { screen: 'PlatformFeeBalance' } as any);
        }
        Alert.alert(
          'Payment Submitted',
          'Your platform fee payment is being processed. Your balance will update shortly.'
        );
        return;
      }

      // PayMongo platform fee payment return — cancel
      // com.servicehub.app://platform-fees/cancel
      if (url.includes('platform-fees/cancel')) {
        diag('[DEEPLINK] platform-fees/cancel received');
        if (navigationRef.isReady()) {
          navigationRef.navigate('Provider', { screen: 'PlatformFeeBalance' } as any);
        }
        return;
      }

      // Email verification — two possible redirect formats:
      //   PKCE:     com.servicehub.app://verify?code=<CODE>&type=signup
      //   Implicit: com.servicehub.app://verify#access_token=...&refresh_token=...&type=signup
      if (url.includes('type=signup') || url.includes('verify')) {
        try {
          const parsed = new URL(url);
          const fragment = url.includes('#') ? url.split('#')[1] : '';
          const fragmentParams = new URLSearchParams(fragment);

          debugLogger.log('verify_link_received', { t: Date.now() });
          diag('[VERIFY] verify_link_received:', url);

          // ── Diagnostics — zero behavior change ───────────────────────────────
          diag('[VERIFY FULL URL]', url);
          debugLogger.log('verify_full_url', { url });

          const _diagCode = parsed.searchParams.get('code');
          const _diagAccessToken =
            parsed.searchParams.get('access_token') ?? fragmentParams.get('access_token');
          const _diagRefreshToken =
            parsed.searchParams.get('refresh_token') ?? fragmentParams.get('refresh_token');

          diag('[VERIFY PARSED]', {
            code: _diagCode,
            hasAccessToken: !!_diagAccessToken,
            hasRefreshToken: !!_diagRefreshToken,
          });
          debugLogger.log('verify_parsed_values', {
            hasCode: !!_diagCode,
            hasAccessToken: !!_diagAccessToken,
            hasRefreshToken: !!_diagRefreshToken,
          });

          // Log fragment via BOTH extraction methods — discrepancy here means
          // new URL() is not parsing the hash of a custom-scheme URI correctly.
          const _diagFragmentParsedHash = parsed.hash.startsWith('#')
            ? parsed.hash.substring(1)
            : parsed.hash;
          diag('[VERIFY FRAGMENT]', {
            rawSplit: fragment || '(none)',       // url.split('#')[1]
            parsedHash: _diagFragmentParsedHash || '(none)',  // parsed.hash
          });
          debugLogger.log('verify_fragment', {
            fragment: _diagFragmentParsedHash || '(none)',
            fragmentRaw: fragment || '(none)',
          });
          // ── End diagnostics ──────────────────────────────────────────────────

          // ── Case 1: PKCE flow — code= in query params ───────────────────────
          const code = parsed.searchParams.get('code');
          if (code) {
            debugLogger.log('verify_link_has_code', { t: Date.now() });
            diag('[VERIFY] verify_link_has_code — calling exchangeCodeForSession');
            debugLogger.log('verify_exchange_start', { flow: 'pkce', t: Date.now() });
            const { error: exchangeError } = await supabase.auth.exchangeCodeForSession(code);
            if (exchangeError) {
              debugLogger.log('verify_exchange_error', { flow: 'pkce', error: exchangeError.message, t: Date.now() });
              console.error('[VERIFY] verify_exchange_error (pkce):', exchangeError.message);
              return;
            }
            debugLogger.log('verify_exchange_success', { flow: 'pkce', t: Date.now() });
            debugLogger.log('verify_session_created', { flow: 'pkce', t: Date.now() });
            diag('[VERIFY] verify_session_created (pkce) — SIGNED_IN will bootstrap, signalling EmailVerifiedScreen');
            setEmailJustVerified(true);
            return;
          }

          // ── Case 2: Implicit flow — tokens in URL fragment or query params ──
          const accessToken =
            parsed.searchParams.get('access_token') ?? fragmentParams.get('access_token');
          const refreshToken =
            parsed.searchParams.get('refresh_token') ?? fragmentParams.get('refresh_token');
          if (accessToken && refreshToken) {
            debugLogger.log('verify_link_has_access_token', { t: Date.now() });
            diag('[VERIFY] verify_link_has_access_token — calling setSession');
            debugLogger.log('verify_exchange_start', { flow: 'implicit', t: Date.now() });
            const { error: sessionError } = await supabase.auth.setSession({
              access_token: accessToken,
              refresh_token: refreshToken,
            });
            if (sessionError) {
              debugLogger.log('verify_exchange_error', { flow: 'implicit', error: sessionError.message, t: Date.now() });
              console.error('[VERIFY] verify_exchange_error (implicit):', sessionError.message);
              return;
            }
            debugLogger.log('verify_exchange_success', { flow: 'implicit', t: Date.now() });
            debugLogger.log('verify_session_created', { flow: 'implicit', t: Date.now() });
            diag('[VERIFY] verify_session_created (implicit) — SIGNED_IN will bootstrap, signalling EmailVerifiedScreen');
            setEmailJustVerified(true);
            return;
          }

          // ── Case 3: No usable token ─────────────────────────────────────────
          console.warn('[VERIFY] No PKCE code or access_token found in verification URL');
          console.warn('[VERIFY] queryParams:', Object.fromEntries(parsed.searchParams), '| fragment:', fragment || '(none)');
        } catch (err) {
          console.error('[VERIFY] Deep link verification error:', err);
        }
      }
    };

    const sub = Linking.addEventListener('url', (event) => {
      diag('[DEEPLINK] Event listener fired with URL:', event.url);
      handleUrl(event);
    });
    Linking.getInitialURL().then((url) => {
      if (url) {
        diag('[DEEPLINK] Initial URL present:', url);
        handleUrl({ url });
      } else {
        diag('[DEEPLINK] No initial URL');
      }
    });

    return () => {
      diag('[DEEPLINK] Linking effect cleanup');
      sub.remove();
    };
  }, [setEmailJustVerified, setPasswordResetMode]);

  // Hide native splash once fonts are ready (auth state is handled inside RootNavigator)
  useEffect(() => {
    if (fontsReady) {
      SplashScreen.hideAsync().catch(() => {});
    }
  }, [fontsReady]);

  if (!fontsReady) {
    // Lightweight loading state while startup is pending. On native the
    // splash screen covers this; on web it's the first paint after the
    // entry bundle executes.
    return (
      <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center', backgroundColor: COLORS.primary }}>
        <ActivityIndicator size="large" color="#FFFFFF" />
      </View>
    );
  }

  return (
    <GestureHandlerRootView style={styles.container}>
      <SafeAreaProvider>
        <ErrorBoundary>
          <ToastProvider>
            <NavigationContainer
              ref={navigationRef}
              onReady={handleNavigationReady}
              onStateChange={handleNavigationStateChange}
            >
              <RecaptchaProvider>
                <StatusBar style="dark" />
                <EmailVerificationBanner />
                <RootNavigator />
                <Toast />
                <AnnouncementOverlay />
              </RecaptchaProvider>
            </NavigationContainer>
            {loadWebFonts && <DeferredFonts />}
          </ToastProvider>
        </ErrorBoundary>
      </SafeAreaProvider>
    </GestureHandlerRootView>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
  },
});
