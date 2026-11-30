import type { RealtimeChannel, SupabaseClient } from '@supabase/supabase-js';
import type { ClerkAuthAdapter } from '../lib/clerk';
import { getSafeSupabaseError, supabase as defaultSupabase } from '../lib/supabase';
import type {
  ActivityItem,
  Contribution,
  CreateAdditionalFundInput,
  CustomizeFundInput,
  DepartedMemberWriteOff,
  DepartedWriteOffType,
  Expense,
  ExpenseInput,
  ExpensePayerAllocation,
  FinancialArchiveSnapshots,
  FundAdjustment,
  FundAdjustmentType,
  FundContributionMode,
  FundRequest,
  Group,
  GroupFund,
  GroupFundOpeningSnapshot,
  GroupLedgerOpeningSnapshot,
  GroupSettingsUpdateInput,
  LoanRepayment,
  LoanRepaymentStatus,
  ManageMemberFundInput,
  Member,
  MemberFundOpeningSnapshot,
  MemberLedgerOpeningSnapshot,
  MemberRole,
  MemberSettlementPairOpeningSnapshot,
  PaymentSourceType,
  PersonalLoan,
  SettlementTransfer,
  UniversityStage,
  UserAccount,
} from '../types';
import {
  isAccountExpired,
  isValidUniversityStage,
  sanitizeText,
  validateAccountPassword,
  validateUsername,
} from '../utils/security';

export interface DbProfileRow {
  id: string;
  name: string;
  username?: string | null;
  university_stage?: UniversityStage | null;
  account_expires_at?: string | null;
  last_activity_at?: string | null;
  force_logout_after?: string | null;
  phone: string;
  room_number: string;
  created_at: string;
  updated_at?: string;
}

export interface DbGroupRow {
  id: string;
  name: string;
  code: string;
  initial_fund: number | string;
  description: string | null;
  currency: 'IQD' | 'USD' | 'EUR';
  main_admin_id: string;
  expected_contribution_per_member: number | string;
  is_archived: boolean;
  archived_through_date?: string | null;
  last_activity_at?: string | null;
  created_at: string;
}

export interface DbGroupMemberRow {
  id: string;
  group_id: string;
  user_id: string;
  display_name: string;
  username?: string | null;
  university_stage?: UniversityStage | null;
  phone: string;
  room_number: string;
  role: MemberRole;
  joined_at: string;
}

export interface DbContributionRow {
  id: string;
  group_id: string;
  member_id: string;
  member_name: string;
  expected_amount: number | string;
  confirmed_amount: number | string;
  status: 'pending' | 'partially_paid' | 'fully_paid';
  confirmed_by_admin_id: string | null;
  confirmed_by_admin_name: string | null;
  confirmed_at: string | null;
  notes: string | null;
}

export interface DbFundRequestRow {
  id: string;
  group_id: string;
  member_id: string;
  member_name: string;
  amount: number | string;
  notes: string | null;
  status: 'pending' | 'approved' | 'rejected';
  request_date: string;
  reviewed_by_admin_id: string | null;
  reviewed_by_admin_name: string | null;
  reviewed_at: string | null;
  created_at: string;
}

export interface DbGroupFundRow {
  id: string;
  group_id: string;
  name: string;
  description: string | null;
  is_primary: boolean;
  contribution_mode: FundContributionMode;
  expected_contribution_per_member: number | string;
  member_targets?: Record<string, number | string> | null;
  created_by_id?: string | null;
  created_by_name?: string | null;
  updated_by_id?: string | null;
  updated_by_name?: string | null;
  created_at: string;
  updated_at?: string;
}

export interface DbExpenseRow {
  id: string;
  group_id: string;
  fund_id?: string | null;
  fund_name?: string | null;
  amount: number | string;
  description: string;
  expense_date: string;
  shared_member_ids: string[];
  payment_source: PaymentSourceType;
  paid_from_group_fund: number | string;
  purchaser_id?: string | null;
  purchaser_name?: string | null;
  personal_payer_id: string | null;
  personal_payer_name: string | null;
  personal_allocations?: Array<{
    memberId: string;
    memberName: string;
    amount: number | string;
  }> | null;
  paid_personally: number | string;
  created_by_member_id: string;
  created_by_name: string;
  created_at: string;
}

export interface DbLoanRow {
  id: string;
  group_id: string;
  borrower_id: string;
  borrower_name: string;
  lender_id: string;
  lender_name: string;
  original_amount: number | string;
  remaining_amount: number | string;
  written_off_amount?: number | string | null;
  description: string;
  loan_date: string;
  status: 'active' | 'partially_repaid' | 'settled' | 'written_off';
  created_at: string;
}

export interface DbDepartedWriteOffRow {
  id: string;
  group_id: string;
  former_member_id: string;
  display_name: string;
  write_off_type: DepartedWriteOffType;
  net_balance_at_departure: number | string;
  fund_net_at_departure: number | string;
  personal_net_at_departure: number | string;
  loan_write_off_amount: number | string;
  affected_member_id?: string | null;
  affected_member_name?: string | null;
  departure_reason: 'user_inactivity_5m' | 'stage_expired' | 'manual_removal';
  notes: string;
  departed_at: string;
  created_at: string;
}

export interface DbLoanRepaymentRow {
  id: string;
  loan_id: string;
  group_id: string;
  amount: number | string;
  repayment_date: string;
  note: string | null;
  remaining_after: number | string;
  status?: LoanRepaymentStatus | null;
  submitted_by_id?: string | null;
  confirmed_by_id: string | null;
  reviewed_by_id?: string | null;
  reviewed_at?: string | null;
  created_at: string;
}

export interface DbSettlementTransferRow {
  id: string;
  group_id: string;
  from_member_id: string;
  to_member_id: string;
  amount: number | string;
  transfer_date: string;
  recorded_by_id: string;
  created_at: string;
}

export interface DbActivityRow {
  id: string;
  group_id: string;
  type: ActivityItem['type'];
  title: string;
  description: string;
  amount: number | string;
  actor_name: string;
  target_name: string | null;
  activity_date: string;
  created_at: string;
}

export interface DbFundAdjustmentRow {
  id: string;
  group_id: string;
  fund_id?: string | null;
  fund_name?: string | null;
  adjustment_type: FundAdjustmentType;
  amount: number | string;
  reason: string;
  adjustment_date: string;
  created_by_id: string;
  created_by_name: string;
  recipient_id: string | null;
  recipient_name: string | null;
  target_member_id?: string | null;
  target_member_name?: string | null;
  metadata?: Record<string, unknown> | null;
  created_at: string;
}

export interface DbGroupLedgerOpeningSnapshotRow {
  group_id: string;
  archived_through_date: string;
  opening_former_member_contributions: number | string;
  opening_fund_added: number | string;
  opening_fund_deducted: number | string;
  opening_fund_returned: number | string;
  opening_total_expenses: number | string;
  opening_paid_from_fund: number | string;
  opening_total_paid_personally: number | string;
  opening_loan_total_issued: number | string;
  opening_loan_total_repaid: number | string;
  opening_loan_total_written_off_debt: number | string;
  opening_loan_settled_count: number;
  opening_loan_written_off_count: number;
}

export interface DbGroupFundOpeningSnapshotRow {
  group_id: string;
  fund_id: string;
  archived_through_date: string;
  opening_added: number | string;
  opening_member_added: number | string;
  opening_member_deducted: number | string;
  opening_deducted: number | string;
  opening_returned: number | string;
  opening_spent: number | string;
}

export interface DbMemberFundOpeningSnapshotRow {
  group_id: string;
  fund_id: string;
  member_id: string;
  archived_through_date: string;
  opening_member_added: number | string;
  opening_member_deducted: number | string;
}

