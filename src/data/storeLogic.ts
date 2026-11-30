import {
  CreateAdditionalFundInput,
  CustomizeFundInput,
  Expense,
  ExpenseInput,
  ExpensePayerAllocation,
  FundAdjustmentType,
  FundContributionMode,
  FundRequest,
  Group,
  GroupFinancialSummary,
  GroupFund,
  GroupSettingsUpdateInput,
  LoanRepayment,
  ManageMemberFundInput,
  Member,
  PaymentSourceType,
  PersonalLoan,
} from '../types';
import { areAllMembersInGroup } from '../services/securityArchitecture';
import {
  getLoanAvailableToRepay,
  getLoanPendingRepaymentsTotal,
} from '../utils/calculations';
import {
  canAddExpense,
  canAddOrDeductGroupFund,
  canApproveFundRequests,
  canCreateAdditionalFund,
  canCustomizeGroupFund,
  canDirectAddFund,
  canEditGroupSettings,
  canManageCoAdmins,
  canManageMemberFunds,
  canMarkSettlementPaid,
  canModifyExpense,
  canRecordLoan,
  canRecordLoanRepayment,
  canRemoveGroupMember,
  canReturnGroupFund,
  canReviewLoanRepayment,
  canSubmitLoanRepayment,
  canTransferMainOwnership,
  isMainAdmin,
} from '../utils/permissions';
import {
  getTodayIsoDate,
  PasswordHashResult,
  sanitizeText,
  validateDescription,
  validateFinancialAmount,
  validateTransactionDate,
} from '../utils/security';

export type ValidationResult<T = undefined> =
  | { valid: true; data: T }
  | { valid: false; message: string };

export function validateContributionPayload(
  group: Group | null,
  currentMember: Member | null,
  targetMemberId: string,
  amountReceived: unknown,
  notes?: string
): ValidationResult<{ targetMember: Member; amount: number; cleanNotes?: string }> {
  if (!group || !currentMember) {
    return { valid: false, message: 'No active authorized group session.' };
  }
  if (!canDirectAddFund(currentMember)) {
    return {
      valid: false,
      message: 'Members cannot directly add funds. Please submit a fund request for Admin approval.',
    };
  }
  const amountCheck = validateFinancialAmount(amountReceived);
  if (!amountCheck.valid) {
    return { valid: false, message: amountCheck.error || 'Please enter a valid contribution amount.' };
  }
  const targetMember = group.members.find((m) => m.id === targetMemberId);
  if (!targetMember) {
    return { valid: false, message: 'Selected member does not belong to this group.' };
  }
  const cleanNotes = sanitizeText(notes || '', 200);
  return {
    valid: true,
    data: {
      targetMember,
      amount: amountCheck.value,
      cleanNotes: cleanNotes || undefined,
    },
  };
}

export function validateFundRequestReview(
  group: Group | null,
  currentMember: Member | null,
  request: FundRequest | undefined,
  decision: 'approved' | 'rejected'
): ValidationResult<{ request: FundRequest; targetMember: Member; decision: 'approved' | 'rejected' }> {
  if (!group || !currentMember) {
    return { valid: false, message: 'No active authorized group session.' };
  }
  if (!canApproveFundRequests(currentMember)) {
    return {
      valid: false,
      message: 'Permission denied: Only Main Admin or Co-Admin can approve fund requests.',
    };
  }
  if (!request || request.groupId !== group.id) {
    return { valid: false, message: 'Fund request not found in this group.' };
  }
  if (request.status !== 'pending') {
    return { valid: false, message: 'This request has already been reviewed.' };
  }
  const amountCheck = validateFinancialAmount(request.amount);
  if (!amountCheck.valid) {
    return { valid: false, message: 'Fund request contains an invalid amount.' };
  }
  const targetMember = group.members.find((m) => m.id === request.memberId);
  if (!targetMember) {
    return { valid: false, message: 'Requesting member is no longer in this group.' };
  }
  return {
    valid: true,
    data: { request, targetMember, decision },
  };
}

