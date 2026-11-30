import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  ActivityItem,
  Contribution,
  CreateAdditionalFundInput,
  CustomizeFundInput,
  DepartedMemberWriteOff,
  Expense,
  ExpenseInput,
  FinancialArchiveSnapshots,
  FundAdjustment,
  FundAdjustmentType,
  FundRequest,
  Group,
  GroupFinancialSummary,
  GroupFund,
  GroupFundSummary,
  GroupLoanSummary,
  GroupSettingsUpdateInput,
  ManageMemberFundInput,
  Member,
  PersonalLoan,
  SettlementTransfer,
  UniversityStage,
  UserAccount,
} from '../types';
import {
  calculateGroupFinancialSummary,
  calculateGroupFundBreakdowns,
  calculateGroupLoanSummary,
  EMPTY_FINANCIAL_SUMMARY,
  EMPTY_LOAN_SUMMARY,
} from '../utils/calculations';
import { canApproveFundRequests } from '../utils/permissions';
import {
  claimActionLock,
  isAccountExpired,
  sanitizePhone,
  sanitizeText,
  validateDescription,
  validateFinancialAmount,
  validatePasswordStrength,
} from '../utils/security';
import {
  validateCoAdminChange,
  validateContributionPayload,
  validateCreateAdditionalFundPayload,
  validateCustomizeFundPayload,
  validateExpenseDelete,
  validateExpenseEdit,
  validateExpensePayload,
  validateFundAdjustmentPayload,
  validateFundRequestReview,
  validateLoanPayload,
  validateLoanRepaymentReview,
  validateLoanRepaymentSubmission,
  validateManageMemberFundPayload,
  validateRemoveMember,
  validateSettlementPayload,
  validateTransferOwnership,
  applyGroupSettingsUpdate,
} from './storeLogic';
import type { ClerkAuthAdapter } from '../lib/clerk';
import { isSupabaseConfigured } from '../lib/supabase';
import {
  confirmContributionRpc,
  createAdditionalFundRpc,
  createExpenseRpc,
  createFundAdjustmentRpc,
  createGroupRpc,
  createLoanRpc,
  cancelFundRequestDirect,
  customizeGroupFundRpc,
  deleteExpenseRpc,
  fetchUserGroupsAndData,
  getCurrentSessionAndProfile,
  joinGroupRpc,
  leaveGroupMembershipRpc,
  loginWithUsernameAndPassword,
  manageMemberFundRpc,
  recordSettlementRpc,
  registerWithUsernameAndPassword,
  removeGroupMemberRpc,
  reviewFundRequestRpc,
  reviewLoanRepaymentRpc,
  setMemberRoleRpc,
  submitFundRequestDirect,
  submitLoanRepaymentRpc,
  subscribeToGroupChanges,
  transferGroupOwnershipRpc,
  updateExpenseRpc,
  updateFundRequestDirect,
  updateGroupSettingsRpc,
  updateUserProfile,
} from '../services/supabaseService';
import {
  previewCancelFundRequest,
  previewConfirmContribution,
  previewCreateAdditionalFund,
  previewCreateExpense,
  previewCreateFundAdjustment,
  previewCreateGroup,
  previewCreateLoan,
  previewCustomizeGroupFund,
  previewDeleteExpense,
  previewFetchUserGroupsAndData,
  previewGetCurrentSessionAndProfile,
  previewJoinGroup,
  previewLeaveGroupMembership,
  previewLoginAccount,
  previewManageMemberFund,
  previewRecordSettlement,
  previewRegisterAccount,
  previewRemoveGroupMember,
  previewReviewFundRequest,
  previewReviewLoanRepayment,
  previewSetMemberRole,
  previewSignOut,
  previewSubmitFundRequest,
  previewSubmitLoanRepayment,
  previewTransferGroupOwnership,
  previewUpdateExpense,
  previewUpdateFundRequest,
  previewUpdateGroupSettings,
  previewUpdateProfile,
} from '../services/localPreviewService';

interface RoomSplitContextType {
  supabaseConfigured: boolean;
  authConfigured: boolean;
  isAuthLoading: boolean;
  isDataLoading: boolean;
  hasSelectedGroupId: boolean;
  groups: Group[];
  authorizedGroups: Group[];
  activeGroup: Group | null;
  currentMember: Member | null;
  userAccount: UserAccount | null;
  registerAccount: (
    fullName: string,
    username: string,
    password: string,
    universityStage: UniversityStage
  ) => Promise<{ success: boolean; account?: UserAccount; message?: string }>;
  loginAccount: (
    username: string,
    password: string
  ) => Promise<{ success: boolean; account?: UserAccount; message?: string }>;
  clearUserAccount: () => Promise<void>;
  switchAccount: () => Promise<void>;
  groupFunds: GroupFund[];
  fundBreakdowns: {
    primaryFund: GroupFund;
    funds: GroupFundSummary[];
    byFundId: Record<string, GroupFundSummary>;
  };
  contributions: Contribution[];
  fundRequests: FundRequest[];
  fundAdjustments: FundAdjustment[];
  expenses: Expense[];
  loans: PersonalLoan[];
  departedWriteOffs: DepartedMemberWriteOff[];
  activities: ActivityItem[];
  financialSummary: GroupFinancialSummary;
  loanSummary: GroupLoanSummary;
  switchGroup: (groupId: string) => boolean;
  leaveGroup: () => void;
  leaveGroupMembership: (groupId: string) => Promise<{ success: boolean; message?: string }>;
  createGroup: (
    name: string,
    password: string,
    initialFund: number,
    currency: 'IQD' | 'USD' | 'EUR',
    adminProfile: { name: string; phone: string; roomNumber: string },
    description?: string
  ) => Promise<{ success: boolean; group?: Group; message?: string }>;
  verifyGroupCredentials: (
    code: string,
    password: string
  ) => Promise<{
    valid: boolean;
    group?: Group;
    member?: Member;
    needsProfile?: boolean;
    error?: string;
    retryAfterSeconds?: number;
  }>;
  joinGroup: (
    code: string,
    password: string,
    memberProfile?: { name: string; phone: string; roomNumber: string }
  ) => Promise<{
    success: boolean;
    message?: string;
    group?: Group;
    retryAfterSeconds?: number;
  }>;
  updateGroupSettings: (
    data: GroupSettingsUpdateInput
  ) => Promise<{ success: boolean; message?: string }>;
  updateMemberProfile: (
    name: string,
    phone: string,
    roomNumber: string,
    universityStage?: UniversityStage
  ) => Promise<{ success: boolean; message?: string }>;
  addCoAdmin: (memberId: string) => Promise<boolean>;
  removeCoAdmin: (memberId: string) => Promise<boolean>;
  removeGroupMember: (targetMemberId: string) => Promise<{ success: boolean; message?: string }>;
  transferMainOwnership: (newOwnerId: string) => Promise<{ success: boolean; message?: string }>;
  confirmContribution: (
    memberId: string,
    amountReceived: number,
    notes?: string
  ) => Promise<{ success: boolean; message: string }>;
  requestFundContribution: (
    amount: number,
    notes?: string
  ) => Promise<{ success: boolean; message: string }>;
  updateFundRequest: (
    requestId: string,
    amount: number,
    notes?: string
  ) => Promise<{ success: boolean; message: string }>;
  cancelFundRequest: (requestId: string) => Promise<{ success: boolean; message: string }>;
  reviewFundRequest: (
    requestId: string,
    decision: 'approved' | 'rejected'
  ) => Promise<{ success: boolean; message: string }>;
  customizeGroupFund: (
    fundId: string,
    input: CustomizeFundInput
  ) => Promise<{ success: boolean; message: string; fundId?: string }>;
  createAdditionalFund: (
    input: CreateAdditionalFundInput
  ) => Promise<{ success: boolean; message: string; fundId?: string }>;
  manageMemberFund: (
    input: ManageMemberFundInput
  ) => Promise<{ success: boolean; message: string; adjustmentId?: string }>;
  adjustGroupFund: (
    adjustmentType: FundAdjustmentType,
    amount: number,
    reason: string,
    recipientId?: string,
    date?: string,
    fundId?: string
  ) => Promise<{ success: boolean; message: string }>;
  addExpense: (expense: ExpenseInput) => Promise<{ success: boolean; message: string }>;
  updateExpense: (
    expenseId: string,
    expense: ExpenseInput
  ) => Promise<{ success: boolean; message: string }>;
  deleteExpense: (expenseId: string) => Promise<{ success: boolean; message: string }>;
  recordLoan: (
    borrowerId: string,
    lenderId: string,
    amount: number,
    description: string,
    date: string
  ) => Promise<{ success: boolean; message: string }>;
  submitLoanRepayment: (
    loanId: string,
    amount: number,
    date: string,
    note?: string
  ) => Promise<{ success: boolean; message: string }>;
  reviewLoanRepayment: (
    loanId: string,
    repaymentId: string,
    decision: 'confirmed' | 'rejected'
  ) => Promise<{ success: boolean; message: string }>;
  recordSettlementTransfer: (
    fromMemberId: string,
    toMemberId: string,
    amount: number
  ) => Promise<{ success: boolean; message: string }>;
  resetToDefaultData: () => Promise<void>;
}