export interface DbMemberLedgerOpeningSnapshotRow {
  group_id: string;
  member_id: string;
  archived_through_date: string;
  opening_personal_payments: number | string;
  opening_fair_share: number | string;
  opening_fund_returns_received: number | string;
  opening_lent_original: number | string;
  opening_lent_repaid: number | string;
  opening_lent_written_off: number | string;
  opening_borrowed_original: number | string;
  opening_borrowed_repaid: number | string;
  opening_borrowed_written_off: number | string;
}

export interface DbMemberSettlementPairOpeningSnapshotRow {
  group_id: string;
  from_member_id: string;
  to_member_id: string;
  archived_through_date: string;
  opening_amount: number | string;
}

export interface HydratedGroupBundle {
  groups: Group[];
  groupFunds: GroupFund[];
  contributions: Contribution[];
  fundRequests: FundRequest[];
  fundAdjustments: FundAdjustment[];
  expenses: Expense[];
  loans: PersonalLoan[];
  settlementTransfers: SettlementTransfer[];
  activities: ActivityItem[];
  departedWriteOffs: DepartedMemberWriteOff[];
  archiveSnapshots?: FinancialArchiveSnapshots;
}

function toNum(val: number | string | null | undefined, fallback = 0): number {
  if (typeof val === 'number') return Number.isFinite(val) ? val : fallback;
  if (typeof val === 'string') {
    const parsed = parseFloat(val);
    return Number.isFinite(parsed) ? parsed : fallback;
  }
  return fallback;
}

function toEpochMs(iso: string | null | undefined): number {
  if (!iso) return 0;
  const t = Date.parse(iso);
  return Number.isFinite(t) ? t : 0;
}

export function mapProfileRow(row: DbProfileRow): UserAccount {
  return {
    id: row.id,
    name: row.name,
    username: row.username || undefined,
    universityStage: isValidUniversityStage(row.university_stage) ? row.university_stage : undefined,
    accountExpiresAt: row.account_expires_at ? row.account_expires_at.slice(0, 10) : undefined,
    lastActivityAt: row.last_activity_at || undefined,
    forceLogoutAfter: row.force_logout_after || undefined,
    phone: row.phone || '',
    roomNumber: row.room_number || '',
    createdAt: row.created_at,
  };
}

