export type MemberRole = 'main_admin' | 'co_admin' | 'member';

export type UniversityStage = 'Stage 1' | 'Stage 2' | 'Stage 3' | 'Stage 4';

export interface Member {
  id: string;
  name: string;
  username?: string;
  universityStage?: UniversityStage;
  accountExpiresAt?: string;
  joinedAt?: string;
  phone: string;
  roomNumber: string;
  role: MemberRole;
}

export interface UserAccount {
  id: string;
  name: string;
  username?: string;
  universityStage?: UniversityStage;
  accountExpiresAt?: string;
  lastActivityAt?: string;
  forceLogoutAfter?: string;
  phone: string;
  roomNumber: string;
  createdAt: string;
}

export interface LifecycleOwnershipTransferPlan {
  groupId: string;
  groupName: string;
  previousOwnerId: string;
  newOwnerId: string;
  newOwnerName: string;
  newOwnerPreviousRole: MemberRole;
}

export interface LifecycleMembershipRemovalPlan {
  groupId: string;
  groupName: string;
  userId: string;
  userName: string;
  reason?: 'stage_expired' | 'user_inactivity_5m';
}

export interface LifecycleInactiveAccountPlan {
  userId: string;
  clerkUserId?: string;
  name: string;
  username?: string;
  lastActivityAt: string;
}

export interface LifecycleGroupDeletionPlan {
  groupId: string;
  groupName: string;
  code: string;
  reason?: 'group_inactivity_3m' | 'no_active_members';
  lastActivityAt?: string;
}

export interface LifecycleLoggedOutUserPlan {
  userId: string;
  clerkUserId?: string;
  name: string;
  username?: string;
  groupId: string;
  groupName: string;
  reason: 'group_inactivity_3m';
}

export interface LifecycleCleanupReport {
  success: boolean;
  dryRun: boolean;
  asOfDate: string;
  expiredAccounts: Array<{
    userId: string;
    name: string;
    username?: string;
    universityStage?: UniversityStage;
    accountExpiresAt: string;
  }>;
  inactiveAccounts?: LifecycleInactiveAccountPlan[];
  ownershipTransfers: LifecycleOwnershipTransferPlan[];
  membershipRemovals: LifecycleMembershipRemovalPlan[];
  groupsToDelete: LifecycleGroupDeletionPlan[];
  inactiveGroupsToDelete?: LifecycleGroupDeletionPlan[];
  loggedOutUsers?: LifecycleLoggedOutUserPlan[];
  preservedGroups: Array<{
    groupId: string;
    groupName: string;
    remainingActiveCount: number;
  }>;
  writeOffsRecorded?: Array<{
    groupId: string;
    formerMemberId: string;
    writeOffType: DepartedWriteOffType;
    netBalanceAtDeparture?: number;
    loanWriteOffAmount?: number;
  }>;
  counts: {
    expiredAccounts: number;
    inactiveAccounts?: number;
    ownershipTransfers: number;
    membershipRemovals: number;
    groupsDeleted: number;
    inactiveGroupsDeleted?: number;
    loggedOutUsers?: number;
    groupsPreserved: number;
    writeOffsRecorded?: number;
  };
}

export interface AuthSession {
  groupId: string;
  memberId: string;
  token: string;
  issuedAt: number;
  expiresAt: number;
}

export interface GroupSettingsUpdateInput {
  name?: string;
  description?: string;
  newPassword?: string;
  expectedContributionPerMember?: number;
}

export interface Group {
  id: string;
  name: string;
  code: string; // e.g. RS-7K9M2P
  passwordHash?: string;
  passwordSalt?: string;
  passwordAlgorithm?: 'PBKDF2-SHA256';
  initialFund: number; // e.g. 50000 IQD
  description?: string;
  campus?: string;
  currency: 'IQD' | 'USD' | 'EUR';
  mainAdminId: string;
  coAdminIds: string[];
  members: Member[];
  expectedContributionPerMember?: number; // e.g. 10000 IQD
  isArchived?: boolean;
  archivedThroughDate?: string;
  lastActivityAt?: string;
}

export type ContributionStatus = 'pending' | 'partially_paid' | 'fully_paid';

export interface Contribution {
  id: string;
  groupId: string;
  memberId: string;
  memberName: string;
  expectedAmount: number;
  confirmedAmount: number;
  status: ContributionStatus;
  confirmedByAdminId?: string;
  confirmedByAdminName?: string;
  confirmedAt?: string;
  notes?: string;
}

export type FundRequestStatus = 'pending' | 'approved' | 'rejected';

export interface FundRequest {
  id: string;
  groupId: string;
  memberId: string;
  memberName: string;
  amount: number;
  notes?: string;
  status: FundRequestStatus;
  date: string;
  createdAt: string;
  reviewedByAdminId?: string;
  reviewedByAdminName?: string;
  reviewedAt?: string;
}