const RoomSplitContext = createContext<RoomSplitContextType | undefined>(undefined);

/**
 * Only harmless UI preferences are stored in localStorage:
 * - `roomsplit_language_v4` (managed in i18n/index.tsx)
 * - `roomsplit_ui_last_group` (remembers last active room tab UUID; server RLS still enforces membership)
 */
const UI_PREF_LAST_GROUP_KEY = 'roomsplit_ui_last_group';

const LEGACY_SHARED_STORAGE_KEYS = [
  'roomsplit_groups_v4',
  'roomsplit_active_group_id_v4',
  'roomsplit_current_user_id_v4',
  'roomsplit_user_account_v4',
  'roomsplit_sessions_v4',
  'roomsplit_contributions_v4',
  'roomsplit_fund_requests_v4',
  'roomsplit_expenses_v4',
  'roomsplit_loans_v4',
  'roomsplit_settlements_v4',
  'roomsplit_activities_v4',
];

function purgeSharedLocalStorage(clearPreviewKeys: boolean): void {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return;
    const keysToRemove: string[] = [...LEGACY_SHARED_STORAGE_KEYS];
    for (let i = 0; i < window.localStorage.length; i++) {
      const key = window.localStorage.key(i);
      const isPreviewKey = Boolean(key && key.startsWith('roomsplit_preview_'));
      if (
        key &&
        key.startsWith('roomsplit_') &&
        key !== 'roomsplit_language_v4' &&
        key !== UI_PREF_LAST_GROUP_KEY &&
        (clearPreviewKeys || !isPreviewKey)
      ) {
        keysToRemove.push(key);
      }
    }
    Array.from(new Set(keysToRemove)).forEach((k) => window.localStorage.removeItem(k));
  } catch {
    // Ignore storage access errors
  }
}

function readUiLastGroupId(): string | null {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return null;
    const val = window.localStorage.getItem(UI_PREF_LAST_GROUP_KEY);
    return val && typeof val === 'string' ? val : null;
  } catch {
    return null;
  }
}

function writeUiLastGroupId(groupId: string | null): void {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return;
    if (groupId) {
      window.localStorage.setItem(UI_PREF_LAST_GROUP_KEY, groupId);
    } else {
      window.localStorage.removeItem(UI_PREF_LAST_GROUP_KEY);
    }
  } catch {
    // Ignore storage access errors
  }
}

interface RoomSplitProviderProps {
  children: React.ReactNode;
  clerkAuth?: ClerkAuthAdapter | null;
}

