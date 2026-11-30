/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useAuth, useClerk, useSession, useSignIn, useSignUp } from '@clerk/react';
import { LanguageProvider, useLanguage } from './i18n';
import { RoomSplitProvider, useRoomSplit } from './data/store';
import {
  getSafeClerkError,
  isClerkConfigured,
  type ClerkAuthAdapter,
} from './lib/clerk';
import { setSupabaseAccessTokenProvider } from './lib/supabase';
import { Header } from './components/Header';
import { Navigation } from './components/Navigation';
import { AddActionModal } from './components/AddActionModal';
import { AppShellSkeleton } from './components/LoadingSkeleton';
import { WelcomeScreen } from './components/screens/WelcomeScreen';
import { DashboardScreen } from './components/screens/DashboardScreen';
import { ExpensesScreen } from './components/screens/ExpensesScreen';
import { ContributionsScreen } from './components/screens/ContributionsScreen';
import { LoansScreen } from './components/screens/LoansScreen';
import { SettlementScreen } from './components/screens/SettlementScreen';
import { SettingsScreen } from './components/screens/SettingsScreen';

const MainApp: React.FC = () => {
  const { activeGroup, leaveGroup, isAuthLoading, isDataLoading, hasSelectedGroupId } = useRoomSplit();
  const { t } = useLanguage();
  const [currentTab, setCurrentTab] = useState<string>('dashboard');
  const [isQuickAddOpen, setIsQuickAddOpen] = useState<boolean>(false);
  const [isProfileOpen, setIsProfileOpen] = useState<boolean>(false);

  // Modal triggers for specific screens
  const [isAddExpenseOpen, setIsAddExpenseOpen] = useState<boolean>(false);
  const [isConfirmContribOpen, setIsConfirmContribOpen] = useState<boolean>(false);
  const [isNewLoanOpen, setIsNewLoanOpen] = useState<boolean>(false);

  useEffect(() => {
    setCurrentTab('dashboard');
    setIsQuickAddOpen(false);
    setIsProfileOpen(false);
    setIsAddExpenseOpen(false);
    setIsConfirmContribOpen(false);
    setIsNewLoanOpen(false);
  }, [activeGroup?.id]);

  // If no group is currently active, show the skeleton while restoring a saved room or show the Welcome Homepage
  if (!activeGroup) {
    if (hasSelectedGroupId && (isAuthLoading || isDataLoading)) {
      return <AppShellSkeleton isLoading={true} label={t.appName} />;
    }
    return <WelcomeScreen />;
  }

  const handleSelectQuickAction = (
    action: 'expense' | 'contribution' | 'loan' | 'settle'
  ) => {
    if (action === 'expense') {
      setCurrentTab('expenses');
      setIsAddExpenseOpen(true);
    } else if (action === 'contribution') {
      setCurrentTab('contributions');
      setIsConfirmContribOpen(true);
    } else if (action === 'loan') {
      setCurrentTab('loans');
      setIsNewLoanOpen(true);
    } else if (action === 'settle') {
      setCurrentTab('settle');
    }
  };

  return (
    <div className="min-h-screen bg-transparent text-on-surface antialiased flex flex-col items-center relative z-10">
      {/* Centered mobile-first application shell */}
      <div className="w-full max-w-md min-h-screen flex flex-col bg-white/35 shadow-2xl relative border-x border-outline-variant/25">
        {/* Sticky Header with room name, exit back button, language toggle and profile */}
        <Header
          currentTab={currentTab}
          onOpenProfile={() => setIsProfileOpen(true)}
          onLeaveGroup={leaveGroup}
        />

        {/* Scrollable Main Content Canvas */}
        <main className="flex-1 flex flex-col relative w-full px-4 pt-15 pb-24 bg-transparent">
          {currentTab === 'dashboard' && (
            <DashboardScreen
              onNavigateTab={(tab) => setCurrentTab(tab)}
              onOpenQuickAdd={() => setIsQuickAddOpen(true)}
              onOpenAddExpense={() => {
                setCurrentTab('expenses');
                setIsAddExpenseOpen(true);
              }}
            />
          )}

          {currentTab === 'expenses' && (
            <ExpensesScreen
              isAddDrawerOpen={isAddExpenseOpen}
              onCloseAddDrawer={() => setIsAddExpenseOpen(false)}
              onOpenAddDrawer={() => setIsAddExpenseOpen(true)}
            />
          )}

          {currentTab === 'contributions' && (
            <ContributionsScreen
              isConfirmModalOpen={isConfirmContribOpen}
              onCloseConfirmModal={() => setIsConfirmContribOpen(false)}
              onOpenConfirmModal={() => setIsConfirmContribOpen(true)}
            />
          )}

          {currentTab === 'loans' && (
            <LoansScreen
              isNewLoanModalOpen={isNewLoanOpen}
              onCloseNewLoanModal={() => setIsNewLoanOpen(false)}
              onOpenNewLoanModal={() => setIsNewLoanOpen(true)}
            />
          )}

          {currentTab === 'settle' && <SettlementScreen />}
        </main>

        {/* Sticky Bottom Dock Navigation */}
        <Navigation
          currentTab={currentTab}
          onTabChange={(tab) => setCurrentTab(tab)}
          onOpenQuickAdd={() => setIsQuickAddOpen(true)}
        />

        {/* Quick Add Modal */}
        <AddActionModal
          isOpen={isQuickAddOpen}
          onClose={() => setIsQuickAddOpen(false)}
          onSelectAction={handleSelectQuickAction}
        />

        {/* Profile & Admin Settings Sheet */}
        {isProfileOpen && (
          <SettingsScreen onClose={() => setIsProfileOpen(false)} />
        )}
      </div>
    </div>
  );
};