export type FundContributionMode = 'equal' | 'custom' | 'flexible';

export interface GroupFund {
  id: string;
  groupId: string;
  name: string;
  description?: string;
  isPrimary: boolean;
  contributionMode: FundContributionMode;
  expectedContributionPerMember: number;
  memberTargets?: Record<string, number>;
  createdById?: string;
  createdByName?: string;
  updatedById?: string;
  updatedByName?: string;
  createdAt?: string;
  updatedAt?: string;
}

export interface GroupFundSummary {
  fund: GroupFund;
  availableBalance: number;
  totalAdded: number;
  totalMemberAdded: number;
  totalMemberDeducted: number;
  totalDeducted: number;
  totalReturned: number;
  totalSpent: number;
  memberNetContributions: Record<string, number>;
}

export interface CustomizeFundInput {
  name: string;
  description?: string;
  contributionMode: FundContributionMode;
  expectedContributionPerMember: number;
  memberTargets?: Record<string, number>;
  reason?: string;
}

export interface CreateAdditionalFundInput {
  name: string;
  description?: string;
  contributionMode: FundContributionMode;
  expectedContributionPerMember: number;
  memberTargets?: Record<string, number>;
  initialAmount?: number;
  initialReason?: string;
  date?: string;
}

export type MemberFundActionType = 'add' | 'deduct' | 'set_target';

export interface ManageMemberFundInput {
  fundId: string;
  targetMemberId: string;
  action: MemberFundActionType;
  amount: number;
  reason: string;
  date?: string;
}

export type FundAdjustmentType =
  | 'add'
  | 'deduct'
  | 'return'
  | 'customize'
  | 'member_add'
  | 'member_deduct';

export interface FundAdjustment {
  id: string;
  groupId: string;
  fundId?: string;
  fundName?: string;
  type: FundAdjustmentType;
  amount: number;
  reason: string;
  date: string;
  createdById: string;
  createdByName: string;
  recipientId?: string;
  recipientName?: string;
  targetMemberId?: string;
  targetMemberName?: string;
  metadata?: Record<string, unknown>;
  createdAt: string;
}

export type PaymentSourceType = 'group_fund' | 'personal' | 'split_group_personal';

export interface ExpensePayerAllocation {
  memberId: string;
  memberName: string;
  amount: number;
}

export interface Expense {
  id: string;
  groupId: string;
  fundId?: string;
  fundName?: string;
  amount: number;
  description: string;
  date: string;
  sharedMemberIds: string[]; // members who share this expense
  paymentSource: PaymentSourceType;
  paidFromGroupFund: number;
  purchaserId?: string;
  purchaserName?: string;
  personalPayerId?: string;
  personalPayerName?: string;
  personalAllocations?: ExpensePayerAllocation[];
  paidPersonally: number;
  createdByMemberId: string;
  createdByName: string;
  createdAt: string;
}

export type ExpenseInput = Omit<
  Expense,
  'id' | 'groupId' | 'createdByMemberId' | 'createdByName' | 'createdAt'
>;

export type LoanRepaymentStatus = 'pending' | 'confirmed' | 'rejected';

export interface LoanRepayment {
  id: string;
  loanId: string;
  amount: number;
  date: string;
  note?: string;
  status: LoanRepaymentStatus;
  remainingAfter: number;
  submittedById?: string;
  reviewedById?: string;
  reviewedAt?: string;
  createdAt?: number;
}

export type DepartedWriteOffType =
  | 'uncollectible_debt'
  | 'forfeited_credit'
  | 'settled_cleanly'
  | 'loan_uncollectible'
  | 'loan_forfeited';

export interface DepartedMemberWriteOff {
  id: string;
  groupId: string;
  formerMemberId: string;
  displayName: string;
  writeOffType: DepartedWriteOffType;
  netBalanceAtDeparture: number;
  fundNetAtDeparture: number;
  personalNetAtDeparture: number;
  loanWriteOffAmount: number;
  affectedMemberId?: string;
  affectedMemberName?: string;
  departureReason: 'user_inactivity_5m' | 'stage_expired' | 'manual_removal';
  notes: string;
  departedAt: string;
  createdAt?: string;
}

export interface PersonalLoan {
  id: string;
  groupId: string;
  borrowerId: string;
  borrowerName: string;
  lenderId: string;
  lenderName: string;
  originalAmount: number;
  remainingAmount: number;
  writtenOffAmount?: number;
  description: string;
  date: string;
  status: 'active' | 'partially_repaid' | 'settled' | 'written_off';
  repayments: LoanRepayment[];
  createdAt?: number;
}

export type ActivityType =
  | 'contribution'
  | 'fund_adjustment'
  | 'shared_expense'
  | 'personal_loan'
  | 'loan_repayment'
  | 'settlement';