export function mapDatabaseRowsToDomainState(raw: {
  groups: DbGroupRow[];
  groupFunds?: DbGroupFundRow[];
  members: DbGroupMemberRow[];
  contributions: DbContributionRow[];
  fundRequests: DbFundRequestRow[];
  fundAdjustments?: DbFundAdjustmentRow[];
  expenses: DbExpenseRow[];
  loans: DbLoanRow[];
  repayments: DbLoanRepaymentRow[];
  settlements: DbSettlementTransferRow[];
  activities: DbActivityRow[];
  departedWriteOffs?: DbDepartedWriteOffRow[];
  groupLedgerSnapshots?: DbGroupLedgerOpeningSnapshotRow[];
  groupFundSnapshots?: DbGroupFundOpeningSnapshotRow[];
  memberFundSnapshots?: DbMemberFundOpeningSnapshotRow[];
  memberLedgerSnapshots?: DbMemberLedgerOpeningSnapshotRow[];
  settlementPairSnapshots?: DbMemberSettlementPairOpeningSnapshotRow[];
}): HydratedGroupBundle {
  const membersByGroup = new Map<string, Member[]>();
  const coAdminsByGroup = new Map<string, string[]>();

  for (const m of raw.members) {
    const list = membersByGroup.get(m.group_id) || [];
    list.push({
      id: m.user_id,
      name: m.display_name,
      username: m.username || undefined,
      universityStage: isValidUniversityStage(m.university_stage) ? m.university_stage : undefined,
      joinedAt: m.joined_at || undefined,
      phone: m.phone || '',
      roomNumber: m.room_number || '',
      role: m.role,
    });
    membersByGroup.set(m.group_id, list);

    if (m.role === 'co_admin') {
      const co = coAdminsByGroup.get(m.group_id) || [];
      co.push(m.user_id);
      coAdminsByGroup.set(m.group_id, co);
    }
  }

  const groups: Group[] = raw.groups.map((g) => ({
    id: g.id,
    name: g.name,
    code: g.code,
    initialFund: toNum(g.initial_fund, 0),
    description: g.description || undefined,
    currency: g.currency,
    mainAdminId: g.main_admin_id,
    coAdminIds: coAdminsByGroup.get(g.id) || [],
    members: membersByGroup.get(g.id) || [],
    expectedContributionPerMember: toNum(g.expected_contribution_per_member, 10000),
    isArchived: g.is_archived,
    archivedThroughDate: g.archived_through_date ? g.archived_through_date.slice(0, 10) : undefined,
    lastActivityAt: g.last_activity_at || undefined,
  }));

  const contributions: Contribution[] = raw.contributions.map((c) => ({
    id: c.id,
    groupId: c.group_id,
    memberId: c.member_id,
    memberName: c.member_name,
    expectedAmount: toNum(c.expected_amount, 10000),
    confirmedAmount: toNum(c.confirmed_amount, 0),
    status: c.status,
    confirmedByAdminId: c.confirmed_by_admin_id || undefined,
    confirmedByAdminName: c.confirmed_by_admin_name || undefined,
    confirmedAt: c.confirmed_at || undefined,
    notes: c.notes || undefined,
  }));

  const fundRequests: FundRequest[] = raw.fundRequests.map((r) => ({
    id: r.id,
    groupId: r.group_id,
    memberId: r.member_id,
    memberName: r.member_name,
    amount: toNum(r.amount, 0),
    notes: r.notes || undefined,
    status: r.status,
    date: r.request_date,
    createdAt: r.created_at,
    reviewedByAdminId: r.reviewed_by_admin_id || undefined,
    reviewedByAdminName: r.reviewed_by_admin_name || undefined,
    reviewedAt: r.reviewed_at || undefined,
  }));

  const groupFunds: GroupFund[] = (raw.groupFunds || []).map((f) => {
    const parsedTargets: Record<string, number> = {};
    if (f.member_targets && typeof f.member_targets === 'object') {
      for (const [k, v] of Object.entries(f.member_targets)) {
        parsedTargets[k] = toNum(v, 0);
      }
    }
    const mode: FundContributionMode =
      f.contribution_mode === 'custom' || f.contribution_mode === 'flexible'
        ? f.contribution_mode
        : 'equal';
    return {
      id: f.id,
      groupId: f.group_id,
      name: f.name,
      description: f.description || undefined,
      isPrimary: Boolean(f.is_primary),
      contributionMode: mode,
      expectedContributionPerMember: toNum(f.expected_contribution_per_member, 0),
      memberTargets: parsedTargets,
      createdById: f.created_by_id || undefined,
      createdByName: f.created_by_name || undefined,
      updatedById: f.updated_by_id || undefined,
      updatedByName: f.updated_by_name || undefined,
      createdAt: f.created_at,
      updatedAt: f.updated_at,
    };
  });

  const fundAdjustments: FundAdjustment[] = (raw.fundAdjustments || []).map((adj) => ({
    id: adj.id,
    groupId: adj.group_id,
    fundId: adj.fund_id || undefined,
    fundName: adj.fund_name || undefined,
    type: adj.adjustment_type,
    amount: toNum(adj.amount, 0),
    reason: adj.reason,
    date: adj.adjustment_date,
    createdById: adj.created_by_id,
    createdByName: adj.created_by_name,
    recipientId: adj.recipient_id || undefined,
    recipientName: adj.recipient_name || undefined,
    targetMemberId: adj.target_member_id || undefined,
    targetMemberName: adj.target_member_name || undefined,
    metadata: adj.metadata || undefined,
    createdAt: adj.created_at,
  }));

  const expenses: Expense[] = raw.expenses.map((e) => {
    const paidPersonally = toNum(e.paid_personally, 0);
    let personalAllocations: ExpensePayerAllocation[] = [];
    if (Array.isArray(e.personal_allocations) && e.personal_allocations.length > 0) {
      personalAllocations = e.personal_allocations
        .map((a) => ({
          memberId: a.memberId,
          memberName: a.memberName,
          amount: toNum(a.amount, 0),
        }))
        .filter((a) => Boolean(a.memberId) && a.amount > 0);
    } else if (e.personal_payer_id && paidPersonally > 0) {
      personalAllocations = [
        {
          memberId: e.personal_payer_id,
          memberName: e.personal_payer_name || 'Member',
          amount: paidPersonally,
        },
      ];
    }

    return {
      id: e.id,
      groupId: e.group_id,
      fundId: e.fund_id || undefined,
      fundName: e.fund_name || undefined,
      amount: toNum(e.amount, 0),
      description: e.description,
      date: e.expense_date,
      sharedMemberIds: Array.isArray(e.shared_member_ids) ? e.shared_member_ids : [],
      paymentSource: e.payment_source,
      paidFromGroupFund: toNum(e.paid_from_group_fund, 0),
      purchaserId: e.purchaser_id || e.created_by_member_id,
      purchaserName: e.purchaser_name || e.created_by_name,
      personalPayerId: e.personal_payer_id || undefined,
      personalPayerName: e.personal_payer_name || undefined,
      personalAllocations,
      paidPersonally,
      createdByMemberId: e.created_by_member_id,
      createdByName: e.created_by_name,
      createdAt: e.created_at,
    };
  });

  const repaymentsByLoan = new Map<string, LoanRepayment[]>();
  for (const rep of raw.repayments) {
    const arr = repaymentsByLoan.get(rep.loan_id) || [];
    const normalizedStatus: LoanRepaymentStatus =
      rep.status === 'pending' || rep.status === 'rejected' ? rep.status : 'confirmed';
    arr.push({
      id: rep.id,
      loanId: rep.loan_id,
      amount: toNum(rep.amount, 0),
      date: rep.repayment_date,
      note: rep.note || undefined,
      status: normalizedStatus,
      remainingAfter: toNum(rep.remaining_after, 0),
      submittedById: rep.submitted_by_id || undefined,
      reviewedById: rep.reviewed_by_id || rep.confirmed_by_id || undefined,
      reviewedAt: rep.reviewed_at || undefined,
      createdAt: toEpochMs(rep.created_at),
    });
    repaymentsByLoan.set(rep.loan_id, arr);
  }

  const loans: PersonalLoan[] = raw.loans.map((l) => ({
    id: l.id,
    groupId: l.group_id,
    borrowerId: l.borrower_id,
    borrowerName: l.borrower_name,
    lenderId: l.lender_id,
    lenderName: l.lender_name,
    originalAmount: toNum(l.original_amount, 0),
    remainingAmount: toNum(l.remaining_amount, 0),
    writtenOffAmount: toNum(l.written_off_amount, 0),
    description: l.description,
    date: l.loan_date,
    status: l.status,
    repayments: repaymentsByLoan.get(l.id) || [],
    createdAt: toEpochMs(l.created_at),
  }));

  const settlementTransfers: SettlementTransfer[] = raw.settlements.map((s) => ({
    id: s.id,
    groupId: s.group_id,
    fromMemberId: s.from_member_id,
    toMemberId: s.to_member_id,
    amount: toNum(s.amount, 0),
    date: s.transfer_date,
    timestamp: toEpochMs(s.created_at),
  }));

  const activities: ActivityItem[] = raw.activities.map((a) => ({
    id: a.id,
    groupId: a.group_id,
    type: a.type,
    title: a.title,
    description: a.description,
    amount: toNum(a.amount, 0),
    actorName: a.actor_name,
    targetName: a.target_name || undefined,
    date: a.activity_date,
    timestamp: toEpochMs(a.created_at),
  }));

  const departedWriteOffs: DepartedMemberWriteOff[] = (raw.departedWriteOffs || []).map((w) => ({
    id: w.id,
    groupId: w.group_id,
    formerMemberId: w.former_member_id,
    displayName: w.display_name || 'Former Member',
    writeOffType: w.write_off_type,
    netBalanceAtDeparture: toNum(w.net_balance_at_departure, 0),
    fundNetAtDeparture: toNum(w.fund_net_at_departure, 0),
    personalNetAtDeparture: toNum(w.personal_net_at_departure, 0),
    loanWriteOffAmount: toNum(w.loan_write_off_amount, 0),
    affectedMemberId: w.affected_member_id || undefined,
    affectedMemberName: w.affected_member_name || undefined,
    departureReason: w.departure_reason,
    notes: w.notes || '',
    departedAt: w.departed_at,
    createdAt: w.created_at,
  }));

  const groupLedgerSnapshots: GroupLedgerOpeningSnapshot[] = (
    raw.groupLedgerSnapshots || []
  ).map((s) => ({
    groupId: s.group_id,
    archivedThroughDate: s.archived_through_date.slice(0, 10),
    openingFormerMemberContributions: toNum(s.opening_former_member_contributions, 0),
    openingFundAdded: toNum(s.opening_fund_added, 0),
    openingFundDeducted: toNum(s.opening_fund_deducted, 0),
    openingFundReturned: toNum(s.opening_fund_returned, 0),
    openingTotalExpenses: toNum(s.opening_total_expenses, 0),
    openingPaidFromFund: toNum(s.opening_paid_from_fund, 0),
    openingTotalPaidPersonally: toNum(s.opening_total_paid_personally, 0),
    openingLoanTotalIssued: toNum(s.opening_loan_total_issued, 0),
    openingLoanTotalRepaid: toNum(s.opening_loan_total_repaid, 0),
    openingLoanTotalWrittenOffDebt: toNum(s.opening_loan_total_written_off_debt, 0),
    openingLoanSettledCount: Number(s.opening_loan_settled_count || 0),
    openingLoanWrittenOffCount: Number(s.opening_loan_written_off_count || 0),
  }));

  const groupFundSnapshots: GroupFundOpeningSnapshot[] = (
    raw.groupFundSnapshots || []
  ).map((s) => ({
    groupId: s.group_id,
    fundId: s.fund_id,
    archivedThroughDate: s.archived_through_date.slice(0, 10),
    openingAdded: toNum(s.opening_added, 0),
    openingMemberAdded: toNum(s.opening_member_added, 0),
    openingMemberDeducted: toNum(s.opening_member_deducted, 0),
    openingDeducted: toNum(s.opening_deducted, 0),
    openingReturned: toNum(s.opening_returned, 0),
    openingSpent: toNum(s.opening_spent, 0),
  }));

  const memberFundSnapshots: MemberFundOpeningSnapshot[] = (
    raw.memberFundSnapshots || []
  ).map((s) => ({
    groupId: s.group_id,
    fundId: s.fund_id,
    memberId: s.member_id,
    archivedThroughDate: s.archived_through_date.slice(0, 10),
    openingMemberAdded: toNum(s.opening_member_added, 0),
    openingMemberDeducted: toNum(s.opening_member_deducted, 0),
  }));

  const memberLedgerSnapshots: MemberLedgerOpeningSnapshot[] = (
    raw.memberLedgerSnapshots || []
  ).map((s) => ({
    groupId: s.group_id,
    memberId: s.member_id,
    archivedThroughDate: s.archived_through_date.slice(0, 10),
    openingPersonalPayments: toNum(s.opening_personal_payments, 0),
    openingFairShare: toNum(s.opening_fair_share, 0),
    openingFundReturnsReceived: toNum(s.opening_fund_returns_received, 0),
    openingLentOriginal: toNum(s.opening_lent_original, 0),
    openingLentRepaid: toNum(s.opening_lent_repaid, 0),
    openingLentWrittenOff: toNum(s.opening_lent_written_off, 0),
    openingBorrowedOriginal: toNum(s.opening_borrowed_original, 0),
    openingBorrowedRepaid: toNum(s.opening_borrowed_repaid, 0),
    openingBorrowedWrittenOff: toNum(s.opening_borrowed_written_off, 0),
  }));

  const settlementPairSnapshots: MemberSettlementPairOpeningSnapshot[] = (
    raw.settlementPairSnapshots || []
  ).map((s) => ({
    groupId: s.group_id,
    fromMemberId: s.from_member_id,
    toMemberId: s.to_member_id,
    archivedThroughDate: s.archived_through_date.slice(0, 10),
    openingAmount: toNum(s.opening_amount, 0),
  }));

  return {
    groups,
    groupFunds,
    contributions,
    fundRequests,
    fundAdjustments,
    expenses,
    loans,
    settlementTransfers,
    activities,
    departedWriteOffs,
    archiveSnapshots: {
      groupLedgerSnapshots,
      groupFundSnapshots,
      memberFundSnapshots,
      memberLedgerSnapshots,
      settlementPairSnapshots,
    },
  };
}