export const RoomSplitProvider: React.FC<RoomSplitProviderProps> = ({
  children,
  clerkAuth = null,
}) => {
  purgeSharedLocalStorage(isSupabaseConfigured);
  const authConfigured = !isSupabaseConfigured || Boolean(clerkAuth);

  const [isAuthLoading, setIsAuthLoading] = useState<boolean>(true);
  const [isDataLoading, setIsDataLoading] = useState<boolean>(false);
  const hasHydratedUserRef = useRef<string | null>(null);
  const [groups, setGroups] = useState<Group[]>([]);
  const [groupFunds, setGroupFunds] = useState<GroupFund[]>([]);
  const [activeGroupId, setActiveGroupId] = useState<string | null>(() => readUiLastGroupId());
  const [userAccount, setUserAccount] = useState<UserAccount | null>(null);
  const [contributions, setContributions] = useState<Contribution[]>([]);
  const [fundRequests, setFundRequests] = useState<FundRequest[]>([]);
  const [fundAdjustments, setFundAdjustments] = useState<FundAdjustment[]>([]);
  const [expenses, setExpenses] = useState<Expense[]>([]);
  const [loans, setLoans] = useState<PersonalLoan[]>([]);
  const [settlementTransfers, setSettlementTransfers] = useState<SettlementTransfer[]>([]);
  const [departedWriteOffs, setDepartedWriteOffs] = useState<DepartedMemberWriteOff[]>([]);
  const [activities, setActivities] = useState<ActivityItem[]>([]);
  const [archiveSnapshots, setArchiveSnapshots] = useState<FinancialArchiveSnapshots>({});

  const clearDomainState = useCallback(() => {
    hasHydratedUserRef.current = null;
    setIsDataLoading(false);
    setGroups([]);
    setGroupFunds([]);
    setContributions([]);
    setFundRequests([]);
    setFundAdjustments([]);
    setExpenses([]);
    setLoans([]);
    setSettlementTransfers([]);
    setDepartedWriteOffs([]);
    setActivities([]);
    setArchiveSnapshots({});
  }, []);

  const hydrateForUser = useCallback(
    async (userId: string) => {
      const isInitialForUser = hasHydratedUserRef.current !== userId;
      if (isInitialForUser) {
        setIsDataLoading(true);
      }
      try {
        const bundle = isSupabaseConfigured
          ? await fetchUserGroupsAndData(userId)
          : await previewFetchUserGroupsAndData(userId);
        setGroups(bundle.groups);
        setGroupFunds(bundle.groupFunds || []);
        setContributions(bundle.contributions);
        setFundRequests(bundle.fundRequests);
        setFundAdjustments(bundle.fundAdjustments || []);
        setExpenses(bundle.expenses);
        setLoans(bundle.loans);
        setSettlementTransfers(bundle.settlementTransfers);
        setDepartedWriteOffs(bundle.departedWriteOffs || []);
        setActivities(bundle.activities);
        setArchiveSnapshots(bundle.archiveSnapshots || {});
        return bundle;
      } catch {
        return null;
      } finally {
        hasHydratedUserRef.current = userId;
        if (isInitialForUser) {
          setIsDataLoading(false);
        }
      }
    },
    []
  );

  // Sync harmless UI preference for last active room
  useEffect(() => {
    writeUiLastGroupId(activeGroupId);
  }, [activeGroupId]);

  const isSigningUpRef = useRef<boolean>(false);
  const userIdRef = useRef<string | null>(null);
  userIdRef.current = userAccount?.id || null;
  const clerkAuthRef = useRef<ClerkAuthAdapter | null>(clerkAuth);
  clerkAuthRef.current = clerkAuth;

  const clearUserAccount = useCallback(async (): Promise<void> => {
    hasHydratedUserRef.current = null;
    setIsDataLoading(false);
    if (isSupabaseConfigured) {
      await clerkAuthRef.current?.signOut();
    } else {
      await previewSignOut();
    }
    setUserAccount(null);
    setActiveGroupId(null);
    writeUiLastGroupId(null);
    clearDomainState();
  }, [clearDomainState]);

  const clerkLoaded = clerkAuth?.isLoaded ?? false;
  const clerkSignedIn = clerkAuth?.isSignedIn ?? false;
  const clerkUserId = clerkAuth?.userId ?? null;

  // Bootstrap Clerk + Supabase Third-Party Auth session (or local preview session when env vars are not set)
  useEffect(() => {
    let mounted = true;

    if (!isSupabaseConfigured) {
      (async () => {
        try {
          const { userId, profile } = await previewGetCurrentSessionAndProfile();
          if (!mounted) return;
          if (userId && profile && !isAccountExpired(profile.accountExpiresAt)) {
            setUserAccount(profile);
            await hydrateForUser(userId);
          } else {
            if (profile && isAccountExpired(profile.accountExpiresAt)) {
              await previewSignOut();
            }
            setUserAccount(null);
            clearDomainState();
          }
        } finally {
          if (mounted) setIsAuthLoading(false);
        }
      })();
      return () => {
        mounted = false;
      };
    }

    const activeClerk = clerkAuthRef.current;
    if (!activeClerk) {
      setUserAccount(null);
      clearDomainState();
      setIsAuthLoading(false);
      return () => {
        mounted = false;
      };
    }

    if (!clerkLoaded) {
      setIsAuthLoading(true);
      return () => {
        mounted = false;
      };
    }

    if (!clerkSignedIn) {
      if (!isSigningUpRef.current) {
        setUserAccount(null);
        setActiveGroupId(null);
        clearDomainState();
      }
      setIsAuthLoading(false);
      return () => {
        mounted = false;
      };
    }

    const syncFromAuth = async () => {
      try {
        const { userId, profile } = await getCurrentSessionAndProfile(clerkAuthRef.current);
        if (!mounted || isSigningUpRef.current) return;
        if (userId && profile && !isAccountExpired(profile.accountExpiresAt)) {
          setUserAccount(profile);
          await hydrateForUser(userId);
        } else {
          setUserAccount(null);
          clearDomainState();
        }
      } finally {
        if (mounted) setIsAuthLoading(false);
      }
    };

    syncFromAuth();

    return () => {
      mounted = false;
    };
  }, [clerkLoaded, clerkSignedIn, clerkUserId, hydrateForUser, clearDomainState]);

  // Live Supabase Realtime sync across roommates in authorized groups

  useEffect(() => {
    if (!isSupabaseConfigured || !userAccount?.id) return;
    return subscribeToGroupChanges(userAccount.id, async () => {
      if (!userIdRef.current) return;
      const { userId, profile } = await getCurrentSessionAndProfile(clerkAuthRef.current);
      if (!userId || !profile || isAccountExpired(profile.accountExpiresAt)) {
        await clearUserAccount();
        return;
      }
      setUserAccount(profile);
      await hydrateForUser(userId);
    });
  }, [userAccount?.id, hydrateForUser, clearUserAccount]);

  // Strict authorization: activeGroup & currentMember only resolve when authenticated user is a verified member
  const candidateActiveGroup = groups.find((g) => g.id === activeGroupId) || null;
  const currentMember =
    candidateActiveGroup && userAccount
      ? candidateActiveGroup.members.find((m) => m.id === userAccount.id) || null
      : null;
  const activeGroup = currentMember ? candidateActiveGroup : null;

  const authorizedGroups = useMemo(() => {
    if (!userAccount) return [];
    return groups.filter((g) => g.members.some((m) => m.id === userAccount.id));
  }, [groups, userAccount]);

  const financialSummary = activeGroup
    ? calculateGroupFinancialSummary(
        activeGroup,
        contributions,
        expenses,
        loans,
        settlementTransfers,
        fundAdjustments,
        departedWriteOffs,
        archiveSnapshots
      )
    : EMPTY_FINANCIAL_SUMMARY;

  const fundBreakdowns = useMemo(
    () =>
      calculateGroupFundBreakdowns(
        activeGroup,
        groupFunds,
        contributions,
        expenses,
        fundAdjustments,
        archiveSnapshots
      ),
    [activeGroup, groupFunds, contributions, expenses, fundAdjustments, archiveSnapshots]
  );

  const loanSummary = activeGroup
    ? calculateGroupLoanSummary(activeGroup, loans, archiveSnapshots)
    : EMPTY_LOAN_SUMMARY;

  const registerAccount = async (
    fullName: string,
    username: string,
    password: string,
    universityStage: UniversityStage
  ): Promise<{ success: boolean; account?: UserAccount; message?: string }> => {
    if (isSupabaseConfigured && !clerkAuthRef.current) {
      return {
        success: false,
        message: 'Clerk authentication is not configured yet. Add VITE_CLERK_PUBLISHABLE_KEY.',
      };
    }
    isSigningUpRef.current = true;
    try {
      const res = isSupabaseConfigured
        ? await registerWithUsernameAndPassword(
            fullName,
            username,
            password,
            universityStage,
            clerkAuthRef.current
          )
        : await previewRegisterAccount(fullName, username, password, universityStage);
      if (!res.success || !res.account) {
        return { success: false, message: res.message || 'Unable to create account.' };
      }

      setUserAccount(res.account);
      await hydrateForUser(res.account.id);
      return { success: true, account: res.account };
    } finally {
      isSigningUpRef.current = false;
    }
  };

  const loginAccount = async (
    username: string,
    password: string
  ): Promise<{ success: boolean; account?: UserAccount; message?: string }> => {
    if (isSupabaseConfigured && !clerkAuthRef.current) {
      return {
        success: false,
        message: 'Clerk authentication is not configured yet. Add VITE_CLERK_PUBLISHABLE_KEY.',
      };
    }
    isSigningUpRef.current = true;
    try {
      const res = isSupabaseConfigured
        ? await loginWithUsernameAndPassword(username, password, clerkAuthRef.current)
        : await previewLoginAccount(username, password);
      if (!res.success || !res.account) {
        return { success: false, message: res.message || 'Invalid username or password.' };
      }

      setUserAccount(res.account);
      await hydrateForUser(res.account.id);
      return { success: true, account: res.account };
    } finally {
      isSigningUpRef.current = false;
    }
  };

  useEffect(() => {
    if (userAccount && isAccountExpired(userAccount.accountExpiresAt)) {
      void clearUserAccount();
    }
  }, [userAccount, clearUserAccount]);

  const switchAccount = async (): Promise<void> => {
    await clearUserAccount();
  };

  const switchGroup = (groupId: string): boolean => {
    if (!userAccount) return false;
    const targetGroup = groups.find((g) => g.id === groupId);
    if (!targetGroup) return false;

    const isMember = targetGroup.members.some((m) => m.id === userAccount.id);
    if (!isMember) return false;

    setActiveGroupId(groupId);
    return true;
  };

  const leaveGroup = () => {
    setActiveGroupId(null);
  };

  const leaveGroupMembership = async (
    groupId: string
  ): Promise<{ success: boolean; message?: string }> => {
    if (!userAccount) {
      return { success: false, message: 'Please log in first.' };
    }
    const targetGroup = groups.find((g) => g.id === groupId);
    if (!targetGroup) {
      return { success: false, message: 'Group not found.' };
    }
    if (targetGroup.mainAdminId === userAccount.id) {
      return { success: false, message: 'Main Admin cannot leave their own group.' };
    }

    const res = isSupabaseConfigured
      ? await leaveGroupMembershipRpc(groupId)
      : await previewLeaveGroupMembership(userAccount.id, groupId);

    if (!res.success) {
      return { success: false, message: res.message || 'Unable to leave group.' };
    }

    if (activeGroupId === groupId) {
      setActiveGroupId(null);
    }
    await hydrateForUser(userAccount.id);
    return { success: true, message: res.message };
  };

  const createGroup = async (
    name: string,
    password: string,
    initialFund: number,
    currency: 'IQD' | 'USD' | 'EUR' = 'IQD',
    adminProfile: { name: string; phone: string; roomNumber: string },
    description: string = ''
  ): Promise<{ success: boolean; group?: Group; message?: string }> => {
    if (!claimActionLock('createGroup', 1000)) {
      return { success: false, message: 'Please wait a moment before submitting again.' };
    }

    const cleanName = sanitizeText(name, 80);
    if (!cleanName) {
      return { success: false, message: 'Please enter a valid group name.' };
    }

    const descCheck = validateDescription(description, { required: false });
    if (!descCheck.valid) {
      return { success: false, message: descCheck.message || 'Please enter a valid description.' };
    }

    const passCheck = validatePasswordStrength(password);
    if (!passCheck.valid) {
      return {
        success: false,
        message:
          passCheck.reason === 'too_long'
            ? 'Password is too long.'
            : 'Password must be at least 4 characters long.',
      };
    }

    const fundCheck = validateFinancialAmount(initialFund || 0, { allowZero: true });
    if (!fundCheck.valid) {
      return { success: false, message: 'Initial fund must be a valid non-negative number.' };
    }

    if (!userAccount) {
      return { success: false, message: 'Please log in or create an account first.' };
    }

    const res = isSupabaseConfigured
      ? await createGroupRpc(
          cleanName,
          password.trim(),
          fundCheck.value,
          currency,
          descCheck.value
        )
      : await previewCreateGroup(
          userAccount.id,
          cleanName,
          password.trim(),
          fundCheck.value,
          currency,
          descCheck.value
        );

    if (!res.success || !res.groupId) {
      return { success: false, message: res.message || 'Unable to create group.' };
    }

    const bundle = await hydrateForUser(userAccount.id);
    const createdGroup = bundle?.groups.find((g) => g.id === res.groupId);
    setActiveGroupId(res.groupId);
    return { success: true, group: createdGroup };
  };

  const verifyGroupCredentials = async (
    code: string,
    password: string
  ): Promise<{
    valid: boolean;
    group?: Group;
    member?: Member;
    needsProfile?: boolean;
    error?: string;
    retryAfterSeconds?: number;
  }> => {
    const res = await joinGroup(code, password);
    if (!res.success || !res.group) {
      return {
        valid: false,
        error: res.message,
        retryAfterSeconds: res.retryAfterSeconds,
      };
    }
    const member = res.group.members.find((m) => m.id === userAccount?.id);
    return { valid: true, group: res.group, member, needsProfile: false };
  };

  const joinGroup = async (
    code: string,
    password: string,
    _profile?: { name: string; phone: string; roomNumber: string }
  ): Promise<{
    success: boolean;
    message?: string;
    group?: Group;
    retryAfterSeconds?: number;
  }> => {
    const cleanCode = sanitizeText(code, 20).toUpperCase();
    if (!cleanCode) {
      return { success: false, message: 'Please enter a room code (e.g. RS-6582).' };
    }

    if (!claimActionLock(`join:${cleanCode}`, 700)) {
      return { success: false, message: 'Please wait a moment before trying again.' };
    }

    if (!userAccount) {
      return { success: false, message: 'Please log in or create an account first to join the room.' };
    }

    const rpcRes = isSupabaseConfigured
      ? await joinGroupRpc(cleanCode, password)
      : await previewJoinGroup(userAccount.id, cleanCode, password);
    if (!rpcRes.success || !rpcRes.groupId) {
      return {
        success: false,
        message: rpcRes.message || 'Invalid room code or password.',
        retryAfterSeconds: rpcRes.retryAfterSeconds,
      };
    }

    const bundle = await hydrateForUser(userAccount.id);
    const joinedGroup = bundle?.groups.find((g) => g.id === rpcRes.groupId);
    setActiveGroupId(rpcRes.groupId);

    return { success: true, group: joinedGroup };
  };

  const updateGroupSettings = async (
    data: GroupSettingsUpdateInput
  ): Promise<{ success: boolean; message?: string }> => {
    if (!activeGroup || !currentMember || !userAccount) {
      return { success: false, message: 'No active authorized group session.' };
    }

    if (data.newPassword && data.newPassword.trim().length > 0) {
      const passCheck = validatePasswordStrength(data.newPassword);
      if (!passCheck.valid) {
        return {
          success: false,
          message:
            passCheck.reason === 'too_long'
              ? 'Password is too long.'
              : 'Password must be at least 4 characters long.',
        };
      }
    }

    const check = applyGroupSettingsUpdate(activeGroup, currentMember, data);
    if (!check.valid) {
      return { success: false, message: check.message };
    }

    const settingsPayload: GroupSettingsUpdateInput = {
      name: data.name !== undefined ? check.data.name : undefined,
      description: data.description !== undefined ? check.data.description : undefined,
      newPassword: data.newPassword?.trim() || undefined,
      expectedContributionPerMember: data.expectedContributionPerMember,
    };
    const res = isSupabaseConfigured
      ? await updateGroupSettingsRpc(activeGroup.id, settingsPayload)
      : await previewUpdateGroupSettings(userAccount.id, activeGroup.id, settingsPayload);

    if (!res.success) {
      return { success: false, message: res.message || 'Unable to update group settings.' };
    }

    await hydrateForUser(userAccount.id);
    return { success: true };
  };

  const updateMemberProfile = async (
    name: string,
    phone: string,
    roomNumber: string,
    universityStage?: UniversityStage
  ): Promise<{ success: boolean; message?: string }> => {
    const cleanName = sanitizeText(name, 80);
    const cleanPhone = sanitizePhone(phone);
    const cleanRoom = sanitizeText(roomNumber, 40);

    if (!cleanName) {
      return { success: false, message: 'Full name is required.' };
    }
    if (!userAccount) {
      return { success: false, message: 'Please log in first.' };
    }

    const res = isSupabaseConfigured
      ? await updateUserProfile(cleanName, cleanPhone, cleanRoom, universityStage)
      : await previewUpdateProfile(userAccount.id, cleanName, cleanPhone, cleanRoom, universityStage);
    if (!res.success || !res.account) {
      return { success: false, message: res.message || 'Could not update profile.' };
    }

    setUserAccount(res.account);
    await hydrateForUser(res.account.id);
    return { success: true };
  };

  const addCoAdmin = async (memberId: string): Promise<boolean> => {
    const check = validateCoAdminChange(activeGroup, currentMember, memberId);
    if (!check.valid || !activeGroup || !userAccount) return false;

    const ok = isSupabaseConfigured
      ? await setMemberRoleRpc(activeGroup.id, memberId, 'co_admin')
      : await previewSetMemberRole(userAccount.id, activeGroup.id, memberId, 'co_admin');
    if (ok) {
      await hydrateForUser(userAccount.id);
    }
    return ok;
  };

  const removeCoAdmin = async (memberId: string): Promise<boolean> => {
    const check = validateCoAdminChange(activeGroup, currentMember, memberId);
    if (!check.valid || !activeGroup || !userAccount) return false;

    const ok = isSupabaseConfigured
      ? await setMemberRoleRpc(activeGroup.id, memberId, 'member')
      : await previewSetMemberRole(userAccount.id, activeGroup.id, memberId, 'member');
    if (ok) {
      await hydrateForUser(userAccount.id);
    }
    return ok;
  };

  const removeGroupMember = async (
    targetMemberId: string
  ): Promise<{ success: boolean; message?: string }> => {
    const check = validateRemoveMember(activeGroup, currentMember, targetMemberId);
    if (!check.valid || !activeGroup || !userAccount) {
      return { success: false, message: check.valid ? 'Unauthorized.' : check.message };
    }

    if (!claimActionLock(`remove-member:${activeGroup.id}:${targetMemberId}`, 800)) {
      return { success: false, message: 'Please wait a moment before trying again.' };
    }

    const res = isSupabaseConfigured
      ? await removeGroupMemberRpc(activeGroup.id, targetMemberId)
      : await previewRemoveGroupMember(userAccount.id, activeGroup.id, targetMemberId);

    if (res.success) {
      await hydrateForUser(userAccount.id);
    }
    return res;
  };

  const transferMainOwnership = async (
    newOwnerId: string
  ): Promise<{ success: boolean; message?: string }> => {
    const check = validateTransferOwnership(activeGroup, currentMember, newOwnerId);
    if (!check.valid || !activeGroup || !userAccount) {
      return { success: false, message: check.valid ? 'Unauthorized.' : check.message };
    }

    if (!claimActionLock(`transfer-owner:${activeGroup.id}:${newOwnerId}`, 1000)) {
      return { success: false, message: 'Please wait a moment before trying again.' };
    }

    const res = isSupabaseConfigured
      ? await transferGroupOwnershipRpc(activeGroup.id, newOwnerId)
      : await previewTransferGroupOwnership(userAccount.id, activeGroup.id, newOwnerId);

    if (res.success) {
      await hydrateForUser(userAccount.id);
    }
    return res;
  };

  const confirmContribution = async (
    memberId: string,
    amountReceived: number,
    notes?: string
  ): Promise<{ success: boolean; message: string }> => {
    const check = validateContributionPayload(
      activeGroup,
      currentMember,
      memberId,
      amountReceived,
      notes
    );
    if (!check.valid || !activeGroup || !currentMember || !userAccount) {
      return { success: false, message: check.valid ? 'Unauthorized.' : check.message };
    }

    if (!claimActionLock(`contrib:${activeGroup.id}:${memberId}:${check.data.amount}`, 700)) {
      return { success: false, message: 'Duplicate submission prevented. Please wait a moment.' };
    }

    const res = isSupabaseConfigured
      ? await confirmContributionRpc(
          activeGroup.id,
          memberId,
          check.data.amount,
          check.data.cleanNotes
        )
      : await previewConfirmContribution(
          userAccount.id,
          activeGroup.id,
          memberId,
          check.data.amount,
          check.data.cleanNotes
        );
    if (res.success) {
      await hydrateForUser(userAccount.id);
    }
    return res;
  };

  const requestFundContribution = async (
    amount: number,
    notes?: string
  ): Promise<{ success: boolean; message: string }> => {
    if (!activeGroup || !currentMember || !userAccount) {
      return { success: false, message: 'No active authorized group session.' };
    }

    const amountCheck = validateFinancialAmount(amount);
    if (!amountCheck.valid) {
      return { success: false, message: amountCheck.error || 'Please enter a valid fund amount.' };
    }

    if (!claimActionLock(`freq:${activeGroup.id}:${currentMember.id}:${amountCheck.value}`, 800)) {
      return { success: false, message: 'Duplicate submission prevented. Please wait a moment.' };
    }

    const cleanNotes = sanitizeText(notes || '', 200);
    const res = isSupabaseConfigured
      ? await submitFundRequestDirect(
          activeGroup.id,
          currentMember.id,
          currentMember.name,
          amountCheck.value,
          cleanNotes || undefined
        )
      : await previewSubmitFundRequest(
          userAccount.id,
          activeGroup.id,
          amountCheck.value,
          cleanNotes || undefined
        );

    if (res.success) {
      await hydrateForUser(userAccount.id);
      return {
        success: true,
        message: `Submitted ${amountCheck.value.toLocaleString()} ${activeGroup.currency} request for Admin approval!`,
      };
    }
    return res;
  };

  const updateFundRequest = async (
    requestId: string,
    amount: number,
    notes?: string
  ): Promise<{ success: boolean; message: string }> => {
    if (!activeGroup || !currentMember || !userAccount) {
      return { success: false, message: 'No active authorized group session.' };
    }

    const existing = fundRequests.find((r) => r.id === requestId && r.groupId === activeGroup.id);
    if (!existing) {
      return { success: false, message: 'Fund request not found.' };
    }
    if (existing.memberId !== currentMember.id) {
      return { success: false, message: 'You can only edit your own fund requests.' };
    }
    if (existing.status !== 'pending') {
      return { success: false, message: 'Only pending requests can be edited.' };
    }

    const amountCheck = validateFinancialAmount(amount);
    if (!amountCheck.valid) {
      return { success: false, message: amountCheck.error || 'Please enter a valid fund amount.' };
    }

    const cleanNotes = sanitizeText(notes || '', 200);
    const res = isSupabaseConfigured
      ? await updateFundRequestDirect(
          activeGroup.id,
          requestId,
          amountCheck.value,
          cleanNotes || undefined
        )
      : await previewUpdateFundRequest(
          userAccount.id,
          activeGroup.id,
          requestId,
          amountCheck.value,
          cleanNotes || undefined
        );

    if (res.success) {
      await hydrateForUser(userAccount.id);
      return {
        success: true,
        message: `Updated fund request to ${amountCheck.value.toLocaleString()} ${activeGroup.currency}.`,
      };
    }
    return res;
  };

  const cancelFundRequest = async (
    requestId: string
  ): Promise<{ success: boolean; message: string }> => {
    if (!activeGroup || !currentMember || !userAccount) {
      return { success: false, message: 'No active authorized group session.' };
    }

    const existing = fundRequests.find((r) => r.id === requestId && r.groupId === activeGroup.id);
    if (!existing) {
      return { success: false, message: 'Fund request not found.' };
    }
    if (existing.memberId !== currentMember.id && !canApproveFundRequests(currentMember)) {
      return { success: false, message: 'Permission denied.' };
    }
    if (existing.status !== 'pending') {
      return { success: false, message: 'Only pending requests can be cancelled.' };
    }

    const res = isSupabaseConfigured
      ? await cancelFundRequestDirect(activeGroup.id, requestId)
      : await previewCancelFundRequest(userAccount.id, activeGroup.id, requestId);
    if (res.success) {
      await hydrateForUser(userAccount.id);
    }
    return res;
  };

  const reviewFundRequest = async (
    requestId: string,
    decision: 'approved' | 'rejected'
  ): Promise<{ success: boolean; message: string }> => {
    const req = fundRequests.find((r) => r.id === requestId && r.groupId === activeGroup?.id);
    const check = validateFundRequestReview(activeGroup, currentMember, req, decision);
    if (!check.valid || !activeGroup || !currentMember || !userAccount) {
      return { success: false, message: check.valid ? 'Unauthorized.' : check.message };
    }

    if (!claimActionLock(`review:${requestId}`, 1000)) {
      return { success: false, message: 'This request is already being processed.' };
    }

    const res = isSupabaseConfigured
      ? await reviewFundRequestRpc(requestId, decision)
      : await previewReviewFundRequest(userAccount.id, requestId, decision);
    if (res.success) {
      await hydrateForUser(userAccount.id);
    }
    return res;
  };

  const customizeGroupFund = async (
    fundId: string,
    input: CustomizeFundInput
  ): Promise<{ success: boolean; message: string; fundId?: string }> => {
    if (!activeGroup || !currentMember || !userAccount) {
      return { success: false, message: 'No active authorized group session.' };
    }
    const targetFund =
      fundBreakdowns.funds.find((f) => f.fund.id === fundId)?.fund ||
      (fundBreakdowns.primaryFund.id === fundId ? fundBreakdowns.primaryFund : undefined);
    const groupScopedFunds = groupFunds.filter((f) => f.groupId === activeGroup.id);

    const check = validateCustomizeFundPayload(
      activeGroup,
      currentMember,
      targetFund,
      groupScopedFunds,
      input
    );
    if (!check.valid || !targetFund) {
      return { success: false, message: check.valid ? 'Fund not found.' : check.message };
    }
    if (!claimActionLock(`customize-fund:${activeGroup.id}:${fundId}`, 700)) {
      return { success: false, message: 'Please wait a moment before saving again.' };
    }

    const res = isSupabaseConfigured
      ? await customizeGroupFundRpc(activeGroup.id, fundId, check.data)
      : await previewCustomizeGroupFund(userAccount.id, activeGroup.id, fundId, check.data);
    if (res.success) {
      await hydrateForUser(userAccount.id);
    }
    return res;
  };

  const createAdditionalFund = async (
    input: CreateAdditionalFundInput
  ): Promise<{ success: boolean; message: string; fundId?: string }> => {
    if (!activeGroup || !currentMember || !userAccount) {
      return { success: false, message: 'No active authorized group session.' };
    }
    const groupScopedFunds = groupFunds.filter((f) => f.groupId === activeGroup.id);
    const check = validateCreateAdditionalFundPayload(
      activeGroup,
      currentMember,
      groupScopedFunds,
      input
    );
    if (!check.valid) {
      return { success: false, message: check.message };
    }
    if (!claimActionLock(`create-fund:${activeGroup.id}:${check.data.name.toLowerCase()}`, 800)) {
      return { success: false, message: 'Duplicate fund creation prevented. Please wait a moment.' };
    }

    const res = isSupabaseConfigured
      ? await createAdditionalFundRpc(activeGroup.id, check.data)
      : await previewCreateAdditionalFund(userAccount.id, activeGroup.id, check.data);
    if (res.success) {
      await hydrateForUser(userAccount.id);
    }
    return res;
  };

  const manageMemberFund = async (
    input: ManageMemberFundInput
  ): Promise<{ success: boolean; message: string; adjustmentId?: string }> => {
    if (!activeGroup || !currentMember || !userAccount) {
      return { success: false, message: 'No active authorized group session.' };
    }
    const resolvedSummary =
      fundBreakdowns.byFundId[input.fundId] ||
      (fundBreakdowns.primaryFund.id === input.fundId
        ? fundBreakdowns.byFundId[fundBreakdowns.primaryFund.id]
        : undefined);
    const targetFund = resolvedSummary?.fund;
    const fundBalance = resolvedSummary?.availableBalance ?? 0;

    let memberContribInFund = 0;
    if (targetFund) {
      if (targetFund.isPrimary) {
        const contrib = contributions.find(
          (c) => c.groupId === activeGroup.id && c.memberId === input.targetMemberId
        );
        const otherFundsNet = fundBreakdowns.funds
          .filter((f) => !f.fund.isPrimary)
          .reduce((sum, f) => sum + (f.memberNetContributions[input.targetMemberId] || 0), 0);
        memberContribInFund = Math.max(0, (contrib?.confirmedAmount || 0) - otherFundsNet);
      } else {
        memberContribInFund = resolvedSummary?.memberNetContributions[input.targetMemberId] || 0;
      }
    }

    const check = validateManageMemberFundPayload(
      activeGroup,
      currentMember,
      targetFund,
      fundBalance,
      memberContribInFund,
      input
    );
    if (!check.valid) {
      return { success: false, message: check.message };
    }
    if (
      !claimActionLock(
        `member-fund:${activeGroup.id}:${input.fundId}:${input.targetMemberId}:${input.action}`,
        700
      )
    ) {
      return { success: false, message: 'Duplicate submission prevented. Please wait a moment.' };
    }

    const res = isSupabaseConfigured
      ? await manageMemberFundRpc(activeGroup.id, {
          fundId: check.data.fund.id,
          targetMemberId: check.data.targetMember.id,
          action: check.data.action,
          amount: check.data.amount,
          reason: check.data.cleanReason,
          date: check.data.date,
        })
      : await previewManageMemberFund(userAccount.id, activeGroup.id, {
          fundId: check.data.fund.id,
          targetMemberId: check.data.targetMember.id,
          action: check.data.action,
          amount: check.data.amount,
          reason: check.data.cleanReason,
          date: check.data.date,
        });
    if (res.success) {
      await hydrateForUser(userAccount.id);
    }
    return res;
  };

  const adjustGroupFund = async (
    adjustmentType: FundAdjustmentType,
    amount: number,
    reason: string,
    recipientId?: string,
    date?: string,
    fundId?: string
  ): Promise<{ success: boolean; message: string }> => {
    const resolvedSummary = fundId
      ? fundBreakdowns.byFundId[fundId]
      : fundBreakdowns.byFundId[fundBreakdowns.primaryFund.id];
    const targetFund = resolvedSummary?.fund;
    if (fundId && !targetFund) {
      return { success: false, message: 'Selected fund was not found in this group.' };
    }
    if (targetFund && !targetFund.isPrimary && currentMember?.role !== 'main_admin') {
      return {
        success: false,
        message: 'Permission denied: Only the Main Admin can modify additional funds.',
      };
    }

    const check = validateFundAdjustmentPayload(
      activeGroup,
      currentMember,
      financialSummary.remainingGroupFund,
      adjustmentType,
      amount,
      reason,
      recipientId,
      date,
      targetFund
        ? {
            fundId: targetFund.id,
            fundName: targetFund.name,
            fundAvailableBalance: resolvedSummary?.availableBalance ?? financialSummary.remainingGroupFund,
          }
        : undefined
    );
    if (!check.valid || !activeGroup || !currentMember || !userAccount) {
      return { success: false, message: check.valid ? 'Unauthorized.' : check.message };
    }

    if (
      !claimActionLock(
        `fadj:${activeGroup.id}:${targetFund?.id || 'primary'}:${check.data.adjustmentType}:${check.data.amount}:${check.data.cleanReason}`,
        700
      )
    ) {
      return { success: false, message: 'Duplicate submission prevented. Please wait a moment.' };
    }

    const res = isSupabaseConfigured
      ? await createFundAdjustmentRpc(
          activeGroup.id,
          check.data.adjustmentType,
          check.data.amount,
          check.data.cleanReason,
          check.data.recipient?.id,
          check.data.date,
          undefined,
          fundId
        )
      : await previewCreateFundAdjustment(
          userAccount.id,
          activeGroup.id,
          check.data.adjustmentType,
          check.data.amount,
          check.data.cleanReason,
          check.data.recipient?.id,
          check.data.date,
          fundId
        );
    if (res.success) {
      await hydrateForUser(userAccount.id);
    }
    return res;
  };

  const addExpense = async (
    expenseData: ExpenseInput
  ): Promise<{ success: boolean; message: string }> => {
    const selectedSummary = expenseData.fundId
      ? fundBreakdowns.byFundId[expenseData.fundId]
      : fundBreakdowns.byFundId[fundBreakdowns.primaryFund.id];
    if (expenseData.fundId && !selectedSummary) {
      return { success: false, message: 'Selected fund was not found in this group.' };
    }
    const availableForExpense = selectedSummary
      ? Math.min(financialSummary.remainingGroupFund, selectedSummary.availableBalance)
      : financialSummary.remainingGroupFund;

    const check = validateExpensePayload(
      activeGroup,
      currentMember,
      availableForExpense,
      {
        ...expenseData,
        fundName: selectedSummary?.fund.name || expenseData.fundName,
      }
    );
    if (!check.valid || !activeGroup || !currentMember || !userAccount) {
      return { success: false, message: check.valid ? 'Unauthorized.' : check.message };
    }

    if (
      !claimActionLock(
        `exp:${activeGroup.id}:${currentMember.id}:${check.data.amount}:${check.data.description}`,
        700
      )
    ) {
      return { success: false, message: 'Duplicate expense submission prevented.' };
    }

    const res = isSupabaseConfigured
      ? await createExpenseRpc(activeGroup.id, check.data)
      : await previewCreateExpense(userAccount.id, activeGroup.id, check.data);
    if (res.success) {
      await hydrateForUser(userAccount.id);
    }
    return res;
  };

  const updateExpense = async (
    expenseId: string,
    expenseData: ExpenseInput
  ): Promise<{ success: boolean; message: string }> => {
    const existing = expenses.find((e) => e.id === expenseId && e.groupId === activeGroup?.id);
    const targetFundId = expenseData.fundId || fundBreakdowns.primaryFund.id;
    const selectedSummary = fundBreakdowns.byFundId[targetFundId];
    if (expenseData.fundId && !selectedSummary) {
      return { success: false, message: 'Selected fund was not found in this group.' };
    }
    const fundBal = selectedSummary
      ? Math.min(financialSummary.remainingGroupFund, selectedSummary.availableBalance)
      : financialSummary.remainingGroupFund;
    const sameFundAsExisting =
      existing &&
      selectedSummary &&
      ((existing.fundId && existing.fundId === selectedSummary.fund.id) ||
        (!existing.fundId && selectedSummary.fund.isPrimary));

    const check = validateExpenseEdit(
      activeGroup,
      currentMember,
      existing,
      sameFundAsExisting ? fundBal : fundBal - (existing?.paidFromGroupFund || 0),
      {
        ...expenseData,
        fundName: selectedSummary?.fund.name || expenseData.fundName,
      }
    );
    if (!check.valid || !activeGroup || !currentMember || !userAccount) {
      return { success: false, message: check.valid ? 'Unauthorized.' : check.message };
    }

    if (!claimActionLock(`exp-edit:${expenseId}`, 700)) {
      return { success: false, message: 'Please wait a moment before updating again.' };
    }

    const res = isSupabaseConfigured
      ? await updateExpenseRpc(expenseId, check.data.normalized)
      : await previewUpdateExpense(userAccount.id, activeGroup.id, expenseId, check.data.normalized);
    if (res.success) {
      await hydrateForUser(userAccount.id);
    }
    return res;
  };

  const deleteExpense = async (
    expenseId: string
  ): Promise<{ success: boolean; message: string }> => {
    const existing = expenses.find((e) => e.id === expenseId && e.groupId === activeGroup?.id);
    const check = validateExpenseDelete(activeGroup, currentMember, existing);
    if (!check.valid || !activeGroup || !currentMember || !userAccount) {
      return { success: false, message: check.valid ? 'Unauthorized.' : check.message };
    }

    if (!claimActionLock(`exp-del:${expenseId}`, 700)) {
      return { success: false, message: 'Please wait a moment before trying again.' };
    }

    const res = isSupabaseConfigured
      ? await deleteExpenseRpc(expenseId)
      : await previewDeleteExpense(userAccount.id, activeGroup.id, expenseId);
    if (res.success) {
      await hydrateForUser(userAccount.id);
    }
    return res;
  };

  const recordLoan = async (
    borrowerId: string,
    lenderId: string,
    amount: number,
    description: string,
    date: string
  ): Promise<{ success: boolean; message: string }> => {
    const check = validateLoanPayload(
      activeGroup,
      currentMember,
      borrowerId,
      lenderId,
      amount,
      description,
      date
    );
    if (!check.valid || !activeGroup || !userAccount) {
      return { success: false, message: check.valid ? 'Unauthorized.' : check.message };
    }

    if (
      !claimActionLock(
        `loan:${activeGroup.id}:${borrowerId}:${lenderId}:${check.data.amount}:${check.data.description}`,
        700
      )
    ) {
      return { success: false, message: 'Duplicate loan submission prevented.' };
    }

    const res = isSupabaseConfigured
      ? await createLoanRpc(
          activeGroup.id,
          check.data.borrower.id,
          check.data.lender.id,
          check.data.amount,
          check.data.description,
          check.data.date
        )
      : await previewCreateLoan(
          userAccount.id,
          activeGroup.id,
          check.data.borrower.id,
          check.data.lender.id,
          check.data.amount,
          check.data.description,
          check.data.date
        );
    if (res.success) {
      await hydrateForUser(userAccount.id);
    }
    return res;
  };

  const submitLoanRepayment = async (
    loanId: string,
    amount: number,
    date: string,
    note?: string
  ): Promise<{ success: boolean; message: string }> => {
    const loan = loans.find((l) => l.id === loanId && l.groupId === activeGroup?.id);
    const check = validateLoanRepaymentSubmission(
      activeGroup,
      currentMember,
      loan,
      amount,
      date,
      note
    );
    if (!check.valid || !activeGroup || !userAccount) {
      return { success: false, message: check.valid ? 'Unauthorized.' : check.message };
    }

    if (!claimActionLock(`repay-submit:${loanId}:${check.data.repayAmount}:${check.data.date}`, 700)) {
      return { success: false, message: 'Duplicate repayment submission prevented. Please wait a moment.' };
    }

    const res = isSupabaseConfigured
      ? await submitLoanRepaymentRpc(
          loanId,
          check.data.repayAmount,
          check.data.date,
          check.data.cleanNote
        )
      : await previewSubmitLoanRepayment(
          userAccount.id,
          loanId,
          check.data.repayAmount,
          check.data.date,
          check.data.cleanNote
        );
    if (res.success) {
      await hydrateForUser(userAccount.id);
    }
    return res;
  };

  const reviewLoanRepayment = async (
    loanId: string,
    repaymentId: string,
    decision: 'confirmed' | 'rejected'
  ): Promise<{ success: boolean; message: string }> => {
    const loan = loans.find((l) => l.id === loanId && l.groupId === activeGroup?.id);
    const check = validateLoanRepaymentReview(
      activeGroup,
      currentMember,
      loan,
      repaymentId,
      decision
    );
    if (!check.valid || !activeGroup || !userAccount) {
      return { success: false, message: check.valid ? 'Unauthorized.' : check.message };
    }

    if (!claimActionLock(`repay-review:${repaymentId}`, 800)) {
      return { success: false, message: 'This repayment is already being processed.' };
    }

    const res = isSupabaseConfigured
      ? await reviewLoanRepaymentRpc(repaymentId, decision)
      : await previewReviewLoanRepayment(userAccount.id, loanId, repaymentId, decision);
    if (res.success) {
      await hydrateForUser(userAccount.id);
    }
    return res;
  };


  const recordSettlementTransfer = async (
    fromMemberId: string,
    toMemberId: string,
    amount: number
  ): Promise<{ success: boolean; message: string }> => {
    const check = validateSettlementPayload(
      activeGroup,
      currentMember,
      financialSummary,
      fromMemberId,
      toMemberId,
      amount
    );
    if (!check.valid || !activeGroup || !userAccount) {
      return { success: false, message: check.valid ? 'Unauthorized.' : check.message };
    }

    if (
      !claimActionLock(
        `settle:${activeGroup.id}:${fromMemberId}:${toMemberId}:${check.data.amount}`,
        800
      )
    ) {
      return { success: false, message: 'Duplicate settlement prevented.' };
    }

    const res = isSupabaseConfigured
      ? await recordSettlementRpc(
          activeGroup.id,
          check.data.fromMember.id,
          check.data.toMember.id,
          check.data.amount
        )
      : await previewRecordSettlement(
          userAccount.id,
          activeGroup.id,
          check.data.fromMember.id,
          check.data.toMember.id,
          check.data.amount
        );
    if (res.success) {
      await hydrateForUser(userAccount.id);
    }
    return res;
  };

  const resetToDefaultData = async (): Promise<void> => {
    await clearUserAccount();
    purgeSharedLocalStorage(true);
  };

  return (
    <RoomSplitContext.Provider
      value={{
        supabaseConfigured: isSupabaseConfigured,
        authConfigured,
        isAuthLoading,
        isDataLoading,
        hasSelectedGroupId: Boolean(activeGroupId),
        groups,
        authorizedGroups,
        activeGroup,
        currentMember,
        userAccount,
        registerAccount,
        loginAccount,
        clearUserAccount,
        switchAccount,
        contributions,
        groupFunds,
        fundBreakdowns,
        fundRequests,
        fundAdjustments,
        expenses,
        loans,
        departedWriteOffs,
        activities,
        financialSummary,
        loanSummary,
        switchGroup,
        leaveGroup,
        leaveGroupMembership,
        createGroup,
        verifyGroupCredentials,
        joinGroup,
        updateGroupSettings,
        updateMemberProfile,
        addCoAdmin,
        removeCoAdmin,
        removeGroupMember,
        transferMainOwnership,
        confirmContribution,
        requestFundContribution,
        updateFundRequest,
        cancelFundRequest,
        reviewFundRequest,
        customizeGroupFund,
        createAdditionalFund,
        manageMemberFund,
        adjustGroupFund,
        addExpense,
        updateExpense,
        deleteExpense,
        recordLoan,
        submitLoanRepayment,
        reviewLoanRepayment,
        recordSettlementTransfer,
        resetToDefaultData,
      }}
    >
      {children}
    </RoomSplitContext.Provider>
  );
};

export const useRoomSplit = (): RoomSplitContextType => {
  const context = useContext(RoomSplitContext);
  if (!context) {
    throw new Error('useRoomSplit must be used within a RoomSplitProvider');
  }
  return context;
};