export function validateFundAdjustmentPayload(
  group: Group | null,
  currentMember: Member | null,
  currentRemainingFund: number,
  adjustmentType: FundAdjustmentType,
  amount: unknown,
  reason: string,
  recipientId?: string,
  date?: string,
  targetFundInfo?: { fundId?: string; fundName?: string; fundAvailableBalance?: number }
): ValidationResult<{
  adjustmentType: FundAdjustmentType;
  amount: number;
  cleanReason: string;
  recipient?: Member;
  date: string;
  fundId?: string;
  fundName?: string;
}> {
  if (!group || !currentMember) {
    return { valid: false, message: 'No active authorized group session.' };
  }
  if (
    adjustmentType !== 'add' &&
    adjustmentType !== 'deduct' &&
    adjustmentType !== 'return'
  ) {
    return { valid: false, message: 'Invalid fund adjustment type.' };
  }

  if (adjustmentType === 'return') {
    if (!canReturnGroupFund(currentMember)) {
      return {
        valid: false,
        message: 'Permission denied: Only the Main Admin can return money from the group fund.',
      };
    }
  } else if (!canAddOrDeductGroupFund(currentMember)) {
    return {
      valid: false,
      message: 'Permission denied: Only Main Admin or Co-Admin can add or deduct fund money.',
    };
  }

  const amountCheck = validateFinancialAmount(amount);
  if (!amountCheck.valid) {
    return { valid: false, message: amountCheck.error || 'Please enter a valid positive amount.' };
  }

  const cleanReason = sanitizeText(reason || '', 200);
  if (!cleanReason) {
    return { valid: false, message: 'Please provide a reason for this fund transaction.' };
  }

  const dateCheck = validateTransactionDate(date || getTodayIsoDate());
  if (!dateCheck.valid) {
    return { valid: false, message: dateCheck.message };
  }

  let recipient: Member | undefined;
  if (adjustmentType === 'return') {
    if (!recipientId) {
      return { valid: false, message: 'Please select the member receiving the returned money.' };
    }
    recipient = group.members.find((m) => m.id === recipientId);
    if (!recipient) {
      return { valid: false, message: 'Selected recipient does not belong to this group.' };
    }
  }

  if (adjustmentType === 'deduct' || adjustmentType === 'return') {
    const effectiveAvailable =
      targetFundInfo?.fundAvailableBalance !== undefined
        ? Math.min(currentRemainingFund, targetFundInfo.fundAvailableBalance)
        : currentRemainingFund;
    const available = Math.max(0, Math.round(effectiveAvailable * 100) / 100);
    if (amountCheck.value > available + 0.01) {
      return {
        valid: false,
        message: `Insufficient group fund balance: Available balance is only ${available.toLocaleString()} ${group.currency}.`,
      };
    }
  }

  return {
    valid: true,
    data: {
      adjustmentType,
      amount: amountCheck.value,
      cleanReason,
      recipient,
      date: dateCheck.date,
      fundId: targetFundInfo?.fundId,
      fundName: targetFundInfo?.fundName,
    },
  };
}

function normalizeMemberTargetsMap(
  group: Group,
  rawTargets?: Record<string, number>
): ValidationResult<Record<string, number>> {
  const normalized: Record<string, number> = {};
  if (!rawTargets || typeof rawTargets !== 'object') {
    return { valid: true, data: normalized };
  }
  for (const [memberId, val] of Object.entries(rawTargets)) {
    if (!group.members.some((m) => m.id === memberId)) {
      return { valid: false, message: 'All target members must belong to this group.' };
    }
    const chk = validateFinancialAmount(val, { allowZero: true });
    if (!chk.valid) {
      return { valid: false, message: 'Member target amounts must be valid non-negative numbers.' };
    }
    normalized[memberId] = chk.value;
  }
  return { valid: true, data: normalized };
}

function isValidContributionMode(mode: unknown): mode is FundContributionMode {
  return mode === 'equal' || mode === 'custom' || mode === 'flexible';
}

export function validateCustomizeFundPayload(
  group: Group | null,
  currentMember: Member | null,
  targetFund: GroupFund | undefined,
  existingFunds: GroupFund[],
  input: CustomizeFundInput
): ValidationResult<CustomizeFundInput> {
  if (!group || !currentMember) {
    return { valid: false, message: 'No active authorized group session.' };
  }
  if (!canCustomizeGroupFund(currentMember)) {
    return {
      valid: false,
      message: 'Permission denied: Only the Main Admin can customize fund settings.',
    };
  }
  if (!targetFund || targetFund.groupId !== group.id) {
    return { valid: false, message: 'Selected fund was not found in this group.' };
  }
  const cleanName = sanitizeText(input.name || '', 80);
  if (!cleanName) {
    return { valid: false, message: 'Please enter a valid fund name.' };
  }
  const duplicateName = existingFunds.some(
    (f) =>
      f.groupId === group.id &&
      f.id !== targetFund.id &&
      f.name.trim().toLowerCase() === cleanName.toLowerCase()
  );
  if (duplicateName) {
    return { valid: false, message: 'Another fund in this group already uses that name.' };
  }
  if (!isValidContributionMode(input.contributionMode)) {
    return { valid: false, message: 'Invalid contribution arrangement mode.' };
  }
  const expCheck = validateFinancialAmount(input.expectedContributionPerMember ?? 0, {
    allowZero: true,
  });
  if (!expCheck.valid) {
    return {
      valid: false,
      message: 'Expected contribution must be a valid non-negative number.',
    };
  }
  const targetsCheck = normalizeMemberTargetsMap(group, input.memberTargets);
  if (!targetsCheck.valid) {
    return { valid: false, message: targetsCheck.message };
  }
  const descCheck = validateDescription(input.description || '', { required: false });
  if (!descCheck.valid) {
    return { valid: false, message: descCheck.message || 'Invalid fund description.' };
  }
  const cleanReason = sanitizeText(input.reason || '', 200);

  return {
    valid: true,
    data: {
      name: cleanName,
      description: descCheck.value,
      contributionMode: input.contributionMode,
      expectedContributionPerMember:
        input.contributionMode === 'flexible' ? 0 : expCheck.value,
      memberTargets: targetsCheck.data,
      reason: cleanReason || undefined,
    },
  };
}