function getClientOrThrow(client: SupabaseClient | null): SupabaseClient {
  if (!client) {
    throw new Error(
      'Supabase is not configured. Add VITE_SUPABASE_URL and VITE_SUPABASE_ANON_KEY to your environment.'
    );
  }
  return client;
}

interface RoomSplitProfileRpcResponse {
  found?: boolean;
  expired?: boolean;
  success?: boolean;
  profile?: DbProfileRow | null;
  message?: string;
}

function extractProfileRpcResult(data: unknown): {
  profileRow: DbProfileRow | null;
  expired: boolean;
  message?: string;
  explicitlyMissing: boolean;
} {
  if (!data || typeof data !== 'object') {
    return { profileRow: null, expired: false, explicitlyMissing: true };
  }

  const record = data as RoomSplitProfileRpcResponse & Partial<DbProfileRow>;
  if ('found' in record || 'profile' in record || 'expired' in record || 'success' in record) {
    const expired = Boolean(record.expired);
    const hasProfile =
      record.profile &&
      typeof record.profile === 'object' &&
      typeof record.profile.id === 'string' &&
      typeof record.profile.name === 'string';
    const explicitlyMissing =
      record.found === false ||
      record.success === false ||
      (!expired && !hasProfile);

    return {
      profileRow: hasProfile ? (record.profile as DbProfileRow) : null,
      expired,
      message: typeof record.message === 'string' ? record.message : undefined,
      explicitlyMissing,
    };
  }

  if (typeof record.id === 'string' && typeof record.name === 'string') {
    return {
      profileRow: record as DbProfileRow,
      expired: false,
      explicitlyMissing: false,
    };
  }

  return { profileRow: null, expired: false, explicitlyMissing: true };
}

export async function getCurrentSessionAndProfile(
  clerkAuth?: ClerkAuthAdapter | null,
  client: SupabaseClient | null = defaultSupabase
): Promise<{ userId: string | null; profile: UserAccount | null }> {
  if (!client || !clerkAuth || !clerkAuth.isLoaded || !clerkAuth.isSignedIn) {
    return { userId: null, profile: null };
  }

  const token = await clerkAuth.getToken();
  if (!token) {
    return { userId: null, profile: null };
  }

  const { data, error } = await client.rpc('get_my_roomsplit_profile');
  if (error || !data) {
    if (!error) {
      await clerkAuth.signOut();
    }
    return { userId: null, profile: null };
  }

  const parsed = extractProfileRpcResult(data);
  if (parsed.expired || !parsed.profileRow) {
    await clerkAuth.signOut();
    return { userId: null, profile: null };
  }

  const profile = mapProfileRow(parsed.profileRow);
  if (isAccountExpired(profile.accountExpiresAt)) {
    await clerkAuth.signOut();
    return { userId: null, profile: null };
  }

  // Enforce server-side forced logout barrier (e.g., when a 3-month inactive group is deleted)
  if (profile.forceLogoutAfter) {
    const forceMs = toEpochMs(profile.forceLogoutAfter);
    const sessionMs = toEpochMs(clerkAuth.sessionCreatedAt);
    if (forceMs > 0 && (!sessionMs || sessionMs <= forceMs)) {
      await clerkAuth.signOut();
      return { userId: null, profile: null };
    }
  }

  return {
    userId: profile.id,
    profile,
  };
}

export async function registerWithUsernameAndPassword(
  fullName: string,
  username: string,
  password: string,
  universityStage: UniversityStage,
  clerkAuth?: ClerkAuthAdapter | null,
  client: SupabaseClient | null = defaultSupabase
): Promise<{ success: boolean; account?: UserAccount; message?: string }> {
  try {
    const cleanName = sanitizeText(fullName, 80);
    if (!cleanName) {
      return { success: false, message: 'Please enter your full name.' };
    }

    const usernameCheck = validateUsername(username);
    if (!usernameCheck.valid) {
      return {
        success: false,
        message:
          usernameCheck.reason === 'too_short' || usernameCheck.reason === 'too_long'
            ? 'Username must be between 3 and 30 characters.'
            : 'Username can only contain letters, numbers, dots, underscores, and hyphens.',
      };
    }

    const passCheck = validateAccountPassword(password);
    if (!passCheck.valid) {
      return {
        success: false,
        message:
          passCheck.reason === 'too_long'
            ? 'Password is too long.'
            : 'Password must be at least 6 characters long.',
      };
    }

    if (!isValidUniversityStage(universityStage)) {
      return { success: false, message: 'Please select your university stage (Stage 1–Stage 4).' };
    }

    const sb = getClientOrThrow(client);
    if (!clerkAuth || !clerkAuth.isLoaded) {
      return {
        success: false,
        message: 'Authentication service is still loading. Please try again in a moment.',
      };
    }

    // 1. Register user securely in Clerk with username + password only
    const clerkSignUp = await clerkAuth.signUpWithUsernameAndPassword(
      usernameCheck.clean,
      password
    );
    if (!clerkSignUp.success) {
      return {
        success: false,
        message: clerkSignUp.message || 'Unable to create account.',
      };
    }

    // 2. Provision RoomSplit profile UUID mapped to verified Clerk JWT `sub`
    const { data: regData, error: regErr } = await sb.rpc('register_roomsplit_account', {
      p_full_name: cleanName,
      p_username: usernameCheck.clean,
      p_university_stage: universityStage,
    });

    const regRes = regData as { success?: boolean; profile?: DbProfileRow; message?: string } | null;
    if (regErr || !regRes?.success || !regRes.profile) {
      try {
        await clerkAuth.signOut();
      } catch {
        // Ignore cleanup sign-out failure
      }
      return {
        success: false,
        message: regRes?.message || getSafeSupabaseError(regErr, 'Could not save account profile.'),
      };
    }

    return {
      success: true,
      account: mapProfileRow(regRes.profile),
    };
  } catch (err) {
    return { success: false, message: getSafeSupabaseError(err, 'Unable to create account.') };
  }
}

