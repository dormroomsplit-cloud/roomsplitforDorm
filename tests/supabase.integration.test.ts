import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import type { SupabaseClient } from '@supabase/supabase-js';
import type {
  Contribution,
  DepartedMemberWriteOff,
  DepartedWriteOffType,
  Expense,
  FinancialArchiveSnapshots,
  FundAdjustment,
  Group,
  GroupFund,
  MemberFundOpeningSnapshot,
  MemberLedgerOpeningSnapshot,
  MemberSettlementPairOpeningSnapshot,
  PersonalLoan,
  SettlementTransfer,
} from '../src/types';
import { getSafeClerkError, type ClerkAuthAdapter } from '../src/lib/clerk';
import { getSafeSupabaseError } from '../src/lib/supabase';
import {
  confirmContributionRpc,
  createAdditionalFundRpc,
  createExpenseRpc,
  createFundAdjustmentRpc,
  createGroupRpc,
  createLoanRpc,
  customizeGroupFundRpc,
  deleteExpenseRpc,
  fetchUserGroupsAndData,
  getCurrentSessionAndProfile,
  joinGroupRpc,
  leaveGroupMembershipRpc,
  loginWithUsernameAndPassword,
  manageMemberFundRpc,
  mapDatabaseRowsToDomainState,
  mapProfileRow,
  recordSettlementRpc,
  registerWithUsernameAndPassword,
  removeGroupMemberRpc,
  reviewFundRequestRpc,
  reviewLoanRepaymentRpc,
  setMemberRoleRpc,
  submitFundRequestDirect,
  submitLoanRepaymentRpc,
  transferGroupOwnershipRpc,
  updateExpenseRpc,
  updateGroupSettingsRpc,
  updateUserProfile,
} from '../src/services/supabaseService';
import {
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
  previewRunAccountLifecycleCleanup,
  previewSetActivityTimestampsForTest,
  previewSetMemberRole,
  previewSignOut,
  previewSubmitFundRequest,
  previewSubmitLoanRepayment,
  previewTransferGroupOwnership,
  previewUpdateExpense,
  previewUpdateGroupSettings,
  previewUpdateProfile,
} from '../src/services/localPreviewService';
import {
  calculateGroupFinancialSummary,
  calculateGroupFundBreakdowns,
  calculateGroupLoanSummary,
  getLoanAvailableToRepay,
  getLoanConfirmedPaidTotal,
  getLoanPendingRepaymentsTotal,
  getMemberEffectiveExpectedTarget,
  isTransactionBackdated,
} from '../src/utils/calculations';
import {
  validateCustomizeFundPayload,
  validateExpenseDelete,
  validateExpenseEdit,
  validateLoanRepaymentSubmission,
  validateSettlementPayload,
} from '../src/data/storeLogic';
import {
  calculateAccountExpiryDate,
  formatLocalIsoDate,
  getTodayIsoDate,
} from '../src/utils/security';

type RpcCall = { fn: string; args: Record<string, unknown> };

function createMockSupabase(rpcResponder: (fn: string, args: Record<string, unknown>) => unknown) {
  const rpcCalls: RpcCall[] = [];
  const tableOps: { table: string; op: string; payload?: unknown }[] = [];

  const makeQueryChain = (table: string) => {
    const chain = {
      select: () => chain,
      insert: (payload: unknown) => {
        tableOps.push({ table, op: 'insert', payload });
        return { error: null };
      },
      update: (payload: unknown) => {
        tableOps.push({ table, op: 'update', payload });
        return chain;
      },
      delete: () => {
        tableOps.push({ table, op: 'delete' });
        return chain;
      },
      eq: () => chain,
      order: () => chain,
      maybeSingle: async () => ({
        data: table === 'fund_requests' ? { id: 'req-1' } : null,
        error: null,
      }),
      then: (resolve: (val: { data: unknown[]; error: null }) => void) =>
        Promise.resolve({ data: [], error: null }).then(resolve),
    };
    return chain;
  };

  const client = {
    rpc: async (fn: string, args: Record<string, unknown>) => {
      rpcCalls.push({ fn, args });
      return rpcResponder(fn, args);
    },
    from: (table: string) => makeQueryChain(table),
  } as unknown as SupabaseClient;

  return { client, rpcCalls, tableOps };
}

function createMockClerkAuth(initialSignedInUser?: { username: string; password: string; clerkId: string }) {
  const users = new Map<string, { username: string; password: string; clerkId: string }>();
  if (initialSignedInUser) {
    users.set(initialSignedInUser.username.toLowerCase(), initialSignedInUser);
  }
  let activeClerkId: string | null = null;
  let signOutCount = 0;

  const adapter: ClerkAuthAdapter = {
    isLoaded: true,
    get isSignedIn() {
      return Boolean(activeClerkId);
    },
    get userId() {
      return activeClerkId;
    },
    getToken: async () => (activeClerkId ? `mock-clerk-jwt-${activeClerkId}` : null),
    signUpWithUsernameAndPassword: async (username: string, password: string) => {
      const lower = username.trim().toLowerCase();
      if (users.has(lower)) {
        return {
          success: false,
          message: getSafeClerkError({ code: 'form_identifier_exists' }, 'Unable to create account.', 'register'),
        };
      }
      const clerkId = `user_clerk_${users.size + 1}`;
      users.set(lower, { username: username.trim(), password, clerkId });
      activeClerkId = clerkId;
      return { success: true, clerkUserId: clerkId };
    },
    signInWithUsernameAndPassword: async (username: string, password: string) => {
      const entry = users.get(username.trim().toLowerCase());
      if (!entry || entry.password !== password) {
        return {
          success: false,
          message: getSafeClerkError(
            { code: entry ? 'form_password_incorrect' : 'form_identifier_not_found' },
            'Invalid username or password.',
            'login'
          ),
        };
      }
      activeClerkId = entry.clerkId;
      return { success: true, clerkUserId: entry.clerkId };
    },
    signOut: async () => {
      signOutCount += 1;
      activeClerkId = null;
    },
  };

  return {
    adapter,
    getSignOutCount: () => signOutCount,
    getActiveClerkId: () => activeClerkId,
  };
}