export function validateCreateAdditionalFundPayload(
  group: Group | null,
  currentMember: Member | null,
  existingFunds: GroupFund[],
  input: CreateAdditionalFundInput
): ValidationResult<CreateAdditionalFundInput & { date: string }> {
  if (!group || !currentMember) {
    return { valid: false, message: 'No active authorized group session.' };
  }
  if (!canCreateAdditionalFund(currentMember)) {
    return {
      valid: false,
      message: 'Permission denied: Only the Main Admin can create additional funds.',
    };
  }
  const cleanName = sanitizeText(input.name || '', 80);
  if (!cleanName) {
    return { valid: false, message: 'Please enter a name for the additional fund.' };
  }
  const duplicateName = existingFunds.some(
    (f) => f.groupId === group.id && f.name.trim().toLowerCase() === cleanName.toLowerCase()
  );
  if (duplicateName) {
    return { valid: false, message: 'A fund with this name already exists in this group.' };
  }
  if (!isValidContributionMode(input.contributionMode)) {
    return { valid: false, message: 'Invalid contribution arrangement mode.' };
  }
  const expCheck = validateFinancialAmount(input.expectedContributionPerMember ?? 0, {
    allowZero: true,
  });
  if (!expCheck.valid) {
    return {
      valid: false,
      message: 'Expected contribution must be a valid non-negative number.',
    };
  }
  const initCheck = validateFinancialAmount(input.initialAmount ?? 0, { allowZero: true });
  if (!initCheck.valid) {
    return { valid: false, message: 'Initial deposit must be a valid non-negative number.' };
  }
  const targetsCheck = normalizeMemberTargetsMap(group, input.memberTargets);
  if (!targetsCheck.valid) {
    return { valid: false, message: targetsCheck.message };
  }
  const dateCheck = validateTransactionDate(input.date || getTodayIsoDate());
  if (!dateCheck.valid) {
    return { valid: false, message: dateCheck.message };
  }
  const descCheck = validateDescription(input.description || '', { required: false });
  if (!descCheck.valid) {
    return { valid: false, message: descCheck.message || 'Invalid fund description.' };
  }
  const cleanReason = sanitizeText(input.initialReason || '', 200);

  return {
    valid: true,
    data: {
      name: cleanName,
      description: descCheck.value,
      contributionMode: input.contributionMode,
      expectedContributionPerMember:
        input.contributionMode === 'flexible' ? 0 : expCheck.value,
      memberTargets: targetsCheck.data,
      initialAmount: initCheck.value,
      initialReason: cleanReason || undefined,
      date: dateCheck.date,
    },
  };
}

export function validateManageMemberFundPayload(
  group: Group | null,
  currentMember: Member | null,
  targetFund: GroupFund | undefined,
  fundAvailableBalance: number,
  memberContributionInFund: number,
  input: ManageMemberFundInput
): ValidationResult<{
  fund: GroupFund;
  targetMember: Member;
  action: ManageMemberFundInput['action'];
  amount: number;
  cleanReason: string;
  date: string;
}> {
  if (!group || !currentMember) {
    return { valid: false, message: 'No active authorized group session.' };
  }
  if (!canManageMemberFunds(currentMember)) {
    return {
      valid: false,
      message: 'Permission denied: Only the Main Admin can manage member funds.',
    };
  }
  if (!targetFund || targetFund.groupId !== group.id) {
    return { valid: false, message: 'Selected fund was not found in this group.' };
  }
  const targetMember = group.members.find((m) => m.id === input.targetMemberId);
  if (!targetMember) {
    return { valid: false, message: 'Selected member does not belong to this group.' };
  }
  if (input.action !== 'add' && input.action !== 'deduct' && input.action !== 'set_target') {
    return { valid: false, message: 'Invalid member fund action.' };
  }

  const amountCheck = validateFinancialAmount(input.amount, {
    allowZero: input.action === 'set_target',
  });
  if (!amountCheck.valid) {
    return {
      valid: false,
      message:
        input.action === 'set_target'
          ? 'Member target amount must be a valid non-negative number.'
          : amountCheck.error || 'Please enter a valid positive amount.',
    };
  }

  const cleanReason = sanitizeText(input.reason || '', 200);
  if ((input.action === 'add' || input.action === 'deduct') && !cleanReason) {
    return { valid: false, message: 'Please provide a reason for this member fund adjustment.' };
  }

  const dateCheck = validateTransactionDate(input.date || getTodayIsoDate());
  if (!dateCheck.valid) {
    return { valid: false, message: dateCheck.message };
  }

  if (input.action === 'deduct') {
    const safeFundBal = Math.max(0, Math.round(fundAvailableBalance * 100) / 100);
    if (amountCheck.value > safeFundBal + 0.01) {
      return {
        valid: false,
        message: `Insufficient fund balance in ${targetFund.name}: Available balance is only ${safeFundBal.toLocaleString()} ${group.currency}.`,
      };
    }
    const safeMemberContrib = Math.max(0, Math.round(memberContributionInFund * 100) / 100);
    if (amountCheck.value > safeMemberContrib + 0.01) {
      return {
        valid: false,
        message: `Cannot deduct more than ${targetMember.name}'s contributed balance (${safeMemberContrib.toLocaleString()} ${group.currency}) in ${targetFund.name}.`,
      };
    }
  }

  return {
    valid: true,
    data: {
      fund: targetFund,
      targetMember,
      action: input.action,
      amount: amountCheck.value,
      cleanReason:
        cleanReason ||
        `Updated expected target for ${targetMember.name} to ${amountCheck.value.toLocaleString()} ${group.currency}`,
      date: dateCheck.date,
    },
  };
}