export async function loginWithUsernameAndPassword(
  username: string,
  password: string,
  clerkAuth?: ClerkAuthAdapter | null,
  client: SupabaseClient | null = defaultSupabase
): Promise<{ success: boolean; account?: UserAccount; message?: string }> {
  try {
    const cleanUsername = username.trim();
    if (!cleanUsername || !password) {
      return { success: false, message: 'Please enter both username and password.' };
    }

    const sb = getClientOrThrow(client);
    if (!clerkAuth || !clerkAuth.isLoaded) {
      return {
        success: false,
        message: 'Authentication service is still loading. Please try again in a moment.',
      };
    }

    // 1. Authenticate username + password via Clerk
    const clerkSignIn = await clerkAuth.signInWithUsernameAndPassword(cleanUsername, password);
    if (!clerkSignIn.success) {
      return {
        success: false,
        message: clerkSignIn.message || 'Invalid username or password.',
      };
    }

    // 2. Load RoomSplit profile UUID via verified Clerk JWT (`get_my_roomsplit_profile`)
    const { data, error: profileErr } = await sb.rpc('get_my_roomsplit_profile');
    if (profileErr || !data) {
      await clerkAuth.signOut();
      return {
        success: false,
        message: getSafeSupabaseError(profileErr, 'Could not load your account profile.'),
      };
    }

    const parsed = extractProfileRpcResult(data);
    if (parsed.expired) {
      await clerkAuth.signOut();
      return {
        success: false,
        message:
          parsed.message ||
          'This university account has expired and can no longer access RoomSplit.',
      };
    }

    if (!parsed.profileRow) {
      await clerkAuth.signOut();
      return {
        success: false,
        message: parsed.message || 'Could not load your account profile.',
      };
    }

    const mapped = mapProfileRow(parsed.profileRow);
    if (isAccountExpired(mapped.accountExpiresAt)) {
      await clerkAuth.signOut();
      return {
        success: false,
        message: 'This university account has expired and can no longer access RoomSplit.',
      };
    }

    return {
      success: true,
      account: mapped,
    };
  } catch (err) {
    return { success: false, message: getSafeSupabaseError(err, 'Invalid username or password.') };
  }
}

export async function updateUserProfile(
  name: string,
  phone: string,
  roomNumber: string,
  universityStage?: UniversityStage,
  client: SupabaseClient | null = defaultSupabase
): Promise<{ success: boolean; account?: UserAccount; message?: string }> {
  try {
    const sb = getClientOrThrow(client);
    const { data, error } = await sb.rpc('update_roomsplit_profile', {
      p_name: name,
      p_phone: phone,
      p_room_number: roomNumber,
      p_university_stage: universityStage ?? null,
    });

    if (error || !data) {
      return { success: false, message: getSafeSupabaseError(error, 'Could not update profile.') };
    }

    const parsed = extractProfileRpcResult(data);
    if (parsed.explicitlyMissing || !parsed.profileRow) {
      return {
        success: false,
        message: parsed.message || 'Could not update profile.',
      };
    }

    return {
      success: true,
      account: mapProfileRow(parsed.profileRow),
    };
  } catch (err) {
    return { success: false, message: getSafeSupabaseError(err, 'Could not update profile.') };
  }
}

export async function fetchUserGroupsAndData(
  userId: string,
  client: SupabaseClient | null = defaultSupabase
): Promise<HydratedGroupBundle> {
  const empty: HydratedGroupBundle = {
    groups: [],
    groupFunds: [],
    contributions: [],
    fundRequests: [],
    fundAdjustments: [],
    expenses: [],
    loans: [],
    settlementTransfers: [],
    activities: [],
    departedWriteOffs: [],
    archiveSnapshots: {
      groupLedgerSnapshots: [],
      groupFundSnapshots: [],
      memberFundSnapshots: [],
      memberLedgerSnapshots: [],
      settlementPairSnapshots: [],
    },
  };
  if (!client || !userId) return empty;

  const [
    groupsRes,
    groupFundsRes,
    membersRes,
    contribRes,
    fundReqRes,
    fundAdjRes,
    expensesRes,
    loansRes,
    repaymentsRes,
    settlementsRes,
    activitiesRes,
    writeOffsRes,
    groupLedgerSnapsRes,
    groupFundSnapsRes,
    memberFundSnapsRes,
    memberLedgerSnapsRes,
    settlementPairSnapsRes,
  ] = await Promise.all([
    client.from('groups').select('*').order('created_at', { ascending: false }),
    client
      .from('group_funds')
      .select('*')
      .order('is_primary', { ascending: false })
      .order('created_at', { ascending: true }),
    client.from('group_members').select('*').order('joined_at', { ascending: true }),
    client.from('contributions').select('*'),
    client.from('fund_requests').select('*').order('created_at', { ascending: false }),
    client.from('fund_adjustments').select('*').order('created_at', { ascending: false }),
    client.from('expenses').select('*').order('created_at', { ascending: false }),
    client.from('personal_loans').select('*').order('created_at', { ascending: false }),
    client.from('loan_repayments').select('*').order('created_at', { ascending: false }),
    client.from('settlement_transfers').select('*').order('created_at', { ascending: false }),
    client.from('activities').select('*').order('created_at', { ascending: false }),
    client
      .from('departed_member_write_offs')
      .select('*')
      .order('created_at', { ascending: false }),
    client.from('group_ledger_opening_snapshots').select('*'),
    client.from('group_fund_opening_snapshots').select('*'),
    client.from('member_fund_opening_snapshots').select('*'),
    client.from('member_ledger_opening_snapshots').select('*'),
    client.from('member_settlement_pair_opening_snapshots').select('*'),
  ]);

  const firstError = [
    groupsRes.error,
    groupFundsRes.error,
    membersRes.error,
    contribRes.error,
    fundReqRes.error,
    fundAdjRes.error,
    expensesRes.error,
    loansRes.error,
    repaymentsRes.error,
    settlementsRes.error,
    activitiesRes.error,
  ].find(Boolean);

  if (firstError) {
    throw new Error(getSafeSupabaseError(firstError));
  }

  const isMissingTableError = (err: { code?: string; message?: string } | null | undefined): boolean => {
    if (!err) return false;
    const msg = String(err.message || '').toLowerCase();
    return (
      err.code === '42P01' ||
      err.code === 'PGRST205' ||
      msg.includes('does not exist') ||
      msg.includes('schema cache')
    );
  };

  // Gracefully degrade if optional migration tables (014 write-offs or 021 archive snapshots) are absent
  for (const optErr of [
    writeOffsRes.error,
    groupLedgerSnapsRes.error,
    groupFundSnapsRes.error,
    memberFundSnapsRes.error,
    memberLedgerSnapsRes.error,
    settlementPairSnapsRes.error,
  ]) {
    if (optErr && !isMissingTableError(optErr)) {
      throw new Error(getSafeSupabaseError(optErr));
    }
  }

  return mapDatabaseRowsToDomainState({
    groups: (groupsRes.data || []) as DbGroupRow[],
    groupFunds: (groupFundsRes.data || []) as DbGroupFundRow[],
    members: (membersRes.data || []) as DbGroupMemberRow[],
    contributions: (contribRes.data || []) as DbContributionRow[],
    fundRequests: (fundReqRes.data || []) as DbFundRequestRow[],
    fundAdjustments: (fundAdjRes.data || []) as DbFundAdjustmentRow[],
    expenses: (expensesRes.data || []) as DbExpenseRow[],
    loans: (loansRes.data || []) as DbLoanRow[],
    repayments: (repaymentsRes.data || []) as DbLoanRepaymentRow[],
    settlements: (settlementsRes.data || []) as DbSettlementTransferRow[],
    activities: (activitiesRes.data || []) as DbActivityRow[],
    departedWriteOffs: isMissingTableError(writeOffsRes.error)
      ? []
      : ((writeOffsRes.data || []) as DbDepartedWriteOffRow[]),
    groupLedgerSnapshots: isMissingTableError(groupLedgerSnapsRes.error)
      ? []
      : ((groupLedgerSnapsRes.data || []) as DbGroupLedgerOpeningSnapshotRow[]),
    groupFundSnapshots: isMissingTableError(groupFundSnapsRes.error)
      ? []
      : ((groupFundSnapsRes.data || []) as DbGroupFundOpeningSnapshotRow[]),
    memberFundSnapshots: isMissingTableError(memberFundSnapsRes.error)
      ? []
      : ((memberFundSnapsRes.data || []) as DbMemberFundOpeningSnapshotRow[]),
    memberLedgerSnapshots: isMissingTableError(memberLedgerSnapsRes.error)
      ? []
      : ((memberLedgerSnapsRes.data || []) as DbMemberLedgerOpeningSnapshotRow[]),
    settlementPairSnapshots: isMissingTableError(settlementPairSnapsRes.error)
      ? []
      : ((settlementPairSnapsRes.data || []) as DbMemberSettlementPairOpeningSnapshotRow[]),
  });
}

