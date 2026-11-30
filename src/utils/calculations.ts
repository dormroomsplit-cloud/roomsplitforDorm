import {
  Group,
  GroupFund,
  GroupFundSummary,
  Contribution,
  Expense,
  FundAdjustment,
  PersonalLoan,
  SettlementTransfer,
  MemberFinancialStats,
  SimplifiedSettlement,
  GroupFinancialSummary,
  MemberLoanSummary,
  PairwiseLoanBalance,
  GroupLoanSummary,
  DepartedMemberWriteOff,
  FinancialArchiveSnapshots,
  GroupLedgerOpeningSnapshot,
  GroupFundOpeningSnapshot,
  MemberFundOpeningSnapshot,
  MemberLedgerOpeningSnapshot,
  MemberSettlementPairOpeningSnapshot,
} from '../types';

/**
 * Calculates each member's allocated share of shared expenses.
 * If an expense is shared by specific members, only those members bear the cost equally.
 */
export function calculateMemberExpenseShare(
  memberId: string,
  expenses: Expense[],
  openingFairShare: number = 0
): number {
  return (
    openingFairShare +
    expenses.reduce((totalShare, expense) => {
      if (!expense.sharedMemberIds || expense.sharedMemberIds.length === 0) {
        return totalShare;
      }
      if (expense.sharedMemberIds.includes(memberId)) {
        const splitAmount = expense.amount / expense.sharedMemberIds.length;
        return totalShare + splitAmount;
      }
      return totalShare;
    }, 0)
  );
}

/**
 * Calculates total personal payments made by a specific member for shared expenses.
 * Supports multi-payer personalAllocations with backward compatibility for legacy single-payer records.
 */
export function calculateMemberPersonalPayments(
  memberId: string,
  expenses: Expense[],
  openingPersonalPayments: number = 0
): number {
  return (
    openingPersonalPayments +
    expenses.reduce((totalPaid, expense) => {
      if (Array.isArray(expense.personalAllocations) && expense.personalAllocations.length > 0) {
        const allocPaid = expense.personalAllocations.reduce((sum, alloc) => {
          if (alloc.memberId === memberId && alloc.amount > 0) {
            return sum + alloc.amount;
          }
          return sum;
        }, 0);
        return totalPaid + allocPaid;
      }
      if (expense.personalPayerId === memberId && expense.paidPersonally > 0) {
        return totalPaid + expense.paidPersonally;
      }
      return totalPaid;
    }, 0)
  );
}

/**
 * Calculates total confirmed contributions made by a member to the group fund.
 */
export function calculateMemberConfirmedContributions(
  memberId: string,
  contributions: Contribution[]
): number {
  return contributions
    .filter((c) => c.memberId === memberId)
    .reduce((sum, c) => sum + (c.confirmedAmount || 0), 0);
}

/**
 * Precision calculation for a member's net balance:
 * Formula: Confirmed contributions + Personal payments for shared expenses - Member's fair share of shared expenses.
 * Positive = member should receive money.
 * Negative = member owes money.
 * Zero = member is balanced.
 */
export function calculateMemberBalance(
  memberId: string,
  contributions: Contribution[],
  expenses: Expense[],
  memberSnapshot?: Pick<MemberLedgerOpeningSnapshot, 'openingPersonalPayments' | 'openingFairShare'>
): number {
  const confirmedContributions = calculateMemberConfirmedContributions(memberId, contributions);
  const personalPayments = calculateMemberPersonalPayments(
    memberId,
    expenses,
    memberSnapshot?.openingPersonalPayments || 0
  );
  const fairShare = calculateMemberExpenseShare(
    memberId,
    expenses,
    memberSnapshot?.openingFairShare || 0
  );

  return confirmedContributions + personalPayments - fairShare;
}

/**
 * Group fund balance:
 * Formula: Total confirmed contributions - Total expenses paid from group fund.
 * Note: Does not count personal payments as group fund expenditure.
 */
export function calculateGroupFundBalance(
  contributions: Contribution[],
  expenses: Expense[],
  openingLedger?: Pick<GroupLedgerOpeningSnapshot, 'openingFormerMemberContributions' | 'openingPaidFromFund'>
): number {
  const totalConfirmed =
    (openingLedger?.openingFormerMemberContributions || 0) +
    contributions.reduce((sum, c) => sum + (c.confirmedAmount || 0), 0);
  const totalPaidFromFund =
    (openingLedger?.openingPaidFromFund || 0) +
    expenses.reduce((sum, e) => sum + (e.paidFromGroupFund || 0), 0);
  return totalConfirmed - totalPaidFromFund;
}

interface ProportionalAllocationItem {
  id: string;
  weight: number;
  maxCap: number;
}

/**
 * Largest-remainder (Hamilton) proportional integer allocation where every item's
 * allocated amount is strictly bounded by [0, floor(maxCap)].
 */