export interface ActivityItem {
  id: string;
  groupId: string;
  type: ActivityType;
  title: string;
  description: string;
  amount: number;
  actorName: string;
  targetName?: string;
  date: string;
  timestamp: number;
}

export interface MemberFinancialStats {
  member: Member;
  totalContribution: number;
  personalPayments: number;
  fairShare: number;
  fundReturnsReceived?: number;
  currentBalance: number; // positive = should receive; negative = owes; 0 = settled
  status: 'receive' | 'owes' | 'settled';
}

export interface SimplifiedSettlement {
  id: string;
  fromMemberId: string;
  fromMemberName: string;
  toMemberId: string;
  toMemberName: string;
  amount: number;
}

export interface SettlementTransfer {
  id: string;
  groupId: string;
  fromMemberId: string;
  toMemberId: string;
  amount: number;
  date: string;
  timestamp: number;
}

export interface GroupFinancialSummary {
  initialFund: number;
  totalContributions: number;
  totalFundAdded: number;
  totalFundDeducted: number;
  totalFundReturned: number;
  totalInitialAndCollected: number;
  totalExpenses: number;
  totalPaidFromGroupFund: number;
  totalPaidPersonally: number;
  remainingGroupFund: number;
  memberStats: Record<string, MemberFinancialStats>;
  settlements: SimplifiedSettlement[];
  totalOwed: number;
  totalReceivable: number;
  activeLoanDebt: number;
  departedWriteOffs?: DepartedMemberWriteOff[];
  uncollectibleFromDeparted?: number;
  forfeitedByDeparted?: number;
}

export interface MemberLoanSummary {
  member: Member;
  lentOutOriginal: number;
  lentOutRepaid: number;
  lentOutRemaining: number;
  lentOutWrittenOff?: number;
  borrowedOriginal: number;
  borrowedRepaid: number;
  borrowedRemaining: number;
  borrowedWrittenOff?: number;
  netLoanBalance: number; // positive = owed to member, negative = member owes others
}

export interface PairwiseLoanBalance {
  id: string;
  fromMemberId: string;
  fromMemberName: string;
  toMemberId: string;
  toMemberName: string;
  amount: number;
}

export interface GroupLoanSummary {
  totalIssued: number;
  totalRepaid: number;
  totalActiveDebt: number;
  totalWrittenOffDebt?: number;
  activeCount: number;
  settledCount: number;
  writtenOffCount?: number;
  memberLoanStats: Record<string, MemberLoanSummary>;
  pairwiseBalances: PairwiseLoanBalance[];
}

export interface GroupLedgerOpeningSnapshot {
  groupId: string;
  archivedThroughDate: string;
  openingFormerMemberContributions: number;
  openingFundAdded: number;
  openingFundDeducted: number;
  openingFundReturned: number;
  openingTotalExpenses: number;
  openingPaidFromFund: number;
  openingTotalPaidPersonally: number;
  openingLoanTotalIssued: number;
  openingLoanTotalRepaid: number;
  openingLoanTotalWrittenOffDebt: number;
  openingLoanSettledCount: number;
  openingLoanWrittenOffCount: number;
}

export interface GroupFundOpeningSnapshot {
  groupId: string;
  fundId: string;
  archivedThroughDate: string;
  openingAdded: number;
  openingMemberAdded: number;
  openingMemberDeducted: number;
  openingDeducted: number;
  openingReturned: number;
  openingSpent: number;
}

export interface MemberFundOpeningSnapshot {
  groupId: string;
  fundId: string;
  memberId: string;
  archivedThroughDate: string;
  openingMemberAdded: number;
  openingMemberDeducted: number;
}

export interface MemberLedgerOpeningSnapshot {
  groupId: string;
  memberId: string;
  archivedThroughDate: string;
  openingPersonalPayments: number;
  openingFairShare: number;
  openingFundReturnsReceived: number;
  openingLentOriginal: number;
  openingLentRepaid: number;
  openingLentWrittenOff: number;
  openingBorrowedOriginal: number;
  openingBorrowedRepaid: number;
  openingBorrowedWrittenOff: number;
}

export interface MemberSettlementPairOpeningSnapshot {
  groupId: string;
  fromMemberId: string;
  toMemberId: string;
  archivedThroughDate: string;
  openingAmount: number;
}

export interface FinancialArchiveSnapshots {
  groupLedgerSnapshots?: GroupLedgerOpeningSnapshot[];
  groupFundSnapshots?: GroupFundOpeningSnapshot[];
  memberFundSnapshots?: MemberFundOpeningSnapshot[];
  memberLedgerSnapshots?: MemberLedgerOpeningSnapshot[];
  settlementPairSnapshots?: MemberSettlementPairOpeningSnapshot[];
}