export function validateExpensePayload(
  group: Group | null,
  currentMember: Member | null,
  currentRemainingFund: number,
  expenseData: ExpenseInput
): ValidationResult<ExpenseInput> {
  if (!group || !currentMember) {
    return { valid: false, message: 'No active authorized group session.' };
  }
  if (!canAddExpense(currentMember)) {
    return { valid: false, message: 'Permission denied.' };
  }

  const totalCheck = validateFinancialAmount(expenseData.amount);
  if (!totalCheck.valid) {
    return { valid: false, message: totalCheck.error || 'Expense amount must be greater than zero.' };
  }

  const fundCheck = validateFinancialAmount(expenseData.paidFromGroupFund ?? 0, { allowZero: true });
  const personalCheck = validateFinancialAmount(expenseData.paidPersonally ?? 0, { allowZero: true });
  if (!fundCheck.valid || !personalCheck.valid) {
    return { valid: false, message: 'Payment amounts must be valid non-negative numbers.' };
  }

  const descCheck = validateDescription(expenseData.description, {
    required: true,
    requiredMessage: 'Please enter what the expense was for.',
  });
  if (!descCheck.valid) {
    return { valid: false, message: descCheck.message || 'Please enter what the expense was for.' };
  }
  const cleanDesc = descCheck.value;

  const uniqueSharedIds = Array.from(new Set(expenseData.sharedMemberIds || [])).filter(Boolean);
  if (uniqueSharedIds.length === 0 || !areAllMembersInGroup(group, uniqueSharedIds)) {
    return { valid: false, message: 'All shared participants must belong to this group.' };
  }

  const requestedPurchaserId =
    expenseData.purchaserId || expenseData.personalPayerId || currentMember.id;
  const purchaser = group.members.find((m) => m.id === requestedPurchaserId);
  if (!purchaser) {
    return { valid: false, message: 'Selected purchaser does not belong to this group.' };
  }

  if (
    expenseData.paymentSource !== 'group_fund' &&
    expenseData.paymentSource !== 'personal' &&
    expenseData.paymentSource !== 'split_group_personal'
  ) {
    return { valid: false, message: 'Invalid payment source.' };
  }

  const paidFromGroupFund = fundCheck.value;
  let normalizedAllocations: ExpensePayerAllocation[] = [];
  let paidPersonally = 0;

  if (Array.isArray(expenseData.personalAllocations) && expenseData.personalAllocations.length > 0) {
    const seenPayers = new Set<string>();
    for (const rawAlloc of expenseData.personalAllocations) {
      const amtCheck = validateFinancialAmount(rawAlloc?.amount, { allowZero: true });
      if (!amtCheck.valid) {
        return { valid: false, message: 'Payment amounts must be valid non-negative numbers.' };
      }
      const payerMember = group.members.find((m) => m.id === rawAlloc?.memberId);
      if (!payerMember) {
        return { valid: false, message: 'Every personal payer must belong to this group.' };
      }
      if (seenPayers.has(payerMember.id)) {
        return { valid: false, message: 'Duplicate payer allocation for the same member is not allowed.' };
      }
      seenPayers.add(payerMember.id);
      if (amtCheck.value > 0) {
        normalizedAllocations.push({
          memberId: payerMember.id,
          memberName: payerMember.name,
          amount: amtCheck.value,
        });
        paidPersonally = Math.round((paidPersonally + amtCheck.value) * 100) / 100;
      }
    }

    if (
      expenseData.paidPersonally !== undefined &&
      expenseData.paidPersonally > 0 &&
      Math.abs(personalCheck.value - paidPersonally) > 0.01
    ) {
      return {
        valid: false,
        message: 'Personal payment total must match the sum of member payment allocations.',
      };
    }
  } else {
    paidPersonally = personalCheck.value;
    if (paidPersonally > 0) {
      const payer = group.members.find((m) => m.id === expenseData.personalPayerId);
      if (!payer) {
        return { valid: false, message: 'Selected payer does not belong to this group.' };
      }
      normalizedAllocations = [
        {
          memberId: payer.id,
          memberName: payer.name,
          amount: paidPersonally,
        },
      ];
    }
  }

  if (paidPersonally > 0 && normalizedAllocations.length === 0) {
    return { valid: false, message: 'Please assign personal payment amounts to at least one member.' };
  }

  const totalAllocated = Math.round((paidFromGroupFund + paidPersonally) * 100) / 100;
  if (Math.abs(totalAllocated - totalCheck.value) > 0.01) {
    return {
      valid: false,
      message: 'Total allocated payments (group fund + personal payers) must equal the expense total.',
    };
  }

  const resolvedPaymentSource: PaymentSourceType =
    paidFromGroupFund > 0 && paidPersonally > 0
      ? 'split_group_personal'
      : paidFromGroupFund > 0
      ? 'group_fund'
      : 'personal';

  const resolvedPayerId =
    normalizedAllocations.length > 0 ? normalizedAllocations[0].memberId : undefined;
  const resolvedPayerName =
    normalizedAllocations.length === 1
      ? normalizedAllocations[0].memberName
      : normalizedAllocations.length > 1
      ? normalizedAllocations.map((a) => a.memberName).join(', ')
      : undefined;

  if (paidFromGroupFund > 0 && paidFromGroupFund > currentRemainingFund + 0.01) {
    return {
      valid: false,
      message: `Insufficient group funds: Remaining fund is only ${currentRemainingFund.toLocaleString()} ${group.currency}.`,
    };
  }

  const dateCheck = validateTransactionDate(expenseData.date);
  if (!dateCheck.valid) {
    return { valid: false, message: dateCheck.message };
  }

  return {
    valid: true,
    data: {
      fundId: expenseData.fundId || undefined,
      fundName: expenseData.fundName || undefined,
      amount: totalCheck.value,
      description: cleanDesc,
      date: dateCheck.date,
      sharedMemberIds: uniqueSharedIds,
      paymentSource: resolvedPaymentSource,
      paidFromGroupFund,
      purchaserId: purchaser.id,
      purchaserName: purchaser.name,
      paidPersonally,
      personalPayerId: resolvedPayerId,
      personalPayerName: resolvedPayerName,
      personalAllocations: normalizedAllocations,
    },
  };
}