function allocateProportionallyBounded(
  items: ProportionalAllocationItem[],
  targetTotal: number
): Record<string, number> {
  const result: Record<string, number> = {};
  if (items.length === 0 || targetTotal <= 0) {
    items.forEach((item) => {
      result[item.id] = 0;
    });
    return result;
  }

  const maxCaps = items.map((item) => Math.max(0, Math.floor(item.maxCap + 1e-9)));
  const totalMaxCap = maxCaps.reduce((s, c) => s + c, 0);
  const goal = Math.min(Math.max(0, Math.round(targetTotal)), totalMaxCap);

  const positiveWeights = items.map((item, idx) =>
    maxCaps[idx] > 0 ? Math.max(0, item.weight) : 0
  );
  const totalWeight = positiveWeights.reduce((s, w) => s + w, 0);

  if (goal <= 0 || totalWeight <= 0) {
    items.forEach((item) => {
      result[item.id] = 0;
    });
    return result;
  }

  const allocations = items.map((_, idx) => {
    if (positiveWeights[idx] <= 0) return 0;
    const exact = (positiveWeights[idx] / totalWeight) * goal;
    return Math.min(maxCaps[idx], Math.floor(exact + 1e-9));
  });

  let remaining = goal - allocations.reduce((s, a) => s + a, 0);

  if (remaining > 0) {
    const ranked = items
      .map((_, idx) => {
        const exact = (positiveWeights[idx] / totalWeight) * goal;
        const frac = Math.max(0, exact - Math.floor(exact + 1e-9));
        return {
          idx,
          frac,
          weight: positiveWeights[idx],
        };
      })
      .sort((a, b) => {
        if (Math.abs(b.frac - a.frac) > 1e-9) return b.frac - a.frac;
        if (Math.abs(b.weight - a.weight) > 1e-9) return b.weight - a.weight;
        return a.idx - b.idx;
      });

    for (const entry of ranked) {
      if (remaining <= 0) break;
      if (allocations[entry.idx] < maxCaps[entry.idx]) {
        allocations[entry.idx] += 1;
        remaining -= 1;
      }
    }

    let progress = true;
    while (remaining > 0 && progress) {
      progress = false;
      for (const entry of ranked) {
        if (remaining <= 0) break;
        if (allocations[entry.idx] < maxCaps[entry.idx]) {
          allocations[entry.idx] += 1;
          remaining -= 1;
          progress = true;
        }
      }
    }
  }

  items.forEach((item, idx) => {
    result[item.id] = allocations[idx];
  });
  return result;
}

/**
 * Simplest settlement algorithm minimizing peer-to-peer transfers.
 * Total owed always matches total receivable.
 */
