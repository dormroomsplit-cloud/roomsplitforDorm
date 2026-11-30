import { Expense, Member, PersonalLoan } from '../types';

export function isMainAdmin(member?: Member | null): boolean {
  return member?.role === 'main_admin';
}

export function isCoAdmin(member?: Member | null): boolean {
  return member?.role === 'co_admin';
}

export function isAdminOrCoAdmin(member?: Member | null): boolean {
  return member?.role === 'main_admin' || member?.role === 'co_admin';
}

/** Only Main Admin can edit group name, password, description, or manage Co-Admins. */
export function canEditGroupSettings(member?: Member | null): boolean {
  return isMainAdmin(member);
}

/** Only Main Admin can appoint or remove Co-Admins. */
export function canManageCoAdmins(member?: Member | null): boolean {
  return isMainAdmin(member);
}

/**
 * Member removal rules:
 * - Main Admin can remove Co-Admins and ordinary Members (never themselves / Main Admin).
 * - Co-Admin can remove ordinary Members only (never Main Admin, another Co-Admin, or self).
 * - Ordinary Members cannot remove anyone.
 */
export function canRemoveGroupMember(
  actor?: Member | null,
  target?: Member | null
): boolean {
  if (!actor || !target) return false;
  if (actor.id === target.id) return false;
  if (target.role === 'main_admin') return false;
  if (actor.role === 'main_admin') {
    return target.role === 'co_admin' || target.role === 'member';
  }
  if (actor.role === 'co_admin') {
    return target.role === 'member';
  }
  return false;
}

/** Only Main Admin can transfer main ownership to another existing group member. */
export function canTransferMainOwnership(
  actor?: Member | null,
  target?: Member | null
): boolean {
  if (!actor || !target) return false;
  return isMainAdmin(actor) && target.id !== actor.id;
}

/** Only Admin or Co-Admin can directly add/confirm funds into the group balance. */
export function canDirectAddFund(member?: Member | null): boolean {
  return isAdminOrCoAdmin(member);
}

/** Only Main Admin or Co-Admin can add or deduct money in the group fund. */
export function canAddOrDeductGroupFund(member?: Member | null): boolean {
  return isAdminOrCoAdmin(member);
}

/** STRICTLY Main Admin ONLY can return money from the group fund to a member. */
export function canReturnGroupFund(member?: Member | null): boolean {
  return isMainAdmin(member);
}

/** STRICTLY Main Admin ONLY can customize existing fund settings and contribution arrangements. */
export function canCustomizeGroupFund(member?: Member | null): boolean {
  return isMainAdmin(member);
}

/** STRICTLY Main Admin ONLY can create additional group funds. */
export function canCreateAdditionalFund(member?: Member | null): boolean {
  return isMainAdmin(member);
}

/** STRICTLY Main Admin ONLY can manage individual member fund adjustments/targets. */
export function canManageMemberFunds(member?: Member | null): boolean {
  return isMainAdmin(member);
}

/** Only Admin or Co-Admin can approve or reject member fund requests. */
export function canApproveFundRequests(member?: Member | null): boolean {
  return isAdminOrCoAdmin(member);
}

/** Regular members can submit and modify pending fund requests for themselves (awaiting approval). */
export function canRequestFund(member?: Member | null): boolean {
  return Boolean(member);
}

/** Any group member can log a shared expense. */
export function canAddExpense(member?: Member | null): boolean {
  return Boolean(member);
}

/**
 * Expense creators, purchasers, Main Admins, and Co-Admins can edit or delete an expense.
 */
export function canModifyExpense(
  member?: Member | null,
  expense?: Pick<Expense, 'createdByMemberId' | 'purchaserId'> | null
): boolean {
  if (!member || !expense) return false;
  if (isAdminOrCoAdmin(member)) return true;
  if (member.id === expense.createdByMemberId) return true;
  if (expense.purchaserId && member.id === expense.purchaserId) return true;
  return false;
}

/**
 * Admin / Co-Admin can record any 1-on-1 loan.
 * Regular members can only record loans where they are the borrower or lender.
 */
export function canRecordLoan(
  member: Member | null | undefined,
  borrowerId: string,
  lenderId: string
): boolean {
  if (!member) return false;
  if (isAdminOrCoAdmin(member)) return true;
  return member.id === borrowerId || member.id === lenderId;
}

/**
 * Only the borrower of a loan can submit a repayment request (starts as pending).
 */
export function canSubmitLoanRepayment(
  member: Member | null | undefined,
  loan: Pick<PersonalLoan, 'borrowerId'> | null | undefined
): boolean {
  if (!member || !loan) return false;
  return member.id === loan.borrowerId;
}

/**
 * Only the original lender who gave the money can confirm or reject a pending repayment.
 */
export function canReviewLoanRepayment(
  member: Member | null | undefined,
  loan: Pick<PersonalLoan, 'lenderId'> | null | undefined
): boolean {
  if (!member || !loan) return false;
  return member.id === loan.lenderId;
}

/**
 * Only the original lender who gave the money can directly record or confirm loan repayments.
 */
export function canRecordLoanRepayment(
  member: Member | null | undefined,
  loan: Pick<PersonalLoan, 'lenderId' | 'borrowerId'>
): boolean {
  if (!member) return false;
  return member.id === loan.lenderId;
}

/**
 * Only Admin, Co-Admin, or the Creditor receiving payment can mark a peer settlement as paid.
 */
export function canMarkSettlementPaid(
  member: Member | null | undefined,
  toMemberId: string
): boolean {
  if (!member) return false;
  if (isAdminOrCoAdmin(member)) return true;
  return member.id === toMemberId;
}
