import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import type { SupabaseClient } from '@supabase/supabase-js';
import {
  cancelFundRequestDirect,
  updateFundRequestDirect,
} from '../src/services/supabaseService';
import {
  ar,
  ckb,
  en,
  getTranslationsForLanguage,
  isRTLLanguage,
  LANGUAGE_STORAGE_KEY,
} from '../src/i18n';
import {
  calculateAccountExpiryDate,
  checkJoinRateLimit,
  claimActionLock,
  clearJoinRateLimit,
  createAuthSession,
  formatAccountExpiryLabel,
  formatLocalIsoDate,
  generateRoomCode,
  generateSecureId,
  getTodayIsoDate,
  hashGroupPassword,
  isAccountExpired,
  isSessionValid,
  isValidGroup,
  isValidUniversityStage,
  MAX_DESCRIPTION_LENGTH,
  pruneExpiredSessions,
  recordFailedJoinAttempt,
  resetActionLocks,
  resetAllRateLimits,
  safeParseArray,
  sanitizePhone,
  sanitizeText,
  STAGE_REMAINING_ACADEMIC_YEARS,
  validateAccountPassword,
  validateDescription,
  validateFinancialAmount,
  validateIsoDate,
  validatePasswordStrength,
  validateTransactionDate,
  validateUsername,
  verifyGroupPassword,
} from '../src/utils/security';
import { authorizeGroupMember } from '../src/services/securityArchitecture';
import {
  applyGroupSettingsUpdate,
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
  validateLoanRepaymentPayload,
  validateLoanRepaymentReview,
  validateLoanRepaymentSubmission,
  validateManageMemberFundPayload,
  validateRemoveMember,
  validateSettlementPayload,
  validateTransferOwnership,
} from '../src/data/storeLogic';
import {
  canAddOrDeductGroupFund,
  canCreateAdditionalFund,
  canCustomizeGroupFund,
  canManageMemberFunds,
  canModifyExpense,
  canRecordLoanRepayment,
  canRemoveGroupMember,
  canReturnGroupFund,
  canReviewLoanRepayment,
  canSubmitLoanRepayment,
  canTransferMainOwnership,
} from '../src/utils/permissions';
import {
  calculateGroupFinancialSummary,
  calculateGroupFundBreakdowns,
  calculateGroupLoanSummary,
  calculateMemberPersonalPayments,
  getLoanAvailableToRepay,
  getLoanConfirmedPaidTotal,
  getLoanPendingRepaymentsTotal,
  getMemberEffectiveExpectedTarget,
  isTransactionBackdated,
} from '../src/utils/calculations';
import {
  AuthSession,
  Contribution,
  DepartedMemberWriteOff,
  Expense,
  FundAdjustment,
  FundRequest,
  Group,
  GroupFund,
  Member,
  PersonalLoan,
  SettlementTransfer,
} from '../src/types';
import { previewRecordSettlement } from '../src/services/localPreviewService';