export function calculateSimplifiedSettlements(
  memberStats: Record<string, MemberFinancialStats>,
  options?: {
    forfeitedByDeparted?: number;
    uncollectibleFromDeparted?: number;
    baseBalances?: Record<string, number>;
    netActivePaidByMember?: Record<string, number>;
  }
): SimplifiedSettlement[] {
  // Separate into debtors (< 0) and creditors (> 0)
  const debtors: { memberId: string; name: string; amountOwed: number }[] = [];
  const creditors: { memberId: string; name: string; amountReceivable: number }[] = [];

  Object.values(memberStats).forEach((stats) => {
    const net = Math.round(stats.currentBalance * 100) / 100;
    if (net < -0.5) {
      debtors.push({
        memberId: stats.member.id,
        name: stats.member.name,
        amountOwed: Math.abs(net),
      });
    } else if (net > 0.5) {
      creditors.push({
        memberId: stats.member.id,
        name: stats.member.name,
        amountReceivable: net,
      });
    }
  });

  if (debtors.length === 0 || creditors.length === 0) {
    return [];
  }

  const sumDebtors = debtors.reduce((s, d) => s + d.amountOwed, 0);
  const sumCreditors = creditors.reduce((s, c) => s + c.amountReceivable, 0);
  const hasHistoryContext =
    options?.baseBalances !== undefined && options?.netActivePaidByMember !== undefined;

  // When a departed member leaves a forfeited positive credit and multiple active debtors remain,
  // compute each debtor's proportional cap from pre-settlement balances and subtract active-to-active
  // transfers already paid so repeated Mark Paid updates never double-charge settled debtors, and use
  // bounded largest-remainder rounding so no debtor is ever assigned more than their actual balance.
  if (
    (options?.forfeitedByDeparted || 0) > 0.5 &&
    sumDebtors > sumCreditors + 0.5 &&
    sumDebtors > 0
  ) {
    const targetTotal = Math.round(sumCreditors);
    let handledFromBase = false;

    if (hasHistoryContext) {
      const baseDebtors: ProportionalAllocationItem[] = [];
      let baseSumCreditors = 0;

      Object.values(memberStats).forEach((stats) => {
        const baseBal = options!.baseBalances![stats.member.id] ?? stats.currentBalance;
        if (baseBal < -0.5) {
          const absBase = Math.abs(baseBal);
          baseDebtors.push({ id: stats.member.id, weight: absBase, maxCap: absBase });
        } else if (baseBal > 0.5) {
          baseSumCreditors += baseBal;
        }
      });

      const baseSumDebtors = baseDebtors.reduce((s, d) => s + d.weight, 0);
      if (baseSumDebtors > baseSumCreditors + 0.5 && baseSumDebtors > 0 && baseSumCreditors > 0.5) {
        const preCaps = allocateProportionallyBounded(baseDebtors, Math.round(baseSumCreditors));
        const maxCurrentOwed: Record<string, number> = {};

        debtors.forEach((d) => {
          maxCurrentOwed[d.memberId] = d.amountOwed;
          const netPaid = options!.netActivePaidByMember![d.memberId] || 0;
          if (preCaps[d.memberId] !== undefined) {
            const remainingShare = Math.max(0, Math.round((preCaps[d.memberId] - netPaid) * 100) / 100);
            d.amountOwed = Math.min(d.amountOwed, remainingShare);
          }
        });

        const allocatedSum = debtors.reduce((s, d) => s + d.amountOwed, 0);
        if (allocatedSum > targetTotal + 0.5) {
          const scaled = allocateProportionallyBounded(
            debtors.map((d) => ({ id: d.memberId, weight: d.amountOwed, maxCap: d.amountOwed })),
            targetTotal
          );
          debtors.forEach((d) => {
            d.amountOwed = scaled[d.memberId] ?? 0;
          });
        } else if (allocatedSum < targetTotal - 0.5) {
          const deficit = Math.round(targetTotal - allocatedSum);
          const headroomItems = debtors.map((d) => {
            const headroom = Math.max(0, maxCurrentOwed[d.memberId] - d.amountOwed);
            return { id: d.memberId, weight: headroom, maxCap: headroom };
          });
          const topUp = allocateProportionallyBounded(headroomItems, deficit);
          debtors.forEach((d) => {
            d.amountOwed = Math.min(maxCurrentOwed[d.memberId], d.amountOwed + (topUp[d.memberId] ?? 0));
          });
        }
        handledFromBase = true;
      }
    }

    if (!handledFromBase) {
      const alloc = allocateProportionallyBounded(
        debtors.map((d) => ({ id: d.memberId, weight: d.amountOwed, maxCap: d.amountOwed })),
        targetTotal
      );
      debtors.forEach((d) => {
        d.amountOwed = alloc[d.memberId] ?? 0;
      });
    }
  } else if (
    (options?.uncollectibleFromDeparted || 0) > 0.5 &&
    sumCreditors > sumDebtors + 0.5 &&
    sumCreditors > 0
  ) {
    const targetTotal = Math.round(sumDebtors);
    let handledFromBase = false;

    if (hasHistoryContext) {
      const baseCreditors: ProportionalAllocationItem[] = [];
      let baseSumDebtors = 0;

      Object.values(memberStats).forEach((stats) => {
        const baseBal = options!.baseBalances![stats.member.id] ?? stats.currentBalance;
        if (baseBal > 0.5) {
          baseCreditors.push({ id: stats.member.id, weight: baseBal, maxCap: baseBal });
        } else if (baseBal < -0.5) {
          baseSumDebtors += Math.abs(baseBal);
        }
      });

      const baseSumCreditors = baseCreditors.reduce((s, c) => s + c.weight, 0);
      if (baseSumCreditors > baseSumDebtors + 0.5 && baseSumCreditors > 0 && baseSumDebtors > 0.5) {
        const preCaps = allocateProportionallyBounded(baseCreditors, Math.round(baseSumDebtors));
        const maxCurrentReceivable: Record<string, number> = {};

        creditors.forEach((c) => {
          maxCurrentReceivable[c.memberId] = c.amountReceivable;
          const netReceived = -(options!.netActivePaidByMember![c.memberId] || 0);
          if (preCaps[c.memberId] !== undefined) {
            const remainingShare = Math.max(0, Math.round((preCaps[c.memberId] - netReceived) * 100) / 100);
            c.amountReceivable = Math.min(c.amountReceivable, remainingShare);
          }
        });

        const allocatedSum = creditors.reduce((s, c) => s + c.amountReceivable, 0);
        if (allocatedSum > targetTotal + 0.5) {
          const scaled = allocateProportionallyBounded(
            creditors.map((c) => ({ id: c.memberId, weight: c.amountReceivable, maxCap: c.amountReceivable })),
            targetTotal
          );
          creditors.forEach((c) => {
            c.amountReceivable = scaled[c.memberId] ?? 0;
          });
        } else if (allocatedSum < targetTotal - 0.5) {
          const deficit = Math.round(targetTotal - allocatedSum);
          const headroomItems = creditors.map((c) => {
            const headroom = Math.max(0, maxCurrentReceivable[c.memberId] - c.amountReceivable);
            return { id: c.memberId, weight: headroom, maxCap: headroom };
          });
          const topUp = allocateProportionallyBounded(headroomItems, deficit);
          creditors.forEach((c) => {
            c.amountReceivable = Math.min(
              maxCurrentReceivable[c.memberId],
              c.amountReceivable + (topUp[c.memberId] ?? 0)
            );
          });
        }
        handledFromBase = true;
      }
    }

    if (!handledFromBase) {
      const alloc = allocateProportionallyBounded(
        creditors.map((c) => ({ id: c.memberId, weight: c.amountReceivable, maxCap: c.amountReceivable })),
        targetTotal
      );
      creditors.forEach((c) => {
        c.amountReceivable = alloc[c.memberId] ?? 0;
      });
    }
  }

  const settlements: SimplifiedSettlement[] = [];
  let dIdx = 0;
  let cIdx = 0;

  while (dIdx < debtors.length && cIdx < creditors.length) {
    const debtor = debtors[dIdx];
    const creditor = creditors[cIdx];

    const settleAmount = Math.min(debtor.amountOwed, creditor.amountReceivable);
    const roundedSettle = Math.round(settleAmount * 100) / 100;

    if (roundedSettle >= 0.5) {
      settlements.push({
        id: `settle-${debtor.memberId}-${creditor.memberId}-${settlements.length}`,
        fromMemberId: debtor.memberId,
        fromMemberName: debtor.name,
        toMemberId: creditor.memberId,
        toMemberName: creditor.name,
        amount: Math.round(roundedSettle),
      });
    }

    debtor.amountOwed -= settleAmount;
    creditor.amountReceivable -= settleAmount;

    if (debtor.amountOwed <= 0.5) {
      dIdx++;
    }
    if (creditor.amountReceivable <= 0.5) {
      cIdx++;
    }
  }

  return settlements;
}

export const EMPTY_FINANCIAL_SUMMARY: GroupFinancialSummary = {
  initialFund: 0,
  totalContributions: 0,
  totalFundAdded: 0,
  totalFundDeducted: 0,
  totalFundReturned: 0,
  totalInitialAndCollected: 0,
  totalExpenses: 0,
  totalPaidFromGroupFund: 0,
  totalPaidPersonally: 0,
  remainingGroupFund: 0,
  memberStats: {},
  settlements: [],
  totalOwed: 0,
  totalReceivable: 0,
  activeLoanDebt: 0,
  departedWriteOffs: [],
  uncollectibleFromDeparted: 0,
  forfeitedByDeparted: 0,
};