async function runTests() {
  let passed = 0;
  const test = async (name: string, fn: () => void | Promise<void>) => {
    await fn();
    passed += 1;
    console.log(`PASS: ${name}`);
  };

  await test('Profile & full relational PostgreSQL rows map accurately without exposing secrets', () => {
    const profile = mapProfileRow({
      id: 'u-1',
      name: 'Abdullah',
      username: 'abdullah_99',
      university_stage: 'Stage 2',
      phone: '07701112222',
      room_number: 'Room 65',
      created_at: '2026-11-13T00:00:00.000Z',
    });
    assert.equal(profile.id, 'u-1');
    assert.equal(profile.username, 'abdullah_99');
    assert.equal(profile.universityStage, 'Stage 2');
    assert.equal(profile.roomNumber, 'Room 65');

    const bundle = mapDatabaseRowsToDomainState({
      groups: [
        {
          id: 'g-1',
          name: 'Room 65',
          code: 'RS-7K9M2P',
          initial_fund: '0.00',
          description: 'Dorm Hall A',
          currency: 'IQD',
          main_admin_id: 'u-1',
          expected_contribution_per_member: '20000.00',
          is_archived: false,
          created_at: '2026-11-13T00:00:00.000Z',
        },
      ],
      members: [
        {
          id: 'gm-1',
          group_id: 'g-1',
          user_id: 'u-1',
          display_name: 'Abdullah',
          phone: '07701112222',
          room_number: 'Room 65',
          role: 'main_admin',
          joined_at: '2026-11-13T00:00:00.000Z',
        },
        {
          id: 'gm-2',
          group_id: 'g-1',
          user_id: 'u-2',
          display_name: 'Hassan',
          phone: '07703334444',
          room_number: 'Room 65',
          role: 'co_admin',
          joined_at: '2026-11-13T01:00:00.000Z',
        },
      ],
      contributions: [
        {
          id: 'c-1',
          group_id: 'g-1',
          member_id: 'u-1',
          member_name: 'Abdullah',
          expected_amount: '20000',
          confirmed_amount: '20000',
          status: 'fully_paid',
          confirmed_by_admin_id: 'u-1',
          confirmed_by_admin_name: 'Abdullah',
          confirmed_at: '2026-11-13T02:00:00.000Z',
          notes: 'Cash',
        },
      ],
      fundRequests: [],
      expenses: [
        {
          id: 'e-1',
          group_id: 'g-1',
          amount: '5000.00',
          description: 'Water',
          expense_date: '2026-11-13',
          shared_member_ids: ['u-1', 'u-2'],
          payment_source: 'group_fund',
          paid_from_group_fund: '5000.00',
          purchaser_id: 'u-1',
          purchaser_name: 'Abdullah',
          personal_payer_id: null,
          personal_payer_name: null,
          personal_allocations: [],
          paid_personally: '0.00',
          created_by_member_id: 'u-1',
          created_by_name: 'Abdullah',
          created_at: '2026-11-13T03:00:00.000Z',
        },
        {
          id: 'e-2',
          group_id: 'g-1',
          amount: '3000.00',
          description: 'Cooking Oil',
          expense_date: '2026-11-14',
          shared_member_ids: ['u-1', 'u-2'],
          payment_source: 'split_group_personal',
          paid_from_group_fund: '2000.00',
          purchaser_id: 'u-1',
          purchaser_name: 'Abdullah',
          personal_payer_id: 'u-2',
          personal_payer_name: 'Hassan',
          personal_allocations: [{ memberId: 'u-2', memberName: 'Hassan', amount: 1000 }],
          paid_personally: '1000.00',
          created_by_member_id: 'u-1',
          created_by_name: 'Abdullah',
          created_at: '2026-11-14T03:00:00.000Z',
        },
      ],
      loans: [
        {
          id: 'l-1',
          group_id: 'g-1',
          borrower_id: 'u-2',
          borrower_name: 'Hassan',
          lender_id: 'u-1',
          lender_name: 'Abdullah',
          original_amount: '10000',
          remaining_amount: '4000',
          description: 'Print',
          loan_date: '2026-11-13',
          status: 'partially_repaid',
          created_at: '2026-11-13T04:00:00.000Z',
        },
      ],
      repayments: [
        {
          id: 'r-1',
          loan_id: 'l-1',
          group_id: 'g-1',
          amount: '6000',
          repayment_date: '2026-11-13',
          note: 'Partial',
          remaining_after: '4000',
          confirmed_by_id: 'u-1',
          created_at: '2026-11-13T05:00:00.000Z',
        },
      ],
      settlements: [],
      activities: [],
    });

    assert.equal(bundle.groups.length, 1);
    assert.deepEqual(bundle.groups[0].coAdminIds, ['u-2']);
    assert.equal(bundle.groups[0].passwordHash, undefined);
    assert.equal(bundle.contributions[0].confirmedAmount, 20000);
    assert.equal(bundle.expenses[0].paidFromGroupFund, 5000);
    assert.equal(bundle.expenses[1].purchaserId, 'u-1');
    assert.equal(bundle.expenses[1].personalAllocations?.length, 1);
    assert.equal(bundle.expenses[1].personalAllocations?.[0].amount, 1000);
    assert.equal(bundle.loans[0].repayments.length, 1);
    assert.equal(bundle.loans[0].repayments[0].remainingAfter, 4000);
    assert.ok((bundle.loans[0].createdAt || 0) > 0);
  });

  await test('Clerk registration, username login, get_my_roomsplit_profile restore, update_roomsplit_profile JSONB, and signOut work cleanly', async () => {
    let storedProfile = {
      id: '00000000-0000-0000-0000-000000000001',
      name: 'Abdullah',
      username: 'Abdullah_99',
      university_stage: 'Stage 2' as const,
      account_expires_at: '2029-07-31',
      phone: '',
      room_number: '',
      created_at: '2026-11-13T00:00:00.000Z',
      updated_at: '2026-11-13T00:00:00.000Z',
    };
    const mockClerk = createMockClerkAuth();
    const { client, rpcCalls, tableOps } = createMockSupabase((fn, args) => {
      if (fn === 'register_roomsplit_account') {
        storedProfile = {
          ...storedProfile,
          name: String(args.p_full_name || ''),
          username: String(args.p_username || ''),
          university_stage: args.p_university_stage as 'Stage 2',
        };
        return {
          data: {
            success: true,
            profile: storedProfile,
          },
          error: null,
        };
      }
      if (fn === 'get_my_roomsplit_profile') {
        return {
          data: {
            found: true,
            expired: false,
            profile: storedProfile,
          },
          error: null,
        };
      }
      if (fn === 'update_roomsplit_profile') {
        storedProfile = {
          ...storedProfile,
          name: String(args.p_name || storedProfile.name),
          phone: String(args.p_phone || ''),
          room_number: String(args.p_room_number || ''),
          university_stage: (args.p_university_stage || storedProfile.university_stage) as 'Stage 2',
        };
        return {
          data: storedProfile,
          error: null,
        };
      }
      return { data: { success: true }, error: null };
    });

    // 1. Register new user via Clerk + register_roomsplit_account
    const regOk = await registerWithUsernameAndPassword(
      'Abdullah',
      'Abdullah_99',
      'Secret123',
      'Stage 2',
      mockClerk.adapter,
      client
    );
    assert.equal(regOk.success, true);
    assert.equal(regOk.account?.id, '00000000-0000-0000-0000-000000000001');
    assert.equal(regOk.account?.username, 'Abdullah_99');
    assert.equal(regOk.account?.universityStage, 'Stage 2');
    assert.equal(
      rpcCalls.some((c) => c.fn === 'check_roomsplit_username_available' || c.fn === 'resolve_roomsplit_login'),
      false
    );

    // 2. Duplicate username rejected case-insensitively by Clerk
    const regDup = await registerWithUsernameAndPassword(
      'Another Abdullah',
      'abdullah_99',
      'Secret456',
      'Stage 3',
      mockClerk.adapter,
      client
    );
    assert.equal(regDup.success, false);
    assert.ok(regDup.message?.toLowerCase().includes('already taken'));

    // 3. Session restores via get_my_roomsplit_profile RPC (never direct profiles SELECT)
    const restored = await getCurrentSessionAndProfile(mockClerk.adapter, client);
    assert.equal(restored.userId, '00000000-0000-0000-0000-000000000001');
    assert.equal(restored.profile?.username, 'Abdullah_99');
    assert.equal(tableOps.some((op) => op.table === 'profiles'), false);

    // 4. Profile update parses direct safe JSONB returned by update_roomsplit_profile()
    const updated = await updateUserProfile('Abdullah Updated', '07701234567', 'Room 12', 'Stage 2', client);
    assert.equal(updated.success, true);
    assert.equal(updated.account?.name, 'Abdullah Updated');
    assert.equal(updated.account?.username, 'Abdullah_99');
    assert.equal(updated.account?.roomNumber, 'Room 12');

    // 5. Clerk signOut clears active session
    await mockClerk.adapter.signOut();
    assert.equal(mockClerk.getSignOutCount(), 1);
    const afterLogout = await getCurrentSessionAndProfile(mockClerk.adapter, client);
    assert.equal(afterLogout.userId, null);

    // 6. Wrong password & unknown username both map cleanly without username enumeration
    const badPass = await loginWithUsernameAndPassword(
      'ABDULLAH_99',
      'WrongPass',
      mockClerk.adapter,
      client
    );
    assert.equal(badPass.success, false);
    assert.equal(badPass.message, 'Invalid username or password.');

    const unknownUser = await loginWithUsernameAndPassword(
      'nobody_123',
      'Secret123',
      mockClerk.adapter,
      client
    );
    assert.equal(unknownUser.success, false);
    assert.equal(unknownUser.message, 'Invalid username or password.');

    // 7. Valid login succeeds case-insensitively & fetches RoomSplit profile UUID via get_my_roomsplit_profile
    const loginOk = await loginWithUsernameAndPassword(
      'abdullah_99',
      'Secret123',
      mockClerk.adapter,
      client
    );
    assert.equal(loginOk.success, true);
    assert.equal(loginOk.account?.id, '00000000-0000-0000-0000-000000000001');
    assert.equal(loginOk.account?.name, 'Abdullah Updated');

    // 8. If register_roomsplit_account fails, orphan Clerk session is signed out cleanly
    const failClerk = createMockClerkAuth();
    const { client: failProfileClient } = createMockSupabase(() => ({
      data: { success: false, message: 'Profile insert failed.' },
      error: null,
    }));
    const regRollback = await registerWithUsernameAndPassword(
      'Fail User',
      'fail_user_1',
      'Secret123',
      'Stage 1',
      failClerk.adapter,
      failProfileClient
    );
    assert.equal(regRollback.success, false);
    assert.equal(failClerk.adapter.isSignedIn, false);
    assert.equal(failClerk.getSignOutCount(), 1);
  });

  await test('Supabase RPC & RLS service wrappers pass validated arguments cleanly', async () => {
    const { client, rpcCalls, tableOps } = createMockSupabase((fn) => {
      if (fn === 'create_roomsplit_group') {
        return { data: { success: true, group_id: 'grp-uuid-1', code: 'RS-ABCDEF' }, error: null };
      }
      if (fn === 'join_roomsplit_group') {
        return {
          data: {
            success: false,
            retry_after_seconds: 60,
            message: 'Too many failed attempts. Please wait 60s before trying again.',
          },
          error: null,
        };
      }
      if (fn === 'set_roomsplit_member_role') {
        return { data: true, error: null };
      }
      return { data: { success: true, message: 'OK' }, error: null };
    });

    const grpRes = await createGroupRpc('Room 65', 'Pass#123', 0, 'IQD', 'Hall', client);
    assert.equal(grpRes.success, true);
    assert.equal(grpRes.groupId, 'grp-uuid-1');

    const joinRes = await joinGroupRpc('RS-BAD', 'wrong', client);
    assert.equal(joinRes.success, false);
    assert.equal(joinRes.retryAfterSeconds, 60);

    await updateGroupSettingsRpc('grp-uuid-1', { name: 'Room 65B' }, client);
    const roleOk = await setMemberRoleRpc('grp-uuid-1', 'u-2', 'co_admin', client);
    assert.equal(roleOk, true);

    await confirmContributionRpc('grp-uuid-1', 'u-1', 20000, 'Cash', client);
    await submitFundRequestDirect('grp-uuid-1', 'u-2', 'Hassan', 15000, 'Cash', client);
    await reviewFundRequestRpc('req-1', 'approved', client);
    await createExpenseRpc(
      'grp-uuid-1',
      {
        amount: 5000,
        description: 'Rice',
        date: '2026-11-13',
        sharedMemberIds: ['u-1', 'u-2'],
        paymentSource: 'group_fund',
        paidFromGroupFund: 5000,
        paidPersonally: 0,
      },
      client
    );
    await createLoanRpc('grp-uuid-1', 'u-2', 'u-1', 10000, 'Book', '2026-11-13', client);
    await submitLoanRepaymentRpc('l-1', 5000, '2026-11-13', 'Paid', client);
    await reviewLoanRepaymentRpc('rep-1', 'confirmed', client);
    await recordSettlementRpc('grp-uuid-1', 'u-2', 'u-1', 2500, client);

    const bundle = await fetchUserGroupsAndData('00000000-0000-0000-0000-000000000001', client);
    assert.deepEqual(bundle.groups, []);

    assert.equal(rpcCalls.length, 11);
    assert.equal(tableOps.some((t) => t.table === 'fund_requests' && t.op === 'insert'), true);
  });

  await test('Error sanitizer strips internal SQL schema errors & secret leaks', () => {
    const sqlLeak = {
      message: 'permission denied for relation "group_secrets" in schema public',
    };
    const sanitized = getSafeSupabaseError(sqlLeak, 'Operation failed.');
    assert.equal(sanitized.includes('group_secrets'), false);
    assert.equal(sanitized, 'Permission denied for this group action.');

    const checkLeak = {
      message: 'new row for relation "expenses" violates check constraint "expense_split_sum"',
    };
    assert.equal(getSafeSupabaseError(checkLeak, 'Invalid expense.'), 'Invalid expense.');
  });

  await test('SQL migration enforces RLS on all tables, isolates group secrets, and grants privileges cleanly', () => {
    const migrationPath = path.resolve(process.cwd(), 'supabase/migrations/001_roomsplit_supabase.sql');
    const schemaPath = path.resolve(process.cwd(), 'supabase/schema_and_rls.sql');
    const sql = fs.readFileSync(migrationPath, 'utf8');
    const schemaSql = fs.readFileSync(schemaPath, 'utf8');

    assert.equal(sql, schemaSql);

    const tablesWithRls = [
      'profiles',
      'groups',
      'group_secrets',
      'group_members',
      'contributions',
      'fund_requests',
      'expenses',
      'personal_loans',
      'loan_repayments',
      'settlement_transfers',
      'activities',
    ];
    for (const tbl of tablesWithRls) {
      assert.ok(
        sql.includes(`ALTER TABLE public.${tbl} ENABLE ROW LEVEL SECURITY;`),
        `Missing RLS enablement for ${tbl}`
      );
    }

    assert.ok(sql.includes('FOR ALL USING (FALSE) WITH CHECK (FALSE);'));
    assert.ok(sql.includes('CREATE UNIQUE INDEX IF NOT EXISTS idx_profiles_username_lower'));
    assert.ok(sql.includes('CREATE OR REPLACE FUNCTION public.check_roomsplit_username_available'));
    assert.ok(sql.includes('CREATE OR REPLACE FUNCTION public.register_roomsplit_account'));
    assert.ok(sql.includes('CREATE OR REPLACE FUNCTION public.resolve_roomsplit_login'));
    assert.ok(sql.includes('CREATE OR REPLACE FUNCTION public.join_roomsplit_group'));
    assert.ok(sql.includes('CREATE OR REPLACE FUNCTION public.leave_roomsplit_group'));
    assert.ok(sql.includes('CREATE OR REPLACE FUNCTION public.remove_roomsplit_member'));
    assert.ok(sql.includes('CREATE OR REPLACE FUNCTION public.transfer_roomsplit_ownership'));
    assert.ok(sql.includes('idx_group_members_single_main_admin'));
    assert.ok(sql.includes('CREATE OR REPLACE FUNCTION public.approve_fund_request_atomic'));
    assert.ok(sql.includes('CREATE OR REPLACE FUNCTION public.create_roomsplit_expense'));
    assert.ok(sql.includes('CREATE OR REPLACE FUNCTION public.update_roomsplit_expense'));
    assert.ok(sql.includes('CREATE OR REPLACE FUNCTION public.delete_roomsplit_expense'));
    assert.ok(sql.includes('GRANT EXECUTE ON FUNCTION'));
    assert.ok(sql.includes('TO authenticated;'));

    const migration002Path = path.resolve(process.cwd(), 'supabase/migrations/002_username_auth_accounts.sql');
    const sql002 = fs.readFileSync(migration002Path, 'utf8');
    assert.equal(sql002.toUpperCase().includes('DROP TABLE'), false);
    assert.ok(sql002.includes('idx_profiles_username_lower'));
    assert.ok(sql002.includes('public.check_roomsplit_username_available'));
    assert.ok(sql002.includes('public.register_roomsplit_account'));
    assert.ok(sql002.includes('public.resolve_roomsplit_login'));

    const migration003Path = path.resolve(process.cwd(), 'supabase/migrations/003_leave_group_rpc.sql');
    const sql003 = fs.readFileSync(migration003Path, 'utf8');
    assert.equal(sql003.toUpperCase().includes('DROP TABLE'), false);
    assert.ok(sql003.includes('public.leave_roomsplit_group'));

    const migration004Path = path.resolve(process.cwd(), 'supabase/migrations/004_member_management_and_ownership.sql');
    const sql004 = fs.readFileSync(migration004Path, 'utf8');
    assert.equal(sql004.toUpperCase().includes('DROP TABLE'), false);
    assert.ok(sql004.includes('idx_group_members_single_main_admin'));
    assert.ok(sql004.includes('public.remove_roomsplit_member'));
    assert.ok(sql004.includes('public.transfer_roomsplit_ownership'));

    const migration005Path = path.resolve(
      process.cwd(),
      'supabase/migrations/005_expense_allocations_and_edit_delete.sql'
    );
    const sql005 = fs.readFileSync(migration005Path, 'utf8');
    assert.equal(sql005.toUpperCase().includes('DROP TABLE'), false);
    assert.ok(sql005.includes('ADD COLUMN IF NOT EXISTS purchaser_id'));
    assert.ok(sql005.includes('ADD COLUMN IF NOT EXISTS personal_allocations'));
    assert.ok(sql005.includes('public.create_roomsplit_expense'));
    assert.ok(sql005.includes('public.update_roomsplit_expense'));
    assert.ok(sql005.includes('public.delete_roomsplit_expense'));
    assert.ok(sql005.includes('GRANT EXECUTE ON FUNCTION'));

    const migration006Path = path.resolve(
      process.cwd(),
      'supabase/migrations/006_loan_repayment_confirmation_and_dates.sql'
    );
    const sql006 = fs.readFileSync(migration006Path, 'utf8');
    assert.equal(sql006.toUpperCase().includes('DROP TABLE'), false);
    assert.ok(sql006.includes('ADD COLUMN IF NOT EXISTS status'));
    assert.ok(sql006.includes('public.enforce_not_future_transaction_date'));
    assert.ok(sql006.includes('trg_expenses_not_future_date'));
    assert.ok(sql006.includes('trg_personal_loans_not_future_date'));
    assert.ok(sql006.includes('trg_loan_repayments_not_future_date'));
    assert.ok(sql006.includes('public.submit_roomsplit_loan_repayment'));
    assert.ok(sql006.includes('public.review_roomsplit_loan_repayment'));
    assert.ok(sql006.includes('GRANT EXECUTE ON FUNCTION'));
  });

  await test('Frontend src/ contains zero service-role keys, Clerk secrets, Supabase Auth calls, or @clerk/clerk-react imports', () => {
    const storeSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/data/store.tsx'), 'utf8');
    assert.equal(storeSrc.includes('mockData'), false);
    assert.equal(storeSrc.includes('INITIAL_GROUPS'), false);
    assert.equal(storeSrc.includes('SUPABASE_SERVICE_ROLE_KEY'), false);
    assert.equal(storeSrc.includes('service_role'), false);
    assert.equal(storeSrc.includes("localStorage.setItem('roomsplit_groups"), false);

    const walkSrc = (dir: string): string[] => {
      let out: string[] = [];
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) out = out.concat(walkSrc(full));
        else if (/\.(ts|tsx)$/.test(entry.name)) out.push(full);
      }
      return out;
    };

    const forbiddenPatterns = [
      'auth.signUp',
      'auth.signInWithPassword',
      'auth.getSession',
      'auth.signOut',
      'auth.onAuthStateChange',
      'resolve_roomsplit_login',
      'check_roomsplit_username_available',
      'record_roomsplit_loan_repayment',
      '@clerk/clerk-react',
      'CLERK_SECRET_KEY',
    ];
    for (const file of walkSrc(path.resolve(process.cwd(), 'src'))) {
      const code = fs.readFileSync(file, 'utf8');
      for (const pattern of forbiddenPatterns) {
        assert.equal(code.includes(pattern), false, `Forbidden reference "${pattern}" found in ${file}`);
      }
    }
  });

  await test('Local preview fallback authenticates starter account without storing plain-text passwords', async () => {
    const previewSrc = fs.readFileSync(
      path.resolve(process.cwd(), 'src/services/localPreviewService.ts'),
      'utf8'
    );
    assert.equal(previewSrc.includes('RoomSplit@2026'), false);

    const badLogin = await previewLoginAccount('emaan', 'WrongPassword1');
    assert.equal(badLogin.success, false);

    const okLogin = await previewLoginAccount('EMAAN', 'RoomSplit@2026');
    assert.equal(okLogin.success, true);
    assert.equal(okLogin.account?.username, 'emaan');
    assert.equal(okLogin.account?.universityStage, 'Stage 2');

    const restored = await previewGetCurrentSessionAndProfile();
    assert.equal(restored.userId, okLogin.account?.id);

    const grp = await previewCreateGroup(okLogin.account!.id, 'Dorm Room 1', 'RoomPass123', 5000, 'IQD', 'Hall');
    assert.equal(grp.success, true);
    const data = await previewFetchUserGroupsAndData(okLogin.account!.id);
    assert.equal(data.groups.length, 1);

    await previewSignOut();
    const afterOut = await previewGetCurrentSessionAndProfile();
    assert.equal(afterOut.userId, null);

    const regRes = await previewRegisterAccount('Ali Hassan', 'ali_stage3', 'Pass1234', 'Stage 3');
    assert.equal(regRes.success, true);
    const dupRes = await previewRegisterAccount('Ali 2', 'ALI_STAGE3', 'Pass9999', 'Stage 1');
    assert.equal(dupRes.success, false);
  });

  await test('Task 2: Full name update (locked username), multiple groups isolation, leave group & account switching', async () => {
    const { client: mockSb, rpcCalls } = createMockSupabase(() => ({
      data: { success: true, message: 'Left room.' },
      error: null,
    }));
    const leaveRpcRes = await leaveGroupMembershipRpc('grp-uuid-2', mockSb);
    assert.equal(leaveRpcRes.success, true);
    assert.equal(rpcCalls[0].fn, 'leave_roomsplit_group');

    // Account 1 logs in, updates full name (username unchanged), creates Group A
    const acc1Login = await previewLoginAccount('emaan', 'RoomSplit@2026');
    assert.equal(acc1Login.success, true);
    const acc1Id = acc1Login.account!.id;

    const updated = await previewUpdateProfile(acc1Id, 'Emaan A. Updated', '', '', 'Stage 2');
    assert.equal(updated.success, true);
    assert.equal(updated.account?.name, 'Emaan A. Updated');
    assert.equal(updated.account?.username, 'emaan');

    const grpA = await previewCreateGroup(acc1Id, 'Room Alpha', 'AlphaPass1', 20000, 'IQD', 'Hall A');
    assert.equal(grpA.success, true);
    const expA = await previewCreateExpense(acc1Id, grpA.groupId!, {
      amount: 3000,
      description: 'Alpha Water',
      date: '2026-11-14',
      sharedMemberIds: [acc1Id],
      paymentSource: 'group_fund',
      paidFromGroupFund: 3000,
      paidPersonally: 0,
    });
    assert.equal(expA.success, true);

    // Switch Account -> sign out Account 1, register/use Account 2 on the same device
    await previewSignOut();
    const acc2Reg = await previewRegisterAccount('Zaid Omar', 'zaid_omar', 'ZaidPass9', 'Stage 4');
    assert.equal(acc2Reg.success, true);
    const acc2Id = acc2Reg.account!.id;

    // Account 2 creates Group B
    const grpB = await previewCreateGroup(acc2Id, 'Room Beta', 'BetaPass2', 15000, 'USD', 'Hall B');
    assert.equal(grpB.success, true);
    const expB = await previewCreateExpense(acc2Id, grpB.groupId!, {
      amount: 100,
      description: 'Beta Internet',
      date: '2026-11-14',
      sharedMemberIds: [acc2Id],
      paymentSource: 'group_fund',
      paidFromGroupFund: 100,
      paidPersonally: 0,
    });
    assert.equal(expB.success, true);

    // Account 2 does NOT see Group A data before joining
    const acc2InitialData = await previewFetchUserGroupsAndData(acc2Id);
    assert.equal(acc2InitialData.groups.some((g) => g.id === grpA.groupId), false);

    // Switch back to Account 1, join Group B (multiple groups), verify both appear and stay isolated
    await previewSignOut();
    const acc1Back = await previewLoginAccount('emaan', 'RoomSplit@2026');
    assert.equal(acc1Back.success, true);

    const acc1DataBeforeJoin = await previewFetchUserGroupsAndData(acc1Id);
    const groupBCode = acc2InitialData.groups.find((g) => g.id === grpB.groupId)!.code;
    const joinB = await previewJoinGroup(acc1Id, groupBCode, 'BetaPass2');
    assert.equal(joinB.success, true);

    const acc1Multi = await previewFetchUserGroupsAndData(acc1Id);
    assert.equal(acc1Multi.groups.length, acc1DataBeforeJoin.groups.length + 1);
    const alphaExpenses = acc1Multi.expenses.filter((e) => e.groupId === grpA.groupId);
    const betaExpenses = acc1Multi.expenses.filter((e) => e.groupId === grpB.groupId);
    assert.equal(alphaExpenses.some((e) => e.description === 'Alpha Water'), true);
    assert.equal(alphaExpenses.some((e) => e.description === 'Beta Internet'), false);
    assert.equal(betaExpenses.some((e) => e.description === 'Beta Internet'), true);
    assert.equal(betaExpenses.some((e) => e.description === 'Alpha Water'), false);

    // Leaving Group B does NOT remove Group A or any other joined groups
    const leaveB = await previewLeaveGroupMembership(acc1Id, grpB.groupId!);
    assert.equal(leaveB.success, true);
    const afterLeaveB = await previewFetchUserGroupsAndData(acc1Id);
    assert.equal(afterLeaveB.groups.some((g) => g.id === grpB.groupId), false);
    assert.equal(afterLeaveB.groups.some((g) => g.id === grpA.groupId), true);

    // Main Admin cannot leave their own group
    const leaveOwn = await previewLeaveGroupMembership(acc1Id, grpA.groupId!);
    assert.equal(leaveOwn.success, false);
  });

  await test('Task 3: Group roles, member removal permissions, isolation & ownership transfer', async () => {
    const { client: mockSb, rpcCalls } = createMockSupabase(() => ({
      data: { success: true, message: 'OK' },
      error: null,
    }));
    const remRpc = await removeGroupMemberRpc('grp-uuid-1', 'u-2', mockSb);
    assert.equal(remRpc.success, true);
    const transRpc = await transferGroupOwnershipRpc('grp-uuid-1', 'u-2', mockSb);
    assert.equal(transRpc.success, true);
    assert.equal(rpcCalls[0].fn, 'remove_roomsplit_member');
    assert.equal(rpcCalls[1].fn, 'transfer_roomsplit_ownership');

    // Register 4 student accounts cleanly
    const u1 = (await previewRegisterAccount('Owner One', 'owner_t3', 'Pass1234', 'Stage 1')).account!;
    const u2 = (await previewRegisterAccount('CoAdmin Two', 'coadmin_t3', 'Pass1234', 'Stage 2')).account!;
    const u3 = (await previewRegisterAccount('Member Three', 'member3_t3', 'Pass1234', 'Stage 3')).account!;
    const u4 = (await previewRegisterAccount('Member Four', 'member4_t3', 'Pass1234', 'Stage 4')).account!;

    const grp1 = await previewCreateGroup(u1.id, 'Dorm Task 3', 'T3Pass#1', 10000, 'IQD', 'Hall 1');
    const grpOther = await previewCreateGroup(u3.id, 'U3 Separate Room', 'Other#12', 5000, 'IQD', 'Hall 2');
    assert.equal(grp1.success, true);
    assert.equal(grpOther.success, true);

    const grp1Code = (await previewFetchUserGroupsAndData(u1.id)).groups.find((g) => g.id === grp1.groupId)!.code;
    assert.equal((await previewJoinGroup(u2.id, grp1Code, 'T3Pass#1')).success, true);
    assert.equal((await previewJoinGroup(u3.id, grp1Code, 'T3Pass#1')).success, true);
    assert.equal((await previewJoinGroup(u4.id, grp1Code, 'T3Pass#1')).success, true);

    // Record financial activity involving u3 before removal
    assert.equal((await previewConfirmContribution(u1.id, grp1.groupId!, u3.id, 15000, 'Cash')).success, true);
    assert.equal(
      (
        await previewCreateExpense(u1.id, grp1.groupId!, {
          amount: 5000,
          description: 'Dorm Groceries',
          date: '2026-11-14',
          sharedMemberIds: [u1.id, u2.id, u3.id],
          paymentSource: 'group_fund',
          paidFromGroupFund: 5000,
          paidPersonally: 0,
        })
      ).success,
      true
    );

    // Main Admin promotes u2 & u4 to Co-Admin
    assert.equal(await previewSetMemberRole(u1.id, grp1.groupId!, u2.id, 'co_admin'), true);
    assert.equal(await previewSetMemberRole(u1.id, grp1.groupId!, u4.id, 'co_admin'), true);

    // Ordinary Member u3 cannot promote, demote, remove anyone, or transfer ownership
    assert.equal(await previewSetMemberRole(u3.id, grp1.groupId!, u3.id, 'co_admin'), false);
    assert.equal((await previewRemoveGroupMember(u3.id, grp1.groupId!, u4.id)).success, false);
    assert.equal((await previewTransferGroupOwnership(u3.id, grp1.groupId!, u3.id)).success, false);

    // Co-Admin u2 CANNOT remove Main Admin u1, another Co-Admin u4, promote, or transfer ownership
    assert.equal((await previewRemoveGroupMember(u2.id, grp1.groupId!, u1.id)).success, false);
    assert.equal((await previewRemoveGroupMember(u2.id, grp1.groupId!, u4.id)).success, false);
    assert.equal(await previewSetMemberRole(u2.id, grp1.groupId!, u3.id, 'co_admin'), false);
    assert.equal((await previewTransferGroupOwnership(u2.id, grp1.groupId!, u3.id)).success, false);

    // Co-Admin u2 CAN remove ordinary Member u3
    const removeU3 = await previewRemoveGroupMember(u2.id, grp1.groupId!, u3.id);
    assert.equal(removeU3.success, true);

    // u3 immediately loses access to grp1 ONLY; u3 account and grpOther remain intact!
    const u3DataAfter = await previewFetchUserGroupsAndData(u3.id);
    assert.equal(u3DataAfter.groups.some((g) => g.id === grp1.groupId), false);
    assert.equal(u3DataAfter.groups.some((g) => g.id === grpOther.groupId), true);
    const u3Relogin = await previewLoginAccount('member3_t3', 'Pass1234');
    assert.equal(u3Relogin.success, true);

    // Financial history in grp1 remains preserved after u3 removal
    const grp1DataAfterRemoval = await previewFetchUserGroupsAndData(u1.id);
    assert.equal(
      grp1DataAfterRemoval.contributions.some((c) => c.groupId === grp1.groupId && c.memberId === u3.id && c.confirmedAmount === 15000),
      true
    );
    assert.equal(
      grp1DataAfterRemoval.expenses.some((e) => e.groupId === grp1.groupId && e.description === 'Dorm Groceries'),
      true
    );

    // Main Admin u1 CAN remove Co-Admin u4
    assert.equal((await previewRemoveGroupMember(u1.id, grp1.groupId!, u4.id)).success, true);

    // Main Admin u1 transfers main ownership to u2 -> u2 becomes Main Admin, u1 becomes ordinary Member
    const transferRes = await previewTransferGroupOwnership(u1.id, grp1.groupId!, u2.id);
    assert.equal(transferRes.success, true);

    const grpAfterTransfer = (await previewFetchUserGroupsAndData(u2.id)).groups.find(
      (g) => g.id === grp1.groupId
    )!;
    assert.equal(grpAfterTransfer.mainAdminId, u2.id);
    assert.equal(grpAfterTransfer.members.find((m) => m.id === u2.id)?.role, 'main_admin');
    assert.equal(grpAfterTransfer.members.find((m) => m.id === u1.id)?.role, 'member');
    assert.equal(
      grpAfterTransfer.members.filter((m) => m.role === 'main_admin').length,
      1
    );

    // Previous owner u1 (now ordinary Member) can no longer manage roles or transfer ownership
    assert.equal(await previewSetMemberRole(u1.id, grp1.groupId!, u2.id, 'member'), false);
    assert.equal((await previewTransferGroupOwnership(u1.id, grp1.groupId!, u1.id)).success, false);
  });

  await test('Task 4: Multi-source expense RPCs, separate purchaser/payers & edit/delete balance recalculation', async () => {
    const { client: mockSb, rpcCalls } = createMockSupabase(() => ({
      data: { success: true, message: 'OK' },
      error: null,
    }));

    const allocs = [
      { memberId: 'u-2', memberName: 'Muhammad', amount: 600 },
      { memberId: 'u-3', memberName: 'Ali', amount: 400 },
    ];
    const createRes = await createExpenseRpc(
      'grp-uuid-1',
      {
        amount: 3000,
        description: 'Cooking Oil',
        date: '2026-11-14',
        sharedMemberIds: ['u-1', 'u-2', 'u-3'],
        paymentSource: 'split_group_personal',
        paidFromGroupFund: 2000,
        purchaserId: 'u-1',
        personalPayerId: 'u-2',
        paidPersonally: 1000,
        personalAllocations: allocs,
      },
      mockSb
    );
    assert.equal(createRes.success, true);
    assert.equal(rpcCalls[0].fn, 'create_roomsplit_expense');
    assert.equal(rpcCalls[0].args.p_purchaser_id, 'u-1');
    assert.deepEqual(rpcCalls[0].args.p_personal_allocations, allocs);

    const updateRes = await updateExpenseRpc(
      'exp-uuid-1',
      {
        amount: 3000,
        description: 'Cooking Oil Edited',
        date: '2026-11-14',
        sharedMemberIds: ['u-1', 'u-2', 'u-3'],
        paymentSource: 'group_fund',
        paidFromGroupFund: 3000,
        purchaserId: 'u-1',
        paidPersonally: 0,
        personalAllocations: [],
      },
      mockSb
    );
    assert.equal(updateRes.success, true);
    assert.equal(rpcCalls[1].fn, 'update_roomsplit_expense');
    assert.equal(rpcCalls[1].args.p_expense_id, 'exp-uuid-1');

    const deleteRes = await deleteExpenseRpc('exp-uuid-1', mockSb);
    assert.equal(deleteRes.success, true);
    assert.equal(rpcCalls[2].fn, 'delete_roomsplit_expense');
    assert.equal(rpcCalls[2].args.p_expense_id, 'exp-uuid-1');

    // End-to-end preview flow: Abdullah (purchaser), Muhammad (payer 1,000), Ali (member)
    const abdullah = (await previewRegisterAccount('Abdullah', 'abdullah_t4', 'Pass1234', 'Stage 2')).account!;
    const muhammad = (await previewRegisterAccount('Muhammad', 'muhammad_t4', 'Pass1234', 'Stage 2')).account!;
    const ali = (await previewRegisterAccount('Ali', 'ali_t4', 'Pass1234', 'Stage 3')).account!;

    const grpRes = await previewCreateGroup(abdullah.id, 'Dorm Task 4', 'T4Pass#1', 5000, 'IQD', 'Hall 4');
    assert.equal(grpRes.success, true);
    const gId = grpRes.groupId!;
    const gCode = (await previewFetchUserGroupsAndData(abdullah.id)).groups.find((g) => g.id === gId)!.code;
    assert.equal((await previewJoinGroup(muhammad.id, gCode, 'T4Pass#1')).success, true);
    assert.equal((await previewJoinGroup(ali.id, gCode, 'T4Pass#1')).success, true);

    // Initial fund is seeded strictly on group.initialFund without double-counting into creator's contributions row
    const baselineBundle = await previewFetchUserGroupsAndData(abdullah.id);
    const baselineGrp = baselineBundle.groups.find((g) => g.id === gId)!;
    const creatorContrib = baselineBundle.contributions.find(
      (c) => c.groupId === gId && c.memberId === abdullah.id
    );
    assert.equal(creatorContrib?.confirmedAmount, 0);
    assert.equal(creatorContrib?.status, 'pending');
    const baselineSummary = calculateGroupFinancialSummary(
      baselineGrp,
      baselineBundle.contributions,
      baselineBundle.expenses,
      baselineBundle.loans,
      baselineBundle.settlementTransfers
    );
    const baselineFund = baselineSummary.remainingGroupFund;
    assert.equal(baselineFund, 5000);

    // Add 3,000 cooking oil: Abdullah purchaser, 2,000 Group Fund + 1,000 Muhammad
    const expCreate = await previewCreateExpense(abdullah.id, gId, {
      amount: 3000,
      description: 'Cooking Oil',
      date: '2026-11-14',
      sharedMemberIds: [abdullah.id, muhammad.id, ali.id],
      paymentSource: 'split_group_personal',
      paidFromGroupFund: 2000,
      paidPersonally: 1000,
      purchaserId: abdullah.id,
      personalAllocations: [{ memberId: muhammad.id, memberName: muhammad.name, amount: 1000 }],
    });
    assert.equal(expCreate.success, true);

    const afterCreateBundle = await previewFetchUserGroupsAndData(abdullah.id);
    const createdExp = afterCreateBundle.expenses.find((e) => e.groupId === gId && e.description === 'Cooking Oil')!;
    assert.equal(createdExp.purchaserId, abdullah.id);
    assert.equal(createdExp.personalAllocations?.length, 1);
    assert.equal(createdExp.personalAllocations?.[0].memberId, muhammad.id);

    const summaryAfterCreate = calculateGroupFinancialSummary(
      afterCreateBundle.groups.find((g) => g.id === gId)!,
      afterCreateBundle.contributions,
      afterCreateBundle.expenses,
      afterCreateBundle.loans,
      afterCreateBundle.settlementTransfers
    );
    assert.equal(summaryAfterCreate.remainingGroupFund, baselineFund - 2000);
    assert.equal(summaryAfterCreate.memberStats[muhammad.id].personalPayments, 1000);
    assert.equal(summaryAfterCreate.memberStats[ali.id].personalPayments, 0);
    assert.equal(summaryAfterCreate.memberStats[muhammad.id].currentBalance, 0); // +1000 paid - 1000 share
    assert.equal(summaryAfterCreate.memberStats[ali.id].currentBalance, -1000); // 0 paid - 1000 share

    // Edit expense to 3,600: Group Fund 1,200 + Muhammad 1,200 + Ali 1,200 -> reverses old 2,000 fund + 1,000 Muhammad cleanly
    const expEdit = await previewUpdateExpense(abdullah.id, gId, createdExp.id, {
      amount: 3600,
      description: 'Cooking Oil & Spices',
      date: '2026-11-14',
      sharedMemberIds: [abdullah.id, muhammad.id, ali.id],
      paymentSource: 'split_group_personal',
      paidFromGroupFund: 1200,
      paidPersonally: 2400,
      purchaserId: abdullah.id,
      personalAllocations: [
        { memberId: muhammad.id, memberName: muhammad.name, amount: 1200 },
        { memberId: ali.id, memberName: ali.name, amount: 1200 },
      ],
    });
    assert.equal(expEdit.success, true);

    const afterEditBundle = await previewFetchUserGroupsAndData(abdullah.id);
    const summaryAfterEdit = calculateGroupFinancialSummary(
      afterEditBundle.groups.find((g) => g.id === gId)!,
      afterEditBundle.contributions,
      afterEditBundle.expenses,
      afterEditBundle.loans,
      afterEditBundle.settlementTransfers
    );
    assert.equal(summaryAfterEdit.remainingGroupFund, baselineFund - 1200);
    assert.equal(summaryAfterEdit.memberStats[muhammad.id].personalPayments, 1200);
    assert.equal(summaryAfterEdit.memberStats[ali.id].personalPayments, 1200);
    assert.equal(summaryAfterEdit.memberStats[muhammad.id].currentBalance, 0);
    assert.equal(summaryAfterEdit.memberStats[ali.id].currentBalance, 0);

    // Delete expense -> reverses everything completely back to baseline
    const expDel = await previewDeleteExpense(abdullah.id, gId, createdExp.id);
    assert.equal(expDel.success, true);

    const afterDeleteBundle = await previewFetchUserGroupsAndData(abdullah.id);
    const summaryAfterDelete = calculateGroupFinancialSummary(
      afterDeleteBundle.groups.find((g) => g.id === gId)!,
      afterDeleteBundle.contributions,
      afterDeleteBundle.expenses,
      afterDeleteBundle.loans,
      afterDeleteBundle.settlementTransfers
    );
    assert.equal(summaryAfterDelete.remainingGroupFund, baselineFund);
    assert.equal(summaryAfterDelete.totalExpenses, 0);
    assert.equal(summaryAfterDelete.memberStats[muhammad.id].personalPayments, 0);
    assert.equal(summaryAfterDelete.memberStats[ali.id].personalPayments, 0);
    assert.equal(summaryAfterDelete.settlements.length, 0);
  });

  await test('Task 5: Loan repayment confirmation workflow, lender-only review, date rules & backdated activity', async () => {
    const todayIso = getTodayIsoDate();
    const pastIso = formatLocalIsoDate(Date.now() - 4 * 86400_000);
    const futureIso = formatLocalIsoDate(Date.now() + 4 * 86400_000);

    // Verify Supabase RPC wrappers for submit & review loan repayment
    const { client: mockSb, rpcCalls } = createMockSupabase(() => ({
      data: { success: true, message: 'OK', repayment_id: 'rep-1' },
      error: null,
    }));
    const submitRpc = await submitLoanRepaymentRpc('loan-1', 2500, pastIso, 'Part 1', mockSb);
    assert.equal(submitRpc.success, true);
    assert.equal(rpcCalls[0].fn, 'submit_roomsplit_loan_repayment');
    assert.equal(rpcCalls[0].args.p_loan_id, 'loan-1');
    assert.equal(rpcCalls[0].args.p_amount, 2500);
    assert.equal(rpcCalls[0].args.p_repayment_date, pastIso);

    const reviewRpc = await reviewLoanRepaymentRpc('rep-1', 'confirmed', mockSb);
    assert.equal(reviewRpc.success, true);
    assert.equal(rpcCalls[1].fn, 'review_roomsplit_loan_repayment');
    assert.equal(rpcCalls[1].args.p_repayment_id, 'rep-1');
    assert.equal(rpcCalls[1].args.p_decision, 'confirmed');

    // End-to-end workflow with Admin (third party), Lender, and Borrower
    const adminAcc = (await previewRegisterAccount('Admin Five', 'admin_t5', 'Pass1234', 'Stage 4')).account!;
    const lenderAcc = (await previewRegisterAccount('Lender Five', 'lender_t5', 'Pass1234', 'Stage 2')).account!;
    const borrowerAcc = (await previewRegisterAccount('Borrower Five', 'borrower_t5', 'Pass1234', 'Stage 1')).account!;

    const grp = await previewCreateGroup(adminAcc.id, 'Dorm Task 5', 'T5Pass#1', 10000, 'IQD', 'Hall 5');
    assert.equal(grp.success, true);
    const gId = grp.groupId!;
    const gCode = (await previewFetchUserGroupsAndData(adminAcc.id)).groups.find((g) => g.id === gId)!.code;
    assert.equal((await previewJoinGroup(lenderAcc.id, gCode, 'T5Pass#1')).success, true);
    assert.equal((await previewJoinGroup(borrowerAcc.id, gCode, 'T5Pass#1')).success, true);

    // Future date rejected for expense & loan
    const futureExp = await previewCreateExpense(adminAcc.id, gId, {
      amount: 1000,
      description: 'Future Bread',
      date: futureIso,
      sharedMemberIds: [adminAcc.id, lenderAcc.id],
      paymentSource: 'group_fund',
      paidFromGroupFund: 1000,
      paidPersonally: 0,
    });
    assert.equal(futureExp.success, false);

    const futureLoan = await previewCreateLoan(lenderAcc.id, gId, borrowerAcc.id, lenderAcc.id, 10000, 'Future Loan', futureIso);
    assert.equal(futureLoan.success, false);

    // Past-dated expense & loan accepted, preserving original transaction dates, and flagged as backdated
    const pastExp = await previewCreateExpense(adminAcc.id, gId, {
      amount: 2000,
      description: 'Old Electricity',
      date: pastIso,
      sharedMemberIds: [adminAcc.id, lenderAcc.id, borrowerAcc.id],
      paymentSource: 'group_fund',
      paidFromGroupFund: 2000,
      paidPersonally: 0,
    });
    assert.equal(pastExp.success, true);

    const todayExp = await previewCreateExpense(adminAcc.id, gId, {
      amount: 1500,
      description: 'Today Bread',
      date: todayIso,
      sharedMemberIds: [adminAcc.id, lenderAcc.id, borrowerAcc.id],
      paymentSource: 'group_fund',
      paidFromGroupFund: 1500,
      paidPersonally: 0,
    });
    assert.equal(todayExp.success, true);

    const pastLoan = await previewCreateLoan(lenderAcc.id, gId, borrowerAcc.id, lenderAcc.id, 10000, 'Semester Books', pastIso);
    assert.equal(pastLoan.success, true);

    const bundle1 = await previewFetchUserGroupsAndData(borrowerAcc.id);
    const createdLoan = bundle1.loans.find((l) => l.groupId === gId && l.description === 'Semester Books')!;
    assert.equal(createdLoan.date, pastIso);
    assert.equal(createdLoan.remainingAmount, 10000);

    const backdatedExpAct = bundle1.activities.find((a) => a.groupId === gId && a.title === 'Old Electricity')!;
    const todayExpAct = bundle1.activities.find((a) => a.groupId === gId && a.title === 'Today Bread')!;
    const backdatedLoanAct = bundle1.activities.find((a) => a.groupId === gId && a.type === 'personal_loan')!;
    assert.equal(isTransactionBackdated(backdatedExpAct.date, backdatedExpAct.timestamp), true);
    assert.equal(backdatedExpAct.date, pastIso);
    assert.equal(isTransactionBackdated(todayExpAct.date, todayExpAct.timestamp), false);
    assert.equal(isTransactionBackdated(backdatedLoanAct.date, backdatedLoanAct.timestamp), true);
    assert.equal(backdatedLoanAct.date, pastIso);

    // Future date rejected for repayment submission
    const futureRepay = await previewSubmitLoanRepayment(borrowerAcc.id, createdLoan.id, 3000, futureIso, 'Future');
    assert.equal(futureRepay.success, false);

    // Scenario 1 & 2: Borrower submits two partial repayments -> both Pending, balance remains 10,000
    const sub1 = await previewSubmitLoanRepayment(borrowerAcc.id, createdLoan.id, 4000, pastIso, 'First part');
    const sub2 = await previewSubmitLoanRepayment(borrowerAcc.id, createdLoan.id, 3000, todayIso, 'Second part');
    assert.equal(sub1.success, true);
    assert.equal(sub2.success, true);

    const bundleAfterSub = await previewFetchUserGroupsAndData(borrowerAcc.id);
    const loanAfterSub = bundleAfterSub.loans.find((l) => l.id === createdLoan.id)!;
    assert.equal(loanAfterSub.remainingAmount, 10000);
    assert.equal(getLoanConfirmedPaidTotal(loanAfterSub), 0);
    assert.equal(getLoanPendingRepaymentsTotal(loanAfterSub), 7000);
    assert.equal(getLoanAvailableToRepay(loanAfterSub), 3000);
    assert.equal(loanAfterSub.repayments.every((r) => r.status === 'pending'), true);

    // Scenario 5: Over-repayment exceeding remainingAmount - sum(pendingRepayments) is rejected (4,000 > 3,000)
    const overSub = await previewSubmitLoanRepayment(borrowerAcc.id, createdLoan.id, 4000, todayIso, 'Too much');
    assert.equal(overSub.success, false);

    const rep1Id = loanAfterSub.repayments.find((r) => r.amount === 4000)!.id;
    const rep2Id = loanAfterSub.repayments.find((r) => r.amount === 3000)!.id;

    // Scenario 2: Borrower & Main Admin CANNOT confirm or reject repayments — strictly original lender only
    assert.equal((await previewReviewLoanRepayment(borrowerAcc.id, createdLoan.id, rep1Id, 'confirmed')).success, false);
    assert.equal((await previewReviewLoanRepayment(adminAcc.id, createdLoan.id, rep1Id, 'confirmed')).success, false);
    assert.equal((await previewReviewLoanRepayment(adminAcc.id, createdLoan.id, rep1Id, 'rejected')).success, false);

    // Scenario 3: Lender confirms first partial repayment (4,000) -> balance drops to 6,000, status partially_repaid
    const confirm1 = await previewReviewLoanRepayment(lenderAcc.id, createdLoan.id, rep1Id, 'confirmed');
    assert.equal(confirm1.success, true);

    // Scenario 4: Lender rejects second repayment (3,000) -> status rejected, balance stays 6,000, available becomes 6,000 again
    const reject2 = await previewReviewLoanRepayment(lenderAcc.id, createdLoan.id, rep2Id, 'rejected');
    assert.equal(reject2.success, true);

    const bundleAfterReview = await previewFetchUserGroupsAndData(lenderAcc.id);
    const loanAfterReview = bundleAfterReview.loans.find((l) => l.id === createdLoan.id)!;
    assert.equal(loanAfterReview.remainingAmount, 6000);
    assert.equal(loanAfterReview.status, 'partially_repaid');
    assert.equal(getLoanConfirmedPaidTotal(loanAfterReview), 4000);
    assert.equal(getLoanPendingRepaymentsTotal(loanAfterReview), 0);
    assert.equal(getLoanAvailableToRepay(loanAfterReview), 6000);
    assert.equal(loanAfterReview.repayments.find((r) => r.id === rep1Id)?.status, 'confirmed');
    assert.equal(loanAfterReview.repayments.find((r) => r.id === rep2Id)?.status, 'rejected');

    // Borrower submits final 6,000 repayment & Lender confirms -> loan settles completely, history retains all 3 attempts
    const sub3 = await previewSubmitLoanRepayment(borrowerAcc.id, createdLoan.id, 6000, todayIso, 'Final payoff');
    assert.equal(sub3.success, true);
    const rep3Id = (await previewFetchUserGroupsAndData(lenderAcc.id)).loans
      .find((l) => l.id === createdLoan.id)!
      .repayments.find((r) => r.status === 'pending')!.id;
    assert.equal((await previewReviewLoanRepayment(lenderAcc.id, createdLoan.id, rep3Id, 'confirmed')).success, true);

    const finalLoan = (await previewFetchUserGroupsAndData(lenderAcc.id)).loans.find((l) => l.id === createdLoan.id)!;
    assert.equal(finalLoan.remainingAmount, 0);
    assert.equal(finalLoan.status, 'settled');
    assert.equal(getLoanConfirmedPaidTotal(finalLoan), 10000);
    assert.equal(finalLoan.repayments.length, 3);
    assert.equal(finalLoan.repayments.filter((r) => r.status === 'confirmed').length, 2);
    assert.equal(finalLoan.repayments.filter((r) => r.status === 'rejected').length, 1);
  });

  await test('Task 6: Fund adjustments (add/deduct/return), RBAC, insufficient balance, history, SQL 007 & settlement accuracy', async () => {
    const todayIso = getTodayIsoDate();

    // Verify SQL migration 007 & schema_and_rls sync
    const migration007Path = path.resolve(
      process.cwd(),
      'supabase/migrations/007_group_fund_adjustments_and_returns.sql'
    );
    const schemaPath = path.resolve(process.cwd(), 'supabase/schema_and_rls.sql');
    const sql007 = fs.readFileSync(migration007Path, 'utf8');
    const schemaSql = fs.readFileSync(schemaPath, 'utf8');
    assert.equal(sql007.toUpperCase().includes('DROP TABLE'), false);
    assert.ok(sql007.includes('CREATE TABLE IF NOT EXISTS public.fund_adjustments'));
    assert.ok(sql007.includes('ALTER TABLE public.fund_adjustments ENABLE ROW LEVEL SECURITY;'));
    assert.ok(sql007.includes('public.get_roomsplit_available_fund'));
    assert.ok(sql007.includes('public.create_roomsplit_fund_adjustment'));
    assert.ok(sql007.includes('trg_fund_adjustments_not_future_date'));
    assert.ok(schemaSql.includes('CREATE TABLE IF NOT EXISTS public.fund_adjustments'));
    assert.ok(schemaSql.includes('public.create_roomsplit_fund_adjustment'));

    // Verify createFundAdjustmentRpc & mapDatabaseRowsToDomainState with fundAdjustments
    const { client: mockSb, rpcCalls } = createMockSupabase(() => ({
      data: { success: true, message: 'OK', adjustment_id: 'fadj-1' },
      error: null,
    }));
    const rpcRes = await createFundAdjustmentRpc(
      'grp-uuid-1',
      'return',
      4000,
      'Surplus refund',
      'u-2',
      todayIso,
      mockSb
    );
    assert.equal(rpcRes.success, true);
    assert.equal(rpcRes.adjustmentId, 'fadj-1');
    assert.equal(rpcCalls[0].fn, 'create_roomsplit_fund_adjustment');
    assert.equal(rpcCalls[0].args.p_adjustment_type, 'return');
    assert.equal(rpcCalls[0].args.p_recipient_id, 'u-2');

    const mapped = mapDatabaseRowsToDomainState({
      groups: [],
      members: [],
      contributions: [],
      fundRequests: [],
      fundAdjustments: [
        {
          id: 'fa-1',
          group_id: 'g-1',
          adjustment_type: 'return',
          amount: '4000.00',
          reason: 'Surplus refund',
          adjustment_date: todayIso,
          created_by_id: 'u-1',
          created_by_name: 'Abdullah',
          recipient_id: 'u-2',
          recipient_name: 'Hassan',
          created_at: '2026-11-14T10:30:00.000Z',
        },
      ],
      expenses: [],
      loans: [],
      repayments: [],
      settlements: [],
      activities: [],
    });
    assert.equal(mapped.fundAdjustments.length, 1);
    assert.equal(mapped.fundAdjustments[0].type, 'return');
    assert.equal(mapped.fundAdjustments[0].amount, 4000);
    assert.equal(mapped.fundAdjustments[0].recipientName, 'Hassan');

    // End-to-end 8 scenarios in preview DB
    const mainAdmin = (await previewRegisterAccount('Main Six', 'main_t6', 'Pass1234', 'Stage 4')).account!;
    const coAdmin = (await previewRegisterAccount('Co Six', 'coadmin_t6', 'Pass1234', 'Stage 3')).account!;
    const member = (await previewRegisterAccount('Member Six', 'member_t6', 'Pass1234', 'Stage 2')).account!;

    const grp = await previewCreateGroup(mainAdmin.id, 'Dorm Task 6', 'T6Pass#1', 0, 'IQD', 'Hall 6');
    assert.equal(grp.success, true);
    const gId = grp.groupId!;
    const gCode = (await previewFetchUserGroupsAndData(mainAdmin.id)).groups.find((g) => g.id === gId)!.code;
    assert.equal((await previewJoinGroup(coAdmin.id, gCode, 'T6Pass#1')).success, true);
    assert.equal((await previewJoinGroup(member.id, gCode, 'T6Pass#1')).success, true);
    assert.equal(await previewSetMemberRole(mainAdmin.id, gId, coAdmin.id, 'co_admin'), true);

    // Main Admin and Co-Admin each contribute 10,000 so starting fund = 20,000
    assert.equal((await previewConfirmContribution(mainAdmin.id, gId, mainAdmin.id, 10000, 'Deposit')).success, true);
    assert.equal((await previewConfirmContribution(mainAdmin.id, gId, coAdmin.id, 10000, 'Deposit')).success, true);

    // Scenario 1: Main Admin adds money (5,000) -> balance 25,000
    const s1 = await previewCreateFundAdjustment(mainAdmin.id, gId, 'add', 5000, 'Main Admin reserve top-up', undefined, todayIso);
    assert.equal(s1.success, true);

    // Scenario 2: Co-Admin adds money (3,000) -> balance 28,000
    const s2 = await previewCreateFundAdjustment(coAdmin.id, gId, 'add', 3000, 'Co-Admin electric rebate', undefined, todayIso);
    assert.equal(s2.success, true);

    // Scenario 3: Main Admin deducts money (4,000) -> balance 24,000
    const s3 = await previewCreateFundAdjustment(mainAdmin.id, gId, 'deduct', 4000, 'Emergency lock repair', undefined, todayIso);
    assert.equal(s3.success, true);

    // Scenario 4: Co-Admin deducts money (2,000) -> balance 22,000
    const s4 = await previewCreateFundAdjustment(coAdmin.id, gId, 'deduct', 2000, 'Service fee', undefined, todayIso);
    assert.equal(s4.success, true);

    // Scenario 5: ONLY Main Admin can return money (Co-Admin & ordinary Member rejected)
    const s5CoAdmin = await previewCreateFundAdjustment(coAdmin.id, gId, 'return', 2000, 'Try return', member.id, todayIso);
    const s5Member = await previewCreateFundAdjustment(member.id, gId, 'return', 2000, 'Try return', member.id, todayIso);
    assert.equal(s5CoAdmin.success, false);
    assert.equal(s5Member.success, false);

    const s5Main = await previewCreateFundAdjustment(mainAdmin.id, gId, 'return', 6000, 'Return extra cash to Co-Admin', coAdmin.id, todayIso);
    assert.equal(s5Main.success, true); // Remaining balance now = 22,000 - 6,000 = 16,000

    // Scenario 6: Insufficient fund balance prevents deductions & returns (> 16,000)
    const s6DeductOver = await previewCreateFundAdjustment(coAdmin.id, gId, 'deduct', 16500, 'Over deduct', undefined, todayIso);
    const s6ReturnOver = await previewCreateFundAdjustment(mainAdmin.id, gId, 'return', 17000, 'Over return', member.id, todayIso);
    const s6ExpenseOver = await previewCreateExpense(mainAdmin.id, gId, {
      amount: 16500,
      description: 'Over budget expense',
      date: todayIso,
      sharedMemberIds: [mainAdmin.id, coAdmin.id, member.id],
      paymentSource: 'group_fund',
      paidFromGroupFund: 16500,
      paidPersonally: 0,
    });
    assert.equal(s6DeductOver.success, false);
    assert.equal(s6ReturnOver.success, false);
    assert.equal(s6ExpenseOver.success, false);

    // Scenario 7: Fund history displays every transaction accurately (add, deduct, return, member contribution)
    const bundle = await previewFetchUserGroupsAndData(member.id);
    const grpAdjustments = bundle.fundAdjustments.filter((a) => a.groupId === gId);
    assert.equal(grpAdjustments.length, 5);
    assert.equal(grpAdjustments.filter((a) => a.type === 'add').length, 2);
    assert.equal(grpAdjustments.filter((a) => a.type === 'deduct').length, 2);
    assert.equal(grpAdjustments.filter((a) => a.type === 'return').length, 1);

    const retEntry = grpAdjustments.find((a) => a.type === 'return')!;
    assert.equal(retEntry.recipientId, coAdmin.id);
    assert.equal(retEntry.recipientName, coAdmin.name);
    assert.equal(retEntry.createdById, mainAdmin.id);
    assert.equal(retEntry.reason, 'Return extra cash to Co-Admin');
    assert.ok(Boolean(retEntry.createdAt));

    const fundActCount = bundle.activities.filter(
      (act) => act.groupId === gId && act.type === 'fund_adjustment'
    ).length;
    assert.equal(fundActCount, 5);

    // Scenario 8: Group balances & settlements remain accurate
    assert.equal(
      (
        await previewCreateExpense(member.id, gId, {
          amount: 12000,
          description: 'Room Fridge Service',
          date: todayIso,
          sharedMemberIds: [mainAdmin.id, coAdmin.id, member.id],
          paymentSource: 'group_fund',
          paidFromGroupFund: 12000,
          paidPersonally: 0,
        })
      ).success,
      true
    );

    const finalBundle = await previewFetchUserGroupsAndData(mainAdmin.id);
    const activeGrp = finalBundle.groups.find((g) => g.id === gId)!;
    const summary = calculateGroupFinancialSummary(
      activeGrp,
      finalBundle.contributions,
      finalBundle.expenses,
      finalBundle.loans,
      finalBundle.settlementTransfers,
      finalBundle.fundAdjustments
    );
    // Available fund = 16,000 - 12,000 = 4,000
    assert.equal(summary.remainingGroupFund, 4000);
    // Main Admin: 10,000 contrib - 4,000 share = +6,000
    // Co-Admin: 10,000 contrib - 4,000 share - 6,000 returned = 0
    // Member: 0 contrib - 4,000 share = -4,000
    assert.equal(summary.memberStats[mainAdmin.id].currentBalance, 6000);
    assert.equal(summary.memberStats[coAdmin.id].currentBalance, 0);
    assert.equal(summary.memberStats[member.id].currentBalance, -4000);
    assert.equal(summary.totalOwed, summary.totalReceivable);
  });

  await test('Task 7: University account expiry, immutable stage, ownership transfer, empty group deletion, dry-run & idempotency', async () => {
    // Verify SQL migration 008, schema_and_rls sync, Edge Function safety & zero service_role leaks in src/
    const migration008Path = path.resolve(
      process.cwd(),
      'supabase/migrations/008_account_expiry_and_group_lifecycle.sql'
    );
    const schemaPath = path.resolve(process.cwd(), 'supabase/schema_and_rls.sql');
    const edgeFnPath = path.resolve(
      process.cwd(),
      'supabase/functions/account-lifecycle-cleanup/index.ts'
    );

    const sql008 = fs.readFileSync(migration008Path, 'utf8');
    const schemaSql = fs.readFileSync(schemaPath, 'utf8');
    const edgeFnCode = fs.readFileSync(edgeFnPath, 'utf8');

    assert.equal(sql008.toUpperCase().includes('DROP TABLE'), false);
    assert.equal(sql008.toUpperCase().includes('TRUNCATE'), false);
    assert.ok(sql008.includes('account_expires_at DATE'));
    assert.ok(sql008.includes('WHERE account_expires_at IS NULL'));
    assert.ok(sql008.includes('trg_profiles_lock_account_expires_at'));
    assert.ok(sql008.includes('public.process_roomsplit_account_lifecycle'));
    assert.ok(sql008.includes('p_dry_run BOOLEAN DEFAULT TRUE'));
    assert.ok(sql008.includes('pg_advisory_xact_lock'));
    assert.ok(sql008.includes('REVOKE ALL ON FUNCTION public.process_roomsplit_account_lifecycle'));
    assert.ok(sql008.includes('GRANT EXECUTE ON FUNCTION public.process_roomsplit_account_lifecycle(BOOLEAN, DATE) TO service_role'));
    assert.ok(schemaSql.includes('public.process_roomsplit_account_lifecycle'));
    assert.ok(schemaSql.includes('trg_profiles_lock_account_expires_at'));
    assert.ok(edgeFnCode.includes("ENABLE_PERMANENT_ACCOUNT_DELETION"));
    assert.ok(edgeFnCode.includes('auth.admin.deleteUser'));
    assert.ok(edgeFnCode.includes('effectiveDryRun = !(permanentEnabled && requestedExecute)'));

    // Ensure frontend src/ never contains service_role keys or calls permanent cleanup RPC
    const walkSrc = (dir: string): string[] => {
      let out: string[] = [];
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) out = out.concat(walkSrc(full));
        else if (/\.(ts|tsx)$/.test(entry.name)) out.push(full);
      }
      return out;
    };
    for (const file of walkSrc(path.resolve(process.cwd(), 'src'))) {
      const content = fs.readFileSync(file, 'utf8');
      assert.equal(content.includes('SUPABASE_SERVICE_ROLE_KEY'), false);
      assert.equal(content.includes('process_roomsplit_account_lifecycle'), false);
    }

    // Verify Clerk + Supabase service blocks expired account in get_my_roomsplit_profile and signs Clerk out
    const expiredClerk = createMockClerkAuth({
      username: 'old_student',
      password: 'Pass1234',
      clerkId: 'user_clerk_expired',
    });
    const { client: expiredLoginMock } = createMockSupabase(() => ({
      data: {
        found: true,
        expired: true,
        account_expires_at: '2026-07-31',
        message: 'This university account has expired and can no longer access RoomSplit.',
      },
      error: null,
    }));
    const expiredSbLogin = await loginWithUsernameAndPassword(
      'old_student',
      'Pass1234',
      expiredClerk.adapter,
      expiredLoginMock
    );
    assert.equal(expiredSbLogin.success, false);
    assert.ok((expiredSbLogin.message || '').toLowerCase().includes('expired'));
    assert.equal(expiredClerk.adapter.isSignedIn, false);
    assert.equal(expiredClerk.getSignOutCount(), 1);

    // Flush any Stage 4 preview accounts created by earlier tests so lifecycle counts reflect Task 7 scenarios cleanly
    await previewRunAccountLifecycleCleanup({
      dryRun: false,
      enablePermanentDeletion: true,
      asOfDate: '2027-07-31',
    });

    // Scenario 1: Stage expiry dates for Nov 2026 registration
    const nov2026 = '2026-11-14T09:00:00.000Z';
    const stage1Owner = (
      await previewRegisterAccount('Stage One', 's1_owner_t7', 'Pass1234', 'Stage 1', nov2026)
    ).account!;
    const stage2Acc = (
      await previewRegisterAccount('Stage Two', 's2_user_t7', 'Pass1234', 'Stage 2', nov2026)
    ).account!;
    const stage3Acc = (
      await previewRegisterAccount('Stage Three', 's3_user_t7', 'Pass1234', 'Stage 3', nov2026)
    ).account!;
    const stage4Owner = (
      await previewRegisterAccount('Stage Four', 's4_owner_t7', 'Pass1234', 'Stage 4', nov2026)
    ).account!;
    const stage4Solo = (
      await previewRegisterAccount('Solo Four', 's4_solo_t7', 'Pass1234', 'Stage 4', nov2026)
    ).account!;
    const stage4Other = (
      await previewRegisterAccount('Other Four', 's4_other_t7', 'Pass1234', 'Stage 4', nov2026)
    ).account!;

    assert.equal(stage1Owner.accountExpiresAt, '2030-07-31');
    assert.equal(stage2Acc.accountExpiresAt, '2029-07-31');
    assert.equal(stage3Acc.accountExpiresAt, '2028-07-31');
    assert.equal(stage4Owner.accountExpiresAt, '2027-07-31');
    assert.equal(calculateAccountExpiryDate('Stage 1', nov2026), '2030-07-31');

    // Scenario 2: Repeating a year / editing stage does NOT extend or recalculate expiry
    const stageUpdateRes = await previewUpdateProfile(
      stage4Owner.id,
      'Stage Four Repeated',
      '',
      '',
      'Stage 1'
    );
    assert.equal(stageUpdateRes.success, true);
    assert.equal(stageUpdateRes.account?.universityStage, 'Stage 1');
    assert.equal(stageUpdateRes.account?.accountExpiresAt, '2027-07-31');

    // Scenario 3: Expired user immediately loses access on/after expiry date
    assert.equal(
      (await previewLoginAccount('s4_owner_t7', 'Pass1234', '2027-07-30')).success,
      true
    );
    const blockedLogin = await previewLoginAccount('s4_owner_t7', 'Pass1234', '2027-07-31');
    assert.equal(blockedLogin.success, false);
    const expiredSessionCheck = await previewGetCurrentSessionAndProfile('2027-07-31');
    assert.equal(expiredSessionCheck.userId, null);

    // Build groups to test Scenarios 4, 5, 6, 7, 8:
    // Group A (Co-Admin present): Main Admin = stage4Owner (2027), Members joined in order:
    //   1) stage1Owner (Member, 2030) joined first
    //   2) stage2Acc (Co-Admin, 2029) joined second
    //   3) stage3Acc (Co-Admin, 2028) joined third
    // When stage4Owner expires in 2027-07-31, Co-Admin stage2Acc (earliest-joined Co-Admin) must inherit!
    const grpA = await previewCreateGroup(stage4Owner.id, 'Group With CoAdmin', 'G7Pass#1', 0, 'IQD', 'Dorm A');
    const grpAId = grpA.groupId!;
    const grpACode = (await previewFetchUserGroupsAndData(stage4Owner.id)).groups.find((g) => g.id === grpAId)!.code;
    await previewJoinGroup(stage1Owner.id, grpACode, 'G7Pass#1');
    await new Promise((r) => setTimeout(r, 5));
    await previewJoinGroup(stage2Acc.id, grpACode, 'G7Pass#1');
    await new Promise((r) => setTimeout(r, 5));
    await previewJoinGroup(stage3Acc.id, grpACode, 'G7Pass#1');
    await previewSetMemberRole(stage4Owner.id, grpAId, stage2Acc.id, 'co_admin');
    await previewSetMemberRole(stage4Owner.id, grpAId, stage3Acc.id, 'co_admin');

    // Seed financial records in Group A involving stage4Owner (20,000 contribution + 6,000 expense + 4,000 loan)
    await previewConfirmContribution(stage4Owner.id, grpAId, stage4Owner.id, 20000, 'Admin fund');
    await previewConfirmContribution(stage4Owner.id, grpAId, stage2Acc.id, 10000, 'CoAdmin fund');
    await previewCreateExpense(stage4Owner.id, grpAId, {
      amount: 6000,
      description: 'Group A Cooking Oil',
      date: getTodayIsoDate(),
      sharedMemberIds: [stage4Owner.id, stage1Owner.id, stage2Acc.id],
      paymentSource: 'group_fund',
      paidFromGroupFund: 6000,
      paidPersonally: 0,
    });
    await previewCreateLoan(stage4Owner.id, grpAId, stage1Owner.id, stage4Owner.id, 4000, 'Book loan', getTodayIsoDate());

    // Group B (No Co-Admin): Main Admin = stage4Owner (2027), Members joined in order:
    //   1) stage3Acc (Member, 2028) joined first
    //   2) stage1Owner (Member, 2030) joined second
    // When stage4Owner expires in 2027-07-31, earliest-joined active Member (stage3Acc) must inherit!
    const grpB = await previewCreateGroup(stage4Owner.id, 'Group No CoAdmin', 'G7Pass#2', 0, 'IQD', 'Dorm B');
    const grpBId = grpB.groupId!;
    const grpBCode = (await previewFetchUserGroupsAndData(stage4Owner.id)).groups.find((g) => g.id === grpBId)!.code;
    await previewJoinGroup(stage3Acc.id, grpBCode, 'G7Pass#2');
    await new Promise((r) => setTimeout(r, 5));
    await previewJoinGroup(stage1Owner.id, grpBCode, 'G7Pass#2');

    // Group C (All members expire in 2027): Main Admin = stage4Solo (2027) + Member = stage4Other (2027)
    const grpC = await previewCreateGroup(stage4Solo.id, 'Group All Expiring', 'G7Pass#3', 0, 'IQD', 'Dorm C');
    const grpCId = grpC.groupId!;
    const grpCCode = (await previewFetchUserGroupsAndData(stage4Solo.id)).groups.find((g) => g.id === grpCId)!.code;
    await previewJoinGroup(stage4Other.id, grpCCode, 'G7Pass#3');
    await previewConfirmContribution(stage4Solo.id, grpCId, stage4Solo.id, 15000, 'Solo fund');
    await previewCreateExpense(stage4Solo.id, grpCId, {
      amount: 5000,
      description: 'Soon Deleted Group Expense',
      date: getTodayIsoDate(),
      sharedMemberIds: [stage4Solo.id, stage4Other.id],
      paymentSource: 'group_fund',
      paidFromGroupFund: 5000,
      paidPersonally: 0,
    });

    // Keep surviving non-Stage-4 users and groups recently active in July 2027 so this test
    // isolates university-stage expiry rules from the 3-month / 5-month inactivity rules.
    const july2027Activity = '2027-07-20T10:00:00.000Z';
    for (const uid of [stage1Owner.id, stage2Acc.id, stage3Acc.id]) {
      await previewSetActivityTimestampsForTest({ userId: uid, userLastActivityAt: july2027Activity });
    }
    for (const gid of [grpAId, grpBId, grpCId]) {
      await previewSetActivityTimestampsForTest({ groupId: gid, groupLastActivityAt: july2027Activity });
    }

    // Scenario 8a: Dry-Run (default, even if dryRun: false passed without enablePermanentDeletion: true) MUST NOT mutate state!
    const dryRunDefault = await previewRunAccountLifecycleCleanup({ asOfDate: '2027-07-31' });
    assert.equal(dryRunDefault.dryRun, true);
    assert.equal(dryRunDefault.counts.expiredAccounts, 3);
    assert.equal(dryRunDefault.counts.ownershipTransfers, 2);
    assert.equal(dryRunDefault.groupsToDelete.some((g) => g.groupId === grpCId), true);
    assert.equal(dryRunDefault.counts.groupsDeleted, 0);

    const guardWithoutEnableFlag = await previewRunAccountLifecycleCleanup({
      dryRun: false,
      asOfDate: '2027-07-31',
    });
    assert.equal(guardWithoutEnableFlag.dryRun, true);
    assert.equal((await previewFetchUserGroupsAndData(stage4Solo.id)).groups.some((g) => g.id === grpCId), true);

    // Execute lifecycle cleanup as of 2027-07-31 (explicit enablePermanentDeletion: true)
    const run2027 = await previewRunAccountLifecycleCleanup({
      dryRun: false,
      enablePermanentDeletion: true,
      asOfDate: '2027-07-31',
    });
    assert.equal(run2027.dryRun, false);
    assert.equal(run2027.counts.expiredAccounts, 3);
    assert.equal(run2027.counts.ownershipTransfers, 2);
    assert.equal(run2027.counts.groupsDeleted, 1);

    // Scenario 4 & 5: Group A survived, earliest Co-Admin (stage2Acc) is Main Admin, expired owner removed,
    // AND Group A financial records + balances remain completely intact!
    const after2027Stage2 = await previewFetchUserGroupsAndData(stage2Acc.id);
    const groupAAfter = after2027Stage2.groups.find((g) => g.id === grpAId)!;
    assert.ok(groupAAfter);
    assert.equal(groupAAfter.mainAdminId, stage2Acc.id);
    assert.equal(groupAAfter.members.find((m) => m.id === stage2Acc.id)?.role, 'main_admin');
    assert.equal(groupAAfter.members.some((m) => m.id === stage4Owner.id), false);
    const groupASummary = calculateGroupFinancialSummary(
      groupAAfter,
      after2027Stage2.contributions,
      after2027Stage2.expenses,
      after2027Stage2.loans,
      after2027Stage2.settlementTransfers,
      after2027Stage2.fundAdjustments
    );
    assert.equal(groupASummary.totalContributions, 30000);
    assert.equal(groupASummary.totalExpenses, 6000);
    assert.equal(groupASummary.remainingGroupFund, 24000);
    assert.equal(after2027Stage2.loans.filter((l) => l.groupId === grpAId).length, 1);

    // Scenario 6: Group B survived, NO Co-Admin existed -> earliest-joined Member (stage3Acc) became Main Admin!
    const after2027Stage3 = await previewFetchUserGroupsAndData(stage3Acc.id);
    const groupBAfter = after2027Stage3.groups.find((g) => g.id === grpBId)!;
    assert.ok(groupBAfter);
    assert.equal(groupBAfter.mainAdminId, stage3Acc.id);
    assert.equal(groupBAfter.members.find((m) => m.id === stage3Acc.id)?.role, 'main_admin');
    assert.equal(groupBAfter.members.some((m) => m.id === stage4Owner.id), false);

    // Scenario 7: Group C had 0 active members -> deleted with its group data, without touching Groups A or B
    assert.equal(
      (await previewLoginAccount('s4_solo_t7', 'Pass1234', '2027-07-31')).success,
      false
    );
    assert.equal(
      after2027Stage2.groups.some((g) => g.id === grpCId),
      false
    );

    // Scenario 8b: Running lifecycle cleanup twice on same date is completely idempotent!
    const run2027Repeat = await previewRunAccountLifecycleCleanup({
      dryRun: false,
      enablePermanentDeletion: true,
      asOfDate: '2027-07-31',
    });
    assert.equal(run2027Repeat.counts.expiredAccounts, 0);
    assert.equal(run2027Repeat.counts.ownershipTransfers, 0);
    assert.equal(run2027Repeat.counts.membershipRemovals, 0);
    assert.equal(run2027Repeat.counts.groupsDeleted, 0);
  });

  await test('Task 9: Advanced fund customization, member fund management, additional funds, SQL 009 & settlement accuracy', async () => {
    const todayIso = getTodayIsoDate();

    // Verify SQL migration 009 & schema_and_rls / 001 sync
    const migration009Path = path.resolve(
      process.cwd(),
      'supabase/migrations/009_advanced_fund_customization_and_member_funds.sql'
    );
    const migration001Path = path.resolve(
      process.cwd(),
      'supabase/migrations/001_roomsplit_supabase.sql'
    );
    const schemaPath = path.resolve(process.cwd(), 'supabase/schema_and_rls.sql');
    const sql009 = fs.readFileSync(migration009Path, 'utf8');
    const sql001 = fs.readFileSync(migration001Path, 'utf8');
    const schemaSql = fs.readFileSync(schemaPath, 'utf8');

    assert.equal(sql009.toUpperCase().includes('DROP TABLE'), false);
    assert.equal(sql009.toUpperCase().includes('TRUNCATE'), false);
    assert.ok(sql009.includes('CREATE TABLE IF NOT EXISTS public.group_funds'));
    assert.ok(sql009.includes('ALTER TABLE public.group_funds ENABLE ROW LEVEL SECURITY;'));
    assert.ok(sql009.includes('public.get_roomsplit_single_fund_balance'));
    assert.ok(sql009.includes('public.customize_roomsplit_fund'));
    assert.ok(sql009.includes('public.create_roomsplit_additional_fund'));
    assert.ok(sql009.includes('public.manage_roomsplit_member_fund'));
    assert.ok(sql009.includes('p_fund_id UUID DEFAULT NULL'));
    assert.equal(schemaSql, sql001);

    // Verify Task 9 Supabase RPC wrappers & row mapper
    const { client: mockSb, rpcCalls } = createMockSupabase((fn) => ({
      data: {
        success: true,
        message: 'OK',
        fund_id: fn.includes('fund') ? 'fund-uuid-1' : undefined,
        adjustment_id: fn.includes('manage') || fn.includes('adjustment') ? 'adj-uuid-1' : undefined,
      },
      error: null,
    }));

    const custRes = await customizeGroupFundRpc(
      'grp-1',
      'fund-1',
      {
        name: 'Primary Room Fund',
        description: 'Custom per-stage split',
        contributionMode: 'custom',
        expectedContributionPerMember: 10000,
        memberTargets: { 'u-1': 12000, 'u-2': 8000 },
        reason: 'Updated room tiers',
      },
      mockSb
    );
    assert.equal(custRes.success, true);
    assert.equal(custRes.fundId, 'fund-uuid-1');
    assert.equal(rpcCalls[0].fn, 'customize_roomsplit_fund');
    assert.equal(rpcCalls[0].args.p_contribution_mode, 'custom');

    const addFundRes = await createAdditionalFundRpc(
      'grp-1',
      {
        name: 'Cleaning & Utilities',
        description: 'Monthly bills reserve',
        contributionMode: 'equal',
        expectedContributionPerMember: 5000,
        initialAmount: 10000,
        initialReason: 'Opening float',
        date: todayIso,
      },
      mockSb
    );
    assert.equal(addFundRes.success, true);
    assert.equal(rpcCalls[1].fn, 'create_roomsplit_additional_fund');
    assert.equal(rpcCalls[1].args.p_initial_amount, 10000);

    const mgrRes = await manageMemberFundRpc(
      'grp-1',
      {
        fundId: 'fund-uuid-1',
        targetMemberId: 'u-2',
        action: 'add',
        amount: 5000,
        reason: 'Collected in person',
        date: todayIso,
      },
      mockSb
    );
    assert.equal(mgrRes.success, true);
    assert.equal(mgrRes.adjustmentId, 'adj-uuid-1');
    assert.equal(rpcCalls[2].fn, 'manage_roomsplit_member_fund');
    assert.equal(rpcCalls[2].args.p_action, 'add');

    await createFundAdjustmentRpc(
      'grp-1',
      'return',
      2000,
      'Return overpay',
      'u-2',
      todayIso,
      mockSb,
      'fund-uuid-1'
    );
    assert.equal(rpcCalls[3].fn, 'create_roomsplit_fund_adjustment');
    assert.equal(rpcCalls[3].args.p_fund_id, 'fund-uuid-1');

    await createExpenseRpc(
      'grp-1',
      {
        amount: 3000,
        description: 'Detergent',
        date: todayIso,
        sharedMemberIds: ['u-1', 'u-2'],
        paymentSource: 'group_fund',
        paidFromGroupFund: 3000,
        paidPersonally: 0,
        fundId: 'fund-uuid-1',
      },
      mockSb
    );
    assert.equal(rpcCalls[4].fn, 'create_roomsplit_expense');
    assert.equal(rpcCalls[4].args.p_fund_id, 'fund-uuid-1');

    const mapped = mapDatabaseRowsToDomainState({
      groups: [
        {
          id: 'grp-1',
          name: 'Room 101',
          code: 'RS-TEST99',
          initial_fund: 0,
          currency: 'IQD',
          description: '',
          expected_contribution_per_member: 10000,
          main_admin_id: 'u-1',
          is_archived: false,
          created_at: '2026-11-15T10:00:00.000Z',
        },
      ],
      groupFunds: [
        {
          id: 'fund-uuid-1',
          group_id: 'grp-1',
          name: 'Cleaning & Utilities',
          description: 'Monthly bills reserve',
          is_primary: false,
          contribution_mode: 'custom',
          expected_contribution_per_member: '5000.00',
          member_targets: { 'u-1': 6000, 'u-2': 4000 },
          created_by_id: 'u-1',
          created_by_name: 'Abdullah',
          created_at: '2026-11-15T10:05:00.000Z',
        },
      ],
      members: [],
      contributions: [],
      fundRequests: [],
      fundAdjustments: [
        {
          id: 'fadj-9',
          group_id: 'grp-1',
          fund_id: 'fund-uuid-1',
          fund_name: 'Cleaning & Utilities',
          adjustment_type: 'member_add',
          amount: '5000.00',
          reason: 'Collected in person',
          adjustment_date: todayIso,
          created_by_id: 'u-1',
          created_by_name: 'Abdullah',
          recipient_id: null,
          recipient_name: null,
          target_member_id: 'u-2',
          target_member_name: 'Hassan',
          metadata: { action: 'member_add' },
          created_at: '2026-11-15T10:10:00.000Z',
        },
      ],
      expenses: [],
      loans: [],
      repayments: [],
      settlements: [],
      activities: [],
    });
    assert.equal(mapped.groupFunds.length, 1);
    assert.equal(mapped.groupFunds[0].contributionMode, 'custom');
    assert.equal(mapped.groupFunds[0].memberTargets?.['u-1'], 6000);
    assert.equal(mapped.fundAdjustments[0].fundId, 'fund-uuid-1');
    assert.equal(mapped.fundAdjustments[0].targetMemberName, 'Hassan');

    // End-to-end Task 9 scenarios in local preview DB
    const mainAdmin = (await previewRegisterAccount('Main Nine', 'main_t9', 'Pass1234', 'Stage 2')).account!;
    const coAdmin = (await previewRegisterAccount('Co Nine', 'coadmin_t9', 'Pass1234', 'Stage 2')).account!;
    const member = (await previewRegisterAccount('Member Nine', 'member_t9', 'Pass1234', 'Stage 1')).account!;

    const grp = await previewCreateGroup(mainAdmin.id, 'Dorm Task 9', 'T9Pass#1', 0, 'IQD', 'Hall 9');
    assert.equal(grp.success, true);
    const gId = grp.groupId!;
    const gCode = (await previewFetchUserGroupsAndData(mainAdmin.id)).groups.find((g) => g.id === gId)!.code;
    assert.equal((await previewJoinGroup(coAdmin.id, gCode, 'T9Pass#1')).success, true);
    assert.equal((await previewJoinGroup(member.id, gCode, 'T9Pass#1')).success, true);
    assert.equal(await previewSetMemberRole(mainAdmin.id, gId, coAdmin.id, 'co_admin'), true);

    // Confirm initial Primary Fund contributions: Main Admin 10,000, Co-Admin 10,000 -> Primary = 20,000
    assert.equal((await previewConfirmContribution(mainAdmin.id, gId, mainAdmin.id, 10000, 'Deposit')).success, true);
    assert.equal((await previewConfirmContribution(mainAdmin.id, gId, coAdmin.id, 10000, 'Deposit')).success, true);

    const initBundle = await previewFetchUserGroupsAndData(mainAdmin.id);
    const primaryFund = initBundle.groupFunds.find((f) => f.groupId === gId && f.isPrimary)!;
    assert.ok(primaryFund);

    // RBAC: Co-Admin and ordinary Member CANNOT customize fund, create additional fund, or manage member funds
    assert.equal(
      (
        await previewCustomizeGroupFund(coAdmin.id, gId, primaryFund.id, {
          name: 'CoAdmin Hack',
          contributionMode: 'equal',
          expectedContributionPerMember: 15000,
        })
      ).success,
      false
    );
    assert.equal(
      (
        await previewCreateAdditionalFund(coAdmin.id, gId, {
          name: 'CoAdmin Fund',
          contributionMode: 'equal',
          expectedContributionPerMember: 5000,
        })
      ).success,
      false
    );
    assert.equal(
      (
        await previewManageMemberFund(member.id, gId, {
          fundId: primaryFund.id,
          targetMemberId: member.id,
          action: 'add',
          amount: 2000,
          reason: 'Self topup',
          date: todayIso,
        })
      ).success,
      false
    );

    // Customize existing primary fund in place (no duplicate fund created, preserves 20,000 balance)
    const customizeRes = await previewCustomizeGroupFund(mainAdmin.id, gId, primaryFund.id, {
      name: 'Dorm 9 Core Fund',
      description: 'Updated with per-member targets',
      contributionMode: 'custom',
      expectedContributionPerMember: 10000,
      memberTargets: {
        [mainAdmin.id]: 12000,
        [coAdmin.id]: 10000,
        [member.id]: 8000,
      },
      reason: 'Custom targets for room members',
    });
    assert.equal(customizeRes.success, true);
    const afterCustomize = await previewFetchUserGroupsAndData(mainAdmin.id);
    assert.equal(afterCustomize.groupFunds.filter((f) => f.groupId === gId).length, 1);
    assert.equal(afterCustomize.groupFunds.find((f) => f.id === primaryFund.id)?.name, 'Dorm 9 Core Fund');
    assert.equal(
      afterCustomize.contributions.find((c) => c.groupId === gId && c.memberId === member.id)?.expectedAmount,
      8000
    );
    assert.equal(
      afterCustomize.contributions.find((c) => c.groupId === gId && c.memberId === coAdmin.id)?.confirmedAmount,
      10000
    );

    // Create additional named fund with 5,000 opening float
    const addFundResPreview = await previewCreateAdditionalFund(mainAdmin.id, gId, {
      name: 'Winter Heater Fund',
      description: 'Seasonal electricity & kerosene reserve',
      contributionMode: 'equal',
      expectedContributionPerMember: 5000,
      initialAmount: 5000,
      initialReason: 'Initial heater reserve',
      date: todayIso,
    });
    assert.equal(addFundResPreview.success, true);
    const extraFundId = addFundResPreview.fundId!;

    // Manage Member Funds for self (Main Admin) & another member (Member) on Additional Fund
    const selfAdd = await previewManageMemberFund(mainAdmin.id, gId, {
      fundId: extraFundId,
      targetMemberId: mainAdmin.id,
      action: 'add',
      amount: 4000,
      reason: 'Main Admin heater share',
      date: todayIso,
    });
    assert.equal(selfAdd.success, true);

    const otherAdd = await previewManageMemberFund(mainAdmin.id, gId, {
      fundId: extraFundId,
      targetMemberId: member.id,
      action: 'add',
      amount: 6000,
      reason: 'Member heater share',
      date: todayIso,
    });
    assert.equal(otherAdd.success, true);

    // Deduct from Member on Additional Fund & verify over-deduct exceeding Member's contribution fails
    const overMemberDeduct = await previewManageMemberFund(mainAdmin.id, gId, {
      fundId: extraFundId,
      targetMemberId: member.id,
      action: 'deduct',
      amount: 7000,
      reason: 'Too much',
      date: todayIso,
    });
    assert.equal(overMemberDeduct.success, false);

    const memberDeduct = await previewManageMemberFund(mainAdmin.id, gId, {
      fundId: extraFundId,
      targetMemberId: member.id,
      action: 'deduct',
      amount: 1000,
      reason: 'Correction on heater receipt',
      date: todayIso,
    });
    assert.equal(memberDeduct.success, true);

    // Set member expected target on Additional Fund
    const setTargetRes = await previewManageMemberFund(mainAdmin.id, gId, {
      fundId: extraFundId,
      targetMemberId: member.id,
      action: 'set_target',
      amount: 7500,
      reason: 'Needs extra heater hours',
      date: todayIso,
    });
    assert.equal(setTargetRes.success, true);

    // Right now:
    // Primary Fund = 10,000 + 10,000 = 20,000
    // Additional Fund = 5,000 (initial) + 4,000 (main) + 6,000 (member) - 1,000 (member_deduct) = 14,000
    // Test fund-scoped expense (6,000) and return (2,000 to Member) on Additional Fund,
    // and ensure spending > 14,000 on Additional Fund is blocked even though Total Group Fund is 34,000!
    const overScopedExp = await previewCreateExpense(mainAdmin.id, gId, {
      amount: 15000,
      description: 'Over heater budget',
      date: todayIso,
      sharedMemberIds: [mainAdmin.id, coAdmin.id, member.id],
      paymentSource: 'group_fund',
      paidFromGroupFund: 15000,
      paidPersonally: 0,
      fundId: extraFundId,
    });
    assert.equal(overScopedExp.success, false);

    const scopedExp = await previewCreateExpense(mainAdmin.id, gId, {
      amount: 6000,
      description: 'Heater coils',
      date: todayIso,
      sharedMemberIds: [mainAdmin.id, coAdmin.id, member.id],
      paymentSource: 'group_fund',
      paidFromGroupFund: 6000,
      paidPersonally: 0,
      fundId: extraFundId,
    });
    assert.equal(scopedExp.success, true);

    const scopedReturn = await previewCreateFundAdjustment(
      mainAdmin.id,
      gId,
      'return',
      2000,
      'Refund surplus heater deposit',
      member.id,
      todayIso,
      extraFundId
    );
    assert.equal(scopedReturn.success, true);

    // Verify per-fund balances, Primary Fund untouched, total group fund & settlements exact
    const finalBundle = await previewFetchUserGroupsAndData(mainAdmin.id);
    const activeGroup = finalBundle.groups.find((g) => g.id === gId)!;
    const summary = calculateGroupFinancialSummary(
      activeGroup,
      finalBundle.contributions,
      finalBundle.expenses,
      finalBundle.loans,
      finalBundle.settlementTransfers,
      finalBundle.fundAdjustments
    );
    const breakdowns = calculateGroupFundBreakdowns(
      activeGroup,
      finalBundle.groupFunds,
      finalBundle.contributions,
      finalBundle.expenses,
      finalBundle.fundAdjustments
    );

    // Primary fund stays strictly 20,000; Additional fund = 14,000 - 6,000 - 2,000 = 6,000; Total = 26,000
    assert.equal(breakdowns.byFundId[primaryFund.id].availableBalance, 20000);
    assert.equal(breakdowns.byFundId[extraFundId].availableBalance, 6000);
    assert.equal(summary.remainingGroupFund, 26000);
    assert.equal(
      breakdowns.funds.reduce((sum, f) => sum + f.availableBalance, 0),
      summary.remainingGroupFund
    );

    // Member net contributed totals:
    // mainAdmin: 10,000 + 4,000 = 14,000 - 2,000 fairShare = +12,000
    // coAdmin:   10,000 - 2,000 fairShare = +8,000
    // member:    6,000 - 1,000 deduct = 5,000 - 2,000 fairShare - 2,000 return = +1,000
    assert.equal(summary.memberStats[mainAdmin.id].currentBalance, 12000);
    assert.equal(summary.memberStats[coAdmin.id].currentBalance, 8000);
    assert.equal(summary.memberStats[member.id].currentBalance, 1000);
    assert.equal(summary.totalOwed, summary.totalReceivable);

    const updatedExtraFund = finalBundle.groupFunds.find((f) => f.id === extraFundId)!;
    assert.equal(getMemberEffectiveExpectedTarget(updatedExtraFund, member.id), 7500);
    assert.equal(getMemberEffectiveExpectedTarget(updatedExtraFund, coAdmin.id), 5000);

    // Fund History recorded customize, add, member_add, member_deduct, and return entries cleanly
    const grpAdjs = finalBundle.fundAdjustments.filter((a) => a.groupId === gId);
    assert.equal(grpAdjs.some((a) => a.type === 'customize' && a.fundId === primaryFund.id), true);
    assert.equal(grpAdjs.some((a) => a.type === 'member_add' && a.targetMemberId === member.id), true);
    assert.equal(grpAdjs.some((a) => a.type === 'member_deduct' && a.targetMemberId === member.id), true);
    assert.equal(grpAdjs.some((a) => a.type === 'return' && a.fundId === extraFundId && a.recipientId === member.id), true);
  });

  await test('Task 10: Bug-fix regressions (no initialFund double-count, custom/flexible target preservation, cross-fund expense edit, backdated labels, SQL sync)', async () => {
    const todayIso = getTodayIsoDate();
    const pastIso = formatLocalIsoDate(Date.now() - 3 * 86400_000);

    const admin = (await previewRegisterAccount('T10 Admin', 't10_admin', 'Pass1234', 'Stage 1')).account!;
    const memA = (await previewRegisterAccount('T10 Member A', 't10_mema', 'Pass1234', 'Stage 2')).account!;
    const memB = (await previewRegisterAccount('T10 Member B', 't10_memb', 'Pass1234', 'Stage 3')).account!;

    const grpCreate = await previewCreateGroup(admin.id, 'Dorm T10', 'PassT10!', 12000, 'IQD', 'Hall 10');
    assert.equal(grpCreate.success, true);
    const gId = grpCreate.groupId!;
    const initialBundle = await previewFetchUserGroupsAndData(admin.id);
    const grp = initialBundle.groups.find((g) => g.id === gId)!;
    const primaryFund = initialBundle.groupFunds.find((f) => f.groupId === gId && f.isPrimary)!;

    // 1. No initialFund double-counting + exact initial balance
    const initialSummary = calculateGroupFinancialSummary(
      grp,
      initialBundle.contributions,
      initialBundle.expenses,
      initialBundle.loans,
      initialBundle.settlementTransfers,
      initialBundle.fundAdjustments
    );
    assert.equal(initialSummary.remainingGroupFund, 12000);
    assert.equal(
      initialBundle.contributions.find((c) => c.groupId === gId && c.memberId === admin.id)?.confirmedAmount,
      0
    );

    // Join members after initial setup
    assert.equal((await previewJoinGroup(memA.id, grp.code, 'PassT10!')).success, true);
    assert.equal((await previewJoinGroup(memB.id, grp.code, 'PassT10!')).success, true);

    // 2. Customize primary fund to custom targets & verify previewUpdateGroupSettings preserves custom targets
    const customRes = await previewCustomizeGroupFund(admin.id, gId, primaryFund.id, {
      name: 'Main Shared Fund',
      description: 'Custom per-student targets',
      contributionMode: 'custom',
      expectedContributionPerMember: 10000,
      memberTargets: {
        [admin.id]: 15000,
        [memA.id]: 0,
        [memB.id]: 20000,
      },
      reason: 'Individual room allocation',
    });
    assert.equal(customRes.success, true);

    // Updating group name/expectedContribution does not clobber custom member targets
    const settingsUpd = await previewUpdateGroupSettings(admin.id, gId, {
      name: 'Dorm T10 Updated',
      expectedContributionPerMember: 10000,
    });
    assert.equal(settingsUpd.success, true);

    // Approve a fund request from memA (custom target = 0 -> positive payment should mark fully_paid)
    const reqRes = await previewSubmitFundRequest(memA.id, gId, 3000, 'Partial share');
    assert.equal(reqRes.success, true);
    const afterReqBundle = await previewFetchUserGroupsAndData(admin.id);
    const pendingReq = afterReqBundle.fundRequests.find((r) => r.groupId === gId && r.memberId === memA.id)!;
    assert.equal((await previewReviewFundRequest(admin.id, pendingReq.id, 'approved')).success, true);

    const afterApproveBundle = await previewFetchUserGroupsAndData(admin.id);
    const memAContrib = afterApproveBundle.contributions.find(
      (c) => c.groupId === gId && c.memberId === memA.id
    )!;
    assert.equal(memAContrib.expectedAmount, 0);
    assert.equal(memAContrib.status, 'fully_paid');

    // Confirm direct contribution for memB preserves custom target 20,000
    assert.equal((await previewConfirmContribution(admin.id, gId, memB.id, 5000, 'Installment 1')).success, true);
    const afterDirectBundle = await previewFetchUserGroupsAndData(admin.id);
    const memBContrib = afterDirectBundle.contributions.find(
      (c) => c.groupId === gId && c.memberId === memB.id
    )!;
    assert.equal(memBContrib.expectedAmount, 20000);
    assert.equal(memBContrib.confirmedAmount, 5000);
    assert.equal(memBContrib.status, 'partially_paid');

    // 3. Additional Fund + Cross-fund expense edit validation
    const extraRes = await previewCreateAdditionalFund(admin.id, gId, {
      name: 'Kitchen Gas Fund',
      description: 'Dedicated gas bottle reserve',
      contributionMode: 'equal',
      expectedContributionPerMember: 4000,
      initialAmount: 5000,
    });
    assert.equal(extraRes.success, true);
    const extraFundId = extraRes.fundId!;

    // Adding a member contribution to Additional Fund for admin (whose contrib row exists) vs memA:
    // Ensure primary fund custom targets remain intact
    const addToExtra = await previewManageMemberFund(admin.id, gId, {
      fundId: extraFundId,
      targetMemberId: memB.id,
      action: 'add',
      amount: 2000,
      reason: 'Gas contribution',
      date: todayIso,
    });
    assert.equal(addToExtra.success, true);

    // Create a 10,000 expense on Primary Fund, then attempt to move it to Kitchen Gas Fund (balance = 7,000) -> MUST FAIL
    const expOnPrimary = await previewCreateExpense(admin.id, gId, {
      amount: 10000,
      description: 'Groceries',
      date: pastIso,
      sharedMemberIds: [admin.id, memA.id, memB.id],
      paymentSource: 'group_fund',
      paidFromGroupFund: 10000,
      paidPersonally: 0,
      fundId: primaryFund.id,
    });
    assert.equal(expOnPrimary.success, true);

    const bAfterExp = await previewFetchUserGroupsAndData(admin.id);
    const createdGrocery = bAfterExp.expenses.find((e) => e.groupId === gId && e.description === 'Groceries')!;
    assert.equal(isTransactionBackdated(createdGrocery.date, createdGrocery.createdAt), true);
    assert.equal(isTransactionBackdated(todayIso, new Date().toISOString()), false);

    // Moving 10,000 expense onto Kitchen Gas Fund (only 7,000 available) must fail
    const badMove = await previewUpdateExpense(admin.id, gId, createdGrocery.id, {
      amount: 10000,
      description: 'Groceries',
      date: pastIso,
      sharedMemberIds: [admin.id, memA.id, memB.id],
      paymentSource: 'group_fund',
      paidFromGroupFund: 10000,
      paidPersonally: 0,
      fundId: extraFundId,
    });
    assert.equal(badMove.success, false);

    // Moving 4,000 portion onto Kitchen Gas Fund + 6,000 personal must succeed and restore Primary Fund balance cleanly
    const goodMove = await previewUpdateExpense(admin.id, gId, createdGrocery.id, {
      amount: 10000,
      description: 'Groceries Split',
      date: pastIso,
      sharedMemberIds: [admin.id, memA.id, memB.id],
      paymentSource: 'split_group_personal',
      paidFromGroupFund: 4000,
      paidPersonally: 6000,
      personalAllocations: [{ memberId: admin.id, memberName: admin.name, amount: 6000 }],
      fundId: extraFundId,
    });
    assert.equal(goodMove.success, true);

    const afterMoveBundle = await previewFetchUserGroupsAndData(admin.id);
    const afterMoveGrp = afterMoveBundle.groups.find((g) => g.id === gId)!;
    const afterMoveBreakdowns = calculateGroupFundBreakdowns(
      afterMoveGrp,
      afterMoveBundle.groupFunds,
      afterMoveBundle.contributions,
      afterMoveBundle.expenses,
      afterMoveBundle.fundAdjustments
    );
    // Primary Fund had 12,000 initial + 3,000 (memA) + 5,000 (memB) = 20,000 (Groceries refunded cleanly)
    assert.equal(afterMoveBreakdowns.byFundId[primaryFund.id].availableBalance, 20000);
    // Kitchen Gas Fund had 5,000 initial + 2,000 (memB) - 4,000 (moved expense) = 3,000
    assert.equal(afterMoveBreakdowns.byFundId[extraFundId].availableBalance, 3000);

    // 4. Verify schema_and_rls.sql === 001_roomsplit_supabase.sql and migrations 010/011 are safe/non-destructive
    const rootDir = path.resolve('.');
    const sql001 = fs.readFileSync(path.join(rootDir, 'supabase/migrations/001_roomsplit_supabase.sql'), 'utf8');
    const sqlSchema = fs.readFileSync(path.join(rootDir, 'supabase/schema_and_rls.sql'), 'utf8');
    const sql010 = fs.readFileSync(path.join(rootDir, 'supabase/migrations/010_bugfixes_and_consistency.sql'), 'utf8');
    const sql011 = fs.readFileSync(path.join(rootDir, 'supabase/migrations/011_security_and_lifecycle_hardening.sql'), 'utf8');
    assert.equal(sql001, sqlSchema);
    assert.equal(/DROP\s+TABLE|TRUNCATE/i.test(sql010), false);
    assert.equal(/DROP\s+TABLE|TRUNCATE/i.test(sql011), false);
  });

  await test('Migration 011 & Edge Function Contract: Locking, guards, calendar dates & batch auth cleanup', () => {
    const rootDir = path.resolve('.');
    const sql008 = fs.readFileSync(path.join(rootDir, 'supabase/migrations/008_account_expiry_and_group_lifecycle.sql'), 'utf8');
    const sql009 = fs.readFileSync(path.join(rootDir, 'supabase/migrations/009_advanced_fund_customization_and_member_funds.sql'), 'utf8');
    const sql011 = fs.readFileSync(path.join(rootDir, 'supabase/migrations/011_security_and_lifecycle_hardening.sql'), 'utf8');
    const edgeFn = fs.readFileSync(path.join(rootDir, 'supabase/functions/account-lifecycle-cleanup/index.ts'), 'utf8');

    // Verify 008 never crashes on fresh sequential run before 009 creates group_funds
    assert.equal(sql008.includes("'public.group_funds'::regclass"), false);
    assert.ok(sql008.includes('JOIN pg_class cl ON cl.oid = c.conrelid'));

    // Verify FOR UPDATE row locking is enforced on primary fund & contributions mutations
    const checkForUpdateCount = (src: string, pattern: RegExp, minCount: number, label: string) => {
      const matches = src.match(pattern) ?? [];
      assert.ok(matches.length >= minCount, `Expected at least ${minCount} FOR UPDATE matches in ${label}, got ${matches.length}`);
    };
    checkForUpdateCount(sql009, /FROM public\.group_funds[^\n;]*FOR UPDATE/g, 3, '009 group_funds');
    checkForUpdateCount(sql011, /FROM public\.group_funds[^\n;]*FOR UPDATE/g, 6, '011 group_funds');
    assert.ok(/FROM public\.contributions[\s\S]*?WHERE group_id = p_group_id AND member_id = v_target\.user_id[\s\S]*?FOR UPDATE/m.test(sql011));

    // Verify Edge Function input validation & batch deletion state machine logic
    const parseBatchSize = (val: unknown) =>
      val === undefined
        ? { valid: true as const, value: 25 }
        : typeof val === 'number' && Number.isInteger(val) && val >= 1 && val <= 100
          ? { valid: true as const, value: val }
          : { valid: false as const, error: 'invalid' };
    assert.equal(parseBatchSize(undefined).value, 25);
    assert.equal(parseBatchSize(50).value, 50);
    assert.equal(parseBatchSize(0).valid, false);
    assert.equal(parseBatchSize(101).valid, false);
    assert.equal(parseBatchSize(12.5).valid, false);

    // Permanent deletion gate stays OFF by default unless env === 'true' AND dryRun === false
    const computeEffectiveDryRun = (envFlag: string | undefined, bodyDryRun: unknown) =>
      !(envFlag === 'true' && bodyDryRun === false);
    assert.equal(computeEffectiveDryRun(undefined, false), true);
    assert.equal(computeEffectiveDryRun('false', false), true);
    assert.equal(computeEffectiveDryRun('true', undefined), true);
    assert.equal(computeEffectiveDryRun('true', true), true);
    assert.equal(computeEffectiveDryRun('true', false), false);

    // Edge Function handles partial auth deletion failures cleanly without marking completed_at
    assert.ok(edgeFn.includes('if (!delErr || notFound)'));
    assert.ok(edgeFn.includes('if (updateErr)'));
    assert.ok(edgeFn.includes('hasFailures ? 207 : 200'));

    // Security Definer caller authorization: never trust current_user; enforce verified JWT role or group membership / self
    assert.equal(/current_user/i.test(sql011), false);
    assert.ok(sql011.includes('public.is_group_member(p_group_id)'));
    assert.ok(sql011.includes("nullif(current_setting('request.jwt.claim.role', true), '')"));

    // Obsolete overloaded RPC signatures are dropped in 011 after pg_depend check; only canonical latest versions remain
    assert.ok(sql011.includes('pg_catalog.oidvectortypes(p.proargtypes)'));
    assert.ok(sql011.includes('DROP FUNCTION IF EXISTS public.create_roomsplit_fund_adjustment(UUID, TEXT, NUMERIC, TEXT, UUID, DATE);'));
    assert.ok(sql011.includes('DROP FUNCTION IF EXISTS public.create_roomsplit_expense(UUID, NUMERIC, TEXT, DATE, UUID[], TEXT, NUMERIC, UUID, NUMERIC, UUID, JSONB);'));
    assert.ok(sql011.includes('DROP FUNCTION IF EXISTS public.update_roomsplit_expense(UUID, NUMERIC, TEXT, DATE, UUID[], TEXT, NUMERIC, UUID, NUMERIC, UUID, JSONB);'));
    assert.ok(sql011.includes('public.create_roomsplit_fund_adjustment(UUID, TEXT, NUMERIC, TEXT, UUID, DATE, UUID),'));
    assert.ok(sql011.includes('public.create_roomsplit_expense(UUID, NUMERIC, TEXT, DATE, UUID[], TEXT, NUMERIC, UUID, NUMERIC, UUID, JSONB, UUID),'));
    assert.ok(sql011.includes('public.update_roomsplit_expense(UUID, NUMERIC, TEXT, DATE, UUID[], TEXT, NUMERIC, UUID, NUMERIC, UUID, JSONB, UUID),'));
  });

  await test('Task 11: Coordinated 3m group inactivity + 5m user inactivity deletion, forced logout & creator credit removal', async () => {
    const rootDir = path.resolve('.');

    // 1. Creator credit completely removed from app UI and all 3 languages
    const checkNoCreatorCredit = (relPath: string) => {
      const content = fs.readFileSync(path.join(rootDir, relPath), 'utf8');
      assert.equal(/AB\s*EMAAN/i.test(content), false, `Found creator credit in ${relPath}`);
      assert.equal(/footerCredit/i.test(content), false, `Found footerCredit key in ${relPath}`);
      assert.equal(/Created by/i.test(content), false, `Found Created by credit in ${relPath}`);
    };
    for (const rel of [
      'index.html',
      'src/App.tsx',
      'src/i18n/index.tsx',
      'src/components/screens/WelcomeScreen.tsx',
      'src/components/screens/SettingsScreen.tsx',
    ]) {
      checkNoCreatorCredit(rel);
    }

    // 2. Supabase Clerk session force_logout_after barrier enforcement
    const staleForceClient = {
      rpc: async () => ({
        data: {
          found: true,
          profile: {
            id: 'uuid-force-1',
            name: 'Forced Student',
            username: 'forced_u',
            university_stage: 'Stage 2',
            account_expires_at: '2029-07-31',
            last_activity_at: '2026-11-18T10:00:00.000Z',
            force_logout_after: '2026-11-19T12:00:00.000Z',
            phone: '',
            room_number: '',
            created_at: '2026-10-01T10:00:00.000Z',
          },
        },
        error: null,
      }),
    } as unknown as SupabaseClient;

    let signedOutCalled = false;
    const staleClerk: ClerkAuthAdapter = {
      isLoaded: true,
      isSignedIn: true,
      userId: 'user_clerk_force_1',
      sessionCreatedAt: '2026-11-19T11:55:00.000Z',
      getToken: async () => 'jwt_token',
      signUpWithUsernameAndPassword: async () => ({ success: false }),
      signInWithUsernameAndPassword: async () => ({ success: false }),
      signOut: async () => {
        signedOutCalled = true;
      },
    };
    const blockedByForceLogout = await getCurrentSessionAndProfile(staleClerk, staleForceClient);
    assert.equal(blockedByForceLogout.userId, null);
    assert.equal(signedOutCalled, true);

    const freshClerk: ClerkAuthAdapter = {
      ...staleClerk,
      sessionCreatedAt: '2026-11-19T12:05:00.000Z',
      signOut: async () => {
        throw new Error('Should not sign out newer session after re-login');
      },
    };
    const allowedAfterRelogin = await getCurrentSessionAndProfile(freshClerk, staleForceClient);
    assert.equal(allowedAfterRelogin.userId, 'uuid-force-1');
    assert.equal(allowedAfterRelogin.profile?.forceLogoutAfter, '2026-11-19T12:00:00.000Z');

    // 3. Rule A (3-month group inactivity) + Rule B (5-month user inactivity) end-to-end
    const todayIso = '2026-11-19';
    const recentIso = '2026-11-10T10:00:00.000Z';
    const twoMonthsAgoIso = '2026-09-25T10:00:00.000Z';
    const threeMonthsAndDayAgoIso = '2026-08-18T10:00:00.000Z';
    const fourMonthsAgoIso = '2026-07-10T10:00:00.000Z';
    const sixMonthsAgoIso = '2026-05-10T10:00:00.000Z';

    const alice = (await previewRegisterAccount('Alice Eleven', 'alice_t11', 'Pass1234', 'Stage 1', fourMonthsAgoIso)).account!;
    const bob = (await previewRegisterAccount('Bob Eleven', 'bob_t11', 'Pass1234', 'Stage 2', fourMonthsAgoIso)).account!;
    const sleeper = (await previewRegisterAccount('Sleeper Eleven', 'sleeper_t11', 'Pass1234', 'Stage 1', sixMonthsAgoIso)).account!;
    const maya = (await previewRegisterAccount('Maya Eleven', 'maya_t11', 'Pass1234', 'Stage 2', sixMonthsAgoIso)).account!;
    const zara = (await previewRegisterAccount('Zara Eleven', 'zara_t11', 'Pass1234', 'Stage 3', sixMonthsAgoIso)).account!;

    // Group 1: Created 4 months ago with no activity for >3 months -> MUST DELETE without logging out alice & bob
    const grpInactiveId = (await previewCreateGroup(alice.id, 'Dorm Inactive 3M', 'Pass11#A', 0, 'IQD', 'Old room')).groupId!;
    const grpInactiveCode = (await previewFetchUserGroupsAndData(alice.id)).groups.find((g) => g.id === grpInactiveId)!.code;
    await previewJoinGroup(bob.id, grpInactiveCode, 'Pass11#A');
    await previewConfirmContribution(alice.id, grpInactiveId, alice.id, 10000, 'Old deposit');
    await previewCreateExpense(alice.id, grpInactiveId, {
      amount: 4000,
      description: 'Old soap',
      date: '2026-08-15',
      sharedMemberIds: [alice.id, bob.id],
      paymentSource: 'group_fund',
      paidFromGroupFund: 4000,
      paidPersonally: 0,
    });
    await previewSetActivityTimestampsForTest({
      groupId: grpInactiveId,
      groupCreatedAt: fourMonthsAgoIso,
      groupLastActivityAt: threeMonthsAndDayAgoIso,
      userId: alice.id,
      userLastActivityAt: twoMonthsAgoIso,
    });

    // Group 2: Created 4 months ago, BUT had real financial activity 10 days ago -> MUST SURVIVE
    const grpActiveOldId = (await previewCreateGroup(alice.id, 'Dorm Active Old', 'Pass11#B', 0, 'IQD', 'Active room')).groupId!;
    const grpActiveOldCode = (await previewFetchUserGroupsAndData(alice.id)).groups.find((g) => g.id === grpActiveOldId)!.code;
    await previewJoinGroup(bob.id, grpActiveOldCode, 'Pass11#B');
    await previewConfirmContribution(alice.id, grpActiveOldId, alice.id, 12000, 'Recent topup');
    await previewSetActivityTimestampsForTest({
      groupId: grpActiveOldId,
      groupCreatedAt: fourMonthsAgoIso,
      groupLastActivityAt: recentIso,
      userId: bob.id,
      userLastActivityAt: twoMonthsAgoIso,
    });

    // Login & profile updates MUST NOT extend inactivity timers
    const bobBeforeLogin = (await previewLoginAccount('bob_t11', 'Pass1234')).account!;
    assert.equal(bobBeforeLogin.lastActivityAt, twoMonthsAgoIso);
    const bobProfileEdit = await previewUpdateProfile(bob.id, 'Bob Eleven Updated', '07701234567', 'B-12');
    assert.equal(bobProfileEdit.success, true);
    assert.equal(bobProfileEdit.account?.lastActivityAt, twoMonthsAgoIso);

    // Group 3: Surviving group where `sleeper` is Main Admin and has been inactive for >5 months,
    // while `maya` (Co-Admin) & `zara` (Member) remain active within last 10 days.
    const grpSurvivingId = (await previewCreateGroup(sleeper.id, 'Dorm Surviving Mix', 'Pass11#C', 0, 'IQD', 'Shared hall')).groupId!;
    const grpSurvivingCode = (await previewFetchUserGroupsAndData(sleeper.id)).groups.find((g) => g.id === grpSurvivingId)!.code;
    await previewJoinGroup(maya.id, grpSurvivingCode, 'Pass11#C');
    await previewJoinGroup(zara.id, grpSurvivingCode, 'Pass11#C');
    await previewSetMemberRole(sleeper.id, grpSurvivingId, maya.id, 'co_admin');

    await previewConfirmContribution(sleeper.id, grpSurvivingId, sleeper.id, 10000, 'Sleeper share');
    await previewConfirmContribution(sleeper.id, grpSurvivingId, maya.id, 20000, 'Maya share');
    // Expense 1: 6,000 from group fund shared by [sleeper, maya, zara] -> preserved with Former Member anonymized
    await previewCreateExpense(sleeper.id, grpSurvivingId, {
      amount: 6000,
      description: 'Shared Rice',
      date: '2026-06-01',
      sharedMemberIds: [sleeper.id, maya.id, zara.id],
      paymentSource: 'group_fund',
      paidFromGroupFund: 6000,
      paidPersonally: 0,
    });
    // Expense 2: 4,000 paid personally ONLY by sleeper shared by [sleeper, maya] -> preserved & anonymized so maya's 2,000 share stays exact
    await previewCreateExpense(sleeper.id, grpSurvivingId, {
      amount: 4000,
      description: 'Sleeper Solo Personal Purchase',
      date: '2026-06-02',
      sharedMemberIds: [sleeper.id, maya.id],
      paymentSource: 'personal',
      paidFromGroupFund: 0,
      paidPersonally: 4000,
      personalPayerId: sleeper.id,
      personalPayerName: sleeper.name,
      personalAllocations: [{ memberId: sleeper.id, memberName: sleeper.name, amount: 4000 }],
    });
    // Expense 3: 9,000 split (6,000 group fund + 3,000 maya personal) shared by [sleeper, maya, zara] -> preserved & anonymized
    await previewCreateExpense(maya.id, grpSurvivingId, {
      amount: 9000,
      description: 'Kitchen Supplies Split',
      date: '2026-11-05',
      sharedMemberIds: [sleeper.id, maya.id, zara.id],
      paymentSource: 'split_group_personal',
      paidFromGroupFund: 6000,
      paidPersonally: 3000,
      personalPayerId: maya.id,
      personalPayerName: maya.name,
      personalAllocations: [{ memberId: maya.id, memberName: maya.name, amount: 3000 }],
    });
    // Loans: sleeper's open loan written off explicitly; unrelated active loan between maya & zara preserved
    await previewCreateLoan(sleeper.id, grpSurvivingId, sleeper.id, maya.id, 3000, 'Old sleeper loan', '2026-06-01');
    await previewCreateLoan(maya.id, grpSurvivingId, zara.id, maya.id, 5000, 'Active maya-zara loan', '2026-11-09');

    await previewSetActivityTimestampsForTest({ userId: sleeper.id, userLastActivityAt: sixMonthsAgoIso });
    await previewSetActivityTimestampsForTest({ userId: maya.id, userLastActivityAt: recentIso });
    await previewSetActivityTimestampsForTest({ userId: zara.id, userLastActivityAt: recentIso });
    await previewSetActivityTimestampsForTest({ groupId: grpSurvivingId, groupLastActivityAt: recentIso });

    // Log alice in as current active session before running cleanup
    assert.equal((await previewLoginAccount('alice_t11', 'Pass1234')).success, true);

    // Dry-run MUST preview everything without mutating any data or logging out alice
    const dryPlan = await previewRunAccountLifecycleCleanup({ asOfDate: todayIso });
    assert.equal(dryPlan.dryRun, true);
    assert.equal(dryPlan.inactiveGroupsToDelete?.some((g) => g.groupId === grpInactiveId), true);
    assert.equal(dryPlan.inactiveGroupsToDelete?.some((g) => g.groupId === grpActiveOldId), false);
    assert.equal(dryPlan.inactiveAccounts?.some((u) => u.userId === sleeper.id), true);
    assert.equal(dryPlan.inactiveAccounts?.some((u) => u.userId === maya.id), false);
    assert.equal(dryPlan.loggedOutUsers?.length ?? 0, 0);
    assert.equal(dryPlan.counts.groupsDeleted, 0);
    assert.equal((await previewGetCurrentSessionAndProfile(todayIso)).userId, alice.id);

    // Execute lifecycle cleanup explicitly
    const execPlan = await previewRunAccountLifecycleCleanup({
      dryRun: false,
      enablePermanentDeletion: true,
      asOfDate: todayIso,
    });
    assert.equal(execPlan.dryRun, false);
    assert.equal(execPlan.counts.inactiveGroupsDeleted, 1);
    assert.equal(execPlan.counts.inactiveAccounts, 1);
    assert.equal(execPlan.counts.loggedOutUsers, 0);
    assert.ok((execPlan.counts.writeOffsRecorded || 0) >= 2);

    // Affected active session for alice remains signed in; alice & bob keep personal accounts and other group memberships
    assert.equal((await previewGetCurrentSessionAndProfile(todayIso)).userId, alice.id);
    assert.equal((await previewLoginAccount('alice_t11', 'Pass1234', todayIso)).success, true);
    assert.equal((await previewLoginAccount('bob_t11', 'Pass1234', todayIso)).success, true);
    // Deleted 5-month inactive user sleeper can no longer log in
    assert.equal((await previewLoginAccount('sleeper_t11', 'Pass1234', todayIso)).success, false);

    // Inactive group deleted, active old group preserved for both alice and bob
    const aliceBundle = await previewFetchUserGroupsAndData(alice.id);
    assert.equal(aliceBundle.groups.some((g) => g.id === grpInactiveId), false);
    assert.equal(aliceBundle.groups.some((g) => g.id === grpActiveOldId), true);
    const bobBundle = await previewFetchUserGroupsAndData(bob.id);
    assert.equal(bobBundle.groups.some((g) => g.id === grpInactiveId), false);
    assert.equal(bobBundle.groups.some((g) => g.id === grpActiveOldId), true);

    // Surviving group: maya inherited main_admin, sleeper PII anonymized & cash/expenses immutable
    const mayaBundle = await previewFetchUserGroupsAndData(maya.id);
    const survivingGrp = mayaBundle.groups.find((g) => g.id === grpSurvivingId)!;
    assert.ok(survivingGrp);
    assert.equal(survivingGrp.mainAdminId, maya.id);
    assert.equal(survivingGrp.members.some((m) => m.id === sleeper.id), false);

    // Sleeper's 10,000 contribution is preserved & anonymized
    const sleeperAnonContrib = mayaBundle.contributions.find(
      (c) => c.groupId === grpSurvivingId && c.memberId !== maya.id && c.memberId !== zara.id
    )!;
    assert.ok(sleeperAnonContrib);
    assert.notEqual(sleeperAnonContrib.memberId, sleeper.id);
    assert.equal(sleeperAnonContrib.memberName, 'Former Member');
    assert.equal(sleeperAnonContrib.confirmedAmount, 10000);
    assert.equal(sleeperAnonContrib.notes, undefined);

    // All 3 expenses remain at exact historical totals with formerMemberId anonymized
    const groupExps = mayaBundle.expenses.filter((e) => e.groupId === grpSurvivingId);
    assert.equal(groupExps.length, 3);
    const riceExp = groupExps.find((e) => e.description === 'Shared Rice')!;
    assert.equal(riceExp.amount, 6000);
    assert.equal(riceExp.paidFromGroupFund, 6000);
    assert.equal(riceExp.sharedMemberIds.length, 3);
    assert.equal(riceExp.sharedMemberIds.includes(sleeper.id), false);

    const soloExp = groupExps.find((e) => e.description === 'Sleeper Solo Personal Purchase')!;
    assert.equal(soloExp.amount, 4000);
    assert.equal(soloExp.paidPersonally, 4000);
    assert.equal(soloExp.personalPayerName, 'Former Member');
    assert.notEqual(soloExp.personalPayerId, sleeper.id);

    const splitExp = groupExps.find((e) => e.description === 'Kitchen Supplies Split')!;
    assert.equal(splitExp.amount, 9000);
    assert.equal(splitExp.paidFromGroupFund, 6000);
    assert.equal(splitExp.paidPersonally, 3000);
    assert.equal(splitExp.sharedMemberIds.length, 3);

    // Loans: sleeper's 3,000 loan is written_off (remaining 0); maya-zara 5,000 loan stays active
    const groupLoans = mayaBundle.loans.filter((l) => l.groupId === grpSurvivingId);
    assert.equal(groupLoans.length, 2);
    const sleeperLoan = groupLoans.find((l) => l.description === 'Old sleeper loan')!;
    assert.equal(sleeperLoan.status, 'written_off');
    assert.equal(sleeperLoan.writtenOffAmount, 3000);
    assert.equal(sleeperLoan.remainingAmount, 0);
    assert.equal(sleeperLoan.borrowerName, 'Former Member');
    const activeLoan = groupLoans.find((l) => l.description === 'Active maya-zara loan')!;
    assert.equal(activeLoan.status, 'active');
    assert.equal(activeLoan.remainingAmount, 5000);

    // Write-off ledger records sleeper's +7,000 forfeited credit and 3,000 uncollectible loan
    const grpWriteOffs = (mayaBundle.departedWriteOffs || []).filter((w) => w.groupId === grpSurvivingId);
    const ledgerWo = grpWriteOffs.find((w) => w.writeOffType === 'forfeited_credit')!;
    assert.ok(ledgerWo);
    assert.equal(ledgerWo.netBalanceAtDeparture, 7000);
    const loanWo = grpWriteOffs.find((w) => w.writeOffType === 'loan_uncollectible')!;
    assert.ok(loanWo);
    assert.equal(loanWo.loanWriteOffAmount, 3000);

    const survSummary = calculateGroupFinancialSummary(
      survivingGrp,
      mayaBundle.contributions,
      groupExps,
      groupLoans,
      mayaBundle.settlementTransfers.filter((s) => s.groupId === grpSurvivingId),
      mayaBundle.fundAdjustments.filter((a) => a.groupId === grpSurvivingId),
      grpWriteOffs
    );
    // Remaining fund = (10,000 Sleeper + 20,000 Maya) - 6,000 (Rice) - 6,000 (Split) = 18,000
    // Maya fairShare = 2,000 + 2,000 + 3,000 = 7,000; contributed = 20,000 + 3,000 = 23,000 -> +16,000
    // Zara fairShare = 2,000 + 3,000 = 5,000; contributed = 0 -> -5,000
    assert.equal(survSummary.remainingGroupFund, 18000);
    assert.equal(survSummary.memberStats[maya.id].currentBalance, 16000);
    assert.equal(survSummary.memberStats[zara.id].currentBalance, -5000);
    assert.equal(survSummary.forfeitedByDeparted, 7000);
    assert.equal(survSummary.totalOwed, survSummary.totalReceivable);
  });

  await test('Task 12: Migration 014 immutable ledger edge cases, write-offs, symmetric settlements, expense locks, and SQL contract', async () => {
    const todayIso = '2026-11-15';
    const recentIso = '2026-11-10T10:00:00.000Z';
    const sixMonthsAgoIso = '2026-05-01T10:00:00.000Z';

    // Case 1 & 2: Personal multi-payer & single-payer expenses preserve remaining members' exact balances
    const uA = (await previewRegisterAccount('User A', 'm14_a', 'Pass1234', 'Stage 2', sixMonthsAgoIso)).account!;
    const uB = (await previewRegisterAccount('User B', 'm14_b', 'Pass1234', 'Stage 2', sixMonthsAgoIso)).account!;
    const uX = (await previewRegisterAccount('User X', 'm14_x', 'Pass1234', 'Stage 2', sixMonthsAgoIso)).account!;
    const g1Id = (await previewCreateGroup(uA.id, 'Personal Immutability', 'Pass14#1', 0, 'IQD', 'Room 1')).groupId!;
    const g1PreBundle = await previewFetchUserGroupsAndData(uA.id);
    const g1Code = g1PreBundle.groups.find((g) => g.id === g1Id)!.code;
    const g1PrimaryId = g1PreBundle.groupFunds.find((f) => f.groupId === g1Id && f.isPrimary)!.id;
    await previewJoinGroup(uB.id, g1Code, 'Pass14#1');
    await previewJoinGroup(uX.id, g1Code, 'Pass14#1');

    // Case 1: 30,000 personal paid 10,000 each -> everyone 0
    await previewCreateExpense(uA.id, g1Id, {
      amount: 30000,
      description: 'Groceries Multi',
      date: '2026-06-01',
      sharedMemberIds: [uA.id, uB.id, uX.id],
      paymentSource: 'personal',
      paidFromGroupFund: 0,
      paidPersonally: 30000,
      personalPayerId: uA.id,
      personalPayerName: uA.name,
      personalAllocations: [
        { memberId: uA.id, memberName: uA.name, amount: 10000 },
        { memberId: uB.id, memberName: uB.name, amount: 10000 },
        { memberId: uX.id, memberName: uX.name, amount: 10000 },
      ],
    });
    // Case 2: 30,000 paid personally by A -> A +20,000, B -10,000, X -10,000
    await previewCreateExpense(uA.id, g1Id, {
      amount: 30000,
      description: 'Bills Solo Payer',
      date: '2026-06-02',
      sharedMemberIds: [uA.id, uB.id, uX.id],
      paymentSource: 'personal',
      paidFromGroupFund: 0,
      paidPersonally: 30000,
      personalPayerId: uA.id,
      personalPayerName: uA.name,
      personalAllocations: [{ memberId: uA.id, memberName: uA.name, amount: 30000 }],
    });
    // Also customize fund with memberTargets including uX so Case 8 cleanup is verified
    await previewCustomizeGroupFund(uA.id, g1Id, g1PrimaryId, {
      name: 'Main Group Fund',
      description: 'Room pot',
      contributionMode: 'custom',
      expectedContributionPerMember: 10000,
      memberTargets: { [uA.id]: 15000, [uB.id]: 10000, [uX.id]: 12000 },
      reason: 'Custom targets',
    });

    await previewSetActivityTimestampsForTest({ userId: uA.id, userLastActivityAt: recentIso });
    await previewSetActivityTimestampsForTest({ userId: uB.id, userLastActivityAt: recentIso });
    await previewSetActivityTimestampsForTest({ userId: uX.id, userLastActivityAt: sixMonthsAgoIso });
    await previewSetActivityTimestampsForTest({ groupId: g1Id, groupLastActivityAt: recentIso });

    await previewRunAccountLifecycleCleanup({ dryRun: false, enablePermanentDeletion: true, asOfDate: todayIso });
    const g1Bundle = await previewFetchUserGroupsAndData(uA.id);
    const g1Group = g1Bundle.groups.find((g) => g.id === g1Id)!;
    const g1Summary = calculateGroupFinancialSummary(
      g1Group,
      g1Bundle.contributions,
      g1Bundle.expenses,
      g1Bundle.loans,
      g1Bundle.settlementTransfers,
      g1Bundle.fundAdjustments,
      g1Bundle.departedWriteOffs
    );
    // B still owes exactly 10,000 (NOT 15,000); A's net balance is still +20,000
    assert.equal(g1Summary.memberStats[uB.id].currentBalance, -10000);
    assert.equal(g1Summary.memberStats[uA.id].currentBalance, +20000);
    assert.equal(g1Summary.uncollectibleFromDeparted, 10000);
    // Settlement between remaining members: B -> A: 10,000 (not 0 and not inflated)
    assert.equal(g1Summary.settlements.length, 1);
    assert.equal(g1Summary.settlements[0].fromMemberId, uB.id);
    assert.equal(g1Summary.settlements[0].toMemberId, uA.id);
    assert.equal(g1Summary.settlements[0].amount, 10000);

    // Case 8: uX was purged from groupFunds.memberTargets so Main Admin can customize fund without stale-member error
    const g1PrimaryFund = g1Bundle.groupFunds.find((f) => f.groupId === g1Id && f.isPrimary)!;
    assert.equal(Object.prototype.hasOwnProperty.call(g1PrimaryFund.memberTargets || {}, uX.id), false);
    const customCheck = validateCustomizeFundPayload(
      g1Group,
      g1Group.members.find((m) => m.id === uA.id)!,
      g1PrimaryFund,
      g1Bundle.groupFunds,
      {
        name: 'Main Group Fund',
        contributionMode: 'custom',
        expectedContributionPerMember: 10000,
        memberTargets: g1PrimaryFund.memberTargets,
      }
    );
    assert.equal(customCheck.valid, true);

    // Case 9: Departed expense guards: delete blocked, amount/participant edit blocked, description/date edit allowed
    const expWithFormer = g1Bundle.expenses.find((e) => e.description === 'Bills Solo Payer')!;
    const aMember = g1Group.members.find((m) => m.id === uA.id)!;
    const delCheck = validateExpenseDelete(g1Group, aMember, expWithFormer);
    assert.equal(delCheck.valid, false);
    const amtEditCheck = validateExpenseEdit(
      g1Group,
      aMember,
      expWithFormer,
      g1Summary.remainingGroupFund,
      {
        ...expWithFormer,
        amount: 31000,
      }
    );
    assert.equal(amtEditCheck.valid, false);
    const metaEditCheck = validateExpenseEdit(
      g1Group,
      aMember,
      expWithFormer,
      g1Summary.remainingGroupFund,
      {
        ...expWithFormer,
        description: 'Bills Solo Payer (Corrected)',
        date: '2026-06-03',
      }
    );
    assert.equal(metaEditCheck.valid, true);

    // Case 3 & Case 4: Over-contributing and under-contributing fund scenarios never produce negative or phantom cash
    const fA = (await previewRegisterAccount('Fund A', 'f14_a', 'Pass1234', 'Stage 2', sixMonthsAgoIso)).account!;
    const fB = (await previewRegisterAccount('Fund B', 'f14_b', 'Pass1234', 'Stage 2', sixMonthsAgoIso)).account!;
    const fX = (await previewRegisterAccount('Fund X', 'f14_x', 'Pass1234', 'Stage 2', sixMonthsAgoIso)).account!;
    const gFundOverId = (await previewCreateGroup(fA.id, 'Fund Overcontrib', 'Pass14#2', 0, 'IQD', 'R2')).groupId!;
    const gFundOverCode = (await previewFetchUserGroupsAndData(fA.id)).groups.find((g) => g.id === gFundOverId)!.code;
    await previewJoinGroup(fB.id, gFundOverCode, 'Pass14#2');
    await previewJoinGroup(fX.id, gFundOverCode, 'Pass14#2');
    await previewConfirmContribution(fA.id, gFundOverId, fX.id, 30000, 'X fund deposit');
    await previewCreateExpense(fA.id, gFundOverId, {
      amount: 30000,
      description: 'Rent from fund',
      date: '2026-06-01',
      sharedMemberIds: [fA.id, fB.id, fX.id],
      paymentSource: 'group_fund',
      paidFromGroupFund: 30000,
      paidPersonally: 0,
    });

    const gFundUnderId = (await previewCreateGroup(fA.id, 'Fund Undercontrib', 'Pass14#3', 0, 'IQD', 'R3')).groupId!;
    const gFundUnderCode = (await previewFetchUserGroupsAndData(fA.id)).groups.find((g) => g.id === gFundUnderId)!.code;
    await previewJoinGroup(fB.id, gFundUnderCode, 'Pass14#3');
    await previewJoinGroup(fX.id, gFundUnderCode, 'Pass14#3');
    await previewConfirmContribution(fA.id, gFundUnderId, fA.id, 20000, 'A');
    await previewConfirmContribution(fA.id, gFundUnderId, fB.id, 10000, 'B');
    await previewCreateExpense(fA.id, gFundUnderId, {
      amount: 30000,
      description: 'Rent from fund 2',
      date: '2026-06-01',
      sharedMemberIds: [fA.id, fB.id, fX.id],
      paymentSource: 'group_fund',
      paidFromGroupFund: 30000,
      paidPersonally: 0,
    });

    // Case 6 & 7: Settlement transfer anonymization + Loan partial confirmed repayment + pending claim rejection + written_off summary
    await previewRecordSettlement(fA.id, gFundUnderId, fX.id, fA.id, 2000);
    await previewCreateLoan(fA.id, gFundUnderId, fX.id, fA.id, 10000, 'X loan', '2026-06-02');
    const loanPreId = (await previewFetchUserGroupsAndData(fA.id)).loans.find((l) => l.groupId === gFundUnderId)!.id;
    await previewSubmitLoanRepayment(fX.id, loanPreId, 4000, '2026-06-03', 'Confirmed part');
    const pendingRep1Id = (await previewFetchUserGroupsAndData(fA.id)).loans.find((l) => l.id === loanPreId)!.repayments[0].id;
    await previewReviewLoanRepayment(fA.id, loanPreId, pendingRep1Id, 'confirmed');
    await previewSubmitLoanRepayment(fX.id, loanPreId, 1000, '2026-06-04', 'Pending claim');

    await previewSetActivityTimestampsForTest({ userId: fA.id, userLastActivityAt: recentIso });
    await previewSetActivityTimestampsForTest({ userId: fB.id, userLastActivityAt: recentIso });
    await previewSetActivityTimestampsForTest({ userId: fX.id, userLastActivityAt: sixMonthsAgoIso });
    await previewSetActivityTimestampsForTest({ groupId: gFundOverId, groupLastActivityAt: recentIso });
    await previewSetActivityTimestampsForTest({ groupId: gFundUnderId, groupLastActivityAt: recentIso });

    await previewRunAccountLifecycleCleanup({ dryRun: false, enablePermanentDeletion: true, asOfDate: todayIso });
    const fBundle = await previewFetchUserGroupsAndData(fA.id);

    const overGrp = fBundle.groups.find((g) => g.id === gFundOverId)!;
    const overSummary = calculateGroupFinancialSummary(
      overGrp,
      fBundle.contributions,
      fBundle.expenses,
      fBundle.loans,
      fBundle.settlementTransfers,
      fBundle.fundAdjustments,
      fBundle.departedWriteOffs
    );
    assert.equal(overSummary.remainingGroupFund, 0);
    assert.equal(overSummary.memberStats[fA.id].currentBalance, -10000);
    assert.equal(overSummary.memberStats[fB.id].currentBalance, -10000);
    assert.equal(overSummary.forfeitedByDeparted, 20000);

    const underGrp = fBundle.groups.find((g) => g.id === gFundUnderId)!;
    const underSummary = calculateGroupFinancialSummary(
      underGrp,
      fBundle.contributions,
      fBundle.expenses,
      fBundle.loans,
      fBundle.settlementTransfers,
      fBundle.fundAdjustments,
      fBundle.departedWriteOffs
    );
    assert.equal(underSummary.remainingGroupFund, 0);
    // Settlement transfer +2000 from fX -> fA reduces fA's balance from +10000 to +8000, and leaves fB at 0
    assert.equal(underSummary.memberStats[fA.id].currentBalance, 8000);
    assert.equal(underSummary.memberStats[fB.id].currentBalance, 0);
    assert.equal(underSummary.uncollectibleFromDeparted, 8000);

    // Loan summary verification: 10,000 issued, 4,000 repaid, 6,000 writtenOff, 0 active, 0 settled, 1 writtenOffCount
    const underLoans = fBundle.loans.filter((l) => l.groupId === gFundUnderId);
    const writtenOffLoan = underLoans[0];
    assert.equal(writtenOffLoan.status, 'written_off');
    assert.equal(writtenOffLoan.remainingAmount, 0);
    assert.equal(writtenOffLoan.writtenOffAmount, 6000);
    assert.equal(writtenOffLoan.repayments.find((r) => r.note === 'Pending claim')?.status, 'rejected');
    const underLoanSummary = calculateGroupLoanSummary(underGrp, underLoans);
    assert.equal(underLoanSummary.totalRepaid, 4000);
    assert.equal(underLoanSummary.totalWrittenOffDebt, 6000);
    assert.equal(underLoanSummary.writtenOffCount, 1);
    assert.equal(underLoanSummary.settledCount, 0);
    assert.equal(underLoanSummary.activeCount, 0);
    assert.equal(
      validateLoanRepaymentSubmission(
        underGrp,
        underGrp.members.find((m) => m.id === fA.id)!,
        writtenOffLoan,
        1000,
        todayIso
      ).valid,
      false
    );

    // Case 5: Multi-debtor + departed-creditor symmetric settlement proportionality
    const symGroup: Group = {
      id: 'g-sym',
      name: 'Symmetry Test',
      code: 'SYM123',
      currency: 'IQD',
      initialFund: 0,
      expectedContributionPerMember: 0,
      mainAdminId: 'a',
      coAdminIds: [],
      members: [
        { id: 'a', name: 'A', phone: '', roomNumber: '', role: 'main_admin' },
        { id: 'b', name: 'B', phone: '', roomNumber: '', role: 'member' },
        { id: 'c', name: 'C', phone: '', roomNumber: '', role: 'member' },
      ],
    };
    const symContribs: Contribution[] = [
      { id: 'c1', groupId: 'g-sym', memberId: 'a', memberName: 'A', expectedAmount: 0, confirmedAmount: 10000, status: 'fully_paid' },
      { id: 'c2', groupId: 'g-sym', memberId: 'former-x', memberName: 'Former Member', expectedAmount: 0, confirmedAmount: 10000, status: 'fully_paid' },
    ];
    const symExps: Expense[] = [
      {
        id: 'e1',
        groupId: 'g-sym',
        amount: 20000,
        description: 'Pool spend',
        date: todayIso,
        sharedMemberIds: ['b', 'c'],
        paymentSource: 'group_fund',
        paidFromGroupFund: 20000,
        paidPersonally: 0,
        createdByMemberId: 'a',
        createdByName: 'A',
        createdAt: todayIso,
      },
    ];
    const symWo: DepartedMemberWriteOff[] = [
      {
        id: 'w1',
        groupId: 'g-sym',
        formerMemberId: 'former-x',
        displayName: 'Former Member',
        writeOffType: 'forfeited_credit',
        netBalanceAtDeparture: 10000,
        fundNetAtDeparture: 10000,
        personalNetAtDeparture: 0,
        loanWriteOffAmount: 0,
        departureReason: 'user_inactivity_5m',
        notes: 'Forfeited',
        departedAt: todayIso,
      },
    ];
    const symSummary = calculateGroupFinancialSummary(symGroup, symContribs, symExps, [], [], [], symWo);
    assert.equal(symSummary.memberStats.a.currentBalance, 10000);
    assert.equal(symSummary.memberStats.b.currentBalance, -10000);
    assert.equal(symSummary.memberStats.c.currentBalance, -10000);
    assert.equal(symSummary.settlements.length, 2);
    assert.deepEqual(
      symSummary.settlements.map((s) => ({ from: s.fromMemberId, to: s.toMemberId, amount: s.amount })),
      [
        { from: 'b', to: 'a', amount: 5000 },
        { from: 'c', to: 'a', amount: 5000 },
      ]
    );

    // Case 10: Static SQL contract verification of Migration 014
    const mig014Path = path.resolve(
      process.cwd(),
      'supabase/migrations/014_safe_inactive_user_ledger_writeoffs.sql'
    );
    const mig014Sql = fs.readFileSync(mig014Path, 'utf8');
    assert.equal(/^\s*BEGIN\s*;/m.test(mig014Sql), true);
    assert.equal(/COMMIT\s*;\s*$/m.test(mig014Sql), true);
    assert.equal(/\bDROP\s+TABLE\b/i.test(mig014Sql), false);
    assert.equal(/\bTRUNCATE\b/i.test(mig014Sql), false);
    assert.equal(mig014Sql.includes('departed_member_write_offs'), true);
    assert.equal(mig014Sql.includes('update_roomsplit_expense'), true);
    assert.equal(mig014Sql.includes('delete_roomsplit_expense'), true);
    assert.equal(mig014Sql.includes('submit_roomsplit_loan_repayment'), true);
    assert.equal(mig014Sql.includes('review_roomsplit_loan_repayment'), true);
    assert.equal(mig014Sql.includes('process_roomsplit_account_lifecycle'), true);
    assert.equal(mig014Sql.includes("public.try_current_jwt_role() IS DISTINCT FROM 'service_role'"), true);
    assert.equal(mig014Sql.includes("'written_off'"), true);

    // Compatibility Audit Fix 1: update_roomsplit_expense falls back to personal_payer_id + paid_personally for legacy empty personal_allocations
    const updExpMatch = mig014Sql.match(
      /CREATE OR REPLACE FUNCTION public\.update_roomsplit_expense[\s\S]*?\$\$;/
    );
    assert.ok(updExpMatch);
    assert.equal(
      updExpMatch[0].includes("v_existing_allocs_norm = '[]'::jsonb") &&
        updExpMatch[0].includes('v_exp.personal_payer_id IS NOT NULL') &&
        updExpMatch[0].includes('v_exp.paid_personally'),
      true
    );

    // Compatibility Audit Fix 2: lifecycle cleanup anonymizes affected_member_id and affected_member_name in departed_member_write_offs
    const lifecycleMatch014 = mig014Sql.match(
      /CREATE OR REPLACE FUNCTION public\.process_roomsplit_account_lifecycle[\s\S]*?\$\$;/
    );
    assert.ok(lifecycleMatch014);
    assert.equal(
      lifecycleMatch014[0].includes('UPDATE public.departed_member_write_offs') &&
        lifecycleMatch014[0].includes('SET affected_member_id = v_former_member_id') &&
        lifecycleMatch014[0].includes("affected_member_name = 'Former Member'") &&
        lifecycleMatch014[0].includes('WHERE group_id = v_grp.id') &&
        lifecycleMatch014[0].includes('AND affected_member_id = v_deleted_uid'),
      true
    );

    // Compatibility Audit Fix 3: update_roomsplit_expense and delete_roomsplit_expense recognize non-member anonymized refs including purchaser_id & created_by_member_id
    const delExpMatch = mig014Sql.match(
      /CREATE OR REPLACE FUNCTION public\.delete_roomsplit_expense[\s\S]*?\$\$;/
    );
    assert.ok(delExpMatch);
    for (const fnSql of [updExpMatch[0], delExpMatch[0]]) {
      assert.equal(fnSql.includes('NOT EXISTS (\n        SELECT 1 FROM public.group_members gm') || fnSql.includes('NOT EXISTS (\n          SELECT 1 FROM public.group_members gm'), true);
      assert.equal(fnSql.includes('v_exp.purchaser_id'), true);
      assert.equal(fnSql.includes('v_exp.created_by_member_id'), true);
    }
  });

  await test('Task 13: Settlement proportionality regression after repeated Mark Paid transfers and bounded rounding remainders', async () => {
    const todayIso = '2026-11-19';

    // Regression 1A: forfeited_credit (A: +10,000, B: -10,000, C: -10,000, former X: +10,000)
    // Repeated Mark Paid transfers must NOT re-scale and double-charge B after B pays B->A.
    const fGroup: Group = {
      id: 'g-reg-forf',
      name: 'Regression Forfeited',
      code: 'REGF01',
      currency: 'IQD',
      initialFund: 0,
      expectedContributionPerMember: 0,
      mainAdminId: 'a',
      coAdminIds: [],
      members: [
        { id: 'a', name: 'A', phone: '', roomNumber: '', role: 'main_admin' },
        { id: 'b', name: 'B', phone: '', roomNumber: '', role: 'member' },
        { id: 'c', name: 'C', phone: '', roomNumber: '', role: 'member' },
      ],
    };
    const fContribs: Contribution[] = [
      { id: 'fc1', groupId: 'g-reg-forf', memberId: 'a', memberName: 'A', expectedAmount: 0, confirmedAmount: 10000, status: 'fully_paid' },
      { id: 'fc2', groupId: 'g-reg-forf', memberId: 'former-x', memberName: 'Former Member', expectedAmount: 0, confirmedAmount: 10000, status: 'fully_paid' },
    ];
    const fExps: Expense[] = [
      {
        id: 'fe1',
        groupId: 'g-reg-forf',
        amount: 20000,
        description: 'Pool spend',
        date: todayIso,
        sharedMemberIds: ['b', 'c'],
        paymentSource: 'group_fund',
        paidFromGroupFund: 20000,
        paidPersonally: 0,
        createdByMemberId: 'a',
        createdByName: 'A',
        createdAt: todayIso,
      },
    ];
    const fWo: DepartedMemberWriteOff[] = [
      {
        id: 'fw1',
        groupId: 'g-reg-forf',
        formerMemberId: 'former-x',
        displayName: 'Former Member',
        writeOffType: 'forfeited_credit',
        netBalanceAtDeparture: 10000,
        fundNetAtDeparture: 10000,
        personalNetAtDeparture: 0,
        loanWriteOffAmount: 0,
        departureReason: 'user_inactivity_5m',
        notes: 'Forfeited credit',
        departedAt: todayIso,
      },
    ];

    // Step 0: Before any Mark Paid
    const fStep0 = calculateGroupFinancialSummary(fGroup, fContribs, fExps, [], [], [], fWo);
    assert.deepEqual(
      fStep0.settlements.map((s) => ({ from: s.fromMemberId, to: s.toMemberId, amount: s.amount })),
      [
        { from: 'b', to: 'a', amount: 5000 },
        { from: 'c', to: 'a', amount: 5000 },
      ]
    );

    // Step 1: B marks partial 2,000 paid to A
    const fTransfers: SettlementTransfer[] = [
      { id: 'ft1', groupId: 'g-reg-forf', fromMemberId: 'b', toMemberId: 'a', amount: 2000, date: todayIso, timestamp: 1 },
    ];
    const fStep1 = calculateGroupFinancialSummary(fGroup, fContribs, fExps, [], fTransfers, [], fWo);
    assert.equal(fStep1.memberStats.a.currentBalance, 8000);
    assert.equal(fStep1.memberStats.b.currentBalance, -8000);
    assert.equal(fStep1.memberStats.c.currentBalance, -10000);
    assert.deepEqual(
      fStep1.settlements.map((s) => ({ from: s.fromMemberId, to: s.toMemberId, amount: s.amount })),
      [
        { from: 'b', to: 'a', amount: 3000 },
        { from: 'c', to: 'a', amount: 5000 },
      ]
    );

    // Step 2: B marks remaining 3,000 paid to A (B has paid full 5,000 proportional share).
    // B MUST NOT be billed 1,667 again; ONLY C -> A: 5,000 remains.
    fTransfers.push({ id: 'ft2', groupId: 'g-reg-forf', fromMemberId: 'b', toMemberId: 'a', amount: 3000, date: todayIso, timestamp: 2 });
    const fStep2 = calculateGroupFinancialSummary(fGroup, fContribs, fExps, [], fTransfers, [], fWo);
    assert.equal(fStep2.memberStats.a.currentBalance, 5000);
    assert.equal(fStep2.memberStats.b.currentBalance, -5000);
    assert.equal(fStep2.memberStats.c.currentBalance, -10000);
    assert.deepEqual(
      fStep2.settlements.map((s) => ({ from: s.fromMemberId, to: s.toMemberId, amount: s.amount })),
      [{ from: 'c', to: 'a', amount: 5000 }]
    );

    // Step 3: C marks partial 2,000 then final 3,000 paid to A
    fTransfers.push({ id: 'ft3', groupId: 'g-reg-forf', fromMemberId: 'c', toMemberId: 'a', amount: 2000, date: todayIso, timestamp: 3 });
    const fStep3 = calculateGroupFinancialSummary(fGroup, fContribs, fExps, [], fTransfers, [], fWo);
    assert.deepEqual(
      fStep3.settlements.map((s) => ({ from: s.fromMemberId, to: s.toMemberId, amount: s.amount })),
      [{ from: 'c', to: 'a', amount: 3000 }]
    );
    fTransfers.push({ id: 'ft4', groupId: 'g-reg-forf', fromMemberId: 'c', toMemberId: 'a', amount: 3000, date: todayIso, timestamp: 4 });
    const fStep4 = calculateGroupFinancialSummary(fGroup, fContribs, fExps, [], fTransfers, [], fWo);
    assert.equal(fStep4.memberStats.a.currentBalance, 0);
    assert.equal(fStep4.settlements.length, 0);

    // Regression 1B: uncollectible_debt mirror (A: +10,000, B: +10,000, C: -10,000, former X: -10,000)
    // Repeated Mark Paid transfers must NOT award A another 1,667 after C pays C->A.
    const uGroup: Group = {
      id: 'g-reg-uncoll',
      name: 'Regression Uncollectible',
      code: 'REGU01',
      currency: 'IQD',
      initialFund: 0,
      expectedContributionPerMember: 0,
      mainAdminId: 'a',
      coAdminIds: [],
      members: fGroup.members,
    };
    const uExps: Expense[] = [
      {
        id: 'ue1',
        groupId: 'g-reg-uncoll',
        amount: 40000,
        description: 'Joint groceries',
        date: todayIso,
        sharedMemberIds: ['a', 'b', 'c', 'former-x'],
        paymentSource: 'personal',
        paidFromGroupFund: 0,
        paidPersonally: 40000,
        personalPayerId: 'a',
        personalPayerName: 'A',
        personalAllocations: [
          { memberId: 'a', memberName: 'A', amount: 20000 },
          { memberId: 'b', memberName: 'B', amount: 20000 },
        ],
        createdByMemberId: 'a',
        createdByName: 'A',
        createdAt: todayIso,
      },
    ];
    const uWo: DepartedMemberWriteOff[] = [
      {
        id: 'uw1',
        groupId: 'g-reg-uncoll',
        formerMemberId: 'former-x',
        displayName: 'Former Member',
        writeOffType: 'uncollectible_debt',
        netBalanceAtDeparture: -10000,
        fundNetAtDeparture: 0,
        personalNetAtDeparture: -10000,
        loanWriteOffAmount: 0,
        departureReason: 'user_inactivity_5m',
        notes: 'Uncollectible debt',
        departedAt: todayIso,
      },
    ];
    const uStep0 = calculateGroupFinancialSummary(uGroup, [], uExps, [], [], [], uWo);
    assert.deepEqual(
      uStep0.settlements.map((s) => ({ from: s.fromMemberId, to: s.toMemberId, amount: s.amount })),
      [
        { from: 'c', to: 'a', amount: 5000 },
        { from: 'c', to: 'b', amount: 5000 },
      ]
    );
    const uTransfers: SettlementTransfer[] = [
      { id: 'ut1', groupId: 'g-reg-uncoll', fromMemberId: 'c', toMemberId: 'a', amount: 2000, date: todayIso, timestamp: 1 },
    ];
    const uStep1 = calculateGroupFinancialSummary(uGroup, [], uExps, [], uTransfers, [], uWo);
    assert.deepEqual(
      uStep1.settlements.map((s) => ({ from: s.fromMemberId, to: s.toMemberId, amount: s.amount })),
      [
        { from: 'c', to: 'a', amount: 3000 },
        { from: 'c', to: 'b', amount: 5000 },
      ]
    );
    uTransfers.push({ id: 'ut2', groupId: 'g-reg-uncoll', fromMemberId: 'c', toMemberId: 'a', amount: 3000, date: todayIso, timestamp: 2 });
    const uStep2 = calculateGroupFinancialSummary(uGroup, [], uExps, [], uTransfers, [], uWo);
    assert.deepEqual(
      uStep2.settlements.map((s) => ({ from: s.fromMemberId, to: s.toMemberId, amount: s.amount })),
      [{ from: 'c', to: 'b', amount: 5000 }]
    );
    uTransfers.push({ id: 'ut3', groupId: 'g-reg-uncoll', fromMemberId: 'c', toMemberId: 'b', amount: 5000, date: todayIso, timestamp: 3 });
    const uStep3 = calculateGroupFinancialSummary(uGroup, [], uExps, [], uTransfers, [], uWo);
    assert.equal(uStep3.memberStats.c.currentBalance, 0);
    assert.equal(uStep3.settlements.length, 0);

    // Regression 2A: Bounded rounding remainders (forfeited_credit):
    // 11 active debtors owing [10, 10, 10, 10, 10, 10, 10, 10, 10, 10, 1] (sum = 101),
    // 1 creditor c0 owed 34, departed member former-r with +67 forfeited_credit.
    // d10 (balance -1) MUST NOT be assigned 4 (exceeding actual debt 1).
    const rDebtors = Array.from({ length: 11 }, (_, idx) => ({
      id: `d${idx}`,
      name: `Debtor ${idx}`,
      phone: '',
      roomNumber: '',
      role: 'member' as const,
    }));
    const rGroup: Group = {
      id: 'g-reg-round-forf',
      name: 'Rounding Forfeited',
      code: 'REGR01',
      currency: 'IQD',
      initialFund: 0,
      expectedContributionPerMember: 0,
      mainAdminId: 'c0',
      coAdminIds: [],
      members: [{ id: 'c0', name: 'Creditor 0', phone: '', roomNumber: '', role: 'main_admin' }, ...rDebtors],
    };
    const rContribs: Contribution[] = [
      { id: 'rc0', groupId: rGroup.id, memberId: 'c0', memberName: 'Creditor 0', expectedAmount: 0, confirmedAmount: 34, status: 'fully_paid' },
      { id: 'rcx', groupId: rGroup.id, memberId: 'former-r', memberName: 'Former Member', expectedAmount: 0, confirmedAmount: 67, status: 'fully_paid' },
    ];
    // Give d0..d9 fairShare = 10 (total 100) and d10 fairShare = 1 (total 101 from fund)
    const rExps: Expense[] = [
      {
        id: 're1',
        groupId: rGroup.id,
        amount: 90,
        description: 'Equal 10x9 = 90',
        date: todayIso,
        sharedMemberIds: rDebtors.slice(0, 9).map((d) => d.id),
        paymentSource: 'group_fund',
        paidFromGroupFund: 90,
        paidPersonally: 0,
        createdByMemberId: 'c0',
        createdByName: 'Creditor 0',
        createdAt: todayIso,
      },
      {
        id: 're2',
        groupId: rGroup.id,
        amount: 10,
        description: 'Solo 10 for d9',
        date: todayIso,
        sharedMemberIds: ['d9'],
        paymentSource: 'group_fund',
        paidFromGroupFund: 10,
        paidPersonally: 0,
        createdByMemberId: 'c0',
        createdByName: 'Creditor 0',
        createdAt: todayIso,
      },
      {
        id: 're3',
        groupId: rGroup.id,
        amount: 1,
        description: 'Solo 1 for d10',
        date: todayIso,
        sharedMemberIds: ['d10'],
        paymentSource: 'group_fund',
        paidFromGroupFund: 1,
        paidPersonally: 0,
        createdByMemberId: 'c0',
        createdByName: 'Creditor 0',
        createdAt: todayIso,
      },
    ];
    const rWo: DepartedMemberWriteOff[] = [
      {
        id: 'rw1',
        groupId: rGroup.id,
        formerMemberId: 'former-r',
        displayName: 'Former Member',
        writeOffType: 'forfeited_credit',
        netBalanceAtDeparture: 67,
        fundNetAtDeparture: 67,
        personalNetAtDeparture: 0,
        loanWriteOffAmount: 0,
        departureReason: 'user_inactivity_5m',
        notes: 'Forfeited 67',
        departedAt: todayIso,
      },
    ];

    const rSummary = calculateGroupFinancialSummary(rGroup, rContribs, rExps, [], [], [], rWo);
    assert.equal(rSummary.memberStats.c0.currentBalance, 34);
    assert.equal(rSummary.memberStats.d10.currentBalance, -1);
    assert.equal(rSummary.totalOwed, 34);
    assert.equal(rSummary.totalReceivable, 34);
    const d10Settlement = rSummary.settlements.find((s) => s.fromMemberId === 'd10');
    assert.equal(d10Settlement?.amount || 0, 0);
    for (const s of rSummary.settlements) {
      const debtorBal = Math.abs(rSummary.memberStats[s.fromMemberId].currentBalance);
      assert.ok(s.amount <= debtorBal, `Debtor ${s.fromMemberId} assigned ${s.amount} > balance ${debtorBal}`);
      assert.equal(
        validateSettlementPayload(rGroup, rGroup.members[0], rSummary, s.fromMemberId, s.toMemberId, s.amount).valid,
        true
      );
    }
    // Paying d0's 4 share keeps total at 30, never re-bills d0, and never overflows d10
    const rAfterD0 = calculateGroupFinancialSummary(
      rGroup,
      rContribs,
      rExps,
      [],
      [{ id: 'rt1', groupId: rGroup.id, fromMemberId: 'd0', toMemberId: 'c0', amount: 4, date: todayIso, timestamp: 1 }],
      [],
      rWo
    );
    assert.equal(rAfterD0.totalOwed, 30);
    assert.equal(rAfterD0.settlements.some((s) => s.fromMemberId === 'd0'), false);
    assert.equal(rAfterD0.settlements.find((s) => s.fromMemberId === 'd10')?.amount || 0, 0);

    // Regression 2B: Bounded rounding remainders mirror (uncollectible_debt):
    // 11 active creditors owed [10..10, 1] (sum = 101), 1 active debtor d0 owing 34, departed former-u with -67.
    const urCreditors = Array.from({ length: 11 }, (_, idx) => ({
      id: `cr${idx}`,
      name: `Creditor ${idx}`,
      phone: '',
      roomNumber: '',
      role: 'member' as const,
    }));
    const urGroup: Group = {
      id: 'g-reg-round-uncoll',
      name: 'Rounding Uncollectible',
      code: 'REGR02',
      currency: 'IQD',
      initialFund: 0,
      expectedContributionPerMember: 0,
      mainAdminId: 'db0',
      coAdminIds: [],
      members: [{ id: 'db0', name: 'Debtor 0', phone: '', roomNumber: '', role: 'main_admin' }, ...urCreditors],
    };
    const urContribs: Contribution[] = [
      ...urCreditors.slice(0, 10).map((c, idx) => ({
        id: `urc-${idx}`,
        groupId: urGroup.id,
        memberId: c.id,
        memberName: c.name,
        expectedAmount: 0,
        confirmedAmount: 10,
        status: 'fully_paid' as const,
      })),
      {
        id: 'urc-10',
        groupId: urGroup.id,
        memberId: 'cr10',
        memberName: 'Creditor 10',
        expectedAmount: 0,
        confirmedAmount: 1,
        status: 'fully_paid' as const,
      },
    ];
    const urExps: Expense[] = [
      {
        id: 'ure1',
        groupId: urGroup.id,
        amount: 34,
        description: 'Debtor share',
        date: todayIso,
        sharedMemberIds: ['db0'],
        paymentSource: 'group_fund',
        paidFromGroupFund: 34,
        paidPersonally: 0,
        createdByMemberId: 'db0',
        createdByName: 'Debtor 0',
        createdAt: todayIso,
      },
      {
        id: 'ure2',
        groupId: urGroup.id,
        amount: 67,
        description: 'Departed share',
        date: todayIso,
        sharedMemberIds: ['former-u'],
        paymentSource: 'group_fund',
        paidFromGroupFund: 67,
        paidPersonally: 0,
        createdByMemberId: 'db0',
        createdByName: 'Debtor 0',
        createdAt: todayIso,
      },
    ];
    const urWo: DepartedMemberWriteOff[] = [
      {
        id: 'urw1',
        groupId: urGroup.id,
        formerMemberId: 'former-u',
        displayName: 'Former Member',
        writeOffType: 'uncollectible_debt',
        netBalanceAtDeparture: -67,
        fundNetAtDeparture: -67,
        personalNetAtDeparture: 0,
        loanWriteOffAmount: 0,
        departureReason: 'user_inactivity_5m',
        notes: 'Uncollectible 67',
        departedAt: todayIso,
      },
    ];
    const urSummary = calculateGroupFinancialSummary(urGroup, urContribs, urExps, [], [], [], urWo);
    assert.equal(urSummary.memberStats.db0.currentBalance, -34);
    assert.equal(urSummary.memberStats.cr10.currentBalance, 1);
    assert.equal(urSummary.totalOwed, 34);
    assert.equal(urSummary.settlements.find((s) => s.toMemberId === 'cr10')?.amount || 0, 0);
    for (const s of urSummary.settlements) {
      const credBal = urSummary.memberStats[s.toMemberId].currentBalance;
      assert.ok(s.amount <= credBal, `Creditor ${s.toMemberId} assigned ${s.amount} > receivable ${credBal}`);
    }
  });

  await test('Stage 2 Financial Archiving: Empty snapshots preserve baseline & archived snapshots + live ledger are mathematically equivalent', () => {
    const cutoff = '2026-08-31';
    const preDate = '2026-07-15';
    const postDate = '2026-10-15';

    const members = [
      { id: 'm1', name: 'Ali', phone: '', roomNumber: 'R1', role: 'main_admin' as const },
      { id: 'm2', name: 'Baha', phone: '', roomNumber: 'R1', role: 'co_admin' as const },
      { id: 'm3', name: 'Zaid', phone: '', roomNumber: 'R1', role: 'member' as const },
    ];
    const formerId = 'former-m4';
    const group: Group = {
      id: 'g-arch',
      name: 'Archive Room',
      code: 'RS-ARCH01',
      initialFund: 5000,
      currency: 'IQD',
      mainAdminId: 'm1',
      coAdminIds: ['m2'],
      members,
      expectedContributionPerMember: 10000,
      archivedThroughDate: cutoff,
    };

    const primaryFund: GroupFund = {
      id: 'fund-primary',
      groupId: group.id,
      name: 'Main Group Fund',
      isPrimary: true,
      contributionMode: 'equal',
      expectedContributionPerMember: 10000,
      createdAt: '2026-06-01T00:00:00.000Z',
    };
    const kitchenFund: GroupFund = {
      id: 'fund-kitchen',
      groupId: group.id,
      name: 'Kitchen Fund',
      isPrimary: false,
      contributionMode: 'flexible',
      expectedContributionPerMember: 0,
      createdAt: '2026-06-02T00:00:00.000Z',
    };

    // Active members' contributions rows stay live; former member contribution was pre-cutoff
    const activeContribs: Contribution[] = [
      { id: 'c1', groupId: group.id, memberId: 'm1', memberName: 'Ali', expectedAmount: 10000, confirmedAmount: 15000, status: 'fully_paid' },
      { id: 'c2', groupId: group.id, memberId: 'm2', memberName: 'Baha', expectedAmount: 10000, confirmedAmount: 10000, status: 'fully_paid' },
      { id: 'c3', groupId: group.id, memberId: 'm3', memberName: 'Zaid', expectedAmount: 10000, confirmedAmount: 5000, status: 'partially_paid' },
    ];
    const formerContrib: Contribution = {
      id: 'c4-former',
      groupId: group.id,
      memberId: formerId,
      memberName: 'Former Member',
      expectedAmount: 10000,
      confirmedAmount: 4000,
      status: 'partially_paid',
    };
    const fullContribs = [...activeContribs, formerContrib];

    // Pre-cutoff & post-cutoff fund adjustments across primary + kitchen funds
    const preAdjs: FundAdjustment[] = [
      { id: 'a1', groupId: group.id, fundId: primaryFund.id, type: 'add', amount: 2500, reason: 'Float', date: preDate, createdById: 'm1', createdByName: 'Ali', createdAt: preDate },
      { id: 'a2', groupId: group.id, fundId: kitchenFund.id, type: 'add', amount: 3000, reason: 'Kitchen float', date: preDate, createdById: 'm1', createdByName: 'Ali', createdAt: preDate },
      { id: 'a3', groupId: group.id, fundId: kitchenFund.id, type: 'member_add', amount: 6000, reason: 'Ali kitchen', date: preDate, createdById: 'm1', createdByName: 'Ali', targetMemberId: 'm1', targetMemberName: 'Ali', createdAt: preDate },
      { id: 'a4', groupId: group.id, fundId: primaryFund.id, type: 'deduct', amount: 500, reason: 'Bank fee', date: preDate, createdById: 'm1', createdByName: 'Ali', createdAt: preDate },
      { id: 'a5', groupId: group.id, fundId: primaryFund.id, type: 'return', amount: 1200, reason: 'Return to Baha', date: preDate, createdById: 'm1', createdByName: 'Ali', recipientId: 'm2', recipientName: 'Baha', createdAt: preDate },
    ];
    const postAdjs: FundAdjustment[] = [
      { id: 'a6', groupId: group.id, fundId: kitchenFund.id, type: 'member_deduct', amount: 2000, reason: 'Rebate Ali', date: postDate, createdById: 'm1', createdByName: 'Ali', targetMemberId: 'm1', targetMemberName: 'Ali', createdAt: postDate },
      { id: 'a7', groupId: group.id, fundId: kitchenFund.id, type: 'deduct', amount: 400, reason: 'Kitchen fee', date: postDate, createdById: 'm1', createdByName: 'Ali', createdAt: postDate },
      { id: 'a8', groupId: group.id, fundId: primaryFund.id, type: 'return', amount: 300, reason: 'Late return to Baha', date: postDate, createdById: 'm1', createdByName: 'Ali', recipientId: 'm2', recipientName: 'Baha', createdAt: postDate },
    ];

    // Pre-cutoff expenses include repeating 1/3 fractions (10000 / 3 = 3333.33333333...) & legacy single-payer
    const preExps: Expense[] = [
      {
        id: 'e1',
        groupId: group.id,
        fundId: primaryFund.id,
        amount: 10000,
        description: 'Pre Internet 1/3 split',
        date: preDate,
        sharedMemberIds: ['m1', 'm2', 'm3'],
        paymentSource: 'group_fund',
        paidFromGroupFund: 10000,
        paidPersonally: 0,
        createdByMemberId: 'm1',
        createdByName: 'Ali',
        createdAt: preDate,
      },
      {
        id: 'e2',
        groupId: group.id,
        fundId: kitchenFund.id,
        amount: 4000,
        description: 'Pre Kitchen legacy payer',
        date: preDate,
        sharedMemberIds: ['m1', 'm2', 'm3'],
        paymentSource: 'split_group_personal',
        paidFromGroupFund: 2500,
        personalPayerId: 'm2',
        personalPayerName: 'Baha',
        paidPersonally: 1500,
        createdByMemberId: 'm2',
        createdByName: 'Baha',
        createdAt: preDate,
      },
    ];
    // Post-cutoff repeating 1/3 split restores exact 14000 + 2000 = 16000 / 3 integer/exact boundary test
    const postExps: Expense[] = [
      {
        id: 'e3',
        groupId: group.id,
        amount: 2000,
        description: 'Post Snacks 1/3 split',
        date: postDate,
        sharedMemberIds: ['m1', 'm2', 'm3'],
        paymentSource: 'personal',
        paidFromGroupFund: 0,
        personalAllocations: [
          { memberId: 'm3', memberName: 'Zaid', amount: 1200 },
          { memberId: 'm1', memberName: 'Ali', amount: 800 },
        ],
        paidPersonally: 2000,
        createdByMemberId: 'm3',
        createdByName: 'Zaid',
        createdAt: postDate,
      },
      {
        id: 'e4',
        groupId: group.id,
        fundId: primaryFund.id,
        amount: 2001,
        description: 'Post Supplies crossing 0.5 threshold',
        date: postDate,
        sharedMemberIds: ['m1', 'm2', 'm3'],
        paymentSource: 'group_fund',
        paidFromGroupFund: 2001,
        paidPersonally: 0,
        createdByMemberId: 'm1',
        createdByName: 'Ali',
        createdAt: postDate,
      },
    ];

    // Directed settlements: m3->m1 (active-to-active) + m2->formerId (active-to-former!)
    const preTransfers: SettlementTransfer[] = [
      { id: 't1', groupId: group.id, fromMemberId: 'm3', toMemberId: 'm1', amount: 750, date: preDate, timestamp: 1000 },
      { id: 't2', groupId: group.id, fromMemberId: 'm2', toMemberId: formerId, amount: 400, date: preDate, timestamp: 1100 },
    ];
    const postTransfers: SettlementTransfer[] = [
      { id: 't3', groupId: group.id, fromMemberId: 'm3', toMemberId: 'm2', amount: 250, date: postDate, timestamp: 2000 },
    ];

    const writeOffs: DepartedMemberWriteOff[] = [
      {
        id: 'wo1',
        groupId: group.id,
        formerMemberId: formerId,
        displayName: 'Former Member',
        writeOffType: 'forfeited_credit',
        netBalanceAtDeparture: 4400,
        fundNetAtDeparture: 4000,
        personalNetAtDeparture: 400,
        loanWriteOffAmount: 0,
        departureReason: 'manual_removal',
        notes: 'Left room',
        departedAt: preDate,
      },
    ];

    // Closed pre-cutoff loans + active/partially repaid loan with pending repayment kept live
    const closedPreLoans: PersonalLoan[] = [
      {
        id: 'loan-settled',
        groupId: group.id,
        borrowerId: 'm3',
        borrowerName: 'Zaid',
        lenderId: 'm1',
        lenderName: 'Ali',
        originalAmount: 5000,
        remainingAmount: 0,
        writtenOffAmount: 0,
        description: 'Closed taxi loan',
        date: preDate,
        status: 'settled',
        repayments: [],
      },
      {
        id: 'loan-wo',
        groupId: group.id,
        borrowerId: formerId,
        borrowerName: 'Former Member',
        lenderId: 'm2',
        lenderName: 'Baha',
        originalAmount: 3000,
        remainingAmount: 0,
        writtenOffAmount: 1800,
        description: 'Written off book',
        date: preDate,
        status: 'written_off',
        repayments: [],
      },
    ];
    const liveLoans: PersonalLoan[] = [
      {
        id: 'loan-open',
        groupId: group.id,
        borrowerId: 'm3',
        borrowerName: 'Zaid',
        lenderId: 'm2',
        lenderName: 'Baha',
        originalAmount: 4500,
        remainingAmount: 3000,
        writtenOffAmount: 0,
        description: 'Open partial loan',
        date: preDate,
        status: 'partially_repaid',
        repayments: [
          { id: 'rep-conf', loanId: 'loan-open', amount: 1500, date: postDate, status: 'confirmed', remainingAfter: 3000 },
          { id: 'rep-pend', loanId: 'loan-open', amount: 500, date: postDate, status: 'pending', remainingAfter: 2500 },
        ],
      },
    ];

    // 1. Unarchived full history vs empty snapshots object must match identically
    const fullAdjs = [...preAdjs, ...postAdjs];
    const fullExps = [...preExps, ...postExps];
    const fullTransfers = [...preTransfers, ...postTransfers];
    const fullLoans = [...closedPreLoans, ...liveLoans];

    const baselineSummary = calculateGroupFinancialSummary(
      group,
      fullContribs,
      fullExps,
      fullLoans,
      fullTransfers,
      fullAdjs,
      writeOffs
    );
    const emptySnapSummary = calculateGroupFinancialSummary(
      group,
      fullContribs,
      fullExps,
      fullLoans,
      fullTransfers,
      fullAdjs,
      writeOffs,
      {
        groupLedgerSnapshots: [],
        groupFundSnapshots: [],
        memberFundSnapshots: [],
        memberLedgerSnapshots: [],
        settlementPairSnapshots: [],
      }
    );
    assert.deepEqual(emptySnapSummary, baselineSummary);

    const baselineBreakdowns = calculateGroupFundBreakdowns(
      group,
      [primaryFund, kitchenFund],
      fullContribs,
      fullExps,
      fullAdjs
    );
    const emptySnapBreakdowns = calculateGroupFundBreakdowns(
      group,
      [primaryFund, kitchenFund],
      fullContribs,
      fullExps,
      fullAdjs,
      {}
    );
    assert.deepEqual(emptySnapBreakdowns, baselineBreakdowns);

    const baselineLoans = calculateGroupLoanSummary(group, fullLoans);
    assert.deepEqual(calculateGroupLoanSummary(group, fullLoans, {}), baselineLoans);

    // 2. Construct exact NUMERIC(20,8)-precision opening snapshots representing pre-cutoff rows
    const snapshots: FinancialArchiveSnapshots = {
      groupLedgerSnapshots: [
        {
          groupId: group.id,
          archivedThroughDate: cutoff,
          openingFormerMemberContributions: 4000,
          openingFundAdded: 2500 + 3000,
          openingFundDeducted: 500,
          openingFundReturned: 1200,
          openingTotalExpenses: 10000 + 4000,
          openingPaidFromFund: 10000 + 2500,
          openingTotalPaidPersonally: 1500,
          openingLoanTotalIssued: 5000 + 3000,
          openingLoanTotalRepaid: 5000 + 1200,
          openingLoanTotalWrittenOffDebt: 1800,
          openingLoanSettledCount: 1,
          openingLoanWrittenOffCount: 1,
        },
      ],
      groupFundSnapshots: [
        {
          groupId: group.id,
          fundId: primaryFund.id,
          archivedThroughDate: cutoff,
          openingAdded: 2500,
          openingMemberAdded: 0,
          openingMemberDeducted: 0,
          openingDeducted: 500,
          openingReturned: 1200,
          openingSpent: 10000,
        },
        {
          groupId: group.id,
          fundId: kitchenFund.id,
          archivedThroughDate: cutoff,
          openingAdded: 3000,
          openingMemberAdded: 6000,
          openingMemberDeducted: 0,
          openingDeducted: 0,
          openingReturned: 0,
          openingSpent: 2500,
        },
      ],
      memberFundSnapshots: [
        {
          groupId: group.id,
          fundId: kitchenFund.id,
          memberId: 'm1',
          archivedThroughDate: cutoff,
          openingMemberAdded: 6000,
          openingMemberDeducted: 0,
        },
      ],
      memberLedgerSnapshots: [
        {
          groupId: group.id,
          memberId: 'm1',
          archivedThroughDate: cutoff,
          openingPersonalPayments: 0,
          openingFairShare: Number(((14000) / 3).toFixed(8)), // NUMERIC(20,8) = 4666.66666667
          openingFundReturnsReceived: 0,
          openingLentOriginal: 5000,
          openingLentRepaid: 5000,
          openingLentWrittenOff: 0,
          openingBorrowedOriginal: 0,
          openingBorrowedRepaid: 0,
          openingBorrowedWrittenOff: 0,
        },
        {
          groupId: group.id,
          memberId: 'm2',
          archivedThroughDate: cutoff,
          openingPersonalPayments: 1500,
          openingFairShare: Number(((14000) / 3).toFixed(8)),
          openingFundReturnsReceived: 1200,
          openingLentOriginal: 3000,
          openingLentRepaid: 1200,
          openingLentWrittenOff: 1800,
          openingBorrowedOriginal: 0,
          openingBorrowedRepaid: 0,
          openingBorrowedWrittenOff: 0,
        },
        {
          groupId: group.id,
          memberId: 'm3',
          archivedThroughDate: cutoff,
          openingPersonalPayments: 0,
          openingFairShare: Number(((14000) / 3).toFixed(8)),
          openingFundReturnsReceived: 0,
          openingLentOriginal: 0,
          openingLentRepaid: 0,
          openingLentWrittenOff: 0,
          openingBorrowedOriginal: 5000,
          openingBorrowedRepaid: 5000,
          openingBorrowedWrittenOff: 0,
        },
      ],
      settlementPairSnapshots: [
        { groupId: group.id, fromMemberId: 'm3', toMemberId: 'm1', archivedThroughDate: cutoff, openingAmount: 750 },
        { groupId: group.id, fromMemberId: 'm2', toMemberId: formerId, archivedThroughDate: cutoff, openingAmount: 400 },
      ],
    };

    const archivedSummary = calculateGroupFinancialSummary(
      group,
      activeContribs,
      postExps,
      liveLoans,
      postTransfers,
      postAdjs,
      writeOffs,
      snapshots
    );
    assert.deepEqual(archivedSummary, baselineSummary);

    const archivedBreakdowns = calculateGroupFundBreakdowns(
      group,
      [primaryFund, kitchenFund],
      activeContribs,
      postExps,
      postAdjs,
      snapshots
    );
    assert.deepEqual(archivedBreakdowns, baselineBreakdowns);
    assert.equal(archivedBreakdowns.byFundId[kitchenFund.id].memberNetContributions.m1, 4000);
    assert.equal(
      archivedBreakdowns.funds.reduce((s, f) => s + f.availableBalance, 0),
      archivedSummary.remainingGroupFund
    );

    const archivedLoanSummary = calculateGroupLoanSummary(group, liveLoans, snapshots);
    assert.deepEqual(archivedLoanSummary, baselineLoans);
  });

  await test('Stage 2 Financial Archiving: mapDatabaseRowsToDomainState & Migration 022 preserve NUMERIC(20,8) precision and security contracts', () => {
    const bundle = mapDatabaseRowsToDomainState({
      groups: [
        {
          id: 'g-map',
          name: 'Mapped Room',
          code: 'RS-MAP001',
          initial_fund: '1000.00',
          description: 'Test',
          currency: 'IQD',
          main_admin_id: 'u1',
          expected_contribution_per_member: '10000.00',
          is_archived: false,
          archived_through_date: '2026-08-31',
          created_at: '2026-06-01T00:00:00.000Z',
        },
      ],
      members: [
        {
          id: 'gm1',
          group_id: 'g-map',
          user_id: 'u1',
          display_name: 'U1',
          phone: '',
          room_number: 'R1',
          role: 'main_admin',
          joined_at: '2026-06-01T00:00:00.000Z',
        },
      ],
      contributions: [],
      fundRequests: [],
      expenses: [],
      loans: [],
      repayments: [],
      settlements: [],
      activities: [],
      groupLedgerSnapshots: [
        {
          group_id: 'g-map',
          archived_through_date: '2026-08-31',
          opening_former_member_contributions: '2500.50',
          opening_fund_added: '1000.00',
          opening_fund_deducted: '100.00',
          opening_fund_returned: '200.00',
          opening_total_expenses: '3000.00',
          opening_paid_from_fund: '2000.00',
          opening_total_paid_personally: '1000.00',
          opening_loan_total_issued: '500.00',
          opening_loan_total_repaid: '500.00',
          opening_loan_total_written_off_debt: '0.00',
          opening_loan_settled_count: 1,
          opening_loan_written_off_count: 0,
        },
      ],
      groupFundSnapshots: [
        {
          group_id: 'g-map',
          fund_id: 'f-1',
          archived_through_date: '2026-08-31',
          opening_added: '1000.00',
          opening_member_added: '500.00',
          opening_member_deducted: '50.00',
          opening_deducted: '100.00',
          opening_returned: '200.00',
          opening_spent: '2000.00',
        },
      ],
      memberFundSnapshots: [
        {
          group_id: 'g-map',
          fund_id: 'f-1',
          member_id: 'u1',
          archived_through_date: '2026-08-31',
          opening_member_added: '500.00',
          opening_member_deducted: '50.00',
        },
      ],
      memberLedgerSnapshots: [
        {
          group_id: 'g-map',
          member_id: 'u1',
          archived_through_date: '2026-08-31',
          opening_personal_payments: '1000.00',
          opening_fair_share: '3333.33333333',
          opening_fund_returns_received: '200.00',
          opening_lent_original: '500.00',
          opening_lent_repaid: '500.00',
          opening_lent_written_off: '0.00',
          opening_borrowed_original: '0.00',
          opening_borrowed_repaid: '0.00',
          opening_borrowed_written_off: '0.00',
        },
      ],
      settlementPairSnapshots: [
        {
          group_id: 'g-map',
          from_member_id: 'u1',
          to_member_id: 'u2',
          archived_through_date: '2026-08-31',
          opening_amount: '450.00',
        },
      ],
    });

    assert.equal(bundle.groups[0].archivedThroughDate, '2026-08-31');
    assert.equal(bundle.archiveSnapshots?.memberLedgerSnapshots?.[0].openingFairShare, 3333.33333333);
    assert.equal(bundle.archiveSnapshots?.groupLedgerSnapshots?.[0].openingFormerMemberContributions, 2500.5);
    assert.equal(bundle.archiveSnapshots?.groupFundSnapshots?.[0].openingSpent, 2000);
    assert.equal(bundle.archiveSnapshots?.memberFundSnapshots?.[0].openingMemberAdded, 500);
    assert.equal(bundle.archiveSnapshots?.settlementPairSnapshots?.[0].openingAmount, 450);

    const sql022 = fs.readFileSync(
      path.resolve(process.cwd(), 'supabase/migrations/022_financial_archive_calculations.sql'),
      'utf8'
    );
    assert.equal(/DROP\s+TABLE|TRUNCATE|current_user|EXCEPTION\s+WHEN\s+OTHERS/i.test(sql022), false);
    assert.ok(sql022.includes('public.group_ledger_opening_snapshots'));
    assert.ok(sql022.includes('public.group_fund_opening_snapshots'));
    assert.ok(sql022.includes('public.member_fund_opening_snapshots'));
    assert.ok(sql022.includes('public.get_roomsplit_available_fund(p_group_id UUID)'));
    assert.ok(sql022.includes('public.get_roomsplit_single_fund_balance('));
    assert.ok(sql022.includes('public.manage_roomsplit_member_fund('));
    assert.ok(sql022.includes('REVOKE ALL ON FUNCTION public.get_roomsplit_available_fund(UUID) FROM PUBLIC, anon;'));
    assert.ok(sql022.includes('GRANT EXECUTE ON FUNCTION public.get_roomsplit_available_fund(UUID) TO authenticated, service_role;'));
    assert.ok(sql022.includes('REVOKE ALL ON FUNCTION public.get_roomsplit_single_fund_balance(UUID, UUID) FROM PUBLIC, anon;'));
    assert.ok(sql022.includes('REVOKE ALL ON FUNCTION public.manage_roomsplit_member_fund(UUID, UUID, UUID, TEXT, NUMERIC, TEXT, DATE) FROM PUBLIC, anon;'));
    assert.equal(/CREATE\s+OR\s+REPLACE\s+FUNCTION\s+public\.process_roomsplit_account_lifecycle/i.test(sql022), false);
  });

  await test('Consistent description validation: preview service flows and Migration 024 SQL guards', async () => {
    const todayIso = getTodayIsoDate();
    const adminAcc = (await previewRegisterAccount('Desc Admin', 'desc_admin_1', 'Pass1234', 'Stage 2')).account!;
    const roomieAcc = (await previewRegisterAccount('Desc Roomie', 'desc_roomie_1', 'Pass1234', 'Stage 2')).account!;

    // Reject spam & >150-char group description on creation
    assert.equal(
      (await previewCreateGroup(adminAcc.id, 'Desc Room', 'DescPass#1', 0, 'IQD', '!!!!')).success,
      false
    );
    assert.equal(
      (await previewCreateGroup(adminAcc.id, 'Desc Room', 'DescPass#1', 0, 'IQD', 'ab '.repeat(55))).success,
      false
    );

    // Accept multilingual group description (Kurdish + Arabic + English + numbers)
    const createdGrp = await previewCreateGroup(
      adminAcc.id,
      'Desc Room',
      'DescPass#1',
      5000,
      'IQD',
      'ژووری ١٠٢ - Dormitory Hall B'
    );
    assert.equal(createdGrp.success, true);
    const gId = createdGrp.groupId!;
    const bundle = await previewFetchUserGroupsAndData(adminAcc.id);
    const gCode = bundle.groups.find((g) => g.id === gId)!.code;
    const primaryFund = bundle.groupFunds.find((f) => f.groupId === gId && f.isPrimary)!;
    assert.equal((await previewJoinGroup(roomieAcc.id, gCode, 'DescPass#1')).success, true);

    // Group settings reject spam, accept Arabic
    assert.equal(
      (await previewUpdateGroupSettings(adminAcc.id, gId, { description: 'qwerty123' })).success,
      false
    );
    assert.equal(
      (await previewUpdateGroupSettings(adminAcc.id, gId, { description: 'سكن الطلاب - الدور الثالث' })).success,
      true
    );

    // Fund customization & additional fund validate descriptions
    assert.equal(
      (
        await previewCustomizeGroupFund(adminAcc.id, gId, primaryFund.id, {
          name: primaryFund.name,
          description: '----',
          contributionMode: 'equal',
          expectedContributionPerMember: 10000,
          memberTargets: {},
        })
      ).success,
      false
    );
    assert.equal(
      (
        await previewCreateAdditionalFund(adminAcc.id, gId, {
          name: 'Utility Fund',
          description: 'کارەبا و ئاو و ئینتەرنێت (2026)',
          contributionMode: 'equal',
          expectedContributionPerMember: 5000,
          memberTargets: {},
          date: todayIso,
        })
      ).success,
      true
    );

    // Expense create/update & Loan create reject spam and accept valid Arabic/Kurdish/English
    assert.equal(
      (
        await previewCreateExpense(adminAcc.id, gId, {
          amount: 1000,
          description: '$$$$$',
          date: todayIso,
          sharedMemberIds: [adminAcc.id, roomieAcc.id],
          paymentSource: 'group_fund',
          paidFromGroupFund: 1000,
          paidPersonally: 0,
        })
      ).success,
      false
    );
    assert.equal(
      (
        await previewCreateExpense(adminAcc.id, gId, {
          amount: 1000,
          description: 'شراء خبز وماء للشقة (2x)',
          date: todayIso,
          sharedMemberIds: [adminAcc.id, roomieAcc.id],
          paymentSource: 'group_fund',
          paidFromGroupFund: 1000,
          paidPersonally: 0,
        })
      ).success,
      true
    );

    const savedExp = (await previewFetchUserGroupsAndData(adminAcc.id)).expenses.find(
      (e) => e.groupId === gId && e.description === 'شراء خبز وماء للشقة (2x)'
    )!;
    assert.equal(
      (
        await previewUpdateExpense(adminAcc.id, gId, savedExp.id, {
          amount: 1000,
          description: 'ababab',
          date: todayIso,
          sharedMemberIds: [adminAcc.id, roomieAcc.id],
          paymentSource: 'group_fund',
          paidFromGroupFund: 1000,
          paidPersonally: 0,
        })
      ).success,
      false
    );
    assert.equal(
      (
        await previewCreateLoan(adminAcc.id, gId, roomieAcc.id, adminAcc.id, 1500, 'قەرز بۆ کڕینی کتێب', todayIso)
      ).success,
      true
    );
    assert.equal(
      (
        await previewCreateLoan(adminAcc.id, gId, roomieAcc.id, adminAcc.id, 1500, '!!!!!', todayIso)
      ).success,
      false
    );

    // Migration 024 SQL contract assertions
    const sql024 = fs.readFileSync(
      path.resolve(process.cwd(), 'supabase/migrations/024_consistent_description_validation.sql'),
      'utf8'
    );
    assert.equal(/DROP\s+TABLE|TRUNCATE|current_user|EXCEPTION\s+WHEN\s+OTHERS/i.test(sql024), false);
    assert.ok(sql024.includes('CREATE OR REPLACE FUNCTION public.validate_roomsplit_description('));
    assert.ok(sql024.includes('char_length(v_clean) > 150'));
    for (const rpcName of [
      'create_roomsplit_group',
      'update_roomsplit_group_settings',
      'customize_roomsplit_fund',
      'create_roomsplit_additional_fund',
      'create_roomsplit_expense',
      'update_roomsplit_expense',
      'create_roomsplit_loan',
    ]) {
      assert.ok(sql024.includes(`CREATE OR REPLACE FUNCTION public.${rpcName}(`), `Missing ${rpcName} in 024`);
    }
    assert.ok(sql024.includes('FROM PUBLIC, anon;'));
    assert.ok(sql024.includes('TO authenticated;'));
  });

  await test('Stage 3B Financial Archiving: Migration 026 incremental archiving, NULL fund_id folding, loan preservation & parity invariants', () => {
    const t1 = '2026-07-31';
    const t2 = '2026-09-30';
    const primaryId = 'fund-primary';
    const waterFundId = 'fund-water';
    const members = [
      { id: 'm1', name: 'Ali', phone: '', roomNumber: 'R1', role: 'main_admin' as const },
      { id: 'm2', name: 'Baha', phone: '', roomNumber: 'R2', role: 'co_admin' as const },
      { id: 'm3', name: 'Zaid', phone: '', roomNumber: 'R3', role: 'member' as const },
    ];
    const formerId = 'former-m9';
    const group: Group = {
      id: 'g-stage3b',
      name: 'Stage 3B Room',
      code: 'RS-3B01',
      initialFund: 2000,
      currency: 'IQD',
      mainAdminId: 'm1',
      coAdminIds: ['m2'],
      members,
      expectedContributionPerMember: 10000,
    };
    const primaryFund: GroupFund = {
      id: primaryId,
      groupId: group.id,
      name: 'Main Group Fund',
      isPrimary: true,
      contributionMode: 'equal',
      expectedContributionPerMember: 10000,
      createdAt: '2026-05-01T00:00:00.000Z',
    };
    const waterFund: GroupFund = {
      id: waterFundId,
      groupId: group.id,
      name: 'Water Fund',
      isPrimary: false,
      contributionMode: 'flexible',
      expectedContributionPerMember: 0,
      createdAt: '2026-05-02T00:00:00.000Z',
    };

    const contributions: Contribution[] = [
      { id: 'c1', groupId: group.id, memberId: 'm1', memberName: 'Ali', expectedAmount: 10000, confirmedAmount: 14000, status: 'fully_paid', confirmedAt: '2026-06-05T10:00:00.000Z' },
      { id: 'c2', groupId: group.id, memberId: 'm2', memberName: 'Baha', expectedAmount: 10000, confirmedAmount: 10000, status: 'fully_paid', confirmedAt: '2026-06-06T10:00:00.000Z' },
      { id: 'c3', groupId: group.id, memberId: 'm3', memberName: 'Zaid', expectedAmount: 10000, confirmedAmount: 8000, status: 'partially_paid', confirmedAt: '2026-08-12T10:00:00.000Z' },
      // Departed member with confirmed pre-T1 contribution (no active fund_requests)
      { id: 'c-former', groupId: group.id, memberId: formerId, memberName: 'Former Member', expectedAmount: 10000, confirmedAmount: 3500, status: 'partially_paid', confirmedAt: '2026-06-01T10:00:00.000Z' },
    ];

    const fundAdjustments: FundAdjustment[] = [
      // Legacy primary row with fundId: undefined (NULL in Postgres) pre-T1
      { id: 'a1', groupId: group.id, type: 'add', amount: 1500, reason: 'Legacy float', date: '2026-06-10', createdById: 'm1', createdByName: 'Ali', createdAt: '2026-06-10T09:00:00.000Z' },
      { id: 'a2', groupId: group.id, fundId: waterFundId, type: 'member_add', amount: 5000, reason: 'Ali water T1', date: '2026-06-15', createdById: 'm1', createdByName: 'Ali', targetMemberId: 'm1', targetMemberName: 'Ali', createdAt: '2026-06-15T09:00:00.000Z' },
      // Period T1..T2 adjustments: member_deduct on Water Fund & primary NULL-fundId return
      { id: 'a3', groupId: group.id, fundId: waterFundId, type: 'member_deduct', amount: 2200, reason: 'Water rebate', date: '2026-08-20', createdById: 'm1', createdByName: 'Ali', targetMemberId: 'm1', targetMemberName: 'Ali', createdAt: '2026-08-20T09:00:00.000Z' },
      { id: 'a4', groupId: group.id, type: 'return', amount: 900, reason: 'Legacy NULL-fund return', date: '2026-09-01', createdById: 'm1', createdByName: 'Ali', recipientId: 'm2', recipientName: 'Baha', createdAt: '2026-09-01T09:00:00.000Z' },
      // Post-T2 live adjustment
      { id: 'a5', groupId: group.id, fundId: waterFundId, type: 'deduct', amount: 300, reason: 'Water maintenance', date: '2026-10-10', createdById: 'm1', createdByName: 'Ali', createdAt: '2026-10-10T09:00:00.000Z' },
    ];

    const expenses: Expense[] = [
      // Pre-T1 legacy NULL-fundId expense with 1/3 repeating split
      {
        id: 'e1', groupId: group.id, amount: 1000, description: 'Electricity 1/3 split',
        date: '2026-06-20', sharedMemberIds: ['m1', 'm2', 'm3'],
        paymentSource: 'group_fund', paidFromGroupFund: 1000, paidPersonally: 0,
        createdByMemberId: 'm1', createdByName: 'Ali', createdAt: '2026-06-20T12:00:00.000Z',
      },
      // Period T1..T2 multi-payer + fund split
      {
        id: 'e2', groupId: group.id, fundId: waterFundId, amount: 2000, description: 'Water dispenser + filter',
        date: '2026-08-25', sharedMemberIds: ['m1', 'm2', 'm3'],
        paymentSource: 'split_group_personal', paidFromGroupFund: 1200, paidPersonally: 800,
        personalPayerId: 'm2', personalPayerName: 'Baha',
        personalAllocations: [
          { memberId: 'm2', memberName: 'Baha', amount: 500 },
          { memberId: 'm3', memberName: 'Zaid', amount: 300 },
        ],
        createdByMemberId: 'm1', createdByName: 'Ali', createdAt: '2026-08-25T12:00:00.000Z',
      },
      // Post-T2 live expense
      {
        id: 'e3', groupId: group.id, fundId: primaryId, amount: 1500, description: 'Post-T2 groceries',
        date: '2026-10-18', sharedMemberIds: ['m1', 'm2', 'm3'],
        paymentSource: 'personal', paidFromGroupFund: 0, paidPersonally: 1500,
        personalPayerId: 'm1', personalPayerName: 'Ali',
        createdByMemberId: 'm1', createdByName: 'Ali', createdAt: '2026-10-18T12:00:00.000Z',
      },
    ];

    const loans: PersonalLoan[] = [
      // Closed loan with pre-T1 repayment -> archived at T1
      {
        id: 'l-closed-t1', groupId: group.id, borrowerId: 'm2', borrowerName: 'Baha',
        lenderId: 'm1', lenderName: 'Ali', originalAmount: 600, remainingAmount: 0,
        writtenOffAmount: 0, status: 'settled', description: 'Book loan', date: '2026-06-01',
        repayments: [
          { id: 'r1', loanId: 'l-closed-t1', amount: 600, date: '2026-07-10', status: 'confirmed', remainingAfter: 0, submittedById: 'm2' },
        ],
      },
      // Closed loan dated pre-T1 BUT final repayment is in T1..T2 -> MUST stay live at T1, archived at T2
      {
        id: 'l-closed-t2', groupId: group.id, borrowerId: 'm3', borrowerName: 'Zaid',
        lenderId: 'm1', lenderName: 'Ali', originalAmount: 500, remainingAmount: 0,
        writtenOffAmount: 0, status: 'settled', description: 'Lab fee loan', date: '2026-07-01',
        repayments: [
          { id: 'r2', loanId: 'l-closed-t2', amount: 500, date: '2026-08-15', status: 'confirmed', remainingAfter: 0, submittedById: 'm3' },
        ],
      },
      // Active loan dated pre-T1 with pending repayment -> MUST remain live at both T1 and T2
      {
        id: 'l-active', groupId: group.id, borrowerId: 'm3', borrowerName: 'Zaid',
        lenderId: 'm2', lenderName: 'Baha', originalAmount: 900, remainingAmount: 400,
        writtenOffAmount: 0, status: 'partially_repaid', description: 'Laptop repair', date: '2026-06-12',
        repayments: [
          { id: 'r3', loanId: 'l-active', amount: 500, date: '2026-07-20', status: 'confirmed', remainingAfter: 400, submittedById: 'm3' },
          { id: 'r4', loanId: 'l-active', amount: 400, date: '2026-09-25', status: 'pending', remainingAfter: 400, submittedById: 'm3' },
        ],
      },
    ];

    const settlements: SettlementTransfer[] = [
      { id: 's1', groupId: group.id, fromMemberId: 'm3', toMemberId: 'm1', amount: 250, date: '2026-07-25', timestamp: Date.parse('2026-07-25T10:00:00.000Z') },
      { id: 's2', groupId: group.id, fromMemberId: 'm3', toMemberId: 'm2', amount: 150, date: '2026-09-12', timestamp: Date.parse('2026-09-12T10:00:00.000Z') },
    ];

    const baselineSummary = calculateGroupFinancialSummary(group, contributions, expenses, loans, settlements, fundAdjustments);
    const baselineFunds = calculateGroupFundBreakdowns(group, [primaryFund, waterFund], contributions, expenses, fundAdjustments);
    const baselineLoans = calculateGroupLoanSummary(group, loans);

    // Simulate Migration 026 archive step deterministically
    const activeMemberIds = new Set(members.map((m) => m.id));
    const runArchiveStep = (
      state: {
        contributions: Contribution[];
        fundAdjustments: FundAdjustment[];
        expenses: Expense[];
        loans: PersonalLoan[];
        settlements: SettlementTransfer[];
        snapshots: FinancialArchiveSnapshots;
      },
      cutoff: string
    ) => {
      const round2 = (n: number) => Math.round(n * 100) / 100;
      const round8 = (n: number) => Math.round(n * 1e8) / 1e8;

      const archContribs = state.contributions.filter(
        (c) => !activeMemberIds.has(c.memberId) && (c.confirmedAt || '2026-05-01').slice(0, 10) <= cutoff
      );
      const liveContribs = state.contributions.filter((c) => !archContribs.includes(c));

      const archAdjs = state.fundAdjustments.filter((a) => a.date <= cutoff);
      const liveAdjs = state.fundAdjustments.filter((a) => a.date > cutoff);

      const archExps = state.expenses.filter((e) => e.date <= cutoff);
      const liveExps = state.expenses.filter((e) => e.date > cutoff);

      const isClosedEligibleLoan = (l: PersonalLoan) =>
        (l.status === 'settled' || l.status === 'written_off') &&
        (l.remainingAmount || 0) === 0 &&
        l.date <= cutoff &&
        !(l.repayments || []).some((r) => r.status === 'pending' || r.date > cutoff);
      const archLoans = state.loans.filter(isClosedEligibleLoan);
      const liveLoans = state.loans.filter((l) => !isClosedEligibleLoan(l));

      const archSettlements = state.settlements.filter((s) => s.date <= cutoff);
      const liveSettlements = state.settlements.filter((s) => s.date > cutoff);

      const prevLedger = state.snapshots.groupLedgerSnapshots?.[0];
      const nextGroupLedger = {
        groupId: group.id,
        archivedThroughDate: cutoff,
        openingFormerMemberContributions: round2((prevLedger?.openingFormerMemberContributions || 0) + archContribs.reduce((s, c) => s + c.confirmedAmount, 0)),
        openingFundAdded: round2((prevLedger?.openingFundAdded || 0) + archAdjs.filter((a) => a.type === 'add').reduce((s, a) => s + a.amount, 0)),
        openingFundDeducted: round2((prevLedger?.openingFundDeducted || 0) + archAdjs.filter((a) => a.type === 'deduct').reduce((s, a) => s + a.amount, 0)),
        openingFundReturned: round2((prevLedger?.openingFundReturned || 0) + archAdjs.filter((a) => a.type === 'return').reduce((s, a) => s + a.amount, 0)),
        openingTotalExpenses: round2((prevLedger?.openingTotalExpenses || 0) + archExps.reduce((s, e) => s + e.amount, 0)),
        openingPaidFromFund: round2((prevLedger?.openingPaidFromFund || 0) + archExps.reduce((s, e) => s + e.paidFromGroupFund, 0)),
        openingTotalPaidPersonally: round2(
          (prevLedger?.openingTotalPaidPersonally || 0) +
            archExps.reduce((s, e) => s + (e.personalAllocations?.length ? e.personalAllocations.reduce((x, p) => x + p.amount, 0) : e.paidPersonally), 0)
        ),
        openingLoanTotalIssued: round2((prevLedger?.openingLoanTotalIssued || 0) + archLoans.reduce((s, l) => s + l.originalAmount, 0)),
        openingLoanTotalRepaid: round2((prevLedger?.openingLoanTotalRepaid || 0) + archLoans.reduce((s, l) => s + l.originalAmount, 0)),
        openingLoanTotalWrittenOffDebt: round2((prevLedger?.openingLoanTotalWrittenOffDebt || 0) + archLoans.filter((l) => l.status === 'written_off').reduce((s, l) => s + (l.writtenOffAmount || 0), 0)),
        openingLoanSettledCount: (prevLedger?.openingLoanSettledCount || 0) + archLoans.filter((l) => l.status === 'settled').length,
        openingLoanWrittenOffCount: (prevLedger?.openingLoanWrittenOffCount || 0) + archLoans.filter((l) => l.status === 'written_off').length,
      };

      const fundMap = new Map(
        (state.snapshots.groupFundSnapshots || []).map((f) => [f.fundId, { ...f }])
      );
      const ensureFund = (fid: string) => {
        if (!fundMap.has(fid)) {
          fundMap.set(fid, {
            groupId: group.id,
            fundId: fid,
            archivedThroughDate: cutoff,
            openingAdded: 0,
            openingMemberAdded: 0,
            openingMemberDeducted: 0,
            openingDeducted: 0,
            openingReturned: 0,
            openingSpent: 0,
          });
        }
        const entry = fundMap.get(fid)!;
        entry.archivedThroughDate = cutoff;
        return entry;
      };
      for (const a of archAdjs) {
        const entry = ensureFund(a.fundId || primaryId);
        if (a.type === 'add') entry.openingAdded = round2(entry.openingAdded + a.amount);
        if (a.type === 'member_add') entry.openingMemberAdded = round2(entry.openingMemberAdded + a.amount);
        if (a.type === 'member_deduct') entry.openingMemberDeducted = round2(entry.openingMemberDeducted + a.amount);
        if (a.type === 'deduct') entry.openingDeducted = round2(entry.openingDeducted + a.amount);
        if (a.type === 'return') entry.openingReturned = round2(entry.openingReturned + a.amount);
      }
      for (const e of archExps) {
        if (e.paidFromGroupFund > 0) {
          const entry = ensureFund(e.fundId || primaryId);
          entry.openingSpent = round2(entry.openingSpent + e.paidFromGroupFund);
        }
      }

      const mfMap = new Map(
        (state.snapshots.memberFundSnapshots || []).map((mf) => [`${mf.fundId}::${mf.memberId}`, { ...mf }])
      );
      for (const a of archAdjs) {
        if ((a.type === 'member_add' || a.type === 'member_deduct') && a.targetMemberId) {
          const fid = a.fundId || primaryId;
          const k = `${fid}::${a.targetMemberId}`;
          if (!mfMap.has(k)) {
            mfMap.set(k, {
              groupId: group.id,
              fundId: fid,
              memberId: a.targetMemberId,
              archivedThroughDate: cutoff,
              openingMemberAdded: 0,
              openingMemberDeducted: 0,
            });
          }
          const entry = mfMap.get(k)!;
          entry.archivedThroughDate = cutoff;
          if (a.type === 'member_add') entry.openingMemberAdded = round2(entry.openingMemberAdded + a.amount);
          else entry.openingMemberDeducted = round2(entry.openingMemberDeducted + a.amount);
        }
      }

      const mlMap = new Map(
        (state.snapshots.memberLedgerSnapshots || []).map((ml) => [ml.memberId, { ...ml }])
      );
      const ensureMember = (mid: string) => {
        if (!mlMap.has(mid)) {
          mlMap.set(mid, {
            groupId: group.id,
            memberId: mid,
            archivedThroughDate: cutoff,
            openingPersonalPayments: 0,
            openingFairShare: 0,
            openingFundReturnsReceived: 0,
            openingLentOriginal: 0,
            openingLentRepaid: 0,
            openingLentWrittenOff: 0,
            openingBorrowedOriginal: 0,
            openingBorrowedRepaid: 0,
            openingBorrowedWrittenOff: 0,
          });
        }
        const entry = mlMap.get(mid)!;
        entry.archivedThroughDate = cutoff;
        return entry;
      };
      for (const e of archExps) {
        if (e.personalAllocations?.length) {
          for (const alloc of e.personalAllocations) {
            if (alloc.amount > 0) {
              const entry = ensureMember(alloc.memberId);
              entry.openingPersonalPayments = round2(entry.openingPersonalPayments + alloc.amount);
            }
          }
        } else if (e.personalPayerId && e.paidPersonally > 0) {
          const entry = ensureMember(e.personalPayerId);
          entry.openingPersonalPayments = round2(entry.openingPersonalPayments + e.paidPersonally);
        }
        const n = e.sharedMemberIds.length;
        if (n > 0) {
          for (const sid of new Set(e.sharedMemberIds)) {
            const entry = ensureMember(sid);
            entry.openingFairShare = round8(entry.openingFairShare + e.amount / n);
          }
        }
      }
      for (const a of archAdjs) {
        if (a.type === 'return' && a.recipientId) {
          const entry = ensureMember(a.recipientId);
          entry.openingFundReturnsReceived = round2(entry.openingFundReturnsReceived + a.amount);
        }
      }
      for (const l of archLoans) {
        const lender = ensureMember(l.lenderId);
        lender.openingLentOriginal = round2(lender.openingLentOriginal + l.originalAmount);
        lender.openingLentRepaid = round2(lender.openingLentRepaid + l.originalAmount);
        const borrower = ensureMember(l.borrowerId);
        borrower.openingBorrowedOriginal = round2(borrower.openingBorrowedOriginal + l.originalAmount);
        borrower.openingBorrowedRepaid = round2(borrower.openingBorrowedRepaid + l.originalAmount);
      }

      const spMap = new Map(
        (state.snapshots.settlementPairSnapshots || []).map((sp) => [`${sp.fromMemberId}->${sp.toMemberId}`, { ...sp }])
      );
      for (const s of archSettlements) {
        const k = `${s.fromMemberId}->${s.toMemberId}`;
        if (!spMap.has(k)) {
          spMap.set(k, {
            groupId: group.id,
            fromMemberId: s.fromMemberId,
            toMemberId: s.toMemberId,
            archivedThroughDate: cutoff,
            openingAmount: 0,
          });
        }
        const entry = spMap.get(k)!;
        entry.archivedThroughDate = cutoff;
        entry.openingAmount = round2(entry.openingAmount + s.amount);
      }

      return {
        contributions: liveContribs,
        fundAdjustments: liveAdjs,
        expenses: liveExps,
        loans: liveLoans,
        settlements: liveSettlements,
        snapshots: {
          groupLedgerSnapshots: [nextGroupLedger],
          groupFundSnapshots: Array.from(fundMap.values()),
          memberFundSnapshots: Array.from(mfMap.values()),
          memberLedgerSnapshots: Array.from(mlMap.values()),
          settlementPairSnapshots: Array.from(spMap.values()),
        } as FinancialArchiveSnapshots,
      };
    };

    // Archive Run 1 (cutoff T1)
    const afterT1 = runArchiveStep(
      { contributions, fundAdjustments, expenses, loans, settlements, snapshots: {} },
      t1
    );
    // Active members keep live contributions; departed contribution folded without double-counting
    assert.equal(afterT1.contributions.length, 3);
    assert.equal(afterT1.snapshots.groupLedgerSnapshots?.[0].openingFormerMemberContributions, 3500);
    // l-closed-t2 (repayment after T1) and l-active (pending repayment) MUST remain live at T1
    assert.deepEqual(afterT1.loans.map((l) => l.id), ['l-closed-t2', 'l-active']);
    // fundId: undefined pre-T1 records MUST have folded into primaryId
    const primarySnapT1 = afterT1.snapshots.groupFundSnapshots?.find((f) => f.fundId === primaryId);
    assert.equal(primarySnapT1?.openingAdded, 1500);
    assert.equal(primarySnapT1?.openingSpent, 1000);

    const groupAtT1: Group = { ...group, archivedThroughDate: t1 };
    assert.deepEqual(
      calculateGroupFinancialSummary(groupAtT1, afterT1.contributions, afterT1.expenses, afterT1.loans, afterT1.settlements, afterT1.fundAdjustments, [], afterT1.snapshots),
      baselineSummary
    );
    assert.deepEqual(
      calculateGroupFundBreakdowns(groupAtT1, [primaryFund, waterFund], afterT1.contributions, afterT1.expenses, afterT1.fundAdjustments, afterT1.snapshots),
      baselineFunds
    );
    assert.deepEqual(
      calculateGroupLoanSummary(groupAtT1, afterT1.loans, afterT1.snapshots),
      baselineLoans
    );

    // Archive Run 2 (incremental cutoff T2 > T1)
    const afterT2 = runArchiveStep(afterT1, t2);
    // l-closed-t2 is now archived cleanly while l-active + its pending repayment remain live
    assert.deepEqual(afterT2.loans.map((l) => l.id), ['l-active']);
    assert.equal(afterT2.snapshots.groupLedgerSnapshots?.[0].openingFormerMemberContributions, 3500);

    const groupAtT2: Group = { ...group, archivedThroughDate: t2 };
    const summaryAtT2 = calculateGroupFinancialSummary(groupAtT2, afterT2.contributions, afterT2.expenses, afterT2.loans, afterT2.settlements, afterT2.fundAdjustments, [], afterT2.snapshots);
    const fundsAtT2 = calculateGroupFundBreakdowns(groupAtT2, [primaryFund, waterFund], afterT2.contributions, afterT2.expenses, afterT2.fundAdjustments, afterT2.snapshots);
    const loansAtT2 = calculateGroupLoanSummary(groupAtT2, afterT2.loans, afterT2.snapshots);

    assert.deepEqual(summaryAtT2, baselineSummary);
    assert.deepEqual(fundsAtT2, baselineFunds);
    assert.deepEqual(loansAtT2, baselineLoans);
    assert.equal(fundsAtT2.byFundId[waterFundId].memberNetContributions.m1, 2800);

    // Lifecycle effective_last_activity protection simulation:
    // An archived group whose last archived meaningful activity happened 20 days ago stays protected
    // from the 3-month deletion rule even when live pre-cutoff records were deleted.
    const computeEffectiveLastActivity = (opts: {
      createdAt: string;
      archivedThroughDate?: string;
      archivedMeaningfulActivityAt?: string;
      lastActivityAt?: string;
      liveMeaningfulTimestamps: string[];
    }): number => {
      const createdMs = Date.parse(opts.createdAt);
      let maxMs = createdMs;
      if (opts.archivedMeaningfulActivityAt) {
        maxMs = Math.max(maxMs, Date.parse(opts.archivedMeaningfulActivityAt));
      } else if (opts.archivedThroughDate) {
        const capEndUtc = Date.parse(`${opts.archivedThroughDate}T23:59:59.999Z`);
        const lastActMs = opts.lastActivityAt ? Date.parse(opts.lastActivityAt) : createdMs;
        maxMs = Math.max(maxMs, Math.min(lastActMs, capEndUtc));
      }
      for (const ts of opts.liveMeaningfulTimestamps) {
        maxMs = Math.max(maxMs, Date.parse(ts));
      }
      return maxMs;
    };

    const threeMonthCutoffMs = Date.parse('2026-08-27T00:00:00.000Z');
    const protectedEffectiveMs = computeEffectiveLastActivity({
      createdAt: '2026-01-01T00:00:00.000Z',
      archivedThroughDate: '2026-05-01',
      archivedMeaningfulActivityAt: '2026-11-05T12:00:00.000Z',
      liveMeaningfulTimestamps: [],
    });
    assert.ok(protectedEffectiveMs > threeMonthCutoffMs);

    const genuinelyInactiveMs = computeEffectiveLastActivity({
      createdAt: '2026-01-01T00:00:00.000Z',
      archivedThroughDate: '2026-05-01',
      archivedMeaningfulActivityAt: '2026-05-01T12:00:00.000Z',
      liveMeaningfulTimestamps: [],
    });
    assert.ok(genuinelyInactiveMs <= threeMonthCutoffMs);

    // Verify Migration 026 contract markers on disk
    const sql026 = fs.readFileSync(
      path.resolve(process.cwd(), 'supabase/migrations/026_financial_archive_execution.sql'),
      'utf8'
    );
    assert.ok(sql026.includes('public.process_roomsplit_financial_archive('));
    assert.ok(sql026.includes('pg_catalog.pg_advisory_xact_lock(70072026)'));
    assert.ok(sql026.includes('v_has_exact_name_collision'));
    assert.ok(sql026.includes('__RS_NAME_'));
    assert.ok(sql026.includes('departed_member_write_offs'));
  });

  await test('Task 19: Safe manual member departure, open-loan/pending-repayment blocking, write-off isolation, archive cutoff & rejoin isolation', async () => {
    const todayIso = '2026-11-30';

    type SimMember = { userId: string; displayName: string; role: 'main_admin' | 'co_admin' | 'member' };
    type SimContrib = {
      id: string;
      groupId: string;
      memberId: string;
      memberName: string;
      expectedAmount: number;
      confirmedAmount: number;
      status: 'pending' | 'partially_paid' | 'fully_paid';
      confirmedByAdminId?: string;
      confirmedByAdminName?: string;
      confirmedAt?: string;
    };
    type SimFundReq = {
      id: string;
      groupId: string;
      memberId: string;
      memberName: string;
      amount: number;
      status: 'pending' | 'approved' | 'rejected';
      requestDate: string;
      reviewedByAdminId?: string;
      reviewedByAdminName?: string;
    };
    type SimFund = {
      id: string;
      groupId: string;
      name: string;
      isPrimary: boolean;
      contributionMode: 'equal' | 'custom' | 'flexible';
      expectedContributionPerMember: number;
      memberTargets: Record<string, number>;
      createdById?: string;
      createdByName?: string;
      updatedById?: string;
      updatedByName?: string;
    };
    type SimFundAdj = {
      id: string;
      groupId: string;
      fundId: string;
      type: 'add' | 'deduct' | 'return' | 'member_add' | 'member_deduct';
      amount: number;
      date: string;
      createdById: string;
      createdByName: string;
      recipientId?: string;
      recipientName?: string;
      targetMemberId?: string;
      targetMemberName?: string;
    };
    type SimLoan = {
      id: string;
      groupId: string;
      borrowerId: string;
      borrowerName: string;
      lenderId: string;
      lenderName: string;
      originalAmount: number;
      remainingAmount: number;
      writtenOffAmount: number;
      description: string;
      date: string;
      status: 'active' | 'partially_repaid' | 'settled' | 'written_off';
    };
    type SimRepayment = {
      id: string;
      loanId: string;
      groupId: string;
      amount: number;
      date: string;
      status: 'pending' | 'confirmed' | 'rejected';
      submittedById?: string;
      confirmedById?: string;
      reviewedById?: string;
    };
    type SimActivity = {
      id: string;
      groupId: string;
      title: string;
      description: string;
      actorName: string;
      targetName?: string;
      date: string;
    };

    let uuidSeq = 1;
    const nextFormerId = () => `00000000-0000-4000-8000-${String(uuidSeq++).padStart(12, '0')}`;

    const createEnv = (opts?: { isArchived?: boolean; archivedThroughDate?: string }) => ({
      group: {
        id: 'g-dep',
        name: 'Room Departure Test',
        code: 'RS-DEP1',
        currency: 'IQD' as const,
        initialFund: 0,
        expectedContributionPerMember: 10000,
        mainAdminId: 'u_admin',
        isArchived: opts?.isArchived ?? false,
        archivedThroughDate: opts?.archivedThroughDate,
      },
      members: [
        { userId: 'u_admin', displayName: 'Ameer', role: 'main_admin' },
        { userId: 'u_coadmin', displayName: 'Bilal', role: 'co_admin' },
        { userId: 'u_zara', displayName: 'Zara', role: 'member' },
        { userId: 'u_omar', displayName: 'Omar', role: 'member' },
      ] as SimMember[],
      contributions: [] as SimContrib[],
      fundRequests: [] as SimFundReq[],
      groupFunds: [
        {
          id: 'fund-primary',
          groupId: 'g-dep',
          name: 'Main Group Fund',
          isPrimary: true,
          contributionMode: 'custom',
          expectedContributionPerMember: 10000,
          memberTargets: { u_admin: 10000, u_coadmin: 10000, u_zara: 12000, u_omar: 10000 },
          createdById: 'u_admin',
          createdByName: 'Ameer',
        },
      ] as SimFund[],
      fundAdjustments: [] as SimFundAdj[],
      expenses: [] as Expense[],
      loans: [] as SimLoan[],
      repayments: [] as SimRepayment[],
      settlements: [] as SettlementTransfer[],
      activities: [
        {
          id: 'act-hist-1',
          groupId: 'g-dep',
          title: 'Confirmed Contribution',
          description: 'Ameer confirmed 10,000 from Zara',
          actorName: 'Ameer',
          targetName: 'Zara',
          date: '2026-11-10',
        },
        {
          id: 'act-hist-2',
          groupId: 'g-dep',
          title: 'Expense Added',
          description: 'Zara added Utilities',
          actorName: 'Zara',
          date: '2026-11-12',
        },
      ] as SimActivity[],
      writeOffs: [] as DepartedMemberWriteOff[],
      memberLedgerSnaps: [] as MemberLedgerOpeningSnapshot[],
      memberFundSnaps: [] as MemberFundOpeningSnapshot[],
      pairSnaps: [] as MemberSettlementPairOpeningSnapshot[],
    });

    type Env = ReturnType<typeof createEnv>;

    const groupHasUnrotatedFinancialHistory = (env: Env, uid: string): boolean =>
      env.members.some((m) => m.userId === uid) ||
      env.contributions.some((c) => c.memberId === uid) ||
      env.fundRequests.some((r) => r.memberId === uid) ||
      env.fundAdjustments.some((a) => a.recipientId === uid || a.targetMemberId === uid) ||
      env.loans.some((l) => l.borrowerId === uid || l.lenderId === uid) ||
      env.settlements.some((s) => s.fromMemberId === uid || s.toMemberId === uid) ||
      env.expenses.some(
        (e) =>
          e.sharedMemberIds.includes(uid) ||
          e.personalPayerId === uid ||
          e.purchaserId === uid ||
          Boolean(e.personalAllocations?.some((a) => a.memberId === uid))
      ) ||
      env.groupFunds.some((f) => Object.prototype.hasOwnProperty.call(f.memberTargets, uid)) ||
      env.writeOffs.some((w) => w.formerMemberId === uid || w.affectedMemberId === uid) ||
      env.memberLedgerSnaps.some((s) => s.memberId === uid) ||
      env.memberFundSnaps.some((s) => s.memberId === uid) ||
      env.pairSnaps.some((s) => s.fromMemberId === uid || s.toMemberId === uid);

    const simulateManualDeparture = (
      env: Env,
      actorUid: string,
      targetUid: string,
      mode: 'leave' | 'remove',
      asOfDate: string = todayIso
    ): { success: boolean; message: string; formerMemberId?: string } => {
      const actor = env.members.find((m) => m.userId === actorUid);
      const target = env.members.find((m) => m.userId === targetUid);
      if (!actor || !target) return { success: false, message: 'Member not found.' };
      if (mode === 'leave' && actorUid !== targetUid) return { success: false, message: 'Invalid caller.' };
      if (mode === 'remove' && actorUid === targetUid) return { success: false, message: 'Use Leave.' };
      if (targetUid === env.group.mainAdminId || target.role === 'main_admin') {
        return { success: false, message: 'Main Admin cannot depart.' };
      }
      if (mode === 'remove') {
        if (actor.role === 'co_admin' && target.role !== 'member') {
          return { success: false, message: 'Co-Admins can only remove ordinary members.' };
        }
        if (actor.role === 'member') {
          return { success: false, message: 'Permission denied.' };
        }
      }
      if (env.group.isArchived) {
        return { success: false, message: 'This room is archived and membership cannot be changed.' };
      }
      if (env.group.archivedThroughDate && asOfDate <= env.group.archivedThroughDate) {
        return { success: false, message: 'Archive cutoff includes today.' };
      }
      if (
        env.loans.some(
          (l) =>
            (l.borrowerId === targetUid || l.lenderId === targetUid) &&
            (l.status !== 'settled' && l.status !== 'written_off' || l.remainingAmount > 0)
        )
      ) {
        return { success: false, message: 'Open personal loan blocks departure.' };
      }
      if (
        env.repayments.some((r) => {
          if (r.status !== 'pending') return false;
          const loan = env.loans.find((l) => l.id === r.loanId);
          return (
            r.submittedById === targetUid ||
            r.confirmedById === targetUid ||
            r.reviewedById === targetUid ||
            loan?.borrowerId === targetUid ||
            loan?.lenderId === targetUid
          );
        })
      ) {
        return { success: false, message: 'Pending loan repayment blocks departure.' };
      }

      const formerId = nextFormerId();

      const contribSum = env.contributions
        .filter((c) => c.memberId === targetUid)
        .reduce((s, c) => s + c.confirmedAmount, 0);
      const returnsSum =
        env.fundAdjustments
          .filter((a) => a.type === 'return' && a.recipientId === targetUid)
          .reduce((s, a) => s + a.amount, 0) +
        (env.memberLedgerSnaps.find((s) => s.memberId === targetUid)?.openingFundReturnsReceived || 0);
      const personalPaidSum =
        env.expenses.reduce((s, e) => {
          if (e.personalAllocations && e.personalAllocations.length > 0) {
            return (
              s +
              e.personalAllocations
                .filter((a) => a.memberId === targetUid)
                .reduce((ps, a) => ps + a.amount, 0)
            );
          }
          return s + (e.personalPayerId === targetUid ? e.paidPersonally : 0);
        }, 0) + (env.memberLedgerSnaps.find((s) => s.memberId === targetUid)?.openingPersonalPayments || 0);
      const fairShareSum =
        env.expenses.reduce(
          (s, e) => (e.sharedMemberIds.includes(targetUid) ? s + e.amount / e.sharedMemberIds.length : s),
          0
        ) + (env.memberLedgerSnaps.find((s) => s.memberId === targetUid)?.openingFairShare || 0);
      const sentSettle =
        env.settlements.filter((t) => t.fromMemberId === targetUid).reduce((s, t) => s + t.amount, 0) +
        env.pairSnaps.filter((p) => p.fromMemberId === targetUid).reduce((s, p) => s + p.openingAmount, 0);
      const recvSettle =
        env.settlements.filter((t) => t.toMemberId === targetUid).reduce((s, t) => s + t.amount, 0) +
        env.pairSnaps.filter((p) => p.toMemberId === targetUid).reduce((s, p) => s + p.openingAmount, 0);

      const round2 = (n: number) => Math.round(n * 100) / 100;
      const fundNet = round2(contribSum - returnsSum);
      const personalNet = personalPaidSum - fairShareSum + sentSettle - recvSettle;
      const netBalance = round2(fundNet + personalNet);
      const woType: DepartedWriteOffType =
        netBalance < -0.5 ? 'uncollectible_debt' : netBalance > 0.5 ? 'forfeited_credit' : 'settled_cleanly';

      if (
        Math.abs(netBalance) >= 0.5 ||
        contribSum > 0 ||
        returnsSum > 0 ||
        personalPaidSum > 0 ||
        fairShareSum > 0 ||
        sentSettle > 0 ||
        recvSettle > 0
      ) {
        env.writeOffs.push({
          id: `wo-${formerId}`,
          groupId: env.group.id,
          formerMemberId: formerId,
          displayName: 'Former Member',
          writeOffType: woType,
          netBalanceAtDeparture: netBalance,
          fundNetAtDeparture: fundNet,
          personalNetAtDeparture: round2(personalNet),
          loanWriteOffAmount: 0,
          departureReason: 'manual_removal',
          notes: 'Manual departure write-off',
          departedAt: asOfDate,
        });
      }

      // Rotate ONLY financial member references (NEVER modify amounts/dates/statuses, audit actor columns, or existing activities)
      env.fundRequests = env.fundRequests.filter((r) => !(r.memberId === targetUid && r.status === 'pending'));
      for (const r of env.fundRequests) {
        if (r.memberId === targetUid) {
          r.memberId = formerId;
          r.memberName = 'Former Member';
        }
      }
      for (const c of env.contributions) {
        if (c.memberId === targetUid) {
          c.memberId = formerId;
          c.memberName = 'Former Member';
        }
      }
      for (const a of env.fundAdjustments) {
        if (a.recipientId === targetUid) {
          a.recipientId = formerId;
          a.recipientName = 'Former Member';
        }
        if (a.targetMemberId === targetUid) {
          a.targetMemberId = formerId;
          a.targetMemberName = 'Former Member';
        }
      }
      for (const f of env.groupFunds) {
        delete f.memberTargets[targetUid];
      }
      for (const l of env.loans) {
        if (l.borrowerId === targetUid) {
          l.borrowerId = formerId;
          l.borrowerName = 'Former Member';
        }
        if (l.lenderId === targetUid) {
          l.lenderId = formerId;
          l.lenderName = 'Former Member';
        }
      }
      for (const w of env.writeOffs) {
        if (w.affectedMemberId === targetUid) {
          w.affectedMemberId = formerId;
          w.affectedMemberName = 'Former Member';
        }
      }
      for (const s of env.settlements) {
        if (s.fromMemberId === targetUid) s.fromMemberId = formerId;
        if (s.toMemberId === targetUid) s.toMemberId = formerId;
      }
      for (const e of env.expenses) {
        e.sharedMemberIds = e.sharedMemberIds.map((id) => (id === targetUid ? formerId : id));
        if (e.personalAllocations && e.personalAllocations.length > 0) {
          e.personalAllocations = e.personalAllocations.map((a) =>
            a.memberId === targetUid ? { ...a, memberId: formerId, memberName: 'Former Member' } : a
          );
          e.personalPayerId = e.personalAllocations[0].memberId;
          e.personalPayerName = e.personalAllocations.map((a) => a.memberName).join(', ');
        } else if (e.personalPayerId === targetUid) {
          e.personalPayerId = formerId;
          e.personalPayerName = 'Former Member';
        }
        if (e.purchaserId === targetUid) {
          e.purchaserId = formerId;
          e.purchaserName = 'Former Member';
        }
      }
      for (const snap of env.memberLedgerSnaps) {
        if (snap.memberId === targetUid) snap.memberId = formerId;
      }
      for (const snap of env.memberFundSnaps) {
        if (snap.memberId === targetUid) snap.memberId = formerId;
      }
      for (const snap of env.pairSnaps) {
        if (snap.fromMemberId === targetUid) snap.fromMemberId = formerId;
        if (snap.toMemberId === targetUid) snap.toMemberId = formerId;
      }

      env.members = env.members.filter((m) => m.userId !== targetUid);
      env.activities.unshift({
        id: `act-${formerId}`,
        groupId: env.group.id,
        title: mode === 'leave' ? 'Member Left Group' : 'Member Removed',
        description:
          mode === 'leave'
            ? `${target.displayName} left the group`
            : `${target.displayName} was removed by ${actor.displayName}`,
        actorName: actor.displayName,
        targetName: mode === 'remove' ? target.displayName : undefined,
        date: asOfDate,
      });

      return { success: true, message: 'Done', formerMemberId: formerId };
    };

    // 1. Open loan & pending repayment blocking (including pending repayment on already-settled loan)
    {
      const env = createEnv();
      env.loans.push({
        id: 'loan-open',
        groupId: env.group.id,
        borrowerId: 'u_zara',
        borrowerName: 'Zara',
        lenderId: 'u_admin',
        lenderName: 'Ameer',
        originalAmount: 5000,
        remainingAmount: 2000,
        writtenOffAmount: 0,
        description: 'Textbooks',
        date: '2026-11-20',
        status: 'partially_repaid',
      });
      assert.equal(simulateManualDeparture(env, 'u_zara', 'u_zara', 'leave').success, false);
      assert.equal(simulateManualDeparture(env, 'u_admin', 'u_zara', 'remove').success, false);
      assert.equal(simulateManualDeparture(env, 'u_admin', 'u_omar', 'remove').success, true);

      // Settle loan, then add a pending repayment on that ALREADY-SETTLED loan -> MUST STILL BLOCK & remain pending
      env.loans[0].status = 'settled';
      env.loans[0].remainingAmount = 0;
      env.repayments.push({
        id: 'rep-pending-settled',
        loanId: 'loan-open',
        groupId: env.group.id,
        amount: 500,
        date: '2026-11-25',
        status: 'pending',
        submittedById: 'u_zara',
      });
      assert.equal(simulateManualDeparture(env, 'u_zara', 'u_zara', 'leave').success, false);
      assert.equal(simulateManualDeparture(env, 'u_admin', 'u_zara', 'remove').success, false);
      assert.equal(env.repayments[0].status, 'pending');
    }

    // 2. Write-off accuracy, identity isolation, audit actor preservation, fund targets, fund requests, unchanged activity logs & rejoin isolation
    {
      const env = createEnv();
      env.contributions.push(
        { id: 'c-admin', groupId: 'g-dep', memberId: 'u_admin', memberName: 'Ameer', expectedAmount: 10000, confirmedAmount: 10000, status: 'fully_paid' },
        { id: 'c-co', groupId: 'g-dep', memberId: 'u_coadmin', memberName: 'Bilal', expectedAmount: 10000, confirmedAmount: 10000, status: 'fully_paid', confirmedByAdminId: 'u_zara', confirmedByAdminName: 'Zara' },
        { id: 'c-zara', groupId: 'g-dep', memberId: 'u_zara', memberName: 'Zara', expectedAmount: 12000, confirmedAmount: 2000, status: 'partially_paid', confirmedByAdminId: 'u_coadmin', confirmedByAdminName: 'Bilal', confirmedAt: '2026-11-10T10:00:00Z' },
        { id: 'c-omar', groupId: 'g-dep', memberId: 'u_omar', memberName: 'Omar', expectedAmount: 10000, confirmedAmount: 10000, status: 'fully_paid' }
      );
      env.fundRequests.push(
        { id: 'fr-z-pend', groupId: 'g-dep', memberId: 'u_zara', memberName: 'Zara', amount: 3000, status: 'pending', requestDate: '2026-11-21' },
        { id: 'fr-z-app', groupId: 'g-dep', memberId: 'u_zara', memberName: 'Zara', amount: 2000, status: 'approved', requestDate: '2026-11-10', reviewedByAdminId: 'u_coadmin', reviewedByAdminName: 'Bilal' },
        { id: 'fr-o-app', groupId: 'g-dep', memberId: 'u_omar', memberName: 'Omar', amount: 10000, status: 'approved', requestDate: '2026-11-10', reviewedByAdminId: 'u_coadmin', reviewedByAdminName: 'Bilal' }
      );
      env.groupFunds.push({
        id: 'fund-extra',
        groupId: 'g-dep',
        name: 'Snacks Fund',
        isPrimary: false,
        contributionMode: 'equal',
        expectedContributionPerMember: 1000,
        memberTargets: { u_coadmin: 1000, u_zara: 1000 },
        createdById: 'u_coadmin',
        createdByName: 'Bilal',
        updatedById: 'u_zara',
        updatedByName: 'Zara',
      });
      env.fundAdjustments.push({
        id: 'fa-co-add',
        groupId: 'g-dep',
        fundId: 'fund-primary',
        type: 'add',
        amount: 0,
        date: '2026-11-11',
        createdById: 'u_coadmin',
        createdByName: 'Bilal',
      });
      env.loans.push({
        id: 'loan-settled',
        groupId: 'g-dep',
        borrowerId: 'u_omar',
        borrowerName: 'Omar',
        lenderId: 'u_coadmin',
        lenderName: 'Bilal',
        originalAmount: 1000,
        remainingAmount: 0,
        writtenOffAmount: 0,
        description: 'Bus fare',
        date: '2026-11-08',
        status: 'settled',
      });
      env.repayments.push({
        id: 'rep-settled',
        loanId: 'loan-settled',
        groupId: 'g-dep',
        amount: 1000,
        date: '2026-11-09',
        status: 'confirmed',
        submittedById: 'u_omar',
        confirmedById: 'u_coadmin',
        reviewedById: 'u_coadmin',
      });
      // Expense: 12,000 paid from fund shared by [u_admin, u_coadmin, u_zara, u_omar] => 3,000 share each; Zara net = 2,000 - 3,000 = -1,000 (uncollectible_debt)
      // Plus Expense 2: 4,000 paid personally by Zara shared by [u_admin, u_omar] => Zara personal +4,000 => Zara net = -1,000 + 4,000 = +3,000 (forfeited_credit)
      env.expenses.push(
        {
          id: 'e1',
          groupId: 'g-dep',
          fundId: 'fund-primary',
          amount: 12000,
          description: 'Group groceries',
          date: '2026-11-12',
          sharedMemberIds: ['u_admin', 'u_coadmin', 'u_zara', 'u_omar'],
          paymentSource: 'group_fund',
          paidFromGroupFund: 12000,
          paidPersonally: 0,
          purchaserId: 'u_zara',
          purchaserName: 'Zara',
          createdByMemberId: 'u_zara',
          createdByName: 'Zara',
          createdAt: '2026-11-12T10:00:00Z',
        },
        {
          id: 'e2',
          groupId: 'g-dep',
          amount: 4000,
          description: 'Utilities',
          date: '2026-11-12',
          sharedMemberIds: ['u_admin', 'u_omar'],
          paymentSource: 'personal',
          paidFromGroupFund: 0,
          paidPersonally: 4000,
          personalPayerId: 'u_zara',
          personalPayerName: 'Zara',
          personalAllocations: [{ memberId: 'u_zara', memberName: 'Zara', amount: 4000 }],
          createdByMemberId: 'u_zara',
          createdByName: 'Zara',
          createdAt: '2026-11-12T12:00:00Z',
        }
      );

      const depZara = simulateManualDeparture(env, 'u_zara', 'u_zara', 'leave');
      assert.equal(depZara.success, true);
      const formerZara = depZara.formerMemberId!;
      assert.ok(formerZara !== 'u_zara');

      // Write-off recorded for +3,000 forfeited_credit with manual_removal
      assert.equal(env.writeOffs.length, 1);
      assert.equal(env.writeOffs[0].formerMemberId, formerZara);
      assert.equal(env.writeOffs[0].displayName, 'Former Member');
      assert.equal(env.writeOffs[0].writeOffType, 'forfeited_credit');
      assert.equal(env.writeOffs[0].netBalanceAtDeparture, 3000);
      assert.equal(env.writeOffs[0].departureReason, 'manual_removal');

      // Pending request deleted; reviewed request rotated ONLY for member_id/member_name while reviewer audit stays unchanged
      assert.equal(env.fundRequests.some((r) => r.id === 'fr-z-pend'), false);
      const revZara = env.fundRequests.find((r) => r.id === 'fr-z-app')!;
      assert.equal(revZara.memberId, formerZara);
      assert.equal(revZara.memberName, 'Former Member');
      assert.equal(revZara.amount, 2000);
      assert.equal(revZara.reviewedByAdminId, 'u_coadmin');
      assert.equal(revZara.reviewedByAdminName, 'Bilal');

      // Audit actor columns for Zara remain UNCHANGED across contributions, group_funds, and expenses
      assert.equal(env.contributions.find((c) => c.id === 'c-co')?.confirmedByAdminId, 'u_zara');
      assert.equal(env.contributions.find((c) => c.id === 'c-co')?.confirmedByAdminName, 'Zara');
      assert.equal(env.groupFunds.find((f) => f.id === 'fund-extra')?.updatedById, 'u_zara');
      assert.equal(env.groupFunds.find((f) => f.id === 'fund-extra')?.updatedByName, 'Zara');
      assert.equal(env.expenses.find((e) => e.id === 'e1')?.createdByMemberId, 'u_zara');
      assert.equal(env.expenses.find((e) => e.id === 'e1')?.createdByName, 'Zara');
      assert.equal(env.expenses.find((e) => e.id === 'e1')?.purchaserId, formerZara);
      assert.equal(env.expenses.find((e) => e.id === 'e1')?.purchaserName, 'Former Member');

      // member_targets key removed ONLY for Zara
      assert.equal(Object.prototype.hasOwnProperty.call(env.groupFunds[0].memberTargets, 'u_zara'), false);
      assert.equal(env.groupFunds[0].memberTargets.u_omar, 10000);

      // Existing historical activities keep Zara's original name unchanged
      const hist1 = env.activities.find((a) => a.id === 'act-hist-1')!;
      const hist2 = env.activities.find((a) => a.id === 'act-hist-2')!;
      assert.equal(hist1.description, 'Ameer confirmed 10,000 from Zara');
      assert.equal(hist2.actorName, 'Zara');

      // Now Bilal (co_admin who reviewed fr-o-app, confirmed c-zara, created fund-extra & fa-co-add, and reviewed rep-settled) leaves cleanly
      const depBilal = simulateManualDeparture(env, 'u_coadmin', 'u_coadmin', 'leave');
      assert.equal(depBilal.success, true);
      assert.equal(env.fundRequests.find((r) => r.id === 'fr-o-app')?.reviewedByAdminId, 'u_coadmin');
      assert.equal(env.fundRequests.find((r) => r.id === 'fr-o-app')?.reviewedByAdminName, 'Bilal');
      assert.equal(env.contributions.find((c) => c.id === 'c-zara')?.confirmedByAdminId, 'u_coadmin');
      assert.equal(env.contributions.find((c) => c.id === 'c-zara')?.confirmedByAdminName, 'Bilal');
      assert.equal(env.groupFunds.find((f) => f.id === 'fund-extra')?.createdById, 'u_coadmin');
      assert.equal(env.groupFunds.find((f) => f.id === 'fund-extra')?.createdByName, 'Bilal');
      assert.equal(env.fundAdjustments.find((a) => a.id === 'fa-co-add')?.createdById, 'u_coadmin');
      assert.equal(env.fundAdjustments.find((a) => a.id === 'fa-co-add')?.createdByName, 'Bilal');
      assert.equal(env.repayments.find((r) => r.id === 'rep-settled')?.confirmedById, 'u_coadmin');
      assert.equal(env.repayments.find((r) => r.id === 'rep-settled')?.reviewedById, 'u_coadmin');
      assert.equal(groupHasUnrotatedFinancialHistory(env, 'u_coadmin'), false);

      // Domain totals preserved cleanly
      const summary = calculateGroupFinancialSummary(
        {
          id: env.group.id,
          name: env.group.name,
          code: env.group.code,
          currency: env.group.currency,
          initialFund: env.group.initialFund,
          expectedContributionPerMember: env.group.expectedContributionPerMember,
          mainAdminId: env.group.mainAdminId,
          coAdminIds: [],
          members: env.members.map((m) => ({
            id: m.userId,
            name: m.displayName,
            phone: '',
            roomNumber: '',
            role: m.role,
          })),
        },
        env.contributions.map((c) => ({
          id: c.id,
          groupId: c.groupId,
          memberId: c.memberId,
          memberName: c.memberName,
          expectedAmount: c.expectedAmount,
          confirmedAmount: c.confirmedAmount,
          status: c.status,
        })),
        env.expenses,
        [],
        [],
        [],
        env.writeOffs
      );
      assert.equal(summary.totalContributions, 32000);
      assert.equal(summary.totalExpenses, 16000);
      assert.equal(summary.remainingGroupFund, 20000);
      assert.equal(summary.forfeitedByDeparted, 10000);

      // Zero unrotated financial history remains for u_zara despite preserved audit columns -> clean rejoin & second departure uses distinct synthetic ID
      assert.equal(groupHasUnrotatedFinancialHistory(env, 'u_zara'), false);
      env.members.push({ userId: 'u_zara', displayName: 'Zara', role: 'member' });
      env.contributions.push({
        id: 'c-zara-stint2',
        groupId: 'g-dep',
        memberId: 'u_zara',
        memberName: 'Zara',
        expectedAmount: 10000,
        confirmedAmount: 1500,
        status: 'partially_paid',
      });
      const depZara2 = simulateManualDeparture(env, 'u_admin', 'u_zara', 'remove');
      assert.equal(depZara2.success, true);
      assert.ok(depZara2.formerMemberId !== formerZara);
      assert.equal(env.writeOffs.length, 3);
      assert.equal(env.writeOffs[2].netBalanceAtDeparture, 1500);
      assert.equal(groupHasUnrotatedFinancialHistory(env, 'u_zara'), false);
    }

    // 3. Archived group cutoff fail-closed & post-cutoff snapshot rotation
    {
      const blockedCutoffEnv = createEnv({ archivedThroughDate: '2026-11-30' });
      assert.equal(simulateManualDeparture(blockedCutoffEnv, 'u_zara', 'u_zara', 'leave', '2026-11-30').success, false);

      const postCutoffEnv = createEnv({ archivedThroughDate: '2026-10-31' });
      postCutoffEnv.memberLedgerSnaps.push({
        groupId: 'g-dep',
        memberId: 'u_zara',
        archivedThroughDate: '2026-10-31',
        openingPersonalPayments: 4000,
        openingFairShare: 1500,
        openingFundReturnsReceived: 500,
        openingLentOriginal: 0,
        openingLentRepaid: 0,
        openingLentWrittenOff: 0,
        openingBorrowedOriginal: 0,
        openingBorrowedRepaid: 0,
        openingBorrowedWrittenOff: 0,
      });
      postCutoffEnv.memberFundSnaps.push({
        groupId: 'g-dep',
        fundId: 'fund-primary',
        memberId: 'u_zara',
        archivedThroughDate: '2026-10-31',
        openingMemberAdded: 1000,
        openingMemberDeducted: 0,
      });
      postCutoffEnv.pairSnaps.push({
        groupId: 'g-dep',
        fromMemberId: 'u_zara',
        toMemberId: 'u_admin',
        archivedThroughDate: '2026-10-31',
        openingAmount: 200,
      });

      const depArchived = simulateManualDeparture(postCutoffEnv, 'u_zara', 'u_zara', 'leave', '2026-11-30');
      assert.equal(depArchived.success, true);
      assert.equal(postCutoffEnv.writeOffs[0].netBalanceAtDeparture, 2200);
      assert.equal(postCutoffEnv.memberLedgerSnaps[0].memberId, depArchived.formerMemberId);
      assert.equal(postCutoffEnv.memberFundSnaps[0].memberId, depArchived.formerMemberId);
      assert.equal(postCutoffEnv.pairSnaps[0].fromMemberId, depArchived.formerMemberId);
      assert.equal(groupHasUnrotatedFinancialHistory(postCutoffEnv, 'u_zara'), false);
    }
  });

  await test('Migration 036: SQL-to-frontend settlement calculation & rounding parity across edge cases, departed write-offs, and snapshots', () => {
    // Faithful TypeScript translation of roomsplit_internal.allocate_proportionally_bounded
    // and roomsplit_internal.calculate_group_settlement_caps from 036_settlement_safety.sql
    const sqlRoundHalfUpInt = (x: number) => Math.floor(x + 0.5);
    const sqlRound2 = (x: number) => Math.round(x * 100) / 100;

    function sqlAllocateProportionallyBounded(
      items: Array<{ id: string; weight: number; maxCap: number }>,
      targetTotal: number
    ): Record<string, number> {
      const result: Record<string, number> = {};
      if (items.length === 0) return result;
      if (targetTotal <= 0) {
        for (const item of items) result[item.id] = 0;
        return result;
      }
      const maxCaps = items.map((item) => Math.max(0, Math.floor(item.maxCap + 1e-9)));
      const totalMaxCap = maxCaps.reduce((s, c) => s + c, 0);
      const goal = Math.min(Math.max(0, sqlRoundHalfUpInt(targetTotal)), totalMaxCap);
      const weights = items.map((item, idx) => (maxCaps[idx] > 0 ? Math.max(0, item.weight) : 0));
      const totalWeight = weights.reduce((s, w) => s + w, 0);
      if (goal <= 0 || totalWeight <= 0) {
        for (const item of items) result[item.id] = 0;
        return result;
      }
      const allocs = items.map((_, idx) => {
        if (weights[idx] <= 0) return 0;
        const exact = (weights[idx] / totalWeight) * goal;
        return Math.min(maxCaps[idx], Math.floor(exact + 1e-9));
      });
      const fracs = items.map((_, idx) => {
        if (weights[idx] <= 0) return 0;
        const exact = (weights[idx] / totalWeight) * goal;
        return Math.max(0, exact - Math.floor(exact + 1e-9));
      });
      let remaining = goal - allocs.reduce((s, a) => s + a, 0);
      if (remaining > 0) {
        const ranked = items
          .map((_, idx) => idx)
          .sort((a, b) => {
            const fa = Number(fracs[a].toFixed(9));
            const fb = Number(fracs[b].toFixed(9));
            if (fb !== fa) return fb - fa;
            const wa = Number(weights[a].toFixed(9));
            const wb = Number(weights[b].toFixed(9));
            if (wb !== wa) return wb - wa;
            return a - b;
          });
        for (const idx of ranked) {
          if (remaining <= 0) break;
          if (allocs[idx] < maxCaps[idx]) {
            allocs[idx] += 1;
            remaining -= 1;
          }
        }
        let progress = true;
        while (remaining > 0 && progress) {
          progress = false;
          for (const idx of ranked) {
            if (remaining <= 0) break;
            if (allocs[idx] < maxCaps[idx]) {
              allocs[idx] += 1;
              remaining -= 1;
              progress = true;
            }
          }
        }
      }
      items.forEach((item, idx) => {
        result[item.id] = allocs[idx];
      });
      return result;
    }

    function simulateSqlCaps(
      group: Group,
      contributions: Contribution[],
      expenses: Expense[],
      transfers: SettlementTransfer[],
      fundAdjustments: FundAdjustment[],
      writeOffs: DepartedMemberWriteOff[],
      snapshots?: FinancialArchiveSnapshots
    ): Record<string, { currentBalance: number; maxPayable: number; maxReceivable: number }> {
      const activeIds = new Set(group.members.map((m) => m.id));
      const memberSnaps = new Map((snapshots?.memberLedgerSnapshots || []).map((s) => [s.memberId, s]));
      const pairSnaps = snapshots?.settlementPairSnapshots || [];

      const uids: string[] = [];
      const currBals: number[] = [];
      const baseBals: number[] = [];
      const netActivePaid: number[] = [];
      const allocOwed: number[] = [];
      const allocRecv: number[] = [];
      const maxCurrOwed: number[] = [];
      const maxCurrRecv: number[] = [];
      let sumDebtors = 0;
      let sumCreditors = 0;

      for (const m of group.members) {
        const snap = memberSnaps.get(m.id);
        const totalContrib = contributions
          .filter((c) => c.groupId === group.id && c.memberId === m.id)
          .reduce((s, c) => s + (c.confirmedAmount || 0), 0);
        const personalPaid = sqlRound2(
          (snap?.openingPersonalPayments || 0) +
            expenses
              .filter((e) => e.groupId === group.id)
              .reduce((s, e) => {
                if (Array.isArray(e.personalAllocations) && e.personalAllocations.length > 0) {
                  return (
                    s +
                    e.personalAllocations
                      .filter((a) => a.memberId.toLowerCase() === m.id.toLowerCase())
                      .reduce((sa, a) => sa + Math.max(0, a.amount || 0), 0)
                  );
                }
                if (e.personalPayerId === m.id && e.paidPersonally > 0) return s + e.paidPersonally;
                return s;
              }, 0)
        );
        const fairShare =
          (snap?.openingFairShare || 0) +
          expenses
            .filter((e) => e.groupId === group.id && e.sharedMemberIds.includes(m.id))
            .reduce((s, e) => s + e.amount / e.sharedMemberIds.length, 0);
        const sentAll =
          pairSnaps.filter((p) => p.fromMemberId === m.id).reduce((s, p) => s + p.openingAmount, 0) +
          transfers.filter((t) => t.fromMemberId === m.id).reduce((s, t) => s + t.amount, 0);
        const recvAll =
          pairSnaps.filter((p) => p.toMemberId === m.id).reduce((s, p) => s + p.openingAmount, 0) +
          transfers.filter((t) => t.toMemberId === m.id).reduce((s, t) => s + t.amount, 0);
        const sentActive =
          pairSnaps
            .filter((p) => p.fromMemberId === m.id && activeIds.has(p.toMemberId))
            .reduce((s, p) => s + p.openingAmount, 0) +
          transfers
            .filter((t) => t.fromMemberId === m.id && activeIds.has(t.toMemberId))
            .reduce((s, t) => s + t.amount, 0);
        const recvActive =
          pairSnaps
            .filter((p) => p.toMemberId === m.id && activeIds.has(p.fromMemberId))
            .reduce((s, p) => s + p.openingAmount, 0) +
          transfers
            .filter((t) => t.toMemberId === m.id && activeIds.has(t.fromMemberId))
            .reduce((s, t) => s + t.amount, 0);
        const fundReturns = sqlRound2(
          (snap?.openingFundReturnsReceived || 0) +
            fundAdjustments
              .filter((a) => a.type === 'return' && a.recipientId === m.id)
              .reduce((s, a) => s + a.amount, 0)
        );

        const rawBal = totalContrib + personalPaid - fairShare + sentAll - recvAll - fundReturns;
        const netPaid = sentActive - recvActive;
        const rawBase = rawBal - netPaid;
        const currBal = Math.abs(rawBal) < 0.5 ? 0 : sqlRoundHalfUpInt(rawBal);
        const baseBal = Math.abs(rawBase) < 0.5 ? 0 : sqlRoundHalfUpInt(rawBase);

        uids.push(m.id);
        currBals.push(currBal);
        baseBals.push(baseBal);
        netActivePaid.push(netPaid);
        allocOwed.push(currBal < -0.5 ? Math.abs(currBal) : 0);
        allocRecv.push(currBal > 0.5 ? currBal : 0);
        maxCurrOwed.push(currBal < -0.5 ? Math.abs(currBal) : 0);
        maxCurrRecv.push(currBal > 0.5 ? currBal : 0);
        if (currBal < -0.5) sumDebtors += Math.abs(currBal);
        else if (currBal > 0.5) sumCreditors += currBal;
      }

      const uncollectible = sqlRound2(
        writeOffs
          .filter((w) => w.writeOffType === 'uncollectible_debt')
          .reduce((s, w) => s + Math.abs(w.netBalanceAtDeparture || 0), 0)
      );
      const forfeited = sqlRound2(
        writeOffs
          .filter((w) => w.writeOffType === 'forfeited_credit')
          .reduce((s, w) => s + Math.max(0, w.netBalanceAtDeparture || 0), 0)
      );

      if (forfeited > 0.5 && sumDebtors > sumCreditors + 0.5 && sumDebtors > 0) {
        const targetTotal = sqlRoundHalfUpInt(sumCreditors);
        const baseItems: Array<{ id: string; weight: number; maxCap: number }> = [];
        let baseSumDebtors = 0;
        let baseSumCreditors = 0;
        for (let i = 0; i < uids.length; i++) {
          if (baseBals[i] < -0.5) {
            baseItems.push({ id: uids[i], weight: Math.abs(baseBals[i]), maxCap: Math.abs(baseBals[i]) });
            baseSumDebtors += Math.abs(baseBals[i]);
          } else if (baseBals[i] > 0.5) {
            baseSumCreditors += baseBals[i];
          }
        }
        let handled = false;
        if (baseSumDebtors > baseSumCreditors + 0.5 && baseSumDebtors > 0 && baseSumCreditors > 0.5) {
          const preCaps = sqlAllocateProportionallyBounded(baseItems, sqlRoundHalfUpInt(baseSumCreditors));
          let allocSum = 0;
          for (let i = 0; i < uids.length; i++) {
            if (currBals[i] < -0.5) {
              if (preCaps[uids[i]] !== undefined) {
                const remShare = Math.max(0, sqlRound2(preCaps[uids[i]] - netActivePaid[i]));
                allocOwed[i] = Math.min(allocOwed[i], remShare);
              }
              allocSum += allocOwed[i];
            }
          }
          if (allocSum > targetTotal + 0.5) {
            const scaled = sqlAllocateProportionallyBounded(
              uids.map((id, i) => (currBals[i] < -0.5 ? { id, weight: allocOwed[i], maxCap: allocOwed[i] } : null)).filter(Boolean) as Array<{ id: string; weight: number; maxCap: number }>,
              targetTotal
            );
            for (let i = 0; i < uids.length; i++) {
              if (currBals[i] < -0.5) allocOwed[i] = scaled[uids[i]] ?? 0;
            }
          } else if (allocSum < targetTotal - 0.5) {
            const deficit = sqlRoundHalfUpInt(targetTotal - allocSum);
            const hItems = uids
              .map((id, i) => {
                if (currBals[i] >= -0.5) return null;
                const h = Math.max(0, maxCurrOwed[i] - allocOwed[i]);
                return { id, weight: h, maxCap: h };
              })
              .filter(Boolean) as Array<{ id: string; weight: number; maxCap: number }>;
            const topUp = sqlAllocateProportionallyBounded(hItems, deficit);
            for (let i = 0; i < uids.length; i++) {
              if (currBals[i] < -0.5) {
                allocOwed[i] = Math.min(maxCurrOwed[i], allocOwed[i] + (topUp[uids[i]] ?? 0));
              }
            }
          }
          handled = true;
        }
        if (!handled) {
          const fb = sqlAllocateProportionallyBounded(
            uids.map((id, i) => (currBals[i] < -0.5 ? { id, weight: allocOwed[i], maxCap: allocOwed[i] } : null)).filter(Boolean) as Array<{ id: string; weight: number; maxCap: number }>,
            targetTotal
          );
          for (let i = 0; i < uids.length; i++) {
            if (currBals[i] < -0.5) allocOwed[i] = fb[uids[i]] ?? 0;
          }
        }
      } else if (uncollectible > 0.5 && sumCreditors > sumDebtors + 0.5 && sumCreditors > 0) {
        const targetTotal = sqlRoundHalfUpInt(sumDebtors);
        const baseItems: Array<{ id: string; weight: number; maxCap: number }> = [];
        let baseSumCreditors = 0;
        let baseSumDebtors = 0;
        for (let i = 0; i < uids.length; i++) {
          if (baseBals[i] > 0.5) {
            baseItems.push({ id: uids[i], weight: baseBals[i], maxCap: baseBals[i] });
            baseSumCreditors += baseBals[i];
          } else if (baseBals[i] < -0.5) {
            baseSumDebtors += Math.abs(baseBals[i]);
          }
        }
        let handled = false;
        if (baseSumCreditors > baseSumDebtors + 0.5 && baseSumCreditors > 0 && baseSumDebtors > 0.5) {
          const preCaps = sqlAllocateProportionallyBounded(baseItems, sqlRoundHalfUpInt(baseSumDebtors));
          let allocSum = 0;
          for (let i = 0; i < uids.length; i++) {
            if (currBals[i] > 0.5) {
              if (preCaps[uids[i]] !== undefined) {
                const remShare = Math.max(0, sqlRound2(preCaps[uids[i]] - -netActivePaid[i]));
                allocRecv[i] = Math.min(allocRecv[i], remShare);
              }
              allocSum += allocRecv[i];
            }
          }
          if (allocSum > targetTotal + 0.5) {
            const scaled = sqlAllocateProportionallyBounded(
              uids.map((id, i) => (currBals[i] > 0.5 ? { id, weight: allocRecv[i], maxCap: allocRecv[i] } : null)).filter(Boolean) as Array<{ id: string; weight: number; maxCap: number }>,
              targetTotal
            );
            for (let i = 0; i < uids.length; i++) {
              if (currBals[i] > 0.5) allocRecv[i] = scaled[uids[i]] ?? 0;
            }
          } else if (allocSum < targetTotal - 0.5) {
            const deficit = sqlRoundHalfUpInt(targetTotal - allocSum);
            const hItems = uids
              .map((id, i) => {
                if (currBals[i] <= 0.5) return null;
                const h = Math.max(0, maxCurrRecv[i] - allocRecv[i]);
                return { id, weight: h, maxCap: h };
              })
              .filter(Boolean) as Array<{ id: string; weight: number; maxCap: number }>;
            const topUp = sqlAllocateProportionallyBounded(hItems, deficit);
            for (let i = 0; i < uids.length; i++) {
              if (currBals[i] > 0.5) {
                allocRecv[i] = Math.min(maxCurrRecv[i], allocRecv[i] + (topUp[uids[i]] ?? 0));
              }
            }
          }
          handled = true;
        }
        if (!handled) {
          const fb = sqlAllocateProportionallyBounded(
            uids.map((id, i) => (currBals[i] > 0.5 ? { id, weight: allocRecv[i], maxCap: allocRecv[i] } : null)).filter(Boolean) as Array<{ id: string; weight: number; maxCap: number }>,
            targetTotal
          );
          for (let i = 0; i < uids.length; i++) {
            if (currBals[i] > 0.5) allocRecv[i] = fb[uids[i]] ?? 0;
          }
        }
      }

      const out: Record<string, { currentBalance: number; maxPayable: number; maxReceivable: number }> = {};
      for (let i = 0; i < uids.length; i++) {
        out[uids[i]] = {
          currentBalance: currBals[i],
          maxPayable:
            sqlRound2(allocOwed[i]) < 0.5
              ? 0
              : Math.min(Math.abs(currBals[i]), sqlRoundHalfUpInt(allocOwed[i])),
          maxReceivable:
            sqlRound2(allocRecv[i]) < 0.5
              ? 0
              : Math.min(currBals[i], sqlRoundHalfUpInt(allocRecv[i])),
        };
      }
      return out;
    }

    const assertSqlMatchesFrontend = (
      label: string,
      group: Group,
      contribs: Contribution[],
      exps: Expense[],
      transfers: SettlementTransfer[],
      adjs: FundAdjustment[],
      wos: DepartedMemberWriteOff[],
      snaps?: FinancialArchiveSnapshots
    ) => {
      const uiSummary = calculateGroupFinancialSummary(group, contribs, exps, [], transfers, adjs, wos, snaps);
      const sqlCaps = simulateSqlCaps(group, contribs, exps, transfers, adjs, wos, snaps);

      for (const m of group.members) {
        assert.equal(
          sqlCaps[m.id].currentBalance,
          uiSummary.memberStats[m.id].currentBalance,
          `${label}: currentBalance mismatch for ${m.id}`
        );
      }
      // Every legitimate UI settlement row must be accepted by SQL & validateSettlementPayload
      const admin = group.members.find((m) => m.role === 'main_admin') || group.members[0];
      for (const s of uiSummary.settlements) {
        const sqlMax = Math.min(sqlCaps[s.fromMemberId].maxPayable, sqlCaps[s.toMemberId].maxReceivable);
        assert.ok(
          s.amount <= sqlMax,
          `${label}: UI settlement ${s.fromMemberId}->${s.toMemberId} (${s.amount}) rejected by SQL cap (${sqlMax})`
        );
        assert.equal(
          validateSettlementPayload(group, admin, uiSummary, s.fromMemberId, s.toMemberId, s.amount).valid,
          true,
          `${label}: validateSettlementPayload rejected UI settlement`
        );
        assert.equal(
          validateSettlementPayload(group, admin, uiSummary, s.fromMemberId, s.toMemberId, sqlMax + 1).valid,
          false,
          `${label}: validateSettlementPayload failed to reject overpayment`
        );
      }
      return { uiSummary, sqlCaps };
    };

    const todayIso = getTodayIsoDate();

    // 1. Rounding boundaries: repeating 1/3 fractions, negative -2.5 half-up, and <0.5 phantom deadband
    {
      const g: Group = {
        id: 'g-round-1',
        name: 'Rounding 1/3',
        code: 'RS-RND1',
        currency: 'IQD',
        initialFund: 0,
        expectedContributionPerMember: 0,
        mainAdminId: 'm1',
        coAdminIds: [],
        members: [
          { id: 'm1', name: 'M1', phone: '', roomNumber: '', role: 'main_admin' },
          { id: 'm2', name: 'M2', phone: '', roomNumber: '', role: 'member' },
          { id: 'm3', name: 'M3', phone: '', roomNumber: '', role: 'member' },
        ],
      };
      const contribs: Contribution[] = [
        { id: 'rc1', groupId: g.id, memberId: 'm1', memberName: 'M1', expectedAmount: 0, confirmedAmount: 10000, status: 'fully_paid' },
      ];
      const exps: Expense[] = [
        {
          id: 're1',
          groupId: g.id,
          amount: 10000,
          description: '10000 / 3 repeating',
          date: todayIso,
          sharedMemberIds: ['m1', 'm2', 'm3'],
          paymentSource: 'group_fund',
          paidFromGroupFund: 10000,
          paidPersonally: 0,
          createdByMemberId: 'm1',
          createdByName: 'M1',
          createdAt: todayIso,
        },
      ];
      const { uiSummary } = assertSqlMatchesFrontend('10000/3 split', g, contribs, exps, [], [], []);
      assert.equal(uiSummary.memberStats.m1.currentBalance, 6667);
      assert.equal(uiSummary.memberStats.m2.currentBalance, -3333);

      // Sub-0.5 phantom balance deadband (0.49 difference -> 0, not payable)
      const gTiny: Group = { ...g, id: 'g-tiny', members: g.members.slice(0, 2) };
      const tinyContribs: Contribution[] = [
        { id: 'tc1', groupId: gTiny.id, memberId: 'm1', memberName: 'M1', expectedAmount: 0, confirmedAmount: 0.49, status: 'partially_paid' },
      ];
      const tinyExps: Expense[] = [
        {
          id: 'te1',
          groupId: gTiny.id,
          amount: 0.49,
          description: 'Tiny 0.49',
          date: todayIso,
          sharedMemberIds: ['m2'],
          paymentSource: 'group_fund',
          paidFromGroupFund: 0.49,
          paidPersonally: 0,
          createdByMemberId: 'm1',
          createdByName: 'M1',
          createdAt: todayIso,
        },
      ];
      const { uiSummary: tinyUi, sqlCaps: tinySql } = assertSqlMatchesFrontend('0.49 deadband', gTiny, tinyContribs, tinyExps, [], [], []);
      assert.equal(tinyUi.settlements.length, 0);
      assert.equal(tinySql.m2.maxPayable, 0);

      // -2.5 negative half-up boundary (-5 / 2 = -2.5 -> Math.round(-2.5) === -2 === floor(-2.5 + 0.5))
      const gNegHalf: Group = { ...g, id: 'g-neghalf', members: g.members.slice(0, 2) };
      const nhContribs: Contribution[] = [
        { id: 'nhc1', groupId: gNegHalf.id, memberId: 'm1', memberName: 'M1', expectedAmount: 0, confirmedAmount: 5, status: 'fully_paid' },
      ];
      const nhExps: Expense[] = [
        {
          id: 'nhe1',
          groupId: gNegHalf.id,
          amount: 5,
          description: '5 / 2 split',
          date: todayIso,
          sharedMemberIds: ['m1', 'm2'],
          paymentSource: 'group_fund',
          paidFromGroupFund: 5,
          paidPersonally: 0,
          createdByMemberId: 'm1',
          createdByName: 'M1',
          createdAt: todayIso,
        },
      ];
      const { uiSummary: nhUi } = assertSqlMatchesFrontend('-2.5 half-up', gNegHalf, nhContribs, nhExps, [], [], []);
      assert.equal(nhUi.memberStats.m2.currentBalance, -2);
    }

    // 2. Regression 2A (forfeited_credit, 11 debtors) sequential multi-step settlements keep SQL & UI exact
    {
      const debtors = Array.from({ length: 11 }, (_, idx) => ({
        id: `d${idx}`,
        name: `Debtor ${idx}`,
        phone: '',
        roomNumber: '',
        role: (idx === 0 ? 'main_admin' : 'member') as 'main_admin' | 'member',
      }));
      const rGroup: Group = {
        id: 'g-par-forfeit',
        name: 'Forfeit Parity',
        code: 'PAR001',
        currency: 'IQD',
        initialFund: 0,
        expectedContributionPerMember: 0,
        mainAdminId: 'd0',
        coAdminIds: [],
        members: [...debtors, { id: 'c0', name: 'Creditor 0', phone: '', roomNumber: '', role: 'member' }],
      };
      const rContribs: Contribution[] = [
        { id: 'pc-c0', groupId: rGroup.id, memberId: 'c0', memberName: 'Creditor 0', expectedAmount: 0, confirmedAmount: 34, status: 'fully_paid' },
        { id: 'pc-f', groupId: rGroup.id, memberId: 'former-x', memberName: 'Former Member', expectedAmount: 0, confirmedAmount: 67, status: 'fully_paid' },
      ];
      const rExps: Expense[] = [
        ...debtors.slice(0, 10).map((d, idx) => ({
          id: `pe-${idx}`,
          groupId: rGroup.id,
          amount: 10,
          description: `D${idx}`,
          date: todayIso,
          sharedMemberIds: [d.id],
          paymentSource: 'group_fund' as const,
          paidFromGroupFund: 10,
          paidPersonally: 0,
          createdByMemberId: 'd0',
          createdByName: 'D0',
          createdAt: todayIso,
        })),
        {
          id: 'pe-10',
          groupId: rGroup.id,
          amount: 1,
          description: 'D10',
          date: todayIso,
          sharedMemberIds: ['d10'],
          paymentSource: 'group_fund',
          paidFromGroupFund: 1,
          paidPersonally: 0,
          createdByMemberId: 'd0',
          createdByName: 'D0',
          createdAt: todayIso,
        },
      ];
      const rWo: DepartedMemberWriteOff[] = [
        {
          id: 'pw1',
          groupId: rGroup.id,
          formerMemberId: 'former-x',
          displayName: 'Former Member',
          writeOffType: 'forfeited_credit',
          netBalanceAtDeparture: 67,
          fundNetAtDeparture: 67,
          personalNetAtDeparture: 0,
          loanWriteOffAmount: 0,
          departureReason: 'user_inactivity_5m',
          notes: '',
          departedAt: todayIso,
        },
      ];

      const liveTransfers: SettlementTransfer[] = [];
      let safetySteps = 0;
      while (safetySteps < 20) {
        const { uiSummary, sqlCaps } = assertSqlMatchesFrontend(
          `Forfeit step ${safetySteps}`,
          rGroup,
          rContribs,
          rExps,
          liveTransfers,
          [],
          rWo
        );
        // d10 gets 0 due to Hamilton largest-remainder proportional fairness
        assert.equal(sqlCaps.d10.maxPayable, 0);
        if (uiSummary.settlements.length === 0) break;
        const next = uiSummary.settlements[0];
        liveTransfers.push({
          id: `lt-${safetySteps}`,
          groupId: rGroup.id,
          fromMemberId: next.fromMemberId,
          toMemberId: next.toMemberId,
          amount: next.amount,
          date: todayIso,
          timestamp: safetySteps + 1,
        });
        safetySteps += 1;
      }
      assert.equal(safetySteps > 0 && safetySteps < 20, true);
    }

    // 3. Archived snapshots + fund returns + uncollectible write-off parity
    {
      const sGroup: Group = {
        id: 'g-par-arch',
        name: 'Archive Parity',
        code: 'PAR002',
        currency: 'IQD',
        initialFund: 0,
        expectedContributionPerMember: 0,
        mainAdminId: 'a1',
        coAdminIds: [],
        members: [
          { id: 'a1', name: 'A1', phone: '', roomNumber: '', role: 'main_admin' },
          { id: 'a2', name: 'A2', phone: '', roomNumber: '', role: 'member' },
          { id: 'a3', name: 'A3', phone: '', roomNumber: '', role: 'member' },
        ],
      };
      const snaps: FinancialArchiveSnapshots = {
        groupLedgerSnapshots: [],
        groupFundSnapshots: [],
        memberFundSnapshots: [],
        memberLedgerSnapshots: [
          {
            groupId: sGroup.id,
            memberId: 'a1',
            archivedThroughDate: '2026-08-31',
            openingPersonalPayments: 3500,
            openingFairShare: 1000.33333333,
            openingFundReturnsReceived: 200,
            openingLentOriginal: 0,
            openingLentRepaid: 0,
            openingLentWrittenOff: 0,
            openingBorrowedOriginal: 0,
            openingBorrowedRepaid: 0,
            openingBorrowedWrittenOff: 0,
          },
          {
            groupId: sGroup.id,
            memberId: 'a2',
            archivedThroughDate: '2026-08-31',
            openingPersonalPayments: 1200,
            openingFairShare: 1000.33333333,
            openingFundReturnsReceived: 0,
            openingLentOriginal: 0,
            openingLentRepaid: 0,
            openingLentWrittenOff: 0,
            openingBorrowedOriginal: 0,
            openingBorrowedRepaid: 0,
            openingBorrowedWrittenOff: 0,
          },
        ],
        settlementPairSnapshots: [
          {
            groupId: sGroup.id,
            fromMemberId: 'a3',
            toMemberId: 'a1',
            archivedThroughDate: '2026-08-31',
            openingAmount: 300,
          },
        ],
      };
      const contribs: Contribution[] = [
        { id: 'ac1', groupId: sGroup.id, memberId: 'a1', memberName: 'A1', expectedAmount: 0, confirmedAmount: 1000, status: 'fully_paid' },
        { id: 'ac2', groupId: sGroup.id, memberId: 'a2', memberName: 'A2', expectedAmount: 0, confirmedAmount: 500, status: 'fully_paid' },
      ];
      const exps: Expense[] = [
        {
          id: 'ae1',
          groupId: sGroup.id,
          amount: 4000,
          description: 'Post cutoff shared',
          date: todayIso,
          sharedMemberIds: ['a1', 'a2', 'a3'],
          paymentSource: 'group_fund',
          paidFromGroupFund: 4000,
          paidPersonally: 0,
          createdByMemberId: 'a1',
          createdByName: 'A1',
          createdAt: todayIso,
        },
      ];
      const adjs: FundAdjustment[] = [
        { id: 'aa1', groupId: sGroup.id, type: 'return', amount: 100, reason: 'Return', date: todayIso, recipientId: 'a1', recipientName: 'A1', createdById: 'a1', createdByName: 'A1', createdAt: todayIso },
      ];
      const wos: DepartedMemberWriteOff[] = [
        {
          id: 'aw1',
          groupId: sGroup.id,
          formerMemberId: 'former-z',
          displayName: 'Former Member',
          writeOffType: 'uncollectible_debt',
          netBalanceAtDeparture: -2500,
          fundNetAtDeparture: -2500,
          personalNetAtDeparture: 0,
          loanWriteOffAmount: 0,
          departureReason: 'manual_removal',
          notes: '',
          departedAt: todayIso,
        },
      ];
      const liveTransfers: SettlementTransfer[] = [];
      let steps = 0;
      while (steps < 10) {
        const { uiSummary } = assertSqlMatchesFrontend(
          `Archive uncollectible step ${steps}`,
          sGroup,
          contribs,
          exps,
          liveTransfers,
          adjs,
          wos,
          snaps
        );
        if (uiSummary.settlements.length === 0) break;
        const next = uiSummary.settlements[0];
        liveTransfers.push({
          id: `st-${steps}`,
          groupId: sGroup.id,
          fromMemberId: next.fromMemberId,
          toMemberId: next.toMemberId,
          amount: next.amount,
          date: todayIso,
          timestamp: steps + 1,
        });
        steps += 1;
      }
      assert.equal(steps > 0 && steps < 10, true);
    }
  });

  console.log(`\nALL ${passed} SUPABASE INTEGRATION & SECURITY TESTS PASSED`);
}

runTests().catch((err) => {
  console.error(err);
  process.exit(1);
});