export async function createGroupRpc(
  name: string,
  password: string,
  initialFund: number,
  currency: 'IQD' | 'USD' | 'EUR',
  description: string,
  client: SupabaseClient | null = defaultSupabase
): Promise<{ success: boolean; groupId?: string; message?: string }> {
  try {
    const sb = getClientOrThrow(client);
    const { data, error } = await sb.rpc('create_roomsplit_group', {
      p_name: name,
      p_password: password,
      p_initial_fund: initialFund,
      p_currency: currency,
      p_description: description,
    });
    if (error) {
      return { success: false, message: getSafeSupabaseError(error, 'Unable to create group.') };
    }
    const res = data as { success?: boolean; group_id?: string; message?: string } | null;
    if (!res?.success || !res.group_id) {
      return { success: false, message: res?.message || 'Unable to create group.' };
    }
    return { success: true, groupId: res.group_id };
  } catch (err) {
    return { success: false, message: getSafeSupabaseError(err, 'Unable to create group.') };
  }
}

export async function joinGroupRpc(
  code: string,
  password: string,
  client: SupabaseClient | null = defaultSupabase
): Promise<{
  success: boolean;
  groupId?: string;
  message?: string;
  retryAfterSeconds?: number;
}> {
  try {
    const sb = getClientOrThrow(client);
    const { data, error } = await sb.rpc('join_roomsplit_group', {
      p_code: code,
      p_password: password,
    });
    if (error) {
      return { success: false, message: getSafeSupabaseError(error, 'Invalid room code or password.') };
    }
    const res = data as {
      success?: boolean;
      group_id?: string;
      message?: string;
      retry_after_seconds?: number;
    } | null;

    if (!res?.success || !res.group_id) {
      return {
        success: false,
        message: res?.message || 'Invalid room code or password.',
        retryAfterSeconds: res?.retry_after_seconds,
      };
    }

    return { success: true, groupId: res.group_id };
  } catch (err) {
    return { success: false, message: getSafeSupabaseError(err, 'Unable to join group.') };
  }
}

export async function leaveGroupMembershipRpc(
  groupId: string,
  client: SupabaseClient | null = defaultSupabase
): Promise<{ success: boolean; message?: string }> {
  try {
    const sb = getClientOrThrow(client);
    const { data, error } = await sb.rpc('leave_roomsplit_group', {
      p_group_id: groupId,
    });
    if (error) {
      return { success: false, message: getSafeSupabaseError(error, 'Unable to leave group.') };
    }
    const res = data as { success?: boolean; message?: string } | null;
    return {
      success: Boolean(res?.success),
      message: res?.message,
    };
  } catch (err) {
    return { success: false, message: getSafeSupabaseError(err, 'Unable to leave group.') };
  }
}

export async function updateGroupSettingsRpc(
  groupId: string,
  input: GroupSettingsUpdateInput,
  client: SupabaseClient | null = defaultSupabase
): Promise<{ success: boolean; message?: string }> {
  try {
    const sb = getClientOrThrow(client);
    const { data, error } = await sb.rpc('update_roomsplit_group_settings', {
      p_group_id: groupId,
      p_name: input.name ?? null,
      p_description: input.description ?? null,
      p_new_password: input.newPassword ?? null,
      p_expected_contribution: input.expectedContributionPerMember ?? null,
    });
    if (error) {
      return { success: false, message: getSafeSupabaseError(error) };
    }
    const res = data as { success?: boolean; message?: string } | null;
    return { success: Boolean(res?.success), message: res?.message };
  } catch (err) {
    return { success: false, message: getSafeSupabaseError(err) };
  }
}

export async function setMemberRoleRpc(
  groupId: string,
  targetUserId: string,
  role: 'co_admin' | 'member',
  client: SupabaseClient | null = defaultSupabase
): Promise<boolean> {
  try {
    const sb = getClientOrThrow(client);
    const { data, error } = await sb.rpc('set_roomsplit_member_role', {
      p_group_id: groupId,
      p_target_user_id: targetUserId,
      p_role: role,
    });
    if (error) return false;
    return Boolean(data);
  } catch {
    return false;
  }
}

export async function removeGroupMemberRpc(
  groupId: string,
  targetUserId: string,
  client: SupabaseClient | null = defaultSupabase
): Promise<{ success: boolean; message?: string }> {
  try {
    const sb = getClientOrThrow(client);
    const { data, error } = await sb.rpc('remove_roomsplit_member', {
      p_group_id: groupId,
      p_target_user_id: targetUserId,
    });
    if (error) {
      return { success: false, message: getSafeSupabaseError(error, 'Unable to remove member.') };
    }
    const res = data as { success?: boolean; message?: string } | null;
    return {
      success: Boolean(res?.success),
      message: res?.message,
    };
  } catch (err) {
    return { success: false, message: getSafeSupabaseError(err, 'Unable to remove member.') };
  }
}

export async function transferGroupOwnershipRpc(
  groupId: string,
  newOwnerId: string,
  client: SupabaseClient | null = defaultSupabase
): Promise<{ success: boolean; message?: string }> {
  try {
    const sb = getClientOrThrow(client);
    const { data, error } = await sb.rpc('transfer_roomsplit_ownership', {
      p_group_id: groupId,
      p_new_owner_id: newOwnerId,
    });
    if (error) {
      return {
        success: false,
        message: getSafeSupabaseError(error, 'Unable to transfer ownership.'),
      };
    }
    const res = data as { success?: boolean; message?: string } | null;
    return {
      success: Boolean(res?.success),
      message: res?.message,
    };
  } catch (err) {
    return {
      success: false,
      message: getSafeSupabaseError(err, 'Unable to transfer ownership.'),
    };
  }
}

export async function confirmContributionRpc(
  groupId: string,
  memberId: string,
  amount: number,
  notes?: string,
  client: SupabaseClient | null = defaultSupabase
): Promise<{ success: boolean; message: string }> {
  try {
    const sb = getClientOrThrow(client);
    const { data, error } = await sb.rpc('confirm_roomsplit_contribution', {
      p_group_id: groupId,
      p_member_id: memberId,
      p_amount: amount,
      p_notes: notes ?? null,
    });
    if (error) {
      return { success: false, message: getSafeSupabaseError(error) };
    }
    const res = data as { success?: boolean; message?: string } | null;
    return {
      success: Boolean(res?.success),
      message: res?.message || 'Unable to confirm contribution.',
    };
  } catch (err) {
    return { success: false, message: getSafeSupabaseError(err) };
  }
}