/**
 * Produces comprehensive group financial report and individual stats.
 */
export function calculateGroupFinancialSummary(
  group: Group | null | undefined,
  contributions: Contribution[],
  expenses: Expense[],
  loans: PersonalLoan[],
  settlementTransfers: SettlementTransfer[] = [],
  fundAdjustments: FundAdjustment[] = [],
  departedWriteOffs: DepartedMemberWriteOff[] = [],
  archiveSnapshots?: FinancialArchiveSnapshots
): GroupFinancialSummary {
  if (!group || !group.members) {
    return EMPTY_FINANCIAL_SUMMARY;
  }
  const groupContributions = contributions.filter((c) => c.groupId === group.id);
  const groupExpenses = expenses.filter((e) => e.groupId === group.id);
  const groupLoans = loans.filter((l) => l.groupId === group.id);
  const groupTransfers = settlementTransfers.filter((t) => t.groupId === group.id);
  const groupAdjustments = fundAdjustments.filter((a) => a.groupId === group.id);
  const groupWriteOffs = departedWriteOffs.filter((w) => w.groupId === group.id);

  const ledgerSnap = archiveSnapshots?.groupLedgerSnapshots?.find((s) => s.groupId === group.id);
  const memberSnapById = new Map<string, MemberLedgerOpeningSnapshot>();
  (archiveSnapshots?.memberLedgerSnapshots || []).forEach((s) => {
    if (s.groupId === group.id) memberSnapById.set(s.memberId, s);
  });
  const groupPairSnaps: MemberSettlementPairOpeningSnapshot[] = (
    archiveSnapshots?.settlementPairSnapshots || []
  ).filter((s) => s.groupId === group.id);

  const round2 = (n: number) => Math.round(n * 100) / 100;

  const initialFund = group.initialFund || 0;
  const totalContributions = round2(
    (ledgerSnap?.openingFormerMemberContributions || 0) +
      groupContributions.reduce((sum, c) => sum + (c.confirmedAmount || 0), 0)
  );
  const totalFundAdded = round2(
    (ledgerSnap?.openingFundAdded || 0) +
      groupAdjustments
        .filter((a) => a.type === 'add')
        .reduce((sum, a) => sum + (a.amount || 0), 0)
  );
  const totalFundDeducted = round2(
    (ledgerSnap?.openingFundDeducted || 0) +
      groupAdjustments
        .filter((a) => a.type === 'deduct')
        .reduce((sum, a) => sum + (a.amount || 0), 0)
  );
  const totalFundReturned = round2(
    (ledgerSnap?.openingFundReturned || 0) +
      groupAdjustments
        .filter((a) => a.type === 'return')
        .reduce((sum, a) => sum + (a.amount || 0), 0)
  );
  const totalInitialAndCollected = round2(initialFund + totalContributions);
  const totalExpenses = round2(
    (ledgerSnap?.openingTotalExpenses || 0) +
      groupExpenses.reduce((sum, e) => sum + (e.amount || 0), 0)
  );
  const totalPaidFromGroupFund = round2(
    (ledgerSnap?.openingPaidFromFund || 0) +
      groupExpenses.reduce((sum, e) => sum + (e.paidFromGroupFund || 0), 0)
  );
  const totalPaidPersonally = round2(
    (ledgerSnap?.openingTotalPaidPersonally || 0) +
      groupExpenses.reduce((sum, e) => {
        if (Array.isArray(e.personalAllocations) && e.personalAllocations.length > 0) {
          const allocSum = e.personalAllocations.reduce((s, a) => s + (a.amount || 0), 0);
          return sum + allocSum;
        }
        return sum + (e.paidPersonally || 0);
      }, 0)
  );
  const remainingGroupFund = round2(
    totalInitialAndCollected +
      totalFundAdded -
      totalPaidFromGroupFund -
      totalFundDeducted -
      totalFundReturned
  );

  const memberStats: Record<string, MemberFinancialStats> = {};
  const activeMemberIds = new Set(group.members.map((m) => m.id));
  const baseBalances: Record<string, number> = {};
  const netActivePaidByMember: Record<string, number> = {};

  group.members.forEach((member) => {
    const memberSnap = memberSnapById.get(member.id);
    const totalContribution = calculateMemberConfirmedContributions(
      member.id,
      groupContributions
    );
    const personalPayments = round2(
      calculateMemberPersonalPayments(
        member.id,
        groupExpenses,
        memberSnap?.openingPersonalPayments || 0
      )
    );
    // Preserve unrounded NUMERIC(20,8) + live fractional precision into rawBalance
    const fairShare = calculateMemberExpenseShare(
      member.id,
      groupExpenses,
      memberSnap?.openingFairShare || 0
    );
    const sentSettlements =
      groupPairSnaps
        .filter((p) => p.fromMemberId === member.id)
        .reduce((sum, p) => sum + (p.openingAmount || 0), 0) +
      groupTransfers
        .filter((t) => t.fromMemberId === member.id)
        .reduce((sum, t) => sum + t.amount, 0);
    const receivedSettlements =
      groupPairSnaps
        .filter((p) => p.toMemberId === member.id)
        .reduce((sum, p) => sum + (p.openingAmount || 0), 0) +
      groupTransfers
        .filter((t) => t.toMemberId === member.id)
        .reduce((sum, t) => sum + t.amount, 0);
    const sentActiveSettlements =
      groupPairSnaps
        .filter((p) => p.fromMemberId === member.id && activeMemberIds.has(p.toMemberId))
        .reduce((sum, p) => sum + (p.openingAmount || 0), 0) +
      groupTransfers
        .filter((t) => t.fromMemberId === member.id && activeMemberIds.has(t.toMemberId))
        .reduce((sum, t) => sum + t.amount, 0);
    const receivedActiveSettlements =
      groupPairSnaps
        .filter((p) => p.toMemberId === member.id && activeMemberIds.has(p.fromMemberId))
        .reduce((sum, p) => sum + (p.openingAmount || 0), 0) +
      groupTransfers
        .filter((t) => t.toMemberId === member.id && activeMemberIds.has(t.fromMemberId))
        .reduce((sum, t) => sum + t.amount, 0);
    const fundReturnsReceived = round2(
      (memberSnap?.openingFundReturnsReceived || 0) +
        groupAdjustments
          .filter((a) => a.type === 'return' && a.recipientId === member.id)
          .reduce((sum, a) => sum + (a.amount || 0), 0)
    );

    const rawBalance =
      totalContribution +
      personalPayments -
      fairShare +
      sentSettlements -
      receivedSettlements -
      fundReturnsReceived;

    const netActivePaid = sentActiveSettlements - receivedActiveSettlements;
    const rawBaseBalance = rawBalance - netActivePaid;
    baseBalances[member.id] = Math.abs(rawBaseBalance) < 0.5 ? 0 : Math.round(rawBaseBalance);
    netActivePaidByMember[member.id] = netActivePaid;

    let status: 'receive' | 'owes' | 'settled' = 'settled';
    if (rawBalance > 0.5) status = 'receive';
    else if (rawBalance < -0.5) status = 'owes';

    memberStats[member.id] = {
      member,
      totalContribution,
      personalPayments,
      fairShare: Math.round(fairShare),
      fundReturnsReceived,
      currentBalance: Math.abs(rawBalance) < 0.5 ? 0 : Math.round(rawBalance),
      status,
    };
  });

  const uncollectibleFromDeparted = round2(
    groupWriteOffs
      .filter((w) => w.writeOffType === 'uncollectible_debt')
      .reduce((sum, w) => sum + Math.abs(w.netBalanceAtDeparture || 0), 0)
  );
  const forfeitedByDeparted = round2(
    groupWriteOffs
      .filter((w) => w.writeOffType === 'forfeited_credit')
      .reduce((sum, w) => sum + Math.max(0, w.netBalanceAtDeparture || 0), 0)
  );

  const settlements = calculateSimplifiedSettlements(memberStats, {
    forfeitedByDeparted,
    uncollectibleFromDeparted,
    baseBalances,
    netActivePaidByMember,
  });

  const totalOwed = settlements.reduce((sum, s) => sum + s.amount, 0);
  const totalReceivable = totalOwed; // Always mathematically balanced

  const activeLoanDebt = groupLoans
    .filter((l) => l.status !== 'settled' && l.status !== 'written_off')
    .reduce((sum, l) => sum + l.remainingAmount, 0);

  return {
    initialFund,
    totalContributions,
    totalFundAdded,
    totalFundDeducted,
    totalFundReturned,
    totalInitialAndCollected,
    totalExpenses,
    totalPaidFromGroupFund,
    totalPaidPersonally,
    remainingGroupFund,
    memberStats,
    settlements,
    totalOwed,
    totalReceivable,
    activeLoanDebt,
    departedWriteOffs: groupWriteOffs,
    uncollectibleFromDeparted,
    forfeitedByDeparted,
  };
}

