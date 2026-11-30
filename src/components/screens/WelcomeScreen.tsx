import React, { useState } from 'react';
import { useRoomSplit } from '../../data/store';
import { useLanguage } from '../../i18n';
import type { UniversityStage } from '../../types';
import {
  calculateAccountExpiryDate,
  formatAccountExpiryLabel,
  isValidUniversityStage,
  MIN_GROUP_PASSWORD_LENGTH,
  UNIVERSITY_STAGES,
  validateAccountPassword,
  validatePasswordStrength,
  validateUsername,
} from '../../utils/security';
import { ButtonSpinner } from '../ButtonSpinner';
import { GroupsListSkeleton, WelcomeSkeleton } from '../LoadingSkeleton';

export const WelcomeScreen: React.FC = () => {
  const {
    supabaseConfigured,
    authConfigured,
    isAuthLoading,
    isDataLoading,
    authorizedGroups,
    userAccount,
    registerAccount,
    loginAccount,
    updateMemberProfile,
    clearUserAccount,
    switchAccount,
    switchGroup,
    createGroup,
    joinGroup,
  } = useRoomSplit();
  const { t, language, setLanguage } = useLanguage();

  // Auth mode state ('login' | 'register')
  const [authMode, setAuthMode] = useState<'login' | 'register'>('login');
  const [authError, setAuthError] = useState<string>('');

  // Login inputs
  const [loginUsername, setLoginUsername] = useState<string>('');
  const [loginPassword, setLoginPassword] = useState<string>('');
  const [showLoginPass, setShowLoginPass] = useState<boolean>(false);

  // Registration inputs
  const [regFullName, setRegFullName] = useState<string>('');
  const [regUsername, setRegUsername] = useState<string>('');
  const [regPassword, setRegPassword] = useState<string>('');
  const [regStage, setRegStage] = useState<UniversityStage | ''>('');
  const [showRegPass, setShowRegPass] = useState<boolean>(false);

  // Modals state
  const [showJoinModal, setShowJoinModal] = useState<boolean>(false);
  const [showCreateModal, setShowCreateModal] = useState<boolean>(false);
  const [showAccountModal, setShowAccountModal] = useState<boolean>(false);
  const [toastMessage, setToastMessage] = useState<string | null>(null);

  // Edit account modal inputs
  const [accName, setAccName] = useState<string>('');
  const [accStage, setAccStage] = useState<UniversityStage | ''>('');
  const [accPhone, setAccPhone] = useState<string>('');
  const [accRoom, setAccRoom] = useState<string>('');

  // Join group flow state
  const [joinCode, setJoinCode] = useState<string>('');
  const [joinPassword, setJoinPassword] = useState<string>('');
  const [showJoinPass, setShowJoinPass] = useState<boolean>(false);
  const [joinError, setJoinError] = useState<string>('');

  // Create group flow state
  const [createName, setCreateName] = useState<string>('');
  const [createPassword, setCreatePassword] = useState<string>('');
  const [createCurrency, setCreateCurrency] = useState<'IQD' | 'USD' | 'EUR'>('IQD');
  const [showCreatePass, setShowCreatePass] = useState<boolean>(false);
  const [createError, setCreateError] = useState<string>('');
  const [isSubmitting, setIsSubmitting] = useState<boolean>(false);
  const [accountActionPending, setAccountActionPending] = useState<'switch' | 'logout' | null>(null);

  const showToast = (msg: string) => {
    setToastMessage(msg);
    setTimeout(() => setToastMessage(null), 2800);
  };

  const renderLanguagePill = () => (
    <div className="w-full max-w-md flex justify-end mb-3">
      <div className="inline-flex items-center p-0.5 rounded-full bg-white border border-black/[0.06] shadow-xs">
        <button
          type="button"
          onClick={() => setLanguage('en')}
          className={`px-3 py-1 rounded-full text-[11px] font-semibold transition-all cursor-pointer ${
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
          className={`px-3 py-1 rounded-full text-[11px] font-semibold transition-all cursor-pointer ${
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
          className={`px-3 py-1 rounded-full text-[11px] font-semibold transition-all cursor-pointer ${
            language === 'ar'
              ? 'bg-primary text-white shadow-xs'
              : 'text-outline hover:text-on-surface'
          }`}
        >
          {t.arabic}
        </button>
      </div>
    </div>
  );

  const handleLoginSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (isSubmitting) return;
    setAuthError('');

    if (!loginUsername.trim() || !loginPassword) {
      setAuthError(t.loginFieldsRequiredError);
      return;
    }

    setIsSubmitting(true);
    try {
      const res = await loginAccount(loginUsername.trim(), loginPassword);
      if (!res.success || !res.account) {
        setAuthError(res.message || t.loginFieldsRequiredError);
        return;
      }
      setLoginPassword('');
      showToast(t.loginSuccessToast(res.account.name));
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleRegisterSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (isSubmitting) return;
    setAuthError('');

    if (!regFullName.trim() || !regUsername.trim() || !regPassword || !regStage) {
      setAuthError(t.registerFieldsRequiredError);
      return;
    }

    const usernameCheck = validateUsername(regUsername);
    if (!usernameCheck.valid) {
      setAuthError(t.usernameFormatError);
      return;
    }

    const passCheck = validateAccountPassword(regPassword);
    if (!passCheck.valid) {
      setAuthError(t.accountPasswordLengthError);
      return;
    }

    if (!isValidUniversityStage(regStage)) {
      setAuthError(t.registerFieldsRequiredError);
      return;
    }

    setIsSubmitting(true);
    try {
      const res = await registerAccount(
        regFullName.trim(),
        usernameCheck.clean,
        regPassword,
        regStage
      );
      if (!res.success || !res.account) {
        setAuthError(res.message || t.registerFieldsRequiredError);
        return;
      }
      setRegPassword('');
      showToast(t.registerSuccessToast(res.account.name));
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleOpenJoin = () => {
    setJoinCode('');
    setJoinPassword('');
    setJoinError('');
    setShowJoinModal(true);
  };

  const handleOpenCreate = () => {
    setCreateName('');
    setCreatePassword('');
    setCreateCurrency('IQD');
    setCreateError('');
    setShowCreateModal(true);
  };

  const handleJoinWithCodeSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (isSubmitting) return;
    setJoinError('');

    if (!joinCode.trim()) {
      setJoinError(t.enterRoomCodeError);
      return;
    }

    if (!userAccount) {
      setJoinError(t.createAccountFirstError);
      return;
    }

    setIsSubmitting(true);
    try {
      const res = await joinGroup(joinCode.trim(), joinPassword, {
        name: userAccount.name,
        phone: userAccount.phone,
        roomNumber: userAccount.roomNumber,
      });

      if (res.success && res.group) {
        setShowJoinModal(false);
        setJoinPassword('');
        showToast(res.group.name);
      } else if (res.retryAfterSeconds) {
        setJoinError(t.rateLimitedError(res.retryAfterSeconds));
      } else {
        setJoinError(res.message || t.enterRoomCodeError);
      }
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleCreateGroupSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (isSubmitting) return;
    setCreateError('');

    if (!createName.trim()) {
      setCreateError(t.enterGroupNameError);
      return;
    }
    const passCheck = validatePasswordStrength(createPassword);
    if (!passCheck.valid) {
      setCreateError(
        passCheck.reason === 'empty'
          ? t.setGroupPasswordError
          : t.passwordLengthError(MIN_GROUP_PASSWORD_LENGTH)
      );
      return;
    }

    if (!userAccount) {
      setCreateError(t.createAccountFirstError);
      return;
    }

    setIsSubmitting(true);
    try {
      const result = await createGroup(
        createName.trim(),
        createPassword.trim(),
        0,
        createCurrency,
        {
          name: userAccount.name,
          phone: userAccount.phone,
          roomNumber: userAccount.roomNumber,
        }
      );

      if (!result.success || !result.group) {
        setCreateError(result.message || t.setGroupPasswordError);
        return;
      }

      setShowCreateModal(false);
      setCreatePassword('');
      showToast(`${result.group.name} · ${result.group.code}`);
    } finally {
      setIsSubmitting(false);
    }
  };

  /**
   * SCREEN 0: RESTORING AUTHENTICATED SESSION ON PAGE RELOAD
   */
  if (!userAccount && isAuthLoading) {
    return <WelcomeSkeleton isLoading={true} label={t.appName} />;
  }

  /**
   * SCREEN 1: LOGIN & REGISTRATION
   */
  if (!userAccount) {
    return (
      <div className="min-h-screen bg-transparent text-on-surface antialiased flex flex-col items-center justify-center p-4 relative z-10">
        {toastMessage && (
          <div className="fixed top-6 left-1/2 -translate-x-1/2 z-50 bg-inverse-surface text-inverse-on-surface px-4 py-2 rounded-full font-medium text-xs shadow-lg flex items-center gap-2 animate-in fade-in">
            <span className="material-symbols-outlined text-[15px] text-secondary-fixed">
              check_circle
            </span>
            <span>{toastMessage}</span>
          </div>
        )}

        {renderLanguagePill()}

        <div className="w-full max-w-md flex flex-col items-center text-center">
          {/* Logo Mark */}
          <div className="w-14 h-14 rounded-2xl bg-primary text-white flex items-center justify-center font-bold text-xl tracking-tight shadow-lg shadow-primary/20 mb-3">
            RS
          </div>

          <h1 className="text-2xl font-bold tracking-tight text-on-surface">
            {t.appName}
          </h1>
          <p className="text-xs text-outline mt-1 max-w-[280px]">
            {t.appSubtitle}
          </p>

          {/* Auth Card */}
          <div className="w-full mt-6 bg-white/95 rounded-3xl p-5 shadow-sm border border-black/[0.06] text-start">
            {/* Login / Register Toggle */}
            <div className="grid grid-cols-2 gap-1 p-1 rounded-2xl bg-surface-container-low border border-black/[0.04] mb-4">
              <button
                type="button"
                onClick={() => {
                  setAuthMode('login');
                  setAuthError('');
                }}
                className={`h-9 rounded-xl text-xs font-bold transition-all cursor-pointer ${
                  authMode === 'login'
                    ? 'bg-primary text-white shadow-xs'
                    : 'text-outline hover:text-on-surface'
                }`}
              >
                {t.loginTab}
              </button>
              <button
                type="button"
                onClick={() => {
                  setAuthMode('register');
                  setAuthError('');
                }}
                className={`h-9 rounded-xl text-xs font-bold transition-all cursor-pointer ${
                  authMode === 'register'
                    ? 'bg-primary text-white shadow-xs'
                    : 'text-outline hover:text-on-surface'
                }`}
              >
                {t.registerTab}
              </button>
            </div>

            <h2 className="text-base font-bold text-on-surface">
              {authMode === 'login' ? t.loginTitle : t.registerTitle}
            </h2>
            <p className="text-xs text-outline mt-0.5 mb-4">
              {authMode === 'login' ? t.loginDesc : t.registerDesc}
            </p>

            {!supabaseConfigured && !authError && (
              <div className="p-2.5 rounded-xl bg-amber-50 border border-amber-200 text-amber-950 text-[11px] font-medium mb-3">
                {t.localPreviewModeNotice}
              </div>
            )}

            {supabaseConfigured && !authConfigured && !authError && (
              <div className="p-2.5 rounded-xl bg-error-container text-on-error-container text-[11px] font-medium mb-3">
                {t.clerkNotConfiguredNotice}
              </div>
            )}

            {authError && (
              <div className="p-2.5 rounded-xl bg-error-container text-on-error-container text-xs font-medium mb-3">
                {authError}
              </div>
            )}

            {authMode === 'login' ? (
              <form onSubmit={handleLoginSubmit} className="space-y-3">
                <div>
                  <label className="block text-[11px] font-semibold text-on-surface mb-1">
                    {t.usernameLabel}
                  </label>
                  <input
                    type="text"
                    dir="ltr"
                    required
                    autoComplete="username"
                    placeholder={t.enterUsernamePlaceholder}
                    value={loginUsername}
                    onChange={(e) => setLoginUsername(e.target.value)}
                    className="w-full h-10 px-3 rounded-xl bg-surface-container-low text-xs text-on-surface focus:outline-none border border-black/[0.05] text-start"
                  />
                </div>

                <div>
                  <label className="block text-[11px] font-semibold text-on-surface mb-1">
                    {t.passwordLabel}
                  </label>
                  <div className="relative">
                    <input
                      type={showLoginPass ? 'text' : 'password'}
                      dir="ltr"
                      required
                      autoComplete="current-password"
                      placeholder={t.enterPasswordPlaceholder}
                      value={loginPassword}
                      onChange={(e) => setLoginPassword(e.target.value)}
                      className="w-full h-10 ps-3 pe-9 rounded-xl bg-surface-container-low text-xs text-on-surface focus:outline-none border border-black/[0.05] text-start"
                    />
                    <button
                      type="button"
                      onClick={() => setShowLoginPass(!showLoginPass)}
                      className="absolute end-2.5 top-2.5 text-outline hover:text-on-surface cursor-pointer"
                    >
                      <span className="material-symbols-outlined text-[16px]">
                        {showLoginPass ? 'visibility_off' : 'visibility'}
                      </span>
                    </button>
                  </div>
                </div>

                <button
                  type="submit"
                  disabled={isSubmitting || isAuthLoading || !authConfigured}
                  className="w-full h-11 rounded-xl bg-primary hover:bg-primary-container text-white text-xs font-bold flex items-center justify-center gap-1.5 shadow-sm active:scale-[0.98] transition-all mt-2 cursor-pointer disabled:opacity-65 disabled:cursor-not-allowed"
                >
                  {isSubmitting ? (
                    <>
                      <ButtonSpinner />
                      <span>{t.signingInLabel}</span>
                    </>
                  ) : (
                    <>
                      <span>{t.loginSubmitBtn}</span>
                      <span className="material-symbols-outlined text-[16px] rtl:rotate-180">arrow_forward</span>
                    </>
                  )}
                </button>

                <p className="text-center text-[11px] text-outline pt-1">
                  {t.noAccountPrompt}{' '}
                  <button
                    type="button"
                    onClick={() => {
                      setAuthMode('register');
                      setAuthError('');
                    }}
                    className="text-primary font-semibold hover:underline cursor-pointer"
                  >
                    {t.registerTab}
                  </button>
                </p>
              </form>
            ) : (
              <form onSubmit={handleRegisterSubmit} className="space-y-3">
                <div>
                  <label className="block text-[11px] font-semibold text-on-surface mb-1">
                    {t.fullNameLabel}
                  </label>
                  <input
                    type="text"
                    required
                    autoComplete="name"
                    placeholder={t.enterFullNamePlaceholder}
                    value={regFullName}
                    onChange={(e) => setRegFullName(e.target.value)}
                    className="w-full h-10 px-3 rounded-xl bg-surface-container-low text-xs text-on-surface focus:outline-none border border-black/[0.05]"
                  />
                  <p className="text-[10px] text-outline mt-1">{t.fullNameHelper}</p>
                </div>

                <div>
                  <label className="block text-[11px] font-semibold text-on-surface mb-1">
                    {t.usernameLabel}
                  </label>
                  <input
                    type="text"
                    dir="ltr"
                    required
                    autoComplete="username"
                    placeholder={t.chooseUsernamePlaceholder}
                    value={regUsername}
                    onChange={(e) => setRegUsername(e.target.value)}
                    className="w-full h-10 px-3 rounded-xl bg-surface-container-low text-xs text-on-surface focus:outline-none border border-black/[0.05] text-start"
                  />
                  <p className="text-[10px] text-outline mt-1">{t.usernameHelper}</p>
                </div>

                <div>
                  <label className="block text-[11px] font-semibold text-on-surface mb-1">
                    {t.passwordLabel}
                  </label>
                  <div className="relative">
                    <input
                      type={showRegPass ? 'text' : 'password'}
                      dir="ltr"
                      required
                      minLength={6}
                      autoComplete="new-password"
                      placeholder={t.createPasswordPlaceholder}
                      value={regPassword}
                      onChange={(e) => setRegPassword(e.target.value)}
                      className="w-full h-10 ps-3 pe-9 rounded-xl bg-surface-container-low text-xs text-on-surface focus:outline-none border border-black/[0.05] text-start"
                    />
                    <button
                      type="button"
                      onClick={() => setShowRegPass(!showRegPass)}
                      className="absolute end-2.5 top-2.5 text-outline hover:text-on-surface cursor-pointer"
                    >
                      <span className="material-symbols-outlined text-[16px]">
                        {showRegPass ? 'visibility_off' : 'visibility'}
                      </span>
                    </button>
                  </div>
                  <p className="text-[10px] text-outline mt-1">{t.accountPasswordHelper}</p>
                </div>

                <div>
                  <label className="block text-[11px] font-semibold text-on-surface mb-1">
                    {t.universityStageLabel}
                  </label>
                  <select
                    required
                    value={regStage}
                    onChange={(e) => setRegStage(e.target.value as UniversityStage | '')}
                    className="w-full h-10 px-3 rounded-xl bg-surface-container-low text-xs font-medium text-on-surface focus:outline-none border border-black/[0.05]"
                  >
                    <option value="">{t.selectUniversityStagePlaceholder}</option>
                    {UNIVERSITY_STAGES.map((stage) => (
                      <option key={stage} value={stage}>
                        {t.stageOptions[stage]}
                      </option>
                    ))}
                  </select>
                  <p className="text-[10px] text-outline mt-1">{t.universityStageHelper}</p>
                  {isValidUniversityStage(regStage) && (
                    <p className="text-[10px] font-medium text-primary mt-0.5">
                      {t.stageRemainingYearsHint(
                        formatAccountExpiryLabel(calculateAccountExpiryDate(regStage), language)
                      )}
                    </p>
                  )}
                </div>

                <div id="clerk-captcha" />

                <button
                  type="submit"
                  disabled={isSubmitting || isAuthLoading || !authConfigured}
                  className="w-full h-11 rounded-xl bg-primary hover:bg-primary-container text-white text-xs font-bold flex items-center justify-center gap-1.5 shadow-sm active:scale-[0.98] transition-all mt-2 cursor-pointer disabled:opacity-65 disabled:cursor-not-allowed"
                >
                  {isSubmitting ? (
                    <>
                      <ButtonSpinner />
                      <span>{t.creatingAccountLabel}</span>
                    </>
                  ) : (
                    <>
                      <span>{t.registerSubmitBtn}</span>
                      <span className="material-symbols-outlined text-[16px] rtl:rotate-180">arrow_forward</span>
                    </>
                  )}
                </button>

                <p className="text-center text-[11px] text-outline pt-1">
                  {t.haveAccountPrompt}{' '}
                  <button
                    type="button"
                    onClick={() => {
                      setAuthMode('login');
                      setAuthError('');
                    }}
                    className="text-primary font-semibold hover:underline cursor-pointer"
                  >
                    {t.loginTab}
                  </button>
                </p>
              </form>
            )}
          </div>
        </div>
      </div>
    );
  }

  const accountSubtitle = [
    userAccount.username ? `@${userAccount.username}` : null,
    userAccount.universityStage ? t.stageOptions[userAccount.universityStage] : null,
    userAccount.roomNumber || null,
    userAccount.phone || null,
  ]
    .filter(Boolean)
    .join(' · ');

  const accountTag =
    (userAccount.universityStage ? t.stageOptions[userAccount.universityStage] : '') ||
    userAccount.roomNumber ||
    (userAccount.username ? `@${userAccount.username}` : '');

  /**
   * SCREEN 2: HOMEPAGE (USER IS LOGGED IN)
   */
  return (
    <div className="min-h-screen bg-transparent text-on-surface antialiased flex flex-col items-center justify-center p-4 relative z-10">
      {/* Toast Notification */}
      {toastMessage && (
        <div className="fixed top-6 left-1/2 -translate-x-1/2 z-50 bg-inverse-surface text-inverse-on-surface px-4 py-2 rounded-full font-medium text-xs shadow-lg flex items-center gap-2 animate-in fade-in">
          <span className="material-symbols-outlined text-[15px] text-secondary-fixed">
            check_circle
          </span>
          <span>{toastMessage}</span>
        </div>
      )}

      {renderLanguagePill()}

      {/* Main Container */}
      <div className="w-full max-w-md flex flex-col items-center text-center">
        {/* App Logo & Identity */}
        <div className="w-14 h-14 rounded-2xl bg-primary text-white flex items-center justify-center font-bold text-xl tracking-tight shadow-lg shadow-primary/20 mb-3">
          RS
        </div>

        <h1 className="text-2xl font-bold tracking-tight text-on-surface">
          {t.appName}
        </h1>
        <p className="text-xs text-outline mt-1 max-w-[280px]">
          {t.appSubtitle}
        </p>

        {/* MY ACCOUNT SECTION */}
        <div className="w-full mt-5 p-4 rounded-2xl bg-white/95 border border-black/[0.06] shadow-sm text-start animate-in fade-in">
          <div className="flex items-center justify-between gap-2 pb-2.5 border-b border-black/[0.05]">
            <div className="flex items-center gap-2.5 min-w-0">
              <div className="w-9 h-9 rounded-full bg-primary text-white flex items-center justify-center text-xs font-bold shrink-0">
                {userAccount.name.substring(0, 2).toUpperCase()}
              </div>
              <div className="min-w-0">
                <span className="text-[9.5px] font-bold uppercase tracking-wider text-primary block leading-none mb-0.5">
                  {t.myAccountTitle}
                </span>
                <h2 className="text-sm font-bold text-on-surface truncate leading-tight">
                  {userAccount.name}
                </h2>
                <div className="flex flex-wrap items-center gap-1.5 mt-0.5">
                  {userAccount.username && (
                    <span dir="ltr" className="text-[11px] font-mono font-semibold text-outline">
                      @{userAccount.username}
                    </span>
                  )}
                  {userAccount.universityStage && (
                    <span className="text-[10px] px-2 py-0.5 rounded-full bg-primary/10 text-primary font-semibold">
                      {t.stageOptions[userAccount.universityStage]}
                    </span>
                  )}
                  {userAccount.accountExpiresAt && (
                    <span className="text-[10px] px-2 py-0.5 rounded-full bg-surface-container-low text-outline font-medium border border-black/[0.04]">
                      {t.accountExpiresLabel}:{' '}
                      {formatAccountExpiryLabel(userAccount.accountExpiresAt, language)}
                    </span>
                  )}
                </div>
              </div>
            </div>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2 pt-2.5">
            <button
              type="button"
              onClick={() => {
                setAccName(userAccount.name);
                setAccStage(userAccount.universityStage || '');
                setAccPhone(userAccount.phone || '');
                setAccRoom(userAccount.roomNumber || '');
                setShowAccountModal(true);
              }}
              className="h-8 px-3 rounded-xl bg-surface-container-low hover:bg-surface-container text-primary text-[11px] font-semibold flex items-center gap-1.5 border border-black/[0.04] cursor-pointer transition-colors"
            >
              <span className="material-symbols-outlined text-[14px]">edit</span>
              <span>{t.edit}</span>
            </button>

            <div className="flex items-center gap-1.5">
              <button
                type="button"
                disabled={accountActionPending !== null}
                onClick={async () => {
                  if (accountActionPending) return;
                  setAccountActionPending('switch');
                  try {
                    await switchAccount();
                    showToast(t.switchedAccountToast);
                  } finally {
                    setAccountActionPending(null);
                  }
                }}
                className="h-8 px-3 rounded-xl bg-surface-container-low hover:bg-primary-fixed/60 text-on-surface text-[11px] font-semibold flex items-center gap-1.5 border border-black/[0.04] cursor-pointer transition-colors disabled:opacity-65 disabled:cursor-not-allowed"
              >
                {accountActionPending === 'switch' ? (
                  <>
                    <ButtonSpinner className="w-3.5 h-3.5 text-primary" />
                    <span>{t.signingOutLabel}</span>
                  </>
                ) : (
                  <>
                    <span className="material-symbols-outlined text-[14px] text-primary">switch_account</span>
                    <span>{t.switchAccountBtn}</span>
                  </>
                )}
              </button>
              <button
                type="button"
                disabled={accountActionPending !== null}
                onClick={async () => {
                  if (accountActionPending) return;
                  setAccountActionPending('logout');
                  try {
                    await clearUserAccount();
                    showToast(t.signedOut);
                  } finally {
                    setAccountActionPending(null);
                  }
                }}
                title={t.logOutAccountBtn}
                className="h-8 px-2.5 rounded-xl bg-rose-50 hover:bg-rose-100 text-rose-700 text-[11px] font-semibold flex items-center gap-1 border border-rose-200/70 cursor-pointer transition-colors disabled:opacity-65 disabled:cursor-not-allowed"
              >
                {accountActionPending === 'logout' ? (
                  <>
                    <ButtonSpinner className="w-3.5 h-3.5 text-rose-700" />
                    <span>{t.signingOutLabel}</span>
                  </>
                ) : (
                  <>
                    <span className="material-symbols-outlined text-[14px] rtl:rotate-180">logout</span>
                    <span>{t.logOutAccountBtn}</span>
                  </>
                )}
              </button>
            </div>
          </div>
        </div>

        {/* TWO LARGE BEAUTIFUL OPTIONS */}
        <div className="w-full flex flex-col gap-3 mt-4">
          {/* 1. JOIN A GROUP */}
          <button
            type="button"
            onClick={handleOpenJoin}
            className="w-full p-4.5 rounded-2xl bg-white/95 hover:bg-primary-fixed/30 border border-black/[0.06] hover:border-primary/40 shadow-sm hover:shadow-md transition-all active:scale-[0.98] text-start flex items-center gap-3.5 group cursor-pointer"
          >
            <div className="w-11 h-11 rounded-xl bg-emerald-50 text-emerald-800 flex items-center justify-center shrink-0 group-hover:bg-emerald-100 transition-colors">
              <span className="material-symbols-outlined text-[22px]">vpn_key</span>
            </div>
            <div className="flex-1 min-w-0">
              <div className="flex items-center justify-between">
                <span className="text-sm font-bold text-on-surface tracking-wide uppercase">
                  {t.joinAGroup}
                </span>
                <span className="material-symbols-outlined text-[18px] text-outline group-hover:text-primary transition-colors rtl:rotate-180">
                  arrow_forward
                </span>
              </div>
              <p className="text-[11px] text-outline mt-0.5 truncate">
                {t.joinGroupHint(userAccount.name)}
              </p>
            </div>
          </button>

          {/* 2. CREATE A GROUP */}
          <button
            type="button"
            onClick={handleOpenCreate}
            className="w-full p-4.5 rounded-2xl bg-white/95 hover:bg-primary-fixed/30 border border-black/[0.06] hover:border-primary/40 shadow-sm hover:shadow-md transition-all active:scale-[0.98] text-start flex items-center gap-3.5 group cursor-pointer"
          >
            <div className="w-11 h-11 rounded-xl bg-primary/10 text-primary flex items-center justify-center shrink-0 group-hover:bg-primary/20 transition-colors">
              <span className="material-symbols-outlined text-[22px]">add_home</span>
            </div>
            <div className="flex-1 min-w-0">
              <div className="flex items-center justify-between">
                <span className="text-sm font-bold text-on-surface tracking-wide uppercase">
                  {t.createAGroup}
                </span>
                <span className="material-symbols-outlined text-[18px] text-outline group-hover:text-primary transition-colors rtl:rotate-180">
                  arrow_forward
                </span>
              </div>
              <p className="text-[11px] text-outline mt-0.5 truncate">
                {t.createGroupHint}
              </p>
            </div>
          </button>
        </div>

        {/* MY JOINED GROUPS LIST (strictly filtered to authorized memberships) */}
        <div className="w-full mt-6 pt-5 border-t border-black/[0.05] text-start">
          <div className="flex items-center justify-between mb-2 px-1">
            <span className="text-[10px] font-semibold uppercase tracking-wider text-outline">
              {t.myGroupsTitle}
            </span>
            <span className="text-[10px] text-outline font-medium">
              {isDataLoading && authorizedGroups.length === 0 ? '...' : t.roomCount(authorizedGroups.length)}
            </span>
          </div>
          {isDataLoading && authorizedGroups.length === 0 ? (
            <GroupsListSkeleton isLoading={true} />
          ) : authorizedGroups.length === 0 ? (
            <div className="p-3 rounded-xl bg-white/80 border border-black/[0.04] text-[11px] text-outline text-center">
              {t.noGroupsJoinedYet}
            </div>
          ) : (
            <div className="space-y-2">
              {authorizedGroups.map((grp) => {
                const myRole = grp.members.find((m) => m.id === userAccount.id)?.role || 'member';
                const roleLabel =
                  myRole === 'main_admin'
                    ? t.mainAdminLabel
                    : myRole === 'co_admin'
                    ? t.coAdminLabel
                    : t.memberRoleLabel;
                return (
                  <button
                    key={grp.id}
                    type="button"
                    onClick={() => switchGroup(grp.id)}
                    className="w-full p-3 rounded-xl bg-white/95 hover:bg-primary-fixed/30 border border-black/[0.05] hover:border-primary/30 flex items-center justify-between cursor-pointer transition-colors active:scale-[0.99] text-start"
                  >
                    <div className="flex items-center gap-2.5 min-w-0">
                      <div className="w-8 h-8 rounded-lg bg-surface-container text-on-surface text-[11px] font-bold flex items-center justify-center shrink-0">
                        {grp.name.substring(0, 2).toUpperCase()}
                      </div>
                      <div className="min-w-0">
                        <div className="flex items-center gap-1.5">
                          <h4 className="text-xs font-semibold text-on-surface truncate">
                            {grp.name}
                          </h4>
                          <span
                            className={`text-[9px] px-1.5 py-0.5 rounded-full font-semibold shrink-0 ${
                              myRole === 'main_admin'
                                ? 'bg-emerald-50 text-emerald-800'
                                : myRole === 'co_admin'
                                ? 'bg-amber-50 text-amber-800'
                                : 'bg-primary/10 text-primary'
                            }`}
                          >
                            {roleLabel}
                          </span>
                        </div>
                        <p className="text-[10px] text-outline mt-0.5">
                          {t.codeLabel}: <span dir="ltr" className="font-mono">{grp.code}</span> ·{' '}
                          {t.membersCountShort(grp.members.length)} · {grp.currency}
                        </p>
                      </div>
                    </div>
                    <span className="text-[11px] font-medium text-primary flex items-center gap-0.5 shrink-0 ms-2">
                      <span>{t.enter}</span>
                      <span className="material-symbols-outlined text-[13px] rtl:rotate-180">chevron_right</span>
                    </span>
                  </button>
                );
              })}
            </div>
          )}
        </div>
      </div>

      {/* JOIN A GROUP MODAL */}
      {showJoinModal && (
        <div className="fixed inset-0 z-50 flex items-end sm:items-center justify-center p-0 sm:p-4">
          <div
            className="fixed inset-0 bg-black/40 backdrop-blur-xs transition-opacity"
            onClick={() => setShowJoinModal(false)}
          />
          <div className="relative w-full max-w-md bg-white rounded-t-3xl sm:rounded-2xl p-4.5 shadow-2xl z-10 animate-in slide-in-from-bottom duration-200 border border-black/[0.06] max-h-[90vh] overflow-y-auto text-start">
            <div className="w-8 h-1 bg-surface-container-highest rounded-full mx-auto -mt-1 mb-2 sm:hidden"></div>

            <div className="flex items-center justify-between pb-2 border-b border-black/[0.05] mb-3">
              <div>
                <span className="text-[9.5px] font-bold uppercase tracking-wider text-emerald-800 block">
                  {t.roomAccess}
                </span>
                <h2 className="text-sm font-bold text-on-surface">{t.joinAGroupTitle}</h2>
              </div>
              <button
                type="button"
                onClick={() => setShowJoinModal(false)}
                className="w-7 h-7 rounded-full bg-surface-container flex items-center justify-center text-outline hover:text-on-surface cursor-pointer"
              >
                <span className="material-symbols-outlined text-[16px]">close</span>
              </button>
            </div>

            {joinError && (
              <div className="p-2.5 rounded-xl bg-error-container text-on-error-container text-xs font-medium mb-3">
                {joinError}
              </div>
            )}

            <form onSubmit={handleJoinWithCodeSubmit} className="space-y-3">
              {/* Account Confirmation */}
              <div className="p-2.5 rounded-xl bg-surface-container-low/80 border border-black/[0.03] flex items-center justify-between">
                <div className="flex items-center gap-2 min-w-0">
                  <div className="w-7 h-7 rounded-full bg-primary text-white font-bold text-[10px] flex items-center justify-center shrink-0">
                    {userAccount.name.substring(0, 2).toUpperCase()}
                  </div>
                  <div className="min-w-0">
                    <span className="text-[10px] text-outline block leading-none">
                      {t.joiningAs}
                    </span>
                    <span className="text-xs font-semibold text-on-surface truncate block">
                      {userAccount.name}{accountTag ? ` (${accountTag})` : ''}
                    </span>
                  </div>
                </div>
                <span className="text-[10px] px-2 py-0.5 rounded-full bg-emerald-50 text-emerald-800 font-semibold">
                  {t.verified}
                </span>
              </div>

              <div>
                <label className="block text-[11px] font-semibold text-on-surface mb-1">
                  {t.groupCode}
                </label>
                <input
                  type="text"
                  dir="ltr"
                  required
                  placeholder="e.g. RS-6582"
                  value={joinCode}
                  onChange={(e) => setJoinCode(e.target.value)}
                  className="w-full h-9.5 px-3 rounded-xl bg-surface-container-low text-xs font-mono font-bold uppercase tracking-wider text-on-surface focus:outline-none border border-black/[0.05] text-start"
                />
                <p className="text-[10px] text-outline mt-0.5">
                  {t.groupCodeHint}
                </p>
              </div>

              <div>
                <label className="block text-[11px] font-semibold text-on-surface mb-1">
                  {t.groupPassword}
                </label>
                <div className="relative">
                  <input
                    type={showJoinPass ? 'text' : 'password'}
                    placeholder={t.enterGroupPassword}
                    value={joinPassword}
                    onChange={(e) => setJoinPassword(e.target.value)}
                    className="w-full h-9.5 ps-3 pe-9 rounded-xl bg-surface-container-low text-xs text-on-surface focus:outline-none border border-black/[0.05]"
                  />
                  <button
                    type="button"
                    onClick={() => setShowJoinPass(!showJoinPass)}
                    className="absolute end-2.5 top-2.5 text-outline hover:text-on-surface cursor-pointer"
                  >
                    <span className="material-symbols-outlined text-[16px]">
                      {showJoinPass ? 'visibility_off' : 'visibility'}
                    </span>
                  </button>
                </div>
              </div>

              <button
                type="submit"
                disabled={isSubmitting}
                className="w-full h-10 rounded-xl bg-primary hover:bg-primary-container text-white text-xs font-semibold flex items-center justify-center gap-1.5 shadow-sm active:scale-[0.98] transition-all mt-2 cursor-pointer disabled:opacity-65 disabled:cursor-not-allowed"
              >
                {isSubmitting ? (
                  <>
                    <ButtonSpinner />
                    <span>{t.joiningLabel}</span>
                  </>
                ) : (
                  <>
                    <span>{t.joinRoomEnter}</span>
                    <span className="material-symbols-outlined text-[15px]">door_front</span>
                  </>
                )}
              </button>
            </form>
          </div>
        </div>
      )}

      {/* CREATE A GROUP MODAL */}
      {showCreateModal && (
        <div className="fixed inset-0 z-50 flex items-end sm:items-center justify-center p-0 sm:p-4">
          <div
            className="fixed inset-0 bg-black/40 backdrop-blur-xs transition-opacity"
            onClick={() => setShowCreateModal(false)}
          />
          <div className="relative w-full max-w-md bg-white rounded-t-3xl sm:rounded-2xl p-4.5 shadow-2xl z-10 animate-in slide-in-from-bottom duration-200 border border-black/[0.06] max-h-[90vh] overflow-y-auto text-start">
            <div className="w-8 h-1 bg-surface-container-highest rounded-full mx-auto -mt-1 mb-2 sm:hidden"></div>

            <div className="flex items-center justify-between pb-2 border-b border-black/[0.05] mb-3">
              <div>
                <span className="text-[9.5px] font-bold uppercase tracking-wider text-primary block">
                  {t.newRoom}
                </span>
                <h2 className="text-sm font-bold text-on-surface">{t.createAGroupTitle}</h2>
              </div>
              <button
                type="button"
                onClick={() => setShowCreateModal(false)}
                className="w-7 h-7 rounded-full bg-surface-container flex items-center justify-center text-outline hover:text-on-surface cursor-pointer"
              >
                <span className="material-symbols-outlined text-[16px]">close</span>
              </button>
            </div>

            {createError && (
              <div className="p-2.5 rounded-xl bg-error-container text-on-error-container text-xs font-medium mb-3">
                {createError}
              </div>
            )}

            <form onSubmit={handleCreateGroupSubmit} className="space-y-3">
              {/* Admin Creator Info */}
              <div className="p-2.5 rounded-xl bg-surface-container-low/80 border border-black/[0.03] flex items-center justify-between">
                <div className="flex items-center gap-2 min-w-0">
                  <div className="w-7 h-7 rounded-full bg-primary text-white font-bold text-[10px] flex items-center justify-center shrink-0">
                    {userAccount.name.substring(0, 2).toUpperCase()}
                  </div>
                  <div className="min-w-0">
                    <span className="text-[10px] text-outline block leading-none">
                      {t.mainAdminCreator}
                    </span>
                    <span className="text-xs font-semibold text-on-surface truncate block">
                      {userAccount.name}{accountTag ? ` (${accountTag})` : ''}
                    </span>
                  </div>
                </div>
                <span className="text-[10px] px-2 py-0.5 rounded-full bg-primary/10 text-primary font-bold">
                  {t.adminBadge}
                </span>
              </div>

              {/* Group Name */}
              <div>
                <label className="block text-[11px] font-semibold text-on-surface mb-1">
                  {t.groupName}
                </label>
                <input
                  type="text"
                  required
                  placeholder={t.groupNamePlaceholder}
                  value={createName}
                  onChange={(e) => setCreateName(e.target.value)}
                  className="w-full h-9.5 px-3 rounded-xl bg-surface-container-low text-xs text-on-surface focus:outline-none border border-black/[0.05]"
                />
              </div>

              {/* Group Password */}
              <div>
                <label className="block text-[11px] font-semibold text-on-surface mb-1">
                  {t.groupPassword} *
                </label>
                <div className="relative">
                  <input
                    type={showCreatePass ? 'text' : 'password'}
                    required
                    placeholder={t.passwordForRoommates}
                    value={createPassword}
                    onChange={(e) => setCreatePassword(e.target.value)}
                    className="w-full h-9.5 ps-3 pe-9 rounded-xl bg-surface-container-low text-xs text-on-surface focus:outline-none border border-black/[0.05]"
                  />
                  <button
                    type="button"
                    onClick={() => setShowCreatePass(!showCreatePass)}
                    className="absolute end-2.5 top-2.5 text-outline hover:text-on-surface cursor-pointer"
                  >
                    <span className="material-symbols-outlined text-[16px]">
                      {showCreatePass ? 'visibility_off' : 'visibility'}
                    </span>
                  </button>
                </div>
              </div>

              {/* Currency */}
              <div>
                <label className="block text-[11px] font-semibold text-on-surface mb-1">
                  {t.currency}
                </label>
                <select
                  value={createCurrency}
                  onChange={(e) => setCreateCurrency(e.target.value as 'IQD' | 'USD' | 'EUR')}
                  className="w-full h-9.5 px-3 rounded-xl bg-surface-container-low text-xs font-semibold text-on-surface focus:outline-none border border-black/[0.05]"
                >
                  <option value="IQD">{t.currencyIQD}</option>
                  <option value="USD">{t.currencyUSD}</option>
                  <option value="EUR">{t.currencyEUR}</option>
                </select>
                <p className="text-[10px] text-outline mt-1">
                  {t.createGroupNote}
                </p>
              </div>

              <button
                type="submit"
                disabled={isSubmitting}
                className="w-full h-10 rounded-xl bg-primary hover:bg-primary-container text-white text-xs font-semibold flex items-center justify-center gap-1.5 shadow-sm active:scale-[0.98] transition-all mt-2 cursor-pointer disabled:opacity-65 disabled:cursor-not-allowed"
              >
                {isSubmitting ? (
                  <>
                    <ButtonSpinner />
                    <span>{t.creatingLabel}</span>
                  </>
                ) : (
                  <>
                    <span>{t.createGroupOpen}</span>
                    <span className="material-symbols-outlined text-[15px]">door_front</span>
                  </>
                )}
              </button>
            </form>
          </div>
        </div>
      )}

      {/* EDIT ACCOUNT MODAL */}
      {showAccountModal && (
        <div className="fixed inset-0 z-50 flex items-end sm:items-center justify-center p-0 sm:p-4">
          <div
            className="fixed inset-0 bg-black/40 backdrop-blur-xs transition-opacity"
            onClick={() => setShowAccountModal(false)}
          />
          <div className="relative w-full max-w-md bg-white rounded-t-3xl sm:rounded-2xl p-4.5 shadow-2xl z-10 animate-in slide-in-from-bottom duration-200 border border-black/[0.06] text-start">
            <div className="w-8 h-1 bg-surface-container-highest rounded-full mx-auto -mt-1 mb-2 sm:hidden"></div>

            <div className="flex items-center justify-between pb-2 border-b border-black/[0.05] mb-3">
              <div>
                <span className="text-[9.5px] font-bold uppercase tracking-wider text-primary block">
                  {t.studentAccount}
                </span>
                <h2 className="text-sm font-bold text-on-surface">{t.yourAccountProfile}</h2>
              </div>
              <button
                type="button"
                onClick={() => setShowAccountModal(false)}
                className="w-7 h-7 rounded-full bg-surface-container flex items-center justify-center text-outline hover:text-on-surface cursor-pointer"
              >
                <span className="material-symbols-outlined text-[16px]">close</span>
              </button>
            </div>

            <form
              onSubmit={async (e) => {
                e.preventDefault();
                if (isSubmitting) return;
                if (!accName.trim()) return;
                setIsSubmitting(true);
                try {
                  const res = await updateMemberProfile(
                    accName.trim(),
                    accPhone.trim(),
                    accRoom.trim(),
                    isValidUniversityStage(accStage) ? accStage : undefined
                  );
                  if (res.success) {
                    setShowAccountModal(false);
                    showToast(t.accountUpdated);
                  } else if (res.message) {
                    showToast(res.message);
                  }
                } finally {
                  setIsSubmitting(false);
                }
              }}
              className="space-y-3"
            >
              {userAccount.username && (
                <div>
                  <label className="block text-[11px] font-semibold text-on-surface mb-1">
                    {t.usernameReadOnlyLabel}
                  </label>
                  <input
                    type="text"
                    dir="ltr"
                    readOnly
                    disabled
                    value={`@${userAccount.username}`}
                    className="w-full h-9.5 px-3 rounded-xl bg-surface-container text-xs font-mono text-outline border border-black/[0.04] cursor-not-allowed text-start"
                  />
                  <p className="text-[10px] text-outline mt-0.5">
                    {t.usernameCannotBeChangedHint}
                  </p>
                </div>
              )}

              <div>
                <label className="block text-[11px] font-semibold text-on-surface mb-1">
                  {t.fullNameLabel}
                </label>
                <input
                  type="text"
                  required
                  placeholder={t.enterFullNamePlaceholder}
                  value={accName}
                  onChange={(e) => setAccName(e.target.value)}
                  className="w-full h-9.5 px-3 rounded-xl bg-surface-container-low text-xs text-on-surface focus:outline-none border border-black/[0.05]"
                />
              </div>

              <div>
                <label className="block text-[11px] font-semibold text-on-surface mb-1">
                  {t.universityStageLabel}
                </label>
                <select
                  value={accStage}
                  onChange={(e) => setAccStage(e.target.value as UniversityStage | '')}
                  className="w-full h-9.5 px-3 rounded-xl bg-surface-container-low text-xs font-medium text-on-surface focus:outline-none border border-black/[0.05]"
                >
                  <option value="">{t.selectUniversityStagePlaceholder}</option>
                  {UNIVERSITY_STAGES.map((stage) => (
                    <option key={stage} value={stage}>
                      {t.stageOptions[stage]}
                    </option>
                  ))}
                </select>
                {userAccount.accountExpiresAt && (
                  <p className="text-[10px] text-outline mt-1">
                    <span className="font-semibold text-on-surface">{t.accountExpiresLabel}:</span>{' '}
                    {formatAccountExpiryLabel(userAccount.accountExpiresAt, language)} ·{' '}
                    {t.accountExpiresHelper}
                  </p>
                )}
              </div>

              <div className="grid grid-cols-2 gap-2">
                <div>
                  <label className="block text-[11px] font-semibold text-on-surface mb-1">
                    {t.phoneNumberOptional}
                  </label>
                  <input
                    type="tel"
                    dir="ltr"
                    placeholder="07XXXXXXXXX"
                    value={accPhone}
                    onChange={(e) => setAccPhone(e.target.value)}
                    className="w-full h-9.5 px-3 rounded-xl bg-surface-container-low text-xs text-on-surface focus:outline-none border border-black/[0.05] text-start"
                  />
                </div>

                <div>
                  <label className="block text-[11px] font-semibold text-on-surface mb-1">
                    {t.roomNumberOptional}
                  </label>
                  <input
                    type="text"
                    placeholder={t.roomPlaceholder}
                    value={accRoom}
                    onChange={(e) => setAccRoom(e.target.value)}
                    className="w-full h-9.5 px-3 rounded-xl bg-surface-container-low text-xs text-on-surface focus:outline-none border border-black/[0.05]"
                  />
                </div>
              </div>

              <div className="flex gap-2 pt-2">
                <button
                  type="button"
                  disabled={accountActionPending !== null || isSubmitting}
                  onClick={async () => {
                    if (accountActionPending) return;
                    setAccountActionPending('logout');
                    try {
                      await clearUserAccount();
                      setShowAccountModal(false);
                      showToast(t.signedOut);
                    } finally {
                      setAccountActionPending(null);
                    }
                  }}
                  className="h-10 px-3.5 rounded-xl bg-surface-container text-xs font-semibold text-rose-700 hover:bg-rose-50 flex items-center justify-center gap-1.5 cursor-pointer disabled:opacity-65 disabled:cursor-not-allowed"
                >
                  {accountActionPending === 'logout' && <ButtonSpinner className="w-3.5 h-3.5 text-rose-700" />}
                  <span>{accountActionPending === 'logout' ? t.signingOutLabel : t.logOutAccountBtn}</span>
                </button>
                <button
                  type="submit"
                  disabled={isSubmitting || accountActionPending !== null}
                  className="flex-1 h-10 rounded-xl bg-primary hover:bg-primary-container text-white text-xs font-semibold flex items-center justify-center gap-1.5 shadow-sm active:scale-[0.98] transition-all cursor-pointer disabled:opacity-65 disabled:cursor-not-allowed"
                >
                  {isSubmitting ? (
                    <>
                      <ButtonSpinner />
                      <span>{t.savingLabel}</span>
                    </>
                  ) : (
                    <span>{t.saveChanges}</span>
                  )}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
};
