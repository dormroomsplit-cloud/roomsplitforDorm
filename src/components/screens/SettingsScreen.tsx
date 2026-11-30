import React, { useEffect, useState } from 'react';
import { useRoomSplit } from '../../data/store';
import { useLanguage } from '../../i18n';
import type { UniversityStage } from '../../types';
import {
  canEditGroupSettings,
  canRemoveGroupMember,
  isCoAdmin as isCoAdminMember,
} from '../../utils/permissions';
import {
  formatAccountExpiryLabel,
  isValidUniversityStage,
  MAX_DESCRIPTION_LENGTH,
  MIN_GROUP_PASSWORD_LENGTH,
  UNIVERSITY_STAGES,
  validateDescription,
  validatePasswordStrength,
} from '../../utils/security';
import { ButtonSpinner } from '../ButtonSpinner';

interface SettingsScreenProps {
  onClose: () => void;
}

export const SettingsScreen: React.FC<SettingsScreenProps> = ({ onClose }) => {
  const {
    activeGroup,
    currentMember,
    userAccount,
    updateMemberProfile,
    updateGroupSettings,
    addCoAdmin,
    removeCoAdmin,
    removeGroupMember,
    transferMainOwnership,
    leaveGroup,
    leaveGroupMembership,
    clearUserAccount,
    switchAccount,
  } = useRoomSplit();
  const { language, setLanguage, t } = useLanguage();

  // Profile edit states
  const [name, setName] = useState(currentMember?.name || '');
  const [universityStage, setUniversityStage] = useState<UniversityStage | ''>(
    currentMember?.universityStage || userAccount?.universityStage || ''
  );
  const [phone, setPhone] = useState(currentMember?.phone || '');
  const [roomNumber, setRoomNumber] = useState(currentMember?.roomNumber || '');

  // Group settings edit states (Admin only) - never pre-fill stored password/hash
  const [groupName, setGroupName] = useState(activeGroup?.name || '');
  const [groupDesc, setGroupDesc] = useState(activeGroup?.description || '');
  const [groupPassword, setGroupPassword] = useState('');
  const [expectedContrib, setExpectedContrib] = useState<number>(
    activeGroup?.expectedContributionPerMember ?? 10000
  );
  const [isSavingSettings, setIsSavingSettings] = useState(false);
  const [confirmingLeaveGroup, setConfirmingLeaveGroup] = useState(false);
  const [isLeavingGroup, setIsLeavingGroup] = useState(false);
  const [confirmRemoveMemberId, setConfirmRemoveMemberId] = useState<string | null>(null);
  const [isRemovingMember, setIsRemovingMember] = useState(false);
  const [transferTargetId, setTransferTargetId] = useState<string>('');
  const [confirmingTransferOwnership, setConfirmingTransferOwnership] = useState(false);
  const [isTransferringOwnership, setIsTransferringOwnership] = useState(false);
  const [isSavingProfile, setIsSavingProfile] = useState(false);
  const [updatingRoleMemberId, setUpdatingRoleMemberId] = useState<string | null>(null);
  const [accountActionPending, setAccountActionPending] = useState<'switch' | 'logout' | null>(null);

  const [toastMessage, setToastMessage] = useState<string | null>(null);

  useEffect(() => {
    setName(currentMember?.name || '');
    setUniversityStage(currentMember?.universityStage || userAccount?.universityStage || '');
    setPhone(currentMember?.phone || '');
    setRoomNumber(currentMember?.roomNumber || '');
  }, [
    currentMember?.id,
    currentMember?.name,
    currentMember?.universityStage,
    currentMember?.phone,
    currentMember?.roomNumber,
    userAccount?.universityStage,
  ]);

  useEffect(() => {
    setGroupName(activeGroup?.name || '');
    setGroupDesc(activeGroup?.description || '');
    setExpectedContrib(activeGroup?.expectedContributionPerMember ?? 10000);
    setGroupPassword('');
  }, [
    activeGroup?.id,
    activeGroup?.name,
    activeGroup?.description,
    activeGroup?.expectedContributionPerMember,
  ]);

  if (!activeGroup || !currentMember) return null;

  const isMainAdmin = canEditGroupSettings(currentMember);
  const isCoAdmin = isCoAdminMember(currentMember);
  const otherMembers = activeGroup.members.filter((m) => m.id !== activeGroup.mainAdminId);
  const resolvedTransferTargetId = otherMembers.some((m) => m.id === transferTargetId)
    ? transferTargetId
    : otherMembers[0]?.id || '';
  const selectedTransferMember =
    otherMembers.find((m) => m.id === resolvedTransferTargetId) || null;

  const showToast = (msg: string) => {
    setToastMessage(msg);
    setTimeout(() => setToastMessage(null), 2800);
  };

  const roleBadgeLabel =
    currentMember.role === 'main_admin'
      ? t.mainAdminLabel
      : currentMember.role === 'co_admin'
      ? t.coAdminLabel
      : t.roommateMemberLabel;

  const roleAccessDesc =
    currentMember.role === 'main_admin'
      ? t.adminAccessDesc
      : currentMember.role === 'co_admin'
      ? t.coAdminAccessDesc
      : t.memberAccessDesc;

  const handleSaveProfile = async (e: React.FormEvent) => {
    e.preventDefault();
    if (isSavingProfile) return;
    if (!name.trim()) {
      showToast(t.enterFullNamePlaceholder);
      return;
    }
    setIsSavingProfile(true);
    try {
      const res = await updateMemberProfile(
        name.trim(),
        phone.trim(),
        roomNumber.trim(),
        isValidUniversityStage(universityStage) ? universityStage : undefined
      );
      if (res.success) {
        showToast(t.profileUpdatedToast);
      } else if (res.message) {
        showToast(res.message);
      }
    } finally {
      setIsSavingProfile(false);
    }
  };

  const handleSaveGroupSettings = async (e: React.FormEvent) => {
    e.preventDefault();
    if (isSavingSettings) return;
    if (!isMainAdmin) {
      showToast(t.onlyMainAdminSettingsToast);
      return;
    }

    if (groupPassword.trim().length > 0) {
      const passCheck = validatePasswordStrength(groupPassword);
      if (!passCheck.valid) {
        showToast(t.passwordLengthError(MIN_GROUP_PASSWORD_LENGTH));
        return;
      }
    }

    const descCheck = validateDescription(groupDesc, { required: false });
    if (!descCheck.valid) {
      showToast(descCheck.message || 'Please enter a valid description.');
      return;
    }

    setIsSavingSettings(true);
    try {
      const currentExpected = activeGroup.expectedContributionPerMember ?? 10000;
      const result = await updateGroupSettings({
        name: groupName.trim(),
        description: descCheck.value,
        newPassword: groupPassword.trim() || undefined,
        expectedContributionPerMember:
          expectedContrib !== currentExpected ? expectedContrib : undefined,
      });
      if (result.success) {
        setGroupPassword('');
        showToast(t.groupSettingsUpdatedToast);
      } else {
        showToast(result.message || t.unauthorizedActionError);
      }
    } finally {
      setIsSavingSettings(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center">
      {/* Scrim */}
      <div
        className="fixed inset-0 bg-inverse-surface/40 backdrop-blur-sm transition-opacity"
        onClick={onClose}
      />

      {/* Sheet */}
      <div className="relative w-full max-w-md bg-white rounded-t-2xl p-3.5 shadow-xl flex flex-col max-h-[90vh] overflow-y-auto z-10 animate-in slide-in-from-bottom duration-200 space-y-3 border-t border-black/[0.05]">
        {/* Drag handle */}
        <div className="w-8 h-1 bg-surface-container-highest rounded-full mx-auto -mt-0.5 mb-0.5"></div>

        {/* Header */}
        <div className="flex items-center justify-between pb-1 border-b border-black/[0.04]">
          <div>
            <span className="text-[9px] font-semibold uppercase text-primary tracking-wider block">
              {t.memberSettings}
            </span>
            <h2 className="text-sm font-semibold text-on-surface">{t.profileGroupAdmin}</h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="w-6.5 h-6.5 rounded-full bg-surface-container flex items-center justify-center text-outline hover:text-on-surface transition-colors"
          >
            <span className="material-symbols-outlined text-[14px]">close</span>
          </button>
        </div>

        {/* Toast */}
        {toastMessage && (
          <div className="p-2.5 rounded-xl bg-inverse-surface text-inverse-on-surface text-xs font-medium flex items-center gap-1.5 animate-in fade-in">
            <span className="material-symbols-outlined text-[14px] text-secondary-fixed">
              check_circle
            </span>
            <span>{toastMessage}</span>
          </div>
        )}

        {/* LANGUAGE SWITCHER CARD */}
        <div className="p-2.5 rounded-xl bg-surface-container-low border border-black/[0.04] flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-1.5">
            <span className="material-symbols-outlined text-primary text-[16px]">translate</span>
            <span className="text-xs font-semibold text-on-surface">{t.languageLabel}</span>
          </div>
          <div className="inline-flex items-center p-0.5 rounded-xl bg-white border border-black/[0.05]">
            <button
              type="button"
              onClick={() => setLanguage('en')}
              className={`px-2.5 py-1 rounded-lg text-[10.5px] font-semibold transition-all cursor-pointer ${
                language === 'en'
                  ? 'bg-primary text-white shadow-xs'
                  : 'text-outline hover:text-on-surface'
              }`}
            >
              {t.english}
            </button>
            <button
              type="button"
              onClick={() => setLanguage('ckb')}
              className={`px-2.5 py-1 rounded-lg text-[10.5px] font-semibold transition-all cursor-pointer ${
                language === 'ckb'
                  ? 'bg-primary text-white shadow-xs'
                  : 'text-outline hover:text-on-surface'
              }`}
            >
              {t.kurdish}
            </button>
            <button
              type="button"
              onClick={() => setLanguage('ar')}
              className={`px-2.5 py-1 rounded-lg text-[10.5px] font-semibold transition-all cursor-pointer ${
                language === 'ar'
                  ? 'bg-primary text-white shadow-xs'
                  : 'text-outline hover:text-on-surface'
              }`}
            >
              {t.arabic}
            </button>
          </div>
        </div>

        {/* CURRENT ROLE & ACCESS SUMMARY */}
        <div className="p-2.5 rounded-xl bg-surface-container-low border border-black/[0.04] space-y-1">
          <div className="flex items-center justify-between">
            <span className="text-[11px] font-semibold text-on-surface">
              {t.memberPermissionsTitle}
            </span>
            <span
              className={`text-[8.5px] px-1.5 py-0.5 rounded-full font-semibold uppercase ${
                currentMember.role === 'main_admin'
                  ? 'bg-emerald-100 text-emerald-800'
                  : currentMember.role === 'co_admin'
                  ? 'bg-amber-100 text-amber-800'
                  : 'bg-primary/10 text-primary'
              }`}
            >
              {roleBadgeLabel}
            </span>
          </div>
          <p className="text-[10px] text-on-surface-variant leading-relaxed">
            {roleAccessDesc}
          </p>
        </div>

        {/* MEMBER PROFILE FORM */}
        <form onSubmit={handleSaveProfile} className="space-y-2 p-3 rounded-xl bg-white border border-black/[0.04] shadow-xs">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-1.5">
              <span className="material-symbols-outlined text-primary text-[16px]">badge</span>
              <h3 className="text-xs font-semibold text-on-surface">{t.myAccountTitle}</h3>
            </div>
            {(currentMember.username || userAccount?.username) && (
              <span dir="ltr" className="text-[10px] font-mono text-primary font-semibold">
                @{currentMember.username || userAccount?.username}
              </span>
            )}
          </div>

          {(currentMember.username || userAccount?.username) && (
            <div>
              <label className="text-[10.5px] font-semibold text-on-surface block mb-0.5">
                {t.usernameReadOnlyLabel}
              </label>
              <input
                type="text"
                dir="ltr"
                readOnly
                disabled
                value={`@${currentMember.username || userAccount?.username}`}
                className="w-full h-8 px-2.5 rounded-xl bg-surface-container text-xs font-mono text-outline outline-none border border-black/[0.04] cursor-not-allowed text-start"
              />
              <p className="text-[9.5px] text-outline mt-0.5">{t.usernameCannotBeChangedHint}</p>
            </div>
          )}

          <div>
            <label className="text-[10.5px] font-semibold text-on-surface block mb-0.5">
              {t.fullNameLabel}
            </label>
            <input
              type="text"
              required
              placeholder={t.enterFullNamePlaceholder}
              value={name}
              onChange={(e) => setName(e.target.value)}
              className="w-full h-8 px-2.5 rounded-xl bg-surface-container-low text-xs text-on-surface outline-none border border-black/[0.04]"
            />
          </div>

          <div>
            <label className="text-[10.5px] font-semibold text-on-surface block mb-0.5">
              {t.universityStageLabel}
            </label>
            <select
              value={universityStage}
              onChange={(e) => setUniversityStage(e.target.value as UniversityStage | '')}
              className="w-full h-8 px-2.5 rounded-xl bg-surface-container-low text-xs font-medium text-on-surface outline-none border border-black/[0.04]"
            >
              <option value="">{t.selectUniversityStagePlaceholder}</option>
              {UNIVERSITY_STAGES.map((stage) => (
                <option key={stage} value={stage}>
                  {t.stageOptions[stage]}
                </option>
              ))}
            </select>
            {userAccount?.accountExpiresAt && (
              <p className="text-[9.5px] text-outline mt-1 leading-relaxed">
                <span className="font-semibold text-on-surface">{t.accountExpiresLabel}:</span>{' '}
                {formatAccountExpiryLabel(userAccount.accountExpiresAt, language)} ·{' '}
                {t.accountExpiresHelper}
              </p>
            )}
          </div>

          <div className="grid grid-cols-2 gap-1.5">
            <div>
              <label className="text-[10.5px] font-semibold text-on-surface block mb-0.5">
                {t.phoneNumberOptional}
              </label>
              <input
                type="tel"
                dir="ltr"
                value={phone}
                onChange={(e) => setPhone(e.target.value)}
                placeholder="07XXXXXXXXX"
                className="w-full h-8 px-2.5 rounded-xl bg-surface-container-low text-xs text-on-surface outline-none border border-black/[0.04]"
              />
            </div>

            <div>
              <label className="text-[10.5px] font-semibold text-on-surface block mb-0.5">
                {t.roomNumberOptional}
              </label>
              <input
                type="text"
                value={roomNumber}
                onChange={(e) => setRoomNumber(e.target.value)}
                placeholder={t.roomPlaceholder}
                className="w-full h-8 px-2.5 rounded-xl bg-surface-container-low text-xs text-on-surface outline-none border border-black/[0.04]"
              />
            </div>
          </div>

          <button
            type="submit"
            disabled={isSavingProfile}
            className="w-full h-8 rounded-xl bg-surface-container text-primary hover:bg-surface-container-high text-xs font-medium flex items-center justify-center gap-1.5 active:scale-98 transition-colors cursor-pointer disabled:opacity-60"
          >
            {isSavingProfile ? (
              <>
                <ButtonSpinner className="w-3.5 h-3.5 text-primary" />
                <span>{t.savingLabel}</span>
              </>
            ) : (
              <>
                <span className="material-symbols-outlined text-[14px]">save</span>
                <span>{t.updateProfile}</span>
              </>
            )}
          </button>
        </form>

        {/* GROUP SETTINGS & CO-ADMINS (Main Admin Only — dropped for members & co-admins) */}
        {isMainAdmin && (
          <div className="p-3 rounded-xl bg-white border border-black/[0.04] shadow-xs space-y-2">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-1.5">
                <span className="material-symbols-outlined text-primary text-[16px]">admin_panel_settings</span>
                <h3 className="text-xs font-semibold text-on-surface">{t.groupAdminControls}</h3>
              </div>
              <span className="text-[8.5px] px-1.5 py-0.2 rounded-full bg-secondary-container text-on-secondary-container font-semibold uppercase">
                {t.mainAdminLabel}
              </span>
            </div>
            <form onSubmit={handleSaveGroupSettings} className="space-y-2">
              <div>
                <label className="text-[10.5px] font-semibold text-on-surface block mb-0.5">
                  {t.groupName}
                </label>
                <input
                  type="text"
                  required
                  value={groupName}
                  onChange={(e) => setGroupName(e.target.value)}
                  className="w-full h-8 px-2.5 rounded-xl bg-surface-container-low text-xs text-on-surface outline-none border border-black/[0.04]"
                />
              </div>

              <div>
                <label className="text-[10.5px] font-semibold text-on-surface block mb-0.5">
                  {t.descriptionDormHall}
                </label>
                <input
                  type="text"
                  maxLength={MAX_DESCRIPTION_LENGTH}
                  value={groupDesc}
                  onChange={(e) => setGroupDesc(e.target.value)}
                  className="w-full h-8 px-2.5 rounded-xl bg-surface-container-low text-xs text-on-surface outline-none border border-black/[0.04]"
                />
              </div>

              <div className="grid grid-cols-2 gap-1.5">
                <div>
                  <label className="text-[10.5px] font-semibold text-on-surface block mb-0.5">
                    {t.groupPassword}
                  </label>
                  <input
                    type="password"
                    dir="ltr"
                    placeholder={t.newGroupPasswordPlaceholder}
                    value={groupPassword}
                    onChange={(e) => setGroupPassword(e.target.value)}
                    className="w-full h-8 px-2.5 rounded-xl bg-surface-container-low text-xs font-mono text-on-surface outline-none border border-black/[0.04]"
                  />
                </div>
                <div>
                  <label className="text-[10.5px] font-semibold text-on-surface block mb-0.5">
                    {t.targetContrib} ({activeGroup.currency})
                  </label>
                  <input
                    type="number"
                    dir="ltr"
                    min="0"
                    step="any"
                    value={expectedContrib}
                    onChange={(e) => {
                      const val = parseFloat(e.target.value);
                      setExpectedContrib(Number.isFinite(val) && val >= 0 ? val : 0);
                    }}
                    className="w-full h-8 px-2.5 rounded-xl bg-surface-container-low text-xs font-semibold text-on-surface outline-none border border-black/[0.04]"
                  />
                </div>
              </div>

              {/* Member Roles & Removal Section (Main Admin) */}
              <div className="pt-1.5 border-t border-black/[0.03] space-y-1.5">
                <span className="text-[10.5px] font-semibold text-on-surface block">
                  {t.memberRolesSection}
                </span>
                <div className="space-y-1.5">
                  {otherMembers.length === 0 ? (
                    <p className="text-[10px] text-outline italic py-1">
                      {t.noOtherMembersJoined(activeGroup.code)}
                    </p>
                  ) : (
                    otherMembers.map((m) => {
                      const isCo = m.role === 'co_admin';
                      const canRemove = canRemoveGroupMember(currentMember, m);
                      const isConfirmingRemove = confirmRemoveMemberId === m.id;
                      return (
                        <div
                          key={m.id}
                          className="p-2 rounded-lg bg-surface-container-low space-y-1.5"
                        >
                          <div className="flex items-center justify-between gap-2">
                            <div className="flex items-center gap-1.5 min-w-0">
                              <span className="w-5.5 h-5.5 rounded-full bg-surface-container text-on-surface flex items-center justify-center text-[9px] font-bold shrink-0">
                                {m.name.substring(0, 2).toUpperCase()}
                              </span>
                              <div className="min-w-0">
                                <span className="text-xs text-on-surface block truncate">{m.name}</span>
                                <span
                                  className={`text-[8.5px] px-1.5 py-0.2 rounded font-semibold inline-block ${
                                    isCo
                                      ? 'bg-amber-100 text-amber-800'
                                      : 'bg-surface-container text-on-surface-variant'
                                  }`}
                                >
                                  {isCo ? t.coAdminLabel : t.memberRoleLabel}
                                </span>
                              </div>
                            </div>

                            <div className="flex items-center gap-1 shrink-0">
                              {isCo ? (
                                <button
                                  type="button"
                                  disabled={updatingRoleMemberId === m.id}
                                  onClick={async () => {
                                    setUpdatingRoleMemberId(m.id);
                                    try {
                                      const ok = await removeCoAdmin(m.id);
                                      if (ok) showToast(t.nowMemberToast(m.name));
                                    } finally {
                                      setUpdatingRoleMemberId(null);
                                    }
                                  }}
                                  className="text-[10px] px-2 py-0.5 rounded-md bg-surface-container text-tertiary font-medium hover:bg-error-container cursor-pointer disabled:opacity-60 flex items-center gap-1"
                                >
                                  {updatingRoleMemberId === m.id ? (
                                    <>
                                      <ButtonSpinner className="w-3 h-3" />
                                      <span>{t.processingLabel}</span>
                                    </>
                                  ) : (
                                    <span>{t.makeMember}</span>
                                  )}
                                </button>
                              ) : (
                                <button
                                  type="button"
                                  disabled={updatingRoleMemberId === m.id}
                                  onClick={async () => {
                                    setUpdatingRoleMemberId(m.id);
                                    try {
                                      const ok = await addCoAdmin(m.id);
                                      if (ok) showToast(t.appointedCoAdminToast(m.name));
                                    } finally {
                                      setUpdatingRoleMemberId(null);
                                    }
                                  }}
                                  className="text-[10px] px-2 py-0.5 rounded-md bg-primary-fixed text-primary font-medium hover:bg-primary-fixed-dim cursor-pointer disabled:opacity-60 flex items-center gap-1"
                                >
                                  {updatingRoleMemberId === m.id ? (
                                    <>
                                      <ButtonSpinner className="w-3 h-3 text-primary" />
                                      <span>{t.processingLabel}</span>
                                    </>
                                  ) : (
                                    <span>{t.makeCoAdmin}</span>
                                  )}
                                </button>
                              )}

                              {canRemove && (
                                <button
                                  type="button"
                                  onClick={() =>
                                    setConfirmRemoveMemberId(isConfirmingRemove ? null : m.id)
                                  }
                                  className="text-[10px] px-2 py-0.5 rounded-md bg-rose-50 text-rose-700 border border-rose-200/70 font-medium hover:bg-rose-100 cursor-pointer"
                                >
                                  {t.removeMemberBtn}
                                </button>
                              )}
                            </div>
                          </div>

                          {isConfirmingRemove && (
                            <div className="p-2 rounded-lg bg-white border border-rose-200/80 space-y-1.5">
                              <p className="text-[10.5px] text-on-surface leading-relaxed">
                                {t.confirmRemoveMemberDesc(m.name)}
                              </p>
                              <div className="flex items-center gap-1.5">
                                <button
                                  type="button"
                                  disabled={isRemovingMember}
                                  onClick={async () => {
                                    setIsRemovingMember(true);
                                    try {
                                      const res = await removeGroupMember(m.id);
                                      if (res.success) {
                                        setConfirmRemoveMemberId(null);
                                        showToast(res.message || t.memberRemovedToast(m.name));
                                      } else if (res.message) {
                                        showToast(res.message);
                                      }
                                    } finally {
                                      setIsRemovingMember(false);
                                    }
                                  }}
                                  className="flex-1 h-7 rounded-md bg-rose-600 hover:bg-rose-700 text-white text-[10.5px] font-semibold cursor-pointer disabled:opacity-60 flex items-center justify-center gap-1"
                                >
                                  {isRemovingMember ? (
                                    <>
                                      <ButtonSpinner className="w-3 h-3" />
                                      <span>{t.processingLabel}</span>
                                    </>
                                  ) : (
                                    <span>{t.confirmRemoveBtn}</span>
                                  )}
                                </button>
                                <button
                                  type="button"
                                  disabled={isRemovingMember}
                                  onClick={() => setConfirmRemoveMemberId(null)}
                                  className="h-7 px-2.5 rounded-md bg-surface-container text-on-surface text-[10.5px] font-semibold cursor-pointer"
                                >
                                  {t.cancelActionBtn}
                                </button>
                              </div>
                            </div>
                          )}
                        </div>
                      );
                    })
                  )}
                </div>
              </div>

              {/* Transfer Main Ownership Section (Main Admin Only) */}
              {otherMembers.length > 0 && selectedTransferMember && (
                <div className="pt-2 border-t border-black/[0.04] space-y-1.5">
                  <span className="text-[10.5px] font-semibold text-on-surface block">
                    {t.transferOwnershipSection}
                  </span>
                  <p className="text-[9.5px] text-outline leading-relaxed">
                    {t.transferOwnershipDesc}
                  </p>
                  <div className="flex items-center gap-1.5">
                    <select
                      value={resolvedTransferTargetId}
                      onChange={(e) => {
                        setTransferTargetId(e.target.value);
                        setConfirmingTransferOwnership(false);
                      }}
                      className="flex-1 h-8 px-2.5 rounded-xl bg-surface-container-low text-xs font-medium text-on-surface outline-none border border-black/[0.04]"
                    >
                      {otherMembers.map((m) => (
                        <option key={m.id} value={m.id}>
                          {m.name} ({m.role === 'co_admin' ? t.coAdminLabel : t.memberRoleLabel})
                        </option>
                      ))}
                    </select>
                    {!confirmingTransferOwnership && (
                      <button
                        type="button"
                        onClick={() => setConfirmingTransferOwnership(true)}
                        className="h-8 px-2.5 rounded-xl bg-amber-50 hover:bg-amber-100 border border-amber-200 text-amber-900 text-[10.5px] font-semibold shrink-0 cursor-pointer"
                      >
                        {t.transferOwnershipBtn}
                      </button>
                    )}
                  </div>

                  {confirmingTransferOwnership && (
                    <div className="p-2.5 rounded-xl bg-amber-50/70 border border-amber-200 space-y-2">
                      <p className="text-[10.5px] text-on-surface leading-relaxed">
                        {t.confirmTransferOwnershipDesc(selectedTransferMember.name)}
                      </p>
                      <div className="flex items-center gap-2">
                        <button
                          type="button"
                          disabled={isTransferringOwnership}
                          onClick={async () => {
                            setIsTransferringOwnership(true);
                            try {
                              const res = await transferMainOwnership(selectedTransferMember.id);
                              if (res.success) {
                                setConfirmingTransferOwnership(false);
                                showToast(
                                  res.message ||
                                    t.ownershipTransferredToast(selectedTransferMember.name)
                                );
                              } else if (res.message) {
                                showToast(res.message);
                              }
                            } finally {
                              setIsTransferringOwnership(false);
                            }
                          }}
                          className="flex-1 h-7.5 rounded-lg bg-amber-700 hover:bg-amber-800 text-white text-[10.5px] font-semibold cursor-pointer disabled:opacity-60 flex items-center justify-center gap-1"
                        >
                          {isTransferringOwnership ? (
                            <>
                              <ButtonSpinner className="w-3 h-3" />
                              <span>{t.processingLabel}</span>
                            </>
                          ) : (
                            <span>{t.confirmTransferBtn}</span>
                          )}
                        </button>
                        <button
                          type="button"
                          disabled={isTransferringOwnership}
                          onClick={() => setConfirmingTransferOwnership(false)}
                          className="h-7.5 px-3 rounded-lg bg-white border border-black/[0.06] text-on-surface text-[10.5px] font-semibold cursor-pointer"
                        >
                          {t.cancelActionBtn}
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              )}

              <button
                type="submit"
                disabled={isSavingSettings}
                className="w-full h-8.5 rounded-xl bg-primary hover:bg-primary-container text-white text-xs font-semibold flex items-center justify-center gap-1.5 active:scale-98 transition-all shadow-xs cursor-pointer disabled:opacity-60"
              >
                {isSavingSettings ? (
                  <>
                    <ButtonSpinner className="w-3.5 h-3.5" />
                    <span>{t.savingLabel}</span>
                  </>
                ) : (
                  <>
                    <span className="material-symbols-outlined text-[14px]">save</span>
                    <span>{t.saveGroupSettings}</span>
                  </>
                )}
              </button>
            </form>
          </div>
        )}

        {/* CO-ADMIN MEMBER MANAGEMENT (Co-Admin can remove ordinary members only) */}
        {!isMainAdmin && isCoAdmin && (
          <div className="p-3 rounded-xl bg-white border border-black/[0.04] shadow-xs space-y-2">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-1.5">
                <span className="material-symbols-outlined text-primary text-[16px]">manage_accounts</span>
                <h3 className="text-xs font-semibold text-on-surface">{t.manageMembersSection}</h3>
              </div>
              <span className="text-[8.5px] px-1.5 py-0.2 rounded-full bg-amber-100 text-amber-800 font-semibold uppercase">
                {t.coAdminLabel}
              </span>
            </div>
            <p className="text-[10px] text-outline leading-relaxed">
              {t.coAdminManageMembersDesc}
            </p>
            <div className="space-y-1.5">
              {activeGroup.members.map((m) => {
                const isMemberMainAdmin = m.role === 'main_admin';
                const isMemberCoAdmin = m.role === 'co_admin';
                const canRemove = canRemoveGroupMember(currentMember, m);
                const isConfirmingRemove = confirmRemoveMemberId === m.id;
                return (
                  <div
                    key={m.id}
                    className="p-2 rounded-lg bg-surface-container-low space-y-1.5"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex items-center gap-1.5 min-w-0">
                        <span className="w-5.5 h-5.5 rounded-full bg-surface-container text-on-surface flex items-center justify-center text-[9px] font-bold shrink-0">
                          {m.name.substring(0, 2).toUpperCase()}
                        </span>
                        <div className="min-w-0">
                          <div className="flex items-center gap-1">
                            <span className="text-xs text-on-surface truncate">{m.name}</span>
                            {m.id === currentMember.id && (
                              <span className="text-[8px] px-1 py-0.2 rounded bg-primary/10 text-primary font-bold">
                                {t.youBadge}
                              </span>
                            )}
                          </div>
                          <span
                            className={`text-[8.5px] px-1.5 py-0.2 rounded font-semibold inline-block ${
                              isMemberMainAdmin
                                ? 'bg-emerald-100 text-emerald-800'
                                : isMemberCoAdmin
                                ? 'bg-amber-100 text-amber-800'
                                : 'bg-surface-container text-on-surface-variant'
                            }`}
                          >
                            {isMemberMainAdmin
                              ? t.mainAdminLabel
                              : isMemberCoAdmin
                              ? t.coAdminLabel
                              : t.memberRoleLabel}
                          </span>
                        </div>
                      </div>

                      {canRemove && (
                        <button
                          type="button"
                          onClick={() =>
                            setConfirmRemoveMemberId(isConfirmingRemove ? null : m.id)
                          }
                          className="text-[10px] px-2 py-0.5 rounded-md bg-rose-50 text-rose-700 border border-rose-200/70 font-medium hover:bg-rose-100 shrink-0 cursor-pointer"
                        >
                          {t.removeMemberBtn}
                        </button>
                      )}
                    </div>

                    {isConfirmingRemove && (
                      <div className="p-2 rounded-lg bg-white border border-rose-200/80 space-y-1.5">
                        <p className="text-[10.5px] text-on-surface leading-relaxed">
                          {t.confirmRemoveMemberDesc(m.name)}
                        </p>
                        <div className="flex items-center gap-1.5">
                          <button
                            type="button"
                            disabled={isRemovingMember}
                            onClick={async () => {
                              setIsRemovingMember(true);
                              try {
                                const res = await removeGroupMember(m.id);
                                if (res.success) {
                                  setConfirmRemoveMemberId(null);
                                  showToast(res.message || t.memberRemovedToast(m.name));
                                } else if (res.message) {
                                  showToast(res.message);
                                }
                              } finally {
                                setIsRemovingMember(false);
                              }
                            }}
                            className="flex-1 h-7 rounded-md bg-rose-600 hover:bg-rose-700 text-white text-[10.5px] font-semibold cursor-pointer disabled:opacity-60 flex items-center justify-center gap-1"
                          >
                            {isRemovingMember ? (
                              <>
                                <ButtonSpinner className="w-3 h-3" />
                                <span>{t.processingLabel}</span>
                              </>
                            ) : (
                              <span>{t.confirmRemoveBtn}</span>
                            )}
                          </button>
                          <button
                            type="button"
                            disabled={isRemovingMember}
                            onClick={() => setConfirmRemoveMemberId(null)}
                            className="h-7 px-2.5 rounded-md bg-surface-container text-on-surface text-[10.5px] font-semibold cursor-pointer"
                          >
                            {t.cancelActionBtn}
                          </button>
                        </div>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          </div>
        )}

        {/* ROOM NAVIGATION, LEAVE GROUP & ACCOUNT SWITCHING */}
        <div className="space-y-2">
          <button
            type="button"
            onClick={() => {
              onClose();
              leaveGroup();
            }}
            className="w-full h-8.5 rounded-xl bg-surface-container-low hover:bg-surface-container text-on-surface text-xs font-semibold flex items-center justify-center gap-1.5 border border-black/[0.04] cursor-pointer"
          >
            <span className="material-symbols-outlined text-[15px] rtl:rotate-180">grid_view</span>
            <span>{t.leaveRoomBtn}</span>
          </button>

          {!isMainAdmin && (
            <div className="p-2.5 rounded-xl bg-surface-container-low border border-black/[0.04] space-y-2">
              {!confirmingLeaveGroup ? (
                <button
                  type="button"
                  onClick={() => setConfirmingLeaveGroup(true)}
                  className="w-full p-2 rounded-xl bg-white hover:bg-amber-50/70 text-start text-xs transition-colors border border-black/[0.05] flex items-center justify-between cursor-pointer"
                >
                  <div className="pe-2">
                    <span className="font-semibold text-on-surface block">{t.leaveThisGroupBtn}</span>
                    <span className="text-[9.5px] text-outline block">{t.leaveThisGroupDesc}</span>
                  </div>
                  <span className="material-symbols-outlined text-[16px] text-outline rtl:rotate-180 shrink-0">exit_to_app</span>
                </button>
              ) : (
                <div className="p-2.5 rounded-xl bg-white border border-rose-200/70 space-y-2">
                  <p className="text-[11px] font-medium text-on-surface">{t.leaveThisGroupDesc}</p>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      disabled={isLeavingGroup}
                      onClick={async () => {
                        setIsLeavingGroup(true);
                        try {
                          const res = await leaveGroupMembership(activeGroup.id);
                          if (res.success) {
                            onClose();
                          } else if (res.message) {
                            showToast(res.message);
                            setConfirmingLeaveGroup(false);
                          }
                        } finally {
                          setIsLeavingGroup(false);
                        }
                      }}
                      className="flex-1 h-8 rounded-lg bg-rose-600 hover:bg-rose-700 text-white text-[11px] font-semibold cursor-pointer disabled:opacity-60 flex items-center justify-center gap-1"
                    >
                      {isLeavingGroup ? (
                        <>
                          <ButtonSpinner className="w-3 h-3" />
                          <span>{t.processingLabel}</span>
                        </>
                      ) : (
                        <span>{t.confirmLeaveGroupBtn}</span>
                      )}
                    </button>
                    <button
                      type="button"
                      disabled={isLeavingGroup}
                      onClick={() => setConfirmingLeaveGroup(false)}
                      className="h-8 px-3 rounded-lg bg-surface-container text-on-surface text-[11px] font-semibold cursor-pointer"
                    >
                      {t.cancelActionBtn}
                    </button>
                  </div>
                </div>
              )}
            </div>
          )}

          <div className="p-3 rounded-xl bg-surface-container-low border border-black/[0.04] space-y-2">
            <button
              type="button"
              disabled={accountActionPending !== null}
              onClick={async () => {
                setAccountActionPending('switch');
                try {
                  await switchAccount();
                  onClose();
                } finally {
                  setAccountActionPending(null);
                }
              }}
              className="w-full p-2.5 rounded-xl bg-white text-start text-xs hover:bg-surface-container transition-colors border border-black/[0.06] flex items-center justify-between cursor-pointer disabled:opacity-60"
            >
              <div className="pe-2">
                <span className="font-semibold text-primary block">
                  {accountActionPending === 'switch' ? t.signingOutLabel : t.switchAccountBtn}
                </span>
                <span className="text-[9.5px] text-outline block">{t.switchAccountDesc}</span>
              </div>
              {accountActionPending === 'switch' ? (
                <ButtonSpinner className="w-4 h-4 text-primary shrink-0" />
              ) : (
                <span className="material-symbols-outlined text-[16px] text-primary shrink-0">switch_account</span>
              )}
            </button>

            <button
              type="button"
              disabled={accountActionPending !== null}
              onClick={async () => {
                setAccountActionPending('logout');
                try {
                  await clearUserAccount();
                  onClose();
                } finally {
                  setAccountActionPending(null);
                }
              }}
              className="w-full p-2.5 rounded-xl bg-white text-start text-xs hover:bg-rose-50 transition-colors border border-rose-200/70 flex items-center justify-between cursor-pointer disabled:opacity-60"
            >
              <div className="pe-2">
                <span className="font-semibold text-rose-700 block">
                  {accountActionPending === 'logout' ? t.signingOutLabel : t.logOutAccountBtn}
                </span>
                <span className="text-[9.5px] text-outline block">{t.logOutDesc}</span>
              </div>
              {accountActionPending === 'logout' ? (
                <ButtonSpinner className="w-4 h-4 text-rose-700 shrink-0" />
              ) : (
                <span className="material-symbols-outlined text-[16px] text-rose-700 rtl:rotate-180 shrink-0">logout</span>
              )}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
