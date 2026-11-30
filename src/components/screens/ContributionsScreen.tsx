import React, { useState, useEffect, useMemo } from 'react';
import { useRoomSplit } from '../../data/store';
import { useLanguage } from '../../i18n';
import {
  FundAdjustmentType,
  FundContributionMode,
  GroupFund,
  MemberFundActionType,
} from '../../types';
import { getMemberEffectiveExpectedTarget } from '../../utils/calculations';
import {
  canAddOrDeductGroupFund,
  canApproveFundRequests,
  canCreateAdditionalFund,
  canCustomizeGroupFund,
  canDirectAddFund,
  canManageMemberFunds,
  canReturnGroupFund,
} from '../../utils/permissions';
import {
  getTodayIsoDate,
  MAX_DESCRIPTION_LENGTH,
  validateDescription,
  validateTransactionDate,
} from '../../utils/security';
import { ButtonSpinner } from '../ButtonSpinner';

interface ContributionsScreenProps {
  isConfirmModalOpen: boolean;
  onCloseConfirmModal: () => void;
  onOpenConfirmModal: () => void;
}

type FundHistoryFilter = 'all' | 'added' | 'customized' | 'deducted' | 'returned';

interface UnifiedFundHistoryEntry {
  id: string;
  kind: 'add' | 'member_add' | 'member_deduct' | 'deduct' | 'return' | 'customize';
  amount: number;
  isOutflow: boolean;
  isNeutral?: boolean;
  fundName?: string;
  reason: string;
  actorName: string;
  recipientName?: string;
  targetMemberName?: string;
  date: string;
  sortMs: number;
}

function formatTimeLabel(ms: number): string {
  if (!ms || !Number.isFinite(ms)) return '';
  try {
    return new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  } catch {
    return '';
  }
}