export function expenseReferencesDepartedMember(
  group: Group,
  expense: Expense
): boolean {
  const memberIds = new Set(group.members.map((m) => m.id));
  if ((expense.sharedMemberIds || []).some((id) => !memberIds.has(id))) {
    return true;
  }
  if (expense.personalPayerId && !memberIds.has(expense.personalPayerId)) {
    return true;
  }
  if (expense.purchaserId && !memberIds.has(expense.purchaserId)) {
    return true;
  }
  if (
    Array.isArray(expense.personalAllocations) &&
    expense.personalAllocations.some((a) => (a.amount || 0) > 0 && !memberIds.has(a.memberId))
  ) {
    return true;
  }
  return false;
}

export function validateExpenseDelete(
  group: Group | null,
  currentMember: Member | null,
  expense: Expense | undefined
): ValidationResult<{ expense: Expense }> {
  if (!group || !currentMember) {
    return { valid: false, message: 'No active authorized group session.' };
  }
  if (!expense || expense.groupId !== group.id) {
    return { valid: false, message: 'Expense not found in this group.' };
  }
  if (!canModifyExpense(currentMember, expense)) {
    return {
      valid: false,
      message: 'Permission denied: Only the creator, purchaser, or an Admin/Co-Admin can modify this expense.',
    };
  }
  if (expenseReferencesDepartedMember(group, expense)) {
    return {
      valid: false,
      message:
        'Historical expenses involving a departed member cannot be deleted so remaining balances stay accurate.',
    };
  }
  return { valid: true, data: { expense } };
}

export function validateExpenseEdit(
  group: Group | null,
  currentMember: Member | null,
  existingExpense: Expense | undefined,
  currentRemainingFund: number,
  expenseData: ExpenseInput
): ValidationResult<{ existingExpense: Expense; normalized: ExpenseInput }> {
  if (!group || !currentMember) {
    return { valid: false, message: 'No active authorized group session.' };
  }
  if (!existingExpense || existingExpense.groupId !== group.id) {
    return { valid: false, message: 'Expense not found in this group.' };
  }
  if (!canModifyExpense(currentMember, existingExpense)) {
    return {
      valid: false,
      message: 'Permission denied: Only the creator, purchaser, or an Admin/Co-Admin can modify this expense.',
    };
  }

  if (expenseReferencesDepartedMember(group, existingExpense)) {
    const descCheck = validateDescription(expenseData.description, {
      required: true,
      requiredMessage: 'Please enter what the expense was for.',
    });
    if (!descCheck.valid) {
      return { valid: false, message: descCheck.message || 'Please enter what the expense was for.' };
    }
    const cleanDesc = descCheck.value;
    const dateCheck = validateTransactionDate(expenseData.date);
    if (!dateCheck.valid) {
      return { valid: false, message: dateCheck.message };
    }
    const sortedExisting = [...(existingExpense.sharedMemberIds || [])].sort().join(',');
    const sortedIncoming = [...Array.from(new Set(expenseData.sharedMemberIds || []))]
      .filter(Boolean)
      .sort()
      .join(',');
    const sameFundId =
      (expenseData.paidFromGroupFund || 0) <= 0 ||
      !existingExpense.fundId ||
      !expenseData.fundId ||
      expenseData.fundId === existingExpense.fundId;
    const normExistingAllocs = (existingExpense.personalAllocations || [])
      .filter((a) => (a.amount || 0) > 0)
      .map((a) => `${a.memberId}:${Math.round(a.amount * 100)}`)
      .sort()
      .join(',');
    const normIncomingAllocs = (expenseData.personalAllocations || [])
      .filter((a) => (a.amount || 0) > 0)
      .map((a) => `${a.memberId}:${Math.round(a.amount * 100)}`)
      .sort()
      .join(',');

    if (
      Math.abs((expenseData.amount || 0) - existingExpense.amount) > 0.01 ||
      Math.abs((expenseData.paidFromGroupFund || 0) - (existingExpense.paidFromGroupFund || 0)) >
        0.01 ||
      Math.abs((expenseData.paidPersonally || 0) - (existingExpense.paidPersonally || 0)) > 0.01 ||
      sortedExisting !== sortedIncoming ||
      !sameFundId ||
      (normExistingAllocs && normIncomingAllocs && normExistingAllocs !== normIncomingAllocs)
    ) {
      return {
        valid: false,
        message:
          'Amounts, funds, and participants cannot be modified on expenses involving a departed member.',
      };
    }

    return {
      valid: true,
      data: {
        existingExpense,
        normalized: {
          fundId: existingExpense.fundId,
          fundName: existingExpense.fundName,
          amount: existingExpense.amount,
          description: cleanDesc,
          date: dateCheck.date,
          sharedMemberIds: existingExpense.sharedMemberIds,
          paymentSource: existingExpense.paymentSource,
          paidFromGroupFund: existingExpense.paidFromGroupFund,
          purchaserId: existingExpense.purchaserId,
          purchaserName: existingExpense.purchaserName,
          personalPayerId: existingExpense.personalPayerId,
          personalPayerName: existingExpense.personalPayerName,
          personalAllocations: existingExpense.personalAllocations,
          paidPersonally: existingExpense.paidPersonally,
        },
      },
    };
  }

  const effectiveRemainingFund =
    Math.round((currentRemainingFund + (existingExpense.paidFromGroupFund || 0)) * 100) / 100;
  const payloadCheck = validateExpensePayload(
    group,
    currentMember,
    effectiveRemainingFund,
    expenseData
  );
  if (!payloadCheck.valid) {
    return { valid: false, message: payloadCheck.message };
  }
  return {
    valid: true,
    data: {
      existingExpense,
      normalized: payloadCheck.data,
    },
  };
}