/**
 * Returns the effective expected contribution target for a specific member on a fund.
 */
export function getMemberEffectiveExpectedTarget(
  fund: Pick<GroupFund, 'contributionMode' | 'expectedContributionPerMember' | 'memberTargets'> | null | undefined,
  memberId: string,
  fallbackExpected: number = 0
): number {
  if (!fund) return Math.max(0, fallbackExpected);
  if (fund.contributionMode === 'flexible') return 0;
  if (fund.contributionMode === 'custom') {
    const customVal = fund.memberTargets?.[memberId];
    if (typeof customVal === 'number' && Number.isFinite(customVal) && customVal >= 0) {
      return Math.round(customVal * 100) / 100;
    }
  }
  const base = fund.expectedContributionPerMember ?? fallbackExpected;
  return Number.isFinite(base) && base >= 0 ? Math.round(base * 100) / 100 : 0;
}

/**
 * Computes organized per-fund balances, inflows, outflows, and member contributions
 * while guaranteeing that sum(all funds availableBalance) === total remainingGroupFund.
 */
export function calculateGroupFundBreakdowns(
  group: Group | null | undefined,
  groupFunds: GroupFund[],
  contributions: Contribution[],
  expenses: Expense[],
  fundAdjustments: FundAdjustment[] = [],
  archiveSnapshots?: FinancialArchiveSnapshots
): {
  primaryFund: GroupFund;
  funds: GroupFundSummary[];
  byFundId: Record<string, GroupFundSummary>;
} {
  const round2 = (n: number) => Math.round(n * 100) / 100;
  if (!group) {
    const emptyPrimary: GroupFund = {
      id: 'primary-none',
      groupId: '',
      name: 'Main Group Fund',
      isPrimary: true,
      contributionMode: 'equal',
      expectedContributionPerMember: 0,
    };
    return { primaryFund: emptyPrimary, funds: [], byFundId: {} };
  }

  const scopedFunds = groupFunds.filter((f) => f.groupId === group.id);
  const existingPrimary = scopedFunds.find((f) => f.isPrimary);
  const primaryFund: GroupFund = existingPrimary || {
    id: `primary-${group.id}`,
    groupId: group.id,
    name: 'Main Group Fund',
    description: group.description,
    isPrimary: true,
    contributionMode: 'equal',
    expectedContributionPerMember: group.expectedContributionPerMember ?? 10000,
  };

  const additionalFunds = scopedFunds
    .filter((f) => f.id !== primaryFund.id && !f.isPrimary)
    .sort((a, b) => (a.createdAt || '').localeCompare(b.createdAt || ''));

  const groupContributions = contributions.filter((c) => c.groupId === group.id);
  const groupExpenses = expenses.filter((e) => e.groupId === group.id);
  const groupAdjustments = fundAdjustments.filter((a) => a.groupId === group.id);

  const ledgerSnap = archiveSnapshots?.groupLedgerSnapshots?.find((s) => s.groupId === group.id);
  const fundSnapByFundId = new Map<string, GroupFundOpeningSnapshot>();
  (archiveSnapshots?.groupFundSnapshots || []).forEach((s) => {
    if (s.groupId === group.id) fundSnapByFundId.set(s.fundId, s);
  });
  const memberFundSnapByKey = new Map<string, MemberFundOpeningSnapshot>();
  (archiveSnapshots?.memberFundSnapshots || []).forEach((s) => {
    if (s.groupId === group.id) memberFundSnapByKey.set(`${s.fundId}::${s.memberId}`, s);
  });

  const byFundId: Record<string, GroupFundSummary> = {};
  const additionalSummaries: GroupFundSummary[] = [];
  const memberAdditionalContribs: Record<string, number> = {};
  let sumAdditionalBalances = 0;

  for (const fund of additionalFunds) {
    const adjs = groupAdjustments.filter((a) => a.fundId === fund.id);
    const exps = groupExpenses.filter((e) => e.fundId === fund.id);
    const fSnap = fundSnapByFundId.get(fund.id);

    const totalAdded = round2(
      (fSnap?.openingAdded || 0) +
        adjs.filter((a) => a.type === 'add').reduce((s, a) => s + (a.amount || 0), 0)
    );
    const totalMemberAdded = round2(
      (fSnap?.openingMemberAdded || 0) +
        adjs.filter((a) => a.type === 'member_add').reduce((s, a) => s + (a.amount || 0), 0)
    );
    const totalMemberDeducted = round2(
      (fSnap?.openingMemberDeducted || 0) +
        adjs.filter((a) => a.type === 'member_deduct').reduce((s, a) => s + (a.amount || 0), 0)
    );
    const totalDeducted = round2(
      (fSnap?.openingDeducted || 0) +
        adjs.filter((a) => a.type === 'deduct').reduce((s, a) => s + (a.amount || 0), 0)
    );
    const totalReturned = round2(
      (fSnap?.openingReturned || 0) +
        adjs.filter((a) => a.type === 'return').reduce((s, a) => s + (a.amount || 0), 0)
    );
    const totalSpent = round2(
      (fSnap?.openingSpent || 0) +
        exps.reduce((s, e) => s + (e.paidFromGroupFund || 0), 0)
    );

    const memberNetContributions: Record<string, number> = {};
    for (const m of group.members) {
      const mfSnap = memberFundSnapByKey.get(`${fund.id}::${m.id}`);
      const mAdd =
        (mfSnap?.openingMemberAdded || 0) +
        adjs
          .filter((a) => a.type === 'member_add' && a.targetMemberId === m.id)
          .reduce((s, a) => s + (a.amount || 0), 0);
      const mDed =
        (mfSnap?.openingMemberDeducted || 0) +
        adjs
          .filter((a) => a.type === 'member_deduct' && a.targetMemberId === m.id)
          .reduce((s, a) => s + (a.amount || 0), 0);
      const net = round2(Math.max(0, mAdd - mDed));
      memberNetContributions[m.id] = net;
      memberAdditionalContribs[m.id] = round2((memberAdditionalContribs[m.id] || 0) + net);
    }

    const availableBalance = round2(
      totalAdded + totalMemberAdded - totalMemberDeducted - totalDeducted - totalReturned - totalSpent
    );
    sumAdditionalBalances = round2(sumAdditionalBalances + availableBalance);

    const summary: GroupFundSummary = {
      fund,
      availableBalance,
      totalAdded,
      totalMemberAdded,
      totalMemberDeducted,
      totalDeducted,
      totalReturned,
      totalSpent,
      memberNetContributions,
    };
    byFundId[fund.id] = summary;
    additionalSummaries.push(summary);
  }

  // Primary fund receives all legacy/unassigned (fundId null/undefined) + primaryFund.id transactions
  const isPrimaryTx = (fundId?: string) => !fundId || fundId === primaryFund.id;
  const primaryAdjs = groupAdjustments.filter((a) => isPrimaryTx(a.fundId));
  const primaryExps = groupExpenses.filter((e) => isPrimaryTx(e.fundId));
  const primarySnap = fundSnapByFundId.get(primaryFund.id);

  const overallRemaining = round2(
    (group.initialFund || 0) +
      (ledgerSnap?.openingFormerMemberContributions || 0) +
      groupContributions.reduce((s, c) => s + (c.confirmedAmount || 0), 0) +
      (ledgerSnap?.openingFundAdded || 0) +
      groupAdjustments.filter((a) => a.type === 'add').reduce((s, a) => s + (a.amount || 0), 0) -
      (ledgerSnap?.openingPaidFromFund || 0) -
      groupExpenses.reduce((s, e) => s + (e.paidFromGroupFund || 0), 0) -
      (ledgerSnap?.openingFundDeducted || 0) -
      groupAdjustments.filter((a) => a.type === 'deduct').reduce((s, a) => s + (a.amount || 0), 0) -
      (ledgerSnap?.openingFundReturned || 0) -
      groupAdjustments.filter((a) => a.type === 'return').reduce((s, a) => s + (a.amount || 0), 0)
  );

  const primaryMemberNet: Record<string, number> = {};
  for (const m of group.members) {
    const totalMemberContrib = calculateMemberConfirmedContributions(m.id, groupContributions);
    primaryMemberNet[m.id] = round2(
      Math.max(0, totalMemberContrib - (memberAdditionalContribs[m.id] || 0))
    );
  }

  const primarySummary: GroupFundSummary = {
    fund: primaryFund,
    availableBalance: round2(overallRemaining - sumAdditionalBalances),
    totalAdded: round2(
      (primarySnap?.openingAdded || 0) +
        primaryAdjs.filter((a) => a.type === 'add').reduce((s, a) => s + (a.amount || 0), 0)
    ),
    totalMemberAdded: round2(
      Object.values(primaryMemberNet).reduce((s, v) => s + v, 0)
    ),
    totalMemberDeducted: round2(
      (primarySnap?.openingMemberDeducted || 0) +
        primaryAdjs
          .filter((a) => a.type === 'member_deduct')
          .reduce((s, a) => s + (a.amount || 0), 0)
    ),
    totalDeducted: round2(
      (primarySnap?.openingDeducted || 0) +
        primaryAdjs.filter((a) => a.type === 'deduct').reduce((s, a) => s + (a.amount || 0), 0)
    ),
    totalReturned: round2(
      (primarySnap?.openingReturned || 0) +
        primaryAdjs.filter((a) => a.type === 'return').reduce((s, a) => s + (a.amount || 0), 0)
    ),
    totalSpent: round2(
      (primarySnap?.openingSpent || 0) +
        primaryExps.reduce((s, e) => s + (e.paidFromGroupFund || 0), 0)
    ),
    memberNetContributions: primaryMemberNet,
  };
  byFundId[primaryFund.id] = primarySummary;

  return {
    primaryFund,
    funds: [primarySummary, ...additionalSummaries],
    byFundId,
  };
}