export async function submitFundRequestDirect(
  groupId: string,
  memberId: string,
  memberName: string,
  amount: number,
  notes?: string,
  client: SupabaseClient | null = defaultSupabase
): Promise<{ success: boolean; message: string }> {
  try {
    const sb = getClientOrThrow(client);
    const today = new Date().toISOString().split('T')[0];
    const { error } = await sb.from('fund_requests').insert({
      group_id: groupId,
      member_id: memberId,
      member_name: memberName,
      amount,
      notes: notes || null,
      status: 'pending',
      request_date: today,
    });
    if (error) {
      return { success: false, message: getSafeSupabaseError(error, 'Could not submit fund request.') };
    }
    return { success: true, message: 'Submitted fund request for Admin approval.' };
  } catch (err) {
    return { success: false, message: getSafeSupabaseError(err) };
  }
}

export async function updateFundRequestDirect(
  groupId: string,
  requestId: string,
  amount: number,
  notes?: string,
  client: SupabaseClient | null = defaultSupabase
): Promise<{ success: boolean; message: string }> {
  try {
    const sb = getClientOrThrow(client);
    const { data, error } = await sb.rpc('update_roomsplit_fund_request', {
      p_group_id: groupId,
      p_request_id: requestId,
      p_amount: amount,
      p_notes: notes || null,
    });

    if (error) {
      return {
        success: false,
        message: getSafeSupabaseError(error, 'Only your own pending requests can be edited.'),
      };
    }
    const res = data as { success?: boolean; message?: string } | null;
    return {
      success: Boolean(res?.success),
      message: res?.message || 'Only your own pending requests can be edited.',
    };
  } catch (err) {
    return { success: false, message: getSafeSupabaseError(err) };
  }
}

export async function cancelFundRequestDirect(
  groupId: string,
  requestId: string,
  client: SupabaseClient | null = defaultSupabase
): Promise<{ success: boolean; message: string }> {
  try {
    const sb = getClientOrThrow(client);
    const { data, error } = await sb.rpc('cancel_roomsplit_fund_request', {
      p_group_id: groupId,
      p_request_id: requestId,
    });

    if (error) {
      return {
        success: false,
        message: getSafeSupabaseError(error, 'Unable to cancel pending request.'),
      };
    }
    const res = data as { success?: boolean; message?: string } | null;
    return {
      success: Boolean(res?.success),
      message: res?.message || 'Unable to cancel pending request.',
    };
  } catch (err) {
    return { success: false, message: getSafeSupabaseError(err) };
  }
}

export async function reviewFundRequestRpc(
  requestId: string,
  decision: 'approved' | 'rejected',
  client: SupabaseClient | null = defaultSupabase
): Promise<{ success: boolean; message: string }> {
  try {
    const sb = getClientOrThrow(client);
    const { data, error } = await sb.rpc('approve_fund_request_atomic', {
      p_request_id: requestId,
      p_decision: decision,
    });
    if (error) {
      return { success: false, message: getSafeSupabaseError(error) };
    }
    const res = data as { success?: boolean; message?: string } | null;
    return {
      success: Boolean(res?.success),
      message: res?.message || 'Unable to process fund request.',
    };
  } catch (err) {
    return { success: false, message: getSafeSupabaseError(err) };
  }
}

export async function customizeGroupFundRpc(
  groupId: string,
  fundId: string,
  input: CustomizeFundInput,
  client: SupabaseClient | null = defaultSupabase
): Promise<{ success: boolean; message: string; fundId?: string }> {
  try {
    const sb = getClientOrThrow(client);
    const { data, error } = await sb.rpc('customize_roomsplit_fund', {
      p_group_id: groupId,
      p_fund_id: fundId,
      p_name: input.name,
      p_description: input.description ?? '',
      p_contribution_mode: input.contributionMode,
      p_expected_contribution: input.expectedContributionPerMember,
      p_member_targets: input.memberTargets ?? {},
      p_reason: input.reason ?? null,
    });
    if (error) {
      return { success: false, message: getSafeSupabaseError(error) };
    }
    const res = data as { success?: boolean; message?: string; fund_id?: string } | null;
    return {
      success: Boolean(res?.success),
      fundId: res?.fund_id,
      message: res?.message || 'Unable to customize group fund.',
    };
  } catch (err) {
    return { success: false, message: getSafeSupabaseError(err) };
  }
}

export async function createAdditionalFundRpc(
  groupId: string,
  input: CreateAdditionalFundInput,
  client: SupabaseClient | null = defaultSupabase
): Promise<{ success: boolean; message: string; fundId?: string }> {
  try {
    const sb = getClientOrThrow(client);
    const { data, error } = await sb.rpc('create_roomsplit_additional_fund', {
      p_group_id: groupId,
      p_name: input.name,
      p_description: input.description ?? '',
      p_contribution_mode: input.contributionMode,
      p_expected_contribution: input.expectedContributionPerMember,
      p_member_targets: input.memberTargets ?? {},
      p_initial_amount: input.initialAmount ?? 0,
      p_initial_reason: input.initialReason ?? null,
      p_fund_date: input.date ?? null,
    });
    if (error) {
      return { success: false, message: getSafeSupabaseError(error) };
    }
    const res = data as { success?: boolean; message?: string; fund_id?: string } | null;
    return {
      success: Boolean(res?.success),
      fundId: res?.fund_id,
      message: res?.message || 'Unable to create additional fund.',
    };
  } catch (err) {
    return { success: false, message: getSafeSupabaseError(err) };
  }
}

export async function manageMemberFundRpc(
  groupId: string,
  input: ManageMemberFundInput,
  client: SupabaseClient | null = defaultSupabase
): Promise<{ success: boolean; message: string; adjustmentId?: string }> {
  try {
    const sb = getClientOrThrow(client);
    const { data, error } = await sb.rpc('manage_roomsplit_member_fund', {
      p_group_id: groupId,
      p_fund_id: input.fundId,
      p_target_member_id: input.targetMemberId,
      p_action: input.action,
      p_amount: input.amount,
      p_reason: input.reason ?? '',
      p_action_date: input.date ?? null,
    });
    if (error) {
      return { success: false, message: getSafeSupabaseError(error) };
    }
    const res = data as { success?: boolean; message?: string; adjustment_id?: string } | null;
    return {
      success: Boolean(res?.success),
      adjustmentId: res?.adjustment_id,
      message: res?.message || 'Unable to update member fund.',
    };
  } catch (err) {
    return { success: false, message: getSafeSupabaseError(err) };
  }
}

export async function createFundAdjustmentRpc(
  groupId: string,
  adjustmentType: FundAdjustmentType,
  amount: number,
  reason: string,
  recipientId?: string,
  date?: string,
  client: SupabaseClient | null = defaultSupabase,
  fundId?: string
): Promise<{ success: boolean; message: string; adjustmentId?: string }> {
  try {
    const sb = getClientOrThrow(client);
    const { data, error } = await sb.rpc('create_roomsplit_fund_adjustment', {
      p_group_id: groupId,
      p_adjustment_type: adjustmentType,
      p_amount: amount,
      p_reason: reason,
      p_recipient_id: recipientId ?? null,
      p_adjustment_date: date ?? null,
      p_fund_id: fundId ?? null,
    });
    if (error) {
      return { success: false, message: getSafeSupabaseError(error) };
    }
    const res = data as {
      success?: boolean;
      message?: string;
      adjustment_id?: string;
    } | null;
    return {
      success: Boolean(res?.success),
      adjustmentId: res?.adjustment_id,
      message: res?.message || 'Unable to save fund adjustment.',
    };
  } catch (err) {
    return { success: false, message: getSafeSupabaseError(err) };
  }
}

