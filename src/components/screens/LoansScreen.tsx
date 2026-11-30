import React, { useState, useEffect, useMemo } from 'react';
import { useRoomSplit } from '../../data/store';
import { useLanguage } from '../../i18n';
import {
  isAdminOrCoAdmin,
  canSubmitLoanRepayment,
  canReviewLoanRepayment,
} from '../../utils/permissions';
import {
  getLoanPendingRepaymentsTotal,
  getLoanConfirmedPaidTotal,
  getLoanAvailableToRepay,
  isTransactionBackdated,
} from '../../utils/calculations';
import {
  getTodayIsoDate,
  MAX_DESCRIPTION_LENGTH,
  validateDescription,
  validateTransactionDate,
} from '../../utils/security';
import { ButtonSpinner } from '../ButtonSpinner';

interface LoansScreenProps {
  isNewLoanModalOpen: boolean;
  onCloseNewLoanModal: () => void;
  onOpenNewLoanModal: () => void;
}

export const LoansScreen: React.FC<LoansScreenProps> = ({
  isNewLoanModalOpen,
  onCloseNewLoanModal,
  onOpenNewLoanModal,
}) => {
  const {
    activeGroup,
    currentMember,
    loans,
    loanSummary,
    recordLoan,
    submitLoanRepayment,
    reviewLoanRepayment,
  } = useRoomSplit();
  const { t } = useLanguage();

  const [activeRepayLoanId, setActiveRepayLoanId] = useState<string | null>(null);
  const [repayAmountInput, setRepayAmountInput] = useState<string>('');
  const [repayDateInput, setRepayDateInput] = useState<string>(() => getTodayIsoDate());
  const [repayNoteInput, setRepayNoteInput] = useState<string>('');
  const [repayError, setRepayError] = useState<string>('');
  const [reviewingRepay, setReviewingRepay] = useState<{
    id: string;
    decision: 'confirmed' | 'rejected';
  } | null>(null);

  const [newBorrowerId, setNewBorrowerId] = useState<string>(
    activeGroup
      ? activeGroup.members.find((m) => m.id !== currentMember?.id)?.id || currentMember?.id || ''
      : ''
  );
  const [newLenderId, setNewLenderId] = useState<string>(currentMember?.id || '');
  const [newAmountInput, setNewAmountInput] = useState<string>('');
  const [newDescInput, setNewDescInput] = useState<string>('');
  const [newDateInput, setNewDateInput] = useState<string>(() => getTodayIsoDate());
  const [newLoanDirection, setNewLoanDirection] = useState<'lent' | 'borrowed'>('lent');
  const [newLoanError, setNewLoanError] = useState<string>('');
  const [toastMessage, setToastMessage] = useState<string | null>(null);
  const [loanFilter, setLoanFilter] = useState<'all' | 'active' | 'settled'>('all');
  const [isSubmitting, setIsSubmitting] = useState<boolean>(false);

  useEffect(() => {
    if (isNewLoanModalOpen && activeGroup && currentMember) {
      const otherMember = activeGroup.members.find((m) => m.id !== currentMember.id);
      setNewLoanDirection('lent');
      setNewBorrowerId(otherMember?.id || currentMember.id);
      setNewLenderId(currentMember.id);
      setNewAmountInput('');
      setNewDescInput('');
      setNewDateInput(getTodayIsoDate());
      setNewLoanError('');
    }
  }, [isNewLoanModalOpen, activeGroup?.id, activeGroup?.members.length, currentMember?.id]);

  const groupLoans = useMemo(() => {
    if (!activeGroup) return [];
    return loans.filter((l) => l.groupId === activeGroup.id);
  }, [loans, activeGroup]);

  const filteredLoans = useMemo(() => {
    if (loanFilter === 'active') {
      return groupLoans.filter((l) => l.status !== 'settled' && l.status !== 'written_off');
    }
    if (loanFilter === 'settled') return groupLoans.filter((l) => l.status === 'settled');
    return groupLoans;
  }, [groupLoans, loanFilter]);

  const auditEvents = useMemo(() => {
    const events: {
      id: string;
      kind: 'repayment' | 'issued';
      status?: 'pending' | 'confirmed' | 'rejected';
      title: string;
      subtitle: string;
      amount: number;
      date: string;
      balanceLabel: string;
      sortTime: number;
    }[] = [];

    groupLoans.forEach((loan) => {
      const issuedTs =
        loan.createdAt || parseInt(loan.id.split('-')[1] || '0', 10) || Date.parse(loan.date) || 0;
      events.push({
        id: `issued-${loan.id}`,
        kind: 'issued',
        title: t.loanAgreementTitle,
        subtitle: t.borrowedFrom(loan.borrowerName, loan.lenderName, loan.description),
        amount: loan.originalAmount,
        date: loan.date,
        balanceLabel: t.originalLabel(loan.originalAmount.toLocaleString()),
        sortTime: issuedTs,
      });

      (loan.repayments || []).forEach((rep) => {
        const repTs =
          rep.createdAt || parseInt(rep.id.split('-')[1] || '0', 10) || Date.parse(rep.date) || issuedTs + 1;
        const repStatus = rep.status || 'confirmed';
        const statusLabel = t.repaymentStatusLabels[repStatus];
        const title =
          repStatus === 'confirmed'
            ? rep.remainingAfter === 0
              ? t.fullRepaymentTitle
              : t.partialRepaymentTitle
            : `${t.partialRepaymentTitle} · ${statusLabel}`;

        events.push({
          id: rep.id,
          kind: 'repayment',
          status: repStatus,
          title,
          subtitle: t.returnedTo(loan.borrowerName, loan.lenderName, rep.note),
          amount: rep.amount,
          date: rep.date,
          balanceLabel:
            repStatus === 'confirmed'
              ? t.leftLabel(rep.remainingAfter.toLocaleString())
              : statusLabel,
          sortTime: repTs,
        });
      });
    });

    return events.sort((a, b) => b.sortTime - a.sortTime);
  }, [groupLoans, t]);

  if (!activeGroup || !currentMember) return null;

  const todayIso = getTodayIsoDate();
  const myLoanStats = loanSummary.memberLoanStats[currentMember.id];
  const lentOutTotal = myLoanStats?.lentOutRemaining || 0;
  const lentOutOriginal = myLoanStats?.lentOutOriginal || 0;
  const borrowedTotal = myLoanStats?.borrowedRemaining || 0;
  const borrowedOriginal = myLoanStats?.borrowedOriginal || 0;
  const netLoanBalance = myLoanStats?.netLoanBalance || 0;

  const showToast = (msg: string) => {
    setToastMessage(msg);
    setTimeout(() => setToastMessage(null), 2800);
  };

  const selectedRepayLoan = groupLoans.find((l) => l.id === activeRepayLoanId);
  const selectedAvailableToRepay = selectedRepayLoan
    ? getLoanAvailableToRepay(selectedRepayLoan)
    : 0;
  const selectedPendingTotal = selectedRepayLoan
    ? getLoanPendingRepaymentsTotal(selectedRepayLoan)
    : 0;
  const rawRepayVal = parseFloat(repayAmountInput) || 0;
  const repayVal = Math.round(rawRepayVal * 100) / 100;
  const remainingAfterRepay = selectedRepayLoan
    ? Math.max(0, Math.round((selectedAvailableToRepay - repayVal) * 100) / 100)
    : 0;

  const handleRepaymentSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (isSubmitting) return;
    setRepayError('');

    if (!selectedRepayLoan) return;
    if (repayVal <= 0) {
      setRepayError(t.repaymentAmountInvalidError);
      return;
    }

    const dateCheck = validateTransactionDate(repayDateInput);
    if (!dateCheck.valid) {
      setRepayError(t.futureDateNotAllowedError);
      return;
    }

    if (repayVal > selectedAvailableToRepay + 0.005) {
      setRepayError(
        t.repaymentExceedsBalanceError(
          selectedAvailableToRepay.toLocaleString(),
          activeGroup.currency
        )
      );
      return;
    }

    setIsSubmitting(true);
    try {
      const res = await submitLoanRepayment(
        selectedRepayLoan.id,
        repayVal,
        dateCheck.date,
        repayNoteInput
      );

      if (!res.success) {
        setRepayError(res.message);
        return;
      }

      setActiveRepayLoanId(null);
      showToast(res.message);
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleReviewRepayment = async (
    loanId: string,
    repaymentId: string,
    decision: 'confirmed' | 'rejected'
  ) => {
    if (reviewingRepay) return;
    setReviewingRepay({ id: repaymentId, decision });
    try {
      const res = await reviewLoanRepayment(loanId, repaymentId, decision);
      showToast(res.message);
    } finally {
      setReviewingRepay(null);
    }
  };

  const handleNewLoanSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (isSubmitting) return;
    setNewLoanError('');

    if (newBorrowerId === newLenderId) {
      setNewLoanError(t.loanSamePersonError);
      return;
    }

    const amount = Math.round((parseFloat(newAmountInput) || 0) * 100) / 100;
    if (amount <= 0) {
      setNewLoanError(t.loanAmountInvalidError);
      return;
    }

    const descCheck = validateDescription(newDescInput, {
      required: true,
      requiredMessage: t.loanDescriptionRequiredError,
    });
    if (!descCheck.valid) {
      setNewLoanError(descCheck.message || t.loanDescriptionRequiredError);
      return;
    }

    const dateCheck = validateTransactionDate(newDateInput);
    if (!dateCheck.valid) {
      setNewLoanError(t.futureDateNotAllowedError);
      return;
    }

    setIsSubmitting(true);
    try {
      const res = await recordLoan(
        newBorrowerId,
        newLenderId,
        amount,
        descCheck.value,
        dateCheck.date
      );

      if (!res.success) {
        setNewLoanError(res.message);
        return;
      }

      onCloseNewLoanModal();
      showToast(res.message);
    } finally {
      setIsSubmitting(false);
    }
  };

  // Dynamic quick-repayment fractions derived from remaining debt minus pending repayments
  const calcFraction = (rem: number, pct: number) => {
    if (rem <= 0) return 0;
    const raw = rem * pct;
    const rounded = rem >= 100 ? Math.round(raw) : Math.round(raw * 100) / 100;
    return Math.min(rem, Math.max(0.01, rounded));
  };

  const quickRepayOptions =
    selectedRepayLoan && selectedAvailableToRepay > 0
      ? [
          {
            label: '25%',
            value: calcFraction(selectedAvailableToRepay, 0.25),
          },
          {
            label: '50%',
            value: calcFraction(selectedAvailableToRepay, 0.5),
          },
          {
            label: t.settled100,
            value: selectedAvailableToRepay,
          },
        ]
      : [];

  const filterLabels: Record<'all' | 'active' | 'settled', string> = {
    all: t.filterAll,
    active: t.filterActive,
    settled: t.filterSettled,
  };

  return (
    <div className="flex flex-col w-full gap-2.5 pb-6 text-start">
      {/* Toast */}
      {toastMessage && (
        <div className="fixed top-14 left-1/2 -translate-x-1/2 z-50 bg-inverse-surface text-inverse-on-surface px-3 py-1.5 rounded-full font-medium text-xs shadow-lg flex items-center gap-1.5 animate-in fade-in">
          <span className="material-symbols-outlined text-[14px] text-secondary-fixed">
            check_circle
          </span>
          <span>{toastMessage}</span>
        </div>
      )}

      {/* Personal Loan Balances Summary */}
      <div className="grid grid-cols-2 gap-2 mt-0.5">
        <div className="flex flex-col justify-between p-3 rounded-2xl bg-white/95 shadow-xs border border-black/[0.04]">
          <div className="flex items-center justify-between">
            <span className="text-[9.5px] font-semibold uppercase text-outline tracking-wider">
              {t.lentOut}
            </span>
            <span className="w-5.5 h-5.5 rounded-full bg-emerald-50 flex items-center justify-center text-emerald-700">
              <span className="material-symbols-outlined text-[13px]">arrow_outward</span>
            </span>
          </div>
          <div className="mt-1">
            <span dir="ltr" className="text-base font-bold text-emerald-800">
              {lentOutTotal.toLocaleString()}{' '}
              <span className="text-[9.5px] text-outline font-normal">{activeGroup.currency}</span>
            </span>
            <p className="text-[9px] text-outline mt-0.5">
              {lentOutOriginal > 0
                ? t.returnedProgress(
                    (myLoanStats?.lentOutRepaid || 0).toLocaleString(),
                    lentOutOriginal.toLocaleString()
                  )
                : t.owedToYou}
            </p>
          </div>
        </div>

        <div className="flex flex-col justify-between p-3 rounded-2xl bg-rose-50/70 shadow-xs border border-rose-100">
          <div className="flex items-center justify-between">
            <span className="text-[9.5px] font-semibold uppercase text-rose-800 tracking-wider">
              {t.youOwe}
            </span>
            <span className="w-5.5 h-5.5 rounded-full bg-rose-200/60 text-rose-800 flex items-center justify-center">
              <span className="material-symbols-outlined text-[13px]">call_received</span>
            </span>
          </div>
          <div className="mt-1">
            <span dir="ltr" className="text-base font-bold text-rose-800">
              {borrowedTotal.toLocaleString()}{' '}
              <span className="text-[9.5px] text-rose-700/80 font-normal">{activeGroup.currency}</span>
            </span>
            <p className="text-[9px] text-rose-700/80 mt-0.5">
              {borrowedOriginal > 0
                ? t.paidBackProgress(
                    (myLoanStats?.borrowedRepaid || 0).toLocaleString(),
                    borrowedOriginal.toLocaleString()
                  )
                : t.privateOneOnOneDebt}
            </p>
          </div>
        </div>
      </div>

      {/* Net Loan Position & Group Totals */}
      <div className="p-2.5 rounded-2xl bg-white/95 border border-black/[0.04] shadow-xs flex items-center justify-between gap-2">
        <div>
          <span className="text-[9.5px] font-semibold uppercase text-outline tracking-wider block">
            {t.yourNetLoanPosition}
          </span>
          <span
            dir="ltr"
            className={`text-sm font-bold inline-block ${
              netLoanBalance > 0
                ? 'text-emerald-700'
                : netLoanBalance < 0
                ? 'text-rose-700'
                : 'text-on-surface'
            }`}
          >
            {netLoanBalance > 0 ? '+' : ''}
            {netLoanBalance.toLocaleString()} {activeGroup.currency}
          </span>
          <span className="text-[9.5px] text-outline block">
            {netLoanBalance > 0
              ? t.netOwedToYou
              : netLoanBalance < 0
              ? t.netYouOwe
              : t.allPersonalLoansBalanced}
          </span>
        </div>

        <button
          type="button"
          onClick={onOpenNewLoanModal}
          className="inline-flex items-center gap-1 px-3 py-1.5 rounded-xl bg-primary text-white text-[11px] font-semibold active:scale-95 transition-all shadow-xs cursor-pointer shrink-0"
        >
          <span className="material-symbols-outlined text-[14px]">add</span>
          <span>{t.newLoan}</span>
        </button>
      </div>

      {/* Pairwise Net 1-on-1 Balances */}
      {loanSummary.pairwiseBalances.length > 0 && (
        <div className="space-y-1.5">
          <div className="flex items-center justify-between px-1">
            <span className="text-[11px] font-semibold text-outline uppercase tracking-wider">
              {t.netOneOnOneBalances}
            </span>
            <span className="text-[10px] text-outline">
              {t.activeDebtLabel(`${loanSummary.totalActiveDebt.toLocaleString()} ${activeGroup.currency}`)}
            </span>
          </div>
          <div className="bg-white/95 rounded-2xl shadow-xs border border-black/[0.04] divide-y divide-black/[0.03] overflow-hidden">
            {loanSummary.pairwiseBalances.map((pair) => (
              <div
                key={pair.id}
                className="px-3 py-2 flex items-center justify-between text-xs"
              >
                <div className="flex items-center gap-1.5 min-w-0">
                  <span className="font-semibold text-on-surface truncate">
                    {pair.fromMemberName}
                  </span>
                  <span className="text-[10px] text-outline shrink-0">{t.owesWord}</span>
                  <span className="font-semibold text-primary truncate">
                    {pair.toMemberName}
                  </span>
                </div>
                <span dir="ltr" className="font-bold text-rose-700 shrink-0 ps-2">
                  {pair.amount.toLocaleString()} {activeGroup.currency}
                </span>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Loan Agreements List */}
      <div className="space-y-1.5">
        <div className="flex items-center justify-between px-1">
          <span className="text-[11px] font-semibold text-outline uppercase tracking-wider">
            {t.loanContracts(loanSummary.activeCount)}
          </span>
          <div className="flex items-center gap-1">
            {(['all', 'active', 'settled'] as const).map((f) => (
              <button
                key={f}
                type="button"
                onClick={() => setLoanFilter(f)}
                className={`px-2 py-0.5 rounded-full text-[9.5px] font-semibold cursor-pointer transition-colors ${
                  loanFilter === f
                    ? 'bg-primary text-white'
                    : 'bg-surface-container text-outline hover:text-on-surface'
                }`}
              >
                {filterLabels[f]}
              </button>
            ))}
          </div>
        </div>

        {filteredLoans.length === 0 ? (
          <div className="p-5 text-center bg-white rounded-2xl shadow-xs border border-black/[0.04]">
            <span className="material-symbols-outlined text-2xl text-outline mb-1">handshake</span>
            <p className="text-xs font-semibold">
              {groupLoans.length === 0
                ? t.noPersonalLoans
                : t.noFilteredLoans(filterLabels[loanFilter])}
            </p>
            <p className="text-[10.5px] text-outline mt-0.5">
              {t.tapNewLoanHint}
            </p>
          </div>
        ) : (
          filteredLoans.map((loan) => {
            const isWrittenOff = loan.status === 'written_off';
            const isSettled = loan.status === 'settled' || (!isWrittenOff && loan.remainingAmount <= 0);
            const confirmedPaid = getLoanConfirmedPaidTotal(loan);
            const writtenOffAmt = isWrittenOff ? (loan.writtenOffAmount || 0) : 0;
            const pendingTotal = getLoanPendingRepaymentsTotal(loan);
            const availableToRepay = getLoanAvailableToRepay(loan);
            const progressPct =
              loan.originalAmount > 0
                ? Math.min(100, Math.max(0, Math.round((confirmedPaid / loan.originalAmount) * 100)))
                : 0;
            const isBorrower = canSubmitLoanRepayment(currentMember, loan);
            const isOriginalLender = canReviewLoanRepayment(currentMember, loan);
            const attempts = [...(loan.repayments || [])].sort(
              (a, b) => (b.createdAt || 0) - (a.createdAt || 0)
            );

            return (
              <div
                key={loan.id}
                className="flex flex-col rounded-2xl bg-white/95 p-3 shadow-xs border border-black/[0.04] gap-1.5"
              >
                <div className="flex items-start justify-between">
                  <div className="flex flex-col gap-0.5 min-w-0 pe-2">
                    <div className="flex items-center gap-1.5 flex-wrap">
                      <span
                        className={`text-[9px] font-semibold uppercase tracking-wider ${
                          isWrittenOff ? 'text-amber-800' : 'text-primary'
                        }`}
                      >
                        {isWrittenOff
                          ? t.writtenOffAgreement
                          : isSettled
                          ? t.settledAgreement
                          : t.activeAgreement}{' '}
                        · <span dir="ltr">{loan.date}</span>
                      </span>
                      {isTransactionBackdated(loan.date, loan.createdAt) && (
                        <span className="px-1.5 py-0.2 rounded bg-amber-100 text-amber-900 border border-amber-200 text-[8px] font-semibold">
                          {t.backdatedLabel}
                        </span>
                      )}
                    </div>
                    <h3 className="text-xs font-semibold text-on-surface truncate flex items-center gap-1">
                      <span>{loan.lenderName}</span>
                      <span className="inline-block rtl:rotate-180">→</span>
                      <span>{loan.borrowerName}</span>
                    </h3>
                    <span className="text-[10.5px] text-outline truncate">{loan.description}</span>
                  </div>
                  <div className="flex flex-col items-end gap-1 shrink-0">
                    <span
                      className={`px-2 py-0.5 rounded-full text-[9.5px] font-semibold ${
                        isWrittenOff
                          ? 'bg-amber-100 text-amber-900 border border-amber-200'
                          : isSettled
                          ? 'bg-secondary-container text-secondary'
                          : 'bg-surface-container text-on-surface'
                      }`}
                    >
                      {isWrittenOff
                        ? t.writtenOffBadge
                        : isSettled
                        ? t.settled100
                        : t.pctPaid(progressPct)}
                    </span>
                    {!isWrittenOff && pendingTotal > 0 && isOriginalLender && (
                      <span className="px-1.5 py-0.2 rounded-full bg-amber-100 text-amber-900 text-[8.5px] font-semibold">
                        {t.awaitingYourConfirmation}
                      </span>
                    )}
                  </div>
                </div>

                {/* Metric Split */}
                <div className="flex items-baseline justify-between pt-0.5">
                  <div>
                    <span className="text-[9px] text-outline block font-medium">{t.remaining}</span>
                    <span
                      dir="ltr"
                      className={`text-base font-bold tracking-tight ${
                        isWrittenOff ? 'text-amber-800' : 'text-primary'
                      }`}
                    >
                      {loan.remainingAmount.toLocaleString()}{' '}
                      <span className="text-[11px] text-outline font-normal">
                        {activeGroup.currency}
                      </span>
                    </span>
                  </div>
                  <div className="text-end">
                    <span className="text-[9px] text-outline block font-medium">{t.original}</span>
                    <span dir="ltr" className="text-[11px] font-semibold text-outline">
                      {loan.originalAmount.toLocaleString()} {activeGroup.currency}
                    </span>
                  </div>
                </div>

                {/* Confirmed Paid + Pending / Written-Off Breakdown */}
                <div className="flex items-center justify-between gap-2 text-[9.5px] bg-surface-container-low/70 rounded-lg px-2 py-1 border border-black/[0.03]">
                  <span className="text-emerald-800 font-semibold">
                    {t.confirmedPaidLabel}:{' '}
                    <span dir="ltr">
                      {confirmedPaid.toLocaleString()} {activeGroup.currency}
                    </span>
                  </span>
                  {isWrittenOff && writtenOffAmt > 0 ? (
                    <span className="text-amber-800 font-semibold">
                      {t.writtenOffAmountLabel(
                        `${writtenOffAmt.toLocaleString()} ${activeGroup.currency}`
                      )}
                    </span>
                  ) : pendingTotal > 0 ? (
                    <span className="text-amber-800 font-semibold">
                      {t.pendingTotalLabel}:{' '}
                      <span dir="ltr">
                        {pendingTotal.toLocaleString()} {activeGroup.currency}
                      </span>
                    </span>
                  ) : null}
                </div>

                {/* Progress Bar */}
                <div className="flex flex-col gap-0.5">
                  <div className="w-full h-1.5 rounded-full bg-surface-container overflow-hidden">
                    <div
                      className={`h-full rounded-full transition-all duration-500 ease-out ${
                        isWrittenOff
                          ? 'bg-amber-500'
                          : isSettled
                          ? 'bg-emerald-600'
                          : 'bg-primary'
                      }`}
                      style={{ width: `${progressPct}%` }}
                    ></div>
                  </div>
                  <div className="flex justify-between text-[9.5px] text-outline">
                    <span>{confirmedPaid.toLocaleString()} {t.returnedWord}</span>
                    <span>
                      {isWrittenOff && writtenOffAmt > 0
                        ? t.writtenOffAmountLabel(`${writtenOffAmt.toLocaleString()} ${activeGroup.currency}`)
                        : `${loan.remainingAmount.toLocaleString()} ${t.leftWord}`}
                    </span>
                  </div>
                </div>

                {/* Action: Borrower submits repayment (starts as Pending) */}
                {!isSettled && !isWrittenOff && isBorrower && (
                  availableToRepay > 0 ? (
                    <button
                      type="button"
                      onClick={() => {
                        setActiveRepayLoanId(loan.id);
                        setRepayAmountInput(availableToRepay.toString());
                        setRepayDateInput(getTodayIsoDate());
                        setRepayNoteInput('');
                        setRepayError('');
                      }}
                      className="w-full h-8 mt-0.5 rounded-xl bg-primary text-white text-[11px] font-medium flex items-center justify-center gap-1 active:scale-98 transition-all shadow-xs cursor-pointer"
                    >
                      <span className="material-symbols-outlined text-[14px]">payments</span>
                      <span>{t.submitRepayment}</span>
                    </button>
                  ) : pendingTotal > 0 ? (
                    <div className="p-2 rounded-xl bg-amber-50 border border-amber-200 text-[10.5px] text-amber-900 font-medium text-center">
                      {t.pendingApprovalByLender(loan.lenderName)}
                    </div>
                  ) : null
                )}

                {/* Repayment Attempts History (Pending / Confirmed / Rejected) */}
                {attempts.length > 0 && (
                  <div className="mt-1 pt-1.5 border-t border-black/[0.04] space-y-1">
                    <span className="text-[9.5px] font-semibold uppercase text-outline tracking-wider block">
                      {t.repaymentHistoryTitle} ({attempts.length})
                    </span>
                    <div className="space-y-1">
                      {attempts.map((rep) => {
                        const status = rep.status || 'confirmed';
                        const badgeClass =
                          status === 'confirmed'
                            ? 'bg-emerald-100 text-emerald-800'
                            : status === 'rejected'
                            ? 'bg-rose-100 text-rose-800'
                            : 'bg-amber-100 text-amber-900';

                        return (
                          <div
                            key={rep.id}
                            className="p-2 rounded-xl bg-surface-container-low/70 border border-black/[0.04] flex items-center justify-between gap-2"
                          >
                            <div className="min-w-0">
                              <div className="flex items-center gap-1.5 flex-wrap">
                                <span dir="ltr" className="text-[11px] font-bold text-on-surface">
                                  {rep.amount.toLocaleString()} {activeGroup.currency}
                                </span>
                                <span
                                  className={`px-1.5 py-0.2 rounded-full text-[8.5px] font-semibold ${badgeClass}`}
                                >
                                  {t.repaymentStatusLabels[status]}
                                </span>
                                {isTransactionBackdated(rep.date, rep.createdAt) && (
                                  <span className="px-1.5 py-0.2 rounded-full bg-amber-100 text-amber-900 border border-amber-200 text-[8px] font-semibold">
                                    {t.backdatedLabel}
                                  </span>
                                )}
                              </div>
                              <p className="text-[9.5px] text-outline truncate mt-0.5">
                                <span dir="ltr">{rep.date}</span>
                                {rep.note ? ` · ${rep.note}` : ''}
                              </p>
                            </div>

                            {/* Only original lender can Confirm or Reject pending repayments */}
                            {status === 'pending' && isOriginalLender && (
                              <div className="flex items-center gap-1 shrink-0">
                                <button
                                  type="button"
                                  disabled={reviewingRepay?.id === rep.id}
                                  onClick={() => handleReviewRepayment(loan.id, rep.id, 'confirmed')}
                                  className="h-6.5 px-2 rounded-lg bg-emerald-700 hover:bg-emerald-800 text-white text-[10px] font-semibold flex items-center gap-1 cursor-pointer disabled:opacity-65 disabled:cursor-not-allowed"
                                >
                                  {reviewingRepay?.id === rep.id && reviewingRepay.decision === 'confirmed' ? (
                                    <>
                                      <ButtonSpinner className="w-3 h-3" />
                                      <span>{t.processingLabel}</span>
                                    </>
                                  ) : (
                                    <>
                                      <span className="material-symbols-outlined text-[12px]">check</span>
                                      <span>{t.confirmBtn}</span>
                                    </>
                                  )}
                                </button>
                                <button
                                  type="button"
                                  disabled={reviewingRepay?.id === rep.id}
                                  onClick={() => handleReviewRepayment(loan.id, rep.id, 'rejected')}
                                  className="h-6.5 px-2 rounded-lg bg-rose-50 hover:bg-rose-100 border border-rose-200 text-rose-800 text-[10px] font-semibold flex items-center gap-1 cursor-pointer disabled:opacity-65 disabled:cursor-not-allowed"
                                >
                                  {reviewingRepay?.id === rep.id && reviewingRepay.decision === 'rejected' ? (
                                    <>
                                      <ButtonSpinner className="w-3 h-3 text-rose-800" />
                                      <span>{t.processingLabel}</span>
                                    </>
                                  ) : (
                                    <>
                                      <span className="material-symbols-outlined text-[12px]">close</span>
                                      <span>{t.rejectBtn}</span>
                                    </>
                                  )}
                                </button>
                              </div>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  </div>
                )}
              </div>
            );
          })
        )}
      </div>

      {/* Audit History Timeline */}
      <div className="flex flex-col gap-1.5 pt-1">
        <div className="flex items-center justify-between px-1">
          <span className="text-[11px] font-semibold text-outline uppercase tracking-wider">
            {t.loanAuditLedger}
          </span>
          <div className="flex items-center gap-2 text-[10px] text-outline font-medium">
            {(loanSummary.totalWrittenOffDebt || 0) > 0 && (
              <span className="text-amber-800">
                {t.totalWrittenOffLabel(
                  `${(loanSummary.totalWrittenOffDebt || 0).toLocaleString()} ${activeGroup.currency}`
                )}
              </span>
            )}
            <span>
              {t.repaidTotalLabel(`${loanSummary.totalRepaid.toLocaleString()} ${activeGroup.currency}`)}
            </span>
          </div>
        </div>

        <div className="flex flex-col gap-1.5">
          {auditEvents.length === 0 ? (
            <div className="p-4 text-center bg-white/95 rounded-2xl shadow-xs border border-black/[0.04] text-xs text-outline">
              {t.noLoanTransactions}
            </div>
          ) : (
            auditEvents.map((ev) => {
              const iconBoxClass =
                ev.kind === 'issued'
                  ? 'bg-surface-container text-primary'
                  : ev.status === 'rejected'
                  ? 'bg-rose-100 text-rose-800'
                  : ev.status === 'pending'
                  ? 'bg-amber-100 text-amber-800'
                  : 'bg-emerald-100 text-emerald-800';
              const iconName =
                ev.kind === 'issued'
                  ? 'contract'
                  : ev.status === 'rejected'
                  ? 'cancel'
                  : ev.status === 'pending'
                  ? 'schedule'
                  : 'check_circle';
              const amountColorClass =
                ev.kind === 'issued'
                  ? 'text-rose-700'
                  : ev.status === 'rejected'
                  ? 'text-outline line-through'
                  : ev.status === 'pending'
                  ? 'text-amber-800'
                  : 'text-emerald-700';

              return (
                <div
                  key={ev.id}
                  className="flex items-start gap-2.5 p-2.5 rounded-2xl bg-white/95 shadow-xs border border-black/[0.04]"
                >
                  <div
                    className={`w-7 h-7 rounded-lg flex items-center justify-center shrink-0 mt-0.5 ${iconBoxClass}`}
                  >
                    <span className="material-symbols-outlined text-[15px]">{iconName}</span>
                  </div>
                  <div className="flex-1 min-w-0">
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex items-center gap-1.5 min-w-0">
                        <span className="text-xs font-semibold text-on-surface truncate">
                          {ev.title}
                        </span>
                        {isTransactionBackdated(ev.date, ev.sortTime) && (
                          <span className="px-1.5 py-0.2 rounded bg-amber-100 text-amber-900 border border-amber-200 text-[8px] font-semibold shrink-0">
                            {t.backdatedLabel}
                          </span>
                        )}
                      </div>
                      <span dir="ltr" className={`text-xs font-semibold shrink-0 ${amountColorClass}`}>
                        {ev.kind === 'repayment' ? '+' : '-'}
                        {ev.amount.toLocaleString()} {activeGroup.currency}
                      </span>
                    </div>
                    <p className="text-[10.5px] text-outline truncate mt-0.5">{ev.subtitle}</p>
                    <div className="flex items-center justify-between mt-1 pt-0.5 text-[9.5px] text-outline">
                      <span dir="ltr">{ev.date}</span>
                      <span className="font-semibold text-on-surface">
                        {ev.balanceLabel}
                        {ev.kind === 'issued' || ev.status === 'confirmed'
                          ? ` ${activeGroup.currency}`
                          : ''}
                      </span>
                    </div>
                  </div>
                </div>
              );
            })
          )}
        </div>
      </div>

      {/* MODAL: Submit Repayment (Borrower) */}
      {selectedRepayLoan && (
        <div className="fixed inset-0 z-50 flex items-end justify-center">
          <div
            className="fixed inset-0 bg-black/30 backdrop-blur-xs"
            onClick={() => setActiveRepayLoanId(null)}
          />
          <div className="relative w-full max-w-md bg-white rounded-t-2xl p-4 shadow-xl flex flex-col gap-2.5 z-10 animate-in slide-in-from-bottom duration-200 border-t border-black/[0.05] text-start">
            <div className="w-8 h-1 bg-surface-container-highest rounded-full mx-auto -mt-0.5 mb-1"></div>
            <div className="flex items-center justify-between pb-1 border-b border-black/[0.04]">
              <div>
                <span className="text-[10px] font-semibold uppercase text-primary flex items-center gap-1">
                  <span>{selectedRepayLoan.borrowerName}</span>
                  <span className="inline-block rtl:rotate-180">→</span>
                  <span>{selectedRepayLoan.lenderName}</span>
                </span>
                <h3 className="text-sm font-bold text-on-surface">{t.submitRepayment}</h3>
              </div>
              <button
                type="button"
                onClick={() => setActiveRepayLoanId(null)}
                className="w-7 h-7 rounded-full bg-surface-container flex items-center justify-center text-outline hover:text-on-surface cursor-pointer"
              >
                <span className="material-symbols-outlined text-[16px]">close</span>
              </button>
            </div>

            {repayError && (
              <div className="p-2.5 rounded-xl bg-error-container text-on-error-container text-xs font-medium">
                {repayError}
              </div>
            )}

            <div className="flex items-center justify-between text-[10.5px] px-2.5 py-1.5 rounded-xl bg-amber-50 border border-amber-200 text-amber-900">
              <span>
                {t.availableToRepayLabel(
                  `${selectedAvailableToRepay.toLocaleString()} ${activeGroup.currency}`
                )}
              </span>
              {selectedPendingTotal > 0 && (
                <span className="font-semibold">
                  {t.pendingTotalLabel}: {selectedPendingTotal.toLocaleString()}
                </span>
              )}
            </div>

            {quickRepayOptions.length > 0 && (
              <div className="grid grid-cols-3 gap-1.5">
                {quickRepayOptions.map((opt, idx) => (
                  <button
                    key={idx}
                    type="button"
                    onClick={() => setRepayAmountInput(opt.value.toString())}
                    className="py-1.5 rounded-lg bg-surface-container text-xs font-semibold text-on-surface hover:bg-surface-container-high transition-colors cursor-pointer"
                  >
                    {opt.value.toLocaleString()} ({opt.label})
                  </button>
                ))}
              </div>
            )}

            <div className="grid grid-cols-3 gap-2">
              <div className="col-span-2">
                <label className="text-[11px] font-semibold text-on-surface block mb-0.5">
                  {t.repaymentAmount} ({activeGroup.currency})
                </label>
                <div className="flex items-center px-3 py-1.5 rounded-xl bg-surface-container-low border border-black/[0.04]">
                  <input
                    type="number"
                    min="0.01"
                    step="any"
                    max={selectedAvailableToRepay}
                    value={repayAmountInput}
                    onChange={(e) => setRepayAmountInput(e.target.value)}
                    className="w-full bg-transparent text-base font-bold text-on-surface outline-none"
                  />
                  <span className="text-xs font-semibold text-outline ms-1">
                    {activeGroup.currency}
                  </span>
                </div>
              </div>

              <div>
                <label className="text-[11px] font-semibold text-on-surface block mb-0.5">
                  {t.repaymentDateLabel}
                </label>
                <input
                  type="date"
                  max={todayIso}
                  value={repayDateInput}
                  onChange={(e) => setRepayDateInput(e.target.value)}
                  className="w-full h-10 px-2 rounded-xl bg-surface-container-low text-[11px] font-medium text-on-surface outline-none border border-black/[0.04]"
                />
              </div>
            </div>

            <div>
              <label className="text-[11px] font-semibold text-on-surface block mb-0.5">
                {t.noteOptional}
              </label>
              <input
                type="text"
                value={repayNoteInput}
                onChange={(e) => setRepayNoteInput(e.target.value)}
                placeholder={t.noteCashPlaceholder}
                className="w-full h-8 px-2.5 rounded-xl bg-surface-container-low text-xs text-on-surface outline-none border border-black/[0.04]"
              />
            </div>

            <div className="p-2.5 rounded-xl bg-surface-container-low text-xs font-mono text-on-surface border border-black/[0.03]">
              {t.debtLeftPreview(
                selectedAvailableToRepay.toLocaleString(),
                repayVal.toLocaleString(),
                `${remainingAfterRepay.toLocaleString()} ${activeGroup.currency}`
              )}
            </div>

            <button
              type="button"
              disabled={isSubmitting}
              onClick={handleRepaymentSubmit}
              className="w-full h-9.5 rounded-xl bg-primary hover:bg-primary-container text-white text-xs font-semibold flex items-center justify-center gap-1.5 active:scale-98 transition-all shadow-xs cursor-pointer disabled:opacity-65 disabled:cursor-not-allowed"
            >
              {isSubmitting ? (
                <>
                  <ButtonSpinner />
                  <span>{t.processingLabel}</span>
                </>
              ) : (
                <>
                  <span className="material-symbols-outlined text-[16px]">send</span>
                  <span>{t.submitRepayment}</span>
                </>
              )}
            </button>
          </div>
        </div>
      )}

      {/* MODAL: New Loan */}
      {isNewLoanModalOpen && (
        <div className="fixed inset-0 z-50 flex items-end justify-center">
          <div
            className="fixed inset-0 bg-black/30 backdrop-blur-xs"
            onClick={onCloseNewLoanModal}
          />
          <div className="relative w-full max-w-md bg-white rounded-t-2xl p-4 shadow-xl flex flex-col gap-2.5 z-10 animate-in slide-in-from-bottom duration-200 border-t border-black/[0.05] text-start">
            <div className="w-8 h-1 bg-surface-container-highest rounded-full mx-auto -mt-0.5 mb-1"></div>
            <div className="flex items-center justify-between pb-1 border-b border-black/[0.04]">
              <div>
                <span className="text-[10px] font-semibold uppercase text-secondary">
                  {t.oneOnOneContract}
                </span>
                <h3 className="text-sm font-bold text-on-surface">{t.recordNewLoan}</h3>
              </div>
              <button
                type="button"
                onClick={onCloseNewLoanModal}
                className="w-7 h-7 rounded-full bg-surface-container flex items-center justify-center text-outline hover:text-on-surface cursor-pointer"
              >
                <span className="material-symbols-outlined text-[16px]">close</span>
              </button>
            </div>

            {newLoanError && (
              <div className="p-2.5 rounded-xl bg-error-container text-on-error-container text-xs font-medium">
                {newLoanError}
              </div>
            )}

            <form onSubmit={handleNewLoanSubmit} className="space-y-2.5">
              {isAdminOrCoAdmin(currentMember) ? (
                <div className="grid grid-cols-2 gap-2">
                  <div>
                    <label className="text-[10.5px] font-semibold text-on-surface block mb-0.5">
                      {t.borrower}
                    </label>
                    <select
                      value={newBorrowerId}
                      onChange={(e) => setNewBorrowerId(e.target.value)}
                      className="w-full h-8.5 px-2 rounded-xl bg-surface-container-low text-xs text-on-surface outline-none border border-black/[0.04]"
                    >
                      {activeGroup.members.map((m) => (
                        <option key={m.id} value={m.id}>
                          {m.name} {m.id === currentMember.id ? `(${t.youBadge})` : ''}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div>
                    <label className="text-[10.5px] font-semibold text-on-surface block mb-0.5">
                      {t.lender}
                    </label>
                    <select
                      value={newLenderId}
                      onChange={(e) => setNewLenderId(e.target.value)}
                      className="w-full h-8.5 px-2 rounded-xl bg-surface-container-low text-xs text-on-surface outline-none border border-black/[0.04]"
                    >
                      {activeGroup.members.map((m) => (
                        <option key={m.id} value={m.id}>
                          {m.name} {m.id === currentMember.id ? `(${t.youBadge})` : ''}
                        </option>
                      ))}
                    </select>
                  </div>
                </div>
              ) : (
                <div className="space-y-2">
                  <div>
                    <label className="text-[10.5px] font-semibold text-on-surface block mb-1">
                      {t.loanDirectionLabel}
                    </label>
                    <div className="grid grid-cols-2 gap-1.5 bg-surface-container-low p-0.5 rounded-xl border border-black/[0.04]">
                      <button
                        type="button"
                        onClick={() => {
                          const other = activeGroup.members.find((m) => m.id !== currentMember.id);
                          setNewLoanDirection('lent');
                          setNewLenderId(currentMember.id);
                          setNewBorrowerId(other?.id || '');
                        }}
                        className={`h-8 rounded-lg text-xs font-semibold transition-all cursor-pointer ${
                          newLoanDirection === 'lent'
                            ? 'bg-primary text-white shadow-xs'
                            : 'text-outline hover:text-on-surface'
                        }`}
                      >
                        {t.iLentMoney}
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          const other = activeGroup.members.find((m) => m.id !== currentMember.id);
                          setNewLoanDirection('borrowed');
                          setNewBorrowerId(currentMember.id);
                          setNewLenderId(other?.id || '');
                        }}
                        className={`h-8 rounded-lg text-xs font-semibold transition-all cursor-pointer ${
                          newLoanDirection === 'borrowed'
                            ? 'bg-primary text-white shadow-xs'
                            : 'text-outline hover:text-on-surface'
                        }`}
                      >
                        {t.iBorrowedMoney}
                      </button>
                    </div>
                  </div>
                  <div>
                    <label className="text-[10.5px] font-semibold text-on-surface block mb-0.5">
                      {newLoanDirection === 'lent' ? t.borrower : t.lender}
                    </label>
                    <select
                      value={newLoanDirection === 'lent' ? newBorrowerId : newLenderId}
                      onChange={(e) => {
                        if (newLoanDirection === 'lent') {
                          setNewBorrowerId(e.target.value);
                          setNewLenderId(currentMember.id);
                        } else {
                          setNewLenderId(e.target.value);
                          setNewBorrowerId(currentMember.id);
                        }
                      }}
                      className="w-full h-8.5 px-2 rounded-xl bg-surface-container-low text-xs text-on-surface outline-none border border-black/[0.04]"
                    >
                      {activeGroup.members
                        .filter((m) => m.id !== currentMember.id)
                        .map((m) => {
                          const tag =
                            (m.universityStage ? t.stageOptions[m.universityStage] : '') ||
                            m.roomNumber ||
                            (m.username ? `@${m.username}` : '');
                          return (
                            <option key={m.id} value={m.id}>
                              {m.name}{tag ? ` (${tag})` : ''}
                            </option>
                          );
                        })}
                    </select>
                  </div>
                </div>
              )}

              <div className="grid grid-cols-2 gap-2">
                <div>
                  <label className="text-[10.5px] font-semibold text-on-surface block mb-0.5">
                    {t.amountLabel} ({activeGroup.currency}) *
                  </label>
                  <input
                    type="number"
                    required
                    min="1"
                    step="any"
                    placeholder="10000"
                    value={newAmountInput}
                    onChange={(e) => setNewAmountInput(e.target.value)}
                    className="w-full h-8.5 px-2.5 rounded-xl bg-surface-container-low text-xs font-semibold text-on-surface outline-none border border-black/[0.04]"
                  />
                </div>
                <div>
                  <label className="text-[10.5px] font-semibold text-on-surface block mb-0.5">
                    {t.dateLabel}
                  </label>
                  <input
                    type="date"
                    max={todayIso}
                    value={newDateInput}
                    onChange={(e) => setNewDateInput(e.target.value)}
                    className="w-full h-8.5 px-2.5 rounded-xl bg-surface-container-low text-xs text-on-surface outline-none border border-black/[0.04]"
                  />
                </div>
              </div>

              <div>
                <label className="text-[10.5px] font-semibold text-on-surface block mb-0.5">
                  {t.reasonItem}
                </label>
                <input
                  type="text"
                  required
                  maxLength={MAX_DESCRIPTION_LENGTH}
                  value={newDescInput}
                  onChange={(e) => setNewDescInput(e.target.value)}
                  placeholder={t.reasonPlaceholder}
                  className="w-full h-8.5 px-2.5 rounded-xl bg-surface-container-low text-xs text-on-surface outline-none border border-black/[0.04]"
                />
              </div>

              <button
                type="submit"
                disabled={isSubmitting}
                className="w-full h-9.5 rounded-xl bg-primary hover:bg-primary-container text-white text-xs font-semibold flex items-center justify-center gap-1.5 active:scale-98 transition-all shadow-xs cursor-pointer disabled:opacity-65 disabled:cursor-not-allowed"
              >
                {isSubmitting ? (
                  <>
                    <ButtonSpinner />
                    <span>{t.savingLabel}</span>
                  </>
                ) : (
                  <>
                    <span className="material-symbols-outlined text-[16px]">add_circle</span>
                    <span>{t.savePrivateLoan}</span>
                  </>
                )}
              </button>
            </form>
          </div>
        </div>
      )}
    </div>
  );
};
