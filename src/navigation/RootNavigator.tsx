import React, { Suspense, lazy } from 'react';
import { View, ActivityIndicator, StyleSheet } from 'react-native';
import { createNativeStackNavigator } from '@react-navigation/native-stack';
import { useAuthStore } from '../stores/authStore';
import { RootStackParamList } from './types';
import { COLORS } from '../constants/theme';
import { isStaff } from '../utils/roleUtils';
import AuthNavigator from './AuthNavigator';
import { debugLogger } from '../services/debugLogger';
import { diag } from '../lib/diag';

// Role navigators and post-auth screens are lazily imported so the
// production web bundle splits them out of the entry chunk — the cold
// path only ships what Login + session restore need. On native Metro
// resolves import() inline, so behavior there is unchanged.
const ProfileCompletionScreen = lazy(() => import('../screens/auth/ProfileCompletionScreen'));
const CustomerNavigator = lazy(() => import('./CustomerNavigator'));
const ProviderNavigator = lazy(() => import('./ProviderNavigator'));
const AdminNavigator = lazy(() => import('./AdminNavigator'));
const EmailVerifiedScreen = lazy(() => import('../screens/auth/EmailVerifiedScreen'));
const ResetPasswordScreen = lazy(() => import('../screens/auth/ResetPasswordScreen'));
const StaffChangePasswordScreen = lazy(() => import('../screens/auth/StaffChangePasswordScreen'));

const Stack = createNativeStackNavigator<RootStackParamList>();

function RootLoading() {
  return (
    <View style={styles.loading}>
      <ActivityIndicator size="large" color={COLORS.primary} />
    </View>
  );
}

function isProfileComplete(user: { accepted_terms_at: string | null; role: string } | null): boolean {
  if (!user) return false;
  // Staff accounts skip marketplace onboarding entirely
  if (user.role === 'moderator' || user.role === 'support_agent' || user.role === 'operations_staff') {
    return true;
  }
  // Profile is incomplete if user hasn't accepted terms (first-time Google sign-in)
  return user.accepted_terms_at != null;
}

export default function RootNavigator() {
  const { user, isInitialized, isAuthenticating, emailJustVerified, passwordResetMode, mustChangePassword } = useAuthStore();

  if (!isInitialized || isAuthenticating) {
    return <RootLoading />;
  }

  const profileComplete = isProfileComplete(user);
  const isStaffRole = isStaff(user?.role);

  const decision = {
    isInitialized,
    isAuthenticating,
    hasUser: !!user,
    userId: user?.id ?? null,
    email: user?.email ?? null,
    role: user?.role ?? null,
    mustChangePassword: user?.must_change_password ?? null,
    isStaffRole,
    emailVerified: user?.email_verified ?? null,
    acceptedTerms: user?.accepted_terms_at ?? null,
    profileComplete,
    emailJustVerified,
    passwordResetMode,
    storeMustChangePassword: mustChangePassword,
  };

  diag('[ROOT DECISION]', decision);
  debugLogger.log('RootNavigator_decision', decision);
  diag('[ROOT DIAGNOSTIC]', {
    role: user?.role,
    must_change_password: user?.must_change_password,
    isStaffRole,
    isProfileComplete: profileComplete,
    selectedRootRoute: null,
  });

  let screenName = '';
  if (passwordResetMode) {
    screenName = 'ResetPasswordScreen';
  } else if (!user) {
    screenName = 'AuthNavigator';
  } else if (mustChangePassword) {
    screenName = 'MustChangePasswordScreen';
  } else if (isStaffRole) {
    screenName = 'AdminNavigator';
  } else if (emailJustVerified) {
    screenName = 'EmailVerifiedScreen';
  } else if (!profileComplete) {
    screenName = 'ProfileCompletionScreen';
  } else if (user.role === 'customer') {
    screenName = 'CustomerNavigator';
  } else if (user.role === 'provider') {
    screenName = 'ProviderNavigator';
  } else {
    screenName = 'AdminNavigator';
  }

  diag('[ROOT DIAGNOSTIC]', {
    role: user?.role,
    must_change_password: user?.must_change_password,
    isStaffRole,
    isProfileComplete: profileComplete,
    selectedRootRoute: screenName,
  });

  debugLogger.log('RootNavigator_screen', { screen: screenName });
  diag('[ROOT SCREEN]', screenName);

  return (
    <Suspense fallback={<RootLoading />}>
    <Stack.Navigator screenOptions={{ headerShown: false }}>
      {passwordResetMode ? (
        <Stack.Screen name="ResetPassword" component={ResetPasswordScreen} />
      ) : !user ? (
        <Stack.Screen name="Auth" component={AuthNavigator} />
      ) : mustChangePassword ? (
        <Stack.Screen name="MustChangePassword" component={StaffChangePasswordScreen} />
      ) : isStaffRole ? (
        <Stack.Screen name="Admin" component={AdminNavigator} />
      ) : emailJustVerified ? (
        <Stack.Screen name="EmailVerified" component={EmailVerifiedScreen} />
      ) : !profileComplete ? (
        <Stack.Screen name="ProfileCompletion" component={ProfileCompletionScreen} />
      ) : user.role === 'customer' ? (
        <Stack.Screen name="Customer" component={CustomerNavigator} />
      ) : user.role === 'provider' ? (
        <Stack.Screen name="Provider" component={ProviderNavigator} />
      ) : (
        <Stack.Screen name="Admin" component={AdminNavigator} />
      )}
    </Stack.Navigator>
    </Suspense>
  );
}

const styles = StyleSheet.create({
  loading: {
    flex: 1,
    justifyContent: 'center',
    alignItems: 'center',
    backgroundColor: COLORS.background,
  },
});