export const EMPTY_LOAN_SUMMARY: GroupLoanSummary = {
  totalIssued: 0,
  totalRepaid: 0,
  totalActiveDebt: 0,
  totalWrittenOffDebt: 0,
  activeCount: 0,
  settledCount: 0,
  writtenOffCount: 0,
  memberLoanStats: {},
  pairwiseBalances: [],
};

/**
 * Computes exact personal loan statistics for the group and every member,
 * including pairwise net balances between each pair of roommates.
 * Strictly isolated from group fund and shared expenses.
 */
export function calculateGroupLoanSummary(
  group: Group | null | undefined,
  loans: PersonalLoan[],
  archiveSnapshots?: FinancialArchiveSnapshots
): GroupLoanSummary {
  if (!group || !group.members) {
    return EMPTY_LOAN_SUMMARY;
  }

  const groupLoans = loans.filter((l) => l.groupId === group.id);
  const round2 = (n: number) => Math.round(n * 100) / 100;

  const ledgerSnap = archiveSnapshots?.groupLedgerSnapshots?.find((s) => s.groupId === group.id);
  const memberSnapById = new Map<string, MemberLedgerOpeningSnapshot>();
  (archiveSnapshots?.memberLedgerSnapshots || []).forEach((s) => {
    if (s.groupId === group.id) memberSnapById.set(s.memberId, s);
  });

  let totalIssued = ledgerSnap?.openingLoanTotalIssued || 0;
  let totalRepaid = ledgerSnap?.openingLoanTotalRepaid || 0;
  let totalActiveDebt = 0;
  let totalWrittenOffDebt = ledgerSnap?.openingLoanTotalWrittenOffDebt || 0;
  let activeCount = 0;
  let settledCount = ledgerSnap?.openingLoanSettledCount || 0;
  let writtenOffCount = ledgerSnap?.openingLoanWrittenOffCount || 0;

  groupLoans.forEach((loan) => {
    totalIssued += loan.originalAmount || 0;
    totalRepaid += getLoanConfirmedPaidTotal(loan);
    const rem = Math.max(0, loan.remainingAmount || 0);
    if (loan.status === 'written_off') {
      writtenOffCount += 1;
      totalWrittenOffDebt += Math.max(0, loan.writtenOffAmount || 0);
    } else if (loan.status === 'settled' || rem < 0.01) {
      settledCount += 1;
    } else {
      activeCount += 1;
      totalActiveDebt += rem;
    }
  });

  totalIssued = round2(totalIssued);
  totalRepaid = round2(totalRepaid);
  totalActiveDebt = round2(totalActiveDebt);
  totalWrittenOffDebt = round2(totalWrittenOffDebt);

  const memberLoanStats: Record<string, MemberLoanSummary> = {};

  group.members.forEach((member) => {
    const memberSnap = memberSnapById.get(member.id);
    const lentLoans = groupLoans.filter((l) => l.lenderId === member.id);
    const borrowedLoans = groupLoans.filter((l) => l.borrowerId === member.id);

    const lentOutOriginal = round2(
      (memberSnap?.openingLentOriginal || 0) +
        lentLoans.reduce((sum, l) => sum + (l.originalAmount || 0), 0)
    );
    const lentOutRemaining = round2(
      lentLoans
        .filter((l) => l.status !== 'settled' && l.status !== 'written_off')
        .reduce((sum, l) => sum + Math.max(0, l.remainingAmount || 0), 0)
    );
    const lentOutWrittenOff = round2(
      (memberSnap?.openingLentWrittenOff || 0) +
        lentLoans
          .filter((l) => l.status === 'written_off')
          .reduce((sum, l) => sum + Math.max(0, l.writtenOffAmount || 0), 0)
    );
    const lentOutRepaid = round2(
      (memberSnap?.openingLentRepaid || 0) +
        lentLoans.reduce((sum, l) => sum + getLoanConfirmedPaidTotal(l), 0)
    );

    const borrowedOriginal = round2(
      (memberSnap?.openingBorrowedOriginal || 0) +
        borrowedLoans.reduce((sum, l) => sum + (l.originalAmount || 0), 0)
    );
    const borrowedRemaining = round2(
      borrowedLoans
        .filter((l) => l.status !== 'settled' && l.status !== 'written_off')
        .reduce((sum, l) => sum + Math.max(0, l.remainingAmount || 0), 0)
    );
    const borrowedWrittenOff = round2(
      (memberSnap?.openingBorrowedWrittenOff || 0) +
        borrowedLoans
          .filter((l) => l.status === 'written_off')
          .reduce((sum, l) => sum + Math.max(0, l.writtenOffAmount || 0), 0)
    );
    const borrowedRepaid = round2(
      (memberSnap?.openingBorrowedRepaid || 0) +
        borrowedLoans.reduce((sum, l) => sum + getLoanConfirmedPaidTotal(l), 0)
    );

    const netLoanBalance = round2(lentOutRemaining - borrowedRemaining);

    memberLoanStats[member.id] = {
      member,
      lentOutOriginal,
      lentOutRepaid,
      lentOutRemaining,
      lentOutWrittenOff,
      borrowedOriginal,
      borrowedRepaid,
      borrowedRemaining,
      borrowedWrittenOff,
      netLoanBalance,
    };
  });

  // Compute pairwise net debt between every pair of members
  const pairMap = new Map<string, number>();
  groupLoans.forEach((loan) => {
    if (loan.status === 'settled' || loan.status === 'written_off') return;
    const rem = Math.max(0, loan.remainingAmount || 0);
    if (rem < 0.01 || loan.borrowerId === loan.lenderId) return;

    const [idA, idB] =
      loan.borrowerId < loan.lenderId
        ? [loan.borrowerId, loan.lenderId]
        : [loan.lenderId, loan.borrowerId];
    const key = `${idA}::${idB}`;
    // Positive value means idA owes idB; negative means idB owes idA
    const sign = loan.borrowerId === idA ? 1 : -1;
    pairMap.set(key, (pairMap.get(key) || 0) + sign * rem);
  });

  const pairwiseBalances: PairwiseLoanBalance[] = [];
  pairMap.forEach((netVal, key) => {
    const rounded = round2(netVal);
    if (Math.abs(rounded) < 0.01) return;
    const [idA, idB] = key.split('::');
    const fromId = rounded > 0 ? idA : idB;
    const toId = rounded > 0 ? idB : idA;
    const fromMember = group.members.find((m) => m.id === fromId);
    const toMember = group.members.find((m) => m.id === toId);
    const fromHistName =
      fromMember?.name ||
      groupLoans.find((l) => l.borrowerId === fromId)?.borrowerName ||
      groupLoans.find((l) => l.lenderId === fromId)?.lenderName ||
      'Roommate';
    const toHistName =
      toMember?.name ||
      groupLoans.find((l) => l.lenderId === toId)?.lenderName ||
      groupLoans.find((l) => l.borrowerId === toId)?.borrowerName ||
      'Roommate';

    pairwiseBalances.push({
      id: `pair-${fromId}-${toId}`,
      fromMemberId: fromId,
      fromMemberName: fromHistName,
      toMemberId: toId,
      toMemberName: toHistName,
      amount: Math.abs(rounded),
    });
  });

  return {
    totalIssued,
    totalRepaid,
    totalActiveDebt,
    totalWrittenOffDebt,
    activeCount,
    settledCount,
    writtenOffCount,
    memberLoanStats,
    pairwiseBalances,
  };
}