export async function createExpenseRpc(
  groupId: string,
  expense: ExpenseInput,
  client: SupabaseClient | null = defaultSupabase
): Promise<{ success: boolean; message: string }> {
  try {
    const sb = getClientOrThrow(client);
    const { data, error } = await sb.rpc('create_roomsplit_expense', {
      p_group_id: groupId,
      p_amount: expense.amount,
      p_description: expense.description,
      p_expense_date: expense.date,
      p_shared_member_ids: expense.sharedMemberIds,
      p_payment_source: expense.paymentSource,
      p_paid_from_group_fund: expense.paidFromGroupFund,
      p_personal_payer_id: expense.personalPayerId ?? null,
      p_paid_personally: expense.paidPersonally,
      p_purchaser_id: expense.purchaserId ?? null,
      p_personal_allocations: expense.personalAllocations ?? [],
      p_fund_id: expense.fundId ?? null,
    });
    if (error) {
      return { success: false, message: getSafeSupabaseError(error) };
    }
    const res = data as { success?: boolean; message?: string } | null;
    return {
      success: Boolean(res?.success),
      message: res?.message || 'Unable to save expense.',
    };
  } catch (err) {
    return { success: false, message: getSafeSupabaseError(err) };
  }
}

export async function updateExpenseRpc(
  expenseId: string,
  expense: ExpenseInput,
  client: SupabaseClient | null = defaultSupabase
): Promise<{ success: boolean; message: string }> {
  try {
    const sb = getClientOrThrow(client);
    const { data, error } = await sb.rpc('update_roomsplit_expense', {
      p_expense_id: expenseId,
      p_amount: expense.amount,
      p_description: expense.description,
      p_expense_date: expense.date,
      p_shared_member_ids: expense.sharedMemberIds,
      p_payment_source: expense.paymentSource,
      p_paid_from_group_fund: expense.paidFromGroupFund,
      p_personal_payer_id: expense.personalPayerId ?? null,
      p_paid_personally: expense.paidPersonally,
      p_purchaser_id: expense.purchaserId ?? null,
      p_personal_allocations: expense.personalAllocations ?? [],
      p_fund_id: expense.fundId ?? null,
    });
    if (error) {
      return { success: false, message: getSafeSupabaseError(error) };
    }
    const res = data as { success?: boolean; message?: string } | null;
    return {
      success: Boolean(res?.success),
      message: res?.message || 'Unable to update expense.',
    };
  } catch (err) {
    return { success: false, message: getSafeSupabaseError(err) };
  }
}

export async function deleteExpenseRpc(
  expenseId: string,
  client: SupabaseClient | null = defaultSupabase
): Promise<{ success: boolean; message: string }> {
  try {
    const sb = getClientOrThrow(client);
    const { data, error } = await sb.rpc('delete_roomsplit_expense', {
      p_expense_id: expenseId,
    });
    if (error) {
      return { success: false, message: getSafeSupabaseError(error) };
    }
    const res = data as { success?: boolean; message?: string } | null;
    return {
      success: Boolean(res?.success),
      message: res?.message || 'Unable to delete expense.',
    };
  } catch (err) {
    return { success: false, message: getSafeSupabaseError(err) };
  }
}

export async function createLoanRpc(
  groupId: string,
  borrowerId: string,
  lenderId: string,
  amount: number,
  description: string,
  date: string,
  client: SupabaseClient | null = defaultSupabase
): Promise<{ success: boolean; message: string }> {
  try {
    const sb = getClientOrThrow(client);
    const { data, error } = await sb.rpc('create_roomsplit_loan', {
      p_group_id: groupId,
      p_borrower_id: borrowerId,
      p_lender_id: lenderId,
      p_amount: amount,
      p_description: description,
      p_loan_date: date,
    });
    if (error) {
      return { success: false, message: getSafeSupabaseError(error) };
    }
    const res = data as { success?: boolean; message?: string } | null;
    return {
      success: Boolean(res?.success),
      message: res?.message || 'Unable to record loan.',
    };
  } catch (err) {
    return { success: false, message: getSafeSupabaseError(err) };
  }
}

export async function submitLoanRepaymentRpc(
  loanId: string,
  amount: number,
  date: string,
  note?: string,
  client: SupabaseClient | null = defaultSupabase
): Promise<{ success: boolean; message: string }> {
  try {
    const sb = getClientOrThrow(client);
    const { data, error } = await sb.rpc('submit_roomsplit_loan_repayment', {
      p_loan_id: loanId,
      p_amount: amount,
      p_repayment_date: date,
      p_note: note ?? null,
    });
    if (error) {
      return { success: false, message: getSafeSupabaseError(error) };
    }
    const res = data as { success?: boolean; message?: string } | null;
    return {
      success: Boolean(res?.success),
      message: res?.message || 'Unable to submit repayment.',
    };
  } catch (err) {
    return { success: false, message: getSafeSupabaseError(err) };
  }
}

export async function reviewLoanRepaymentRpc(
  repaymentId: string,
  decision: 'confirmed' | 'rejected',
  client: SupabaseClient | null = defaultSupabase
): Promise<{ success: boolean; message: string }> {
  try {
    const sb = getClientOrThrow(client);
    const { data, error } = await sb.rpc('review_roomsplit_loan_repayment', {
      p_repayment_id: repaymentId,
      p_decision: decision,
    });
    if (error) {
      return { success: false, message: getSafeSupabaseError(error) };
    }
    const res = data as { success?: boolean; message?: string } | null;
    return {
      success: Boolean(res?.success),
      message: res?.message || 'Unable to review repayment.',
    };
  } catch (err) {
    return { success: false, message: getSafeSupabaseError(err) };
  }
}


export async function recordSettlementRpc(
  groupId: string,
  fromMemberId: string,
  toMemberId: string,
  amount: number,
  client: SupabaseClient | null = defaultSupabase
): Promise<{ success: boolean; message: string }> {
  try {
    const sb = getClientOrThrow(client);
    const { data, error } = await sb.rpc('record_roomsplit_settlement', {
      p_group_id: groupId,
      p_from_member_id: fromMemberId,
      p_to_member_id: toMemberId,
      p_amount: amount,
    });
    if (error) {
      return { success: false, message: getSafeSupabaseError(error) };
    }
    const res = data as { success?: boolean; message?: string } | null;
    return {
      success: Boolean(res?.success),
      message: res?.message || 'Unable to record settlement.',
    };
  } catch (err) {
    return { success: false, message: getSafeSupabaseError(err) };
  }
}

export function subscribeToGroupChanges(
  userId: string | null,
  onSyncNeeded: () => void,
  client: SupabaseClient | null = defaultSupabase
): () => void {
  if (!client || !userId) return () => {};

  let debounceTimer: ReturnType<typeof setTimeout> | null = null;
  const trigger = () => {
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
      onSyncNeeded();
    }, 250);
  };

  const tables = [
    'groups',
    'group_funds',
    'group_members',
    'contributions',
    'fund_requests',
    'fund_adjustments',
    'expenses',
    'personal_loans',
    'loan_repayments',
    'settlement_transfers',
    'activities',
    'departed_member_write_offs',
    'group_ledger_opening_snapshots',
    'group_fund_opening_snapshots',
    'member_fund_opening_snapshots',
    'member_ledger_opening_snapshots',
    'member_settlement_pair_opening_snapshots',
  ];

  let channel: RealtimeChannel = client.channel(`roomsplit-user-${userId}`);
  for (const table of tables) {
    channel = channel.on(
      'postgres_changes',
      { event: '*', schema: 'public', table },
      trigger
    );
  }
  channel = channel.on(
    'postgres_changes',
    { event: '*', schema: 'public', table: 'profiles', filter: `id=eq.${userId}` },
    trigger
  );
  channel.subscribe();

  return () => {
    if (debounceTimer) clearTimeout(debounceTimer);
    client.removeChannel(channel);
  };
}