export function validateLoanPayload(
  group: Group | null,
  currentMember: Member | null,
  borrowerId: string,
  lenderId: string,
  amount: unknown,
  description: string,
  date: string
): ValidationResult<{
  borrower: Member;
  lender: Member;
  amount: number;
  description: string;
  date: string;
}> {
  if (!group || !currentMember) {
    return { valid: false, message: 'No active authorized group session.' };
  }
  if (!canRecordLoan(currentMember, borrowerId, lenderId)) {
    return {
      valid: false,
      message: 'Members can only record personal loans that involve themselves.',
    };
  }
  if (borrowerId === lenderId) {
    return { valid: false, message: 'Borrower and lender must be different roommates.' };
  }
  const borrower = group.members.find((m) => m.id === borrowerId);
  const lender = group.members.find((m) => m.id === lenderId);
  if (!borrower || !lender) {
    return { valid: false, message: 'Both borrower and lender must belong to this group.' };
  }
  const amountCheck = validateFinancialAmount(amount);
  if (!amountCheck.valid) {
    return { valid: false, message: amountCheck.error || 'Loan amount must be greater than zero.' };
  }
  const descCheck = validateDescription(description, {
    required: true,
    requiredMessage: 'Please provide a reason or item description.',
  });
  if (!descCheck.valid) {
    return {
      valid: false,
      message: descCheck.message || 'Please provide a reason or item description.',
    };
  }
  const cleanDesc = descCheck.value;
  const dateCheck = validateTransactionDate(date);
  if (!dateCheck.valid) {
    return { valid: false, message: dateCheck.message };
  }
  return {
    valid: true,
    data: {
      borrower,
      lender,
      amount: amountCheck.value,
      description: cleanDesc,
      date: dateCheck.date,
    },
  };
}

export function validateLoanRepaymentSubmission(
  group: Group | null,
  currentMember: Member | null,
  loan: PersonalLoan | undefined,
  amount: unknown,
  date: string,
  note?: string
): ValidationResult<{
  loan: PersonalLoan;
  repayAmount: number;
  date: string;
  cleanNote: string;
}> {
  if (!group || !currentMember) {
    return { valid: false, message: 'No active authorized group session.' };
  }
  if (!loan || loan.groupId !== group.id) {
    return { valid: false, message: 'Loan contract not found in this group.' };
  }
  if (!canSubmitLoanRepayment(currentMember, loan)) {
    return {
      valid: false,
      message: 'Only the borrower can submit a repayment for this loan.',
    };
  }
  if (loan.status === 'written_off') {
    return { valid: false, message: 'This loan has been written off and can no longer be repaid.' };
  }
  if (loan.status === 'settled' || loan.remainingAmount <= 0) {
    return { valid: false, message: 'This loan has already been fully settled.' };
  }
  const dateCheck = validateTransactionDate(date);
  if (!dateCheck.valid) {
    return { valid: false, message: dateCheck.message };
  }
  const amountCheck = validateFinancialAmount(amount);
  if (!amountCheck.valid) {
    return { valid: false, message: amountCheck.error || 'Repayment amount must be greater than zero.' };
  }
  const pendingTotal = getLoanPendingRepaymentsTotal(loan);
  const availableToRepay = getLoanAvailableToRepay(loan);
  if (availableToRepay <= 0) {
    return {
      valid: false,
      message: 'All remaining loan balance is already covered by pending repayments awaiting confirmation.',
    };
  }
  if (amountCheck.value > availableToRepay + 0.005) {
    return {
      valid: false,
      message:
        pendingTotal > 0
          ? `Amount exceeds available balance (${availableToRepay.toLocaleString()} ${group.currency} remaining after ${pendingTotal.toLocaleString()} ${group.currency} pending).`
          : `Amount exceeds remaining debt (${loan.remainingAmount.toLocaleString()} ${group.currency}).`,
    };
  }
  const cleanNote = sanitizeText(note || '', 200) || 'Cash repayment';
  return {
    valid: true,
    data: {
      loan,
      repayAmount: amountCheck.value,
      date: dateCheck.date,
      cleanNote,
    },
  };
}