export const ContributionsScreen: React.FC<ContributionsScreenProps> = ({
  isConfirmModalOpen,
  onCloseConfirmModal,
  onOpenConfirmModal,
}) => {
  const {
    activeGroup,
    currentMember,
    contributions,
    fundBreakdowns,
    fundRequests,
    fundAdjustments,
    activities,
    financialSummary,
    confirmContribution,
    requestFundContribution,
    updateFundRequest,
    cancelFundRequest,
    reviewFundRequest,
    customizeGroupFund,
    createAdditionalFund,
    manageMemberFund,
    adjustGroupFund,
  } = useRoomSplit();
  const { t } = useLanguage();

  const [selectedMemberId, setSelectedMemberId] = useState<string>(
    currentMember?.id || (activeGroup ? activeGroup.members[0]?.id || '' : '')
  );
  const [editingRequestId, setEditingRequestId] = useState<string | null>(null);
  const [amountReceivedInput, setAmountReceivedInput] = useState<string>('');
  const [notesInput, setNotesInput] = useState<string>('');
  const [modalError, setModalError] = useState<string>('');
  const [toastMessage, setToastMessage] = useState<string | null>(null);
  const [isSubmitting, setIsSubmitting] = useState<boolean>(false);
  const [reviewingRequest, setReviewingRequest] = useState<{
    id: string;
    decision: 'approved' | 'rejected';
  } | null>(null);
  const [cancelingRequestId, setCancelingRequestId] = useState<string | null>(null);

  // Task 6 & Task 9: Fund Adjustments (Add / Deduct / Return) & History Filter
  const [adjustmentModalMode, setAdjustmentModalMode] = useState<FundAdjustmentType | null>(null);
  const [adjustmentFundId, setAdjustmentFundId] = useState<string>('');
  const [adjustmentAmountInput, setAdjustmentAmountInput] = useState<string>('');
  const [adjustmentReasonInput, setAdjustmentReasonInput] = useState<string>('');
  const [adjustmentRecipientId, setAdjustmentRecipientId] = useState<string>('');
  const [adjustmentDateInput, setAdjustmentDateInput] = useState<string>(getTodayIsoDate());
  const [adjustmentError, setAdjustmentError] = useState<string>('');
  const [historyFilter, setHistoryFilter] = useState<FundHistoryFilter>('all');

  // Task 9: Customize Fund Modal State
  const [customizingFund, setCustomizingFund] = useState<GroupFund | null>(null);
  const [customFundName, setCustomFundName] = useState<string>('');
  const [customFundDesc, setCustomFundDesc] = useState<string>('');
  const [customFundMode, setCustomFundMode] = useState<FundContributionMode>('equal');
  const [customFundExpected, setCustomFundExpected] = useState<string>('');
  const [customFundMemberTargets, setCustomFundMemberTargets] = useState<Record<string, string>>({});
  const [customFundReason, setCustomFundReason] = useState<string>('');
  const [customFundError, setCustomFundError] = useState<string>('');

  // Task 9: Create Additional Fund Modal State
  const [isCreateFundOpen, setIsCreateFundOpen] = useState<boolean>(false);
  const [newFundName, setNewFundName] = useState<string>('');
  const [newFundDesc, setNewFundDesc] = useState<string>('');
  const [newFundMode, setNewFundMode] = useState<FundContributionMode>('equal');
  const [newFundExpected, setNewFundExpected] = useState<string>('0');
  const [newFundMemberTargets, setNewFundMemberTargets] = useState<Record<string, string>>({});
  const [newFundInitialAmount, setNewFundInitialAmount] = useState<string>('');
  const [newFundInitialReason, setNewFundInitialReason] = useState<string>('');
  const [newFundDate, setNewFundDate] = useState<string>(getTodayIsoDate());
  const [newFundError, setNewFundError] = useState<string>('');

  // Task 9: Manage Member Fund Modal State
  const [manageMemberTargetId, setManageMemberTargetId] = useState<string | null>(null);
  const [manageFundId, setManageFundId] = useState<string>('');
  const [manageAction, setManageAction] = useState<MemberFundActionType>('add');
  const [manageAmount, setManageAmount] = useState<string>('');
  const [manageReason, setManageReason] = useState<string>('');
  const [manageDate, setManageDate] = useState<string>(getTodayIsoDate());
  const [manageError, setManageError] = useState<string>('');

  useEffect(() => {
    if (activeGroup && activeGroup.members.length > 0) {
      const exists = activeGroup.members.some((m) => m.id === selectedMemberId);
      if (!exists) {
        setSelectedMemberId(currentMember?.id || activeGroup.members[0].id);
      }
      const recipExists = activeGroup.members.some((m) => m.id === adjustmentRecipientId);
      if (!recipExists) {
        const defaultRecip =
          activeGroup.members.find((m) => m.id !== currentMember?.id) || activeGroup.members[0];
        setAdjustmentRecipientId(defaultRecip.id);
      }
    }
  }, [activeGroup, currentMember?.id, selectedMemberId, adjustmentRecipientId]);

  useEffect(() => {
    if (!isConfirmModalOpen) {
      setEditingRequestId(null);
      setModalError('');
    }
  }, [isConfirmModalOpen]);

  const activeGroupId = activeGroup?.id;

  const unifiedFundHistory = useMemo<UnifiedFundHistoryEntry[]>(() => {
    if (!activeGroupId) return [];
    const entries: UnifiedFundHistoryEntry[] = [];

    for (const adj of fundAdjustments) {
      if (adj.groupId !== activeGroupId) continue;
      const parsedMs = Date.parse(adj.createdAt);
      entries.push({
        id: `adj-${adj.id}`,
        kind: adj.type,
        amount: adj.amount,
        isOutflow:
          adj.type === 'deduct' || adj.type === 'return' || adj.type === 'member_deduct',
        isNeutral: adj.type === 'customize',
        fundName: adj.fundName,
        reason: adj.reason,
        actorName: adj.createdByName,
        recipientName: adj.recipientName,
        targetMemberName: adj.targetMemberName,
        date: adj.date,
        sortMs: Number.isFinite(parsedMs) ? parsedMs : Date.parse(adj.date) || 0,
      });
    }

    for (const act of activities) {
      if (act.groupId !== activeGroupId || act.type !== 'contribution') continue;
      // Avoid duplicating member_add records that already exist in fundAdjustments
      if (act.title && act.title.startsWith('Member Fund Added (')) continue;
      entries.push({
        id: `act-${act.id}`,
        kind: 'member_add',
        amount: act.amount,
        isOutflow: false,
        reason: act.description || act.title,
        actorName: act.actorName,
        recipientName: act.targetName,
        date: act.date,
        sortMs: act.timestamp || Date.parse(act.date) || 0,
      });
    }

    entries.sort((a, b) => b.sortMs - a.sortMs);
    return entries;
  }, [activeGroupId, fundAdjustments, activities]);

  const filteredFundHistory = useMemo(() => {
    return unifiedFundHistory.filter((entry) => {
      if (historyFilter === 'all') return true;
      if (historyFilter === 'added') return entry.kind === 'add' || entry.kind === 'member_add';
      if (historyFilter === 'customized') return entry.kind === 'customize';
      if (historyFilter === 'deducted') {
        return entry.kind === 'deduct' || entry.kind === 'member_deduct';
      }
      if (historyFilter === 'returned') return entry.kind === 'return';
      return true;
    });
  }, [unifiedFundHistory, historyFilter]);

  if (!activeGroup || !currentMember) return null;

  const isAdminOrCoAdmin = canDirectAddFund(currentMember);
  const canAddOrDeduct = canAddOrDeductGroupFund(currentMember);
  const canReturnFund = canReturnGroupFund(currentMember);
  const canApprove = canApproveFundRequests(currentMember);
  const canCustomize = canCustomizeGroupFund(currentMember);
  const canCreateNewFund = canCreateAdditionalFund(currentMember);
  const canManageMembers = canManageMemberFunds(currentMember);
  const todayIso = getTodayIsoDate();

  const showToast = (msg: string) => {
    setToastMessage(msg);
    setTimeout(() => setToastMessage(null), 3000);
  };

  const handleOpenForMember = (memberId: string) => {
    if (!isAdminOrCoAdmin) {
      handleOpenMemberRequest();
      return;
    }
    setEditingRequestId(null);
    setSelectedMemberId(memberId);
    setAmountReceivedInput('');
    setNotesInput('');
    setModalError('');
    onOpenConfirmModal();
  };

  const handleOpenMemberRequest = () => {
    setEditingRequestId(null);
    setSelectedMemberId(currentMember.id);
    setAmountReceivedInput('');
    setNotesInput('');
    setModalError('');
    onOpenConfirmModal();
  };

  const handleOpenEditRequest = (reqId: string, amount: number, notes?: string) => {
    setEditingRequestId(reqId);
    setSelectedMemberId(currentMember.id);
    setAmountReceivedInput(amount.toString());
    setNotesInput(notes || '');
    setModalError('');
    onOpenConfirmModal();
  };

  const handleOpenAdjustmentModal = (mode: FundAdjustmentType) => {
    if (mode === 'return' && !canReturnFund) {
      showToast(t.unauthorizedActionError);
      return;
    }
    if ((mode === 'add' || mode === 'deduct') && !canAddOrDeduct) {
      showToast(t.unauthorizedActionError);
      return;
    }
    setAdjustmentModalMode(mode);
    setAdjustmentFundId(fundBreakdowns.primaryFund.id);
    setAdjustmentAmountInput('');
    setAdjustmentReasonInput('');
    setAdjustmentDateInput(getTodayIsoDate());
    setAdjustmentError('');
    const defaultRecip =
      activeGroup.members.find((m) => m.id !== currentMember.id) || activeGroup.members[0];
    if (defaultRecip) {
      setAdjustmentRecipientId(defaultRecip.id);
    }
  };

  const handleCloseAdjustmentModal = () => {
    setAdjustmentModalMode(null);
    setAdjustmentError('');
  };

  const selectedAdjustmentSummary =
    fundBreakdowns.byFundId[adjustmentFundId] ||
    fundBreakdowns.byFundId[fundBreakdowns.primaryFund.id];
  const selectedAdjustmentAvailable =
    selectedAdjustmentSummary?.availableBalance ?? financialSummary.remainingGroupFund;

  const handleAdjustmentSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!adjustmentModalMode || isSubmitting) return;
    setAdjustmentError('');

    const parsedAmount = parseFloat(adjustmentAmountInput) || 0;
    if (!Number.isFinite(parsedAmount) || parsedAmount <= 0) {
      setAdjustmentError(t.invalidAmountError);
      return;
    }

    const cleanReason = adjustmentReasonInput.trim();
    if (!cleanReason) {
      setAdjustmentError(t.reasonRequiredError);
      return;
    }

    const dateCheck = validateTransactionDate(adjustmentDateInput);
    if (!dateCheck.valid) {
      setAdjustmentError(t.futureDateNotAllowedError);
      return;
    }

    if (
      (adjustmentModalMode === 'deduct' || adjustmentModalMode === 'return') &&
      parsedAmount > Math.min(financialSummary.remainingGroupFund, selectedAdjustmentAvailable) + 0.01
    ) {
      setAdjustmentError(
        t.insufficientFundError(
          `${Math.max(0, Math.min(financialSummary.remainingGroupFund, selectedAdjustmentAvailable)).toLocaleString()} ${activeGroup.currency}`
        )
      );
      return;
    }

    if (adjustmentModalMode === 'return' && !adjustmentRecipientId) {
      setAdjustmentError(t.selectRecipientPlaceholder);
      return;
    }

    setIsSubmitting(true);
    try {
      const res = await adjustGroupFund(
        adjustmentModalMode,
        parsedAmount,
        cleanReason,
        adjustmentModalMode === 'return' ? adjustmentRecipientId : undefined,
        dateCheck.date,
        selectedAdjustmentSummary?.fund.id
      );
      if (!res.success) {
        setAdjustmentError(res.message);
        return;
      }
      setAdjustmentModalMode(null);
      setAdjustmentAmountInput('');
      setAdjustmentReasonInput('');
      showToast(res.message);
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleOpenCustomizeFundModal = (fund: GroupFund) => {
    if (!canCustomize) {
      showToast(t.unauthorizedActionError);
      return;
    }
    setCustomizingFund(fund);
    setCustomFundName(fund.name);
    setCustomFundDesc(fund.description || '');
    setCustomFundMode(fund.contributionMode);
    setCustomFundExpected(fund.expectedContributionPerMember.toString());
    const targetMap: Record<string, string> = {};
    for (const m of activeGroup.members) {
      targetMap[m.id] = getMemberEffectiveExpectedTarget(
        fund,
        m.id,
        fund.expectedContributionPerMember
      ).toString();
    }
    setCustomFundMemberTargets(targetMap);
    setCustomFundReason('');
    setCustomFundError('');
  };

  const handleSubmitCustomizeFund = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!customizingFund || isSubmitting) return;
    setCustomFundError('');

    const cleanName = customFundName.trim();
    if (!cleanName) {
      setCustomFundError(t.fundNameRequiredError);
      return;
    }
    const descCheck = validateDescription(customFundDesc, { required: false });
    if (!descCheck.valid) {
      setCustomFundError(descCheck.message || 'Please enter a valid description.');
      return;
    }
    const parsedExpected = parseFloat(customFundExpected) || 0;
    const memberTargetsPayload: Record<string, number> = {};
    if (customFundMode === 'custom') {
      for (const m of activeGroup.members) {
        const val = parseFloat(customFundMemberTargets[m.id] || '0');
        memberTargetsPayload[m.id] = Number.isFinite(val) && val >= 0 ? val : 0;
      }
    }

    setIsSubmitting(true);
    try {
      const res = await customizeGroupFund(customizingFund.id, {
        name: cleanName,
        description: descCheck.value,
        contributionMode: customFundMode,
        expectedContributionPerMember: customFundMode === 'flexible' ? 0 : parsedExpected,
        memberTargets: memberTargetsPayload,
        reason: customFundReason.trim() || undefined,
      });
      if (!res.success) {
        setCustomFundError(res.message);
        return;
      }
      setCustomizingFund(null);
      showToast(res.message);
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleOpenCreateAdditionalFund = () => {
    if (!canCreateNewFund) {
      showToast(t.unauthorizedActionError);
      return;
    }
    setIsCreateFundOpen(true);
    setNewFundName('');
    setNewFundDesc('');
    setNewFundMode('equal');
    setNewFundExpected('0');
    const targetMap: Record<string, string> = {};
    for (const m of activeGroup.members) {
      targetMap[m.id] = '0';
    }
    setNewFundMemberTargets(targetMap);
    setNewFundInitialAmount('');
    setNewFundInitialReason('');
    setNewFundDate(getTodayIsoDate());
    setNewFundError('');
  };

  const handleSubmitCreateAdditionalFund = async (e: React.FormEvent) => {
    e.preventDefault();
    if (isSubmitting) return;
    setNewFundError('');

    const cleanName = newFundName.trim();
    if (!cleanName) {
      setNewFundError(t.fundNameRequiredError);
      return;
    }
    const descCheck = validateDescription(newFundDesc, { required: false });
    if (!descCheck.valid) {
      setNewFundError(descCheck.message || 'Please enter a valid description.');
      return;
    }
    const dateCheck = validateTransactionDate(newFundDate);
    if (!dateCheck.valid) {
      setNewFundError(t.futureDateNotAllowedError);
      return;
    }

    const parsedExpected = parseFloat(newFundExpected) || 0;
    const parsedInitial = parseFloat(newFundInitialAmount) || 0;
    const memberTargetsPayload: Record<string, number> = {};
    if (newFundMode === 'custom') {
      for (const m of activeGroup.members) {
        const val = parseFloat(newFundMemberTargets[m.id] || '0');
        memberTargetsPayload[m.id] = Number.isFinite(val) && val >= 0 ? val : 0;
      }
    }

    setIsSubmitting(true);
    try {
      const res = await createAdditionalFund({
        name: cleanName,
        description: descCheck.value,
        contributionMode: newFundMode,
        expectedContributionPerMember: newFundMode === 'flexible' ? 0 : parsedExpected,
        memberTargets: memberTargetsPayload,
        initialAmount: parsedInitial > 0 ? parsedInitial : 0,
        initialReason: newFundInitialReason.trim() || undefined,
        date: dateCheck.date,
      });
      if (!res.success) {
        setNewFundError(res.message);
        return;
      }
      setIsCreateFundOpen(false);
      showToast(res.message);
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleOpenManageMemberModal = (memberId: string) => {
    if (!canManageMembers) {
      showToast(t.unauthorizedActionError);
      return;
    }
    setManageMemberTargetId(memberId);
    setManageFundId(fundBreakdowns.primaryFund.id);
    setManageAction('add');
    setManageAmount('');
    setManageReason('');
    setManageDate(getTodayIsoDate());
    setManageError('');
  };

  const handleSubmitManageMember = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!manageMemberTargetId || isSubmitting) return;
    setManageError('');

    const parsedAmt = parseFloat(manageAmount);
    if (
      !Number.isFinite(parsedAmt) ||
      (manageAction === 'set_target' ? parsedAmt < 0 : parsedAmt <= 0)
    ) {
      setManageError(t.invalidAmountError);
      return;
    }

    const cleanReason = manageReason.trim();
    if ((manageAction === 'add' || manageAction === 'deduct') && !cleanReason) {
      setManageError(t.reasonRequiredError);
      return;
    }

    const dateCheck = validateTransactionDate(manageDate);
    if (!dateCheck.valid) {
      setManageError(t.futureDateNotAllowedError);
      return;
    }

    setIsSubmitting(true);
    try {
      const res = await manageMemberFund({
        fundId: manageFundId || fundBreakdowns.primaryFund.id,
        targetMemberId: manageMemberTargetId,
        action: manageAction,
        amount: parsedAmt,
        reason: cleanReason,
        date: dateCheck.date,
      });
      if (!res.success) {
        setManageError(res.message);
        return;
      }
      setManageMemberTargetId(null);
      showToast(res.message);
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleConfirmSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (isSubmitting) return;
    setModalError('');

    const parsedAmount = parseFloat(amountReceivedInput) || 0;
    if (parsedAmount <= 0) {
      setModalError(t.invalidAmountError);
      return;
    }

    setIsSubmitting(true);
    try {
      if (isAdminOrCoAdmin) {
        const res = await confirmContribution(selectedMemberId, parsedAmount, notesInput.trim());
        if (!res.success) {
          setModalError(res.message);
          return;
        }
        onCloseConfirmModal();
        showToast(res.message);
        return;
      }

      // Regular member: submit new or update pending fund request (awaiting Admin approval)
      const res = editingRequestId
        ? await updateFundRequest(editingRequestId, parsedAmount, notesInput.trim())
        : await requestFundContribution(parsedAmount, notesInput.trim());

      if (!res.success) {
        setModalError(res.message);
        return;
      }

      onCloseConfirmModal();
      setEditingRequestId(null);
      setAmountReceivedInput('');
      setNotesInput('');
      showToast(res.message);
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleReviewRequest = async (reqId: string, decision: 'approved' | 'rejected') => {
    if (reviewingRequest) return;
    setReviewingRequest({ id: reqId, decision });
    try {
      const res = await reviewFundRequest(reqId, decision);
      showToast(res.message);
    } finally {
      setReviewingRequest(null);
    }
  };

  const handleCancelRequest = async (reqId: string) => {
    if (cancelingRequestId) return;
    setCancelingRequestId(reqId);
    try {
      const res = await cancelFundRequest(reqId);
      showToast(res.message);
    } finally {
      setCancelingRequestId(null);
    }
  };

  const groupRequests = fundRequests.filter((r) => r.groupId === activeGroup.id);
  const pendingAdminRequests = groupRequests.filter((r) => r.status === 'pending');
  const myFundRequests = groupRequests.filter((r) => r.memberId === currentMember.id);

  const selectedMember = activeGroup.members.find((m) => m.id === selectedMemberId);
  const totalAdjustedOut = financialSummary.totalFundDeducted + financialSummary.totalFundReturned;

  const parsedModalAdjustmentAmount = parseFloat(adjustmentAmountInput) || 0;
  const previewAfterBalance =
    adjustmentModalMode === 'add'
      ? Math.round((selectedAdjustmentAvailable + parsedModalAdjustmentAmount) * 100) / 100
      : Math.round((selectedAdjustmentAvailable - parsedModalAdjustmentAmount) * 100) / 100;

  const manageTargetMember = manageMemberTargetId
    ? activeGroup.members.find((m) => m.id === manageMemberTargetId) || null
    : null;
  const selectedManageSummary =
    fundBreakdowns.byFundId[manageFundId] ||
    fundBreakdowns.byFundId[fundBreakdowns.primaryFund.id];
  const manageMemberContribInFund =
    manageTargetMember && selectedManageSummary
      ? selectedManageSummary.memberNetContributions[manageTargetMember.id] || 0
      : 0;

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

      {/* Fund Metrics Summary: Collected & Remaining Fund */}
      <div className="grid grid-cols-2 gap-2">
        <div className="p-3 rounded-2xl bg-white/95 shadow-xs border border-black/[0.04] flex flex-col justify-between">
          <div className="flex items-center justify-between">
            <span className="text-[9.5px] font-semibold uppercase text-outline tracking-wider">
              {t.totalCollected}
            </span>
            <span className="w-5.5 h-5.5 rounded-full bg-emerald-50 text-emerald-800 flex items-center justify-center">
              <span className="material-symbols-outlined text-[13px]">account_balance</span>
            </span>
          </div>
          <div className="mt-1">
            <span dir="ltr" className="text-lg font-bold text-emerald-800">
              {financialSummary.totalContributions.toLocaleString()}
            </span>
            <span className="text-[9.5px] text-outline font-semibold ms-1">
              {activeGroup.currency}
            </span>
            <p className="text-[9px] text-outline mt-0.5">
              {t.fromMembersCount(activeGroup.members.length)}
              {financialSummary.totalFundAdded > 0
                ? ` · +${financialSummary.totalFundAdded.toLocaleString()} ${t.fundHistoryFilterAdded}`
                : ''}
            </p>
          </div>
        </div>

        <div className="p-3 rounded-2xl bg-white/95 shadow-xs border border-black/[0.04] flex flex-col justify-between">
          <div className="flex items-center justify-between">
            <span className="text-[9.5px] font-semibold uppercase text-outline tracking-wider">
              {t.remainingFund}
            </span>
            <span className="w-5.5 h-5.5 rounded-full bg-primary-fixed text-primary flex items-center justify-center">
              <span className="material-symbols-outlined text-[13px]">savings</span>
            </span>
          </div>
          <div className="mt-1">
            <span
              dir="ltr"
              className={`text-lg font-bold ${
                financialSummary.remainingGroupFund >= 0 ? 'text-on-surface' : 'text-rose-700'
              }`}
            >
              {financialSummary.remainingGroupFund.toLocaleString()}
            </span>
            <span className="text-[9.5px] text-outline font-semibold ms-1">
              {activeGroup.currency}
            </span>
            <p className="text-[9px] text-outline mt-0.5">
              {t.spentFromFund(financialSummary.totalPaidFromGroupFund.toLocaleString())}
              {totalAdjustedOut > 0
                ? ` · -${totalAdjustedOut.toLocaleString()}`
                : ''}
            </p>
          </div>
        </div>
      </div>

      {/* Role Action Bar: Admin/Co-Admin fund actions; Member submits request for Admin approval */}
      <div className="p-2.5 rounded-2xl bg-white/95 shadow-xs border border-black/[0.04] flex flex-col gap-2">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2 min-w-0">
            <div className="w-7 h-7 rounded-lg bg-primary-fixed text-primary flex items-center justify-center text-[10px] font-bold shrink-0">
              {currentMember.name.substring(0, 2).toUpperCase()}
            </div>
            <div className="min-w-0">
              <div className="flex items-center gap-1.5">
                <span className="text-xs font-semibold text-on-surface truncate">
                  {currentMember.name}
                </span>
                <span className="text-[8.5px] px-1.5 py-0.2 rounded bg-surface-container font-semibold uppercase text-outline">
                  {currentMember.role === 'main_admin'
                    ? t.adminBadge
                    : currentMember.role === 'co_admin'
                    ? t.coAdminBadge
                    : t.memberRoleLabel}
                </span>
              </div>
              <span className="text-[10px] text-outline truncate block">
                {isAdminOrCoAdmin ? t.authorizedAddFund : t.requestFundDesc}
              </span>
            </div>
          </div>

          {!isAdminOrCoAdmin && (
            <button
              type="button"
              onClick={handleOpenMemberRequest}
              className="h-7.5 px-3 rounded-xl text-[11px] font-semibold flex items-center gap-1 transition-all shadow-xs shrink-0 bg-amber-600 text-white hover:bg-amber-700 active:scale-95 cursor-pointer"
            >
              <span className="material-symbols-outlined text-[14px]">send</span>
              <span>{t.requestFundBtn}</span>
            </button>
          )}
        </div>

        {canAddOrDeduct && (
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-1.5 pt-1 border-t border-black/[0.04]">
            <button
              type="button"
              onClick={() => handleOpenForMember(currentMember.id)}
              className="h-7.5 px-2.5 rounded-xl text-[10.5px] font-semibold flex items-center justify-center gap-1 transition-all shadow-xs bg-primary text-white hover:bg-primary-container active:scale-95 cursor-pointer"
            >
              <span className="material-symbols-outlined text-[13px]">person_add</span>
              <span className="truncate">{t.addFund}</span>
            </button>

            <button
              type="button"
              onClick={() => handleOpenAdjustmentModal('add')}
              className="h-7.5 px-2.5 rounded-xl text-[10.5px] font-semibold flex items-center justify-center gap-1 transition-all border border-emerald-200 bg-emerald-50 text-emerald-800 hover:bg-emerald-100 active:scale-95 cursor-pointer"
            >
              <span className="material-symbols-outlined text-[13px]">add_circle</span>
              <span className="truncate">{t.addMoneyShort}</span>
            </button>

            <button
              type="button"
              onClick={() => handleOpenAdjustmentModal('deduct')}
              className="h-7.5 px-2.5 rounded-xl text-[10.5px] font-semibold flex items-center justify-center gap-1 transition-all border border-rose-200 bg-rose-50 text-rose-800 hover:bg-rose-100 active:scale-95 cursor-pointer"
            >
              <span className="material-symbols-outlined text-[13px]">remove_circle</span>
              <span className="truncate">{t.deductShort}</span>
            </button>

            {canReturnFund && (
              <button
                type="button"
                onClick={() => handleOpenAdjustmentModal('return')}
                className="h-7.5 px-2.5 rounded-xl text-[10.5px] font-semibold flex items-center justify-center gap-1 transition-all border border-sky-200 bg-sky-50 text-sky-900 hover:bg-sky-100 active:scale-95 cursor-pointer"
              >
                <span className="material-symbols-outlined text-[13px]">undo</span>
                <span className="truncate">{t.returnShort}</span>
              </button>
            )}
          </div>
        )}
      </div>

      {/* GROUP FUNDS SECTION (Primary + Additional Funds with Main Admin Customize & Create) */}
      <div className="space-y-1.5">
        <div className="flex items-center justify-between px-1">
          <div className="flex items-center gap-1.5">
            <span className="text-[11px] font-semibold text-outline uppercase tracking-wider">
              {t.groupFundsSectionTitle}
            </span>
            <span className="text-[10px] text-outline font-semibold">
              ({fundBreakdowns.funds.length})
            </span>
          </div>
          {canCreateNewFund && (
            <button
              type="button"
              onClick={handleOpenCreateAdditionalFund}
              className="h-6.5 px-2.5 rounded-lg bg-primary/10 hover:bg-primary/15 text-primary text-[10px] font-semibold flex items-center gap-1 cursor-pointer transition-colors"
            >
              <span className="material-symbols-outlined text-[13px]">add_box</span>
              <span>{t.newFundBtn}</span>
            </button>
          )}
        </div>

        <div className="flex flex-col gap-1.5">
          {fundBreakdowns.funds.map((summary) => {
            const { fund } = summary;
            const modeLabel =
              fund.contributionMode === 'custom'
                ? t.modeCustomLabel
                : fund.contributionMode === 'flexible'
                ? t.modeFlexibleLabel
                : t.modeEqualLabel;
            return (
              <div
                key={fund.id}
                className={`p-3 rounded-2xl bg-white/95 shadow-xs border flex items-center justify-between gap-2 ${
                  fund.isPrimary ? 'border-primary/20' : 'border-black/[0.04]'
                }`}
              >
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-1.5 flex-wrap">
                    <span className="text-xs font-bold text-on-surface truncate">
                      {fund.name}
                    </span>
                    <span
                      className={`text-[8.5px] px-1.5 py-0.2 rounded font-semibold uppercase ${
                        fund.isPrimary
                          ? 'bg-primary-fixed text-primary'
                          : 'bg-primary-fixed/70 text-on-primary-fixed-variant border border-primary/20'
                      }`}
                    >
                      {fund.isPrimary ? t.primaryFundBadge : t.additionalFundBadge}
                    </span>
                    <span className="text-[8.5px] px-1.5 py-0.2 rounded bg-surface-container text-on-surface-variant font-medium">
                      {modeLabel}
                    </span>
                  </div>
                  {fund.description && (
                    <p className="text-[10px] text-outline truncate mt-0.5">{fund.description}</p>
                  )}
                  <p className="text-[9.5px] text-outline mt-0.5">
                    {fund.contributionMode === 'flexible'
                      ? t.flexibleTargetLabel
                      : t.memberTargetBadge(
                          `${fund.expectedContributionPerMember.toLocaleString()} ${activeGroup.currency}`
                        )}
                  </p>
                </div>

                <div className="flex items-center gap-2 shrink-0">
                  <div className="text-end">
                    <span
                      dir="ltr"
                      className={`text-xs font-bold block ${
                        summary.availableBalance >= 0 ? 'text-emerald-800' : 'text-rose-700'
                      }`}
                    >
                      {summary.availableBalance.toLocaleString()} {activeGroup.currency}
                    </span>
                    <span className="text-[9px] text-outline block">
                      {t.fundAvailableShort('')}
                    </span>
                  </div>

                  {canCustomize && (
                    <button
                      type="button"
                      onClick={() => handleOpenCustomizeFundModal(fund)}
                      className="h-7 px-2 rounded-lg bg-surface-container hover:bg-surface-container-high text-on-surface text-[10px] font-semibold flex items-center gap-0.5 cursor-pointer transition-colors"
                    >
                      <span className="material-symbols-outlined text-[13px]">tune</span>
                      <span>{t.customizeFundBtn}</span>
                    </button>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      </div>

      {/* ADMIN / CO-ADMIN: PENDING FUND APPROVAL QUEUE */}
      {canApprove && pendingAdminRequests.length > 0 && (
        <div className="space-y-1.5">
          <div className="flex items-center justify-between px-1">
            <span className="text-[11px] font-semibold text-amber-800 uppercase tracking-wider">
              {t.pendingFundRequests} ({pendingAdminRequests.length})
            </span>
          </div>

          <div className="flex flex-col gap-1.5">
            {pendingAdminRequests.map((req) => (
              <div
                key={req.id}
                className="p-2.5 rounded-2xl bg-amber-50/70 border border-amber-200 shadow-xs flex items-center justify-between gap-2"
              >
                <div className="flex items-center gap-2 min-w-0">
                  <div className="w-7 h-7 rounded-full bg-amber-200/80 text-amber-950 font-bold text-[10px] flex items-center justify-center shrink-0">
                    {req.memberName.substring(0, 2).toUpperCase()}
                  </div>
                  <div className="min-w-0">
                    <div className="flex items-center gap-1.5 flex-wrap">
                      <span className="text-xs font-semibold text-on-surface truncate">
                        {req.memberName}
                      </span>
                      <span className="text-[8.5px] px-1.5 py-0.2 rounded-full bg-amber-200 text-amber-900 font-semibold uppercase">
                        {t.pendingApprovalBadge}
                      </span>
                    </div>
                    <p className="text-[10px] text-on-surface-variant truncate">
                      <span dir="ltr" className="font-bold text-amber-950">
                        +{req.amount.toLocaleString()} {activeGroup.currency}
                      </span>
                      {req.notes ? ` · ${req.notes}` : ''} · <span dir="ltr">{req.date}</span>
                    </p>
                  </div>
                </div>

                <div className="flex items-center gap-1 shrink-0">
                  {(() => {
                    const isReviewingRow = reviewingRequest?.id === req.id;
                    const isApproving =
                      isReviewingRow && reviewingRequest?.decision === 'approved';
                    const isDeclining =
                      isReviewingRow && reviewingRequest?.decision === 'rejected';
                    return (
                      <>
                        <button
                          type="button"
                          disabled={isReviewingRow}
                          onClick={() => handleReviewRequest(req.id, 'approved')}
                          className="h-7 px-2.5 rounded-lg bg-emerald-700 hover:bg-emerald-800 text-white text-[10.5px] font-semibold flex items-center gap-1 cursor-pointer active:scale-95 transition-all disabled:opacity-60"
                        >
                          {isApproving ? (
                            <>
                              <ButtonSpinner className="w-3 h-3" />
                              <span>{t.processingLabel}</span>
                            </>
                          ) : (
                            <>
                              <span className="material-symbols-outlined text-[13px]">check</span>
                              <span>{t.approveBtn}</span>
                            </>
                          )}
                        </button>
                        <button
                          type="button"
                          disabled={isReviewingRow}
                          onClick={() => handleReviewRequest(req.id, 'rejected')}
                          className="h-7 px-2 rounded-lg bg-white hover:bg-rose-50 border border-rose-200 text-rose-700 text-[10.5px] font-semibold flex items-center gap-1 cursor-pointer active:scale-95 transition-all disabled:opacity-60"
                        >
                          {isDeclining ? (
                            <>
                              <ButtonSpinner className="w-3 h-3 text-rose-700" />
                              <span>{t.processingLabel}</span>
                            </>
                          ) : (
                            <>
                              <span className="material-symbols-outlined text-[13px]">close</span>
                              <span>{t.declineBtn}</span>
                            </>
                          )}
                        </button>
                      </>
                    );
                  })()}
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* REGULAR MEMBER: OWN FUND REQUESTS (Pending / Approved / Declined) */}
      {!canApprove && myFundRequests.length > 0 && (
        <div className="space-y-1.5">
          <div className="flex items-center justify-between px-1">
            <span className="text-[11px] font-semibold text-outline uppercase tracking-wider">
              {t.yourFundRequests} ({myFundRequests.length})
            </span>
          </div>

          <div className="flex flex-col gap-1.5">
            {myFundRequests.map((req) => {
              const isPending = req.status === 'pending';
              const isApproved = req.status === 'approved';
              return (
                <div
                  key={req.id}
                  className={`p-2.5 rounded-2xl border shadow-xs flex items-center justify-between gap-2 ${
                    isPending
                      ? 'bg-amber-50/70 border-amber-200'
                      : isApproved
                      ? 'bg-emerald-50/50 border-emerald-200/70'
                      : 'bg-rose-50/50 border-rose-200/70'
                  }`}
                >
                  <div className="min-w-0">
                    <div className="flex items-center gap-1.5 flex-wrap">
                      <span dir="ltr" className="text-xs font-bold text-on-surface">
                        +{req.amount.toLocaleString()} {activeGroup.currency}
                      </span>
                      <span
                        className={`text-[8.5px] px-1.5 py-0.2 rounded-full font-semibold uppercase ${
                          isPending
                            ? 'bg-amber-200 text-amber-900'
                            : isApproved
                            ? 'bg-emerald-100 text-emerald-800'
                            : 'bg-rose-100 text-rose-800'
                        }`}
                      >
                        {isPending
                          ? t.pendingApprovalBadge
                          : isApproved
                          ? t.approvedBadge
                          : t.declinedBadge}
                      </span>
                    </div>
                    <p className="text-[10px] text-outline truncate mt-0.5">
                      {req.notes ? `${req.notes} · ` : ''}
                      <span dir="ltr">{req.date}</span>
                      {req.reviewedByAdminName ? ` · ${t.reviewedBy(req.reviewedByAdminName)}` : ''}
                    </p>
                  </div>

                  {isPending && (
                    <div className="flex items-center gap-1 shrink-0">
                      <button
                        type="button"
                        disabled={cancelingRequestId === req.id}
                        onClick={() => handleOpenEditRequest(req.id, req.amount, req.notes)}
                        className="h-7 px-2 rounded-lg bg-white border border-black/[0.08] text-primary text-[10px] font-semibold cursor-pointer hover:bg-surface-container disabled:opacity-60"
                      >
                        {t.editRequestBtn}
                      </button>
                      <button
                        type="button"
                        disabled={cancelingRequestId === req.id}
                        onClick={() => handleCancelRequest(req.id)}
                        className="h-7 px-2 rounded-lg bg-white border border-rose-200 text-rose-700 text-[10px] font-semibold cursor-pointer hover:bg-rose-50 disabled:opacity-60 flex items-center gap-1"
                      >
                        {cancelingRequestId === req.id ? (
                          <>
                            <ButtonSpinner className="w-3 h-3 text-rose-700" />
                            <span>{t.processingLabel}</span>
                          </>
                        ) : (
                          <span>{t.cancelRequestBtn}</span>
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

      {/* Group Members & Total Given by Each Person */}
      <div className="space-y-1.5">
        <div className="flex items-center justify-between px-1">
          <div className="flex items-center gap-1.5">
            <span className="text-[11px] font-semibold text-outline uppercase tracking-wider">
              {t.membersFundSummary}
            </span>
            <span className="text-[10px] text-outline font-semibold">
              ({activeGroup.members.length})
            </span>
          </div>
          <span className="text-[10px] text-outline">
            {t.codeLabel}: <span dir="ltr" className="font-mono font-semibold text-on-surface">{activeGroup.code}</span>
          </span>
        </div>

        <div className="flex flex-col gap-1.5">
          {activeGroup.members.map((member) => {
            const contrib = contributions.find(
              (c) => c.groupId === activeGroup.id && c.memberId === member.id
            );
            const totalGiven = contrib?.confirmedAmount || 0;
            const effectiveTarget = getMemberEffectiveExpectedTarget(
              fundBreakdowns.primaryFund,
              member.id,
              contrib?.expectedAmount ?? activeGroup.expectedContributionPerMember ?? 10000
            );
            const isMe = member.id === currentMember.id;

            return (
              <div
                key={member.id}
                className={`p-3 rounded-2xl bg-white/95 shadow-xs border flex items-center justify-between gap-2 ${
                  isMe ? 'border-primary/20 ring-1 ring-primary/10' : 'border-black/[0.04]'
                }`}
              >
                <div className="flex items-center gap-2 min-w-0">
                  <div className="w-7.5 h-7.5 rounded-full bg-surface-container text-on-surface font-semibold text-[10.5px] flex items-center justify-center shrink-0">
                    {member.name.substring(0, 2).toUpperCase()}
                  </div>
                  <div className="min-w-0">
                    <div className="flex items-center gap-1.5 flex-wrap">
                      <span className="text-xs font-semibold text-on-surface truncate">
                        {member.name}
                      </span>
                      {isMe && (
                        <span className="text-[8.5px] px-1 py-0.2 rounded bg-primary/10 text-primary font-bold">
                          {t.youBadge}
                        </span>
                      )}
                      {member.role === 'main_admin' && (
                        <span className="text-[8.5px] px-1 py-0.2 rounded bg-emerald-100 text-emerald-800 font-semibold">
                          {t.adminBadge}
                        </span>
                      )}
                      {member.role === 'co_admin' && (
                        <span className="text-[8.5px] px-1 py-0.2 rounded bg-amber-100 text-amber-800 font-semibold">
                          {t.coAdminBadge}
                        </span>
                      )}
                    </div>
                    <span className="text-[10px] text-outline truncate block">
                      {(member.universityStage ? t.stageOptions[member.universityStage] : '') ||
                        member.roomNumber ||
                        (member.username ? `@${member.username}` : '')}
                      {contrib?.confirmedByAdminName
                        ? `${
                            member.universityStage || member.roomNumber || member.username ? ' · ' : ''
                          }${t.lastAddedBy(contrib.confirmedByAdminName)}`
                        : ''}
                    </span>
                    <span className="text-[9.5px] text-outline block mt-0.5">
                      {fundBreakdowns.primaryFund.contributionMode === 'flexible'
                        ? t.flexibleTargetLabel
                        : t.memberTargetBadge(
                            `${effectiveTarget.toLocaleString()} ${activeGroup.currency}`
                          )}
                    </span>
                  </div>
                </div>

                <div className="flex items-center gap-1.5 shrink-0">
                  <div className="text-end">
                    <span
                      dir="ltr"
                      className={`text-xs font-bold block ${
                        totalGiven > 0 ? 'text-emerald-700' : 'text-outline'
                      }`}
                    >
                      {totalGiven.toLocaleString()} {activeGroup.currency}
                    </span>
                    <span className="text-[9px] text-outline block">{t.totalGiven}</span>
                  </div>

                  {canManageMembers && (
                    <button
                      type="button"
                      onClick={() => handleOpenManageMemberModal(member.id)}
                      className="h-7 px-2 rounded-lg bg-primary-fixed/70 hover:bg-primary-fixed border border-primary/20 text-primary text-[10px] font-semibold flex items-center gap-0.5 cursor-pointer transition-colors"
                    >
                      <span className="material-symbols-outlined text-[13px]">manage_accounts</span>
                      <span>{t.manageMemberBtn}</span>
                    </button>
                  )}

                  {isAdminOrCoAdmin && !canManageMembers && (
                    <button
                      type="button"
                      onClick={() => handleOpenForMember(member.id)}
                      className="h-7 px-2.5 rounded-lg bg-emerald-50 hover:bg-emerald-100 border border-emerald-200 text-emerald-800 text-[10.5px] font-semibold flex items-center gap-0.5 cursor-pointer transition-colors"
                    >
                      <span className="material-symbols-outlined text-[13px]">add</span>
                      <span>{t.addShort}</span>
                    </button>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      </div>

      {/* Fund History (Added, Member Fund, Deducted, Returned) */}
      <div className="space-y-1.5 pt-1">
        <div className="flex items-center justify-between px-1">
          <span className="text-[11px] font-semibold text-outline uppercase tracking-wider">
            {t.fundHistoryTitle}
          </span>
          <span className="text-[10px] text-outline font-medium">
            {t.entriesCount(filteredFundHistory.length)}
          </span>
        </div>

        <div className="flex items-center gap-1 overflow-x-auto no-scrollbar py-0.5">
          {(
            [
              { id: 'all', label: t.fundHistoryFilterAll },
              { id: 'added', label: t.fundHistoryFilterAdded },
              { id: 'customized', label: t.fundHistoryFilterCustomized },
              { id: 'deducted', label: t.fundHistoryFilterDeducted },
              { id: 'returned', label: t.fundHistoryFilterReturned },
            ] as const
          ).map((tab) => (
            <button
              key={tab.id}
              type="button"
              onClick={() => setHistoryFilter(tab.id)}
              className={`px-2.5 py-0.5 rounded-lg text-[10px] font-semibold whitespace-nowrap transition-all cursor-pointer ${
                historyFilter === tab.id
                  ? 'bg-primary text-white'
                  : 'bg-surface-container text-outline hover:text-on-surface'
              }`}
            >
              {tab.label}
            </button>
          ))}
        </div>

        <div className="bg-white/95 rounded-2xl shadow-xs border border-black/[0.04] divide-y divide-black/[0.03] overflow-hidden">
          {filteredFundHistory.length === 0 ? (
            <div className="p-4 text-center text-xs text-outline">
              <span className="material-symbols-outlined text-xl text-outline mb-1 block">
                payments
              </span>
              {t.noFundsAddedYet}
              {isAdminOrCoAdmin ? ` ${t.tapAddFundHint}` : ''}
            </div>
          ) : (
            filteredFundHistory.map((item) => {
              const timeStr = formatTimeLabel(item.sortMs);
              const badgeStyle =
                item.kind === 'add'
                  ? 'bg-emerald-100 text-emerald-900'
                  : item.kind === 'member_add'
                  ? 'bg-teal-50 text-teal-800 border border-teal-200'
                  : item.kind === 'member_deduct' || item.kind === 'deduct'
                  ? 'bg-rose-100 text-rose-800'
                  : item.kind === 'customize'
                  ? 'bg-primary-fixed text-on-primary-fixed'
                  : 'bg-sky-100 text-sky-900';

              const iconBg =
                item.kind === 'add' || item.kind === 'member_add'
                  ? 'bg-emerald-50 text-emerald-800'
                  : item.kind === 'deduct' || item.kind === 'member_deduct'
                  ? 'bg-rose-50 text-rose-700'
                  : item.kind === 'customize'
                  ? 'bg-primary-fixed/70 text-primary'
                  : 'bg-sky-50 text-sky-800';

              const iconName =
                item.kind === 'add'
                  ? 'add_circle'
                  : item.kind === 'member_add'
                  ? 'south_west'
                  : item.kind === 'deduct' || item.kind === 'member_deduct'
                  ? 'remove_circle'
                  : item.kind === 'customize'
                  ? 'tune'
                  : 'undo';

              const badgeText =
                item.kind === 'add'
                  ? t.fundAddedBadge
                  : item.kind === 'member_add'
                  ? t.fundMemberAddedBadge
                  : item.kind === 'member_deduct'
                  ? t.memberDeductBadge
                  : item.kind === 'deduct'
                  ? t.fundDeductedBadge
                  : item.kind === 'customize'
                  ? t.fundCustomizedBadge
                  : t.fundReturnedBadge;

              const responsibleLabel =
                item.kind === 'add'
                  ? t.addedByLabel(item.actorName)
                  : item.kind === 'deduct' || item.kind === 'member_deduct'
                  ? t.deductedByLabel(item.actorName)
                  : item.kind === 'return'
                  ? t.authorizedByLabel(item.actorName)
                  : item.kind === 'customize'
                  ? t.customizedByLabel(item.actorName)
                  : t.givenByName(item.actorName);

              const affectedMember = item.targetMemberName || item.recipientName;

              return (
                <div
                  key={item.id}
                  className="p-2.5 flex items-start justify-between gap-2 hover:bg-surface-container-low/40 transition-colors"
                >
                  <div className="flex items-start gap-2 min-w-0">
                    <div
                      className={`w-7 h-7 rounded-lg flex items-center justify-center shrink-0 mt-0.5 ${iconBg}`}
                    >
                      <span className="material-symbols-outlined text-[15px]">{iconName}</span>
                    </div>
                    <div className="min-w-0">
                      <div className="flex items-center gap-1.5 flex-wrap">
                        <span
                          className={`text-[8.5px] px-1.5 py-0.2 rounded font-semibold uppercase ${badgeStyle}`}
                        >
                          {badgeText}
                        </span>
                        {item.fundName && (
                          <span className="text-[8.5px] px-1.5 py-0.2 rounded bg-surface-container text-on-surface-variant font-medium">
                            {item.fundName}
                          </span>
                        )}
                        {item.kind === 'return' && item.recipientName && (
                          <span className="text-[11px] font-semibold text-on-surface">
                            {t.returnedToLabel(item.recipientName)}
                          </span>
                        )}
                        {(item.kind === 'member_add' ||
                          item.kind === 'member_deduct' ||
                          (item.kind === 'customize' && item.targetMemberName)) &&
                          affectedMember && (
                            <span className="text-[11px] font-semibold text-on-surface">
                              {t.memberFundAffectedLabel(affectedMember)}
                            </span>
                          )}
                      </div>

                      <p className="text-xs font-medium text-on-surface mt-0.5 break-words">
                        {item.kind === 'member_add' && !item.targetMemberName
                          ? item.reason
                          : item.kind === 'customize'
                          ? item.reason
                          : t.reasonPrefix(item.reason)}
                      </p>

                      <p className="text-[10px] text-outline mt-0.5 flex items-center gap-1 flex-wrap">
                        <span>{responsibleLabel}</span>
                        <span>·</span>
                        <span dir="ltr">
                          {item.date}
                          {timeStr ? ` ${timeStr}` : ''}
                        </span>
                      </p>
                    </div>
                  </div>

                  {!item.isNeutral && (
                    <div className="text-end shrink-0 ps-2">
                      <span
                        dir="ltr"
                        className={`text-xs font-bold block ${
                          item.kind === 'deduct' || item.kind === 'member_deduct'
                            ? 'text-rose-700'
                            : item.kind === 'return'
                            ? 'text-sky-800'
                            : 'text-emerald-700'
                        }`}
                      >
                        {item.isOutflow ? '-' : '+'}
                        {item.amount.toLocaleString()} {activeGroup.currency}
                      </span>
                    </div>
                  )}
                </div>
              );
            })
          )}
        </div>
      </div>

      {/* MODAL 1: Add to Group Fund (Member Contribution) OR Request Fund Approval */}
      {isConfirmModalOpen && (
        <div className="fixed inset-0 z-50 flex items-end justify-center">
          <div
            className="fixed inset-0 bg-black/30 backdrop-blur-xs transition-opacity"
            onClick={onCloseConfirmModal}
          />
          <div className="relative w-full max-w-md bg-white rounded-t-2xl p-4 shadow-xl flex flex-col gap-3 z-10 animate-in slide-in-from-bottom duration-200 border-t border-black/[0.05] text-start">
            <div className="w-8 h-1 bg-surface-container-highest rounded-full mx-auto -mt-0.5 mb-1"></div>
            <div className="flex items-center justify-between pb-1 border-b border-black/[0.04]">
              <div>
                <span className="text-[10px] font-semibold uppercase text-secondary block">
                  {isAdminOrCoAdmin
                    ? currentMember.role === 'main_admin'
                      ? t.adminBadge
                      : t.coAdminBadge
                    : t.memberRoleLabel}
                </span>
                <h3 className="text-sm font-bold text-on-surface">
                  {isAdminOrCoAdmin
                    ? t.addToGroupFund
                    : editingRequestId
                    ? t.editFundRequestTitle
                    : t.requestFundApproval}
                </h3>
              </div>
              <button
                type="button"
                onClick={onCloseConfirmModal}
                className="w-7 h-7 rounded-full bg-surface-container flex items-center justify-center text-outline hover:text-on-surface cursor-pointer"
              >
                <span className="material-symbols-outlined text-[16px]">close</span>
              </button>
            </div>

            {modalError && (
              <div className="p-2.5 rounded-xl bg-error-container text-on-error-container text-xs font-medium">
                {modalError}
              </div>
            )}

            <form onSubmit={handleConfirmSubmit} className="space-y-2.5">
              {isAdminOrCoAdmin ? (
                <div>
                  <label className="text-[11px] font-semibold text-on-surface block mb-1">
                    {t.whoGaveMoney}
                  </label>
                  <div className="grid grid-cols-3 gap-1">
                    {activeGroup.members.map((m) => (
                      <button
                        key={m.id}
                        type="button"
                        onClick={() => setSelectedMemberId(m.id)}
                        className={`py-1.5 px-1 rounded-lg text-xs font-semibold text-center transition-all cursor-pointer truncate ${
                          selectedMemberId === m.id
                            ? 'bg-primary text-white shadow-xs'
                            : 'bg-surface-container text-on-surface hover:bg-surface-container-high'
                        }`}
                      >
                        {m.name.split(' ')[0]} {m.id === currentMember.id ? `(${t.youBadge})` : ''}
                      </button>
                    ))}
                  </div>
                </div>
              ) : (
                <div className="p-2.5 rounded-xl bg-amber-50 border border-amber-200 text-[11px] text-amber-950 leading-snug">
                  {t.requestFundInfoBanner}
                </div>
              )}

              <div>
                <label className="text-[11px] font-semibold text-on-surface block mb-0.5">
                  {isAdminOrCoAdmin
                    ? `${t.amountGivenBy(selectedMember?.name || '')} (${activeGroup.currency}) *`
                    : `${t.amountYouGave} (${activeGroup.currency}) *`}
                </label>
                <div className="flex items-center px-3 py-1.5 rounded-xl bg-surface-container-low border border-black/[0.04]">
                  <input
                    type="number"
                    step="any"
                    min="0.01"
                    required
                    placeholder="20000"
                    value={amountReceivedInput}
                    onChange={(e) => setAmountReceivedInput(e.target.value)}
                    className="w-full bg-transparent text-lg font-bold text-on-surface outline-none"
                  />
                  <span className="text-xs font-semibold text-outline ms-1">
                    {activeGroup.currency}
                  </span>
                </div>
              </div>

              <div className="grid grid-cols-4 gap-1">
                {[10000, 20000, 30000, 50000].map((amt) => (
                  <button
                    key={amt}
                    type="button"
                    onClick={() => setAmountReceivedInput(amt.toString())}
                    className="py-1 rounded-lg bg-surface-container text-xs font-medium text-on-surface hover:bg-surface-container-high transition-colors cursor-pointer"
                  >
                    {amt.toLocaleString()}
                  </button>
                ))}
              </div>

              <div>
                <label className="text-[11px] font-semibold text-on-surface block mb-0.5">
                  {t.noteOptional}
                </label>
                <input
                  type="text"
                  value={notesInput}
                  onChange={(e) => setNotesInput(e.target.value)}
                  placeholder={t.noteCashPlaceholder}
                  className="w-full h-8 px-2.5 rounded-xl bg-surface-container-low text-xs text-on-surface outline-none border border-black/[0.04]"
                />
              </div>

              <button
                type="submit"
                disabled={isSubmitting}
                className={`w-full h-9.5 rounded-xl text-white text-xs font-semibold flex items-center justify-center gap-1.5 shadow-xs active:scale-[0.98] transition-transform cursor-pointer disabled:opacity-60 ${
                  isAdminOrCoAdmin ? 'bg-primary hover:bg-primary-container' : 'bg-amber-600 hover:bg-amber-700'
                }`}
              >
                {isSubmitting ? (
                  <>
                    <ButtonSpinner className="w-3.5 h-3.5" />
                    <span>{editingRequestId ? t.savingLabel : t.processingLabel}</span>
                  </>
                ) : (
                  <>
                    <span className="material-symbols-outlined text-[16px]">
                      {isAdminOrCoAdmin ? 'check_circle' : 'send'}
                    </span>
                    <span>
                      {isAdminOrCoAdmin
                        ? t.addToGroupFund
                        : editingRequestId
                        ? t.updateFundRequest
                        : t.submitFundRequest}
                    </span>
                  </>
                )}
              </button>
            </form>
          </div>
        </div>
      )}

      {/* MODAL 2: Group Fund Adjustments (Add Money / Deduct Money / Main Admin Return Money) */}
      {adjustmentModalMode && (
        <div className="fixed inset-0 z-50 flex items-end justify-center">
          <div
            className="fixed inset-0 bg-black/30 backdrop-blur-xs transition-opacity"
            onClick={handleCloseAdjustmentModal}
          />
          <div className="relative w-full max-w-md bg-white rounded-t-2xl p-4 shadow-xl flex flex-col gap-3 z-10 animate-in slide-in-from-bottom duration-200 border-t border-black/[0.05] text-start max-h-[88vh] overflow-y-auto">
            <div className="w-8 h-1 bg-surface-container-highest rounded-full mx-auto -mt-0.5 mb-1"></div>
            <div className="flex items-center justify-between pb-1 border-b border-black/[0.04]">
              <div>
                <span className="text-[10px] font-semibold uppercase text-secondary block">
                  {currentMember.role === 'main_admin' ? t.adminBadge : t.coAdminBadge}
                </span>
                <h3 className="text-sm font-bold text-on-surface">
                  {adjustmentModalMode === 'add'
                    ? t.addMoneyToFund
                    : adjustmentModalMode === 'deduct'
                    ? t.deductMoneyFromFund
                    : t.returnMoneyFromFund}
                </h3>
              </div>
              <button
                type="button"
                onClick={handleCloseAdjustmentModal}
                className="w-7 h-7 rounded-full bg-surface-container flex items-center justify-center text-outline hover:text-on-surface cursor-pointer"
              >
                <span className="material-symbols-outlined text-[16px]">close</span>
              </button>
            </div>

            <div className="px-3 py-2 rounded-xl bg-surface-container-low border border-black/[0.04] flex items-center justify-between">
              <span className="text-[11px] font-medium text-on-surface">
                {t.availableBalanceLabel(
                  `${selectedAdjustmentAvailable.toLocaleString()} ${activeGroup.currency}`
                )}
              </span>
              {(adjustmentModalMode === 'deduct' || adjustmentModalMode === 'return') &&
                selectedAdjustmentAvailable > 0 && (
                  <button
                    type="button"
                    onClick={() =>
                      setAdjustmentAmountInput(selectedAdjustmentAvailable.toString())
                    }
                    className="px-2 py-0.5 rounded-lg bg-white border border-black/[0.08] text-[10px] font-semibold text-primary cursor-pointer hover:bg-surface-container"
                  >
                    {t.maxFundBtn}
                  </button>
                )}
            </div>

            {adjustmentError && (
              <div className="p-2.5 rounded-xl bg-error-container text-on-error-container text-xs font-medium">
                {adjustmentError}
              </div>
            )}

            <form onSubmit={handleAdjustmentSubmit} className="space-y-2.5">
              {canCustomize && fundBreakdowns.funds.length > 1 && (
                <div>
                  <label className="text-[11px] font-semibold text-on-surface block mb-1">
                    {t.selectFundLabel}
                  </label>
                  <select
                    value={selectedAdjustmentSummary?.fund.id || fundBreakdowns.primaryFund.id}
                    onChange={(e) => setAdjustmentFundId(e.target.value)}
                    className="w-full h-9 px-2.5 rounded-xl bg-surface-container-low text-xs font-medium text-on-surface outline-none border border-black/[0.06]"
                  >
                    {fundBreakdowns.funds.map((f) => (
                      <option key={f.fund.id} value={f.fund.id}>
                        {f.fund.name} ({f.availableBalance.toLocaleString()} {activeGroup.currency})
                      </option>
                    ))}
                  </select>
                </div>
              )}

              {adjustmentModalMode === 'return' && (
                <div>
                  <label className="text-[11px] font-semibold text-on-surface block mb-1">
                    {t.recipientLabel}
                  </label>
                  <select
                    value={adjustmentRecipientId}
                    onChange={(e) => setAdjustmentRecipientId(e.target.value)}
                    required
                    className="w-full h-9 px-2.5 rounded-xl bg-surface-container-low text-xs font-medium text-on-surface outline-none border border-black/[0.06]"
                  >
                    <option value="">{t.selectRecipientPlaceholder}</option>
                    {activeGroup.members.map((m) => (
                      <option key={m.id} value={m.id}>
                        {m.name} {m.id === currentMember.id ? `(${t.youBadge})` : ''}
                      </option>
                    ))}
                  </select>
                </div>
              )}

              <div>
                <label className="text-[11px] font-semibold text-on-surface block mb-0.5">
                  {t.amountLabel} ({activeGroup.currency}) *
                </label>
                <div className="flex items-center px-3 py-1.5 rounded-xl bg-surface-container-low border border-black/[0.04]">
                  <input
                    type="number"
                    step="any"
                    min="0.01"
                    required
                    placeholder="5000"
                    value={adjustmentAmountInput}
                    onChange={(e) => setAdjustmentAmountInput(e.target.value)}
                    className="w-full bg-transparent text-lg font-bold text-on-surface outline-none"
                  />
                  <span className="text-xs font-semibold text-outline ms-1">
                    {activeGroup.currency}
                  </span>
                </div>
                {parsedModalAdjustmentAmount > 0 && (
                  <p
                    dir="ltr"
                    className={`text-[10px] font-semibold mt-1 ${
                      previewAfterBalance < 0 ? 'text-rose-700' : 'text-outline'
                    }`}
                  >
                    {t.balanceAfterPreview(
                      selectedAdjustmentAvailable.toLocaleString(),
                      `${adjustmentModalMode === 'add' ? '+' : '−'} ${parsedModalAdjustmentAmount.toLocaleString()}`,
                      `${previewAfterBalance.toLocaleString()} ${activeGroup.currency}`
                    )}
                  </p>
                )}
              </div>

              <div>
                <label className="text-[11px] font-semibold text-on-surface block mb-0.5">
                  {t.adjustmentReasonLabel}
                </label>
                <input
                  type="text"
                  required
                  maxLength={200}
                  value={adjustmentReasonInput}
                  onChange={(e) => setAdjustmentReasonInput(e.target.value)}
                  placeholder={
                    adjustmentModalMode === 'add'
                      ? t.adjustmentReasonPlaceholderAdd
                      : adjustmentModalMode === 'deduct'
                      ? t.adjustmentReasonPlaceholderDeduct
                      : t.adjustmentReasonPlaceholderReturn
                  }
                  className="w-full h-9 px-2.5 rounded-xl bg-surface-container-low text-xs text-on-surface outline-none border border-black/[0.04]"
                />
              </div>

              <div>
                <label className="text-[11px] font-semibold text-on-surface block mb-0.5">
                  {t.fundAdjustmentDateLabel}
                </label>
                <input
                  type="date"
                  max={todayIso}
                  required
                  value={adjustmentDateInput}
                  onChange={(e) => setAdjustmentDateInput(e.target.value)}
                  className="w-full h-9 px-2.5 rounded-xl bg-surface-container-low text-xs text-on-surface outline-none border border-black/[0.04]"
                />
              </div>

              <button
                type="submit"
                disabled={isSubmitting}
                className={`w-full h-9.5 rounded-xl text-white text-xs font-semibold flex items-center justify-center gap-1.5 shadow-xs active:scale-[0.98] transition-transform cursor-pointer disabled:opacity-60 ${
                  adjustmentModalMode === 'add'
                    ? 'bg-emerald-700 hover:bg-emerald-800'
                    : adjustmentModalMode === 'deduct'
                    ? 'bg-rose-700 hover:bg-rose-800'
                    : 'bg-sky-700 hover:bg-sky-800'
                }`}
              >
                {isSubmitting ? (
                  <>
                    <ButtonSpinner className="w-3.5 h-3.5" />
                    <span>{t.processingLabel}</span>
                  </>
                ) : (
                  <>
                    <span className="material-symbols-outlined text-[16px]">
                      {adjustmentModalMode === 'add'
                        ? 'add_circle'
                        : adjustmentModalMode === 'deduct'
                        ? 'remove_circle'
                        : 'undo'}
                    </span>
                    <span>
                      {adjustmentModalMode === 'add'
                        ? t.confirmAddMoneyBtn
                        : adjustmentModalMode === 'deduct'
                        ? t.confirmDeductMoneyBtn
                        : t.confirmReturnMoneyBtn}
                    </span>
                  </>
                )}
              </button>
            </form>
          </div>
        </div>
      )}

      {/* MODAL 3: Main Admin Customize Existing Fund */}
      {customizingFund && (
        <div className="fixed inset-0 z-50 flex items-end justify-center">
          <div
            className="fixed inset-0 bg-black/30 backdrop-blur-xs transition-opacity"
            onClick={() => setCustomizingFund(null)}
          />
          <div className="relative w-full max-w-md bg-white rounded-t-2xl p-4 shadow-xl flex flex-col gap-3 z-10 animate-in slide-in-from-bottom duration-200 border-t border-black/[0.05] text-start max-h-[88vh] overflow-y-auto">
            <div className="w-8 h-1 bg-surface-container-highest rounded-full mx-auto -mt-0.5 mb-1"></div>
            <div className="flex items-center justify-between pb-1 border-b border-black/[0.04]">
              <div>
                <span className="text-[10px] font-semibold uppercase text-secondary block">
                  {t.adminBadge}
                </span>
                <h3 className="text-sm font-bold text-on-surface">{t.customizeFundModalTitle}</h3>
              </div>
              <button
                type="button"
                onClick={() => setCustomizingFund(null)}
                className="w-7 h-7 rounded-full bg-surface-container flex items-center justify-center text-outline hover:text-on-surface cursor-pointer"
              >
                <span className="material-symbols-outlined text-[16px]">close</span>
              </button>
            </div>

            {customFundError && (
              <div className="p-2.5 rounded-xl bg-error-container text-on-error-container text-xs font-medium">
                {customFundError}
              </div>
            )}

            <form onSubmit={handleSubmitCustomizeFund} className="space-y-2.5">
              <div>
                <label className="text-[11px] font-semibold text-on-surface block mb-0.5">
                  {t.fundNameLabel}
                </label>
                <input
                  type="text"
                  required
                  maxLength={80}
                  value={customFundName}
                  onChange={(e) => setCustomFundName(e.target.value)}
                  placeholder={t.fundNamePlaceholder}
                  className="w-full h-9 px-2.5 rounded-xl bg-surface-container-low text-xs text-on-surface outline-none border border-black/[0.05]"
                />
              </div>

              <div>
                <label className="text-[11px] font-semibold text-on-surface block mb-0.5">
                  {t.fundDescriptionLabel}
                </label>
                <input
                  type="text"
                  maxLength={MAX_DESCRIPTION_LENGTH}
                  value={customFundDesc}
                  onChange={(e) => setCustomFundDesc(e.target.value)}
                  placeholder={t.fundDescriptionPlaceholder}
                  className="w-full h-9 px-2.5 rounded-xl bg-surface-container-low text-xs text-on-surface outline-none border border-black/[0.05]"
                />
              </div>

              <div>
                <label className="text-[11px] font-semibold text-on-surface block mb-1">
                  {t.contributionModeLabel}
                </label>
                <div className="grid grid-cols-3 gap-1 bg-surface-container-low p-0.5 rounded-xl">
                  {(
                    [
                      { id: 'equal', label: t.modeEqualLabel },
                      { id: 'custom', label: t.modeCustomLabel },
                      { id: 'flexible', label: t.modeFlexibleLabel },
                    ] as const
                  ).map((opt) => (
                    <button
                      key={opt.id}
                      type="button"
                      onClick={() => setCustomFundMode(opt.id)}
                      className={`py-1.5 rounded-lg text-[11px] font-semibold cursor-pointer transition-all ${
                        customFundMode === opt.id
                          ? 'bg-white text-primary shadow-xs'
                          : 'text-outline hover:text-on-surface'
                      }`}
                    >
                      {opt.label}
                    </button>
                  ))}
                </div>
              </div>

              {customFundMode !== 'flexible' && (
                <div>
                  <label className="text-[11px] font-semibold text-on-surface block mb-0.5">
                    {t.defaultTargetPerMemberLabel(activeGroup.currency)}
                  </label>
                  <input
                    type="number"
                    min="0"
                    step="any"
                    value={customFundExpected}
                    onChange={(e) => setCustomFundExpected(e.target.value)}
                    className="w-full h-9 px-2.5 rounded-xl bg-surface-container-low text-xs font-semibold text-on-surface outline-none border border-black/[0.05]"
                  />
                </div>
              )}

              {customFundMode === 'custom' && (
                <div className="space-y-1 p-2 rounded-xl bg-surface-container-low/70 border border-black/[0.04]">
                  <span className="text-[10px] font-semibold text-outline block">
                    {t.customMemberTargetsLabel}
                  </span>
                  <div className="space-y-1 max-h-36 overflow-y-auto">
                    {activeGroup.members.map((m) => (
                      <div
                        key={m.id}
                        className="flex items-center justify-between gap-2 bg-white rounded-lg p-1.5 border border-black/[0.04]"
                      >
                        <span className="text-[11px] font-medium text-on-surface truncate">
                          {m.name}
                        </span>
                        <input
                          type="number"
                          min="0"
                          step="any"
                          value={customFundMemberTargets[m.id] ?? '0'}
                          onChange={(e) =>
                            setCustomFundMemberTargets((prev) => ({
                              ...prev,
                              [m.id]: e.target.value,
                            }))
                          }
                          className="w-24 h-7 px-2 rounded-lg bg-surface-container-low text-xs font-semibold text-end outline-none border border-black/[0.05]"
                        />
                      </div>
                    ))}
                  </div>
                </div>
              )}

              <div>
                <label className="text-[11px] font-semibold text-on-surface block mb-0.5">
                  {t.customizationReasonLabel}
                </label>
                <input
                  type="text"
                  maxLength={200}
                  value={customFundReason}
                  onChange={(e) => setCustomFundReason(e.target.value)}
                  placeholder={t.customizationReasonPlaceholder}
                  className="w-full h-9 px-2.5 rounded-xl bg-surface-container-low text-xs text-on-surface outline-none border border-black/[0.05]"
                />
              </div>

              <button
                type="submit"
                disabled={isSubmitting}
                className="w-full h-9.5 rounded-xl bg-primary hover:bg-primary-container text-white text-xs font-semibold flex items-center justify-center gap-1.5 shadow-xs active:scale-[0.98] transition-transform cursor-pointer disabled:opacity-60"
              >
                {isSubmitting ? (
                  <>
                    <ButtonSpinner className="w-3.5 h-3.5" />
                    <span>{t.savingLabel}</span>
                  </>
                ) : (
                  <>
                    <span className="material-symbols-outlined text-[16px]">save</span>
                    <span>{t.saveFundSettingsBtn}</span>
                  </>
                )}
              </button>
            </form>
          </div>
        </div>
      )}

      {/* MODAL 4: Main Admin Create Additional Fund */}
      {isCreateFundOpen && (
        <div className="fixed inset-0 z-50 flex items-end justify-center">
          <div
            className="fixed inset-0 bg-black/30 backdrop-blur-xs transition-opacity"
            onClick={() => setIsCreateFundOpen(false)}
          />
          <div className="relative w-full max-w-md bg-white rounded-t-2xl p-4 shadow-xl flex flex-col gap-3 z-10 animate-in slide-in-from-bottom duration-200 border-t border-black/[0.05] text-start max-h-[88vh] overflow-y-auto">
            <div className="w-8 h-1 bg-surface-container-highest rounded-full mx-auto -mt-0.5 mb-1"></div>
            <div className="flex items-center justify-between pb-1 border-b border-black/[0.04]">
              <div>
                <span className="text-[10px] font-semibold uppercase text-secondary block">
                  {t.adminBadge}
                </span>
                <h3 className="text-sm font-bold text-on-surface">{t.createAdditionalFundTitle}</h3>
              </div>
              <button
                type="button"
                onClick={() => setIsCreateFundOpen(false)}
                className="w-7 h-7 rounded-full bg-surface-container flex items-center justify-center text-outline hover:text-on-surface cursor-pointer"
              >
                <span className="material-symbols-outlined text-[16px]">close</span>
              </button>
            </div>

            {newFundError && (
              <div className="p-2.5 rounded-xl bg-error-container text-on-error-container text-xs font-medium">
                {newFundError}
              </div>
            )}

            <form onSubmit={handleSubmitCreateAdditionalFund} className="space-y-2.5">
              <div>
                <label className="text-[11px] font-semibold text-on-surface block mb-0.5">
                  {t.fundNameLabel}
                </label>
                <input
                  type="text"
                  required
                  maxLength={80}
                  value={newFundName}
                  onChange={(e) => setNewFundName(e.target.value)}
                  placeholder={t.fundNamePlaceholder}
                  className="w-full h-9 px-2.5 rounded-xl bg-surface-container-low text-xs text-on-surface outline-none border border-black/[0.05]"
                />
              </div>

              <div>
                <label className="text-[11px] font-semibold text-on-surface block mb-0.5">
                  {t.fundDescriptionLabel}
                </label>
                <input
                  type="text"
                  maxLength={MAX_DESCRIPTION_LENGTH}
                  value={newFundDesc}
                  onChange={(e) => setNewFundDesc(e.target.value)}
                  placeholder={t.fundDescriptionPlaceholder}
                  className="w-full h-9 px-2.5 rounded-xl bg-surface-container-low text-xs text-on-surface outline-none border border-black/[0.05]"
                />
              </div>

              <div>
                <label className="text-[11px] font-semibold text-on-surface block mb-1">
                  {t.contributionModeLabel}
                </label>
                <div className="grid grid-cols-3 gap-1 bg-surface-container-low p-0.5 rounded-xl">
                  {(
                    [
                      { id: 'equal', label: t.modeEqualLabel },
                      { id: 'custom', label: t.modeCustomLabel },
                      { id: 'flexible', label: t.modeFlexibleLabel },
                    ] as const
                  ).map((opt) => (
                    <button
                      key={opt.id}
                      type="button"
                      onClick={() => setNewFundMode(opt.id)}
                      className={`py-1.5 rounded-lg text-[11px] font-semibold cursor-pointer transition-all ${
                        newFundMode === opt.id
                          ? 'bg-white text-primary shadow-xs'
                          : 'text-outline hover:text-on-surface'
                      }`}
                    >
                      {opt.label}
                    </button>
                  ))}
                </div>
              </div>

              {newFundMode !== 'flexible' && (
                <div>
                  <label className="text-[11px] font-semibold text-on-surface block mb-0.5">
                    {t.defaultTargetPerMemberLabel(activeGroup.currency)}
                  </label>
                  <input
                    type="number"
                    min="0"
                    step="any"
                    value={newFundExpected}
                    onChange={(e) => setNewFundExpected(e.target.value)}
                    className="w-full h-9 px-2.5 rounded-xl bg-surface-container-low text-xs font-semibold text-on-surface outline-none border border-black/[0.05]"
                  />
                </div>
              )}

              {newFundMode === 'custom' && (
                <div className="space-y-1 p-2 rounded-xl bg-surface-container-low/70 border border-black/[0.04]">
                  <span className="text-[10px] font-semibold text-outline block">
                    {t.customMemberTargetsLabel}
                  </span>
                  <div className="space-y-1 max-h-32 overflow-y-auto">
                    {activeGroup.members.map((m) => (
                      <div
                        key={m.id}
                        className="flex items-center justify-between gap-2 bg-white rounded-lg p-1.5 border border-black/[0.04]"
                      >
                        <span className="text-[11px] font-medium text-on-surface truncate">
                          {m.name}
                        </span>
                        <input
                          type="number"
                          min="0"
                          step="any"
                          value={newFundMemberTargets[m.id] ?? '0'}
                          onChange={(e) =>
                            setNewFundMemberTargets((prev) => ({
                              ...prev,
                              [m.id]: e.target.value,
                            }))
                          }
                          className="w-24 h-7 px-2 rounded-lg bg-surface-container-low text-xs font-semibold text-end outline-none border border-black/[0.05]"
                        />
                      </div>
                    ))}
                  </div>
                </div>
              )}

              <div className="grid grid-cols-2 gap-2">
                <div>
                  <label className="text-[11px] font-semibold text-on-surface block mb-0.5">
                    {t.initialDepositLabel(activeGroup.currency)}
                  </label>
                  <input
                    type="number"
                    min="0"
                    step="any"
                    placeholder="0"
                    value={newFundInitialAmount}
                    onChange={(e) => setNewFundInitialAmount(e.target.value)}
                    className="w-full h-9 px-2.5 rounded-xl bg-surface-container-low text-xs font-semibold text-on-surface outline-none border border-black/[0.05]"
                  />
                </div>
                <div>
                  <label className="text-[11px] font-semibold text-on-surface block mb-0.5">
                    {t.fundAdjustmentDateLabel}
                  </label>
                  <input
                    type="date"
                    max={todayIso}
                    value={newFundDate}
                    onChange={(e) => setNewFundDate(e.target.value)}
                    className="w-full h-9 px-2.5 rounded-xl bg-surface-container-low text-xs text-on-surface outline-none border border-black/[0.05]"
                  />
                </div>
              </div>

              {(parseFloat(newFundInitialAmount) || 0) > 0 && (
                <div>
                  <label className="text-[11px] font-semibold text-on-surface block mb-0.5">
                    {t.initialDepositReasonLabel}
                  </label>
                  <input
                    type="text"
                    maxLength={200}
                    value={newFundInitialReason}
                    onChange={(e) => setNewFundInitialReason(e.target.value)}
                    placeholder={t.adjustmentReasonPlaceholderAdd}
                    className="w-full h-9 px-2.5 rounded-xl bg-surface-container-low text-xs text-on-surface outline-none border border-black/[0.05]"
                  />
                </div>
              )}

              <button
                type="submit"
                disabled={isSubmitting}
                className="w-full h-9.5 rounded-xl bg-primary hover:bg-primary-container text-white text-xs font-semibold flex items-center justify-center gap-1.5 shadow-xs active:scale-[0.98] transition-transform cursor-pointer disabled:opacity-60"
              >
                {isSubmitting ? (
                  <>
                    <ButtonSpinner className="w-3.5 h-3.5" />
                    <span>{t.creatingLabel}</span>
                  </>
                ) : (
                  <>
                    <span className="material-symbols-outlined text-[16px]">add_box</span>
                    <span>{t.createFundSubmitBtn}</span>
                  </>
                )}
              </button>
            </form>
          </div>
        </div>
      )}

      {/* MODAL 5: Main Admin Manage Individual Member Fund */}
      {manageTargetMember && (
        <div className="fixed inset-0 z-50 flex items-end justify-center">
          <div
            className="fixed inset-0 bg-black/30 backdrop-blur-xs transition-opacity"
            onClick={() => setManageMemberTargetId(null)}
          />
          <div className="relative w-full max-w-md bg-white rounded-t-2xl p-4 shadow-xl flex flex-col gap-3 z-10 animate-in slide-in-from-bottom duration-200 border-t border-black/[0.05] text-start max-h-[88vh] overflow-y-auto">
            <div className="w-8 h-1 bg-surface-container-highest rounded-full mx-auto -mt-0.5 mb-1"></div>
            <div className="flex items-center justify-between pb-1 border-b border-black/[0.04]">
              <div>
                <span className="text-[10px] font-semibold uppercase text-secondary block">
                  {t.actingAdminBanner(currentMember.name)}
                </span>
                <h3 className="text-sm font-bold text-on-surface">{t.manageMemberFundTitle}</h3>
              </div>
              <button
                type="button"
                onClick={() => setManageMemberTargetId(null)}
                className="w-7 h-7 rounded-full bg-surface-container flex items-center justify-center text-outline hover:text-on-surface cursor-pointer"
              >
                <span className="material-symbols-outlined text-[16px]">close</span>
              </button>
            </div>

            <div className="p-2.5 rounded-xl bg-primary-fixed/60 border border-primary/20 flex items-center justify-between gap-2">
              <div className="min-w-0">
                <span className="text-xs font-bold text-on-primary-fixed block truncate">
                  {t.managingMemberBanner(manageTargetMember.name)}
                </span>
                <span className="text-[10px] text-primary block mt-0.5">
                  {t.memberCurrentContribLabel(
                    `${manageMemberContribInFund.toLocaleString()} ${activeGroup.currency}`
                  )}
                </span>
              </div>
            </div>

            {manageError && (
              <div className="p-2.5 rounded-xl bg-error-container text-on-error-container text-xs font-medium">
                {manageError}
              </div>
            )}

            <form onSubmit={handleSubmitManageMember} className="space-y-2.5">
              {fundBreakdowns.funds.length > 1 && (
                <div>
                  <label className="text-[11px] font-semibold text-on-surface block mb-0.5">
                    {t.selectFundLabel}
                  </label>
                  <select
                    value={selectedManageSummary?.fund.id || fundBreakdowns.primaryFund.id}
                    onChange={(e) => setManageFundId(e.target.value)}
                    className="w-full h-9 px-2.5 rounded-xl bg-surface-container-low text-xs font-medium text-on-surface outline-none border border-black/[0.06]"
                  >
                    {fundBreakdowns.funds.map((f) => (
                      <option key={f.fund.id} value={f.fund.id}>
                        {f.fund.name} ({f.availableBalance.toLocaleString()} {activeGroup.currency})
                      </option>
                    ))}
                  </select>
                </div>
              )}

              <div className="grid grid-cols-3 gap-1 bg-surface-container-low p-0.5 rounded-xl">
                {(
                  [
                    { id: 'add', label: t.memberActionAddLabel },
                    { id: 'deduct', label: t.memberActionDeductLabel },
                    { id: 'set_target', label: t.memberActionSetTargetLabel },
                  ] as const
                ).map((act) => (
                  <button
                    key={act.id}
                    type="button"
                    onClick={() => setManageAction(act.id)}
                    className={`py-1.5 rounded-lg text-[11px] font-semibold cursor-pointer transition-all ${
                      manageAction === act.id
                        ? 'bg-white text-primary shadow-xs'
                        : 'text-outline hover:text-on-surface'
                    }`}
                  >
                    {act.label}
                  </button>
                ))}
              </div>

              <div>
                <label className="text-[11px] font-semibold text-on-surface block mb-0.5">
                  {manageAction === 'set_target'
                    ? t.memberTargetAmountLabel(activeGroup.currency)
                    : `${t.amountLabel} (${activeGroup.currency}) *`}
                </label>
                <div className="flex items-center px-3 py-1.5 rounded-xl bg-surface-container-low border border-black/[0.04]">
                  <input
                    type="number"
                    step="any"
                    min={manageAction === 'set_target' ? '0' : '0.01'}
                    required
                    placeholder="10000"
                    value={manageAmount}
                    onChange={(e) => setManageAmount(e.target.value)}
                    className="w-full bg-transparent text-lg font-bold text-on-surface outline-none"
                  />
                  <span className="text-xs font-semibold text-outline ms-1">
                    {activeGroup.currency}
                  </span>
                </div>
              </div>

              <div>
                <label className="text-[11px] font-semibold text-on-surface block mb-0.5">
                  {manageAction === 'set_target'
                    ? t.customizationReasonLabel
                    : t.adjustmentReasonLabel}
                </label>
                <input
                  type="text"
                  required={manageAction !== 'set_target'}
                  maxLength={200}
                  value={manageReason}
                  onChange={(e) => setManageReason(e.target.value)}
                  placeholder={t.memberManageReasonPlaceholder}
                  className="w-full h-9 px-2.5 rounded-xl bg-surface-container-low text-xs text-on-surface outline-none border border-black/[0.05]"
                />
              </div>

              <div>
                <label className="text-[11px] font-semibold text-on-surface block mb-0.5">
                  {t.fundAdjustmentDateLabel}
                </label>
                <input
                  type="date"
                  max={todayIso}
                  required
                  value={manageDate}
                  onChange={(e) => setManageDate(e.target.value)}
                  className="w-full h-9 px-2.5 rounded-xl bg-surface-container-low text-xs text-on-surface outline-none border border-black/[0.05]"
                />
              </div>

              <button
                type="submit"
                disabled={isSubmitting}
                className={`w-full h-9.5 rounded-xl text-white text-xs font-semibold flex items-center justify-center gap-1.5 shadow-xs active:scale-[0.98] transition-transform cursor-pointer disabled:opacity-60 ${
                  manageAction === 'deduct'
                    ? 'bg-rose-700 hover:bg-rose-800'
                    : manageAction === 'set_target'
                    ? 'bg-primary hover:bg-primary-container'
                    : 'bg-emerald-700 hover:bg-emerald-800'
                }`}
              >
                {isSubmitting ? (
                  <>
                    <ButtonSpinner className="w-3.5 h-3.5" />
                    <span>
                      {manageAction === 'set_target' ? t.savingLabel : t.processingLabel}
                    </span>
                  </>
                ) : (
                  <>
                    <span className="material-symbols-outlined text-[16px]">
                      {manageAction === 'deduct'
                        ? 'remove_circle'
                        : manageAction === 'set_target'
                        ? 'tune'
                        : 'add_circle'}
                    </span>
                    <span>
                      {manageAction === 'deduct'
                        ? t.confirmMemberDeductBtn
                        : manageAction === 'set_target'
                        ? t.confirmMemberTargetBtn
                        : t.confirmMemberAddBtn}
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