export function getLoanPendingRepaymentsTotal(
  loan: Pick<PersonalLoan, 'repayments'> | null | undefined
): number {
  if (!loan || !Array.isArray(loan.repayments)) return 0;
  const total = loan.repayments
    .filter((r) => r.status === 'pending')
    .reduce((sum, r) => sum + (r.amount || 0), 0);
  return Math.round(total * 100) / 100;
}

export function getLoanConfirmedPaidTotal(
  loan: Pick<PersonalLoan, 'originalAmount' | 'remainingAmount' | 'writtenOffAmount' | 'status'> | null | undefined
): number {
  if (!loan) return 0;
  const writtenOff = loan.status === 'written_off' ? Math.max(0, loan.writtenOffAmount || 0) : 0;
  return Math.max(
    0,
    Math.round(
      ((loan.originalAmount || 0) - Math.max(0, loan.remainingAmount || 0) - writtenOff) * 100
    ) / 100
  );
}

export function getLoanAvailableToRepay(
  loan: Pick<PersonalLoan, 'remainingAmount' | 'repayments' | 'status'> | null | undefined
): number {
  if (!loan || loan.status === 'settled' || loan.status === 'written_off') return 0;
  const rem = Math.max(0, loan.remainingAmount || 0);
  const pending = getLoanPendingRepaymentsTotal(loan);
  return Math.max(0, Math.round((rem - pending) * 100) / 100);
}

export function isTransactionBackdated(
  transactionDate?: string | null,
  recordedAt?: string | number | null
): boolean {
  if (!transactionDate || typeof transactionDate !== 'string') return false;
  const txDate = transactionDate.trim().slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(txDate)) return false;
  if (recordedAt === undefined || recordedAt === null || recordedAt === '') return false;
  const d =
    typeof recordedAt === 'number' || typeof recordedAt === 'string'
      ? new Date(recordedAt)
      : null;
  if (!d || !Number.isFinite(d.getTime())) return false;
  const recordedIso = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  return txDate < recordedIso;
}

/**
 * Formats currency values cleanly with standard Iraqi Dinar or selected currency symbol
 */
export function formatCurrency(amount: number, currency: string = 'IQD'): string {
  const formatted = Math.round(amount).toLocaleString('en-US');
  return `${formatted} ${currency}`;
}
