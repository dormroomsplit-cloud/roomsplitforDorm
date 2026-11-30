import React, { useState, useEffect } from 'react';
import { useRoomSplit } from '../../data/store';
import { expenseReferencesDepartedMember } from '../../data/storeLogic';
import { Expense, ExpenseInput, ExpensePayerAllocation, PaymentSourceType } from '../../types';
import { useLanguage } from '../../i18n';
import { canModifyExpense } from '../../utils/permissions';
import { isTransactionBackdated } from '../../utils/calculations';
import {
  getTodayIsoDate,
  MAX_DESCRIPTION_LENGTH,
  validateDescription,
  validateTransactionDate,
} from '../../utils/security';
import { ButtonSpinner } from '../ButtonSpinner';

interface ExpensesScreenProps {
  isAddDrawerOpen: boolean;
  onCloseAddDrawer: () => void;
  onOpenAddDrawer: () => void;
}

type DrawerPaymentMode = 'group_fund' | 'personal' | 'multi';

function getMemberPaidInExpense(expense: Expense, memberId: string): number {
  if (Array.isArray(expense.personalAllocations) && expense.personalAllocations.length > 0) {
    return expense.personalAllocations
      .filter((a) => a.memberId === memberId)
      .reduce((sum, a) => sum + (a.amount || 0), 0);
  }
  if (expense.personalPayerId === memberId) {
    return expense.paidPersonally || 0;
  }
  return 0;
}