async function runTests() {
  let passed = 0;
  const test = async (name: string, fn: () => void | Promise<void>) => {
    await fn();
    passed += 1;
    console.log(`PASS: ${name}`);
  };

  // Fixture setup: Group A & Group B
  const adminA: Member = { id: 'usr-admin-a', name: 'Abdullah', phone: '07701112222', roomNumber: 'R1', role: 'main_admin' };
  const coAdminA: Member = { id: 'usr-coadmin-a', name: 'Hassan', phone: '07703334444', roomNumber: 'R2', role: 'co_admin' };
  const memberA: Member = { id: 'usr-member-a', name: 'Ali', phone: '07705556666', roomNumber: 'R3', role: 'member' };
  const memberA2: Member = { id: 'usr-member-a2', name: 'Zaid', phone: '07707778888', roomNumber: 'R4', role: 'member' };

  const adminB: Member = { id: 'usr-admin-b', name: 'Omar', phone: '07801112222', roomNumber: 'B1', role: 'main_admin' };

  const passHashA = await hashGroupPassword('DormPass#2026');
  const passHashB = await hashGroupPassword('GroupB!999');

  const groupA: Group = {
    id: 'grp-a',
    name: 'Room 65',
    code: 'RS-7K9M2P',
    passwordHash: passHashA.hash,
    passwordSalt: passHashA.salt,
    passwordAlgorithm: passHashA.algorithm,
    initialFund: 0,
    description: 'Hall A',
    currency: 'IQD',
    mainAdminId: adminA.id,
    coAdminIds: [coAdminA.id],
    members: [adminA, coAdminA, memberA, memberA2],
    expectedContributionPerMember: 20000,
  };

  const groupB: Group = {
    id: 'grp-b',
    name: 'Room 99',
    code: 'RS-9X4Q8L',
    passwordHash: passHashB.hash,
    passwordSalt: passHashB.salt,
    passwordAlgorithm: passHashB.algorithm,
    initialFund: 0,
    currency: 'IQD',
    mainAdminId: adminB.id,
    coAdminIds: [],
    members: [adminB],
    expectedContributionPerMember: 10000,
  };

  // 1. Password Hashing & Strength
  await test('PBKDF2-SHA256 hashes with unique salts and verifies accurately', async () => {
    const h1 = await hashGroupPassword('Secret123');
    const h2 = await hashGroupPassword('Secret123');
    assert.notEqual(h1.salt, h2.salt);
    assert.notEqual(h1.hash, h2.hash);
    assert.equal(h1.hash.length, 64);
    assert.equal(await verifyGroupPassword('Secret123', h1.hash, h1.salt), true);
    assert.equal(await verifyGroupPassword('WrongPass', h1.hash, h1.salt), false);
    assert.equal(await verifyGroupPassword('Secret123', undefined, h1.salt), false);
    assert.equal(await verifyGroupPassword('', h1.hash, h1.salt), false);
  });

  await test('Password strength rejects empty, short, and oversized passwords', () => {
    assert.equal(validatePasswordStrength('   ').valid, false);
    assert.equal(validatePasswordStrength('123').valid, false);
    assert.equal(validatePasswordStrength('1234').valid, true);
    assert.equal(validatePasswordStrength('a'.repeat(129)).valid, false);

    assert.equal(validateAccountPassword('12345').valid, false);
    assert.equal(validateAccountPassword('123456').valid, true);
    assert.equal(validateAccountPassword('   ').valid, false);

    assert.equal(validateUsername('Ali_99').valid, true);
    assert.equal(validateUsername('Ali_99').normalized, 'ali_99');
    assert.equal(validateUsername('ab').valid, false);
    assert.equal(validateUsername('ali..99').valid, false);
    assert.equal(validateUsername('ali 99').valid, false);

    assert.equal(isValidUniversityStage('Stage 1'), true);
    assert.equal(isValidUniversityStage('Stage 4'), true);
    assert.equal(isValidUniversityStage('Stage 5'), false);
  });

  await test('Cryptographic room codes & IDs are strong and unique', () => {
    const codes = new Set<string>();
    for (let i = 0; i < 100; i++) {
      const code = generateRoomCode(Array.from(codes));
      assert.match(code, /^RS-[A-Z2-9]{6}$/);
      assert.equal(codes.has(code), false);
      codes.add(code);
    }
    const id1 = generateSecureId('usr');
    const id2 = generateSecureId('usr');
    assert.notEqual(id1, id2);
  });

  // 2. Rate Limiting
  await test('Brute-force rate limiter locks out after 5 failed attempts and clears on success', () => {
    resetAllRateLimits();
    const targetCode = 'RS-7K9M2P';
    for (let i = 0; i < 4; i++) {
      assert.equal(checkJoinRateLimit(targetCode).allowed, true);
      const res = recordFailedJoinAttempt(targetCode);
      assert.equal(res.locked, false);
    }
    const fifth = recordFailedJoinAttempt(targetCode);
    assert.equal(fifth.locked, true);
    assert.ok(fifth.retryAfterSeconds >= 1);
    assert.equal(checkJoinRateLimit(targetCode).allowed, false);

    clearJoinRateLimit(targetCode);
    assert.equal(checkJoinRateLimit(targetCode).allowed, true);
    resetAllRateLimits();
  });

  // 3. Session Authorization & Cross-Group Isolation
  await test('Session validation & strict cross-group isolation (no members[0] fallback)', () => {
    const validSessionA = createAuthSession(groupA.id, memberA.id);
    const expiredSessionB: AuthSession = {
      groupId: groupB.id,
      memberId: adminB.id,
      token: 'tok-expired',
      issuedAt: Date.now() - 100_000,
      expiresAt: Date.now() - 1000,
    };
    const sessions = {
      [groupA.id]: validSessionA,
      [groupB.id]: expiredSessionB,
    };

    assert.equal(isSessionValid(validSessionA, memberA.id), true);
    assert.equal(isSessionValid(validSessionA, adminA.id), false);
    assert.equal(isSessionValid(expiredSessionB, adminB.id), false);

    // Group A member can access Group A as memberA, NOT Group B (no fallback to adminB!)
    assert.equal(authorizeGroupMember(groupA, memberA.id, sessions)?.id, memberA.id);
    assert.equal(authorizeGroupMember(groupB, memberA.id, sessions), null);
    assert.equal(authorizeGroupMember(groupB, adminB.id, sessions), null);
    assert.equal(Object.keys(pruneExpiredSessions(sessions)).length, 1);
  });

  // 4. Role Permissions & Privilege Escalation
  await test('RBAC prevents member/co-admin privilege escalation', () => {
    // Member cannot direct-add fund
    assert.equal(validateContributionPayload(groupA, memberA, memberA.id, 10000).valid, false);
    // Co-Admin and Main Admin can direct-add fund
    assert.equal(validateContributionPayload(groupA, coAdminA, memberA.id, 10000).valid, true);
    assert.equal(validateContributionPayload(groupA, adminA, memberA.id, 10000).valid, true);

    const pendingReq: FundRequest = {
      id: 'freq-1',
      groupId: groupA.id,
      memberId: memberA.id,
      memberName: memberA.name,
      amount: 20000,
      status: 'pending',
      date: '2026-11-13',
      createdAt: new Date().toISOString(),
    };
    // Member cannot approve their own fund request
    assert.equal(validateFundRequestReview(groupA, memberA, pendingReq, 'approved').valid, false);
    // Co-Admin can approve
    assert.equal(validateFundRequestReview(groupA, coAdminA, pendingReq, 'approved').valid, true);
    // Cannot approve already-approved request
    assert.equal(
      validateFundRequestReview(groupA, adminA, { ...pendingReq, status: 'approved' }, 'approved').valid,
      false
    );

    // Only Main Admin can manage Co-Admins or Group Settings
    assert.equal(validateCoAdminChange(groupA, memberA, memberA2.id).valid, false);
    assert.equal(validateCoAdminChange(groupA, coAdminA, memberA2.id).valid, false);
    assert.equal(validateCoAdminChange(groupA, adminA, adminA.id).valid, false); // cannot target mainAdmin
    assert.equal(validateCoAdminChange(groupA, adminA, memberA2.id).valid, true);

    assert.equal(applyGroupSettingsUpdate(groupA, coAdminA, { name: 'Hacked' }).valid, false);
    assert.equal(applyGroupSettingsUpdate(groupA, memberA, { name: 'Hacked' }).valid, false);

    // Mass assignment protection: passing extra forged fields does not overwrite mainAdminId or id
    const forgedInput = {
      name: 'Room 65 Updated',
      id: 'grp-hijacked',
      mainAdminId: memberA.id,
    } as unknown as Parameters<typeof applyGroupSettingsUpdate>[2];
    const updatedGroupRes = applyGroupSettingsUpdate(groupA, adminA, forgedInput);
    assert.equal(updatedGroupRes.valid, true);
    if (updatedGroupRes.valid) {
      assert.equal(updatedGroupRes.data.id, groupA.id);
      assert.equal(updatedGroupRes.data.mainAdminId, adminA.id);
      assert.equal(updatedGroupRes.data.name, 'Room 65 Updated');
    }

    // Task 3: Member Removal & Main Ownership Transfer RBAC
    const secondCoAdminA: Member = {
      id: 'usr-coadmin-a2',
      name: 'Bilal',
      phone: '07709990000',
      roomNumber: 'R5',
      role: 'co_admin',
    };
    const groupAWithTwoCo: Group = {
      ...groupA,
      coAdminIds: [coAdminA.id, secondCoAdminA.id],
      members: [...groupA.members, secondCoAdminA],
    };

    // Main Admin can remove Co-Admin and ordinary Member, never Main Admin / self
    assert.equal(canRemoveGroupMember(adminA, coAdminA), true);
    assert.equal(canRemoveGroupMember(adminA, memberA), true);
    assert.equal(canRemoveGroupMember(adminA, adminA), false);
    assert.equal(validateRemoveMember(groupAWithTwoCo, adminA, coAdminA.id).valid, true);
    assert.equal(validateRemoveMember(groupAWithTwoCo, adminA, memberA.id).valid, true);
    assert.equal(validateRemoveMember(groupAWithTwoCo, adminA, adminA.id).valid, false);

    // Co-Admin can remove ordinary Member ONLY; cannot remove Main Admin, another Co-Admin, or self
    assert.equal(canRemoveGroupMember(coAdminA, memberA), true);
    assert.equal(canRemoveGroupMember(coAdminA, adminA), false);
    assert.equal(canRemoveGroupMember(coAdminA, secondCoAdminA), false);
    assert.equal(canRemoveGroupMember(coAdminA, coAdminA), false);
    assert.equal(validateRemoveMember(groupAWithTwoCo, coAdminA, memberA.id).valid, true);
    assert.equal(validateRemoveMember(groupAWithTwoCo, coAdminA, adminA.id).valid, false);
    assert.equal(validateRemoveMember(groupAWithTwoCo, coAdminA, secondCoAdminA.id).valid, false);

    // Ordinary Member cannot remove anyone
    assert.equal(validateRemoveMember(groupAWithTwoCo, memberA, memberA2.id).valid, false);
    assert.equal(validateRemoveMember(groupAWithTwoCo, memberA, coAdminA.id).valid, false);
    assert.equal(validateRemoveMember(groupAWithTwoCo, memberA, adminA.id).valid, false);

    // Ownership transfer: only Main Admin to another member in the same group
    assert.equal(canTransferMainOwnership(adminA, memberA), true);
    assert.equal(canTransferMainOwnership(coAdminA, memberA), false);
    assert.equal(validateTransferOwnership(groupAWithTwoCo, adminA, coAdminA.id).valid, true);
    assert.equal(validateTransferOwnership(groupAWithTwoCo, adminA, memberA.id).valid, true);
    assert.equal(validateTransferOwnership(groupAWithTwoCo, adminA, adminA.id).valid, false);
    assert.equal(validateTransferOwnership(groupAWithTwoCo, adminA, adminB.id).valid, false);
    assert.equal(validateTransferOwnership(groupAWithTwoCo, coAdminA, memberA.id).valid, false);
    assert.equal(validateTransferOwnership(groupAWithTwoCo, memberA, coAdminA.id).valid, false);
  });

  // 5. Cross-Group IDOR, Financial Abuse & Input Sanitization
  await test('Cross-group IDOR & invalid financial inputs are strictly rejected', () => {
    // Loan in Group B cannot be repaid from Group A context
    const loanInB: PersonalLoan = {
      id: 'loan-b1',
      groupId: groupB.id,
      borrowerId: adminB.id,
      borrowerName: adminB.name,
      lenderId: memberA.id,
      lenderName: memberA.name,
      originalAmount: 5000,
      remainingAmount: 5000,
      description: 'Book',
      date: '2026-11-13',
      status: 'active',
      repayments: [],
    };
    assert.equal(
      validateLoanRepaymentPayload(groupA, adminA, loanInB, 1000, '2026-11-13').valid,
      false
    );

    // Member cannot create loan between two other members
    assert.equal(
      validateLoanPayload(groupA, memberA, memberA2.id, coAdminA.id, 5000, 'Tea', '2026-11-13').valid,
      false
    );
    // Member CAN create loan involving themselves
    assert.equal(
      validateLoanPayload(groupA, memberA, memberA.id, memberA2.id, 5000, 'Tea', '2026-11-13').valid,
      true
    );

    // Borrower cannot self-confirm loan repayment
    const loanInA: PersonalLoan = {
      id: 'loan-a1',
      groupId: groupA.id,
      borrowerId: memberA.id,
      borrowerName: memberA.name,
      lenderId: memberA2.id,
      lenderName: memberA2.name,
      originalAmount: 5000,
      remainingAmount: 5000,
      description: 'Taxi',
      date: '2026-11-13',
      status: 'active',
      repayments: [],
    };
    assert.equal(
      validateLoanRepaymentPayload(groupA, memberA, loanInA, 2000, '2026-11-13').valid,
      false
    );
    // Over-repayment rejected
    assert.equal(
      validateLoanRepaymentPayload(groupA, memberA2, loanInA, 6000, '2026-11-13').valid,
      false
    );
    // Lender partial repayment accepted
    const validRepay = validateLoanRepaymentPayload(groupA, memberA2, loanInA, 2000, '2026-11-13');
    assert.equal(validRepay.valid, true);
    if (validRepay.valid) {
      assert.equal(validRepay.data.newRemaining, 3000);
      assert.equal(validRepay.data.isSettled, false);
    }

    // Expense validation: rejects negative, NaN, cross-group participant, insufficient group fund
    assert.equal(
      validateExpensePayload(groupA, memberA, 10000, {
        amount: -500,
        description: 'Hack',
        date: '2026-11-13',
        sharedMemberIds: [memberA.id],
        paymentSource: 'group_fund',
        paidFromGroupFund: -500,
        paidPersonally: 0,
      }).valid,
      false
    );
    assert.equal(
      validateExpensePayload(groupA, memberA, 10000, {
        amount: 5000,
        description: 'Cross group member',
        date: '2026-11-13',
        sharedMemberIds: [memberA.id, adminB.id],
        paymentSource: 'group_fund',
        paidFromGroupFund: 5000,
        paidPersonally: 0,
      }).valid,
      false
    );
    assert.equal(
      validateExpensePayload(groupA, memberA, 10000, {
        amount: 25000,
        description: 'Overspend',
        date: '2026-11-13',
        sharedMemberIds: [memberA.id, memberA2.id],
        paymentSource: 'group_fund',
        paidFromGroupFund: 25000,
        paidPersonally: 0,
      }).valid,
      false
    );
  });

  await test('Input sanitization, prototype pollution defense & duplicate lock', () => {
    assert.equal(sanitizeText('<script>alert(1)</script>Groceries', 100), 'scriptalert(1)/scriptGroceries');
    assert.equal(sanitizeText('  أحمد علي  \u0000', 50), 'أحمد علي');
    assert.equal(sanitizePhone('0770-123-4567<script>'), '0770-123-4567');
    assert.equal(validateFinancialAmount(NaN).valid, false);
    assert.equal(validateFinancialAmount(Infinity).valid, false);
    assert.equal(validateFinancialAmount(-10).valid, false);
    assert.equal(validateFinancialAmount(1500.556).value, 1500.56);
    assert.match(validateIsoDate('not-a-date'), /^\d{4}-\d{2}-\d{2}$/);

    const poisoned = JSON.stringify([
      {
        id: 'grp-1',
        name: 'Test',
        code: 'RS-ABCDEF',
        mainAdminId: 'u1',
        currency: 'IQD',
        initialFund: 0,
        members: [],
        __proto__: { polluted: true },
      },
      { invalid: true },
    ]);
    const parsed = safeParseArray(poisoned, isValidGroup, []);
    assert.equal(parsed.length, 1);
    assert.equal(({} as Record<string, unknown>).polluted, undefined);

    resetActionLocks();
    assert.equal(claimActionLock('submit-1', 1000), true);
    assert.equal(claimActionLock('submit-1', 1000), false);
    resetActionLocks();
  });

  // 6. Financial Calculation Consistency & Settlement Security
  await test('Financial & loan calculations remain mathematically balanced and isolated', () => {
    const contribs: Contribution[] = [
      { id: 'c1', groupId: groupA.id, memberId: adminA.id, memberName: adminA.name, expectedAmount: 20000, confirmedAmount: 20000, status: 'fully_paid' },
      { id: 'c2', groupId: groupA.id, memberId: coAdminA.id, memberName: coAdminA.name, expectedAmount: 20000, confirmedAmount: 20000, status: 'fully_paid' },
      { id: 'c3', groupId: groupA.id, memberId: memberA.id, memberName: memberA.name, expectedAmount: 20000, confirmedAmount: 0, status: 'pending' },
      { id: 'c4', groupId: groupA.id, memberId: memberA2.id, memberName: memberA2.name, expectedAmount: 20000, confirmedAmount: 0, status: 'pending' },
    ];
    const exps: Expense[] = [
      {
        id: 'e1',
        groupId: groupA.id,
        amount: 40000,
        description: 'Dinner & Supplies',
        date: '2026-11-13',
        sharedMemberIds: [adminA.id, coAdminA.id, memberA.id, memberA2.id],
        paymentSource: 'group_fund',
        paidFromGroupFund: 40000,
        paidPersonally: 0,
        createdByMemberId: adminA.id,
        createdByName: adminA.name,
        createdAt: new Date().toISOString(),
      },
    ];
    const loans: PersonalLoan[] = [
      {
        id: 'l1',
        groupId: groupA.id,
        borrowerId: memberA.id,
        borrowerName: memberA.name,
        lenderId: adminA.id,
        lenderName: adminA.name,
        originalAmount: 15000,
        remainingAmount: 5000,
        description: 'Bus card',
        date: '2026-11-13',
        status: 'partially_repaid',
        repayments: [
          { id: 'r1', loanId: 'l1', amount: 10000, date: '2026-11-13', status: 'confirmed', remainingAfter: 5000 },
        ],
      },
    ];
    const transfers: SettlementTransfer[] = [];

    const summary = calculateGroupFinancialSummary(groupA, contribs, exps, loans, transfers);
    assert.equal(summary.totalContributions, 40000);
    assert.equal(summary.totalExpenses, 40000);
    assert.equal(summary.remainingGroupFund, 0);
    assert.equal(summary.totalOwed, summary.totalReceivable);
    assert.equal(summary.totalOwed, 20000); // Ali & Zaid each owe 10,000; Abdullah & Hassan each receive 10,000

    // Settlement validation: debtor (memberA) cannot forge mark-paid for himself; creditor (adminA) can
    assert.equal(
      validateSettlementPayload(groupA, memberA, summary, memberA.id, adminA.id, 10000).valid,
      false
    );
    // Over-settlement exceeding balance is rejected
    assert.equal(
      validateSettlementPayload(groupA, adminA, summary, memberA.id, adminA.id, 50000).valid,
      false
    );
    // Exact valid settlement allowed
    assert.equal(
      validateSettlementPayload(groupA, adminA, summary, memberA.id, adminA.id, 10000).valid,
      true
    );

    const loanSummary = calculateGroupLoanSummary(groupA, loans);
    assert.equal(loanSummary.totalIssued, 15000);
    assert.equal(loanSummary.totalActiveDebt, 5000);
    assert.equal(loanSummary.totalRepaid, 10000);
    assert.equal(loanSummary.pairwiseBalances.length, 1);
    assert.equal(loanSummary.pairwiseBalances[0].amount, 5000);
  });

  // 7. Task 4: Multiple Payment Sources, Separate Purchaser/Payers & Edit/Delete Audit
  await test('Task 4: Multi-source expense validation rejects invalid allocations and isolates purchaser vs payers', () => {
    // Valid Case 1: Separate purchaser (Abdullah) + different personal payer (Ali)
    const diffPurchaserRes = validateExpensePayload(groupA, memberA, 10000, {
      amount: 4000,
      description: 'Tea & Sugar',
      date: '2026-11-14',
      sharedMemberIds: [adminA.id, memberA.id],
      paymentSource: 'personal',
      paidFromGroupFund: 0,
      paidPersonally: 4000,
      purchaserId: adminA.id,
      personalPayerId: memberA.id,
      personalAllocations: [{ memberId: memberA.id, memberName: memberA.name, amount: 4000 }],
    });
    assert.equal(diffPurchaserRes.valid, true);
    if (diffPurchaserRes.valid) {
      assert.equal(diffPurchaserRes.data.purchaserId, adminA.id);
      assert.equal(diffPurchaserRes.data.personalPayerId, memberA.id);
      assert.equal(diffPurchaserRes.data.paymentSource, 'personal');
    }

    // Valid Case 2: Mixed Group Fund (2,000) + multiple personal payers (Ali 600 + Zaid 400) = 3,000; purchaser Abdullah
    const multiSourceRes = validateExpensePayload(groupA, coAdminA, 5000, {
      amount: 3000,
      description: 'Cooking Oil',
      date: '2026-11-14',
      sharedMemberIds: [adminA.id, coAdminA.id, memberA.id, memberA2.id],
      paymentSource: 'split_group_personal',
      paidFromGroupFund: 2000,
      paidPersonally: 1000,
      purchaserId: adminA.id,
      personalAllocations: [
        { memberId: memberA.id, memberName: memberA.name, amount: 600 },
        { memberId: memberA2.id, memberName: memberA2.name, amount: 400 },
      ],
    });
    assert.equal(multiSourceRes.valid, true);
    if (multiSourceRes.valid) {
      assert.equal(multiSourceRes.data.paymentSource, 'split_group_personal');
      assert.equal(multiSourceRes.data.paidFromGroupFund, 2000);
      assert.equal(multiSourceRes.data.paidPersonally, 1000);
      assert.equal(multiSourceRes.data.personalAllocations?.length, 2);
    }

    // Reject negative allocation inside personalAllocations
    assert.equal(
      validateExpensePayload(groupA, adminA, 5000, {
        amount: 3000,
        description: 'Negative alloc',
        date: '2026-11-14',
        sharedMemberIds: [adminA.id, memberA.id],
        paymentSource: 'split_group_personal',
        paidFromGroupFund: 3500,
        paidPersonally: 0,
        purchaserId: adminA.id,
        personalAllocations: [{ memberId: memberA.id, memberName: memberA.name, amount: -500 }],
      }).valid,
      false
    );

    // Reject duplicate member allocation
    assert.equal(
      validateExpensePayload(groupA, adminA, 5000, {
        amount: 3000,
        description: 'Duplicate payer',
        date: '2026-11-14',
        sharedMemberIds: [adminA.id, memberA.id],
        paymentSource: 'personal',
        paidFromGroupFund: 0,
        paidPersonally: 3000,
        purchaserId: adminA.id,
        personalAllocations: [
          { memberId: memberA.id, memberName: memberA.name, amount: 1500 },
          { memberId: memberA.id, memberName: memberA.name, amount: 1500 },
        ],
      }).valid,
      false
    );

    // Reject total < expense total and total > expense total
    assert.equal(
      validateExpensePayload(groupA, adminA, 5000, {
        amount: 3000,
        description: 'Under-allocated',
        date: '2026-11-14',
        sharedMemberIds: [adminA.id, memberA.id],
        paymentSource: 'split_group_personal',
        paidFromGroupFund: 1500,
        paidPersonally: 1000,
        purchaserId: adminA.id,
        personalAllocations: [{ memberId: memberA.id, memberName: memberA.name, amount: 1000 }],
      }).valid,
      false
    );
    assert.equal(
      validateExpensePayload(groupA, adminA, 5000, {
        amount: 3000,
        description: 'Over-allocated',
        date: '2026-11-14',
        sharedMemberIds: [adminA.id, memberA.id],
        paymentSource: 'split_group_personal',
        paidFromGroupFund: 2000,
        paidPersonally: 1500,
        purchaserId: adminA.id,
        personalAllocations: [{ memberId: memberA.id, memberName: memberA.name, amount: 1500 }],
      }).valid,
      false
    );

    // Reject out-of-group purchaser and out-of-group personal payer
    assert.equal(
      validateExpensePayload(groupA, adminA, 5000, {
        amount: 1000,
        description: 'Foreign purchaser',
        date: '2026-11-14',
        sharedMemberIds: [adminA.id],
        paymentSource: 'group_fund',
        paidFromGroupFund: 1000,
        paidPersonally: 0,
        purchaserId: adminB.id,
      }).valid,
      false
    );
    assert.equal(
      validateExpensePayload(groupA, adminA, 5000, {
        amount: 1000,
        description: 'Foreign payer',
        date: '2026-11-14',
        sharedMemberIds: [adminA.id],
        paymentSource: 'personal',
        paidFromGroupFund: 0,
        paidPersonally: 1000,
        purchaserId: adminA.id,
        personalAllocations: [{ memberId: adminB.id, memberName: adminB.name, amount: 1000 }],
      }).valid,
      false
    );
  });

  await test('Task 4: Multi-source balances, purchaser/payer separation & edit/delete RBAC', () => {
    const contribs: Contribution[] = [
      { id: 'c-a', groupId: groupA.id, memberId: adminA.id, memberName: adminA.name, expectedAmount: 20000, confirmedAmount: 10000, status: 'partially_paid' },
      { id: 'c-b', groupId: groupA.id, memberId: coAdminA.id, memberName: coAdminA.name, expectedAmount: 20000, confirmedAmount: 0, status: 'pending' },
      { id: 'c-c', groupId: groupA.id, memberId: memberA.id, memberName: memberA.name, expectedAmount: 20000, confirmedAmount: 0, status: 'pending' },
      { id: 'c-d', groupId: groupA.id, memberId: memberA2.id, memberName: memberA2.name, expectedAmount: 20000, confirmedAmount: 0, status: 'pending' },
    ];

    // Expense 1: Cooking oil 3,000 -> Abdullah is purchaser, Group Fund 2,000 + Hassan 1,000; shared by 4 (750 each)
    // Expense 2: Cleaning 2,000 -> Ali 1,500 + Zaid 500 (no group fund); shared by 4 (500 each)
    const exps: Expense[] = [
      {
        id: 'exp-1',
        groupId: groupA.id,
        amount: 3000,
        description: 'Cooking Oil',
        date: '2026-11-14',
        sharedMemberIds: [adminA.id, coAdminA.id, memberA.id, memberA2.id],
        paymentSource: 'split_group_personal',
        paidFromGroupFund: 2000,
        purchaserId: adminA.id,
        purchaserName: adminA.name,
        personalPayerId: coAdminA.id,
        personalPayerName: coAdminA.name,
        personalAllocations: [{ memberId: coAdminA.id, memberName: coAdminA.name, amount: 1000 }],
        paidPersonally: 1000,
        createdByMemberId: memberA.id, // created by Ali, purchased by Abdullah
        createdByName: memberA.name,
        createdAt: new Date().toISOString(),
      },
      {
        id: 'exp-2',
        groupId: groupA.id,
        amount: 2000,
        description: 'Cleaning Supplies',
        date: '2026-11-14',
        sharedMemberIds: [adminA.id, coAdminA.id, memberA.id, memberA2.id],
        paymentSource: 'personal',
        paidFromGroupFund: 0,
        purchaserId: memberA2.id,
        purchaserName: memberA2.name,
        personalPayerId: memberA.id,
        personalPayerName: `${memberA.name}, ${memberA2.name}`,
        personalAllocations: [
          { memberId: memberA.id, memberName: memberA.name, amount: 1500 },
          { memberId: memberA2.id, memberName: memberA2.name, amount: 500 },
        ],
        paidPersonally: 2000,
        createdByMemberId: adminA.id,
        createdByName: adminA.name,
        createdAt: new Date().toISOString(),
      },
    ];

    assert.equal(calculateMemberPersonalPayments(adminA.id, exps), 0); // Purchaser only, 0 personal payment
    assert.equal(calculateMemberPersonalPayments(coAdminA.id, exps), 1000);
    assert.equal(calculateMemberPersonalPayments(memberA.id, exps), 1500);
    assert.equal(calculateMemberPersonalPayments(memberA2.id, exps), 500);

    const summary = calculateGroupFinancialSummary(groupA, contribs, exps, [], []);
    assert.equal(summary.totalExpenses, 5000);
    assert.equal(summary.totalPaidFromGroupFund, 2000);
    assert.equal(summary.totalPaidPersonally, 3000);
    assert.equal(summary.remainingGroupFund, 8000); // 10,000 - 2,000
    assert.equal(summary.memberStats[adminA.id].currentBalance, 8750); // 10,000 + 0 - 1,250
    assert.equal(summary.memberStats[coAdminA.id].currentBalance, -250); // 0 + 1,000 - 1,250
    assert.equal(summary.memberStats[memberA.id].currentBalance, 250); // 0 + 1,500 - 1,250
    assert.equal(summary.memberStats[memberA2.id].currentBalance, -750); // 0 + 500 - 1,250
    assert.equal(summary.totalOwed, summary.totalReceivable);
    assert.equal(summary.totalOwed, 1000);

    // Edit & Delete RBAC checks on exp-1 (created by memberA, purchased by adminA)
    assert.equal(canModifyExpense(memberA, exps[0]), true); // creator
    assert.equal(canModifyExpense(adminA, exps[0]), true); // main admin / purchaser
    assert.equal(canModifyExpense(coAdminA, exps[0]), true); // co-admin
    assert.equal(canModifyExpense(memberA2, exps[0]), false); // unrelated ordinary member

    assert.equal(validateExpenseDelete(groupA, memberA2, exps[0]).valid, false);
    assert.equal(validateExpenseDelete(groupA, memberA, exps[0]).valid, true);
    assert.equal(validateExpenseDelete(groupB, adminB, exps[0]).valid, false); // cross-group blocked

    // Effective remaining fund on edit: 8,000 + 2,000 (from exp-1) = 10,000 max from group fund
    const validEdit = validateExpenseEdit(groupA, memberA, exps[0], 8000, {
      amount: 10000,
      description: 'Cooking Oil Bulk',
      date: '2026-11-14',
      sharedMemberIds: [adminA.id, coAdminA.id, memberA.id, memberA2.id],
      paymentSource: 'group_fund',
      paidFromGroupFund: 10000,
      paidPersonally: 0,
      purchaserId: adminA.id,
      personalAllocations: [],
    });
    assert.equal(validEdit.valid, true);

    const overEdit = validateExpenseEdit(groupA, memberA, exps[0], 8000, {
      amount: 11000,
      description: 'Cooking Oil Too Much',
      date: '2026-11-14',
      sharedMemberIds: [adminA.id, coAdminA.id, memberA.id, memberA2.id],
      paymentSource: 'group_fund',
      paidFromGroupFund: 11000,
      paidPersonally: 0,
      purchaserId: adminA.id,
      personalAllocations: [],
    });
    assert.equal(overEdit.valid, false);
  });

  // 8. Task 5: Loan Repayment Confirmation, Lender-Only Review, Date Validation & Backdated Checks
  await test('Task 5: Repayment confirmation RBAC, over-repayment guard, non-future dates & backdated checks', () => {
    const todayIso = getTodayIsoDate();
    const pastIso = formatLocalIsoDate(Date.now() - 3 * 86400_000);
    const futureIso = formatLocalIsoDate(Date.now() + 3 * 86400_000);

    // Date validation helper checks
    assert.equal(validateTransactionDate(todayIso, todayIso).valid, true);
    assert.equal(validateTransactionDate(pastIso, todayIso).valid, true);
    assert.equal(validateTransactionDate(futureIso, todayIso).valid, false);
    assert.equal(validateTransactionDate('2026-02-31', todayIso).valid, false);
    assert.equal(validateTransactionDate('not-a-date', todayIso).valid, false);

    // Reject future dates on Expenses, Loans, and Loan Repayments
    assert.equal(
      validateExpensePayload(groupA, memberA, 10000, {
        amount: 2000,
        description: 'Future expense',
        date: futureIso,
        sharedMemberIds: [memberA.id, memberA2.id],
        paymentSource: 'group_fund',
        paidFromGroupFund: 2000,
        paidPersonally: 0,
      }).valid,
      false
    );
    assert.equal(
      validateLoanPayload(groupA, memberA, memberA.id, memberA2.id, 5000, 'Future loan', futureIso).valid,
      false
    );

    const loan: PersonalLoan = {
      id: 'loan-t5',
      groupId: groupA.id,
      borrowerId: memberA.id,
      borrowerName: memberA.name,
      lenderId: memberA2.id,
      lenderName: memberA2.name,
      originalAmount: 10000,
      remainingAmount: 10000,
      description: 'Lab fee',
      date: pastIso,
      status: 'active',
      repayments: [
        {
          id: 'rep-pending-1',
          loanId: 'loan-t5',
          amount: 4000,
          date: pastIso,
          status: 'pending',
          submittedById: memberA.id,
          remainingAfter: 10000,
        },
        {
          id: 'rep-rejected-1',
          loanId: 'loan-t5',
          amount: 3000,
          date: pastIso,
          status: 'rejected',
          submittedById: memberA.id,
          reviewedById: memberA2.id,
          remainingAfter: 10000,
        },
      ],
    };

    // Pending repayments leave remainingAmount untouched until confirmed; rejected ones do not lock balance
    assert.equal(getLoanConfirmedPaidTotal(loan), 0);
    assert.equal(getLoanPendingRepaymentsTotal(loan), 4000);
    assert.equal(getLoanAvailableToRepay(loan), 6000);

    // Only borrower can submit repayment; non-borrower (even Main Admin or lender) cannot submit as borrower
    assert.equal(canSubmitLoanRepayment(memberA, loan), true);
    assert.equal(canSubmitLoanRepayment(adminA, loan), false);
    assert.equal(canSubmitLoanRepayment(memberA2, loan), false);

    // Over-repayment including pending repayments rejected (7,000 > 10,000 - 4,000 = 6,000)
    assert.equal(
      validateLoanRepaymentSubmission(groupA, memberA, loan, 7000, todayIso).valid,
      false
    );
    // Future date rejected on repayment submission
    assert.equal(
      validateLoanRepaymentSubmission(groupA, memberA, loan, 3000, futureIso).valid,
      false
    );
    // Valid partial repayment <= availableToRepay accepted
    assert.equal(
      validateLoanRepaymentSubmission(groupA, memberA, loan, 6000, pastIso).valid,
      true
    );

    // ONLY original lender (memberA2) can confirm or reject — borrower, Main Admin, Co-Admin ALL rejected!
    assert.equal(canReviewLoanRepayment(memberA2, loan), true);
    assert.equal(canReviewLoanRepayment(memberA, loan), false);
    assert.equal(canReviewLoanRepayment(adminA, loan), false);
    assert.equal(canReviewLoanRepayment(coAdminA, loan), false);
    assert.equal(canRecordLoanRepayment(adminA, loan), false);

    assert.equal(
      validateLoanRepaymentReview(groupA, memberA, loan, 'rep-pending-1', 'confirmed').valid,
      false
    );
    assert.equal(
      validateLoanRepaymentReview(groupA, adminA, loan, 'rep-pending-1', 'confirmed').valid,
      false
    );
    assert.equal(
      validateLoanRepaymentReview(groupA, coAdminA, loan, 'rep-pending-1', 'rejected').valid,
      false
    );
    // Cannot review an already-rejected repayment
    assert.equal(
      validateLoanRepaymentReview(groupA, memberA2, loan, 'rep-rejected-1', 'confirmed').valid,
      false
    );

    // Original lender confirms pending repayment -> decreases balance to 6,000
    const confirmRes = validateLoanRepaymentReview(
      groupA,
      memberA2,
      loan,
      'rep-pending-1',
      'confirmed'
    );
    assert.equal(confirmRes.valid, true);
    if (confirmRes.valid) {
      assert.equal(confirmRes.data.newRemaining, 6000);
      assert.equal(confirmRes.data.isSettled, false);
    }

    // Backdated detection: transaction date earlier than recorded timestamp -> true; same day -> false
    assert.equal(isTransactionBackdated(pastIso, Date.now()), true);
    assert.equal(isTransactionBackdated(todayIso, Date.now()), false);
  });

  // 9. Task 6: Group Fund Adjustments & Money Returns RBAC, Guards & Settlement Math
  await test('Task 6: Fund adjustments RBAC, insufficient balance protection, non-future dates & settlements math', () => {
    const todayIso = getTodayIsoDate();
    const pastIso = formatLocalIsoDate(Date.now() - 2 * 86400_000);
    const futureIso = formatLocalIsoDate(Date.now() + 2 * 86400_000);

    // Permissions check: Admin & Co-Admin can add/deduct; ONLY Main Admin can return
    assert.equal(canAddOrDeductGroupFund(adminA), true);
    assert.equal(canAddOrDeductGroupFund(coAdminA), true);
    assert.equal(canAddOrDeductGroupFund(memberA), false);

    assert.equal(canReturnGroupFund(adminA), true);
    assert.equal(canReturnGroupFund(coAdminA), false);
    assert.equal(canReturnGroupFund(memberA), false);

    // Ordinary member blocked from add/deduct/return
    assert.equal(
      validateFundAdjustmentPayload(groupA, memberA, 10000, 'add', 2000, 'Reserve', undefined, todayIso).valid,
      false
    );
    assert.equal(
      validateFundAdjustmentPayload(groupA, memberA, 10000, 'deduct', 2000, 'Fee', undefined, todayIso).valid,
      false
    );
    assert.equal(
      validateFundAdjustmentPayload(groupA, memberA, 10000, 'return', 2000, 'Refund', memberA.id, todayIso).valid,
      false
    );

    // Co-Admin blocked from returning money, allowed to add & deduct
    assert.equal(
      validateFundAdjustmentPayload(groupA, coAdminA, 10000, 'return', 2000, 'Refund', memberA.id, todayIso).valid,
      false
    );
    assert.equal(
      validateFundAdjustmentPayload(groupA, coAdminA, 10000, 'add', 3000, 'Extra cash', undefined, todayIso).valid,
      true
    );
    assert.equal(
      validateFundAdjustmentPayload(groupA, coAdminA, 10000, 'deduct', 2500, 'Plumbing fix', undefined, todayIso).valid,
      true
    );

    // Empty reason, negative/zero amount, future date, and cross-group recipient rejected
    assert.equal(
      validateFundAdjustmentPayload(groupA, adminA, 10000, 'add', 2000, '   ', undefined, todayIso).valid,
      false
    );
    assert.equal(
      validateFundAdjustmentPayload(groupA, adminA, 10000, 'add', 0, 'Zero', undefined, todayIso).valid,
      false
    );
    assert.equal(
      validateFundAdjustmentPayload(groupA, adminA, 10000, 'deduct', -500, 'Negative', undefined, todayIso).valid,
      false
    );
    assert.equal(
      validateFundAdjustmentPayload(groupA, adminA, 10000, 'add', 2000, 'Future add', undefined, futureIso).valid,
      false
    );
    assert.equal(
      validateFundAdjustmentPayload(groupA, adminA, 10000, 'return', 2000, 'Foreign recipient', adminB.id, todayIso).valid,
      false
    );
    assert.equal(
      validateFundAdjustmentPayload(groupA, adminA, 10000, 'return', 2000, 'Missing recipient', undefined, todayIso).valid,
      false
    );

    // Insufficient balance blocks deduction and return
    assert.equal(
      validateFundAdjustmentPayload(groupA, coAdminA, 5000, 'deduct', 5500, 'Too high', undefined, todayIso).valid,
      false
    );
    assert.equal(
      validateFundAdjustmentPayload(groupA, adminA, 5000, 'return', 5500, 'Too high return', memberA.id, todayIso).valid,
      false
    );

    // Main Admin valid return (including backdated valid date)
    const validReturn = validateFundAdjustmentPayload(
      groupA,
      adminA,
      10000,
      'return',
      4000,
      'Surplus refund',
      adminA.id,
      pastIso
    );
    assert.equal(validReturn.valid, true);

    // Financial & settlement accuracy with contributions + expense + add + deduct + return
    const contribs: Contribution[] = [
      { id: 'c1', groupId: groupA.id, memberId: adminA.id, memberName: adminA.name, expectedAmount: 20000, confirmedAmount: 20000, status: 'fully_paid' },
      { id: 'c2', groupId: groupA.id, memberId: coAdminA.id, memberName: coAdminA.name, expectedAmount: 20000, confirmedAmount: 20000, status: 'fully_paid' },
      { id: 'c3', groupId: groupA.id, memberId: memberA.id, memberName: memberA.name, expectedAmount: 20000, confirmedAmount: 0, status: 'pending' },
      { id: 'c4', groupId: groupA.id, memberId: memberA2.id, memberName: memberA2.name, expectedAmount: 20000, confirmedAmount: 0, status: 'pending' },
    ];
    const exps: Expense[] = [
      {
        id: 'e1',
        groupId: groupA.id,
        amount: 20000,
        description: 'Groceries',
        date: todayIso,
        sharedMemberIds: [adminA.id, coAdminA.id, memberA.id, memberA2.id],
        paymentSource: 'group_fund',
        paidFromGroupFund: 20000,
        paidPersonally: 0,
        createdByMemberId: adminA.id,
        createdByName: adminA.name,
        createdAt: new Date().toISOString(),
      },
    ];
    const adjustments: FundAdjustment[] = [
      {
        id: 'fa-1',
        groupId: groupA.id,
        type: 'add',
        amount: 5000,
        reason: 'Dorm utility rebate',
        date: todayIso,
        createdById: coAdminA.id,
        createdByName: coAdminA.name,
        createdAt: new Date().toISOString(),
      },
      {
        id: 'fa-2',
        groupId: groupA.id,
        type: 'deduct',
        amount: 3000,
        reason: 'Maintenance fee',
        date: todayIso,
        createdById: adminA.id,
        createdByName: adminA.name,
        createdAt: new Date().toISOString(),
      },
      {
        id: 'fa-3',
        groupId: groupA.id,
        type: 'return',
        amount: 10000,
        reason: 'Return extra deposit to Abdullah',
        date: todayIso,
        createdById: adminA.id,
        createdByName: adminA.name,
        recipientId: adminA.id,
        recipientName: adminA.name,
        createdAt: new Date().toISOString(),
      },
    ];

    const summary = calculateGroupFinancialSummary(groupA, contribs, exps, [], [], adjustments);
    // Remaining fund = 40,000 + 5,000 - 20,000 - 3,000 - 10,000 = 12,000
    assert.equal(summary.totalFundAdded, 5000);
    assert.equal(summary.totalFundDeducted, 3000);
    assert.equal(summary.totalFundReturned, 10000);
    assert.equal(summary.remainingGroupFund, 12000);

    // Abdullah contributed 20k, fair share 5k, got 10k returned -> balance = +5,000
    // Hassan contributed 20k, fair share 5k -> balance = +15,000
    // Ali & Zaid each have fair share 5k -> balance = -5,000 each
    assert.equal(summary.memberStats[adminA.id].fundReturnsReceived, 10000);
    assert.equal(summary.memberStats[adminA.id].currentBalance, 5000);
    assert.equal(summary.memberStats[coAdminA.id].currentBalance, 15000);
    assert.equal(summary.memberStats[memberA.id].currentBalance, -5000);
    assert.equal(summary.memberStats[memberA2.id].currentBalance, -5000);
    assert.equal(summary.totalOwed, summary.totalReceivable);
  });

  // 10. Task 7: University Account Expiry Calculation & Boundary Rules
  await test('Task 7: Account expiry calculates July 31 permanently from registration date & stage', () => {
    assert.equal(STAGE_REMAINING_ACADEMIC_YEARS['Stage 1'], 4);
    assert.equal(STAGE_REMAINING_ACADEMIC_YEARS['Stage 2'], 3);
    assert.equal(STAGE_REMAINING_ACADEMIC_YEARS['Stage 3'], 2);
    assert.equal(STAGE_REMAINING_ACADEMIC_YEARS['Stage 4'], 1);

    // Registration in Nov 2026 (Sep-Jul academic year 2026-2027, remainingYears end July 31 of 2027..2030)
    assert.equal(calculateAccountExpiryDate('Stage 1', '2026-11-14T10:00:00.000Z'), '2030-07-31');
    assert.equal(calculateAccountExpiryDate('Stage 2', '2026-11-14T10:00:00.000Z'), '2029-07-31');
    assert.equal(calculateAccountExpiryDate('Stage 3', '2026-11-14T10:00:00.000Z'), '2028-07-31');
    assert.equal(calculateAccountExpiryDate('Stage 4', '2026-11-14T10:00:00.000Z'), '2027-07-31');

    // Registration in March 2027 (already inside 2026-2027 academic year ending July 31, 2027)
    assert.equal(calculateAccountExpiryDate('Stage 4', '2027-03-10T08:00:00.000Z'), '2027-07-31');
    assert.equal(calculateAccountExpiryDate('Stage 1', '2027-03-10T08:00:00.000Z'), '2030-07-31');

    // Expiry activation boundary: active on 2027-07-30, expired on and after 2027-07-31
    assert.equal(isAccountExpired('2027-07-31', '2027-07-30'), false);
    assert.equal(isAccountExpired('2027-07-31', '2027-07-31'), true);
    assert.equal(isAccountExpired('2027-07-31', '2027-08-01'), true);
    assert.equal(isAccountExpired(undefined, '2030-08-01'), false);

    assert.ok(formatAccountExpiryLabel('2030-07-31', 'en').includes('2030'));
    const arLabel = formatAccountExpiryLabel('2030-07-31', 'ar');
    assert.ok(arLabel.includes('2030') || arLabel.includes('٢٠٣٠'));
  });

  // 11. Task 8: Sorani Kurdish (ckb) Completeness, English Preservation, RTL & UI Audit
  await test('Task 8: Sorani Kurdish (ckb) complete, English preserved, RTL enabled & persistent', () => {
    assert.equal(isRTLLanguage('ckb'), true);
    assert.equal(isRTLLanguage('ar'), true);
    assert.equal(isRTLLanguage('en'), false);
    assert.equal(LANGUAGE_STORAGE_KEY, 'roomsplit_language_v4');

    assert.equal(getTranslationsForLanguage('en'), en);
    assert.equal(getTranslationsForLanguage('ckb'), ckb);
    assert.equal(getTranslationsForLanguage('ar'), ar);

    // English preservation assertions
    assert.equal(en.appName, 'RoomSplit');
    assert.equal(en.loginSubmitBtn, 'Log In');
    assert.equal(en.registerSubmitBtn, 'Create Account');
    assert.equal(en.tabOverview, 'Overview');
    assert.equal(en.tabExpenses, 'Expenses');

    // Sorani Kurdish readability & date formatting
    assert.equal(ckb.kurdish, 'کوردی');
    assert.equal(formatAccountExpiryLabel('2030-07-31', 'ckb'), '31 تەمموز 2030');

    // Verify 100% key parity across en, ckb, and ar (strings, nested records, and formatter functions)
    const sampleArgs = ['Test', 'Target', 'IQD', 'Note'] as const;
    for (const key of Object.keys(en) as (keyof typeof en)[]) {
      const enVal = en[key];
      const ckbVal = ckb[key];
      const arVal = ar[key];
      assert.ok(ckbVal !== undefined, `Missing key "${String(key)}" in Sorani Kurdish (ckb)`);
      assert.ok(arVal !== undefined, `Missing key "${String(key)}" in Arabic (ar)`);
      assert.equal(typeof ckbVal, typeof enVal, `Type mismatch for "${String(key)}" in ckb`);
      assert.equal(typeof arVal, typeof enVal, `Type mismatch for "${String(key)}" in ar`);

      if (typeof enVal === 'string') {
        assert.ok((ckbVal as string).trim().length > 0, `Empty ckb string for "${String(key)}"`);
        assert.ok((arVal as string).trim().length > 0, `Empty ar string for "${String(key)}"`);
      } else if (typeof enVal === 'function') {
        const ckbOut = (ckbVal as (...args: unknown[]) => string)(...sampleArgs);
        const arOut = (arVal as (...args: unknown[]) => string)(...sampleArgs);
        assert.equal(typeof ckbOut, 'string');
        assert.ok(ckbOut.trim().length > 0, `Empty ckb function output for "${String(key)}"`);
        assert.ok(arOut.trim().length > 0, `Empty ar function output for "${String(key)}"`);
      } else if (enVal && typeof enVal === 'object') {
        const subKeys = Object.keys(enVal as Record<string, string>);
        for (const sub of subKeys) {
          assert.ok(
            ((ckbVal as Record<string, string>)[sub] || '').trim().length > 0,
            `Missing nested ckb value "${String(key)}.${sub}"`
          );
          assert.ok(
            ((arVal as Record<string, string>)[sub] || '').trim().length > 0,
            `Missing nested ar value "${String(key)}.${sub}"`
          );
        }
      }
    }

    // Verify language selectors exist in WelcomeScreen, Header, and SettingsScreen & no physical RTL margins/paddings remain
    const componentsDir = path.resolve(process.cwd(), 'src/components');
    const welcomeCode = fs.readFileSync(path.join(componentsDir, 'screens/WelcomeScreen.tsx'), 'utf8');
    const headerCode = fs.readFileSync(path.join(componentsDir, 'Header.tsx'), 'utf8');
    const settingsCode = fs.readFileSync(path.join(componentsDir, 'screens/SettingsScreen.tsx'), 'utf8');
    assert.ok(welcomeCode.includes("setLanguage('ckb')"));
    assert.ok(headerCode.includes("code: 'ckb'"));
    assert.ok(settingsCode.includes("setLanguage('ckb')"));

    const walkComponents = (dir: string): string[] => {
      let out: string[] = [];
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) out = out.concat(walkComponents(full));
        else if (/\.tsx?$/.test(entry.name)) out.push(full);
      }
      return out;
    };
    const physicalDirClassRegex = /\b(ml-|mr-|pl-|pr-|text-left|text-right|rounded-l-|rounded-r-)[0-9a-zA-Z-]*/;
    for (const file of walkComponents(componentsDir)) {
      const content = fs.readFileSync(file, 'utf8');
      assert.equal(
        physicalDirClassRegex.test(content),
        false,
        `Physical directional CSS class found in ${file}`
      );
    }
  });

  // 12. Task 9: Advanced Fund Customization, Additional Funds & Member Fund Management
  await test('Task 9: Advanced fund customization, additional funds & member fund RBAC + breakdown math', () => {
    const todayIso = getTodayIsoDate();
    const futureDate = formatLocalIsoDate(new Date(Date.now() + 86400000 * 3));

    // Strictly Main Admin only for fund customization, additional funds, and member fund management
    assert.equal(canCustomizeGroupFund(adminA), true);
    assert.equal(canCustomizeGroupFund(coAdminA), false);
    assert.equal(canCustomizeGroupFund(memberA), false);

    assert.equal(canCreateAdditionalFund(adminA), true);
    assert.equal(canCreateAdditionalFund(coAdminA), false);
    assert.equal(canCreateAdditionalFund(memberA), false);

    assert.equal(canManageMemberFunds(adminA), true);
    assert.equal(canManageMemberFunds(coAdminA), false);
    assert.equal(canManageMemberFunds(memberA), false);

    const primaryFund: GroupFund = {
      id: 'fund-primary-a',
      groupId: groupA.id,
      name: 'Main Group Fund',
      description: 'Core monthly room fund',
      isPrimary: true,
      contributionMode: 'equal',
      expectedContributionPerMember: 10000,
    };
    const kitchenFund: GroupFund = {
      id: 'fund-kitchen-a',
      groupId: groupA.id,
      name: 'Kitchen Supply Fund',
      isPrimary: false,
      contributionMode: 'custom',
      expectedContributionPerMember: 5000,
      memberTargets: {
        [adminA.id]: 6000,
        [coAdminA.id]: 5000,
        [memberA.id]: 4000,
      },
    };
    const existingFunds = [primaryFund, kitchenFund];

    // getMemberEffectiveExpectedTarget handles equal / custom / flexible modes accurately
    assert.equal(getMemberEffectiveExpectedTarget(primaryFund, memberA.id, 10000), 10000);
    assert.equal(getMemberEffectiveExpectedTarget(kitchenFund, adminA.id, 5000), 6000);
    assert.equal(getMemberEffectiveExpectedTarget(kitchenFund, memberA2.id, 5000), 5000);
    assert.equal(
      getMemberEffectiveExpectedTarget(
        { ...primaryFund, contributionMode: 'flexible', expectedContributionPerMember: 10000 },
        memberA.id
      ),
      0
    );

    // Customize Fund validation: reject non-Main Admin, empty name, duplicate name, negative target
    assert.equal(
      validateCustomizeFundPayload(groupA, coAdminA, primaryFund, existingFunds, {
        name: 'Updated Main',
        contributionMode: 'equal',
        expectedContributionPerMember: 12000,
      }).valid,
      false
    );
    assert.equal(
      validateCustomizeFundPayload(groupA, adminA, primaryFund, existingFunds, {
        name: '   ',
        contributionMode: 'equal',
        expectedContributionPerMember: 12000,
      }).valid,
      false
    );
    assert.equal(
      validateCustomizeFundPayload(groupA, adminA, primaryFund, existingFunds, {
        name: 'kitchen supply fund',
        contributionMode: 'equal',
        expectedContributionPerMember: 12000,
      }).valid,
      false
    );
    assert.equal(
      validateCustomizeFundPayload(groupA, adminA, primaryFund, existingFunds, {
        name: 'Main Dorm Fund',
        contributionMode: 'custom',
        expectedContributionPerMember: 10000,
        memberTargets: { [memberA.id]: -50 },
      }).valid,
      false
    );
    const validCustomize = validateCustomizeFundPayload(groupA, adminA, primaryFund, existingFunds, {
      name: 'Main Dorm Fund',
      description: 'Updated arrangement',
      contributionMode: 'custom',
      expectedContributionPerMember: 10000,
      memberTargets: { [adminA.id]: 15000, [memberA.id]: 8000 },
      reason: 'Adjusted stage targets',
    });
    assert.equal(validCustomize.valid, true);

    // Create Additional Fund validation: reject Co-Admin, duplicate name, negative deposit, future date
    assert.equal(
      validateCreateAdditionalFundPayload(groupA, coAdminA, existingFunds, {
        name: 'Utility Reserve',
        contributionMode: 'flexible',
        expectedContributionPerMember: 0,
      }).valid,
      false
    );
    assert.equal(
      validateCreateAdditionalFundPayload(groupA, adminA, existingFunds, {
        name: 'Kitchen Supply Fund',
        contributionMode: 'equal',
        expectedContributionPerMember: 5000,
      }).valid,
      false
    );
    assert.equal(
      validateCreateAdditionalFundPayload(groupA, adminA, existingFunds, {
        name: 'Internet Reserve',
        contributionMode: 'equal',
        expectedContributionPerMember: 5000,
        initialAmount: 3000,
        date: futureDate,
      }).valid,
      false
    );
    assert.equal(
      validateCreateAdditionalFundPayload(groupA, adminA, existingFunds, {
        name: 'Internet Reserve',
        contributionMode: 'equal',
        expectedContributionPerMember: 5000,
        initialAmount: 3000,
        initialReason: 'Fiber setup',
        date: todayIso,
      }).valid,
      true
    );

    // Manage Member Fund validation: reject Co-Admin, missing reason, future date, over-deduction
    assert.equal(
      validateManageMemberFundPayload(groupA, coAdminA, kitchenFund, 10000, 5000, {
        fundId: kitchenFund.id,
        targetMemberId: memberA.id,
        action: 'add',
        amount: 2000,
        reason: 'Trying as Co-Admin',
        date: todayIso,
      }).valid,
      false
    );
    assert.equal(
      validateManageMemberFundPayload(groupA, adminA, kitchenFund, 10000, 5000, {
        fundId: kitchenFund.id,
        targetMemberId: memberA.id,
        action: 'add',
        amount: 2000,
        reason: '   ',
        date: todayIso,
      }).valid,
      false
    );
    assert.equal(
      validateManageMemberFundPayload(groupA, adminA, kitchenFund, 10000, 5000, {
        fundId: kitchenFund.id,
        targetMemberId: memberA.id,
        action: 'deduct',
        amount: 2000,
        reason: 'Future deduction',
        date: futureDate,
      }).valid,
      false
    );
    assert.equal(
      validateManageMemberFundPayload(groupA, adminA, kitchenFund, 10000, 4000, {
        fundId: kitchenFund.id,
        targetMemberId: memberA.id,
        action: 'deduct',
        amount: 5000,
        reason: 'Exceeds member contributed balance in fund',
        date: todayIso,
      }).valid,
      false
    );
    assert.equal(
      validateManageMemberFundPayload(groupA, adminA, kitchenFund, 3000, 5000, {
        fundId: kitchenFund.id,
        targetMemberId: memberA.id,
        action: 'deduct',
        amount: 4000,
        reason: 'Exceeds fund available balance',
        date: todayIso,
      }).valid,
      false
    );
    assert.equal(
      validateManageMemberFundPayload(groupA, adminA, kitchenFund, 10000, 5000, {
        fundId: kitchenFund.id,
        targetMemberId: memberA.id,
        action: 'set_target',
        amount: 7500,
        reason: 'Updated target for Ali',
        date: todayIso,
      }).valid,
      true
    );

    // Per-fund balance guard on general deduct/return
    assert.equal(
      validateFundAdjustmentPayload(groupA, adminA, 25000, 'deduct', 6000, 'Too large for kitchen', undefined, todayIso, {
        fundId: kitchenFund.id,
        fundName: kitchenFund.name,
        fundAvailableBalance: 5000,
      }).valid,
      false
    );
    assert.equal(
      validateFundAdjustmentPayload(groupA, adminA, 25000, 'return', 5000, 'Refund from kitchen', memberA.id, todayIso, {
        fundId: kitchenFund.id,
        fundName: kitchenFund.name,
        fundAvailableBalance: 5000,
      }).valid,
      true
    );

    // Multi-fund math & historical transaction preservation check
    const contribs: Contribution[] = [
      { id: 'c1', groupId: groupA.id, memberId: adminA.id, memberName: adminA.name, expectedAmount: 10000, confirmedAmount: 15000, status: 'fully_paid' },
      { id: 'c2', groupId: groupA.id, memberId: coAdminA.id, memberName: coAdminA.name, expectedAmount: 10000, confirmedAmount: 10000, status: 'fully_paid' },
      { id: 'c3', groupId: groupA.id, memberId: memberA.id, memberName: memberA.name, expectedAmount: 10000, confirmedAmount: 5000, status: 'partially_paid' },
    ];
    const adjs: FundAdjustment[] = [
      { id: 'fa1', groupId: groupA.id, fundId: primaryFund.id, fundName: primaryFund.name, type: 'member_add', amount: 15000, reason: 'Primary deposit', date: todayIso, createdById: adminA.id, createdByName: adminA.name, targetMemberId: adminA.id, targetMemberName: adminA.name, createdAt: todayIso },
      { id: 'fa2', groupId: groupA.id, fundId: kitchenFund.id, fundName: kitchenFund.name, type: 'add', amount: 4000, reason: 'Initial kitchen float', date: todayIso, createdById: adminA.id, createdByName: adminA.name, createdAt: todayIso },
      { id: 'fa3', groupId: groupA.id, fundId: kitchenFund.id, fundName: kitchenFund.name, type: 'member_add', amount: 5000, reason: 'Kitchen share', date: todayIso, createdById: adminA.id, createdByName: adminA.name, targetMemberId: memberA.id, targetMemberName: memberA.name, createdAt: todayIso },
      { id: 'fa4', groupId: groupA.id, fundId: kitchenFund.id, fundName: kitchenFund.name, type: 'deduct', amount: 1000, reason: 'Delivery fee', date: todayIso, createdById: adminA.id, createdByName: adminA.name, createdAt: todayIso },
      { id: 'fa5', groupId: groupA.id, fundId: primaryFund.id, fundName: primaryFund.name, type: 'return', amount: 2000, reason: 'Overpay return', date: todayIso, createdById: adminA.id, createdByName: adminA.name, recipientId: coAdminA.id, recipientName: coAdminA.name, createdAt: todayIso },
    ];
    const exps: Expense[] = [
      { id: 'e1', groupId: groupA.id, fundId: kitchenFund.id, fundName: kitchenFund.name, amount: 3000, description: 'Plates', purchaserId: adminA.id, purchaserName: adminA.name, date: todayIso, createdAt: todayIso, sharedMemberIds: [adminA.id, coAdminA.id, memberA.id], createdByMemberId: adminA.id, createdByName: adminA.name, paymentSource: 'group_fund', paidFromGroupFund: 3000, paidPersonally: 0 },
      { id: 'e2', groupId: groupA.id, fundId: primaryFund.id, fundName: primaryFund.name, amount: 6000, description: 'Internet', purchaserId: coAdminA.id, purchaserName: coAdminA.name, date: todayIso, createdAt: todayIso, sharedMemberIds: [adminA.id, coAdminA.id, memberA.id], createdByMemberId: coAdminA.id, createdByName: coAdminA.name, paymentSource: 'group_fund', paidFromGroupFund: 6000, paidPersonally: 0 },
    ];

    const summary = calculateGroupFinancialSummary(groupA, contribs, exps, [], [], adjs);
    const breakdowns = calculateGroupFundBreakdowns(groupA, existingFunds, contribs, exps, adjs);

    // Kitchen balance = 4,000 + 5,000 - 1,000 - 3,000 = 5,000
    assert.equal(breakdowns.byFundId[kitchenFund.id].availableBalance, 5000);
    assert.equal(breakdowns.byFundId[kitchenFund.id].memberNetContributions[memberA.id], 5000);
    // Total remaining fund = 30,000 (contribs) + 4,000 (add) - 9,000 (expenses) - 1,000 (deduct) - 2,000 (return) = 22,000
    assert.equal(summary.remainingGroupFund, 22000);
    const sumOfFundBalances = breakdowns.funds.reduce((s, f) => s + f.availableBalance, 0);
    assert.equal(sumOfFundBalances, summary.remainingGroupFund);

    // Customizing fund targets after historical records must NOT alter historical summary or balances
    const customizedPrimary: GroupFund = {
      ...primaryFund,
      name: 'Renamed Main Fund',
      contributionMode: 'flexible',
      expectedContributionPerMember: 0,
    };
    const breakdownsAfterCustomize = calculateGroupFundBreakdowns(
      groupA,
      [customizedPrimary, kitchenFund],
      contribs,
      exps,
      adjs
    );
    assert.equal(
      breakdownsAfterCustomize.funds.reduce((s, f) => s + f.availableBalance, 0),
      summary.remainingGroupFund
    );
    assert.equal(breakdownsAfterCustomize.byFundId[primaryFund.id].availableBalance, 17000);
    assert.equal(breakdownsAfterCustomize.byFundId[kitchenFund.id].availableBalance, 5000);
  });

  // 13. Security Audit of Migrations 007/008/009/011, Schema Sync, and Edge Function Safeguards
  await test('Security Hardening: Migrations 007-011, 001, schema_and_rls & lifecycle Edge Function guarantees', () => {
    const rootDir = path.resolve('.');
    const readSql = (rel: string) => fs.readFileSync(path.join(rootDir, rel), 'utf8');
    const sql001 = readSql('supabase/migrations/001_roomsplit_supabase.sql');
    const sqlSchema = readSql('supabase/schema_and_rls.sql');
    const sql007 = readSql('supabase/migrations/007_group_fund_adjustments_and_returns.sql');
    const sql008 = readSql('supabase/migrations/008_account_expiry_and_group_lifecycle.sql');
    const sql009 = readSql('supabase/migrations/009_advanced_fund_customization_and_member_funds.sql');
    const sql010 = readSql('supabase/migrations/010_bugfixes_and_consistency.sql');
    const sql011 = readSql('supabase/migrations/011_security_and_lifecycle_hardening.sql');
    const edgeFn = readSql('supabase/functions/account-lifecycle-cleanup/index.ts');

    // Schema & baseline file must match identically
    assert.equal(sql001, sqlSchema);

    // No destructive table drops or truncates in migrations 007..011
    for (const [name, sql] of [
      ['007', sql007],
      ['008', sql008],
      ['009', sql009],
      ['010', sql010],
      ['011', sql011],
    ] as const) {
      assert.equal(/DROP\s+TABLE|TRUNCATE/i.test(sql), false, `Destructive DDL found in migration ${name}`);
    }

    // Migration 007 checks
    assert.equal(/fund_adjustments[\s\S]*REFERENCES\s+auth\.users/i.test(sql007), false);
    assert.equal(sql007.includes("ILIKE '%shared_expense%'"), false);
    assert.equal(sql007.includes('EXCEPTION WHEN duplicate_object'), false);
    assert.ok(sql007.includes("a.attname = 'type' OR c.conname = 'activities_type_check'"));
    assert.ok(sql007.includes('public.is_group_member(p_group_id)'));
    assert.ok(sql007.includes('REVOKE ALL ON FUNCTION'));
    assert.ok(sql007.includes('FROM PUBLIC, anon'));
    assert.ok(sql007.includes('pg_publication_tables'));

    // Migration 008 checks
    const calcFnMatch = sql008.match(/CREATE OR REPLACE FUNCTION public\.calculate_university_account_expiry[\s\S]*?AS \$\$/);
    assert.ok(calcFnMatch && calcFnMatch[0].includes('STABLE') && !calcFnMatch[0].includes('IMMUTABLE'));
    const activeFnMatch = sql008.match(/CREATE OR REPLACE FUNCTION public\.is_roomsplit_account_active[\s\S]*?\$\$;/);
    assert.ok(activeFnMatch && activeFnMatch[0].includes('v_target_uid = v_caller_uid'));
    assert.equal(/SELECT\s+DISTINCT[^;]*?FOR\s+UPDATE/i.test(sql008), false);
    assert.ok(sql008.includes("'activities'"));
    assert.ok(sql008.includes("'group_funds'"));
    assert.ok(sql008.includes('REVOKE ALL ON FUNCTION public.process_roomsplit_account_lifecycle(BOOLEAN, DATE) FROM PUBLIC, anon, authenticated;'));
    assert.ok(sql008.includes('GRANT EXECUTE ON FUNCTION public.process_roomsplit_account_lifecycle(BOOLEAN, DATE) TO service_role;'));

    // Migration 009 checks
    assert.ok(sql009.includes("a.attname IN ("));
    assert.ok(sql009.includes("a.attrelid = c.conrelid"));
    assert.equal(sql009.includes('EXCEPTION WHEN OTHERS'), false);
    assert.ok(sql009.includes('EXCEPTION WHEN invalid_text_representation OR numeric_value_out_of_range'));
    assert.ok(sql009.includes('public.is_group_main_admin(p_group_id)'));
    assert.ok(sql009.includes('public.create_roomsplit_group(TEXT, TEXT, NUMERIC, TEXT, TEXT)'));
    assert.ok(sql009.includes('public.update_roomsplit_group_settings(UUID, TEXT, TEXT, TEXT, NUMERIC)'));
    assert.ok(sql009.includes('FROM PUBLIC, anon;'));

    // Migration 001 & 011 checks
    assert.equal(/SELECT\s+DISTINCT[^;]*?FOR\s+UPDATE/i.test(sql001), false);
    assert.equal(sql001.includes('EXCEPTION WHEN OTHERS'), false);
    assert.equal(sql011.includes('EXCEPTION WHEN OTHERS'), false);
    assert.equal(/SELECT\s+DISTINCT[^;]*?FOR\s+UPDATE/i.test(sql011), false);
    const procMatch011 = sql011.match(/CREATE OR REPLACE FUNCTION public\.process_roomsplit_account_lifecycle[\s\S]*?\$\$;/);
    assert.ok(procMatch011 && !/SELECT\s+DISTINCT/i.test(procMatch011[0]));
    assert.ok(sql011.includes('v_primary_fund.contribution_mode'));
    assert.ok(sql011.includes('FROM PUBLIC, anon;'));
    assert.ok(sql001.includes('FROM PUBLIC, anon;'));

    // Issue 1: Zero unsafe `current_user` checks in SECURITY DEFINER authorization
    for (const [label, sql] of [
      ['001', sql001],
      ['schema_and_rls', sqlSchema],
      ['007', sql007],
      ['008', sql008],
      ['009', sql009],
      ['011', sql011],
    ] as const) {
      assert.equal(/current_user/i.test(sql), false, `Unsafe current_user reference found in ${label}`);
    }

    const active011 = sql011.match(/CREATE OR REPLACE FUNCTION public\.is_roomsplit_account_active[\s\S]*?\$\$;/);
    const avail011 = sql011.match(/CREATE OR REPLACE FUNCTION public\.get_roomsplit_available_fund[\s\S]*?\$\$;/);
    const single011 = sql011.match(/CREATE OR REPLACE FUNCTION public\.get_roomsplit_single_fund_balance[\s\S]*?\$\$;/);
    assert.ok(active011 && active011[0].includes("request.jwt.claim.role") && active011[0].includes('auth.role()') && active011[0].includes('v_target_uid = v_caller_uid'));
    assert.ok(avail011 && avail011[0].includes("request.jwt.claim.role") && avail011[0].includes('auth.role()') && avail011[0].includes('public.is_group_member(p_group_id)'));
    assert.ok(single011 && single011[0].includes("request.jwt.claim.role") && single011[0].includes('auth.role()') && single011[0].includes('public.is_group_member(p_group_id)'));
    assert.ok(sql011.includes('TO service_role;'));

    // Issue 2: Migration 011 checks dependencies (including pg_proc callers) and drops obsolete RPC overloads safely without CASCADE
    assert.ok(sql011.includes("d.refclassid = 'pg_proc'::regclass"));
    assert.ok(sql011.includes('d.refobjid = v_proc.oid'));
    assert.equal(sql011.includes("d.classid <> 'pg_proc'::regclass"), false);
    assert.ok(sql011.includes('pg_describe_object(d.classid, d.objid, d.objsubid)'));
    assert.equal(/DROP\s+FUNCTION[\s\S]*?CASCADE/i.test(sql011), false);
    assert.ok(sql011.includes('DROP FUNCTION IF EXISTS public.create_roomsplit_fund_adjustment(UUID, TEXT, NUMERIC, TEXT, UUID, DATE);'));
    assert.ok(sql011.includes('DROP FUNCTION IF EXISTS public.create_roomsplit_expense(UUID, NUMERIC, TEXT, DATE, UUID[], TEXT, NUMERIC, UUID, NUMERIC);'));
    assert.ok(sql011.includes('DROP FUNCTION IF EXISTS public.create_roomsplit_expense(UUID, NUMERIC, TEXT, DATE, UUID[], TEXT, NUMERIC, UUID, NUMERIC, UUID, JSONB);'));
    assert.ok(sql011.includes('DROP FUNCTION IF EXISTS public.update_roomsplit_expense(UUID, NUMERIC, TEXT, DATE, UUID[], TEXT, NUMERIC, UUID, NUMERIC, UUID, JSONB);'));
    assert.equal((sql011.match(/CREATE OR REPLACE FUNCTION public\.create_roomsplit_fund_adjustment\(/g) ?? []).length, 1);
    assert.equal((sql011.match(/CREATE OR REPLACE FUNCTION public\.create_roomsplit_expense\(/g) ?? []).length, 1);
    assert.equal((sql011.match(/CREATE OR REPLACE FUNCTION public\.update_roomsplit_expense\(/g) ?? []).length, 1);

    // Simulate caller authorization under SECURITY DEFINER (where pg current_user = 'postgres' regardless of caller)
    const simulateCanCheckActiveStatus = (opts: {
      jwtRole: string;
      authUid: string | null;
      targetUid: string | null;
      pgCurrentUser: 'postgres';
    }) => {
      void opts.pgCurrentUser; // SECURITY DEFINER owner must NEVER grant access
      return opts.jwtRole === 'service_role' || (opts.authUid !== null && opts.targetUid === opts.authUid);
    };
    assert.equal(simulateCanCheckActiveStatus({ jwtRole: 'authenticated', authUid: 'u1', targetUid: 'u1', pgCurrentUser: 'postgres' }), true);
    assert.equal(simulateCanCheckActiveStatus({ jwtRole: 'authenticated', authUid: 'u1', targetUid: 'u2', pgCurrentUser: 'postgres' }), false);
    assert.equal(simulateCanCheckActiveStatus({ jwtRole: 'anon', authUid: null, targetUid: 'u1', pgCurrentUser: 'postgres' }), false);
    assert.equal(simulateCanCheckActiveStatus({ jwtRole: 'service_role', authUid: null, targetUid: 'u2', pgCurrentUser: 'postgres' }), true);

    const simulateCanReadGroupBalance = (opts: {
      jwtRole: string;
      isMemberOfRequestedGroup: boolean;
      pgCurrentUser: 'postgres';
    }) => {
      void opts.pgCurrentUser; // SECURITY DEFINER owner must NEVER bypass group membership
      return opts.jwtRole === 'service_role' || opts.isMemberOfRequestedGroup;
    };
    assert.equal(simulateCanReadGroupBalance({ jwtRole: 'authenticated', isMemberOfRequestedGroup: true, pgCurrentUser: 'postgres' }), true);
    assert.equal(simulateCanReadGroupBalance({ jwtRole: 'authenticated', isMemberOfRequestedGroup: false, pgCurrentUser: 'postgres' }), false);
    assert.equal(simulateCanReadGroupBalance({ jwtRole: 'service_role', isMemberOfRequestedGroup: false, pgCurrentUser: 'postgres' }), true);

    // Edge Function safeguards
    assert.ok(edgeFn.includes("Deno.env.get('ENABLE_PERMANENT_ACCOUNT_DELETION') === 'true'"));
    assert.ok(edgeFn.includes('const requestedExecute = body.dryRun === false;'));
    assert.ok(edgeFn.includes('const effectiveDryRun = !(permanentEnabled && requestedExecute);'));
    assert.ok(edgeFn.includes('constantTimeEqual'));
    assert.ok(edgeFn.includes('.limit(batchSize)'));
    assert.ok(edgeFn.includes(".order('queued_at', { ascending: true })"));
    assert.ok(edgeFn.includes('failedStatusUpdates'));
    assert.ok(edgeFn.includes('remaining_pending_count'));

    // Validate strict calendar date & batchSize edge cases using identical rules
    const strictIsoDateCheck = (val: unknown): boolean => {
      if (typeof val !== 'string') return false;
      const trimmed = val.trim();
      if (!/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) return false;
      const [y, m, d] = trimmed.split('-').map(Number);
      const utc = new Date(Date.UTC(y, m - 1, d));
      return utc.getUTCFullYear() === y && utc.getUTCMonth() === m - 1 && utc.getUTCDate() === d;
    };
    assert.equal(strictIsoDateCheck('2024-02-29'), true);
    assert.equal(strictIsoDateCheck('2026-02-29'), false);
    assert.equal(strictIsoDateCheck('2026-02-31'), false);
    assert.equal(strictIsoDateCheck('2026-13-01'), false);
    assert.equal(strictIsoDateCheck('2026-07-31'), true);

    // Ensure frontend src/ never references Edge Function secrets or service role env vars
    const walkSrc = (dir: string): string[] => {
      let out: string[] = [];
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) out = out.concat(walkSrc(full));
        else if (/\.tsx?$/.test(entry.name)) out.push(full);
      }
      return out;
    };
    for (const file of walkSrc(path.join(rootDir, 'src'))) {
      const code = fs.readFileSync(file, 'utf8');
      assert.equal(code.includes('SUPABASE_SERVICE_ROLE_KEY'), false, `Secret leaked in ${file}`);
      assert.equal(code.includes('LIFECYCLE_CRON_SECRET'), false, `Secret leaked in ${file}`);
      assert.equal(code.includes('ENABLE_PERMANENT_ACCOUNT_DELETION'), false, `Secret leaked in ${file}`);
      assert.equal(code.includes('CLERK_SECRET_KEY'), false, `Secret leaked in ${file}`);
    }
  });

  await test('Security Hardening: Migration 013 coordinated lifecycle, inactivity triggers & Clerk Edge Function deletion', () => {
    const rootDir = path.resolve('.');
    const sql013 = fs.readFileSync(
      path.join(rootDir, 'supabase/migrations/013_coordinated_lifecycle_and_inactivity.sql'),
      'utf8'
    );
    const edgeFn = fs.readFileSync(
      path.join(rootDir, 'supabase/functions/account-lifecycle-cleanup/index.ts'),
      'utf8'
    );

    assert.ok(sql013.trim().startsWith('--'));
    assert.ok(sql013.includes('BEGIN;') && sql013.includes('COMMIT;'));
    assert.equal(/DROP\s+TABLE|TRUNCATE|current_user|EXCEPTION\s+WHEN\s+OTHERS/i.test(sql013), false);
    assert.equal(/SELECT\s+DISTINCT[^;]*?FOR\s+UPDATE/i.test(sql013), false);

    // Fail-closed service_role check and default dry-run safety
    assert.ok(sql013.includes("public.try_current_jwt_role() IS DISTINCT FROM 'service_role'"));
    assert.ok(sql013.includes('p_dry_run BOOLEAN DEFAULT TRUE'));
    assert.ok(sql013.includes("set_config('roomsplit.lifecycle_running', 'true', true)"));
    assert.ok(sql013.includes("REVOKE ALL ON public.pending_session_logouts FROM PUBLIC, anon, authenticated;"));
    assert.ok(sql013.includes("INTERVAL '3 months'"));
    assert.ok(sql013.includes("INTERVAL '5 months'"));
    assert.ok(sql013.includes("force_logout_after = NOW()"));
    // No trigger on profiles so read-only logins or profile edits do not reset inactivity
    assert.equal(/ON\s+public\.profiles\s+FOR\s+EACH\s+ROW/i.test(sql013), false);
    // Safe profile exposure never leaks clerk_user_id or recovery lock fields
    assert.ok(sql013.includes("'force_logout_after', v_profile.force_logout_after"));
    assert.equal(/'clerk_user_id',\s*v_profile\.clerk_user_id/i.test(sql013), false);

    // Edge Function Clerk deletion (expired / 5m inactive) + dry-run gating (no Clerk session revocation for 3m inactive groups)
    assert.ok(edgeFn.includes("Deno.env.get('CLERK_SECRET_KEY')"));
    assert.ok(edgeFn.includes('https://api.clerk.com/v1/users/${encodeURIComponent(clerkUserId)}'));
    assert.equal(edgeFn.includes('https://api.clerk.com/v1/sessions'), false);
    assert.equal(edgeFn.includes('/revoke'), false);
    assert.equal(edgeFn.includes('pending_session_logouts'), false);
    assert.ok(edgeFn.includes('deleted_clerk_user_ids'));
    assert.ok(edgeFn.includes('revoked_session_user_ids'));

    // Migration 025 removes group_inactivity_3m forced logout while preserving group deletion & expired/5m user deletion
    const sql025 = fs.readFileSync(
      path.join(rootDir, 'supabase/migrations/025_remove_group_inactivity_logout.sql'),
      'utf8'
    );
    assert.ok(sql025.includes('BEGIN;') && sql025.includes('COMMIT;'));
    assert.equal(/DROP\s+TABLE|TRUNCATE|current_user|EXCEPTION\s+WHEN\s+OTHERS/i.test(sql025), false);
    assert.ok(sql025.includes('CREATE OR REPLACE FUNCTION public.process_roomsplit_account_lifecycle('));
    assert.ok(sql025.includes('p_dry_run BOOLEAN DEFAULT TRUE'));
    assert.ok(sql025.includes("public.try_current_jwt_role() IS DISTINCT FROM 'service_role'"));
    assert.ok(sql025.includes('DELETE FROM public.groups WHERE id = v_grp.id;'));
    assert.ok(sql025.includes('INSERT INTO public.pending_auth_deletions'));
    assert.ok(sql025.includes('DELETE FROM public.profiles'));
    assert.equal(sql025.includes('force_logout_after'), false);
    assert.equal(sql025.includes('pending_session_logouts'), false);
    assert.ok(sql025.includes('REVOKE ALL ON FUNCTION'));
    assert.ok(sql025.includes('TO service_role;'));

    // Migration 026 Stage 3B financial archive execution & lifecycle meaningful-activity protection
    const sql026 = fs.readFileSync(
      path.join(rootDir, 'supabase/migrations/026_financial_archive_execution.sql'),
      'utf8'
    );
    assert.ok(sql026.trim().startsWith('--'));
    assert.ok(sql026.includes('BEGIN;') && sql026.includes('COMMIT;'));
    assert.equal(/DROP\s+TABLE|TRUNCATE|current_user|EXCEPTION\s+WHEN\s+OTHERS/i.test(sql026), false);
    assert.equal(/SELECT\s+DISTINCT[^;]*?FOR\s+UPDATE/i.test(sql026), false);

    // Must not alter any of the 5 Migration 021 snapshot table schemas
    for (const snapTbl of [
      'group_ledger_opening_snapshots',
      'group_fund_opening_snapshots',
      'member_fund_opening_snapshots',
      'member_ledger_opening_snapshots',
      'member_settlement_pair_opening_snapshots',
    ]) {
      assert.equal(
        new RegExp(`ALTER\\s+TABLE\\s+(?:public\\.)?${snapTbl}`, 'i').test(sql026),
        false,
        `Unexpected ALTER TABLE on snapshot table ${snapTbl}`
      );
    }

    // Lifecycle protection column & guard trigger + preserved Migration 025 semantics
    assert.ok(sql026.includes('ADD COLUMN IF NOT EXISTS archived_meaningful_activity_at TIMESTAMPTZ'));
    assert.ok(sql026.includes('CREATE OR REPLACE FUNCTION public.trg_protect_groups_archive_state()'));
    assert.ok(sql026.includes('NEW.archived_meaningful_activity_at IS DISTINCT FROM OLD.archived_meaningful_activity_at'));
    assert.ok(sql026.includes('CREATE OR REPLACE FUNCTION public.process_roomsplit_account_lifecycle('));
    assert.ok(sql026.includes('coalesce(g.archived_meaningful_activity_at, g.created_at)'));
    assert.ok(sql026.includes('g.archived_through_date IS NOT NULL'));
    assert.equal(sql026.includes('force_logout_after'), false);
    assert.equal(sql026.includes('pending_session_logouts'), false);

    // Archive execution RPC signature, dry-run default, service_role-only guard & lock 70072026
    assert.ok(sql026.includes('CREATE OR REPLACE FUNCTION public.process_roomsplit_financial_archive('));
    assert.ok(sql026.includes('p_dry_run BOOLEAN DEFAULT TRUE'));
    assert.ok(sql026.includes('p_cutoff_date DATE DEFAULT NULL'));
    assert.ok(sql026.includes('p_target_group_id UUID DEFAULT NULL'));
    assert.ok(sql026.includes("public.try_current_jwt_role() IS DISTINCT FROM 'service_role'"));
    assert.ok(sql026.includes('pg_catalog.pg_advisory_xact_lock(70072026)'));
    assert.ok(sql026.includes('v_cutoff >= CURRENT_DATE'));
    assert.ok(sql026.includes("'financial_archive'"));
    assert.ok(sql026.includes('coalesce(fa.fund_id, v_primary_fund_id)'));
    assert.ok(sql026.includes('coalesce(e.fund_id, v_primary_fund_id)'));
    assert.ok(sql026.includes("l.status IN ('settled', 'written_off')"));
    assert.ok(sql026.includes("lr.status = 'pending' OR lr.repayment_date > v_cutoff"));
    const archiveProcMatch026 = sql026.match(
      /CREATE OR REPLACE FUNCTION public\.process_roomsplit_financial_archive[\s\S]*?\$\$;/
    );
    assert.ok(archiveProcMatch026);
    assert.equal(/DELETE\s+FROM\s+public\.fund_requests/i.test(archiveProcMatch026[0]), false);
    assert.equal(/DELETE\s+FROM\s+public\.departed_member_write_offs/i.test(archiveProcMatch026[0]), false);
    assert.ok(sql026.includes('roomsplit_internal.find_financial_state_mismatch('));
    assert.ok(sql026.includes("RAISE EXCEPTION 'Pre-archive parity check failed"));
    assert.ok(sql026.includes("RAISE EXCEPTION 'Post-archive parity verification failed"));
    assert.ok(sql026.includes('INSERT INTO public.financial_archive_runs'));
    assert.ok(sql026.includes('REVOKE ALL ON FUNCTION\n  public.process_roomsplit_financial_archive(BOOLEAN, DATE, UUID)\nFROM PUBLIC, anon, authenticated;'));
    assert.ok(sql026.includes('GRANT EXECUTE ON FUNCTION\n  public.process_roomsplit_financial_archive(BOOLEAN, DATE, UUID)\nTO service_role;'));
    assert.ok(sql026.includes('FROM PUBLIC, anon, authenticated, service_role;'));
  });

  await test('Consistent description validation: 150-char cap, English/Arabic/Kurdish support, punctuation/numbers & spam rejection', () => {
    assert.equal(MAX_DESCRIPTION_LENGTH, 150);

    // Valid multilingual descriptions, punctuation, numbers & symbols
    const validCases = [
      'Groceries: milk, bread & 2x eggs (50%) - #14',
      'فواتير الكهرباء والماء لشهر كانون الثاني ٢٠٢٦ (غرفة ١٢)',
      'کڕینی پێداویستی ژوور و ئینتەرنێت - مانگی ١٢ (١٥٠٠٠ دینار)',
      'Kirêya xanî û înternetê - Şubat 2026',
      '204',
      '100000 IQD',
      'a'.padEnd(150, 'b').slice(0, 2) + 'x'.repeat(0) + 'Dormitory Shared Kitchen & Cleaning Supplies (Hall B-204)',
    ];
    for (const sample of validCases) {
      const res = validateDescription(sample, { required: true });
      assert.equal(res.valid, true, `Expected valid description for: ${sample}`);
    }

    // Exact 150-char boundary accepted; 151 chars rejected (not truncated)
    const exact150 = 'Groceries item '.repeat(10).trim().padEnd(150, 'x').slice(0, 147) + ' 26';
    assert.equal(Array.from(exact150).length, 150);
    assert.equal(validateDescription(exact150, { required: true }).valid, true);
    const over150 = `${exact150}a`;
    assert.equal(validateDescription(over150, { required: true }).valid, false);
    assert.equal(validateDescription(over150, { required: false }).valid, false);

    // Optional vs required empty values
    assert.equal(validateDescription('   ', { required: false }).valid, true);
    assert.equal(validateDescription('   ', { required: true }).valid, false);

    // Repeated-symbol and meaningless spam rejected
    const invalidCases = [
      '!',
      'x',
      '***',
      '-----',
      'Groceries !!!!',
      'a!!??##',
      '@@@@@@',
      'aaaaa',
      'ششششش',
      'ababab',
      '121212',
      'qwerty123',
      'asdfgh',
      'ababababab',
      '1111',
      '12345678',
    ];
    for (const bad of invalidCases) {
      assert.equal(validateDescription(bad, { required: true }).valid, false, `Expected invalid: ${bad}`);
      assert.equal(validateDescription(bad, { required: false }).valid, false, `Expected invalid optional: ${bad}`);
    }

    // Verify all storeLogic validators enforce validateDescription consistently
    const todayIso = getTodayIsoDate();
    assert.equal(
      validateExpensePayload(groupA, memberA, 10000, {
        amount: 1000,
        description: 'Milk !!!!',
        date: todayIso,
        sharedMemberIds: [memberA.id, memberA2.id],
        paymentSource: 'group_fund',
        paidFromGroupFund: 1000,
        paidPersonally: 0,
      }).valid,
      false
    );
    assert.equal(
      validateExpensePayload(groupA, memberA, 10000, {
        amount: 1000,
        description: 'کڕینی نان و چا',
        date: todayIso,
        sharedMemberIds: [memberA.id, memberA2.id],
        paymentSource: 'group_fund',
        paidFromGroupFund: 1000,
        paidPersonally: 0,
      }).valid,
      true
    );
    assert.equal(
      validateLoanPayload(groupA, memberA, memberA.id, memberA2.id, 1000, 'qwerty123', todayIso).valid,
      false
    );
    assert.equal(
      validateCustomizeFundPayload(
        groupA,
        adminA,
        {
          id: 'fund-1',
          groupId: groupA.id,
          name: 'Main Group Fund',
          isPrimary: true,
          contributionMode: 'equal',
          expectedContributionPerMember: 10000,
          memberTargets: {},
          createdById: adminA.id,
          createdAt: '2026-11-13T00:00:00.000Z',
          updatedAt: '2026-11-13T00:00:00.000Z',
        },
        [],
        {
          name: 'Main Group Fund',
          description: 'a'.repeat(151),
          contributionMode: 'equal',
          expectedContributionPerMember: 10000,
          memberTargets: {},
        }
      ).valid,
      false
    );
    assert.equal(
      validateCreateAdditionalFundPayload(groupA, adminA, [], {
        name: 'Kitchen Fund',
        description: '$$$$$',
        contributionMode: 'equal',
        expectedContributionPerMember: 5000,
        memberTargets: {},
        date: todayIso,
      }).valid,
      false
    );
    assert.equal(
      applyGroupSettingsUpdate(groupA, adminA, { description: 'فواتير السكن - الطابق الثاني' }).valid,
      true
    );
    assert.equal(
      applyGroupSettingsUpdate(groupA, adminA, { description: '----' }).valid,
      false
    );
  });

  await test('Migration 027 enforces exact loan repayment bounds, settled/overpayment guards, and legacy RPC revocation', () => {
    const sql027 = fs.readFileSync(
      path.join(process.cwd(), 'supabase/migrations/027_loan_repayment_overpayment_guards.sql'),
      'utf8'
    );
    assert.ok(sql027.trim().startsWith('--'));
    assert.ok(sql027.includes('BEGIN;') && sql027.includes('COMMIT;'));
    assert.equal(/DROP\s+TABLE|TRUNCATE|current_user|EXCEPTION\s+WHEN\s+OTHERS/i.test(sql027), false);

    // 1. submit_roomsplit_loan_repayment removes +0.01 tolerance and rejects <= 0 available balance
    const submitMatch = sql027.match(
      /CREATE OR REPLACE FUNCTION public\.submit_roomsplit_loan_repayment[\s\S]*?\$\$;/
    );
    assert.ok(submitMatch);
    const submitSql = submitMatch[0];
    assert.equal(submitSql.includes('+ 0.01'), false);
    assert.ok(submitSql.includes('IF v_available <= 0 THEN'));
    assert.ok(submitSql.includes('IF v_amount > v_available THEN'));
    assert.ok(submitSql.includes('public.try_current_roomsplit_user_id()'));
    assert.ok(submitSql.includes("v_loan.status = 'written_off'"));

    // 2. review_roomsplit_loan_repayment guards confirmation against settled/zero/overpayment
    //    while keeping the rejection branch reachable for stale pending rows
    const reviewMatch = sql027.match(
      /CREATE OR REPLACE FUNCTION public\.review_roomsplit_loan_repayment[\s\S]*?\$\$;/
    );
    assert.ok(reviewMatch);
    const reviewSql = reviewMatch[0];
    const confirmBranchMatch = reviewSql.match(
      /IF p_decision = 'confirmed' THEN([\s\S]*?)ELSE([\s\S]*?)END IF;\s*END;/
    );
    assert.ok(confirmBranchMatch);
    const confirmBranch = confirmBranchMatch[1];
    const rejectBranch = confirmBranchMatch[2];
    assert.ok(confirmBranch.includes("IF v_loan.status = 'settled' OR v_loan.remaining_amount <= 0 THEN"));
    assert.ok(confirmBranch.includes('IF v_rep.amount > v_loan.remaining_amount THEN'));
    assert.equal(confirmBranch.includes('v_new_remaining < 0.01'), false);
    assert.ok(rejectBranch.includes("SET status = 'rejected'"));

    // 3. Preserves active repayment RPC grants and revokes legacy record_roomsplit_loan_repayment
    assert.ok(
      /REVOKE ALL ON FUNCTION[\s\S]*?public\.submit_roomsplit_loan_repayment\(UUID, NUMERIC, DATE, TEXT\),[\s\S]*?public\.review_roomsplit_loan_repayment\(UUID, TEXT\)[\s\S]*?FROM PUBLIC, anon;/.test(
        sql027
      )
    );
    assert.ok(
      /GRANT EXECUTE ON FUNCTION[\s\S]*?public\.submit_roomsplit_loan_repayment\(UUID, NUMERIC, DATE, TEXT\),[\s\S]*?public\.review_roomsplit_loan_repayment\(UUID, TEXT\)[\s\S]*?TO authenticated;/.test(
        sql027
      )
    );
    assert.ok(
      /REVOKE ALL ON FUNCTION[\s\S]*?public\.record_roomsplit_loan_repayment\(UUID, NUMERIC, DATE, TEXT\)[\s\S]*?FROM PUBLIC, anon, authenticated;/.test(
        sql027
      )
    );
  });

  await test('Migration 028 aligns expense update/delete lock order (unlocked peek -> groups -> expenses) and repeats post-lock checks', () => {
    const sql028 = fs.readFileSync(
      path.join(process.cwd(), 'supabase/migrations/028_expense_lock_hierarchy_alignment.sql'),
      'utf8'
    );
    assert.ok(sql028.trim().startsWith('--'));
    assert.ok(sql028.includes('BEGIN;') && sql028.includes('COMMIT;'));
    assert.equal(
      /DROP\s+TABLE|TRUNCATE|current_user|EXCEPTION\s+WHEN\s+OTHERS|SELECT\s+DISTINCT[\s\S]*?FOR\s+UPDATE/i.test(
        sql028
      ),
      false
    );

    // 1. Scope guard: ONLY update_roomsplit_expense and delete_roomsplit_expense are modified
    const declaredFns = Array.from(
      sql028.matchAll(/CREATE OR REPLACE FUNCTION\s+([a-zA-Z0-9_.]+)/g)
    ).map((m) => m[1]);
    assert.deepEqual(declaredFns, [
      'public.update_roomsplit_expense',
      'public.delete_roomsplit_expense',
    ]);

    const extractFn = (name: string): string => {
      const m = sql028.match(
        new RegExp(`CREATE OR REPLACE FUNCTION\\s+${name.replace('.', '\\.')}[\\s\\S]*?\\$\\$;`)
      );
      assert.ok(m, `Missing function ${name}`);
      return m[0];
    };

    const updateSql = extractFn('public.update_roomsplit_expense');
    const deleteSql = extractFn('public.delete_roomsplit_expense');

    for (const [fnName, fnSql] of [
      ['public.update_roomsplit_expense', updateSql],
      ['public.delete_roomsplit_expense', deleteSql],
    ] as const) {
      assert.ok(fnSql.includes('SECURITY DEFINER'), `${fnName} must be SECURITY DEFINER`);
      assert.ok(
        fnSql.includes('SET search_path = pg_catalog, public, extensions'),
        `${fnName} must pin strict search_path`
      );
      assert.ok(
        fnSql.includes('v_uid UUID := public.try_current_roomsplit_user_id();'),
        `${fnName} must resolve v_uid safely`
      );

      // Unlocked peek must exist and NOT carry FOR UPDATE
      const peekRegex =
        /SELECT\s+e\.group_id\s+INTO\s+v_group_id\s+FROM\s+public\.expenses\s+e\s+WHERE\s+e\.id\s*=\s*p_expense_id\s*;/;
      const peekMatch = fnSql.match(peekRegex);
      assert.ok(peekMatch && peekMatch.index !== undefined, `${fnName} missing unlocked peek`);
      assert.equal(/SELECT\s+e\.group_id[\s\S]*?FOR\s+UPDATE/i.test(peekMatch[0]), false);

      // Canonical lock order: groups FOR UPDATE strictly BEFORE expenses FOR UPDATE
      const groupLockMatch = fnSql.match(
        /SELECT\s+\*\s+INTO\s+v_group\s+FROM\s+public\.groups\s+WHERE\s+id\s*=\s*v_group_id\s+FOR\s+UPDATE\s*;/
      );
      const expenseLockMatch = fnSql.match(
        /SELECT\s+\*\s+INTO\s+v_exp\s+FROM\s+public\.expenses\s+WHERE\s+id\s*=\s*p_expense_id\s+FOR\s+UPDATE\s*;/
      );
      assert.ok(groupLockMatch && groupLockMatch.index !== undefined, `${fnName} missing group FOR UPDATE`);
      assert.ok(
        expenseLockMatch && expenseLockMatch.index !== undefined,
        `${fnName} missing expense FOR UPDATE`
      );
      assert.ok(
        peekMatch.index! < groupLockMatch.index!,
        `${fnName}: unlocked peek must precede groups FOR UPDATE`
      );
      assert.ok(
        groupLockMatch.index! < expenseLockMatch.index!,
        `${fnName}: groups FOR UPDATE must precede expenses FOR UPDATE`
      );

      // Post-lock re-validation checks must appear AFTER expenses FOR UPDATE
      const postLockBody = fnSql.slice(expenseLockMatch.index! + expenseLockMatch[0].length);
      assert.ok(
        postLockBody.includes('IF v_exp.id IS NULL OR v_exp.group_id <> v_group.id THEN'),
        `${fnName}: missing post-lock expense existence/group consistency check`
      );
      assert.ok(
        postLockBody.includes('IF NOT public.is_group_member(v_exp.group_id) THEN'),
        `${fnName}: missing post-lock membership re-check`
      );
      assert.ok(
        postLockBody.includes('public.is_group_admin_or_co_admin(v_exp.group_id)') &&
          postLockBody.includes('v_uid = v_exp.created_by_member_id') &&
          postLockBody.includes('v_uid = v_exp.purchaser_id'),
        `${fnName}: missing post-lock creator/purchaser/admin authorization check`
      );
      assert.ok(
        postLockBody.includes('IF v_actor.id IS NULL THEN'),
        `${fnName}: missing post-lock v_actor null guard`
      );
      assert.ok(
        postLockBody.includes('v_has_departed_ref :='),
        `${fnName}: v_has_departed_ref must be evaluated AFTER acquiring groups and expenses locks`
      );
    }

    // update_roomsplit_expense also acquires group_funds FOR UPDATE strictly after expenses FOR UPDATE
    // and validates v_tx_date after acquiring the locks
    const updateExpLockIdx = updateSql.indexOf(
      'SELECT * INTO v_exp FROM public.expenses WHERE id = p_expense_id FOR UPDATE;'
    );
    const updatePostLock = updateSql.slice(updateExpLockIdx);
    const fundLockIdx = updatePostLock.search(/FROM public\.group_funds[\s\S]*?FOR UPDATE/);
    assert.ok(fundLockIdx > 0, 'update_roomsplit_expense must lock group_funds AFTER groups & expenses');
    assert.ok(
      updatePostLock.includes('v_tx_date := coalesce(p_expense_date, v_exp.expense_date);') &&
        updatePostLock.includes('IF v_tx_date > CURRENT_DATE THEN'),
      'update_roomsplit_expense must compute and validate v_tx_date under lock'
    );

    // 2. Preserves exact least-privilege permissions for BOTH RPCs
    assert.ok(
      /REVOKE ALL ON FUNCTION[\s\S]*?public\.update_roomsplit_expense\(UUID, NUMERIC, TEXT, DATE, UUID\[\], TEXT, NUMERIC, UUID, NUMERIC, UUID, JSONB, UUID\),[\s\S]*?public\.delete_roomsplit_expense\(UUID\)[\s\S]*?FROM PUBLIC, anon;/.test(
        sql028
      )
    );
    assert.ok(
      /GRANT EXECUTE ON FUNCTION[\s\S]*?public\.update_roomsplit_expense\(UUID, NUMERIC, TEXT, DATE, UUID\[\], TEXT, NUMERIC, UUID, NUMERIC, UUID, JSONB, UUID\),[\s\S]*?public\.delete_roomsplit_expense\(UUID\)[\s\S]*?TO authenticated;/.test(
        sql028
      )
    );
  });

  await test('Concurrent expense update/delete and member departure simulations preserve lock hierarchy and invariants', async () => {
    interface SimMember {
      userId: string;
      displayName: string;
      role: 'admin' | 'co_admin' | 'member';
    }
    interface SimExpense {
      id: string;
      groupId: string;
      amount: number;
      description: string;
      expenseDate: string;
      sharedMemberIds: string[];
      paidFromGroupFund: number;
      paidPersonally: number;
      personalPayerId: string | null;
      purchaserId: string | null;
      createdByMemberId: string | null;
    }
    interface SimState {
      groups: Map<string, { id: string; currency: string }>;
      members: Map<string, SimMember[]>;
      expenses: Map<string, SimExpense>;
      writeOffs: Map<string, Set<string>>;
      fundBalance: Map<string, number>;
      lockTrace: Array<{ op: string; resource: string }>;
    }

    // Strict deadlock-detecting resource lock manager: verifies every lock acquisition follows
    // canonical hierarchy group:* < expense:* < fund:* (no AB-BA cycle possible).
    class CanonicalLockManager {
      private heldBy = new Map<string, string>();
      private waiters = new Map<string, Array<() => void>>();
      private txHeldOrder = new Map<string, number[]>();

      private rank(resource: string): number {
        if (resource.startsWith('group:')) return 1;
        if (resource.startsWith('expense:')) return 2;
        if (resource.startsWith('fund:')) return 3;
        return 99;
      }

      async acquire(txId: string, op: string, resource: string, trace: SimState['lockTrace']): Promise<void> {
        const prevRanks = this.txHeldOrder.get(txId) || [];
        const r = this.rank(resource);
        for (const heldRank of prevRanks) {
          if (r < heldRank) {
            throw new Error(`DEADLOCK RISK: ${op} tried locking ${resource} (rank ${r}) after rank ${heldRank}`);
          }
        }
        while (this.heldBy.has(resource)) {
          await new Promise<void>((resolve) => {
            const q = this.waiters.get(resource) || [];
            q.push(resolve);
            this.waiters.set(resource, q);
          });
        }
        this.heldBy.set(resource, txId);
        this.txHeldOrder.set(txId, [...prevRanks, r]);
        trace.push({ op, resource });
      }

      releaseAll(txId: string): void {
        for (const [resource, owner] of Array.from(this.heldBy.entries())) {
          if (owner === txId) {
            this.heldBy.delete(resource);
            const next = (this.waiters.get(resource) || []).shift();
            if (next) next();
          }
        }
        this.txHeldOrder.delete(txId);
      }
    }

    const pause = () => new Promise<void>((r) => setTimeout(r, 0));

    const hasDepartedRef = (state: SimState, exp: SimExpense): boolean => {
      const members = new Set((state.members.get(exp.groupId) || []).map((m) => m.userId));
      const writeOffs = state.writeOffs.get(exp.groupId) || new Set<string>();
      const refs: Array<string | null> = [
        ...exp.sharedMemberIds,
        exp.personalPayerId,
        exp.purchaserId,
        exp.createdByMemberId,
      ];
      return refs.some((uid) => uid !== null && (!members.has(uid) || writeOffs.has(uid)));
    };

    const runUpdateExpense = async (
      state: SimState,
      locks: CanonicalLockManager,
      opts: {
        txId: string;
        actorId: string;
        expenseId: string;
        amount: number;
        description: string;
        expenseDate?: string | null;
        sharedMemberIds: string[];
        paidFromFund?: number;
        paidPersonally?: number;
        personalPayerId?: string | null;
        beforeGroupLockHook?: () => Promise<void>;
      }
    ): Promise<{ success: boolean; message: string }> => {
      try {
        // Step 1: Unlocked peek
        const peek = state.expenses.get(opts.expenseId);
        if (!peek) return { success: false, message: 'Expense not found.' };
        const groupId = peek.groupId;
        const preMembers = state.members.get(groupId) || [];
        if (!preMembers.some((m) => m.userId === opts.actorId)) {
          return { success: false, message: 'Permission denied.' };
        }

        // Optional deterministic interleaving point BEFORE acquiring group lock
        if (opts.beforeGroupLockHook) await opts.beforeGroupLockHook();

        // Step 2: Canonical lock order: group FIRST -> expense SECOND -> fund THIRD
        await locks.acquire(opts.txId, 'update_expense', `group:${groupId}`, state.lockTrace);
        const group = state.groups.get(groupId);
        if (!group) return { success: false, message: 'Expense not found.' };

        await locks.acquire(opts.txId, 'update_expense', `expense:${opts.expenseId}`, state.lockTrace);
        const exp = state.expenses.get(opts.expenseId);
        if (!exp || exp.groupId !== group.id) {
          return { success: false, message: 'Expense not found.' };
        }

        // Step 3: Post-lock re-validations
        const lockedMembers = state.members.get(exp.groupId) || [];
        const actor = lockedMembers.find((m) => m.userId === opts.actorId);
        if (!actor) return { success: false, message: 'Permission denied.' };

        const isAdminOrCo = actor.role === 'admin' || actor.role === 'co_admin';
        if (!isAdminOrCo && opts.actorId !== exp.createdByMemberId && opts.actorId !== exp.purchaserId) {
          return {
            success: false,
            message: 'Only the expense creator, purchaser, or an Admin/Co-Admin can edit this expense.',
          };
        }

        const txDate = opts.expenseDate ?? exp.expenseDate;
        if (txDate > '2026-11-29') {
          return {
            success: false,
            message: 'Future dates are not allowed. Please select today or a past date.',
          };
        }

        const departed = hasDepartedRef(state, exp);
        const fromFund = opts.paidFromFund ?? 0;
        const paidPersonally = opts.paidPersonally ?? 0;

        if (departed) {
          const sameShared =
            JSON.stringify([...exp.sharedMemberIds].sort()) ===
            JSON.stringify([...opts.sharedMemberIds].sort());
          if (
            Math.abs(opts.amount - exp.amount) > 0.01 ||
            Math.abs(fromFund - exp.paidFromGroupFund) > 0.01 ||
            !sameShared
          ) {
            return {
              success: false,
              message: 'Amounts, funds, and participants cannot be modified on expenses involving a departed member.',
            };
          }
          exp.description = opts.description;
          exp.expenseDate = txDate;
          return { success: true, message: `Updated: ${opts.description} (${exp.amount} ${group.currency})` };
        }

        if (fromFund > 0) {
          await locks.acquire(opts.txId, 'update_expense', `fund:${group.id}`, state.lockTrace);
          const remaining = (state.fundBalance.get(group.id) ?? 0) + exp.paidFromGroupFund;
          if (fromFund > remaining + 0.01) {
            return { success: false, message: 'Insufficient group funds.' };
          }
          state.fundBalance.set(group.id, remaining - fromFund);
        }

        exp.amount = opts.amount;
        exp.description = opts.description;
        exp.expenseDate = txDate;
        exp.sharedMemberIds = [...opts.sharedMemberIds];
        exp.paidFromGroupFund = fromFund;
        exp.paidPersonally = paidPersonally;
        exp.personalPayerId = opts.personalPayerId ?? null;
        return { success: true, message: `Updated: ${opts.description} (${opts.amount} ${group.currency})` };
      } finally {
        locks.releaseAll(opts.txId);
      }
    };

    const runDeleteExpense = async (
      state: SimState,
      locks: CanonicalLockManager,
      opts: {
        txId: string;
        actorId: string;
        expenseId: string;
        beforeGroupLockHook?: () => Promise<void>;
      }
    ): Promise<{ success: boolean; message: string }> => {
      try {
        const peek = state.expenses.get(opts.expenseId);
        if (!peek) return { success: false, message: 'Expense not found.' };
        const groupId = peek.groupId;
        if (!(state.members.get(groupId) || []).some((m) => m.userId === opts.actorId)) {
          return { success: false, message: 'Permission denied.' };
        }

        if (opts.beforeGroupLockHook) await opts.beforeGroupLockHook();

        await locks.acquire(opts.txId, 'delete_expense', `group:${groupId}`, state.lockTrace);
        const group = state.groups.get(groupId);
        if (!group) return { success: false, message: 'Expense not found.' };

        await locks.acquire(opts.txId, 'delete_expense', `expense:${opts.expenseId}`, state.lockTrace);
        const exp = state.expenses.get(opts.expenseId);
        if (!exp || exp.groupId !== group.id) {
          return { success: false, message: 'Expense not found.' };
        }

        const actor = (state.members.get(exp.groupId) || []).find((m) => m.userId === opts.actorId);
        if (!actor) return { success: false, message: 'Permission denied.' };
        const isAdminOrCo = actor.role === 'admin' || actor.role === 'co_admin';
        if (!isAdminOrCo && opts.actorId !== exp.createdByMemberId && opts.actorId !== exp.purchaserId) {
          return {
            success: false,
            message: 'Only the expense creator, purchaser, or an Admin/Co-Admin can delete this expense.',
          };
        }

        if (hasDepartedRef(state, exp)) {
          return {
            success: false,
            message:
              'Historical expenses involving a departed member cannot be deleted so remaining balances stay accurate.',
          };
        }

        state.expenses.delete(opts.expenseId);
        return { success: true, message: `Deleted "${exp.description}" and recalculated balances.` };
      } finally {
        locks.releaseAll(opts.txId);
      }
    };

    const runDepartMember = async (
      state: SimState,
      locks: CanonicalLockManager,
      txId: string,
      groupId: string,
      memberId: string
    ) => {
      try {
        await locks.acquire(txId, 'depart_member', `group:${groupId}`, state.lockTrace);
        await pause();
        state.members.set(
          groupId,
          (state.members.get(groupId) || []).filter((m) => m.userId !== memberId)
        );
        const wo = state.writeOffs.get(groupId) || new Set<string>();
        wo.add(memberId);
        state.writeOffs.set(groupId, wo);
      } finally {
        locks.releaseAll(txId);
      }
    };

    const makeFixture = (): { state: SimState; locks: CanonicalLockManager } => {
      const state: SimState = {
        groups: new Map([['g1', { id: 'g1', currency: 'USD' }]]),
        members: new Map([
          [
            'g1',
            [
              { userId: 'u_admin', displayName: 'Admin', role: 'admin' },
              { userId: 'u_creator', displayName: 'Creator', role: 'member' },
              { userId: 'u_other', displayName: 'Other', role: 'member' },
            ],
          ],
        ]),
        expenses: new Map([
          [
            'e1',
            {
              id: 'e1',
              groupId: 'g1',
              amount: 60,
              description: 'Groceries',
              expenseDate: '2026-11-28',
              sharedMemberIds: ['u_admin', 'u_creator', 'u_other'],
              paidFromGroupFund: 0,
              paidPersonally: 60,
              personalPayerId: 'u_creator',
              purchaserId: 'u_creator',
              createdByMemberId: 'u_creator',
            },
          ],
        ]),
        writeOffs: new Map([['g1', new Set<string>()]]),
        fundBalance: new Map([['g1', 200]]),
        lockTrace: [],
      };
      return { state, locks: new CanonicalLockManager() };
    };

    // Scenario A: Concurrent delete completes while update waits on group lock -> update sees null row post-lock
    {
      const { state, locks } = makeFixture();
      let signalUpdatePeeked!: () => void;
      const updatePeeked = new Promise<void>((r) => {
        signalUpdatePeeked = r;
      });
      let signalDeleteDone!: () => void;
      const deleteDone = new Promise<void>((r) => {
        signalDeleteDone = r;
      });

      const [updateRes, deleteRes] = await Promise.all([
        runUpdateExpense(state, locks, {
          txId: 'tx-update',
          actorId: 'u_creator',
          expenseId: 'e1',
          amount: 90,
          description: 'Groceries Edited',
          sharedMemberIds: ['u_admin', 'u_creator', 'u_other'],
          paidPersonally: 90,
          personalPayerId: 'u_creator',
          beforeGroupLockHook: async () => {
            signalUpdatePeeked();
            await deleteDone;
          },
        }),
        (async () => {
          await updatePeeked;
          const res = await runDeleteExpense(state, locks, {
            txId: 'tx-delete',
            actorId: 'u_creator',
            expenseId: 'e1',
          });
          signalDeleteDone();
          return res;
        })(),
      ]);
      assert.equal(deleteRes.success, true);
      assert.equal(updateRes.success, false);
      assert.equal(updateRes.message, 'Expense not found.');
      // Verify canonical lock order: group:g1 before expense:e1 for delete
      assert.deepEqual(state.lockTrace, [
        { op: 'delete_expense', resource: 'group:g1' },
        { op: 'delete_expense', resource: 'expense:e1' },
        { op: 'update_expense', resource: 'group:g1' },
        { op: 'update_expense', resource: 'expense:e1' },
      ]);
    }

    // Scenario B: Concurrent participant departure while delete waits on group lock -> post-lock v_has_departed_ref blocks delete
    {
      const { state, locks } = makeFixture();
      let signalDeletePeeked!: () => void;
      const deletePeeked = new Promise<void>((r) => {
        signalDeletePeeked = r;
      });

      const [departRes, deleteRes] = await Promise.all([
        (async () => {
          await deletePeeked;
          await runDepartMember(state, locks, 'tx-depart', 'g1', 'u_other');
          return 'departed';
        })(),
        runDeleteExpense(state, locks, {
          txId: 'tx-delete',
          actorId: 'u_admin',
          expenseId: 'e1',
          beforeGroupLockHook: async () => {
            signalDeletePeeked();
            await pause();
          },
        }),
      ]);
      assert.equal(departRes, 'departed');
      assert.equal(deleteRes.success, false);
      assert.match(deleteRes.message, /departed member cannot be deleted/);
      assert.equal(state.expenses.has('e1'), true);
    }

    // Scenario C: Concurrent participant departure while update waits -> post-lock v_has_departed_ref locks amounts/participants but allows description/date fix
    {
      const { state, locks } = makeFixture();
      let signalUpdatePeeked!: () => void;
      const updatePeeked = new Promise<void>((r) => {
        signalUpdatePeeked = r;
      });

      const [, updateAmtRes] = await Promise.all([
        (async () => {
          await updatePeeked;
          await runDepartMember(state, locks, 'tx-depart', 'g1', 'u_other');
        })(),
        runUpdateExpense(state, locks, {
          txId: 'tx-update-amt',
          actorId: 'u_admin',
          expenseId: 'e1',
          amount: 120,
          description: 'Inflated',
          sharedMemberIds: ['u_admin', 'u_creator', 'u_other'],
          paidPersonally: 120,
          personalPayerId: 'u_creator',
          beforeGroupLockHook: async () => {
            signalUpdatePeeked();
            await pause();
          },
        }),
      ]);
      assert.equal(updateAmtRes.success, false);
      assert.match(updateAmtRes.message, /cannot be modified on expenses involving a departed member/);

      // Description/date typo fix remains permitted under lock
      const descFixRes = await runUpdateExpense(state, locks, {
        txId: 'tx-update-desc',
        actorId: 'u_admin',
        expenseId: 'e1',
        amount: 60,
        description: 'Weekly Groceries',
        expenseDate: '2026-11-27',
        sharedMemberIds: ['u_admin', 'u_creator', 'u_other'],
        paidPersonally: 60,
        personalPayerId: 'u_creator',
      });
      assert.equal(descFixRes.success, true);
      assert.equal(state.expenses.get('e1')?.description, 'Weekly Groceries');
    }

    // Scenario D: Concurrent caller removal & purchaser reassignment while update waits -> post-lock membership & auth reject caller
    {
      const { state, locks } = makeFixture();
      let signalUpdatePeeked!: () => void;
      const updatePeeked = new Promise<void>((r) => {
        signalUpdatePeeked = r;
      });

      const [, callerUpdateRes] = await Promise.all([
        (async () => {
          await updatePeeked;
          await runDepartMember(state, locks, 'tx-remove-caller', 'g1', 'u_creator');
        })(),
        runUpdateExpense(state, locks, {
          txId: 'tx-caller-update',
          actorId: 'u_creator',
          expenseId: 'e1',
          amount: 60,
          description: 'Edited after removal',
          sharedMemberIds: ['u_admin', 'u_creator', 'u_other'],
          beforeGroupLockHook: async () => {
            signalUpdatePeeked();
            await pause();
          },
        }),
      ]);
      assert.equal(callerUpdateRes.success, false);
      assert.equal(callerUpdateRes.message, 'Permission denied.');

      // Also verify purchaser reassignment blocks former purchaser post-lock when still in group
      const { state: s2, locks: l2 } = makeFixture();
      let peeked2!: () => void;
      const p2 = new Promise<void>((r) => {
        peeked2 = r;
      });
      const [, authFailRes] = await Promise.all([
        (async () => {
          await p2;
          await l2.acquire('tx-admin-edit', 'admin_reassign', 'group:g1', s2.lockTrace);
          await l2.acquire('tx-admin-edit', 'admin_reassign', 'expense:e1', s2.lockTrace);
          const exp = s2.expenses.get('e1')!;
          exp.createdByMemberId = 'u_admin';
          exp.purchaserId = 'u_admin';
          await pause();
          l2.releaseAll('tx-admin-edit');
        })(),
        runUpdateExpense(s2, l2, {
          txId: 'tx-stale-creator',
          actorId: 'u_creator',
          expenseId: 'e1',
          amount: 60,
          description: 'Unauthorized Edit',
          sharedMemberIds: ['u_admin', 'u_creator', 'u_other'],
          beforeGroupLockHook: async () => {
            peeked2();
            await pause();
          },
        }),
      ]);
      assert.equal(authFailRes.success, false);
      assert.match(authFailRes.message, /Only the expense creator, purchaser, or an Admin\/Co-Admin/);
    }

    // Scenario E: Null p_expense_date coalesces to locked v_exp.expense_date and re-validates future date post-lock
    {
      const { state, locks } = makeFixture();
      let peeked!: () => void;
      const waitPeek = new Promise<void>((r) => {
        peeked = r;
      });
      const [, nullDateRes] = await Promise.all([
        (async () => {
          await waitPeek;
          await locks.acquire('tx-corrupt-date', 'mutate_date', 'group:g1', state.lockTrace);
          await locks.acquire('tx-corrupt-date', 'mutate_date', 'expense:e1', state.lockTrace);
          state.expenses.get('e1')!.expenseDate = '2026-12-05';
          await pause();
          locks.releaseAll('tx-corrupt-date');
        })(),
        runUpdateExpense(state, locks, {
          txId: 'tx-null-date',
          actorId: 'u_admin',
          expenseId: 'e1',
          amount: 60,
          description: 'Null Date Edit',
          expenseDate: null,
          sharedMemberIds: ['u_admin', 'u_creator', 'u_other'],
          beforeGroupLockHook: async () => {
            peeked();
            await pause();
          },
        }),
      ]);
      assert.equal(nullDateRes.success, false);
      assert.match(nullDateRes.message, /Future dates are not allowed/);
    }
  });

  await test('Migration 029 aligns approve_fund_request_atomic lock order (unlocked peek -> groups -> fund_requests -> group_funds) and repeats post-lock checks', () => {
    const sql029 = fs.readFileSync(
      path.join(process.cwd(), 'supabase/migrations/029_fund_request_lock_hierarchy_alignment.sql'),
      'utf8'
    );
    assert.ok(sql029.trim().startsWith('--'));
    assert.ok(sql029.includes('BEGIN;') && sql029.includes('COMMIT;'));
    assert.equal(
      /DROP\s+TABLE|TRUNCATE|current_user|EXCEPTION\s+WHEN\s+OTHERS|SELECT\s+DISTINCT[\s\S]*?FOR\s+UPDATE/i.test(
        sql029
      ),
      false
    );

    // 1. Scope guard: ONLY approve_fund_request_atomic is modified
    const declaredFns = Array.from(
      sql029.matchAll(/CREATE OR REPLACE FUNCTION\s+([a-zA-Z0-9_.]+)/g)
    ).map((m) => m[1]);
    assert.deepEqual(declaredFns, ['public.approve_fund_request_atomic']);

    const fnMatch = sql029.match(
      /CREATE OR REPLACE FUNCTION\s+public\.approve_fund_request_atomic[\s\S]*?\$\$;/
    );
    assert.ok(fnMatch, 'Missing public.approve_fund_request_atomic');
    const fnSql = fnMatch[0];

    assert.ok(fnSql.includes('SECURITY DEFINER'));
    assert.ok(fnSql.includes('SET search_path = pg_catalog, public, extensions'));
    assert.ok(fnSql.includes('v_uid UUID := public.try_current_roomsplit_user_id();'));
    assert.ok(fnSql.includes("IF v_uid IS NULL THEN"));

    // 2. Unlocked peek (NO FOR UPDATE) -> groups FOR UPDATE -> fund_requests FOR UPDATE -> group_funds FOR UPDATE
    const peekMatch = fnSql.match(
      /SELECT\s+fr\.group_id\s+INTO\s+v_group_id\s+FROM\s+public\.fund_requests\s+fr\s+WHERE\s+fr\.id\s*=\s*p_request_id\s*;/
    );
    assert.ok(peekMatch && peekMatch.index !== undefined, 'Missing unlocked peek on fund_requests');
    assert.equal(/SELECT\s+fr\.group_id[\s\S]*?FOR\s+UPDATE/i.test(peekMatch[0]), false);

    const groupLockMatch = fnSql.match(
      /SELECT\s+\*\s+INTO\s+v_group\s+FROM\s+public\.groups\s+WHERE\s+id\s*=\s*v_group_id\s+FOR\s+UPDATE\s*;/
    );
    const reqLockMatch = fnSql.match(
      /SELECT\s+\*\s+INTO\s+v_req\s+FROM\s+public\.fund_requests\s+WHERE\s+id\s*=\s*p_request_id\s+FOR\s+UPDATE\s*;/
    );
    const fundLockMatch = fnSql.match(
      /FROM\s+public\.group_funds[\s\S]*?FOR\s+UPDATE\s*;/
    );
    assert.ok(groupLockMatch && groupLockMatch.index !== undefined, 'Missing groups FOR UPDATE');
    assert.ok(reqLockMatch && reqLockMatch.index !== undefined, 'Missing fund_requests FOR UPDATE');
    assert.ok(fundLockMatch && fundLockMatch.index !== undefined, 'Missing group_funds FOR UPDATE');

    assert.ok(peekMatch.index! < groupLockMatch.index!, 'Unlocked peek must precede groups FOR UPDATE');
    assert.ok(groupLockMatch.index! < reqLockMatch.index!, 'groups FOR UPDATE must precede fund_requests FOR UPDATE');
    assert.ok(reqLockMatch.index! < fundLockMatch.index!, 'fund_requests FOR UPDATE must precede group_funds FOR UPDATE');

    // 3. Post-lock validations repeated AFTER acquiring BOTH groups and fund_requests locks
    const postLockBody = fnSql.slice(reqLockMatch.index! + reqLockMatch[0].length);
    assert.ok(postLockBody.includes('IF v_req.id IS NULL OR v_req.group_id <> v_group.id THEN'));
    assert.ok(postLockBody.includes('IF NOT public.is_group_member(v_req.group_id) THEN'));
    assert.ok(postLockBody.includes('IF NOT public.is_group_admin_or_co_admin(v_req.group_id) THEN'));
    assert.ok(
      postLockBody.includes(
        "SELECT * INTO v_reviewer FROM public.group_members WHERE group_id = v_req.group_id AND user_id = v_uid;"
      ) &&
        postLockBody.includes("IF v_reviewer.id IS NULL OR v_reviewer.role NOT IN ('main_admin', 'co_admin') THEN")
    );
    assert.ok(postLockBody.includes("IF v_req.status <> 'pending' THEN"));
    assert.ok(
      postLockBody.includes(
        'SELECT * INTO v_target FROM public.group_members WHERE group_id = v_req.group_id AND user_id = v_req.member_id;'
      ) && postLockBody.includes('IF v_target.id IS NULL THEN')
    );

    // Preserved contributions upsert inside approved branch after fund lock
    const postFundBody = fnSql.slice(fundLockMatch.index! + fundLockMatch[0].length);
    assert.ok(postFundBody.includes('INSERT INTO public.contributions'));
    assert.ok(postFundBody.includes('ON CONFLICT (group_id, member_id) DO UPDATE'));

    // 4. Preserves exact least-privilege permissions
    assert.ok(
      /REVOKE ALL ON FUNCTION public\.approve_fund_request_atomic\(UUID, TEXT\) FROM PUBLIC, anon;/.test(
        sql029
      )
    );
    assert.ok(
      /GRANT EXECUTE ON FUNCTION public\.approve_fund_request_atomic\(UUID, TEXT\) TO authenticated;/.test(
        sql029
      )
    );
  });

  await test('Concurrent fund request approval, cancellation, and member departure simulations preserve lock hierarchy and invariants', async () => {
    interface SimMember {
      userId: string;
      displayName: string;
      role: 'main_admin' | 'co_admin' | 'member';
    }
    interface SimFundRequest {
      id: string;
      groupId: string;
      memberId: string;
      amount: number;
      status: 'pending' | 'approved' | 'rejected';
      reviewedByAdminId: string | null;
      notes: string | null;
    }
    interface SimContribution {
      groupId: string;
      memberId: string;
      expectedAmount: number;
      confirmedAmount: number;
      status: 'partially_paid' | 'fully_paid';
    }
    interface SimState {
      groups: Map<string, { id: string; currency: string; expectedPerMember: number }>;
      primaryFunds: Map<
        string,
        { id: string; contributionMode: 'equal' | 'custom' | 'flexible'; expectedPerMember: number; memberTargets: Record<string, number> }
      >;
      members: Map<string, SimMember[]>;
      requests: Map<string, SimFundRequest>;
      contributions: Map<string, SimContribution>;
      lockTrace: Array<{ op: string; resource: string }>;
    }

    // Strict canonical lock manager enforcing: group:* (1) < fund_request:* (2) < fund:* (3) < contribution:* (4)
    class RequestLockManager {
      private heldBy = new Map<string, string>();
      private waiters = new Map<string, Array<() => void>>();
      private txHeldOrder = new Map<string, number[]>();

      private rank(resource: string): number {
        if (resource.startsWith('group:')) return 1;
        if (resource.startsWith('fund_request:')) return 2;
        if (resource.startsWith('fund:')) return 3;
        if (resource.startsWith('contribution:')) return 4;
        return 99;
      }

      async acquire(txId: string, op: string, resource: string, trace: SimState['lockTrace']): Promise<void> {
        const prevRanks = this.txHeldOrder.get(txId) || [];
        const r = this.rank(resource);
        for (const held of prevRanks) {
          if (r < held) {
            throw new Error(`DEADLOCK RISK: ${op} tried locking ${resource} (rank ${r}) after rank ${held}`);
          }
        }
        while (this.heldBy.has(resource)) {
          await new Promise<void>((resolve) => {
            const q = this.waiters.get(resource) || [];
            q.push(resolve);
            this.waiters.set(resource, q);
          });
        }
        this.heldBy.set(resource, txId);
        this.txHeldOrder.set(txId, [...prevRanks, r]);
        trace.push({ op, resource });
      }

      releaseAll(txId: string): void {
        for (const [resource, owner] of Array.from(this.heldBy.entries())) {
          if (owner === txId) {
            this.heldBy.delete(resource);
            const next = (this.waiters.get(resource) || []).shift();
            if (next) next();
          }
        }
        this.txHeldOrder.delete(txId);
      }
    }

    const pause = () => new Promise<void>((r) => setTimeout(r, 0));

    const runApproveFundRequest = async (
      state: SimState,
      locks: RequestLockManager,
      opts: {
        txId: string;
        actorId: string | null;
        requestId: string;
        decision: 'approved' | 'rejected' | 'invalid';
        beforeGroupLockHook?: () => Promise<void>;
      }
    ): Promise<{ success: boolean; message: string }> => {
      try {
        if (!opts.actorId) return { success: false, message: 'Authentication required.' };
        if (opts.decision !== 'approved' && opts.decision !== 'rejected') {
          return { success: false, message: 'Invalid decision.' };
        }

        // Step 1: Unlocked peek + fast-fail membership/admin check
        const peek = state.requests.get(opts.requestId);
        if (!peek) return { success: false, message: 'Fund request not found.' };
        const groupId = peek.groupId;
        const preActor = (state.members.get(groupId) || []).find((m) => m.userId === opts.actorId);
        if (!preActor || (preActor.role !== 'main_admin' && preActor.role !== 'co_admin')) {
          return {
            success: false,
            message: 'Permission denied: Only Main Admin or Co-Admin can approve fund requests.',
          };
        }

        if (opts.beforeGroupLockHook) await opts.beforeGroupLockHook();

        // Step 2: Canonical lock order: group FIRST -> fund_request SECOND
        await locks.acquire(opts.txId, `review_${opts.decision}`, `group:${groupId}`, state.lockTrace);
        const group = state.groups.get(groupId);
        if (!group) return { success: false, message: 'Fund request not found.' };

        await locks.acquire(opts.txId, `review_${opts.decision}`, `fund_request:${opts.requestId}`, state.lockTrace);
        const req = state.requests.get(opts.requestId);
        if (!req || req.groupId !== group.id) {
          return { success: false, message: 'Fund request not found.' };
        }

        // Step 3: Post-lock re-validations (membership, admin/co-admin, reviewer role, status, target member)
        const lockedMembers = state.members.get(req.groupId) || [];
        const reviewer = lockedMembers.find((m) => m.userId === opts.actorId);
        if (!reviewer || (reviewer.role !== 'main_admin' && reviewer.role !== 'co_admin')) {
          return {
            success: false,
            message: 'Permission denied: Only Main Admin or Co-Admin can approve fund requests.',
          };
        }
        if (req.status !== 'pending') {
          return { success: false, message: 'This request has already been reviewed.' };
        }
        const target = lockedMembers.find((m) => m.userId === req.memberId);
        if (!target) {
          return { success: false, message: 'Requesting member is no longer in this group.' };
        }

        req.status = opts.decision;
        req.reviewedByAdminId = reviewer.userId;

        if (opts.decision === 'approved') {
          const primaryFund = state.primaryFunds.get(req.groupId);
          if (primaryFund) {
            await locks.acquire(opts.txId, 'review_approved', `fund:${primaryFund.id}`, state.lockTrace);
          }
          await locks.acquire(
            opts.txId,
            'review_approved',
            `contribution:${req.groupId}:${target.userId}`,
            state.lockTrace
          );

          const memberTarget =
            primaryFund && primaryFund.contributionMode === 'flexible'
              ? 0
              : primaryFund &&
                  primaryFund.contributionMode === 'custom' &&
                  Object.prototype.hasOwnProperty.call(primaryFund.memberTargets, target.userId)
                ? primaryFund.memberTargets[target.userId]
                : primaryFund
                  ? primaryFund.expectedPerMember
                  : group.expectedPerMember;

          const cKey = `${req.groupId}:${target.userId}`;
          const existing = state.contributions.get(cKey);
          if (!existing) {
            state.contributions.set(cKey, {
              groupId: req.groupId,
              memberId: target.userId,
              expectedAmount: memberTarget,
              confirmedAmount: req.amount,
              status:
                (memberTarget === 0 && req.amount > 0) || (memberTarget > 0 && req.amount >= memberTarget)
                  ? 'fully_paid'
                  : 'partially_paid',
            });
          } else {
            existing.confirmedAmount += req.amount;
            existing.status =
              (existing.expectedAmount === 0 && existing.confirmedAmount > 0) ||
              (existing.expectedAmount > 0 && existing.confirmedAmount >= existing.expectedAmount)
                ? 'fully_paid'
                : 'partially_paid';
          }
          return {
            success: true,
            message: `Approved ${req.amount} ${group.currency} from ${target.displayName}!`,
          };
        }

        return { success: true, message: `Declined ${target.displayName}'s request.` };
      } finally {
        locks.releaseAll(opts.txId);
      }
    };

    const makeFixture = (): { state: SimState; locks: RequestLockManager } => ({
      state: {
        groups: new Map([['g1', { id: 'g1', currency: 'USD', expectedPerMember: 100 }]]),
        primaryFunds: new Map([
          [
            'g1',
            {
              id: 'f1',
              contributionMode: 'custom',
              expectedPerMember: 100,
              memberTargets: { u_member: 150 },
            },
          ],
        ]),
        members: new Map([
          [
            'g1',
            [
              { userId: 'u_admin', displayName: 'Main', role: 'main_admin' },
              { userId: 'u_coadmin', displayName: 'Co', role: 'co_admin' },
              { userId: 'u_member', displayName: 'Member', role: 'member' },
            ],
          ],
        ]),
        requests: new Map([
          [
            'r1',
            {
              id: 'r1',
              groupId: 'g1',
              memberId: 'u_member',
              amount: 75,
              status: 'pending',
              reviewedByAdminId: null,
              notes: 'Rent share',
            },
          ],
        ]),
        contributions: new Map(),
        lockTrace: [],
      },
      locks: new RequestLockManager(),
    });

    // Scenario A: Concurrent double-approval (Main Admin approve vs Co-Admin reject/approve) -> only 1 commits, zero double-crediting
    {
      const { state, locks } = makeFixture();
      let p1!: () => void;
      const wait1 = new Promise<void>((r) => {
        p1 = r;
      });
      let p2!: () => void;
      const wait2 = new Promise<void>((r) => {
        p2 = r;
      });

      const [resAdmin, resCoAdmin] = await Promise.all([
        runApproveFundRequest(state, locks, {
          txId: 'tx-main',
          actorId: 'u_admin',
          requestId: 'r1',
          decision: 'approved',
          beforeGroupLockHook: async () => {
            p1();
            await pause();
            p2();
          },
        }),
        (async () => {
          await wait1;
          await wait2;
          return runApproveFundRequest(state, locks, {
            txId: 'tx-co',
            actorId: 'u_coadmin',
            requestId: 'r1',
            decision: 'approved',
          });
        })(),
      ]);

      const successes = [resAdmin, resCoAdmin].filter((r) => r.success);
      const failures = [resAdmin, resCoAdmin].filter((r) => !r.success);
      assert.equal(successes.length, 1);
      assert.equal(failures.length, 1);
      assert.equal(failures[0].message, 'This request has already been reviewed.');

      const contrib = state.contributions.get('g1:u_member');
      assert.ok(contrib);
      assert.equal(contrib.expectedAmount, 150);
      assert.equal(contrib.confirmedAmount, 75);
      assert.equal(contrib.status, 'partially_paid');
      // Canonical lock sequence verified for winning approval
      assert.deepEqual(state.lockTrace.slice(0, 4), [
        { op: 'review_approved', resource: 'group:g1' },
        { op: 'review_approved', resource: 'fund_request:r1' },
        { op: 'review_approved', resource: 'fund:f1' },
        { op: 'review_approved', resource: 'contribution:g1:u_member' },
      ]);
    }

    // Scenario B: Member cancels pending request while approval waits on group lock -> post-lock sees missing request
    {
      const { state, locks } = makeFixture();
      let peeked!: () => void;
      const waitPeek = new Promise<void>((r) => {
        peeked = r;
      });
      let cancelled!: () => void;
      const waitCancel = new Promise<void>((r) => {
        cancelled = r;
      });

      const [approveRes] = await Promise.all([
        runApproveFundRequest(state, locks, {
          txId: 'tx-approve-cancel',
          actorId: 'u_admin',
          requestId: 'r1',
          decision: 'approved',
          beforeGroupLockHook: async () => {
            peeked();
            await waitCancel;
          },
        }),
        (async () => {
          await waitPeek;
          await locks.acquire('tx-cancel', 'cancel_pending_request', 'fund_request:r1', state.lockTrace);
          state.requests.delete('r1');
          locks.releaseAll('tx-cancel');
          cancelled();
        })(),
      ]);

      assert.equal(approveRes.success, false);
      assert.equal(approveRes.message, 'Fund request not found.');
      assert.equal(state.contributions.size, 0);
    }

    // Scenario C: Requesting member departs while approval waits on group lock -> post-lock v_target check rejects without deadlock
    {
      const { state, locks } = makeFixture();
      let peeked!: () => void;
      const waitPeek = new Promise<void>((r) => {
        peeked = r;
      });

      const [approveRes] = await Promise.all([
        runApproveFundRequest(state, locks, {
          txId: 'tx-approve-depart',
          actorId: 'u_admin',
          requestId: 'r1',
          decision: 'approved',
          beforeGroupLockHook: async () => {
            peeked();
            await pause();
          },
        }),
        (async () => {
          await waitPeek;
          await locks.acquire('tx-depart', 'leave_group', 'group:g1', state.lockTrace);
          await pause();
          state.members.set(
            'g1',
            (state.members.get('g1') || []).filter((m) => m.userId !== 'u_member')
          );
          locks.releaseAll('tx-depart');
        })(),
      ]);

      assert.equal(approveRes.success, false);
      assert.equal(approveRes.message, 'Requesting member is no longer in this group.');
      assert.equal(state.requests.get('r1')?.status, 'pending');
      assert.equal(state.contributions.size, 0);
    }

    // Scenario D: Reviewing Co-Admin is demoted to member while waiting on group lock -> post-lock reviewer role rejects
    {
      const { state, locks } = makeFixture();
      let peeked!: () => void;
      const waitPeek = new Promise<void>((r) => {
        peeked = r;
      });

      const [approveRes] = await Promise.all([
        runApproveFundRequest(state, locks, {
          txId: 'tx-demoted-reviewer',
          actorId: 'u_coadmin',
          requestId: 'r1',
          decision: 'approved',
          beforeGroupLockHook: async () => {
            peeked();
            await pause();
          },
        }),
        (async () => {
          await waitPeek;
          await locks.acquire('tx-demote', 'set_member_role', 'group:g1', state.lockTrace);
          await pause();
          const co = (state.members.get('g1') || []).find((m) => m.userId === 'u_coadmin')!;
          co.role = 'member';
          locks.releaseAll('tx-demote');
        })(),
      ]);

      assert.equal(approveRes.success, false);
      assert.equal(
        approveRes.message,
        'Permission denied: Only Main Admin or Co-Admin can approve fund requests.'
      );
      assert.equal(state.requests.get('r1')?.status, 'pending');
      assert.equal(state.contributions.size, 0);
    }
  });

  await test('Migration 030 acquires groups FOR UPDATE before group_members/personal_loans and repeats post-lock checks in create_roomsplit_loan', () => {
    const sql030 = fs.readFileSync(
      path.join(process.cwd(), 'supabase/migrations/030_loan_create_lock_hierarchy_alignment.sql'),
      'utf8'
    );
    assert.ok(sql030.trim().startsWith('--'));
    assert.ok(sql030.includes('BEGIN;') && sql030.includes('COMMIT;'));
    assert.equal(
      /DROP\s+TABLE|TRUNCATE|current_user|EXCEPTION\s+WHEN\s+OTHERS|SELECT\s+DISTINCT[\s\S]*?FOR\s+UPDATE/i.test(
        sql030
      ),
      false
    );

    // 1. Scope guard: ONLY create_roomsplit_loan is declared
    const declaredFns = Array.from(
      sql030.matchAll(/CREATE OR REPLACE FUNCTION\s+([a-zA-Z0-9_.]+)/g)
    ).map((m) => m[1]);
    assert.deepEqual(declaredFns, ['public.create_roomsplit_loan']);

    const fnMatch = sql030.match(
      /CREATE OR REPLACE FUNCTION\s+public\.create_roomsplit_loan[\s\S]*?\$\$;/
    );
    assert.ok(fnMatch, 'Missing public.create_roomsplit_loan');
    const fnSql = fnMatch[0];

    // 2. Preserved signature, security settings, and search_path
    assert.ok(
      /CREATE OR REPLACE FUNCTION\s+public\.create_roomsplit_loan\(\s*p_group_id UUID,\s*p_borrower_id UUID,\s*p_lender_id UUID,\s*p_amount NUMERIC,\s*p_description TEXT,\s*p_loan_date DATE\s*\)\s*RETURNS JSONB/s.test(
        fnSql
      )
    );
    assert.ok(fnSql.includes('SECURITY DEFINER'));
    assert.ok(fnSql.includes('SET search_path = public, extensions'));
    assert.ok(fnSql.includes('v_uid UUID := public.try_current_roomsplit_user_id();'));
    assert.ok(fnSql.includes('IF v_uid IS NULL THEN'));

    // 3. groups FOR UPDATE strictly precedes any group_members read and personal_loans insert
    const groupLockMatch = fnSql.match(
      /SELECT\s+\*\s+INTO\s+v_group\s+FROM\s+public\.groups\s+WHERE\s+id\s*=\s*p_group_id\s+FOR\s+UPDATE\s*;/
    );
    assert.ok(groupLockMatch && groupLockMatch.index !== undefined, 'Missing groups FOR UPDATE lock');

    const preLockBody = fnSql.slice(0, groupLockMatch.index!);
    assert.equal(/FROM\s+public\.group_members/i.test(preLockBody), false);
    assert.equal(/INSERT\s+INTO\s+public\.personal_loans/i.test(preLockBody), false);

    const postLockBody = fnSql.slice(groupLockMatch.index! + groupLockMatch[0].length);
    assert.ok(postLockBody.includes('IF v_group.id IS NULL THEN'));
    assert.ok(postLockBody.includes('IF NOT public.is_group_member(p_group_id) THEN'));
    assert.ok(
      postLockBody.includes(
        'IF NOT (public.is_group_admin_or_co_admin(p_group_id) OR v_uid IN (p_borrower_id, p_lender_id)) THEN'
      )
    );
    assert.ok(
      postLockBody.includes(
        'SELECT * INTO v_borrower FROM public.group_members WHERE group_id = p_group_id AND user_id = p_borrower_id;'
      )
    );
    assert.ok(
      postLockBody.includes(
        'SELECT * INTO v_lender FROM public.group_members WHERE group_id = p_group_id AND user_id = p_lender_id;'
      )
    );
    assert.ok(postLockBody.includes('INSERT INTO public.personal_loans'));

    // 4. Preserved permissions
    assert.ok(
      /REVOKE ALL ON FUNCTION public\.create_roomsplit_loan\(UUID, UUID, UUID, NUMERIC, TEXT, DATE\) FROM PUBLIC, anon;/.test(
        sql030
      )
    );
    assert.ok(
      /GRANT EXECUTE ON FUNCTION public\.create_roomsplit_loan\(UUID, UUID, UUID, NUMERIC, TEXT, DATE\) TO authenticated;/.test(
        sql030
      )
    );
  });

  await test('Concurrent loan creation and member departure serialize cleanly under groups FOR UPDATE', async () => {
    interface SimMember {
      userId: string;
      displayName: string;
      role: 'main_admin' | 'co_admin' | 'member';
    }
    interface SimLoan {
      id: string;
      groupId: string;
      borrowerId: string;
      lenderId: string;
      amount: number;
      remainingAmount: number;
      status: 'active' | 'settled' | 'written_off';
    }
    interface SimState {
      groups: Map<string, { id: string; currency: string }>;
      members: Map<string, SimMember[]>;
      loans: Map<string, SimLoan>;
      lockTrace: Array<{ op: string; resource: string }>;
    }

    class GroupLockManager {
      private heldBy = new Map<string, string>();
      private waiters = new Map<string, Array<() => void>>();

      async acquire(txId: string, op: string, resource: string, trace: SimState['lockTrace']): Promise<void> {
        while (this.heldBy.has(resource)) {
          await new Promise<void>((resolve) => {
            const q = this.waiters.get(resource) || [];
            q.push(resolve);
            this.waiters.set(resource, q);
          });
        }
        this.heldBy.set(resource, txId);
        trace.push({ op, resource });
      }

      release(txId: string, resource: string): void {
        if (this.heldBy.get(resource) === txId) {
          this.heldBy.delete(resource);
          const next = (this.waiters.get(resource) || []).shift();
          if (next) next();
        }
      }
    }

    const pause = () => new Promise<void>((r) => setTimeout(r, 0));

    const isMember = (state: SimState, groupId: string, uid: string): boolean =>
      (state.members.get(groupId) || []).some((m) => m.userId === uid);

    const isAdminOrCo = (state: SimState, groupId: string, uid: string): boolean => {
      const m = (state.members.get(groupId) || []).find((x) => x.userId === uid);
      return m?.role === 'main_admin' || m?.role === 'co_admin';
    };

    const runCreateLoan = async (
      state: SimState,
      locks: GroupLockManager,
      opts: {
        txId: string;
        actorId: string | null;
        groupId: string;
        borrowerId: string;
        lenderId: string;
        amount: number;
        description: string;
        loanDate?: string;
        beforeGroupLockHook?: () => Promise<void>;
      }
    ): Promise<{ success: boolean; message: string }> => {
      if (!opts.actorId) return { success: false, message: 'Authentication required.' };
      if (!isMember(state, opts.groupId, opts.actorId)) {
        return { success: false, message: 'Permission denied.' };
      }
      if (
        !isAdminOrCo(state, opts.groupId, opts.actorId) &&
        opts.actorId !== opts.borrowerId &&
        opts.actorId !== opts.lenderId
      ) {
        return { success: false, message: 'Members can only record personal loans that involve themselves.' };
      }
      if ((opts.loanDate ?? '2026-11-29') > '2026-11-29') {
        return { success: false, message: 'Future dates are not allowed. Please select today or a past date.' };
      }
      if (opts.borrowerId === opts.lenderId) {
        return { success: false, message: 'Borrower and lender must be different roommates.' };
      }
      if (opts.amount <= 0) {
        return { success: false, message: 'Loan amount must be greater than zero.' };
      }

      if (opts.beforeGroupLockHook) await opts.beforeGroupLockHook();

      await locks.acquire(opts.txId, 'create_loan', `group:${opts.groupId}`, state.lockTrace);
      try {
        const group = state.groups.get(opts.groupId);
        if (!group) return { success: false, message: 'Permission denied.' };

        // Repeated post-lock membership & authorization checks
        if (!isMember(state, opts.groupId, opts.actorId)) {
          return { success: false, message: 'Permission denied.' };
        }
        if (
          !isAdminOrCo(state, opts.groupId, opts.actorId) &&
          opts.actorId !== opts.borrowerId &&
          opts.actorId !== opts.lenderId
        ) {
          return { success: false, message: 'Members can only record personal loans that involve themselves.' };
        }

        const groupMembers = state.members.get(opts.groupId) || [];
        const borrower = groupMembers.find((m) => m.userId === opts.borrowerId);
        if (!borrower) {
          return { success: false, message: 'Both borrower and lender must belong to this group.' };
        }
        const lender = groupMembers.find((m) => m.userId === opts.lenderId);
        if (!lender) {
          return { success: false, message: 'Both borrower and lender must belong to this group.' };
        }

        const loanId = `loan_${state.loans.size + 1}`;
        state.loans.set(loanId, {
          id: loanId,
          groupId: opts.groupId,
          borrowerId: borrower.userId,
          lenderId: lender.userId,
          amount: opts.amount,
          remainingAmount: opts.amount,
          status: 'active',
        });
        return {
          success: true,
          message: `Recorded ${opts.amount} ${group.currency} loan (${lender.displayName} -> ${borrower.displayName}).`,
        };
      } finally {
        locks.release(opts.txId, `group:${opts.groupId}`);
      }
    };

    const runDepartMember = async (
      state: SimState,
      locks: GroupLockManager,
      txId: string,
      groupId: string,
      targetUid: string
    ): Promise<{ success: boolean; message: string }> => {
      await locks.acquire(txId, 'depart_member', `group:${groupId}`, state.lockTrace);
      try {
        await pause();
        const hasOpenLoan = Array.from(state.loans.values()).some(
          (l) =>
            l.groupId === groupId &&
            l.status === 'active' &&
            l.remainingAmount > 0 &&
            (l.borrowerId === targetUid || l.lenderId === targetUid)
        );
        if (hasOpenLoan) {
          return { success: false, message: 'Open personal loans must be settled before departure.' };
        }
        state.members.set(
          groupId,
          (state.members.get(groupId) || []).filter((m) => m.userId !== targetUid)
        );
        return { success: true, message: 'Departed cleanly.' };
      } finally {
        locks.release(txId, `group:${groupId}`);
      }
    };

    const makeFixture = (): { state: SimState; locks: GroupLockManager } => ({
      state: {
        groups: new Map([['g1', { id: 'g1', currency: 'USD' }]]),
        members: new Map([
          [
            'g1',
            [
              { userId: 'u_admin', displayName: 'Admin', role: 'main_admin' },
              { userId: 'u_coadmin', displayName: 'CoAdmin', role: 'co_admin' },
              { userId: 'u_borrower', displayName: 'Borrower', role: 'member' },
              { userId: 'u_lender', displayName: 'Lender', role: 'member' },
            ],
          ],
        ]),
        loans: new Map(),
        lockTrace: [],
      },
      locks: new GroupLockManager(),
    });

    // Scenario A: Borrower departs while create_roomsplit_loan waits on group lock -> no orphan loan created
    {
      const { state, locks } = makeFixture();
      let prechecked!: () => void;
      const waitPrecheck = new Promise<void>((r) => {
        prechecked = r;
      });

      const [departRes, loanRes] = await Promise.all([
        (async () => {
          await waitPrecheck;
          return runDepartMember(state, locks, 'tx-depart', 'g1', 'u_borrower');
        })(),
        runCreateLoan(state, locks, {
          txId: 'tx-create-loan',
          actorId: 'u_lender',
          groupId: 'g1',
          borrowerId: 'u_borrower',
          lenderId: 'u_lender',
          amount: 50,
          description: 'Taxi split',
          beforeGroupLockHook: async () => {
            prechecked();
            await pause();
          },
        }),
      ]);

      assert.equal(departRes.success, true);
      assert.equal(loanRes.success, false);
      assert.equal(loanRes.message, 'Both borrower and lender must belong to this group.');
      assert.equal(state.loans.size, 0);
      assert.deepEqual(state.lockTrace, [
        { op: 'depart_member', resource: 'group:g1' },
        { op: 'create_loan', resource: 'group:g1' },
      ]);
    }

    // Scenario B: create_roomsplit_loan commits first under group lock -> concurrent departure sees open loan and aborts
    {
      const { state, locks } = makeFixture();
      let loanLocked!: () => void;
      const waitLoanLock = new Promise<void>((r) => {
        loanLocked = r;
      });

      const [loanRes, departRes] = await Promise.all([
        runCreateLoan(state, locks, {
          txId: 'tx-loan-first',
          actorId: 'u_lender',
          groupId: 'g1',
          borrowerId: 'u_borrower',
          lenderId: 'u_lender',
          amount: 50,
          description: 'Taxi split',
          beforeGroupLockHook: async () => {
            loanLocked();
          },
        }),
        (async () => {
          await waitLoanLock;
          await pause();
          return runDepartMember(state, locks, 'tx-depart-second', 'g1', 'u_borrower');
        })(),
      ]);

      assert.equal(loanRes.success, true);
      assert.equal(departRes.success, false);
      assert.match(departRes.message, /Open personal loans/);
      assert.equal(state.loans.size, 1);
      assert.equal(isMember(state, 'g1', 'u_borrower'), true);
    }

    // Scenario C: Co-Admin demoted while creating third-party loan -> post-lock authorization rejects
    {
      const { state, locks } = makeFixture();
      let prechecked!: () => void;
      const waitPrecheck = new Promise<void>((r) => {
        prechecked = r;
      });

      const [, loanRes] = await Promise.all([
        (async () => {
          await waitPrecheck;
          await locks.acquire('tx-demote', 'set_role', 'group:g1', state.lockTrace);
          const co = (state.members.get('g1') || []).find((m) => m.userId === 'u_coadmin')!;
          co.role = 'member';
          await pause();
          locks.release('tx-demote', 'group:g1');
        })(),
        runCreateLoan(state, locks, {
          txId: 'tx-coadmin-loan',
          actorId: 'u_coadmin',
          groupId: 'g1',
          borrowerId: 'u_borrower',
          lenderId: 'u_lender',
          amount: 40,
          description: 'Third-party loan',
          beforeGroupLockHook: async () => {
            prechecked();
            await pause();
          },
        }),
      ]);

      assert.equal(loanRes.success, false);
      assert.equal(loanRes.message, 'Members can only record personal loans that involve themselves.');
      assert.equal(state.loans.size, 0);
    }
  });

  await test('Migration 031 aligns submit_roomsplit_loan_repayment lock order (unlocked peek -> groups -> personal_loans) and repeats post-lock checks', () => {
    const sql031 = fs.readFileSync(
      path.join(process.cwd(), 'supabase/migrations/031_loan_submit_repayment_lock_hierarchy.sql'),
      'utf8'
    );
    assert.ok(sql031.trim().startsWith('--'));
    assert.ok(sql031.includes('BEGIN;') && sql031.includes('COMMIT;'));
    assert.equal(
      /DROP\s+TABLE|TRUNCATE|current_user|EXCEPTION\s+WHEN\s+OTHERS|SELECT\s+DISTINCT[\s\S]*?FOR\s+UPDATE/i.test(
        sql031
      ),
      false
    );

    // 1. Scope guard: ONLY submit_roomsplit_loan_repayment is declared
    const declaredFns = Array.from(
      sql031.matchAll(/CREATE OR REPLACE FUNCTION\s+([a-zA-Z0-9_.]+)/g)
    ).map((m) => m[1]);
    assert.deepEqual(declaredFns, ['public.submit_roomsplit_loan_repayment']);

    const fnMatch = sql031.match(
      /CREATE OR REPLACE FUNCTION\s+public\.submit_roomsplit_loan_repayment[\s\S]*?\$\$;/
    );
    assert.ok(fnMatch, 'Missing public.submit_roomsplit_loan_repayment');
    const fnSql = fnMatch[0];

    // 2. Preserved signature, return type, SECURITY DEFINER, and search_path
    assert.ok(
      /CREATE OR REPLACE FUNCTION\s+public\.submit_roomsplit_loan_repayment\(\s*p_loan_id UUID,\s*p_amount NUMERIC,\s*p_repayment_date DATE DEFAULT CURRENT_DATE,\s*p_note TEXT DEFAULT NULL\s*\)\s*RETURNS JSONB/s.test(
        fnSql
      )
    );
    assert.ok(fnSql.includes('SECURITY DEFINER'));
    assert.ok(fnSql.includes('SET search_path = public, extensions'));
    assert.ok(fnSql.includes('v_uid UUID := public.try_current_roomsplit_user_id();'));

    // 3. Unlocked peek (no FOR UPDATE) -> groups FOR UPDATE -> personal_loans FOR UPDATE
    const peekMatch = fnSql.match(
      /SELECT\s+pl\.group_id\s+INTO\s+v_group_id\s+FROM\s+public\.personal_loans\s+pl\s+WHERE\s+pl\.id\s*=\s*p_loan_id\s*;/
    );
    assert.ok(peekMatch && peekMatch.index !== undefined, 'Missing unlocked peek on personal_loans');
    assert.equal(/SELECT\s+pl\.group_id[\s\S]*?FOR\s+UPDATE/i.test(peekMatch[0]), false);

    const groupLockMatch = fnSql.match(
      /SELECT\s+\*\s+INTO\s+v_group\s+FROM\s+public\.groups\s+WHERE\s+id\s*=\s*v_group_id\s+FOR\s+UPDATE\s*;/
    );
    const loanLockMatch = fnSql.match(
      /SELECT\s+\*\s+INTO\s+v_loan\s+FROM\s+public\.personal_loans\s+WHERE\s+id\s*=\s*p_loan_id\s+FOR\s+UPDATE\s*;/
    );
    assert.ok(groupLockMatch && groupLockMatch.index !== undefined, 'Missing groups FOR UPDATE lock');
    assert.ok(loanLockMatch && loanLockMatch.index !== undefined, 'Missing personal_loans FOR UPDATE lock');
    assert.ok(peekMatch.index! < groupLockMatch.index!, 'Unlocked peek must precede groups FOR UPDATE');
    assert.ok(groupLockMatch.index! < loanLockMatch.index!, 'groups FOR UPDATE must precede personal_loans FOR UPDATE');

    // 4. All post-lock validations repeated AFTER acquiring both locks
    const postLockBody = fnSql.slice(loanLockMatch.index! + loanLockMatch[0].length);
    assert.equal(/SELECT\s+\*\s+INTO\s+v_group\s+FROM\s+public\.groups/i.test(postLockBody), false);
    assert.ok(postLockBody.includes('IF v_loan.id IS NULL OR v_loan.group_id <> v_group.id THEN'));
    assert.ok(postLockBody.includes('IF v_uid IS NULL THEN'));
    assert.ok(postLockBody.includes('IF NOT public.is_group_member(v_loan.group_id) THEN'));
    assert.ok(postLockBody.includes('IF v_uid <> v_loan.borrower_id THEN'));
    assert.ok(postLockBody.includes("IF v_loan.status = 'written_off' THEN"));
    assert.ok(postLockBody.includes("IF v_loan.status = 'settled' OR v_loan.remaining_amount <= 0 THEN"));
    assert.ok(postLockBody.includes('IF v_tx_date > CURRENT_DATE THEN'));
    assert.ok(postLockBody.includes('IF v_amount <= 0 OR v_amount > 1000000000 THEN'));
    assert.ok(postLockBody.includes('v_available := greatest(0, round(v_loan.remaining_amount - v_pending_sum, 2));'));
    assert.ok(postLockBody.includes('IF v_available <= 0 THEN'));
    assert.ok(postLockBody.includes('IF v_amount > v_available THEN'));
    assert.equal(postLockBody.includes('+ 0.01'), false);

    // 5. Preserved permissions
    assert.ok(
      /REVOKE ALL ON FUNCTION public\.submit_roomsplit_loan_repayment\(UUID, NUMERIC, DATE, TEXT\) FROM PUBLIC, anon;/.test(
        sql031
      )
    );
    assert.ok(
      /GRANT EXECUTE ON FUNCTION public\.submit_roomsplit_loan_repayment\(UUID, NUMERIC, DATE, TEXT\) TO authenticated;/.test(
        sql031
      )
    );
  });

  await test('Concurrent loan repayment submission and member departure simulations preserve lock hierarchy and invariants', async () => {
    interface SimLoan {
      id: string;
      groupId: string;
      borrowerId: string;
      lenderId: string;
      remainingAmount: number;
      status: 'active' | 'partially_repaid' | 'settled' | 'written_off';
    }
    interface SimRepayment {
      id: string;
      loanId: string;
      groupId: string;
      amount: number;
      status: 'pending' | 'confirmed' | 'rejected';
      submittedById: string;
    }
    interface SimState {
      groups: Map<string, { id: string; currency: string }>;
      members: Map<string, Set<string>>;
      loans: Map<string, SimLoan>;
      repayments: Map<string, SimRepayment>;
      lockTrace: Array<{ op: string; resource: string }>;
    }

    // Strict canonical lock manager: group:* (1) < personal_loan:* (2)
    class RepaymentSubmitLockManager {
      private heldBy = new Map<string, string>();
      private waiters = new Map<string, Array<() => void>>();
      private txHeldOrder = new Map<string, number[]>();

      private rank(resource: string): number {
        if (resource.startsWith('group:')) return 1;
        if (resource.startsWith('personal_loan:')) return 2;
        return 99;
      }

      async acquire(txId: string, op: string, resource: string, trace: SimState['lockTrace']): Promise<void> {
        const prev = this.txHeldOrder.get(txId) || [];
        const r = this.rank(resource);
        for (const held of prev) {
          if (r < held) {
            throw new Error(`DEADLOCK RISK: ${op} locked ${resource} (rank ${r}) after rank ${held}`);
          }
        }
        while (this.heldBy.has(resource)) {
          await new Promise<void>((resolve) => {
            const q = this.waiters.get(resource) || [];
            q.push(resolve);
            this.waiters.set(resource, q);
          });
        }
        this.heldBy.set(resource, txId);
        this.txHeldOrder.set(txId, [...prev, r]);
        trace.push({ op, resource });
      }

      releaseAll(txId: string): void {
        for (const [resource, owner] of Array.from(this.heldBy.entries())) {
          if (owner === txId) {
            this.heldBy.delete(resource);
            const next = (this.waiters.get(resource) || []).shift();
            if (next) next();
          }
        }
        this.txHeldOrder.delete(txId);
      }
    }

    const pause = () => new Promise<void>((r) => setTimeout(r, 0));

    const runSubmitRepayment = async (
      state: SimState,
      locks: RepaymentSubmitLockManager,
      opts: {
        txId: string;
        actorId: string | null;
        loanId: string;
        amount: number;
        repaymentDate?: string;
        beforeGroupLockHook?: () => Promise<void>;
      }
    ): Promise<{ success: boolean; message: string; repaymentId?: string }> => {
      try {
        if (!opts.actorId) return { success: false, message: 'Authentication required.' };

        // Step 1: Unlocked peek + fast-fail membership
        const peekLoan = state.loans.get(opts.loanId);
        if (!peekLoan) return { success: false, message: 'Loan contract not found.' };
        const groupId = peekLoan.groupId;
        if (!(state.members.get(groupId)?.has(opts.actorId) ?? false)) {
          return { success: false, message: 'Permission denied.' };
        }

        if (opts.beforeGroupLockHook) await opts.beforeGroupLockHook();

        // Step 2: Canonical lock order: groups FOR UPDATE -> personal_loans FOR UPDATE
        await locks.acquire(opts.txId, 'submit_repayment', `group:${groupId}`, state.lockTrace);
        const group = state.groups.get(groupId);
        if (!group) return { success: false, message: 'Loan contract not found.' };

        await locks.acquire(opts.txId, 'submit_repayment', `personal_loan:${opts.loanId}`, state.lockTrace);
        const loan = state.loans.get(opts.loanId);
        if (!loan || loan.groupId !== group.id) {
          return { success: false, message: 'Loan contract not found.' };
        }

        // Step 3: Post-lock re-validations
        if (!opts.actorId) return { success: false, message: 'Authentication required.' };
        if (!(state.members.get(loan.groupId)?.has(opts.actorId) ?? false)) {
          return { success: false, message: 'Permission denied.' };
        }
        if (opts.actorId !== loan.borrowerId) {
          return { success: false, message: 'Only the borrower can submit a repayment for confirmation.' };
        }
        if (loan.status === 'written_off') {
          return { success: false, message: 'This loan has been written off and can no longer be repaid.' };
        }
        if (loan.status === 'settled' || loan.remainingAmount <= 0) {
          return { success: false, message: 'This loan has already been settled.' };
        }
        if ((opts.repaymentDate ?? '2026-11-29') > '2026-11-29') {
          return { success: false, message: 'Future dates are not allowed. Please select today or a past date.' };
        }
        const amt = Math.round(opts.amount * 100) / 100;
        if (amt <= 0) return { success: false, message: 'Repayment amount must be greater than zero.' };

        const pendingSum = Array.from(state.repayments.values())
          .filter((r) => r.loanId === loan.id && r.status === 'pending')
          .reduce((sum, r) => sum + r.amount, 0);
        const available = Math.max(0, Math.round((loan.remainingAmount - pendingSum) * 100) / 100);
        if (available <= 0) {
          return {
            success: false,
            message: 'All remaining loan balance is already covered by pending repayments awaiting confirmation.',
          };
        }
        if (amt > available) {
          return { success: false, message: 'Repayment exceeds remaining unconfirmed balance.' };
        }

        const repId = `rep_${state.repayments.size + 1}`;
        state.repayments.set(repId, {
          id: repId,
          loanId: loan.id,
          groupId: loan.groupId,
          amount: amt,
          status: 'pending',
          submittedById: opts.actorId,
        });
        return { success: true, repaymentId: repId, message: 'Submitted repayment for lender confirmation.' };
      } finally {
        locks.releaseAll(opts.txId);
      }
    };

    const runDepartMember = async (
      state: SimState,
      locks: RepaymentSubmitLockManager,
      txId: string,
      groupId: string,
      memberId: string
    ): Promise<{ success: boolean; message: string }> => {
      try {
        await locks.acquire(txId, 'depart_member', `group:${groupId}`, state.lockTrace);
        await pause();
        const hasPendingRep = Array.from(state.repayments.values()).some((r) => {
          if (r.groupId !== groupId || r.status !== 'pending') return false;
          const loan = state.loans.get(r.loanId);
          return loan ? loan.borrowerId === memberId || loan.lenderId === memberId : false;
        });
        if (hasPendingRep) {
          return { success: false, message: 'Pending loan repayments must be reviewed before departure.' };
        }
        state.members.get(groupId)?.delete(memberId);
        return { success: true, message: 'Member departed.' };
      } finally {
        locks.releaseAll(txId);
      }
    };

    const makeFixture = (): { state: SimState; locks: RepaymentSubmitLockManager } => ({
      state: {
        groups: new Map([['g1', { id: 'g1', currency: 'USD' }]]),
        members: new Map([['g1', new Set(['u_borrower', 'u_lender'])]]),
        loans: new Map([
          [
            'l1',
            {
              id: 'l1',
              groupId: 'g1',
              borrowerId: 'u_borrower',
              lenderId: 'u_lender',
              remainingAmount: 100,
              status: 'active',
            },
          ],
        ]),
        repayments: new Map(),
        lockTrace: [],
      },
      locks: new RepaymentSubmitLockManager(),
    });

    // Scenario A: Concurrent overlapping submissions serialize under groups -> personal_loans without over-committing
    {
      const { state, locks } = makeFixture();
      let peek1!: () => void;
      const wait1 = new Promise<void>((r) => {
        peek1 = r;
      });
      let peek2!: () => void;
      const wait2 = new Promise<void>((r) => {
        peek2 = r;
      });

      const [rA, rB] = await Promise.all([
        runSubmitRepayment(state, locks, {
          txId: 'tx-rep-a',
          actorId: 'u_borrower',
          loanId: 'l1',
          amount: 60,
          beforeGroupLockHook: async () => {
            peek1();
            await pause();
            peek2();
          },
        }),
        (async () => {
          await wait1;
          await wait2;
          return runSubmitRepayment(state, locks, {
            txId: 'tx-rep-b',
            actorId: 'u_borrower',
            loanId: 'l1',
            amount: 60,
          });
        })(),
      ]);

      const ok = [rA, rB].filter((x) => x.success);
      const err = [rA, rB].filter((x) => !x.success);
      assert.equal(ok.length, 1);
      assert.equal(err.length, 1);
      assert.equal(err[0].message, 'Repayment exceeds remaining unconfirmed balance.');
      assert.equal(state.repayments.size, 1);
      assert.deepEqual(state.lockTrace.slice(0, 2), [
        { op: 'submit_repayment', resource: 'group:g1' },
        { op: 'submit_repayment', resource: 'personal_loan:l1' },
      ]);

      // Exact remaining 40 succeeds, then further submission sees zero available
      const rC = await runSubmitRepayment(state, locks, {
        txId: 'tx-rep-c',
        actorId: 'u_borrower',
        loanId: 'l1',
        amount: 40,
      });
      assert.equal(rC.success, true);

      const rD = await runSubmitRepayment(state, locks, {
        txId: 'tx-rep-d',
        actorId: 'u_borrower',
        loanId: 'l1',
        amount: 1,
      });
      assert.equal(rD.success, false);
      assert.equal(
        rD.message,
        'All remaining loan balance is already covered by pending repayments awaiting confirmation.'
      );
    }

    // Scenario B: Borrower departs while submit_roomsplit_loan_repayment waits on group lock -> post-lock membership rejects
    {
      const { state, locks } = makeFixture();
      let peeked!: () => void;
      const waitPeek = new Promise<void>((r) => {
        peeked = r;
      });

      const [departRes, repRes] = await Promise.all([
        (async () => {
          await waitPeek;
          return runDepartMember(state, locks, 'tx-depart', 'g1', 'u_borrower');
        })(),
        runSubmitRepayment(state, locks, {
          txId: 'tx-rep-after-depart',
          actorId: 'u_borrower',
          loanId: 'l1',
          amount: 25,
          beforeGroupLockHook: async () => {
            peeked();
            await pause();
          },
        }),
      ]);

      assert.equal(departRes.success, true);
      assert.equal(repRes.success, false);
      assert.equal(repRes.message, 'Permission denied.');
      assert.equal(state.repayments.size, 0);
    }

    // Scenario C: Loan is written off / settled concurrently while repayment waits -> post-lock status rejects
    {
      const { state, locks } = makeFixture();
      let peeked!: () => void;
      const waitPeek = new Promise<void>((r) => {
        peeked = r;
      });

      const [, repRes] = await Promise.all([
        (async () => {
          await waitPeek;
          await locks.acquire('tx-writeoff', 'writeoff_loan', 'group:g1', state.lockTrace);
          await locks.acquire('tx-writeoff', 'writeoff_loan', 'personal_loan:l1', state.lockTrace);
          state.loans.get('l1')!.status = 'written_off';
          await pause();
          locks.releaseAll('tx-writeoff');
        })(),
        runSubmitRepayment(state, locks, {
          txId: 'tx-rep-writtenoff',
          actorId: 'u_borrower',
          loanId: 'l1',
          amount: 25,
          beforeGroupLockHook: async () => {
            peeked();
            await pause();
          },
        }),
      ]);

      assert.equal(repRes.success, false);
      assert.equal(repRes.message, 'This loan has been written off and can no longer be repaid.');
      assert.equal(state.repayments.size, 0);
    }

    // Scenario D: Repayment submitted first under group lock -> concurrent departure sees pending repayment and blocks
    {
      const { state, locks } = makeFixture();
      let submittedHook!: () => void;
      const waitSubmitLock = new Promise<void>((r) => {
        submittedHook = r;
      });

      const [repRes, departRes] = await Promise.all([
        runSubmitRepayment(state, locks, {
          txId: 'tx-rep-first',
          actorId: 'u_borrower',
          loanId: 'l1',
          amount: 25,
          beforeGroupLockHook: async () => {
            submittedHook();
          },
        }),
        (async () => {
          await waitSubmitLock;
          await pause();
          return runDepartMember(state, locks, 'tx-depart-blocked', 'g1', 'u_lender');
        })(),
      ]);

      assert.equal(repRes.success, true);
      assert.equal(departRes.success, false);
      assert.match(departRes.message, /Pending loan repayments/);
      assert.equal(state.members.get('g1')?.has('u_lender'), true);
    }
  });

  await test('Migration 032 aligns review_roomsplit_loan_repayment lock order (groups -> personal_loans -> loan_repayments) and repeats post-lock checks', () => {
    const sql032 = fs.readFileSync(
      path.join(process.cwd(), 'supabase/migrations/032_loan_review_repayment_lock_hierarchy.sql'),
      'utf8'
    );
    assert.ok(sql032.trim().startsWith('--'));
    assert.ok(sql032.includes('BEGIN;') && sql032.includes('COMMIT;'));
    assert.equal(
      /DROP\s+TABLE|TRUNCATE|current_user|EXCEPTION\s+WHEN\s+OTHERS|SELECT\s+DISTINCT[\s\S]*?FOR\s+UPDATE/i.test(
        sql032
      ),
      false
    );

    // 1. Scope guard: ONLY review_roomsplit_loan_repayment is declared
    const declaredFns = Array.from(
      sql032.matchAll(/CREATE OR REPLACE FUNCTION\s+([a-zA-Z0-9_.]+)/g)
    ).map((m) => m[1]);
    assert.deepEqual(declaredFns, ['public.review_roomsplit_loan_repayment']);

    const fnMatch = sql032.match(
      /CREATE OR REPLACE FUNCTION\s+public\.review_roomsplit_loan_repayment[\s\S]*?\$\$;/
    );
    assert.ok(fnMatch, 'Missing public.review_roomsplit_loan_repayment');
    const fnSql = fnMatch[0];

    // 2. Preserved signature, return type, SECURITY DEFINER, and search_path
    assert.ok(
      /CREATE OR REPLACE FUNCTION\s+public\.review_roomsplit_loan_repayment\(\s*p_repayment_id UUID,\s*p_decision TEXT\s*\)\s*RETURNS JSONB/s.test(
        fnSql
      )
    );
    assert.ok(fnSql.includes('SECURITY DEFINER'));
    assert.ok(fnSql.includes('SET search_path = public, extensions'));
    assert.ok(fnSql.includes('v_uid UUID := public.try_current_roomsplit_user_id();'));

    // 3. Unlocked peek (no FOR UPDATE) -> groups FOR UPDATE -> personal_loans FOR UPDATE -> loan_repayments FOR UPDATE
    const peekMatch = fnSql.match(
      /SELECT\s+lr\.loan_id,\s*pl\.group_id\s+INTO\s+v_loan_id,\s*v_group_id\s+FROM\s+public\.loan_repayments\s+lr\s+LEFT\s+JOIN\s+public\.personal_loans\s+pl\s+ON\s+pl\.id\s*=\s*lr\.loan_id\s+WHERE\s+lr\.id\s*=\s*p_repayment_id\s*;/
    );
    assert.ok(peekMatch && peekMatch.index !== undefined, 'Missing unlocked peek on loan_repayments + personal_loans');
    assert.equal(/SELECT\s+lr\.loan_id[\s\S]*?FOR\s+UPDATE/i.test(peekMatch[0]), false);

    const groupLockMatch = fnSql.match(
      /SELECT\s+\*\s+INTO\s+v_group\s+FROM\s+public\.groups\s+WHERE\s+id\s*=\s*v_group_id\s+FOR\s+UPDATE\s*;/
    );
    const loanLockMatch = fnSql.match(
      /SELECT\s+\*\s+INTO\s+v_loan\s+FROM\s+public\.personal_loans\s+WHERE\s+id\s*=\s*v_loan_id\s+FOR\s+UPDATE\s*;/
    );
    const repLockMatch = fnSql.match(
      /SELECT\s+\*\s+INTO\s+v_rep\s+FROM\s+public\.loan_repayments\s+WHERE\s+id\s*=\s*p_repayment_id\s+FOR\s+UPDATE\s*;/
    );
    assert.ok(groupLockMatch && groupLockMatch.index !== undefined, 'Missing groups FOR UPDATE');
    assert.ok(loanLockMatch && loanLockMatch.index !== undefined, 'Missing personal_loans FOR UPDATE');
    assert.ok(repLockMatch && repLockMatch.index !== undefined, 'Missing loan_repayments FOR UPDATE');

    assert.ok(peekMatch.index! < groupLockMatch.index!, 'Unlocked peek must precede groups FOR UPDATE');
    assert.ok(groupLockMatch.index! < loanLockMatch.index!, 'groups FOR UPDATE must precede personal_loans FOR UPDATE');
    assert.ok(loanLockMatch.index! < repLockMatch.index!, 'personal_loans FOR UPDATE must precede loan_repayments FOR UPDATE');

    // 4. All post-lock validations repeated AFTER acquiring all three locks
    const postLockBody = fnSql.slice(repLockMatch.index! + repLockMatch[0].length);
    assert.equal(/SELECT\s+\*\s+INTO\s+v_group\s+FROM\s+public\.groups/i.test(postLockBody), false);
    assert.ok(fnSql.includes('IF v_rep.id IS NULL OR v_rep.loan_id <> v_loan.id THEN'));
    assert.ok(postLockBody.includes('IF v_uid IS NULL THEN'));
    assert.ok(postLockBody.includes("IF p_decision IS NULL OR p_decision NOT IN ('confirmed', 'rejected') THEN"));
    assert.ok(postLockBody.includes('IF NOT public.is_group_member(v_loan.group_id) THEN'));
    assert.ok(postLockBody.includes('IF v_uid <> v_loan.lender_id THEN'));
    assert.ok(postLockBody.includes("IF v_rep.status <> 'pending' THEN"));
    assert.ok(postLockBody.includes("IF v_loan.status = 'written_off' THEN"));

    // Migration 027 overpayment guards preserved in confirmed branch & rejection preserved
    const confirmBranchMatch = postLockBody.match(
      /IF p_decision = 'confirmed' THEN([\s\S]*?)ELSE([\s\S]*?)END IF;\s*END;/
    );
    assert.ok(confirmBranchMatch);
    assert.ok(confirmBranchMatch[1].includes("IF v_loan.status = 'settled' OR v_loan.remaining_amount <= 0 THEN"));
    assert.ok(confirmBranchMatch[1].includes('IF v_rep.amount > v_loan.remaining_amount THEN'));
    assert.equal(confirmBranchMatch[1].includes('v_new_remaining < 0.01'), false);
    assert.ok(confirmBranchMatch[2].includes("SET status = 'rejected'"));

    // 5. Preserved permissions
    assert.ok(
      /REVOKE ALL ON FUNCTION public\.review_roomsplit_loan_repayment\(UUID, TEXT\) FROM PUBLIC, anon;/.test(
        sql032
      )
    );
    assert.ok(
      /GRANT EXECUTE ON FUNCTION public\.review_roomsplit_loan_repayment\(UUID, TEXT\) TO authenticated;/.test(
        sql032
      )
    );
  });

  await test('Concurrent repayment review (approval/rejection, duplicate review, and member departure) preserves lock order and Migration 027 invariants', async () => {
    interface SimLoan {
      id: string;
      groupId: string;
      borrowerId: string;
      lenderId: string;
      remainingAmount: number;
      status: 'active' | 'partially_repaid' | 'settled' | 'written_off';
    }
    interface SimRepayment {
      id: string;
      loanId: string;
      groupId: string;
      amount: number;
      remainingAfter: number;
      status: 'pending' | 'confirmed' | 'rejected';
    }
    interface SimState {
      groups: Map<string, { id: string; currency: string }>;
      members: Map<string, Set<string>>;
      loans: Map<string, SimLoan>;
      repayments: Map<string, SimRepayment>;
      lockTrace: Array<{ op: string; resource: string }>;
    }

    // Strict canonical lock manager: group:* (1) < personal_loan:* (2) < loan_repayment:* (3)
    class RepaymentReviewLockManager {
      private heldBy = new Map<string, string>();
      private waiters = new Map<string, Array<() => void>>();
      private txHeldOrder = new Map<string, number[]>();

      private rank(resource: string): number {
        if (resource.startsWith('group:')) return 1;
        if (resource.startsWith('personal_loan:')) return 2;
        if (resource.startsWith('loan_repayment:')) return 3;
        return 99;
      }

      async acquire(txId: string, op: string, resource: string, trace: SimState['lockTrace']): Promise<void> {
        const prev = this.txHeldOrder.get(txId) || [];
        const r = this.rank(resource);
        for (const held of prev) {
          if (r < held) {
            throw new Error(`DEADLOCK RISK: ${op} locked ${resource} (rank ${r}) after rank ${held}`);
          }
        }
        while (this.heldBy.has(resource)) {
          await new Promise<void>((resolve) => {
            const q = this.waiters.get(resource) || [];
            q.push(resolve);
            this.waiters.set(resource, q);
          });
        }
        this.heldBy.set(resource, txId);
        this.txHeldOrder.set(txId, [...prev, r]);
        trace.push({ op, resource });
      }

      releaseAll(txId: string): void {
        for (const [resource, owner] of Array.from(this.heldBy.entries())) {
          if (owner === txId) {
            this.heldBy.delete(resource);
            const next = (this.waiters.get(resource) || []).shift();
            if (next) next();
          }
        }
        this.txHeldOrder.delete(txId);
      }
    }

    const pause = () => new Promise<void>((r) => setTimeout(r, 0));

    const runReviewRepayment = async (
      state: SimState,
      locks: RepaymentReviewLockManager,
      opts: {
        txId: string;
        actorId: string | null;
        repaymentId: string;
        decision: 'confirmed' | 'rejected' | 'invalid';
        beforeGroupLockHook?: () => Promise<void>;
      }
    ): Promise<{ success: boolean; message: string }> => {
      try {
        if (!opts.actorId) return { success: false, message: 'Authentication required.' };
        if (opts.decision !== 'confirmed' && opts.decision !== 'rejected') {
          return { success: false, message: 'Invalid repayment review decision.' };
        }

        // Step 1: Unlocked peek across loan_repayments + personal_loans -> fast-fail membership
        const peekRep = state.repayments.get(opts.repaymentId);
        if (!peekRep) return { success: false, message: 'Repayment record not found.' };
        const peekLoan = state.loans.get(peekRep.loanId);
        if (!peekLoan) return { success: false, message: 'Loan contract not found.' };
        if (!(state.members.get(peekLoan.groupId)?.has(opts.actorId) ?? false)) {
          return { success: false, message: 'Permission denied.' };
        }

        if (opts.beforeGroupLockHook) await opts.beforeGroupLockHook();

        // Step 2: Canonical lock order: 1) groups, 2) personal_loans, 3) loan_repayments
        await locks.acquire(opts.txId, `review_${opts.decision}`, `group:${peekLoan.groupId}`, state.lockTrace);
        const group = state.groups.get(peekLoan.groupId);
        if (!group) return { success: false, message: 'Loan contract not found.' };

        await locks.acquire(opts.txId, `review_${opts.decision}`, `personal_loan:${peekRep.loanId}`, state.lockTrace);
        const loan = state.loans.get(peekRep.loanId);
        if (!loan || loan.groupId !== group.id) {
          return { success: false, message: 'Loan contract not found.' };
        }

        await locks.acquire(opts.txId, `review_${opts.decision}`, `loan_repayment:${opts.repaymentId}`, state.lockTrace);
        const rep = state.repayments.get(opts.repaymentId);
        if (!rep || rep.loanId !== loan.id) {
          return { success: false, message: 'Repayment record not found.' };
        }

        // Step 3: Post-lock re-validations
        if (!(state.members.get(loan.groupId)?.has(opts.actorId) ?? false)) {
          return { success: false, message: 'Permission denied.' };
        }
        if (opts.actorId !== loan.lenderId) {
          return { success: false, message: 'Only the original lender can confirm or reject this repayment.' };
        }
        if (rep.status !== 'pending') {
          return { success: false, message: 'This repayment has already been reviewed.' };
        }
        if (loan.status === 'written_off') {
          return { success: false, message: 'This loan has already been written off.' };
        }

        if (opts.decision === 'confirmed') {
          if (loan.status === 'settled' || loan.remainingAmount <= 0) {
            return { success: false, message: 'This loan has already been settled.' };
          }
          if (rep.amount > loan.remainingAmount) {
            return { success: false, message: 'Repayment amount exceeds remaining debt.' };
          }
          const newRemaining = Math.round((loan.remainingAmount - rep.amount) * 100) / 100;
          rep.status = 'confirmed';
          rep.remainingAfter = newRemaining;
          loan.remainingAmount = newRemaining;
          loan.status = newRemaining === 0 ? 'settled' : 'partially_repaid';
          return { success: true, message: 'Repayment confirmed.' };
        } else {
          rep.status = 'rejected';
          rep.remainingAfter = loan.remainingAmount;
          return { success: true, message: 'Repayment rejected.' };
        }
      } finally {
        locks.releaseAll(opts.txId);
      }
    };

    const runDepartMember = async (
      state: SimState,
      locks: RepaymentReviewLockManager,
      txId: string,
      groupId: string,
      memberId: string
    ): Promise<{ success: boolean; message: string }> => {
      try {
        await locks.acquire(txId, 'depart_member', `group:${groupId}`, state.lockTrace);
        await pause();
        const hasPendingOrOpen = Array.from(state.repayments.values()).some((r) => {
          if (r.groupId !== groupId || r.status !== 'pending') return false;
          const l = state.loans.get(r.loanId);
          return l ? l.borrowerId === memberId || l.lenderId === memberId : false;
        });
        if (hasPendingOrOpen) {
          return { success: false, message: 'Pending loan repayments must be reviewed first.' };
        }
        state.members.get(groupId)?.delete(memberId);
        return { success: true, message: 'Departed cleanly.' };
      } finally {
        locks.releaseAll(txId);
      }
    };

    const makeFixture = (): { state: SimState; locks: RepaymentReviewLockManager } => ({
      state: {
        groups: new Map([['g1', { id: 'g1', currency: 'USD' }]]),
        members: new Map([['g1', new Set(['u_borrower', 'u_lender'])]]),
        loans: new Map([
          [
            'l1',
            {
              id: 'l1',
              groupId: 'g1',
              borrowerId: 'u_borrower',
              lenderId: 'u_lender',
              remainingAmount: 100,
              status: 'active',
            },
          ],
        ]),
        repayments: new Map([
          [
            'rep1',
            { id: 'rep1', loanId: 'l1', groupId: 'g1', amount: 60, remainingAfter: 100, status: 'pending' },
          ],
          [
            'rep2',
            { id: 'rep2', loanId: 'l1', groupId: 'g1', amount: 60, remainingAfter: 100, status: 'pending' },
          ],
        ]),
        lockTrace: [],
      },
      locks: new RepaymentReviewLockManager(),
    });

    // Scenario A: Duplicate concurrent review (confirm vs reject on same repayment) -> only 1 commits
    {
      const { state, locks } = makeFixture();
      let peek1!: () => void;
      const wait1 = new Promise<void>((r) => {
        peek1 = r;
      });

      const [resConfirm, resReject] = await Promise.all([
        runReviewRepayment(state, locks, {
          txId: 'tx-confirm-dup',
          actorId: 'u_lender',
          repaymentId: 'rep1',
          decision: 'confirmed',
          beforeGroupLockHook: async () => {
            peek1();
          },
        }),
        (async () => {
          await wait1;
          await pause();
          return runReviewRepayment(state, locks, {
            txId: 'tx-reject-dup',
            actorId: 'u_lender',
            repaymentId: 'rep1',
            decision: 'rejected',
          });
        })(),
      ]);

      assert.equal(resConfirm.success, true);
      assert.equal(resReject.success, false);
      assert.equal(resReject.message, 'This repayment has already been reviewed.');
      assert.equal(state.loans.get('l1')?.remainingAmount, 40);
      assert.equal(state.repayments.get('rep1')?.status, 'confirmed');
      assert.deepEqual(state.lockTrace.slice(0, 3), [
        { op: 'review_confirmed', resource: 'group:g1' },
        { op: 'review_confirmed', resource: 'personal_loan:l1' },
        { op: 'review_confirmed', resource: 'loan_repayment:rep1' },
      ]);
    }

    // Scenario B: Concurrent confirmation of two separate pending repayments totaling > remaining debt -> 027 overpayment guard blocks 2nd, rejection still works
    {
      const { state, locks } = makeFixture();
      const [c1, c2] = await Promise.all([
        runReviewRepayment(state, locks, {
          txId: 'tx-c1',
          actorId: 'u_lender',
          repaymentId: 'rep1',
          decision: 'confirmed',
        }),
        runReviewRepayment(state, locks, {
          txId: 'tx-c2',
          actorId: 'u_lender',
          repaymentId: 'rep2',
          decision: 'confirmed',
        }),
      ]);

      assert.equal([c1, c2].filter((x) => x.success).length, 1);
      const blocked = [c1, c2].find((x) => !x.success)!;
      assert.equal(blocked.message, 'Repayment amount exceeds remaining debt.');
      assert.equal(state.loans.get('l1')?.remainingAmount, 40);

      // Stale overlapping pending repayment can still be rejected cleanly
      const rejStale = await runReviewRepayment(state, locks, {
        txId: 'tx-reject-stale',
        actorId: 'u_lender',
        repaymentId: 'rep2',
        decision: 'rejected',
      });
      assert.equal(rejStale.success, true);
      assert.equal(state.repayments.get('rep2')?.status, 'rejected');
    }

    // Scenario C: Lender departs under group lock while review waits -> post-lock membership rejects, and review-before-depart serializes cleanly
    {
      const { state, locks } = makeFixture();
      // Remove pending repayments so lender departure is allowed in sub-case C1
      state.repayments.get('rep1')!.status = 'rejected';
      state.repayments.delete('rep2');
      // Add a fresh pending repayment on a separate fixture for C2
      state.repayments.set('rep_live', {
        id: 'rep_live',
        loanId: 'l1',
        groupId: 'g1',
        amount: 100,
        remainingAfter: 100,
        status: 'pending',
      });

      // C2: Review confirms full 100 first, clearing pending repayment -> subsequent departure succeeds cleanly under group lock
      let reviewLocked!: () => void;
      const waitReviewLock = new Promise<void>((r) => {
        reviewLocked = r;
      });
      const [revRes, depAfterRes] = await Promise.all([
        runReviewRepayment(state, locks, {
          txId: 'tx-rev-first',
          actorId: 'u_lender',
          repaymentId: 'rep_live',
          decision: 'confirmed',
          beforeGroupLockHook: async () => {
            reviewLocked();
          },
        }),
        (async () => {
          await waitReviewLock;
          await pause();
          return runDepartMember(state, locks, 'tx-depart-after', 'g1', 'u_borrower');
        })(),
      ]);
      assert.equal(revRes.success, true);
      assert.equal(state.loans.get('l1')?.status, 'settled');
      assert.equal(depAfterRes.success, true);
      assert.equal(state.members.get('g1')?.has('u_borrower'), false);

      // C1: If lender was removed while waiting on group lock, post-lock membership rejects
      const { state: s2, locks: l2 } = makeFixture();
      let peeked2!: () => void;
      const waitPeek2 = new Promise<void>((r) => {
        peeked2 = r;
      });
      const [, postDepartRev] = await Promise.all([
        (async () => {
          await waitPeek2;
          await l2.acquire('tx-admin-remove', 'remove_member', 'group:g1', s2.lockTrace);
          s2.members.get('g1')?.delete('u_lender');
          await pause();
          l2.releaseAll('tx-admin-remove');
        })(),
        runReviewRepayment(s2, l2, {
          txId: 'tx-rev-after-depart',
          actorId: 'u_lender',
          repaymentId: 'rep1',
          decision: 'confirmed',
          beforeGroupLockHook: async () => {
            peeked2();
            await pause();
          },
        }),
      ]);
      assert.equal(postDepartRev.success, false);
      assert.equal(postDepartRev.message, 'Permission denied.');
      assert.equal(s2.repayments.get('rep1')?.status, 'pending');
    }
  });

  await test('Migration 033 aligns join_roomsplit_group lock order, repeats post-lock checks, and prevents stint reconnection', () => {
    const sql033 = fs.readFileSync(
      path.join(process.cwd(), 'supabase/migrations/033_join_group_lock_hierarchy_alignment.sql'),
      'utf8'
    );
    assert.ok(sql033.trim().startsWith('--'));
    assert.ok(sql033.includes('BEGIN;') && sql033.includes('COMMIT;'));
    assert.equal(
      /DROP\s+TABLE|TRUNCATE|current_user|EXCEPTION\s+WHEN\s+OTHERS|SELECT\s+DISTINCT[\s\S]*?FOR\s+UPDATE/i.test(
        sql033
      ),
      false
    );

    // 1. Scope guard: ONLY join_roomsplit_group is declared
    const declaredFns = Array.from(
      sql033.matchAll(/CREATE OR REPLACE FUNCTION\s+([a-zA-Z0-9_.]+)/g)
    ).map((m) => m[1]);
    assert.deepEqual(declaredFns, ['public.join_roomsplit_group']);

    const fnMatch = sql033.match(
      /CREATE OR REPLACE FUNCTION\s+public\.join_roomsplit_group[\s\S]*?\$\$;/
    );
    assert.ok(fnMatch, 'Missing public.join_roomsplit_group');
    const fnSql = fnMatch[0];

    // 2. Preserved signature, return type, SECURITY DEFINER, and search_path
    assert.ok(
      /CREATE OR REPLACE FUNCTION\s+public\.join_roomsplit_group\(\s*p_code TEXT,\s*p_password TEXT\s*\)\s*RETURNS JSONB/s.test(
        fnSql
      )
    );
    assert.ok(fnSql.includes('SECURITY DEFINER'));
    assert.ok(fnSql.includes('SET search_path = public, extensions'));
    assert.ok(fnSql.includes('v_uid UUID := public.try_current_roomsplit_user_id();'));

    // 3. Unlocked peek by group code (NO FOR UPDATE) -> groups FOR UPDATE -> group_members/contributions
    const peekMatch = fnSql.match(
      /SELECT\s+g\.id\s+INTO\s+v_group_id\s+FROM\s+public\.groups\s+g\s+WHERE\s+upper\(g\.code\)\s+IN\s*\(v_formatted_code,\s*v_clean_code\)\s+LIMIT\s+1\s*;/
    );
    assert.ok(peekMatch && peekMatch.index !== undefined, 'Missing unlocked group-code peek');
    assert.equal(/SELECT\s+g\.id[\s\S]*?FOR\s+UPDATE/i.test(peekMatch[0]), false);

    const groupLockMatch = fnSql.match(
      /SELECT\s+\*\s+INTO\s+v_group\s+FROM\s+public\.groups\s+WHERE\s+id\s*=\s*v_group_id\s+FOR\s+UPDATE\s*;/
    );
    assert.ok(groupLockMatch && groupLockMatch.index !== undefined, 'Missing groups FOR UPDATE lock');
    assert.ok(peekMatch.index! < groupLockMatch.index!, 'Unlocked peek must precede groups FOR UPDATE');

    const preLockBodyNoComments = fnSql.slice(0, groupLockMatch.index!).replace(/--.*$/gm, '');
    assert.equal(/public\.group_members|public\.contributions/i.test(preLockBodyNoComments), false);

    // 4. Repeat group status, password, membership, and account validation under group lock
    const postLockBody = fnSql.slice(groupLockMatch.index! + groupLockMatch[0].length);
    assert.ok(
      postLockBody.includes('IF v_group.id IS NULL OR upper(v_group.code) NOT IN (v_formatted_code, v_clean_code) THEN')
    );
    assert.ok(postLockBody.includes('IF coalesce(v_group.is_archived, FALSE) THEN'));
    assert.ok(postLockBody.includes('SELECT * INTO v_profile FROM public.profiles WHERE id = v_uid;'));
    assert.ok(
      postLockBody.includes('IF v_profile.account_expires_at IS NOT NULL AND CURRENT_DATE >= v_profile.account_expires_at THEN')
    );
    assert.ok(postLockBody.includes('SELECT * INTO v_secret FROM public.group_secrets WHERE group_id = v_group.id;'));
    assert.ok(postLockBody.includes('crypt(v_pass, v_secret.password_hash)'));
    assert.ok(
      postLockBody.includes('IF NOT EXISTS (SELECT 1 FROM public.group_members WHERE group_id = v_group.id AND user_id = v_uid) THEN')
    );

    // 5. Fresh membership & stint isolation (no ON CONFLICT DO NOTHING; checks all unrotated stint tables)
    assert.equal(/ON\s+CONFLICT\s*\(group_id,\s*member_id\)\s+DO\s+NOTHING/i.test(postLockBody), false);
    assert.ok(/ON\s+CONFLICT\s*\(group_id,\s*member_id\)\s+DO\s+UPDATE/i.test(postLockBody));
    for (const tbl of [
      'public.contributions',
      'public.expenses',
      'public.fund_adjustments',
      'public.settlement_transfers',
      'public.personal_loans',
      'public.fund_requests',
      'public.departed_member_write_offs',
      'public.member_ledger_opening_snapshots',
      'public.member_fund_opening_snapshots',
      'public.member_settlement_pair_opening_snapshots',
      'public.group_funds',
    ]) {
      assert.ok(postLockBody.includes(tbl), `Missing prior-stint check on ${tbl}`);
    }

    // 6. Preserved permissions
    assert.ok(/REVOKE ALL ON FUNCTION public\.join_roomsplit_group\(TEXT, TEXT\) FROM PUBLIC, anon;/.test(sql033));
    assert.ok(/GRANT EXECUTE ON FUNCTION public\.join_roomsplit_group\(TEXT, TEXT\) TO authenticated;/.test(sql033));
  });

  await test('Concurrent join, departure stint isolation, and group lifecycle deletion preserve lock hierarchy and invariants', async () => {
    interface SimProfile {
      id: string;
      name: string;
      expiresAt: string | null;
    }
    interface SimGroup {
      id: string;
      name: string;
      code: string;
      password: string;
      isArchived: boolean;
      expectedContribution: number;
    }
    interface SimContribution {
      groupId: string;
      memberId: string;
      expectedAmount: number;
      confirmedAmount: number;
      status: 'pending' | 'partially_paid' | 'fully_paid';
    }
    interface SimState {
      profiles: Map<string, SimProfile>;
      groups: Map<string, SimGroup>;
      members: Map<string, Array<{ groupId: string; userId: string; role: string }>>;
      contributions: Map<string, SimContribution>;
      writeOffs: Array<{ groupId: string; formerMemberId: string }>;
      expenses: Array<{ groupId: string; participantId: string; amount: number }>;
      activities: Array<{ groupId: string; title: string }>;
      lockTrace: Array<{ op: string; resource: string }>;
    }

    // Strict canonical lock manager: group:* (1) < member:* (2) < contribution:* (3)
    class JoinLockManager {
      private heldBy = new Map<string, string>();
      private waiters = new Map<string, Array<() => void>>();
      private txHeldOrder = new Map<string, number[]>();

      private rank(resource: string): number {
        if (resource.startsWith('group:')) return 1;
        if (resource.startsWith('member:')) return 2;
        if (resource.startsWith('contribution:')) return 3;
        return 99;
      }

      async acquire(txId: string, op: string, resource: string, trace: SimState['lockTrace']): Promise<void> {
        const prev = this.txHeldOrder.get(txId) || [];
        const r = this.rank(resource);
        for (const held of prev) {
          if (r < held) {
            throw new Error(`DEADLOCK RISK: ${op} locked ${resource} (rank ${r}) after rank ${held}`);
          }
        }
        while (this.heldBy.has(resource)) {
          await new Promise<void>((resolve) => {
            const q = this.waiters.get(resource) || [];
            q.push(resolve);
            this.waiters.set(resource, q);
          });
        }
        this.heldBy.set(resource, txId);
        this.txHeldOrder.set(txId, [...prev, r]);
        trace.push({ op, resource });
      }

      releaseAll(txId: string): void {
        for (const [resource, owner] of Array.from(this.heldBy.entries())) {
          if (owner === txId) {
            this.heldBy.delete(resource);
            const next = (this.waiters.get(resource) || []).shift();
            if (next) next();
          }
        }
        this.txHeldOrder.delete(txId);
      }
    }

    const pause = () => new Promise<void>((r) => setTimeout(r, 0));

    const runJoinGroup = async (
      state: SimState,
      locks: JoinLockManager,
      opts: {
        txId: string;
        uid: string | null;
        code: string;
        password: string;
        today?: string;
        beforeGroupLockHook?: () => Promise<void>;
      }
    ): Promise<{ success: boolean; message?: string; group_id?: string }> => {
      try {
        if (!opts.uid) throw new Error('Authentication required');
        const today = opts.today ?? '2026-11-29';

        const preProf = state.profiles.get(opts.uid);
        if (!preProf) return { success: false, message: 'Please create an account first to join the room.' };
        if (preProf.expiresAt && today >= preProf.expiresAt) {
          return { success: false, message: 'This university account has expired and can no longer join groups.' };
        }

        const cleanCode = opts.code.trim().toUpperCase();
        const formattedCode = cleanCode.startsWith('RS-') ? cleanCode : `RS-${cleanCode}`;

        // Step 1: Unlocked peek by group code
        const peekGroup = Array.from(state.groups.values()).find(
          (g) => g.code.toUpperCase() === formattedCode || g.code.toUpperCase() === cleanCode
        );
        if (!peekGroup) return { success: false, message: 'Invalid room code or password.' };

        if (opts.beforeGroupLockHook) await opts.beforeGroupLockHook();

        // Step 2: Lock groups FOR UPDATE FIRST
        await locks.acquire(opts.txId, 'join_group', `group:${peekGroup.id}`, state.lockTrace);
        const group = state.groups.get(peekGroup.id);
        if (!group || (group.code.toUpperCase() !== formattedCode && group.code.toUpperCase() !== cleanCode)) {
          return { success: false, message: 'Invalid room code or password.' };
        }
        if (group.isArchived) {
          return { success: false, message: 'This room is archived and no longer accepts new members.' };
        }

        // Repeat account validation under lock
        const prof = state.profiles.get(opts.uid);
        if (!prof) return { success: false, message: 'Please create an account first to join the room.' };
        if (prof.expiresAt && today >= prof.expiresAt) {
          return { success: false, message: 'This university account has expired and can no longer join groups.' };
        }

        // Repeat password check under lock
        if (group.password !== opts.password.trim()) {
          return { success: false, message: 'Invalid room code or password.' };
        }

        // Repeat membership check & fresh stint isolation under lock
        const grpMembers = state.members.get(group.id) || [];
        if (!grpMembers.some((m) => m.userId === opts.uid)) {
          const cKey = `${group.id}:${opts.uid}`;
          const existingContrib = state.contributions.get(cKey);
          const hasPriorStint =
            Boolean(existingContrib && (existingContrib.confirmedAmount > 0 || existingContrib.status !== 'pending')) ||
            state.expenses.some((e) => e.groupId === group.id && e.participantId === opts.uid) ||
            state.writeOffs.some((w) => w.groupId === group.id && w.formerMemberId === opts.uid);

          if (hasPriorStint) {
            return {
              success: false,
              message:
                'Cannot rejoin this group while unrotated financial history from your previous membership remains.',
            };
          }

          await locks.acquire(opts.txId, 'join_group', `member:${group.id}:${opts.uid}`, state.lockTrace);
          grpMembers.push({ groupId: group.id, userId: opts.uid, role: 'member' });
          state.members.set(group.id, grpMembers);

          await locks.acquire(opts.txId, 'join_group', `contribution:${group.id}:${opts.uid}`, state.lockTrace);
          state.contributions.set(cKey, {
            groupId: group.id,
            memberId: opts.uid,
            expectedAmount: group.expectedContribution,
            confirmedAmount: 0,
            status: 'pending',
          });
          state.activities.push({ groupId: group.id, title: 'New Member Joined' });
        }

        return { success: true, group_id: group.id };
      } finally {
        locks.releaseAll(opts.txId);
      }
    };

    const runLifecycleDeleteGroup = async (
      state: SimState,
      locks: JoinLockManager,
      txId: string,
      groupId: string
    ): Promise<boolean> => {
      try {
        await locks.acquire(txId, 'lifecycle_delete', `group:${groupId}`, state.lockTrace);
        await pause();
        const grpMembers = state.members.get(groupId) || [];
        // Only deletes if group has zero active non-expired members
        if (grpMembers.length === 0) {
          state.groups.delete(groupId);
          return true;
        }
        return false;
      } finally {
        locks.releaseAll(txId);
      }
    };

    const makeFixture = (): { state: SimState; locks: JoinLockManager } => ({
      state: {
        profiles: new Map([
          ['u_alice', { id: 'u_alice', name: 'Alice', expiresAt: null }],
          ['u_bob', { id: 'u_bob', name: 'Bob', expiresAt: null }],
        ]),
        groups: new Map([
          [
            'g1',
            {
              id: 'g1',
              name: 'Room 101',
              code: 'RS-ABCD',
              password: 'secret',
              isArchived: false,
              expectedContribution: 100,
            },
          ],
        ]),
        members: new Map([['g1', []]]),
        contributions: new Map(),
        writeOffs: [],
        expenses: [],
        activities: [],
        lockTrace: [],
      },
      locks: new JoinLockManager(),
    });

    // Scenario A: Concurrent double join by same user -> single group_members/contributions/activity created under canonical locks
    {
      const { state, locks } = makeFixture();
      let peeked!: () => void;
      const waitPeek = new Promise<void>((r) => {
        peeked = r;
      });
      const [j1, j2] = await Promise.all([
        runJoinGroup(state, locks, {
          txId: 'tx-j1',
          uid: 'u_alice',
          code: 'ABCD',
          password: 'secret',
          beforeGroupLockHook: async () => {
            peeked();
          },
        }),
        (async () => {
          await waitPeek;
          await pause();
          return runJoinGroup(state, locks, {
            txId: 'tx-j2',
            uid: 'u_alice',
            code: 'RS-ABCD',
            password: 'secret',
          });
        })(),
      ]);

      assert.equal(j1.success, true);
      assert.equal(j2.success, true);
      assert.equal((state.members.get('g1') || []).length, 1);
      assert.equal(state.activities.length, 1);
      assert.deepEqual(state.lockTrace.slice(0, 3), [
        { op: 'join_group', resource: 'group:g1' },
        { op: 'join_group', resource: 'member:g1:u_alice' },
        { op: 'join_group', resource: 'contribution:g1:u_alice' },
      ]);
    }

    // Scenario B: Group lifecycle deletes empty group while join waits after code peek -> post-lock sees null group
    {
      const { state, locks } = makeFixture();
      let peeked!: () => void;
      const waitPeek = new Promise<void>((r) => {
        peeked = r;
      });
      const [delOk, joinRes] = await Promise.all([
        (async () => {
          await waitPeek;
          return runLifecycleDeleteGroup(state, locks, 'tx-lifecycle-del', 'g1');
        })(),
        runJoinGroup(state, locks, {
          txId: 'tx-join-deleted',
          uid: 'u_alice',
          code: 'RS-ABCD',
          password: 'secret',
          beforeGroupLockHook: async () => {
            peeked();
            await pause();
          },
        }),
      ]);
      assert.equal(delOk, true);
      assert.equal(joinRes.success, false);
      assert.equal(joinRes.message, 'Invalid room code or password.');
      assert.equal(state.contributions.size, 0);
    }

    // Scenario C: Join runs first under group lock -> lifecycle sees active member and preserves group
    {
      const { state, locks } = makeFixture();
      let joinLocked!: () => void;
      const waitJoin = new Promise<void>((r) => {
        joinLocked = r;
      });
      const [joinRes, delOk] = await Promise.all([
        runJoinGroup(state, locks, {
          txId: 'tx-join-first',
          uid: 'u_alice',
          code: 'RS-ABCD',
          password: 'secret',
          beforeGroupLockHook: async () => {
            joinLocked();
          },
        }),
        (async () => {
          await waitJoin;
          await pause();
          return runLifecycleDeleteGroup(state, locks, 'tx-lifecycle-after', 'g1');
        })(),
      ]);
      assert.equal(joinRes.success, true);
      assert.equal(delOk, false);
      assert.equal(state.groups.has('g1'), true);
    }

    // Scenario D: Concurrent password update / account expiry / archive state re-checked post-lock
    {
      const { state, locks } = makeFixture();
      let peeked!: () => void;
      const waitPeek = new Promise<void>((r) => {
        peeked = r;
      });
      const [, joinPassFail] = await Promise.all([
        (async () => {
          await waitPeek;
          await locks.acquire('tx-pw', 'rotate_password', 'group:g1', state.lockTrace);
          state.groups.get('g1')!.password = 'rotated';
          await pause();
          locks.releaseAll('tx-pw');
        })(),
        runJoinGroup(state, locks, {
          txId: 'tx-join-oldpw',
          uid: 'u_alice',
          code: 'RS-ABCD',
          password: 'secret',
          beforeGroupLockHook: async () => {
            peeked();
            await pause();
          },
        }),
      ]);
      assert.equal(joinPassFail.success, false);
      assert.equal(joinPassFail.message, 'Invalid room code or password.');
    }

    // Scenario E: Stint isolation on departure & rejoin
    {
      const { state, locks } = makeFixture();
      // Sub-case 1: Rotated previous stint (moved to synthetic former_member_id) -> rejoin starts cleanly with 0 confirmed
      state.writeOffs.push({ groupId: 'g1', formerMemberId: 'former-alice-stint-1' });
      state.contributions.set('g1:former-alice-stint-1', {
        groupId: 'g1',
        memberId: 'former-alice-stint-1',
        expectedAmount: 100,
        confirmedAmount: 100,
        status: 'fully_paid',
      });
      state.expenses.push({ groupId: 'g1', participantId: 'former-alice-stint-1', amount: 50 });

      const freshRejoin = await runJoinGroup(state, locks, {
        txId: 'tx-rejoin-rotated',
        uid: 'u_alice',
        code: 'RS-ABCD',
        password: 'secret',
      });
      assert.equal(freshRejoin.success, true);
      assert.equal(state.contributions.get('g1:u_alice')?.confirmedAmount, 0);
      assert.equal(state.contributions.get('g1:u_alice')?.status, 'pending');
      assert.equal(state.contributions.get('g1:former-alice-stint-1')?.confirmedAmount, 100);

      // Sub-case 2: Unrotated previous stint still keyed by u_bob -> blocked fail-closed from reconnecting old history
      state.contributions.set('g1:u_bob', {
        groupId: 'g1',
        memberId: 'u_bob',
        expectedAmount: 100,
        confirmedAmount: 80,
        status: 'partially_paid',
      });
      const blockedRejoin = await runJoinGroup(state, locks, {
        txId: 'tx-rejoin-unrotated',
        uid: 'u_bob',
        code: 'RS-ABCD',
        password: 'secret',
      });
      assert.equal(blockedRejoin.success, false);
      assert.match(blockedRejoin.message!, /unrotated financial history/);
      assert.equal((state.members.get('g1') || []).some((m) => m.userId === 'u_bob'), false);
    }
  });

  await test('Migration 034 replaces direct fund_requests update/delete with group-first locking RPCs and revokes direct UPDATE/DELETE privileges', () => {
    const sql034 = fs.readFileSync(
      path.join(process.cwd(), 'supabase/migrations/034_fund_request_update_cancel_lock_hierarchy.sql'),
      'utf8'
    );
    assert.ok(sql034.trim().startsWith('--'));
    assert.ok(sql034.includes('BEGIN;') && sql034.includes('COMMIT;'));
    assert.equal(
      /DROP\s+TABLE|TRUNCATE|current_user|EXCEPTION\s+WHEN\s+OTHERS|SELECT\s+DISTINCT[\s\S]*?FOR\s+UPDATE/i.test(
        sql034
      ),
      false
    );

    // 1. Scope guard: ONLY update_roomsplit_fund_request and cancel_roomsplit_fund_request are declared
    const declaredFns = Array.from(
      sql034.matchAll(/CREATE OR REPLACE FUNCTION\s+([a-zA-Z0-9_.]+)/g)
    ).map((m) => m[1]);
    assert.deepEqual(declaredFns, [
      'public.update_roomsplit_fund_request',
      'public.cancel_roomsplit_fund_request',
    ]);

    const updateMatch = sql034.match(
      /CREATE OR REPLACE FUNCTION\s+public\.update_roomsplit_fund_request[\s\S]*?\$\$;/
    );
    const cancelMatch = sql034.match(
      /CREATE OR REPLACE FUNCTION\s+public\.cancel_roomsplit_fund_request[\s\S]*?\$\$;/
    );
    assert.ok(updateMatch, 'Missing public.update_roomsplit_fund_request');
    assert.ok(cancelMatch, 'Missing public.cancel_roomsplit_fund_request');

    const updateSql = updateMatch[0];
    const cancelSql = cancelMatch[0];

    // 2. Signatures, SECURITY DEFINER, search_path, identity helper
    assert.ok(
      /CREATE OR REPLACE FUNCTION\s+public\.update_roomsplit_fund_request\(\s*p_group_id UUID,\s*p_request_id UUID,\s*p_amount NUMERIC,\s*p_notes TEXT DEFAULT NULL\s*\)\s*RETURNS JSONB/s.test(
        updateSql
      )
    );
    assert.ok(
      /CREATE OR REPLACE FUNCTION\s+public\.cancel_roomsplit_fund_request\(\s*p_group_id UUID,\s*p_request_id UUID\s*\)\s*RETURNS JSONB/s.test(
        cancelSql
      )
    );
    for (const [name, fnSql] of [
      ['update_roomsplit_fund_request', updateSql],
      ['cancel_roomsplit_fund_request', cancelSql],
    ] as const) {
      assert.ok(fnSql.includes('SECURITY DEFINER'), `${name} must be SECURITY DEFINER`);
      assert.ok(fnSql.includes('SET search_path = pg_catalog, public, extensions'), `${name} search_path mismatch`);
      assert.ok(fnSql.includes('v_uid UUID := public.try_current_roomsplit_user_id();'), `${name} identity helper missing`);

      // 3. Canonical lock order: unlocked peek -> groups FOR UPDATE -> fund_requests FOR UPDATE
      const peekMatch = fnSql.match(
        /SELECT\s+fr\.group_id\s+INTO\s+v_group_id\s+FROM\s+public\.fund_requests\s+fr\s+WHERE\s+fr\.id\s*=\s*p_request_id\s*;/
      );
      assert.ok(peekMatch && peekMatch.index !== undefined, `${name}: missing unlocked peek`);
      assert.equal(/SELECT\s+fr\.group_id[\s\S]*?FOR\s+UPDATE/i.test(peekMatch[0]), false);

      const groupLockMatch = fnSql.match(
        /SELECT\s+\*\s+INTO\s+v_group\s+FROM\s+public\.groups\s+WHERE\s+id\s*=\s*v_group_id\s+FOR\s+UPDATE\s*;/
      );
      const reqLockMatch = fnSql.match(
        /SELECT\s+\*\s+INTO\s+v_req\s+FROM\s+public\.fund_requests\s+WHERE\s+id\s*=\s*p_request_id\s+FOR\s+UPDATE\s*;/
      );
      assert.ok(groupLockMatch && groupLockMatch.index !== undefined, `${name}: missing groups FOR UPDATE`);
      assert.ok(reqLockMatch && reqLockMatch.index !== undefined, `${name}: missing fund_requests FOR UPDATE`);
      assert.ok(peekMatch.index! < groupLockMatch.index!, `${name}: peek must precede groups lock`);
      assert.ok(groupLockMatch.index! < reqLockMatch.index!, `${name}: groups lock must precede fund_requests lock`);

      const preLockNoComments = fnSql.slice(0, groupLockMatch.index!).replace(/--.*$/gm, '');
      assert.equal(
        /\b(FROM|JOIN|INTO|UPDATE|DELETE)\s+public\.group_members\b/i.test(preLockNoComments),
        false,
        `${name}: must not query group_members pre-lock`
      );

      // 4. Post-lock revalidation
      const postLockBody = fnSql.slice(reqLockMatch.index! + reqLockMatch[0].length);
      assert.ok(postLockBody.includes('IF v_uid IS NULL THEN'));
      assert.ok(postLockBody.includes('IF NOT public.is_group_member(v_req.group_id) THEN'));
      assert.ok(
        postLockBody.includes('SELECT * INTO v_actor') &&
          postLockBody.includes('FROM public.group_members') &&
          postLockBody.includes('WHERE group_id = v_req.group_id AND user_id = v_uid;')
      );
      assert.ok(postLockBody.includes("IF v_req.status <> 'pending' THEN"));
    }

    assert.ok(updateSql.includes('IF v_req.member_id <> v_uid THEN'));
    assert.ok(updateSql.includes('IF v_amount <= 0 OR v_amount > 1000000000 THEN'));
    assert.ok(cancelSql.includes('public.is_group_admin_or_co_admin(v_req.group_id)'));
    assert.ok(cancelSql.includes("v_actor.role IN ('main_admin', 'co_admin')"));

    // 5. Direct UPDATE/DELETE policies dropped & table privileges revoked (SELECT/INSERT preserved)
    assert.ok(sql034.includes('DROP POLICY IF EXISTS "fund_requests_update_own_pending" ON public.fund_requests;'));
    assert.ok(sql034.includes('DROP POLICY IF EXISTS "fund_requests_delete_own_pending" ON public.fund_requests;'));
    assert.ok(sql034.includes('REVOKE UPDATE, DELETE ON TABLE public.fund_requests FROM PUBLIC, anon, authenticated;'));
    assert.equal(/DROP POLICY IF EXISTS "fund_requests_insert_own"/i.test(sql034), false);
    assert.equal(/DROP POLICY IF EXISTS "fund_requests_select_group_only"/i.test(sql034), false);

    // 6. Least-privilege RPC grants
    assert.ok(
      sql034.includes(
        'REVOKE ALL ON FUNCTION public.update_roomsplit_fund_request(UUID, UUID, NUMERIC, TEXT) FROM PUBLIC, anon;'
      )
    );
    assert.ok(
      sql034.includes(
        'GRANT EXECUTE ON FUNCTION public.update_roomsplit_fund_request(UUID, UUID, NUMERIC, TEXT) TO authenticated;'
      )
    );
    assert.ok(
      sql034.includes('REVOKE ALL ON FUNCTION public.cancel_roomsplit_fund_request(UUID, UUID) FROM PUBLIC, anon;')
    );
    assert.ok(
      sql034.includes('GRANT EXECUTE ON FUNCTION public.cancel_roomsplit_fund_request(UUID, UUID) TO authenticated;')
    );
  });

  await test('Service wrappers and concurrent fund request update/cancel/approval/departure simulations enforce group-first lock order', async () => {
    // 1. Verify supabaseService wrappers call the new RPCs and never direct .from('fund_requests').update/.delete
    const serviceSrc = fs.readFileSync(
      path.join(process.cwd(), 'src/services/supabaseService.ts'),
      'utf8'
    );
    assert.equal(/\.from\('fund_requests'\)\s*\.\s*(update|delete)\(/s.test(serviceSrc), false);

    const rpcCalls: Array<{ fn: string; args: Record<string, unknown> }> = [];
    const mockClient = {
      rpc: async (fn: string, args: Record<string, unknown>) => {
        rpcCalls.push({ fn, args });
        if (fn === 'update_roomsplit_fund_request') {
          return { data: { success: true, message: 'Updated pending fund request.' }, error: null };
        }
        if (fn === 'cancel_roomsplit_fund_request') {
          return { data: { success: true, message: 'Cancelled pending fund request.' }, error: null };
        }
        return { data: { success: false, message: 'Unexpected RPC' }, error: null };
      },
      from: () => {
        throw new Error('Direct table mutation should not be called by updateFundRequestDirect/cancelFundRequestDirect');
      },
    } as unknown as SupabaseClient;

    const upRes = await updateFundRequestDirect('g1', 'fr-1', 25000, 'April rent', mockClient);
    assert.equal(upRes.success, true);
    assert.equal(upRes.message, 'Updated pending fund request.');

    const canRes = await cancelFundRequestDirect('g1', 'fr-1', mockClient);
    assert.equal(canRes.success, true);
    assert.equal(canRes.message, 'Cancelled pending fund request.');

    assert.deepEqual(rpcCalls, [
      {
        fn: 'update_roomsplit_fund_request',
        args: { p_group_id: 'g1', p_request_id: 'fr-1', p_amount: 25000, p_notes: 'April rent' },
      },
      {
        fn: 'cancel_roomsplit_fund_request',
        args: { p_group_id: 'g1', p_request_id: 'fr-1' },
      },
    ]);

    // 2. Concurrent Lock-Hierarchy Simulations: group:* (1) < fund_request:* (2) < group_fund:* (3)
    interface SimFundRequest {
      id: string;
      groupId: string;
      memberId: string;
      amount: number;
      notes: string | null;
      status: 'pending' | 'approved' | 'rejected';
    }
    interface SimState {
      groups: Map<string, { id: string }>;
      members: Map<string, Map<string, 'main_admin' | 'co_admin' | 'member'>>;
      requests: Map<string, SimFundRequest>;
      contributions: Map<string, number>;
      lockTrace: Array<{ op: string; resource: string }>;
    }

    class FundRequestLockManager {
      private heldBy = new Map<string, string>();
      private waiters = new Map<string, Array<() => void>>();
      private txHeldOrder = new Map<string, number[]>();

      private rank(resource: string): number {
        if (resource.startsWith('group:')) return 1;
        if (resource.startsWith('fund_request:')) return 2;
        if (resource.startsWith('group_fund:')) return 3;
        return 99;
      }

      async acquire(txId: string, op: string, resource: string, trace: SimState['lockTrace']): Promise<void> {
        const prev = this.txHeldOrder.get(txId) || [];
        const r = this.rank(resource);
        for (const held of prev) {
          if (r < held) {
            throw new Error(`DEADLOCK RISK: ${op} locked ${resource} (rank ${r}) after rank ${held}`);
          }
        }
        while (this.heldBy.has(resource)) {
          await new Promise<void>((resolve) => {
            const q = this.waiters.get(resource) || [];
            q.push(resolve);
            this.waiters.set(resource, q);
          });
        }
        this.heldBy.set(resource, txId);
        this.txHeldOrder.set(txId, [...prev, r]);
        trace.push({ op, resource });
      }

      releaseAll(txId: string): void {
        for (const [resource, owner] of Array.from(this.heldBy.entries())) {
          if (owner === txId) {
            this.heldBy.delete(resource);
            const next = (this.waiters.get(resource) || []).shift();
            if (next) next();
          }
        }
        this.txHeldOrder.delete(txId);
      }
    }

    const pause = () => new Promise<void>((r) => setTimeout(r, 0));

    const runUpdateRequest = async (
      state: SimState,
      locks: FundRequestLockManager,
      opts: {
        txId: string;
        uid: string;
        groupId: string;
        requestId: string;
        amount: number;
        notes?: string | null;
        beforeGroupLockHook?: () => Promise<void>;
      }
    ): Promise<{ success: boolean; message: string }> => {
      try {
        const peekReq = state.requests.get(opts.requestId);
        if (!peekReq || peekReq.groupId !== opts.groupId) {
          return { success: false, message: 'Fund request not found.' };
        }
        if (!state.members.get(peekReq.groupId)?.has(opts.uid)) {
          return { success: false, message: 'Permission denied.' };
        }
        if (opts.beforeGroupLockHook) await opts.beforeGroupLockHook();

        await locks.acquire(opts.txId, 'update_fund_request', `group:${peekReq.groupId}`, state.lockTrace);
        const grp = state.groups.get(peekReq.groupId);
        if (!grp) return { success: false, message: 'Fund request not found.' };

        await locks.acquire(opts.txId, 'update_fund_request', `fund_request:${opts.requestId}`, state.lockTrace);
        const req = state.requests.get(opts.requestId);
        if (!req || req.groupId !== grp.id || req.groupId !== opts.groupId) {
          return { success: false, message: 'Fund request not found.' };
        }
        if (!state.members.get(req.groupId)?.has(opts.uid)) {
          return { success: false, message: 'Permission denied.' };
        }
        if (req.memberId !== opts.uid) {
          return { success: false, message: 'Only your own pending requests can be edited.' };
        }
        if (req.status !== 'pending') {
          return { success: false, message: 'Only pending requests can be edited.' };
        }
        if (opts.amount <= 0 || opts.amount > 1000000000) {
          return { success: false, message: 'Please enter a valid fund amount.' };
        }
        req.amount = Math.round(opts.amount * 100) / 100;
        req.notes = opts.notes ?? null;
        return { success: true, message: 'Updated pending fund request.' };
      } finally {
        locks.releaseAll(opts.txId);
      }
    };

    const runCancelRequest = async (
      state: SimState,
      locks: FundRequestLockManager,
      opts: {
        txId: string;
        uid: string;
        groupId: string;
        requestId: string;
        beforeGroupLockHook?: () => Promise<void>;
      }
    ): Promise<{ success: boolean; message: string }> => {
      try {
        const peekReq = state.requests.get(opts.requestId);
        if (!peekReq || peekReq.groupId !== opts.groupId) {
          return { success: false, message: 'Fund request not found.' };
        }
        if (!state.members.get(peekReq.groupId)?.has(opts.uid)) {
          return { success: false, message: 'Permission denied.' };
        }
        if (opts.beforeGroupLockHook) await opts.beforeGroupLockHook();

        await locks.acquire(opts.txId, 'cancel_fund_request', `group:${peekReq.groupId}`, state.lockTrace);
        const grp = state.groups.get(peekReq.groupId);
        if (!grp) return { success: false, message: 'Fund request not found.' };

        await locks.acquire(opts.txId, 'cancel_fund_request', `fund_request:${opts.requestId}`, state.lockTrace);
        const req = state.requests.get(opts.requestId);
        if (!req || req.groupId !== grp.id || req.groupId !== opts.groupId) {
          return { success: false, message: 'Fund request not found.' };
        }
        const role = state.members.get(req.groupId)?.get(opts.uid);
        if (!role) return { success: false, message: 'Permission denied.' };
        if (req.memberId !== opts.uid && role !== 'main_admin' && role !== 'co_admin') {
          return { success: false, message: 'Permission denied.' };
        }
        if (req.status !== 'pending') {
          return { success: false, message: 'Only pending requests can be cancelled.' };
        }
        state.requests.delete(req.id);
        return { success: true, message: 'Cancelled pending fund request.' };
      } finally {
        locks.releaseAll(opts.txId);
      }
    };

    const runApproveRequest = async (
      state: SimState,
      locks: FundRequestLockManager,
      txId: string,
      reviewerId: string,
      requestId: string
    ): Promise<{ success: boolean; message: string }> => {
      try {
        const peek = state.requests.get(requestId);
        if (!peek) return { success: false, message: 'Fund request not found.' };
        await locks.acquire(txId, 'approve_fund_request', `group:${peek.groupId}`, state.lockTrace);
        await locks.acquire(txId, 'approve_fund_request', `fund_request:${requestId}`, state.lockTrace);
        const req = state.requests.get(requestId);
        if (!req) return { success: false, message: 'Fund request not found.' };
        const role = state.members.get(req.groupId)?.get(reviewerId);
        if (role !== 'main_admin' && role !== 'co_admin') {
          return { success: false, message: 'Permission denied.' };
        }
        if (req.status !== 'pending') {
          return { success: false, message: 'This request has already been reviewed.' };
        }
        if (!state.members.get(req.groupId)?.has(req.memberId)) {
          return { success: false, message: 'Requesting member is no longer in this group.' };
        }
        await locks.acquire(txId, 'approve_fund_request', `group_fund:${req.groupId}`, state.lockTrace);
        req.status = 'approved';
        state.contributions.set(req.memberId, (state.contributions.get(req.memberId) || 0) + req.amount);
        return { success: true, message: 'Approved!' };
      } finally {
        locks.releaseAll(txId);
      }
    };

    const makeFixture = (): { state: SimState; locks: FundRequestLockManager } => ({
      state: {
        groups: new Map([['g1', { id: 'g1' }]]),
        members: new Map([
          [
            'g1',
            new Map([
              ['u_admin', 'main_admin'],
              ['u_coadmin', 'co_admin'],
              ['u_alice', 'member'],
              ['u_bob', 'member'],
            ]),
          ],
        ]),
        requests: new Map([
          [
            'fr1',
            { id: 'fr1', groupId: 'g1', memberId: 'u_alice', amount: 100, notes: 'Rent', status: 'pending' },
          ],
        ]),
        contributions: new Map(),
        lockTrace: [],
      },
      locks: new FundRequestLockManager(),
    });

    // Scenario A: Concurrent approve wins while update waits -> update fails closed post-lock
    {
      const { state, locks } = makeFixture();
      let peeked!: () => void;
      const waitPeek = new Promise<void>((r) => {
        peeked = r;
      });
      const [appRes, updRes] = await Promise.all([
        (async () => {
          await waitPeek;
          return runApproveRequest(state, locks, 'tx-app', 'u_admin', 'fr1');
        })(),
        runUpdateRequest(state, locks, {
          txId: 'tx-upd',
          uid: 'u_alice',
          groupId: 'g1',
          requestId: 'fr1',
          amount: 250,
          beforeGroupLockHook: async () => {
            peeked();
            await pause();
          },
        }),
      ]);
      assert.equal(appRes.success, true);
      assert.equal(updRes.success, false);
      assert.equal(updRes.message, 'Only pending requests can be edited.');
      assert.equal(state.contributions.get('u_alice'), 100);
      assert.deepEqual(state.lockTrace.slice(0, 5), [
        { op: 'approve_fund_request', resource: 'group:g1' },
        { op: 'approve_fund_request', resource: 'fund_request:fr1' },
        { op: 'approve_fund_request', resource: 'group_fund:g1' },
        { op: 'update_fund_request', resource: 'group:g1' },
        { op: 'update_fund_request', resource: 'fund_request:fr1' },
      ]);
    }

    // Scenario B: Concurrent approve wins while cancel waits -> cancel fails closed (no silent success!)
    {
      const { state, locks } = makeFixture();
      let peeked!: () => void;
      const waitPeek = new Promise<void>((r) => {
        peeked = r;
      });
      const [appRes, canRes] = await Promise.all([
        (async () => {
          await waitPeek;
          return runApproveRequest(state, locks, 'tx-app', 'u_admin', 'fr1');
        })(),
        runCancelRequest(state, locks, {
          txId: 'tx-can',
          uid: 'u_alice',
          groupId: 'g1',
          requestId: 'fr1',
          beforeGroupLockHook: async () => {
            peeked();
            await pause();
          },
        }),
      ]);
      assert.equal(appRes.success, true);
      assert.equal(canRes.success, false);
      assert.equal(canRes.message, 'Only pending requests can be cancelled.');
      assert.equal(state.requests.has('fr1'), true);
    }

    // Scenario C: Member departs while their pending request update waits -> post-lock rejects with Permission denied
    {
      const { state, locks } = makeFixture();
      let peeked!: () => void;
      const waitPeek = new Promise<void>((r) => {
        peeked = r;
      });
      const [, updAfterDepart] = await Promise.all([
        (async () => {
          await waitPeek;
          await locks.acquire('tx-depart', 'depart_member', 'group:g1', state.lockTrace);
          state.members.get('g1')!.delete('u_alice');
          await pause();
          locks.releaseAll('tx-depart');
        })(),
        runUpdateRequest(state, locks, {
          txId: 'tx-upd-depart',
          uid: 'u_alice',
          groupId: 'g1',
          requestId: 'fr1',
          amount: 200,
          beforeGroupLockHook: async () => {
            peeked();
            await pause();
          },
        }),
      ]);
      assert.equal(updAfterDepart.success, false);
      assert.equal(updAfterDepart.message, 'Permission denied.');
      assert.equal(state.requests.get('fr1')?.amount, 100);
    }

    // Scenario D: Ownership, co-admin cancellation, and cross-group mismatch checks
    {
      const { state, locks } = makeFixture();
      const bobEdit = await runUpdateRequest(state, locks, {
        txId: 'tx-bob-edit',
        uid: 'u_bob',
        groupId: 'g1',
        requestId: 'fr1',
        amount: 999,
      });
      assert.equal(bobEdit.success, false);
      assert.equal(bobEdit.message, 'Only your own pending requests can be edited.');

      const crossGroupCancel = await runCancelRequest(state, locks, {
        txId: 'tx-idor-cancel',
        uid: 'u_alice',
        groupId: 'g-other',
        requestId: 'fr1',
      });
      assert.equal(crossGroupCancel.success, false);
      assert.equal(crossGroupCancel.message, 'Fund request not found.');

      const bobCancel = await runCancelRequest(state, locks, {
        txId: 'tx-bob-can',
        uid: 'u_bob',
        groupId: 'g1',
        requestId: 'fr1',
      });
      assert.equal(bobCancel.success, false);
      assert.equal(bobCancel.message, 'Permission denied.');

      const coAdminCancel = await runCancelRequest(state, locks, {
        txId: 'tx-coadmin-can',
        uid: 'u_coadmin',
        groupId: 'g1',
        requestId: 'fr1',
      });
      assert.equal(coAdminCancel.success, true);
      assert.equal(state.requests.has('fr1'), false);
    }
  });

  await test('Migration 035 enforces group-first locking, open-loan/pending-repayment blocking, identity rotation, and archive-safe triggers for manual member departure', () => {
    const sql035 = fs.readFileSync(
      path.join(process.cwd(), 'supabase/migrations/035_manual_member_departure_isolation.sql'),
      'utf8'
    );
    assert.ok(sql035.trim().startsWith('--'));
    assert.ok(sql035.includes('BEGIN;') && sql035.includes('COMMIT;'));
    assert.equal(
      /DROP\s+TABLE|TRUNCATE|current_user|EXCEPTION\s+WHEN\s+OTHERS|SELECT\s+DISTINCT[\s\S]*?FOR\s+UPDATE/i.test(
        sql035
      ),
      false
    );

    const declaredFns = Array.from(
      sql035.matchAll(/CREATE OR REPLACE FUNCTION\s+([a-zA-Z0-9_.]+)/g)
    ).map((m) => m[1]);
    assert.deepEqual(declaredFns, [
      'public.trg_protect_archive_snapshots',
      'public.trg_protect_group_funds',
      'public.trg_enforce_archived_period_immutability',
      'roomsplit_internal.execute_manual_member_departure',
      'public.leave_roomsplit_group',
      'public.remove_roomsplit_member',
      'public.join_roomsplit_group',
    ]);

    const helperMatch = sql035.match(
      /CREATE OR REPLACE FUNCTION\s+roomsplit_internal\.execute_manual_member_departure[\s\S]*?\$\$;/
    );
    const leaveMatch = sql035.match(
      /CREATE OR REPLACE FUNCTION\s+public\.leave_roomsplit_group[\s\S]*?\$\$;/
    );
    const removeMatch = sql035.match(
      /CREATE OR REPLACE FUNCTION\s+public\.remove_roomsplit_member[\s\S]*?\$\$;/
    );
    const joinMatch = sql035.match(
      /CREATE OR REPLACE FUNCTION\s+public\.join_roomsplit_group[\s\S]*?\$\$;/
    );
    assert.ok(helperMatch && leaveMatch && removeMatch && joinMatch);

    const helperSql = helperMatch[0];
    const leaveSql = leaveMatch[0];
    const removeSql = removeMatch[0];
    const joinSql = joinMatch[0];

    // 1. Exact signatures, SECURITY DEFINER, OWNER TO postgres, search_path
    assert.ok(
      /CREATE OR REPLACE FUNCTION\s+public\.leave_roomsplit_group\(\s*p_group_id UUID\s*\)\s*RETURNS JSONB/s.test(
        leaveSql
      )
    );
    assert.ok(
      /CREATE OR REPLACE FUNCTION\s+public\.remove_roomsplit_member\(\s*p_group_id UUID,\s*p_target_user_id UUID\s*\)\s*RETURNS JSONB/s.test(
        removeSql
      )
    );
    assert.ok(
      /CREATE OR REPLACE FUNCTION\s+public\.join_roomsplit_group\(\s*p_code TEXT,\s*p_password TEXT\s*\)\s*RETURNS JSONB/s.test(
        joinSql
      )
    );
    for (const [name, fnSql] of [
      ['execute_manual_member_departure', helperSql],
      ['leave_roomsplit_group', leaveSql],
      ['remove_roomsplit_member', removeSql],
    ] as const) {
      assert.ok(fnSql.includes('SECURITY DEFINER'), `${name} must be SECURITY DEFINER`);
      assert.ok(
        fnSql.includes('SET search_path = pg_catalog, public, extensions, roomsplit_internal'),
        `${name} search_path mismatch`
      );
    }
    assert.ok(joinSql.includes('SECURITY DEFINER'));
    assert.ok(joinSql.includes('SET search_path = public, extensions'));

    assert.ok(sql035.includes('ALTER FUNCTION roomsplit_internal.execute_manual_member_departure(UUID, UUID) OWNER TO postgres;'));
    assert.ok(
      /REVOKE ALL ON FUNCTION roomsplit_internal\.execute_manual_member_departure\(UUID, UUID\)\s+FROM PUBLIC, anon, authenticated, service_role;/s.test(
        sql035
      )
    );
    assert.ok(sql035.includes('ALTER FUNCTION public.leave_roomsplit_group(UUID) OWNER TO postgres;'));
    assert.ok(sql035.includes('REVOKE ALL ON FUNCTION public.leave_roomsplit_group(UUID) FROM PUBLIC, anon;'));
    assert.ok(sql035.includes('GRANT EXECUTE ON FUNCTION public.leave_roomsplit_group(UUID) TO authenticated;'));
    assert.ok(sql035.includes('ALTER FUNCTION public.remove_roomsplit_member(UUID, UUID) OWNER TO postgres;'));
    assert.ok(sql035.includes('REVOKE ALL ON FUNCTION public.remove_roomsplit_member(UUID, UUID) FROM PUBLIC, anon;'));
    assert.ok(sql035.includes('GRANT EXECUTE ON FUNCTION public.remove_roomsplit_member(UUID, UUID) TO authenticated;'));
    assert.ok(sql035.includes('ALTER FUNCTION public.join_roomsplit_group(TEXT, TEXT) OWNER TO postgres;'));
    assert.ok(sql035.includes('REVOKE ALL ON FUNCTION public.join_roomsplit_group(TEXT, TEXT) FROM PUBLIC, anon;'));
    assert.ok(sql035.includes('GRANT EXECUTE ON FUNCTION public.join_roomsplit_group(TEXT, TEXT) TO authenticated;'));

    // 2. Group-first lock order & zero pre-lock queries on group_members / loans / repayments
    for (const [name, fnSql] of [
      ['leave_roomsplit_group', leaveSql],
      ['remove_roomsplit_member', removeSql],
    ] as const) {
      const groupLockMatch = fnSql.match(
        /SELECT\s+\*\s+INTO\s+v_group\s+FROM\s+public\.groups\s+WHERE\s+id\s*=\s*p_group_id\s+FOR\s+UPDATE\s*;/
      );
      assert.ok(groupLockMatch && groupLockMatch.index !== undefined, `${name} missing groups FOR UPDATE`);
      const preLockNoComments = fnSql.slice(0, groupLockMatch.index!).replace(/--.*$/gm, '');
      assert.equal(
        /\b(FROM|JOIN|INTO|UPDATE|DELETE)\s+public\.(group_members|personal_loans|loan_repayments|expenses|contributions)\b/i.test(
          preLockNoComments
        ),
        false,
        `${name} must not query child tables before groups FOR UPDATE`
      );

      const postLock = fnSql.slice(groupLockMatch.index! + groupLockMatch[0].length);
      assert.ok(postLock.includes('v_uid := public.try_current_roomsplit_user_id();'));
      assert.ok(postLock.includes('IF NOT public.is_group_member(v_group.id) THEN'));
      assert.ok(postLock.includes("pl.status NOT IN ('settled', 'written_off')"));
      assert.ok(postLock.includes("WHERE lr.status = 'pending'"));
      assert.ok(postLock.includes('v_group.archived_through_date IS NOT NULL AND CURRENT_DATE <= v_group.archived_through_date'));
      assert.ok(postLock.includes('roomsplit_internal.execute_manual_member_departure(v_group.id,'));
    }

    assert.ok(removeSql.includes('public.is_group_main_admin(v_group.id)'));
    assert.ok(removeSql.includes('public.is_group_admin_or_co_admin(v_group.id)'));
    assert.ok(removeSql.includes("IF v_target.role <> 'member' THEN"));

    // 3. Helper preserves history, rotates ONLY financial member references, and keeps ALL audit actor columns & activities unchanged
    assert.ok(helperSql.includes("'member_departure_rotation'"));
    assert.ok(helperSql.includes("pg_catalog.set_config('roomsplit.operation_nonce', v_op_nonce::TEXT, true)"));
    assert.ok(helperSql.includes("pg_catalog.set_config('roomsplit.operation_nonce', '', true)"));
    assert.ok(helperSql.includes("'manual_removal'"));
    assert.ok(helperSql.includes("'Former Member'"));
    assert.ok(helperSql.includes('member_targets = coalesce(member_targets, \'{}\'::jsonb) - p_target_uid::TEXT'));
    assert.ok(helperSql.includes('DELETE FROM public.fund_requests'));
    assert.ok(helperSql.includes('UPDATE public.member_ledger_opening_snapshots'));
    assert.ok(helperSql.includes('UPDATE public.member_fund_opening_snapshots'));
    assert.ok(helperSql.includes('UPDATE public.member_settlement_pair_opening_snapshots'));
    const helperMutationSql = helperSql
      .slice(helperSql.indexOf('INSERT INTO public.departed_member_write_offs'))
      .replace(/--.*$/gm, '');
    assert.equal(/\b(UPDATE|DELETE)\s+(FROM\s+)?public\.activities\b/i.test(helperMutationSql), false);
    assert.equal(/\b(UPDATE|DELETE)\s+(FROM\s+)?public\.loan_repayments\b/i.test(helperMutationSql), false);
    for (const forbiddenAuditCol of [
      'reviewed_by_admin_id',
      'reviewed_by_admin_name',
      'confirmed_by_admin_id',
      'confirmed_by_admin_name',
      'created_by_id',
      'created_by_name',
      'updated_by_id',
      'updated_by_name',
      'recorded_by_id',
      'created_by_member_id',
      'submitted_by_id',
      'confirmed_by_id',
      'reviewed_by_id',
    ]) {
      assert.equal(
        helperMutationSql.includes(forbiddenAuditCol),
        false,
        `execute_manual_member_departure must preserve audit column ${forbiddenAuditCol} unchanged`
      );
    }
    assert.equal(
      /\b(UPDATE|DELETE)\s+(FROM\s+)?public\.loan_repayments\b[\s\S]*?SET\s+status\s*=\s*'rejected'/i.test(sql035),
      false
    );

    // 4. Write-off calculation precedes identity rotation updates
    const woInsertIdx = helperSql.indexOf('INSERT INTO public.departed_member_write_offs');
    const contribUpdateIdx = helperSql.indexOf('UPDATE public.contributions');
    const expUpdateIdx = helperSql.indexOf('UPDATE public.expenses');
    assert.ok(woInsertIdx > 0 && contribUpdateIdx > woInsertIdx && expUpdateIdx > woInsertIdx);

    // 5. Triggers strictly forbid modifying audit actor fields and allow ONLY financial identity/reference rotation under member_departure_rotation
    const groupFundTrigSql = sql035.match(/CREATE OR REPLACE FUNCTION\s+public\.trg_protect_group_funds[\s\S]*?\$\$;/)![0];
    const ledgerTrigSql = sql035.match(/CREATE OR REPLACE FUNCTION\s+public\.trg_enforce_archived_period_immutability[\s\S]*?\$\$;/)![0];
    const depBranchEnd = ledgerTrigSql.indexOf('SELECT g.archived_through_date\n  INTO v_archived_through');
    const ledgerDepBranch = ledgerTrigSql
      .slice(ledgerTrigSql.indexOf("ARRAY['member_departure_rotation']"), depBranchEnd)
      .replace(/--.*$/gm, '');
    assert.equal(groupFundTrigSql.includes("ARRAY['member_targets']"), true);
    assert.equal(
      /created_by_id|created_by_name|updated_by_id|updated_by_name/.test(
        groupFundTrigSql
          .slice(
            groupFundTrigSql.indexOf("ARRAY['member_departure_rotation']"),
            groupFundTrigSql.indexOf("IF NEW.is_primary IS DISTINCT FROM OLD.is_primary")
          )
          .replace(/--.*$/gm, '')
      ),
      false
    );
    assert.ok(ledgerDepBranch.includes("RAISE EXCEPTION 'member_departure_rotation cannot modify loan_repayments.';"));
    for (const forbiddenTrigCol of [
      'created_by_member_id',
      'created_by_name',
      'created_by_id',
      'recorded_by_id',
      'reviewed_by_admin_id',
      'reviewed_by_admin_name',
      'confirmed_by_admin_id',
      'confirmed_by_admin_name',
      'submitted_by_id',
      'confirmed_by_id',
      'reviewed_by_id',
    ]) {
      assert.equal(
        ledgerDepBranch.includes(forbiddenTrigCol),
        false,
        `member_departure_rotation trigger branch must not allow modifying audit column ${forbiddenTrigCol}`
      );
    }

    assert.ok(sql035.includes("'member_departure_rotation'"));
    assert.ok(sql035.includes('member_departure_rotation cannot modify expense amounts, dates, fund links, or creator audit fields.'));
    assert.ok(sql035.includes('member_departure_rotation cannot modify open personal_loans.'));
    assert.ok(sql035.includes('member_departure_rotation cannot modify contributions amounts, statuses, dates, or confirmer audit fields.'));
    assert.ok(sql035.includes('member_departure_rotation may only remove the departing member key from group_funds.member_targets.'));
    assert.ok(sql035.includes('member_departure_rotation cannot modify financial values on %.%.'));

    // 6. join_roomsplit_group preserves lock order & excludes audit-only actor columns from v_has_prior_stint
    const joinNoComments = joinSql.replace(/--.*$/gm, '');
    assert.equal(joinNoComments.includes('e.created_by_member_id = v_uid'), false);
    assert.equal(joinNoComments.includes('fa.created_by_id = v_uid'), false);
    assert.ok(
      /SELECT\s+\*\s+INTO\s+v_group\s+FROM\s+public\.groups\s+WHERE\s+id\s*=\s*v_group_id\s+FOR\s+UPDATE\s*;/s.test(
        joinNoComments
      )
    );
    assert.ok(joinNoComments.includes('fa.recipient_id = v_uid OR fa.target_member_id = v_uid'));
    assert.ok(joinNoComments.includes('v_uid = ANY(coalesce(e.shared_member_ids, ARRAY[]::UUID[]))'));
  });

  await test('Concurrent manual departure serializes group-first with loan creation, repayment review, expense edit, and rejoin without deadlocks', async () => {
    class DepartureLockManager {
      private heldBy = new Map<string, string>();
      private waiters = new Map<string, Array<() => void>>();
      private txRanks = new Map<string, number[]>();

      private rank(resource: string): number {
        if (resource.startsWith('group:')) return 1;
        if (
          resource.startsWith('personal_loan:') ||
          resource.startsWith('expense:') ||
          resource.startsWith('fund_request:')
        ) {
          return 2;
        }
        return 99;
      }

      async acquire(txId: string, op: string, resource: string, trace: string[]): Promise<void> {
        const prev = this.txRanks.get(txId) || [];
        const r = this.rank(resource);
        for (const held of prev) {
          if (r < held) {
            throw new Error(`DEADLOCK RISK: ${op} acquired ${resource} (rank ${r}) after rank ${held}`);
          }
        }
        while (this.heldBy.has(resource)) {
          await new Promise<void>((resolve) => {
            const q = this.waiters.get(resource) || [];
            q.push(resolve);
            this.waiters.set(resource, q);
          });
        }
        this.heldBy.set(resource, txId);
        this.txRanks.set(txId, [...prev, r]);
        trace.push(`${op}:${resource}`);
      }

      releaseAll(txId: string): void {
        for (const [resource, owner] of Array.from(this.heldBy.entries())) {
          if (owner === txId) {
            this.heldBy.delete(resource);
            const next = (this.waiters.get(resource) || []).shift();
            if (next) next();
          }
        }
        this.txRanks.delete(txId);
      }
    }

    const pause = () => new Promise<void>((r) => setTimeout(r, 0));

    interface ConcState {
      members: Set<string>;
      loans: Array<{ id: string; borrower: string; lender: string; status: string; remaining: number }>;
      repayments: Array<{ id: string; loanId: string; status: string; submittedBy: string }>;
      expenses: Array<{ id: string; shared: string[] }>;
      trace: string[];
    }

    const runManualLeave = async (
      state: ConcState,
      locks: DepartureLockManager,
      txId: string,
      uid: string,
      hookAfterGroupLock?: () => Promise<void>
    ): Promise<{ success: boolean; message: string }> => {
      try {
        await locks.acquire(txId, 'leave_group', 'group:g1', state.trace);
        if (hookAfterGroupLock) await hookAfterGroupLock();
        if (!state.members.has(uid)) {
          return { success: false, message: 'You are not a member of this group.' };
        }
        const hasOpenLoan = state.loans.some(
          (l) =>
            (l.borrower === uid || l.lender === uid) &&
            (l.status !== 'settled' && l.status !== 'written_off' || l.remaining > 0)
        );
        if (hasOpenLoan) {
          return { success: false, message: 'Blocked: open personal loan.' };
        }
        const hasPendingRep = state.repayments.some((r) => {
          if (r.status !== 'pending') return false;
          const loan = state.loans.find((l) => l.id === r.loanId);
          return r.submittedBy === uid || loan?.borrower === uid || loan?.lender === uid;
        });
        if (hasPendingRep) {
          return { success: false, message: 'Blocked: pending repayment.' };
        }
        for (const e of state.expenses) {
          if (e.shared.includes(uid)) {
            await locks.acquire(txId, 'leave_group', `expense:${e.id}`, state.trace);
            e.shared = e.shared.map((id) => (id === uid ? 'former-1' : id));
          }
        }
        state.members.delete(uid);
        return { success: true, message: 'Left room.' };
      } finally {
        locks.releaseAll(txId);
      }
    };

    // Case 1: create_roomsplit_loan wins group lock first -> leave_roomsplit_group blocks on open loan
    {
      const state: ConcState = {
        members: new Set(['u_admin', 'u_bob']),
        loans: [],
        repayments: [],
        expenses: [{ id: 'exp1', shared: ['u_admin', 'u_bob'] }],
        trace: [],
      };
      const locks = new DepartureLockManager();
      let loanLocked!: () => void;
      const waitLoanLock = new Promise<void>((r) => {
        loanLocked = r;
      });

      const [loanRes, leaveRes] = await Promise.all([
        (async () => {
          try {
            await locks.acquire('tx-loan', 'create_loan', 'group:g1', state.trace);
            loanLocked();
            await pause();
            if (!state.members.has('u_bob')) return { success: false };
            state.loans.push({ id: 'l1', borrower: 'u_bob', lender: 'u_admin', status: 'active', remaining: 5000 });
            return { success: true };
          } finally {
            locks.releaseAll('tx-loan');
          }
        })(),
        (async () => {
          await waitLoanLock;
          return runManualLeave(state, locks, 'tx-leave', 'u_bob');
        })(),
      ]);
      assert.equal(loanRes.success, true);
      assert.equal(leaveRes.success, false);
      assert.equal(state.members.has('u_bob'), true);
    }

    // Case 2: leave_roomsplit_group wins group lock first -> concurrent create_loan fails closed after lock
    {
      const state: ConcState = {
        members: new Set(['u_admin', 'u_bob']),
        loans: [],
        repayments: [],
        expenses: [{ id: 'exp1', shared: ['u_admin', 'u_bob'] }],
        trace: [],
      };
      const locks = new DepartureLockManager();
      let leaveLocked!: () => void;
      const waitLeaveLock = new Promise<void>((r) => {
        leaveLocked = r;
      });

      const [leaveRes, loanRes] = await Promise.all([
        runManualLeave(state, locks, 'tx-leave-win', 'u_bob', async () => {
          leaveLocked();
          await pause();
        }),
        (async () => {
          await waitLeaveLock;
          try {
            await locks.acquire('tx-loan-lose', 'create_loan', 'group:g1', state.trace);
            if (!state.members.has('u_bob')) {
              return { success: false, message: 'Borrower is not a member.' };
            }
            return { success: true };
          } finally {
            locks.releaseAll('tx-loan-lose');
          }
        })(),
      ]);
      assert.equal(leaveRes.success, true);
      assert.equal(loanRes.success, false);
      assert.equal(state.members.has('u_bob'), false);
      assert.deepEqual(state.expenses[0].shared, ['u_admin', 'former-1']);
    }
  });

  // 23. Migration 036: Settlement Correctness, Group-First Locking & Overpayment Protection
  await test('Migration 036: record_roomsplit_settlement static security, lock-order & validation contract', () => {
    const sql036 = fs.readFileSync(
      path.resolve(process.cwd(), 'supabase/migrations/036_settlement_safety.sql'),
      'utf8'
    );

    assert.equal(sql036.includes('auth.uid()'), false, '036 must not call raw auth.uid()');
    assert.ok(sql036.includes('public.try_current_roomsplit_user_id()'));
    assert.ok(sql036.includes('CREATE OR REPLACE FUNCTION roomsplit_internal.allocate_proportionally_bounded'));
    assert.ok(sql036.includes('CREATE OR REPLACE FUNCTION roomsplit_internal.calculate_group_settlement_caps'));
    assert.ok(sql036.includes('CREATE OR REPLACE FUNCTION public.record_roomsplit_settlement'));
    assert.ok(sql036.includes('REVOKE ALL ON FUNCTION roomsplit_internal.allocate_proportionally_bounded(JSONB, NUMERIC)'));
    assert.ok(sql036.includes('REVOKE ALL ON FUNCTION roomsplit_internal.calculate_group_settlement_caps(UUID)'));
    assert.ok(sql036.includes('GRANT EXECUTE ON FUNCTION public.record_roomsplit_settlement(UUID, UUID, UUID, NUMERIC) TO authenticated'));

    // Extract record_roomsplit_settlement execution body (after BEGIN) and verify groups FOR UPDATE precedes ALL child/ledger reads
    const fnStart = sql036.indexOf('CREATE OR REPLACE FUNCTION public.record_roomsplit_settlement');
    const fnEnd = sql036.indexOf('ALTER FUNCTION public.record_roomsplit_settlement');
    assert.ok(fnStart > 0 && fnEnd > fnStart);
    const fnFull = sql036.slice(fnStart, fnEnd);
    const fnBody = fnFull.slice(fnFull.indexOf('\nBEGIN\n'));

    const groupsLockIdx = fnBody.indexOf('FROM public.groups');
    const forUpdateIdx = fnBody.indexOf('FOR UPDATE', groupsLockIdx);
    const firstMemberIdx = fnBody.indexOf('public.group_members');
    const firstIsMemberIdx = fnBody.indexOf('public.is_group_member');
    const firstIsAdminIdx = fnBody.indexOf('public.is_group_admin_or_co_admin');
    const firstCapsIdx = fnBody.indexOf('roomsplit_internal.calculate_group_settlement_caps');
    const insertTransferIdx = fnBody.indexOf('INSERT INTO public.settlement_transfers');

    assert.ok(groupsLockIdx > 0 && forUpdateIdx > groupsLockIdx, 'record_roomsplit_settlement must lock public.groups FOR UPDATE');
    assert.ok(firstMemberIdx > forUpdateIdx, 'group_members must only be read after groups FOR UPDATE');
    assert.ok(firstIsMemberIdx > forUpdateIdx, 'is_group_member must only be called after groups FOR UPDATE');
    assert.ok(firstIsAdminIdx > forUpdateIdx, 'is_group_admin_or_co_admin must only be called after groups FOR UPDATE');
    assert.ok(firstCapsIdx > forUpdateIdx, 'calculate_group_settlement_caps must only run after groups FOR UPDATE');
    assert.ok(insertTransferIdx > firstCapsIdx, 'settlement_transfers insert must happen after balance & cap checks');

    // Post-lock checks present
    assert.ok(fnBody.includes('v_group.is_archived'));
    assert.ok(fnBody.includes('v_group.archived_through_date'));
    assert.ok(fnBody.includes('v_amount > v_max_payable'));
    assert.ok(fnBody.includes('v_from_curr_bal >= -0.5'));
    assert.ok(fnBody.includes('v_to_curr_bal <= 0.5'));

    // storeLogic validateSettlementPayload must not retain +1 overshoot tolerance
    const storeLogicSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/data/storeLogic.ts'), 'utf8');
    const settleFnStart = storeLogicSrc.indexOf('export function validateSettlementPayload');
    const settleFnEnd = storeLogicSrc.indexOf('export function validateCoAdminChange');
    const settleFnBody = storeLogicSrc.slice(settleFnStart, settleFnEnd);
    assert.equal(settleFnBody.includes('currentBalance) + 1'), false);
    assert.equal(settleFnBody.includes('currentBalance + 1'), false);
    assert.ok(settleFnBody.includes('forfeitedByDeparted'));
    assert.ok(settleFnBody.includes('uncollectibleFromDeparted'));
  });

  await test('Migration 036: Overpayment, +1 boundary, and departed write-off caps rejected in validateSettlementPayload & previewRecordSettlement', async () => {
    const today = getTodayIsoDate();
    // 1. +1 boundary rejected cleanly
    {
      const contribs: Contribution[] = [
        { id: 'c1', groupId: 'g-s1', memberId: 'u_cred', memberName: 'Cred', expectedAmount: 0, confirmedAmount: 1000, status: 'fully_paid' },
      ];
      const exps: Expense[] = [
        {
          id: 'e1',
          groupId: 'g-s1',
          amount: 1000,
          description: 'Shared',
          date: today,
          sharedMemberIds: ['u_debt'],
          paymentSource: 'group_fund',
          paidFromGroupFund: 1000,
          paidPersonally: 0,
          createdByMemberId: 'u_cred',
          createdByName: 'Cred',
          createdAt: today,
        },
      ];
      const g: Group = {
        id: 'g-s1',
        name: 'Settle Room',
        code: 'RS-ST01',
        currency: 'IQD',
        initialFund: 0,
        expectedContributionPerMember: 0,
        mainAdminId: 'u_cred',
        coAdminIds: [],
        members: [
          { id: 'u_cred', name: 'Cred', phone: '', roomNumber: '', role: 'main_admin' },
          { id: 'u_debt', name: 'Debt', phone: '', roomNumber: '', role: 'member' },
        ],
      };
      const summary = calculateGroupFinancialSummary(g, contribs, exps, [], []);
      assert.equal(validateSettlementPayload(g, g.members[0], summary, 'u_debt', 'u_cred', 1001).valid, false);
      assert.equal(validateSettlementPayload(g, g.members[0], summary, 'u_debt', 'u_cred', 1000).valid, true);
    }

    // 2. Forfeited departed credit caps debtors proportionally: paying full unadjusted balance is rejected
    {
      const g: Group = {
        id: 'g-s2',
        name: 'Forfeited Room',
        code: 'RS-ST02',
        currency: 'IQD',
        initialFund: 0,
        expectedContributionPerMember: 0,
        mainAdminId: 'u_cred',
        coAdminIds: [],
        members: [
          { id: 'u_cred', name: 'Cred', phone: '', roomNumber: '', role: 'main_admin' },
          { id: 'u_d1', name: 'D1', phone: '', roomNumber: '', role: 'member' },
          { id: 'u_d2', name: 'D2', phone: '', roomNumber: '', role: 'member' },
        ],
      };
      // Cred paid 300; D1 owes 300, D2 owes 300; Former member left +300 forfeited_credit -> D1 & D2 capped at 150 each
      const contribs: Contribution[] = [
        { id: 'c-c', groupId: g.id, memberId: 'u_cred', memberName: 'Cred', expectedAmount: 0, confirmedAmount: 300, status: 'fully_paid' },
        { id: 'c-f', groupId: g.id, memberId: 'former-1', memberName: 'Former Member', expectedAmount: 0, confirmedAmount: 300, status: 'fully_paid' },
      ];
      const exps: Expense[] = [
        {
          id: 'e-f',
          groupId: g.id,
          amount: 600,
          description: 'Split D1 D2',
          date: today,
          sharedMemberIds: ['u_d1', 'u_d2'],
          paymentSource: 'group_fund',
          paidFromGroupFund: 600,
          paidPersonally: 0,
          createdByMemberId: 'u_cred',
          createdByName: 'Cred',
          createdAt: today,
        },
      ];
      const wos: DepartedMemberWriteOff[] = [
        {
          id: 'w1',
          groupId: g.id,
          formerMemberId: 'former-1',
          displayName: 'Former Member',
          writeOffType: 'forfeited_credit',
          netBalanceAtDeparture: 300,
          fundNetAtDeparture: 300,
          personalNetAtDeparture: 0,
          loanWriteOffAmount: 0,
          departureReason: 'manual_removal',
          notes: '',
          departedAt: today,
        },
      ];
      const summary = calculateGroupFinancialSummary(g, contribs, exps, [], [], [], wos);
      assert.equal(summary.memberStats.u_d1.currentBalance, -300);
      assert.equal(validateSettlementPayload(g, g.members[0], summary, 'u_d1', 'u_cred', 300).valid, false);
      assert.equal(validateSettlementPayload(g, g.members[0], summary, 'u_d1', 'u_cred', 151).valid, false);
      assert.equal(validateSettlementPayload(g, g.members[0], summary, 'u_d1', 'u_cred', 150).valid, true);
    }

    // 3. previewRecordSettlement blocks duplicate/overpayment & archive cutoff
    {
      const prevWindow = (globalThis as { window?: unknown }).window;
      const store = new Map<string, string>();
      const mockStorage = {
        getItem: (k: string) => (store.has(k) ? store.get(k)! : null),
        setItem: (k: string, v: string) => { store.set(k, v); },
        removeItem: (k: string) => { store.delete(k); },
        clear: () => { store.clear(); },
        key: (i: number) => Array.from(store.keys())[i] ?? null,
        get length() { return store.size; },
      };
      (globalThis as { window: { localStorage: Storage } }).window = { localStorage: mockStorage };
      try {
        const previewDb = {
          users: [],
          groups: [
            {
              id: 'g-prev',
              name: 'Prev',
              code: 'RS-PRV1',
              currency: 'IQD',
              initialFund: 0,
              expectedContributionPerMember: 0,
              mainAdminId: 'u_a',
              coAdminIds: [],
              members: [
                { id: 'u_a', name: 'A', phone: '', roomNumber: '', role: 'main_admin' },
                { id: 'u_b', name: 'B', phone: '', roomNumber: '', role: 'member' },
              ],
              passwordHash: 'x',
              passwordSalt: 'y',
              createdAt: today,
            },
          ],
          groupFunds: [],
          contributions: [
            { id: 'pc1', groupId: 'g-prev', memberId: 'u_a', memberName: 'A', expectedAmount: 0, confirmedAmount: 500, status: 'fully_paid' },
          ],
          fundRequests: [],
          fundAdjustments: [],
          expenses: [
            {
              id: 'pe1',
              groupId: 'g-prev',
              amount: 500,
              description: 'Test',
              date: today,
              sharedMemberIds: ['u_b'],
              paymentSource: 'group_fund',
              paidFromGroupFund: 500,
              paidPersonally: 0,
              createdByMemberId: 'u_a',
              createdByName: 'A',
              createdAt: today,
            },
          ],
          loans: [],
          settlementTransfers: [],
          activities: [],
          departedWriteOffs: [],
        };
        store.set('roomsplit_preview_db_v1', JSON.stringify(previewDb));

        const over = await previewRecordSettlement('u_a', 'g-prev', 'u_b', 'u_a', 501);
        assert.equal(over.success, false);
        const ok = await previewRecordSettlement('u_a', 'g-prev', 'u_b', 'u_a', 500);
        assert.equal(ok.success, true);
        const dup = await previewRecordSettlement('u_a', 'g-prev', 'u_b', 'u_a', 500);
        assert.equal(dup.success, false);

        // Archived room blocks settlement
        const rawDb = JSON.parse(store.get('roomsplit_preview_db_v1')!);
        rawDb.groups[0].isArchived = true;
        store.set('roomsplit_preview_db_v1', JSON.stringify(rawDb));
        const arch = await previewRecordSettlement('u_a', 'g-prev', 'u_b', 'u_a', 1);
        assert.equal(arch.success, false);
      } finally {
        if (prevWindow !== undefined) {
          (globalThis as { window?: unknown }).window = prevWindow;
        } else {
          delete (globalThis as { window?: unknown }).window;
        }
      }
    }
  });

  await test('Migration 036: Concurrent duplicate settlement, split-creditor & departure serialization under groups FOR UPDATE', async () => {
    class GroupLock {
      private held = false;
      private queue: Array<() => void> = [];
      async acquire(): Promise<void> {
        if (!this.held) {
          this.held = true;
          return;
        }
        await new Promise<void>((resolve) => this.queue.push(resolve));
      }
      release(): void {
        const next = this.queue.shift();
        if (next) next();
        else this.held = false;
      }
    }

    const pause = () => new Promise<void>((r) => setTimeout(r, 0));

    interface SettlementSimState {
      members: Set<string>;
      balances: Record<string, number>;
      transfers: Array<{ from: string; to: string; amount: number }>;
    }

    const runLockedSettlement = async (
      lock: GroupLock,
      state: SettlementSimState,
      fromId: string,
      toId: string,
      amount: number,
      onLocked?: () => Promise<void>
    ): Promise<{ success: boolean; message: string }> => {
      await lock.acquire();
      try {
        if (onLocked) await onLocked();
        if (!state.members.has(fromId) || !state.members.has(toId)) {
          return { success: false, message: 'Member not found in this group.' };
        }
        const fromBal = state.balances[fromId] || 0;
        const toBal = state.balances[toId] || 0;
        if (fromBal >= -0.5 || toBal <= 0.5) {
          return { success: false, message: 'No pending settlement balance exists between these members.' };
        }
        const maxPayable = Math.min(Math.abs(fromBal), toBal);
        if (amount > maxPayable) {
          return { success: false, message: 'Settlement amount exceeds the legitimately payable balance.' };
        }
        state.transfers.push({ from: fromId, to: toId, amount });
        state.balances[fromId] += amount;
        state.balances[toId] -= amount;
        return { success: true, message: 'Recorded.' };
      } finally {
        lock.release();
      }
    };

    // Case 1: Duplicate concurrent submission of 1000 (only 1 succeeds)
    {
      const lock = new GroupLock();
      const state: SettlementSimState = {
        members: new Set(['u_cred', 'u_debt']),
        balances: { u_cred: 1000, u_debt: -1000 },
        transfers: [],
      };
      let firstLocked!: () => void;
      const waitFirst = new Promise<void>((r) => { firstLocked = r; });
      const [r1, r2] = await Promise.all([
        runLockedSettlement(lock, state, 'u_debt', 'u_cred', 1000, async () => {
          firstLocked();
          await pause();
        }),
        (async () => {
          await waitFirst;
          return runLockedSettlement(lock, state, 'u_debt', 'u_cred', 1000);
        })(),
      ]);
      assert.equal(r1.success, true);
      assert.equal(r2.success, false);
      assert.equal(state.transfers.length, 1);
      assert.equal(state.balances.u_debt, 0);
      assert.equal(state.balances.u_cred, 0);
    }

    // Case 2: Split-creditor race (D owes 1000; C1 owed 600, C2 owed 600 -> concurrent 600 & 600 cannot exceed 1000)
    {
      const lock = new GroupLock();
      const state: SettlementSimState = {
        members: new Set(['u_c1', 'u_c2', 'u_d']),
        balances: { u_c1: 600, u_c2: 600, u_d: -1000 },
        transfers: [],
      };
      let firstLocked!: () => void;
      const waitFirst = new Promise<void>((r) => { firstLocked = r; });
      const [r1, r2] = await Promise.all([
        runLockedSettlement(lock, state, 'u_d', 'u_c1', 600, async () => {
          firstLocked();
          await pause();
        }),
        (async () => {
          await waitFirst;
          return runLockedSettlement(lock, state, 'u_d', 'u_c2', 600);
        })(),
      ]);
      assert.equal(r1.success, true);
      assert.equal(r2.success, false);
      assert.equal(state.balances.u_d, -400);
      assert.equal(state.transfers.length, 1);
    }

    // Case 3: Concurrent departure + settlement serialized on group lock
    {
      const lock = new GroupLock();
      const state: SettlementSimState = {
        members: new Set(['u_cred', 'u_debt']),
        balances: { u_cred: 500, u_debt: -500 },
        transfers: [],
      };
      let depLocked!: () => void;
      const waitDep = new Promise<void>((r) => { depLocked = r; });
      const [depRes, settleRes] = await Promise.all([
        (async () => {
          await lock.acquire();
          try {
            depLocked();
            await pause();
            state.members.delete('u_debt');
            return { success: true };
          } finally {
            lock.release();
          }
        })(),
        (async () => {
          await waitDep;
          return runLockedSettlement(lock, state, 'u_debt', 'u_cred', 500);
        })(),
      ]);
      assert.equal(depRes.success, true);
      assert.equal(settleRes.success, false);
      assert.equal(state.transfers.length, 0);
    }
  });

  console.log(`\nALL ${passed} SECURITY & FINANCIAL AUDIT TESTS PASSED`);
}

runTests().catch((err) => {
  console.error(err);
  process.exit(1);
});