export function validateLoanRepaymentReview(
  group: Group | null,
  currentMember: Member | null,
  loan: PersonalLoan | undefined,
  repaymentId: string,
  decision: 'confirmed' | 'rejected'
): ValidationResult<{
  loan: PersonalLoan;
  repayment: LoanRepayment;
  decision: 'confirmed' | 'rejected';
  newRemaining: number;
  isSettled: boolean;
}> {
  if (!group || !currentMember) {
    return { valid: false, message: 'No active authorized group session.' };
  }
  if (!loan || loan.groupId !== group.id) {
    return { valid: false, message: 'Loan contract not found in this group.' };
  }
  if (!canReviewLoanRepayment(currentMember, loan)) {
    return {
      valid: false,
      message: 'Permission denied: Only the original lender can confirm or reject a loan repayment.',
    };
  }
  const repayment = (loan.repayments || []).find((r) => r.id === repaymentId);
  if (!repayment) {
    return { valid: false, message: 'Repayment record not found.' };
  }
  if (repayment.status !== 'pending') {
    return { valid: false, message: 'This repayment has already been reviewed.' };
  }
  if (loan.status === 'written_off') {
    return { valid: false, message: 'This loan has already been written off.' };
  }
  if (decision === 'confirmed') {
    if (loan.status === 'settled' || loan.remainingAmount <= 0) {
      return { valid: false, message: 'This loan has already been fully settled.' };
    }
    if (repayment.amount > loan.remainingAmount + 0.005) {
      return {
        valid: false,
        message: `Repayment amount exceeds remaining debt (${loan.remainingAmount.toLocaleString()} ${group.currency}).`,
      };
    }
    const rawRemaining = Math.round((loan.remainingAmount - repayment.amount) * 100) / 100;
    const newRemaining = rawRemaining < 0.01 ? 0 : rawRemaining;
    return {
      valid: true,
      data: {
        loan,
        repayment,
        decision,
        newRemaining,
        isSettled: newRemaining === 0,
      },
    };
  }
  return {
    valid: true,
    data: {
      loan,
      repayment,
      decision,
      newRemaining: loan.remainingAmount,
      isSettled: loan.status === 'settled',
    },
  };
}

export function validateLoanRepaymentPayload(
  group: Group | null,
  currentMember: Member | null,
  loan: PersonalLoan | undefined,
  amount: unknown,
  date: string,
  note?: string
): ValidationResult<{
  loan: PersonalLoan;
  repayAmount: number;
  newRemaining: number;
  isSettled: boolean;
  date: string;
  cleanNote: string;
}> {
  if (!group || !currentMember) {
    return { valid: false, message: 'No active authorized group session.' };
  }
  if (!loan || loan.groupId !== group.id) {
    return { valid: false, message: 'Loan contract not found in this group.' };
  }
  if (!canRecordLoanRepayment(currentMember, loan)) {
    return {
      valid: false,
      message: 'Only the original lender can confirm a loan repayment.',
    };
  }
  if (loan.status === 'written_off') {
    return { valid: false, message: 'This loan has been written off and can no longer be repaid.' };
  }
  if (loan.status === 'settled' || loan.remainingAmount <= 0) {
    return { valid: false, message: 'This loan has already been fully settled.' };
  }
  const dateCheck = validateTransactionDate(date);
  if (!dateCheck.valid) {
    return { valid: false, message: dateCheck.message };
  }
  const amountCheck = validateFinancialAmount(amount);
  if (!amountCheck.valid) {
    return { valid: false, message: amountCheck.error || 'Repayment amount must be greater than zero.' };
  }
  if (amountCheck.value > loan.remainingAmount + 0.005) {
    return {
      valid: false,
      message: `Amount exceeds remaining debt (${loan.remainingAmount.toLocaleString()} ${group.currency}).`,
    };
  }
  const rawRemaining = Math.round((loan.remainingAmount - amountCheck.value) * 100) / 100;
  const newRemaining = rawRemaining < 0.01 ? 0 : rawRemaining;
  const cleanNote = sanitizeText(note || '', 200) || 'Cash repayment';
  return {
    valid: true,
    data: {
      loan,
      repayAmount: amountCheck.value,
      newRemaining,
      isSettled: newRemaining === 0,
      date: dateCheck.date,
      cleanNote,
    },
  };
}

export function validateSettlementPayload(
  group: Group | null,
  currentMember: Member | null,
  financialSummary: GroupFinancialSummary,
  fromMemberId: string,
  toMemberId: string,
  amount: unknown
): ValidationResult<{ fromMember: Member; toMember: Member; amount: number }> {
  if (!group || !currentMember) {
    return { valid: false, message: 'No active authorized group session.' };
  }
  if (!canMarkSettlementPaid(currentMember, toMemberId)) {
    return {
      valid: false,
      message: 'Only the receiving member or an Admin/Co-Admin can mark this settlement as paid.',
    };
  }
  if (fromMemberId === toMemberId) {
    return { valid: false, message: 'Payer and receiver must be different members.' };
  }
  const fromMember = group.members.find((m) => m.id === fromMemberId);
  const toMember = group.members.find((m) => m.id === toMemberId);
  if (!fromMember || !toMember) {
    return { valid: false, message: 'Both members must belong to this group.' };
  }
  const amountCheck = validateFinancialAmount(amount);
  if (!amountCheck.valid) {
    return { valid: false, message: 'Invalid settlement amount.' };
  }

  const fromStat = financialSummary.memberStats[fromMemberId];
  const toStat = financialSummary.memberStats[toMemberId];
  if (!fromStat || !toStat || fromStat.currentBalance >= -0.5 || toStat.currentBalance <= 0.5) {
    return { valid: false, message: 'No pending settlement balance exists between these members.' };
  }

  const statsList = Object.values(financialSummary.memberStats);
  const sumDebtors = statsList
    .filter((s) => s.currentBalance < -0.5)
    .reduce((sum, s) => sum + Math.abs(s.currentBalance), 0);
  const sumCreditors = statsList
    .filter((s) => s.currentBalance > 0.5)
    .reduce((sum, s) => sum + s.currentBalance, 0);

  let fromPayableCap = Math.abs(fromStat.currentBalance);
  if ((financialSummary.forfeitedByDeparted || 0) > 0.5 && sumDebtors > sumCreditors + 0.5) {
    fromPayableCap = Math.min(
      fromPayableCap,
      financialSummary.settlements
        .filter((s) => s.fromMemberId === fromMemberId)
        .reduce((sum, s) => sum + s.amount, 0)
    );
  }

  let toReceivableCap = toStat.currentBalance;
  if ((financialSummary.uncollectibleFromDeparted || 0) > 0.5 && sumCreditors > sumDebtors + 0.5) {
    toReceivableCap = Math.min(
      toReceivableCap,
      financialSummary.settlements
        .filter((s) => s.toMemberId === toMemberId)
        .reduce((sum, s) => sum + s.amount, 0)
    );
  }

  const maxPayable = Math.min(fromPayableCap, toReceivableCap);
  if (maxPayable <= 0) {
    return { valid: false, message: 'No pending settlement balance exists between these members.' };
  }
  if (amountCheck.value > maxPayable) {
    return { valid: false, message: 'Settlement amount exceeds the current net balance due.' };
  }

  return {
    valid: true,
    data: { fromMember, toMember, amount: amountCheck.value },
  };
}