export const ExpensesScreen: React.FC<ExpensesScreenProps> = ({
  isAddDrawerOpen,
  onCloseAddDrawer,
  onOpenAddDrawer,
}) => {
  const {
    activeGroup,
    currentMember,
    expenses,
    financialSummary,
    fundBreakdowns,
    addExpense,
    updateExpense,
    deleteExpense,
  } = useRoomSplit();
  const { t } = useLanguage();

  // Add / Edit Expense drawer state
  const [editingExpense, setEditingExpense] = useState<Expense | null>(null);
  const [selectedFundId, setSelectedFundId] = useState<string>('');
  const [amountInput, setAmountInput] = useState<string>('');
  const [descInput, setDescInput] = useState<string>('');
  const [dateInput, setDateInput] = useState<string>(() => getTodayIsoDate());
  const [purchaserId, setPurchaserId] = useState<string>(currentMember?.id || '');
  const [paymentMode, setPaymentMode] = useState<DrawerPaymentMode>('group_fund');
  const [personalPayerId, setPersonalPayerId] = useState<string>(currentMember?.id || '');
  const [fundPortionInput, setFundPortionInput] = useState<string>('0');
  const [memberAllocInputs, setMemberAllocInputs] = useState<Record<string, string>>({});
  const [selectedMemberIds, setSelectedMemberIds] = useState<string[]>(
    activeGroup ? activeGroup.members.map((m) => m.id) : []
  );
  const [splitMode, setSplitMode] = useState<'all' | 'custom'>('all');
  const [formError, setFormError] = useState<string>('');
  const [toastMessage, setToastMessage] = useState<string | null>(null);
  const [isSubmitting, setIsSubmitting] = useState<boolean>(false);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);

  useEffect(() => {
    if (isAddDrawerOpen && !editingExpense && activeGroup && currentMember) {
      const primaryAvail = Math.min(
        financialSummary.remainingGroupFund,
        fundBreakdowns.byFundId[fundBreakdowns.primaryFund.id]?.availableBalance ??
          financialSummary.remainingGroupFund
      );
      setSelectedFundId(fundBreakdowns.primaryFund.id);
      setAmountInput('');
      setDescInput('');
      setDateInput(getTodayIsoDate());
      setPurchaserId(currentMember.id);
      setPaymentMode(primaryAvail > 0 ? 'group_fund' : 'personal');
      setPersonalPayerId(currentMember.id);
      setFundPortionInput('0');
      setMemberAllocInputs({});
      setSelectedMemberIds(activeGroup.members.map((m) => m.id));
      setSplitMode('all');
      setFormError('');
    }
  }, [isAddDrawerOpen, editingExpense, activeGroup?.id, activeGroup?.members.length, currentMember?.id, fundBreakdowns.primaryFund.id]);

  if (!activeGroup || !currentMember) return null;

  const amountVal = parseFloat(amountInput) || 0;
  const activeFundSummary =
    fundBreakdowns.byFundId[selectedFundId] ||
    fundBreakdowns.byFundId[fundBreakdowns.primaryFund.id];
  const baseFundAvailable = activeFundSummary
    ? Math.min(financialSummary.remainingGroupFund, activeFundSummary.availableBalance)
    : financialSummary.remainingGroupFund;
  const isEditingSameFund = Boolean(
    editingExpense &&
      activeFundSummary &&
      ((editingExpense.fundId && editingExpense.fundId === activeFundSummary.fund.id) ||
        (!editingExpense.fundId && activeFundSummary.fund.isPrimary))
  );
  const effectiveRemainingFund =
    Math.round(
      (baseFundAvailable + (isEditingSameFund ? editingExpense?.paidFromGroupFund || 0 : 0)) * 100
    ) / 100;

  const isLockedDepartedExpense = Boolean(
    editingExpense && expenseReferencesDepartedMember(activeGroup, editingExpense)
  );

  const currentParticipants =
    isLockedDepartedExpense && editingExpense
      ? editingExpense.sharedMemberIds
      : splitMode === 'all'
      ? activeGroup.members.map((m) => m.id)
      : selectedMemberIds;
  const perPerson =
    currentParticipants.length > 0 ? Math.round(amountVal / currentParticipants.length) : 0;

  // Compute live allocation totals in multi mode
  const multiFundNum = Math.max(0, parseFloat(fundPortionInput) || 0);
  const multiMemberEntries = activeGroup.members.map((m) => ({
    member: m,
    raw: memberAllocInputs[m.id] ?? '',
    amount: parseFloat(memberAllocInputs[m.id] || '0') || 0,
  }));
  const multiPersonalTotal =
    Math.round(
      multiMemberEntries.reduce((sum, entry) => sum + Math.max(0, entry.amount), 0) * 100
    ) / 100;
  const multiTotalAllocated = Math.round((multiFundNum + multiPersonalTotal) * 100) / 100;
  const multiRemaining = Math.round((amountVal - multiTotalAllocated) * 100) / 100;

  const showToast = (msg: string) => {
    setToastMessage(msg);
    setTimeout(() => setToastMessage(null), 2800);
  };

  const handleCloseDrawer = () => {
    setEditingExpense(null);
    setFormError('');
    onCloseAddDrawer();
  };

  const handleToggleMember = (memberId: string) => {
    if (selectedMemberIds.includes(memberId)) {
      if (selectedMemberIds.length === 1) return;
      setSelectedMemberIds(selectedMemberIds.filter((id) => id !== memberId));
    } else {
      setSelectedMemberIds([...selectedMemberIds, memberId]);
    }
  };

  const handleOpenNewDrawer = () => {
    const primaryAvail = Math.min(
      financialSummary.remainingGroupFund,
      fundBreakdowns.byFundId[fundBreakdowns.primaryFund.id]?.availableBalance ??
        financialSummary.remainingGroupFund
    );
    setEditingExpense(null);
    setSelectedFundId(fundBreakdowns.primaryFund.id);
    setAmountInput('');
    setDescInput('');
    setDateInput(getTodayIsoDate());
    setPurchaserId(currentMember.id);
    setPaymentMode(primaryAvail > 0 ? 'group_fund' : 'personal');
    setPersonalPayerId(currentMember.id);
    setFundPortionInput('0');
    setMemberAllocInputs({});
    setSelectedMemberIds(activeGroup.members.map((m) => m.id));
    setSplitMode('all');
    setFormError('');
    onOpenAddDrawer();
  };

  const handleStartEditExpense = (expense: Expense) => {
    setConfirmDeleteId(null);
    setEditingExpense(expense);
    setSelectedFundId(expense.fundId || fundBreakdowns.primaryFund.id);
    setAmountInput(expense.amount.toString());
    setDescInput(expense.description);
    setDateInput(expense.date);

    const resolvedPurchaser =
      expense.purchaserId && activeGroup.members.some((m) => m.id === expense.purchaserId)
        ? expense.purchaserId
        : expense.personalPayerId && activeGroup.members.some((m) => m.id === expense.personalPayerId)
        ? expense.personalPayerId
        : currentMember.id;
    setPurchaserId(resolvedPurchaser);

    const allMemberIds = activeGroup.members.map((m) => m.id);
    const sameAsAll =
      expense.sharedMemberIds.length === allMemberIds.length &&
      allMemberIds.every((id) => expense.sharedMemberIds.includes(id));
    setSplitMode(sameAsAll ? 'all' : 'custom');
    setSelectedMemberIds(
      expense.sharedMemberIds.filter((id) => allMemberIds.includes(id)).length > 0
        ? expense.sharedMemberIds.filter((id) => allMemberIds.includes(id))
        : allMemberIds
    );

    const allocs: ExpensePayerAllocation[] =
      Array.isArray(expense.personalAllocations) && expense.personalAllocations.length > 0
        ? expense.personalAllocations
        : expense.personalPayerId && expense.paidPersonally > 0
        ? [
            {
              memberId: expense.personalPayerId,
              memberName: expense.personalPayerName || '',
              amount: expense.paidPersonally,
            },
          ]
        : [];

    const allocMap: Record<string, string> = {};
    allocs.forEach((a) => {
      if (a.amount > 0) allocMap[a.memberId] = a.amount.toString();
    });
    setMemberAllocInputs(allocMap);
    setFundPortionInput((expense.paidFromGroupFund || 0).toString());
    setPersonalPayerId(allocs[0]?.memberId || expense.personalPayerId || currentMember.id);

    if (expense.paidFromGroupFund > 0 && expense.paidPersonally === 0) {
      setPaymentMode('group_fund');
    } else if (expense.paidFromGroupFund === 0 && allocs.length === 1) {
      setPaymentMode('personal');
    } else {
      setPaymentMode('multi');
    }

    setFormError('');
    onOpenAddDrawer();
  };

  const handleSwitchToMultiMode = (keepPersonalChoice: boolean) => {
    if (paymentMode === 'multi') return;
    if (keepPersonalChoice && amountVal > 0) {
      setFundPortionInput('0');
      setMemberAllocInputs({
        [personalPayerId || currentMember.id]: amountVal.toString(),
      });
    } else {
      const available = Math.min(amountVal, Math.max(0, effectiveRemainingFund));
      const remainder = Math.max(0, Math.round((amountVal - available) * 100) / 100);
      setFundPortionInput(available > 0 ? available.toString() : '0');
      if (remainder > 0) {
        setMemberAllocInputs({
          [personalPayerId || currentMember.id]: remainder.toString(),
        });
      }
    }
    setPaymentMode('multi');
  };

  const handleFillRemainingForMember = (memberId: string) => {
    if (amountVal <= 0) return;
    const currentAmt = Math.max(0, parseFloat(memberAllocInputs[memberId] || '0') || 0);
    const otherPersonal = multiPersonalTotal - currentAmt;
    const targetAmt = Math.max(0, Math.round((amountVal - multiFundNum - otherPersonal) * 100) / 100);
    setMemberAllocInputs((prev) => ({
      ...prev,
      [memberId]: targetAmt > 0 ? targetAmt.toString() : '',
    }));
  };

  const handleSubmitExpense = async (e: React.FormEvent) => {
    e.preventDefault();
    if (isSubmitting) return;
    setFormError('');

    if (amountVal <= 0 || !Number.isFinite(amountVal)) {
      setFormError(t.expenseAmountRequiredError);
      return;
    }
    const descCheck = validateDescription(descInput, {
      required: true,
      requiredMessage: t.expenseDescriptionRequiredError,
    });
    if (!descCheck.valid) {
      setFormError(descCheck.message || t.expenseDescriptionRequiredError);
      return;
    }

    const dateCheck = validateTransactionDate(dateInput);
    if (!dateCheck.valid) {
      setFormError(t.futureDateNotAllowedError);
      return;
    }

    let payload: ExpenseInput;
    if (isLockedDepartedExpense && editingExpense) {
      payload = {
        fundId: editingExpense.fundId,
        fundName: editingExpense.fundName,
        amount: editingExpense.amount,
        description: descCheck.value,
        date: dateInput,
        sharedMemberIds: editingExpense.sharedMemberIds,
        paymentSource: editingExpense.paymentSource,
        paidFromGroupFund: editingExpense.paidFromGroupFund,
        purchaserId: editingExpense.purchaserId,
        purchaserName: editingExpense.purchaserName,
        personalPayerId: editingExpense.personalPayerId,
        personalPayerName: editingExpense.personalPayerName,
        personalAllocations: editingExpense.personalAllocations,
        paidPersonally: editingExpense.paidPersonally,
      };
    } else {
      const participants =
        splitMode === 'all' ? activeGroup.members.map((m) => m.id) : selectedMemberIds;
      if (participants.length === 0) {
        setFormError(t.expenseParticipantRequiredError);
        return;
      }

      const purchaserMember =
        activeGroup.members.find((m) => m.id === purchaserId) || currentMember;

      let paidFromGroupFund = 0;
      let paidPersonally = 0;
      let personalAllocations: ExpensePayerAllocation[] = [];
      let resolvedSource: PaymentSourceType = 'group_fund';

      if (paymentMode === 'group_fund') {
        paidFromGroupFund = Math.round(amountVal * 100) / 100;
        paidPersonally = 0;
        resolvedSource = 'group_fund';
      } else if (paymentMode === 'personal') {
        const payerMember = activeGroup.members.find((m) => m.id === personalPayerId);
        if (!payerMember) {
          setFormError(t.expensePayerRequiredError);
          return;
        }
        paidFromGroupFund = 0;
        paidPersonally = Math.round(amountVal * 100) / 100;
        personalAllocations = [
          {
            memberId: payerMember.id,
            memberName: payerMember.name,
            amount: paidPersonally,
          },
        ];
        resolvedSource = 'personal';
      } else {
        const rawFund = fundPortionInput.trim() === '' ? 0 : Number(fundPortionInput);
        if (!Number.isFinite(rawFund) || rawFund < 0) {
          setFormError(t.expenseFundAllocInvalidError);
          return;
        }
        paidFromGroupFund = Math.round(rawFund * 100) / 100;

        for (const m of activeGroup.members) {
          const rawStr = (memberAllocInputs[m.id] ?? '').trim();
          if (!rawStr) continue;
          const parsed = Number(rawStr);
          if (!Number.isFinite(parsed) || parsed < 0) {
            setFormError(t.expenseMemberAllocInvalidError(m.name));
            return;
          }
          const rounded = Math.round(parsed * 100) / 100;
          if (rounded > 0) {
            personalAllocations.push({
              memberId: m.id,
              memberName: m.name,
              amount: rounded,
            });
            paidPersonally = Math.round((paidPersonally + rounded) * 100) / 100;
          }
        }

        if (Math.abs(paidFromGroupFund + paidPersonally - amountVal) > 0.01) {
          setFormError(
            t.expenseAllocationMismatchError(
              (paidFromGroupFund + paidPersonally).toLocaleString(),
              amountVal.toLocaleString(),
              activeGroup.currency
            )
          );
          return;
        }

        resolvedSource =
          paidFromGroupFund > 0 && paidPersonally > 0
            ? 'split_group_personal'
            : paidFromGroupFund > 0
            ? 'group_fund'
            : 'personal';
      }

      payload = {
        fundId: paidFromGroupFund > 0 && activeFundSummary ? activeFundSummary.fund.id : undefined,
        fundName: paidFromGroupFund > 0 && activeFundSummary ? activeFundSummary.fund.name : undefined,
        amount: Math.round(amountVal * 100) / 100,
        description: descInput.trim(),
        date: dateInput,
        sharedMemberIds: participants,
        paymentSource: resolvedSource,
        paidFromGroupFund,
        purchaserId: purchaserMember.id,
        purchaserName: purchaserMember.name,
        personalPayerId: personalAllocations[0]?.memberId,
        personalPayerName:
          personalAllocations.length === 1
            ? personalAllocations[0].memberName
            : personalAllocations.length > 1
            ? personalAllocations.map((a) => a.memberName).join(', ')
            : undefined,
        personalAllocations,
        paidPersonally,
      };
    }

    setIsSubmitting(true);
    try {
      const result = editingExpense
        ? await updateExpense(editingExpense.id, payload)
        : await addExpense(payload);

      if (!result.success) {
        setFormError(result.message);
        return;
      }

      const savedDesc = descInput.trim();
      handleCloseDrawer();
      showToast(
        editingExpense
          ? t.expenseUpdatedToast(savedDesc)
          : `${savedDesc} (${amountVal.toLocaleString()} ${activeGroup.currency})`
      );
      setDescInput('');
      setAmountInput('');
      setFundPortionInput('0');
      setMemberAllocInputs({});
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleConfirmDelete = async (expense: Expense) => {
    if (isSubmitting) return;
    setIsSubmitting(true);
    try {
      const res = await deleteExpense(expense.id);
      if (!res.success) {
        showToast(res.message);
        return;
      }
      setConfirmDeleteId(null);
      showToast(t.expenseDeletedToast(expense.description));
    } finally {
      setIsSubmitting(false);
    }
  };

  const groupExpenses = expenses.filter((e) => e.groupId === activeGroup.id);
  const myStat = financialSummary.memberStats[currentMember.id];

  const formatPayersSummary = (expense: Expense): string => {
    const parts: string[] = [];
    const allocs =
      Array.isArray(expense.personalAllocations) && expense.personalAllocations.length > 0
        ? expense.personalAllocations
        : expense.personalPayerName && expense.paidPersonally > 0
        ? [
            {
              memberId: expense.personalPayerId || '',
              memberName: expense.personalPayerName,
              amount: expense.paidPersonally,
            },
          ]
        : [];

    if (expense.paidFromGroupFund > 0) {
      const sourceLabel = expense.fundName || t.groupFundSource;
      if (allocs.length === 0) {
        parts.push(sourceLabel);
      } else {
        parts.push(`${sourceLabel} ${expense.paidFromGroupFund.toLocaleString()}`);
      }
    }
    if (allocs.length === 1 && expense.paidFromGroupFund === 0) {
      parts.push(allocs[0].memberName);
    } else if (allocs.length > 0) {
      allocs.forEach((a) => {
        parts.push(`${a.memberName} ${a.amount.toLocaleString()}`);
      });
    }
    return parts.join(' + ') || t.groupFundSource;
  };

  return (
    <div className="flex flex-col w-full pb-6 space-y-2.5 text-start">
      {/* Toast */}
      {toastMessage && (
        <div className="fixed top-14 left-1/2 -translate-x-1/2 z-50 bg-inverse-surface text-inverse-on-surface px-3 py-1.5 rounded-full font-medium text-xs shadow-lg flex items-center gap-1.5 animate-in fade-in">
          <span className="material-symbols-outlined text-[14px] text-secondary-fixed">
            check_circle
          </span>
          <span>{toastMessage}</span>
        </div>
      )}

      {/* Overview Summary Bento Card */}
      <div className="w-full bg-white/95 rounded-2xl p-3 shadow-xs border border-black/[0.04]">
        <div className="flex items-center justify-between mb-1">
          <div className="flex items-center gap-1.5">
            <span className="material-symbols-outlined text-[15px] text-primary">pie_chart</span>
            <span className="text-[9.5px] uppercase text-outline font-semibold tracking-wider">
              {activeGroup.name} · {t.sharedSpend}
            </span>
          </div>
          <span className="px-2 py-0.5 rounded-full bg-secondary-container text-secondary text-[9.5px] font-medium">
            {t.activeCycle}
          </span>
        </div>

        <div className="flex items-baseline justify-between mb-2">
          <div>
            <div className="text-xl font-bold text-on-surface tracking-tight flex items-baseline gap-1">
              <span dir="ltr">{financialSummary.totalExpenses.toLocaleString()}</span>
              <span className="text-[11px] font-normal text-outline">
                {activeGroup.currency}
              </span>
            </div>
            <p className="text-[10.5px] text-outline mt-0.5">
              {t.splitAcrossMembers(activeGroup.members.length)}
            </p>
          </div>
          <button
            type="button"
            onClick={handleOpenNewDrawer}
            className="h-7.5 px-2.5 bg-primary hover:bg-primary-container text-white rounded-xl text-[11px] font-medium active:scale-95 transition-all flex items-center gap-1 shadow-xs cursor-pointer"
          >
            <span className="material-symbols-outlined text-[14px]">add</span>
            <span>{t.addExpense}</span>
          </button>
        </div>

        {/* Financial Split Breakdown Pill Tiles */}
        <div className="grid grid-cols-3 gap-1.5 pt-1.5 border-t border-black/[0.04]">
          <div className="p-1.5 rounded-xl bg-surface-container-low/70 text-center">
            <span className="text-[9px] text-outline block font-medium">{t.youPaid}</span>
            <span dir="ltr" className="text-[11.5px] font-semibold text-on-surface block mt-0.5">
              {myStat ? myStat.personalPayments.toLocaleString() : 0}
            </span>
          </div>
          <div className="p-1.5 rounded-xl bg-surface-container-low/70 text-center">
            <span className="text-[9px] text-outline block font-medium">{t.yourShare}</span>
            <span dir="ltr" className="text-[11.5px] font-semibold text-on-surface block mt-0.5">
              {myStat ? myStat.fairShare.toLocaleString() : 0}
            </span>
          </div>
          <div
            className={`p-1.5 rounded-xl text-center ${
              myStat && myStat.currentBalance >= 0
                ? 'bg-emerald-50 text-emerald-800'
                : 'bg-rose-50 text-rose-800'
            }`}
          >
            <span className="text-[9px] block font-medium">{t.netPoolDue}</span>
            <span dir="ltr" className="text-[11.5px] font-semibold block mt-0.5">
              {myStat && myStat.currentBalance > 0 ? '+' : ''}
              {myStat ? myStat.currentBalance.toLocaleString() : 0}
            </span>
          </div>
        </div>
      </div>

      {/* Shared Ledger Header */}
      <div className="flex items-center justify-between px-1">
        <span className="text-[11px] font-semibold uppercase tracking-wider text-outline">
          {t.sharedLedger}
        </span>
        <span className="text-[10.5px] text-outline font-medium">
          {t.itemsInRoom(groupExpenses.length, activeGroup.name)}
        </span>
      </div>

      {/* Expenses List */}
      <div className="flex flex-col w-full space-y-1.5">
        {groupExpenses.length === 0 ? (
          <div className="bg-white/95 rounded-2xl p-5 text-center text-on-surface-variant shadow-xs border border-black/[0.04]">
            <span className="material-symbols-outlined text-2xl text-outline mb-1">receipt_long</span>
            <p className="text-xs font-semibold">{t.noSharedExpensesYet}</p>
            <p className="text-[10.5px] text-outline mt-0.5">
              {t.tapAddExpenseHint(activeGroup.name)}
            </p>
          </div>
        ) : (
          groupExpenses.map((expense) => {
            const isSharing = expense.sharedMemberIds.includes(currentMember.id);
            const mySplit = isSharing
              ? Math.round(expense.amount / expense.sharedMemberIds.length)
              : 0;
            const myPersonalPaid = getMemberPaidInExpense(expense, currentMember.id);

            let balanceBadge = '';
            let balanceColor = 'text-outline font-medium';

            if (expense.paidFromGroupFund === 0) {
              const net = Math.round(myPersonalPaid - mySplit);
              if (net > 0) {
                balanceBadge = t.backSuffix(net.toLocaleString());
                balanceColor = 'text-emerald-700 font-semibold';
              } else if (net < 0) {
                balanceBadge = t.dueSuffix(Math.abs(net).toLocaleString());
                balanceColor = 'text-rose-700 font-semibold';
              } else if (isSharing) {
                balanceBadge = t.sharePrefix(mySplit.toLocaleString());
              }
            } else {
              if (myPersonalPaid > 0 && isSharing) {
                balanceBadge = `${t.sharePrefix(mySplit.toLocaleString())} · +${Math.round(myPersonalPaid).toLocaleString()}`;
                balanceColor = 'text-primary font-semibold';
              } else if (myPersonalPaid > 0) {
                balanceBadge = t.backSuffix(Math.round(myPersonalPaid).toLocaleString());
                balanceColor = 'text-emerald-700 font-semibold';
              } else if (isSharing) {
                balanceBadge = t.sharePrefix(mySplit.toLocaleString());
              } else {
                balanceBadge =
                  expense.paymentSource === 'group_fund' ? t.groupFundSource : t.mixedPay;
              }
            }

            const perEach = Math.round(
              expense.amount / Math.max(1, expense.sharedMemberIds.length)
            );
            const purchaserDisplay =
              expense.purchaserName || expense.personalPayerName || expense.createdByName;
            const payersSummary = formatPayersSummary(expense);
            const canModify = canModifyExpense(currentMember, expense);
            const isHistoricalDeparted = expenseReferencesDepartedMember(activeGroup, expense);

            return (
              <div
                key={expense.id}
                className="w-full bg-white/95 rounded-2xl p-2.5 shadow-xs border border-black/[0.04] flex flex-col gap-1 transition-all hover:border-black/[0.08]"
              >
                <div className="flex items-start justify-between">
                  <div className="flex items-start gap-2 min-w-0">
                    <div className="w-7 h-7 rounded-lg bg-primary-fixed/80 text-primary flex items-center justify-center shrink-0 mt-0.5">
                      <span className="material-symbols-outlined text-[15px]">receipt</span>
                    </div>
                    <div className="min-w-0">
                      <div className="flex items-center gap-1.5 flex-wrap">
                        <span className="text-[11.5px] font-semibold text-on-surface truncate">
                          {expense.description}
                        </span>
                        <span className="px-1.5 py-0.2 rounded-full bg-surface-container text-on-surface-variant text-[8.5px] font-medium uppercase">
                          {t.sharedTag}
                        </span>
                        {expense.fundName && expense.paidFromGroupFund > 0 && (
                          <span className="px-1.5 py-0.2 rounded-full bg-primary-fixed/80 text-on-primary-fixed-variant border border-primary/20 text-[8.5px] font-medium">
                            {expense.fundName}
                          </span>
                        )}
                        {isTransactionBackdated(expense.date, expense.createdAt) && (
                          <span className="px-1.5 py-0.2 rounded-full bg-amber-100 text-amber-900 border border-amber-200 text-[8.5px] font-semibold">
                            {t.backdatedLabel}
                          </span>
                        )}
                      </div>
                      <p className="text-[10px] text-outline truncate mt-0.5">
                        {t.purchaserShort(purchaserDisplay)}
                      </p>
                      <p className="text-[10px] text-on-surface-variant truncate">
                        {t.payersShort(payersSummary)}
                      </p>
                    </div>
                  </div>

                  <div className="text-end shrink-0 ps-2">
                    <span dir="ltr" className="text-[11.5px] font-semibold text-on-surface block">
                      {expense.amount.toLocaleString()}{' '}
                      <span className="text-[9.5px] text-outline font-normal">
                        {activeGroup.currency}
                      </span>
                    </span>
                    {balanceBadge && (
                      <span className={`text-[9.5px] block ${balanceColor}`}>
                        {balanceBadge}
                      </span>
                    )}
                  </div>
                </div>

                {/* Sub row */}
                <div className="flex items-center justify-between pt-0.5 rounded-lg bg-surface-container-low/60 px-2 py-0.5 text-[10px]">
                  <div className="flex items-center gap-1 min-w-0 text-on-surface-variant">
                    <span className="material-symbols-outlined text-[12px] text-outline">groups</span>
                    <span className="truncate">
                      {t.splitWaysPerEa(
                        expense.sharedMemberIds.length,
                        `${perEach.toLocaleString()} ${activeGroup.currency}`
                      )}
                    </span>
                  </div>
                  <div className="flex items-center gap-1.5 shrink-0 ms-1">
                    <span dir="ltr" className="text-[9.5px] text-outline">
                      {expense.date}
                    </span>
                    {canModify && (
                      <>
                        <button
                          type="button"
                          onClick={() => handleStartEditExpense(expense)}
                          aria-label={t.edit}
                          className="w-5 h-5 rounded-md bg-white hover:bg-surface-container text-on-surface-variant hover:text-primary flex items-center justify-center border border-black/[0.06] cursor-pointer transition-colors"
                        >
                          <span className="material-symbols-outlined text-[12px]">edit</span>
                        </button>
                        {!isHistoricalDeparted && (
                          <button
                            type="button"
                            onClick={() =>
                              setConfirmDeleteId(confirmDeleteId === expense.id ? null : expense.id)
                            }
                            aria-label={t.deleteExpenseBtn}
                            className="w-5 h-5 rounded-md bg-white hover:bg-rose-50 text-on-surface-variant hover:text-rose-700 flex items-center justify-center border border-black/[0.06] cursor-pointer transition-colors"
                          >
                            <span className="material-symbols-outlined text-[12px]">delete</span>
                          </button>
                        )}
                      </>
                    )}
                  </div>
                </div>

                {/* Inline Delete Confirmation */}
                {confirmDeleteId === expense.id && (
                  <div className="p-2 rounded-xl bg-rose-50 border border-rose-200 flex flex-col gap-1.5 mt-0.5">
                    <p className="text-[10.5px] text-rose-900 font-medium">
                      {t.confirmDeleteExpenseDesc(expense.description)}
                    </p>
                    <div className="flex items-center justify-end gap-1.5">
                      <button
                        type="button"
                        disabled={isSubmitting}
                        onClick={() => setConfirmDeleteId(null)}
                        className="px-2.5 py-1 rounded-lg bg-white border border-black/[0.08] text-[10px] font-semibold text-on-surface cursor-pointer disabled:opacity-60"
                      >
                        {t.cancelActionBtn}
                      </button>
                      <button
                        type="button"
                        disabled={isSubmitting}
                        onClick={() => handleConfirmDelete(expense)}
                        className="px-2.5 py-1 rounded-lg bg-rose-700 hover:bg-rose-800 text-white text-[10px] font-semibold cursor-pointer disabled:opacity-60 flex items-center gap-1"
                      >
                        {isSubmitting ? (
                          <>
                            <ButtonSpinner className="w-3 h-3" />
                            <span>{t.processingLabel}</span>
                          </>
                        ) : (
                          <span>{t.confirmDeleteBtn}</span>
                        )}
                      </button>
                    </div>
                  </div>
                )}
              </div>
            );
          })
        )}
      </div>

      {/* ADD / EDIT EXPENSE SLIDE-UP DRAWER */}
      {isAddDrawerOpen && (
        <div className="fixed inset-0 z-50 flex items-end justify-center">
          <div
            className="fixed inset-0 bg-black/30 backdrop-blur-xs transition-opacity"
            onClick={handleCloseDrawer}
          />

          <div className="relative w-full max-w-md bg-white rounded-t-2xl shadow-xl flex flex-col max-h-[90vh] overflow-hidden z-10 animate-in slide-in-from-bottom duration-200 border-t border-black/[0.05] text-start">
            {/* Header */}
            <div className="w-full pt-2 pb-1.5 px-3.5 flex flex-col items-center bg-white shrink-0 border-b border-black/[0.04]">
              <div className="w-8 h-1 rounded-full bg-surface-container-highest mb-1"></div>
              <div className="w-full flex items-center justify-between">
                <div className="flex items-center gap-1.5">
                  <span className="material-symbols-outlined text-primary text-[17px]">
                    {editingExpense ? 'edit_note' : 'post_add'}
                  </span>
                  <span className="text-xs font-semibold text-on-surface">
                    {editingExpense ? t.editExpenseTitle : t.newSharedExpense}
                  </span>
                </div>
                <button
                  type="button"
                  onClick={handleCloseDrawer}
                  className="w-6.5 h-6.5 rounded-full bg-surface-container flex items-center justify-center text-outline hover:text-on-surface transition-colors cursor-pointer"
                >
                  <span className="material-symbols-outlined text-[14px]">close</span>
                </button>
              </div>
            </div>

            {/* Form */}
            <form onSubmit={handleSubmitExpense} className="overflow-y-auto px-3.5 py-2.5 space-y-2.5 flex-1 pb-5">
              {formError && (
                <div className="p-2 rounded-xl bg-error-container text-on-error-container text-[11px] font-medium">
                  {formError}
                </div>
              )}

              {isLockedDepartedExpense && (
                <div className="p-2 rounded-xl bg-amber-50 border border-amber-200 text-amber-900 text-[10.5px] font-medium flex items-start gap-1.5">
                  <span className="material-symbols-outlined text-[14px] shrink-0 mt-0.5">lock</span>
                  <span>{t.departedExpenseLockedHint}</span>
                </div>
              )}

              {/* Amount Keypad Display */}
              <div className="w-full bg-surface-container-low/70 rounded-xl p-2.5 flex flex-col items-center justify-center text-center border border-black/[0.03]">
                <span className="text-[9px] font-semibold uppercase tracking-wider text-outline mb-0.5">
                  {t.totalSpentAmount}
                </span>
                <div className="flex items-baseline justify-center gap-1">
                  <input
                    type="number"
                    inputMode="decimal"
                    required
                    disabled={isLockedDepartedExpense}
                    min="0.01"
                    step="any"
                    value={amountInput}
                    onChange={(e) => setAmountInput(e.target.value)}
                    className="text-xl font-bold text-primary bg-transparent text-center focus:outline-none w-32 tracking-tight disabled:opacity-60"
                    placeholder="0"
                  />
                  <span className="text-xs font-semibold text-outline">
                    {activeGroup.currency}
                  </span>
                </div>
                <span className="text-[10.5px] text-outline mt-0.5 font-medium">
                  {t.perPersonSummary(
                    `${perPerson.toLocaleString()} ${activeGroup.currency}`,
                    currentParticipants.length
                  )}
                </span>
              </div>

              {/* Description & Date */}
              <div className="grid grid-cols-3 gap-2">
                <div className="col-span-2 space-y-0.5">
                  <label className="text-[10.5px] font-semibold text-on-surface block">
                    {t.descriptionLabel}
                  </label>
                  <div className="flex items-center bg-surface-container-low rounded-xl px-2.5 py-1.5 border border-black/[0.04]">
                    <input
                      type="text"
                      required
                      maxLength={MAX_DESCRIPTION_LENGTH}
                      placeholder={t.descriptionPlaceholder}
                      value={descInput}
                      onChange={(e) => setDescInput(e.target.value)}
                      className="bg-transparent text-xs text-on-surface placeholder:text-outline focus:outline-none w-full"
                    />
                  </div>
                </div>

                <div className="space-y-0.5">
                  <label className="text-[10.5px] font-semibold text-on-surface block">
                    {t.dateLabel}
                  </label>
                  <div className="flex items-center bg-surface-container-low rounded-xl px-2 py-1.5 border border-black/[0.04]">
                    <input
                      type="date"
                      max={getTodayIsoDate()}
                      value={dateInput}
                      onChange={(e) => setDateInput(e.target.value)}
                      className="bg-transparent text-[11px] font-medium text-on-surface focus:outline-none w-full"
                    />
                  </div>
                </div>
              </div>

              {/* PURCHASER & SPLIT LOCKED NOTICE OR CONTROLS */}
              {!isLockedDepartedExpense && (
                <>
              {/* PURCHASER SELECTOR (Who bought the item - separate from Payers) */}
              <div className="space-y-0.5">
                <label className="text-[10.5px] font-semibold text-on-surface block">
                  {t.purchaserLabel}
                </label>
                <select
                  value={purchaserId}
                  onChange={(e) => setPurchaserId(e.target.value)}
                  className="w-full h-8.5 px-2.5 rounded-xl bg-surface-container-low text-xs font-medium text-on-surface focus:outline-none border border-black/[0.04]"
                >
                  {activeGroup.members.map((m) => (
                    <option key={m.id} value={m.id}>
                      {m.name} {m.id === currentMember.id ? `(${t.youBadge})` : ''}
                    </option>
                  ))}
                </select>
              </div>

              {/* PAYMENT SOURCES & ALLOCATIONS */}
              <div className="space-y-1.5">
                <div className="flex items-center justify-between">
                  <label className="text-[10.5px] font-semibold text-on-surface">
                    {t.paymentSourceLabel}
                  </label>
                  <span className="text-[9.5px] text-primary font-medium">
                    {t.fundRemainingShort(
                      `${effectiveRemainingFund.toLocaleString()} ${activeGroup.currency}`
                    )}
                  </span>
                </div>

                <div className="grid grid-cols-3 gap-1 bg-surface-container-low p-0.5 rounded-xl text-center border border-black/[0.03]">
                  <button
                    type="button"
                    onClick={() => setPaymentMode('group_fund')}
                    className={`text-[10.5px] py-1 px-1 rounded-lg font-medium transition-all cursor-pointer ${
                      paymentMode === 'group_fund'
                        ? 'bg-white text-primary shadow-xs font-semibold'
                        : 'text-outline hover:text-on-surface'
                    }`}
                  >
                    {t.groupFundTab}
                  </button>
                  <button
                    type="button"
                    onClick={() => setPaymentMode('personal')}
                    className={`text-[10.5px] py-1 px-1 rounded-lg font-medium transition-all cursor-pointer ${
                      paymentMode === 'personal'
                        ? 'bg-white text-primary shadow-xs font-semibold'
                        : 'text-outline hover:text-on-surface'
                    }`}
                  >
                    {t.personalTab}
                  </button>
                  <button
                    type="button"
                    onClick={() => handleSwitchToMultiMode(false)}
                    className={`text-[10.5px] py-1 px-1 rounded-lg font-medium transition-all cursor-pointer ${
                      paymentMode === 'multi'
                        ? 'bg-white text-primary shadow-xs font-semibold'
                        : 'text-outline hover:text-on-surface'
                    }`}
                  >
                    {t.multiSourceTab}
                  </button>
                </div>

                {fundBreakdowns.funds.length > 1 &&
                  (paymentMode === 'group_fund' || paymentMode === 'multi') && (
                    <div>
                      <label className="text-[10px] font-semibold text-outline block mb-0.5">
                        {t.payFromWhichFundLabel}
                      </label>
                      <select
                        value={activeFundSummary?.fund.id || fundBreakdowns.primaryFund.id}
                        onChange={(e) => setSelectedFundId(e.target.value)}
                        className="w-full h-8 px-2.5 rounded-xl bg-surface-container-low text-xs font-medium text-on-surface focus:outline-none border border-black/[0.04]"
                      >
                        {fundBreakdowns.funds.map((f) => (
                          <option key={f.fund.id} value={f.fund.id}>
                            {f.fund.name} ({f.availableBalance.toLocaleString()} {activeGroup.currency})
                          </option>
                        ))}
                      </select>
                    </div>
                  )}

                {paymentMode === 'personal' && (
                  <div className="space-y-1.5 p-2 rounded-xl bg-surface-container-low/70 border border-black/[0.03]">
                    <div className="flex items-center justify-between">
                      <span className="text-[9.5px] font-semibold text-outline">
                        {t.whoPaidPersonally}
                      </span>
                      <button
                        type="button"
                        onClick={() => handleSwitchToMultiMode(true)}
                        className="text-[9.5px] font-semibold text-primary hover:underline cursor-pointer"
                      >
                        {t.multipleMembersSplitBtn}
                      </button>
                    </div>
                    <div className="grid grid-cols-3 gap-1">
                      {activeGroup.members.map((m) => (
                        <button
                          key={m.id}
                          type="button"
                          onClick={() => setPersonalPayerId(m.id)}
                          className={`py-1 px-1 rounded-lg text-[10.5px] font-medium text-center transition-all cursor-pointer truncate ${
                            personalPayerId === m.id
                              ? 'bg-primary text-white shadow-xs font-semibold'
                              : 'bg-white text-on-surface hover:bg-surface-container'
                          }`}
                        >
                          {m.name.split(' ')[0]} {m.id === currentMember.id ? `(${t.youBadge})` : ''}
                        </button>
                      ))}
                    </div>
                  </div>
                )}

                {paymentMode === 'multi' && (
                  <div className="space-y-2 p-2.5 rounded-xl bg-surface-container-low/70 border border-black/[0.04]">
                    {/* Group Fund Allocation */}
                    <div className="flex items-center justify-between gap-2 bg-white rounded-lg p-1.5 border border-black/[0.04]">
                      <div className="min-w-0">
                        <span className="text-[10.5px] font-semibold text-on-surface block">
                          {t.groupFundSource}
                        </span>
                        <span className="text-[9px] text-outline block">
                          {t.fundRemainingShort(
                            `${effectiveRemainingFund.toLocaleString()} ${activeGroup.currency}`
                          )}
                        </span>
                      </div>
                      <div className="flex items-center gap-1 shrink-0">
                        <button
                          type="button"
                          onClick={() => {
                            const maxFund = Math.max(
                              0,
                              Math.min(amountVal, effectiveRemainingFund)
                            );
                            setFundPortionInput(maxFund > 0 ? maxFund.toString() : '0');
                          }}
                          className="px-1.5 py-0.5 rounded bg-surface-container text-[9px] font-semibold text-primary hover:bg-surface-container-high cursor-pointer"
                        >
                          {t.maxFundBtn}
                        </button>
                        <input
                          type="number"
                          min="0"
                          step="any"
                          value={fundPortionInput}
                          onChange={(e) => setFundPortionInput(e.target.value)}
                          placeholder="0"
                          className="w-22 h-7 px-2 rounded-lg bg-surface-container-low text-xs font-semibold text-on-surface text-end focus:outline-none border border-black/[0.05]"
                        />
                      </div>
                    </div>

                    {/* Personal Member Allocations (supports 1 or multiple payers) */}
                    <div className="space-y-1">
                      <span className="text-[9.5px] font-semibold text-outline block">
                        {t.personalAllocationsLabel}
                      </span>
                      <div className="space-y-1 max-h-36 overflow-y-auto">
                        {multiMemberEntries.map(({ member, raw }) => (
                          <div
                            key={member.id}
                            className="flex items-center justify-between gap-2 bg-white rounded-lg p-1.5 border border-black/[0.04]"
                          >
                            <span className="text-[11px] font-medium text-on-surface truncate">
                              {member.name} {member.id === currentMember.id ? `(${t.youBadge})` : ''}
                            </span>
                            <div className="flex items-center gap-1 shrink-0">
                              <button
                                type="button"
                                onClick={() => handleFillRemainingForMember(member.id)}
                                className="px-1.5 py-0.5 rounded bg-surface-container text-[9px] font-semibold text-primary hover:bg-surface-container-high cursor-pointer"
                              >
                                {t.fillRestBtn}
                              </button>
                              <input
                                type="number"
                                min="0"
                                step="any"
                                value={raw}
                                onChange={(e) =>
                                  setMemberAllocInputs((prev) => ({
                                    ...prev,
                                    [member.id]: e.target.value,
                                  }))
                                }
                                placeholder="0"
                                className="w-22 h-7 px-2 rounded-lg bg-surface-container-low text-xs font-semibold text-on-surface text-end focus:outline-none border border-black/[0.05]"
                              />
                            </div>
                          </div>
                        ))}
                      </div>
                    </div>

                    {/* Live Allocation Sum Match Indicator */}
                    <div
                      className={`flex items-center justify-between px-2 py-1 rounded-lg text-[10px] font-semibold ${
                        amountVal > 0 && Math.abs(multiRemaining) <= 0.01
                          ? 'bg-emerald-50 text-emerald-800 border border-emerald-200'
                          : 'bg-amber-50 text-amber-900 border border-amber-200'
                      }`}
                    >
                      <span>
                        {t.allocatedSummary(
                          multiTotalAllocated.toLocaleString(),
                          amountVal.toLocaleString()
                        )}{' '}
                        {activeGroup.currency}
                      </span>
                      <span>
                        {Math.abs(multiRemaining) <= 0.01 && amountVal > 0
                          ? t.allocationMatchedLabel
                          : multiRemaining > 0
                          ? t.allocationRemainingLabel(
                              `${multiRemaining.toLocaleString()} ${activeGroup.currency}`
                            )
                          : t.allocationOverLabel(
                              `${Math.abs(multiRemaining).toLocaleString()} ${activeGroup.currency}`
                            )}
                      </span>
                    </div>
                  </div>
                )}
              </div>

              {/* SPLIT PARTICIPANTS */}
              <div className="space-y-1">
                <div className="flex items-center justify-between">
                  <label className="text-[10.5px] font-semibold text-on-surface">{t.splitAmong}</label>
                  <div className="flex items-center gap-1">
                    <button
                      type="button"
                      onClick={() => setSplitMode('all')}
                      className={`text-[9.5px] px-2 py-0.5 rounded-full font-medium transition-all cursor-pointer ${
                        splitMode === 'all'
                          ? 'bg-primary text-white font-semibold'
                          : 'bg-surface-container text-outline'
                      }`}
                    >
                      {t.allCount(activeGroup.members.length)}
                    </button>
                    <button
                      type="button"
                      onClick={() => setSplitMode('custom')}
                      className={`text-[9.5px] px-2 py-0.5 rounded-full font-medium transition-all cursor-pointer ${
                        splitMode === 'custom'
                          ? 'bg-primary text-white font-semibold'
                          : 'bg-surface-container text-outline'
                      }`}
                    >
                      {t.custom}
                    </button>
                  </div>
                </div>

                {splitMode === 'custom' && (
                  <div className="space-y-0.5 p-1.5 rounded-xl bg-surface-container-low/70 border border-black/[0.03]">
                    {activeGroup.members.map((m) => {
                      const isChecked = selectedMemberIds.includes(m.id);
                      return (
                        <div
                          key={m.id}
                          onClick={() => handleToggleMember(m.id)}
                          className="flex items-center justify-between p-1.5 rounded-lg bg-white cursor-pointer hover:bg-surface-container transition-colors"
                        >
                          <div className="flex items-center gap-2">
                            <input
                              type="checkbox"
                              checked={isChecked}
                              onChange={() => {}}
                              className="w-3.5 h-3.5 accent-primary rounded"
                            />
                            <span className="text-xs text-on-surface">
                              {m.name}
                            </span>
                          </div>
                          <span className="text-[10.5px] font-mono font-medium text-primary">
                            {isChecked ? `${perPerson.toLocaleString()} ${activeGroup.currency}` : t.excluded}
                          </span>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
                </>
              )}

              {/* Submit Button */}
              <button
                type="submit"
                disabled={isSubmitting}
                className="w-full h-8.5 bg-primary hover:bg-primary-container text-white rounded-xl text-xs font-semibold shadow-xs active:scale-[0.98] transition-all flex items-center justify-center gap-1.5 cursor-pointer disabled:opacity-60"
              >
                {isSubmitting ? (
                  <>
                    <ButtonSpinner className="w-3.5 h-3.5" />
                    <span>{t.savingLabel}</span>
                  </>
                ) : (
                  <>
                    <span className="material-symbols-outlined text-[15px]">check</span>
                    <span>
                      {editingExpense ? t.updateExpenseBtn : t.saveExpense} ({amountVal.toLocaleString()} {activeGroup.currency})
                    </span>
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