const ClerkRoomSplitBridge: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const { isLoaded: authLoaded, isSignedIn, userId, getToken: getAuthToken } = useAuth();
  const { session } = useSession();
  const clerk = useClerk();
  const { signIn } = useSignIn();
  const { signUp } = useSignUp();

  const clerkRef = useRef(clerk);
  clerkRef.current = clerk;
  const sessionRef = useRef(session);
  sessionRef.current = session;
  const getAuthTokenRef = useRef(getAuthToken);
  getAuthTokenRef.current = getAuthToken;
  const signInRef = useRef(signIn);
  signInRef.current = signIn;
  const signUpRef = useRef(signUp);
  signUpRef.current = signUp;

  const getToken = useCallback(async (): Promise<string | null> => {
    try {
      const activeSession = clerkRef.current.session ?? sessionRef.current;
      if (activeSession) {
        return (await activeSession.getToken()) ?? null;
      }
      return (await getAuthTokenRef.current()) ?? null;
    } catch {
      return null;
    }
  }, []);

  useLayoutEffect(() => {
    setSupabaseAccessTokenProvider(getToken);
    return () => setSupabaseAccessTokenProvider(null);
  }, [getToken]);

  const signUpWithUsernameAndPassword = useCallback(
    async (username: string, password: string) => {
      try {
        if (clerkRef.current.session) {
          await clerkRef.current.signOut();
        }
        const activeSignUp = signUpRef.current;
        if (!activeSignUp) {
          return {
            success: false,
            message: 'Authentication service is still loading. Please try again.',
          };
        }
        if (activeSignUp.id) {
          await activeSignUp.reset();
        }

        const { error: pwErr } = await activeSignUp.password({
          username,
          password,
        });
        if (pwErr) {
          return {
            success: false,
            message: getSafeClerkError(pwErr, 'Unable to create account.', 'register'),
          };
        }

        if (activeSignUp.status !== 'complete') {
          const message = activeSignUp.missingFields?.length
            ? `Clerk requires additional fields (${activeSignUp.missingFields.join(', ')}). Enable Username & Password only and set Email/Phone/Name to optional in Clerk Dashboard.`
            : 'Additional verification is required by Clerk settings. Ensure Email, Phone, and MFA verification are disabled for username-only sign-up.';
          return { success: false, message };
        }

        const { error: finErr } = await activeSignUp.finalize();
        if (finErr) {
          return {
            success: false,
            message: getSafeClerkError(finErr, 'Unable to activate your new session.', 'register'),
          };
        }

        return {
          success: true,
          clerkUserId: activeSignUp.createdUserId || clerkRef.current.user?.id || undefined,
        };
      } catch (err) {
        return {
          success: false,
          message: getSafeClerkError(err, 'Unable to create account.', 'register'),
        };
      }
    },
    []
  );

  const signInWithUsernameAndPassword = useCallback(
    async (username: string, password: string) => {
      try {
        if (clerkRef.current.session) {
          await clerkRef.current.signOut();
        }
        const activeSignIn = signInRef.current;
        if (!activeSignIn) {
          return {
            success: false,
            message: 'Authentication service is still loading. Please try again.',
          };
        }
        if (activeSignIn.id) {
          await activeSignIn.reset();
        }

        const { error: pwErr } = await activeSignIn.password({
          identifier: username,
          password,
        });
        if (pwErr) {
          return {
            success: false,
            message: getSafeClerkError(pwErr, 'Invalid username or password.', 'login'),
          };
        }

        if (activeSignIn.status !== 'complete') {
          return {
            success: false,
            message:
              'Additional verification is required by Clerk settings. Ensure password login with username does not require second factors.',
          };
        }

        const { error: finErr } = await activeSignIn.finalize();
        if (finErr) {
          return {
            success: false,
            message: getSafeClerkError(finErr, 'Unable to complete sign-in.', 'login'),
          };
        }

        return {
          success: true,
          clerkUserId: clerkRef.current.user?.id || undefined,
        };
      } catch (err) {
        return {
          success: false,
          message: getSafeClerkError(err, 'Invalid username or password.', 'login'),
        };
      }
    },
    []
  );

  const signOut = useCallback(async () => {
    try {
      await clerkRef.current.signOut();
    } catch {
      // Ignore Clerk sign-out network errors
    }
  }, []);

  const sessionCreatedAt = session?.createdAt
    ? new Date(session.createdAt).toISOString()
    : null;

  const clerkAuth = useMemo<ClerkAuthAdapter>(
    () => ({
      isLoaded: authLoaded,
      isSignedIn: Boolean(isSignedIn),
      userId: userId ?? null,
      sessionCreatedAt,
      getToken,
      signUpWithUsernameAndPassword,
      signInWithUsernameAndPassword,
      signOut,
    }),
    [
      authLoaded,
      isSignedIn,
      userId,
      sessionCreatedAt,
      getToken,
      signUpWithUsernameAndPassword,
      signInWithUsernameAndPassword,
      signOut,
    ]
  );

  return <RoomSplitProvider clerkAuth={clerkAuth}>{children}</RoomSplitProvider>;
};

export default function App() {
  return (
    <LanguageProvider>
      <div className="min-h-screen bg-background relative">
        {isClerkConfigured ? (
          <ClerkRoomSplitBridge>
            <MainApp />
          </ClerkRoomSplitBridge>
        ) : (
          <RoomSplitProvider clerkAuth={null}>
            <MainApp />
          </RoomSplitProvider>
        )}
      </div>
    </LanguageProvider>
  );
}