export function validateCoAdminChange(
  group: Group | null,
  currentMember: Member | null,
  targetMemberId: string
): ValidationResult<{ targetMember: Member }> {
  if (!group || !currentMember) {
    return { valid: false, message: 'No active authorized group session.' };
  }
  if (!canManageCoAdmins(currentMember)) {
    return { valid: false, message: 'Only the Main Admin can manage Co-Admin roles.' };
  }
  if (targetMemberId === group.mainAdminId) {
    return { valid: false, message: 'Main Admin role cannot be modified.' };
  }
  const targetMember = group.members.find((m) => m.id === targetMemberId);
  if (!targetMember) {
    return { valid: false, message: 'Member does not belong to this group.' };
  }
  return { valid: true, data: { targetMember } };
}

export function validateRemoveMember(
  group: Group | null,
  currentMember: Member | null,
  targetMemberId: string
): ValidationResult<{ targetMember: Member }> {
  if (!group || !currentMember) {
    return { valid: false, message: 'No active authorized group session.' };
  }
  const targetMember = group.members.find((m) => m.id === targetMemberId);
  if (!targetMember) {
    return { valid: false, message: 'Member does not belong to this group.' };
  }
  if (targetMember.id === currentMember.id) {
    return { valid: false, message: 'Use Leave This Group to remove yourself.' };
  }
  if (targetMember.id === group.mainAdminId || targetMember.role === 'main_admin') {
    return { valid: false, message: 'Main Admin cannot be removed from the group.' };
  }
  if (!canRemoveGroupMember(currentMember, targetMember)) {
    if (currentMember.role === 'co_admin') {
      return { valid: false, message: 'Co-Admins can only remove ordinary members.' };
    }
    return { valid: false, message: 'Permission denied: Members cannot remove other members.' };
  }
  return { valid: true, data: { targetMember } };
}

export function validateTransferOwnership(
  group: Group | null,
  currentMember: Member | null,
  newOwnerId: string
): ValidationResult<{ newOwner: Member }> {
  if (!group || !currentMember) {
    return { valid: false, message: 'No active authorized group session.' };
  }
  if (!isMainAdmin(currentMember) || currentMember.id !== group.mainAdminId) {
    return { valid: false, message: 'Only the Main Admin can transfer main ownership.' };
  }
  if (newOwnerId === currentMember.id || newOwnerId === group.mainAdminId) {
    return { valid: false, message: 'You are already the Main Admin of this group.' };
  }
  const newOwner = group.members.find((m) => m.id === newOwnerId);
  if (!newOwner || !canTransferMainOwnership(currentMember, newOwner)) {
    return { valid: false, message: 'Selected member does not belong to this group.' };
  }
  return { valid: true, data: { newOwner } };
}

export function applyGroupSettingsUpdate(
  group: Group,
  currentMember: Member | null,
  input: GroupSettingsUpdateInput,
  hashedPassword?: PasswordHashResult
): ValidationResult<Group> {
  if (!canEditGroupSettings(currentMember)) {
    return { valid: false, message: 'Only the Main Admin can update group settings.' };
  }

  const nextName = input.name !== undefined ? sanitizeText(input.name, 80) : group.name;
  if (!nextName) {
    return { valid: false, message: 'Group name cannot be empty.' };
  }

  let nextDescription = group.description;
  if (input.description !== undefined) {
    const descCheck = validateDescription(input.description, { required: false });
    if (!descCheck.valid) {
      return { valid: false, message: descCheck.message || 'Invalid group description.' };
    }
    nextDescription = descCheck.value;
  }

  let nextExpected = group.expectedContributionPerMember;
  if (input.expectedContributionPerMember !== undefined) {
    const check = validateFinancialAmount(input.expectedContributionPerMember, { allowZero: true });
    if (!check.valid) {
      return { valid: false, message: 'Expected contribution must be a valid non-negative number.' };
    }
    nextExpected = check.value;
  }

  const updated: Group = {
    ...group,
    name: nextName,
    description: nextDescription,
    expectedContributionPerMember: nextExpected,
    ...(hashedPassword
      ? {
          passwordHash: hashedPassword.hash,
          passwordSalt: hashedPassword.salt,
          passwordAlgorithm: hashedPassword.algorithm,
        }
      : {}),
  };

  return { valid: true, data: updated };
}
