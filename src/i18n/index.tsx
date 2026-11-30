import React, { createContext, useContext, useState, useEffect } from 'react';

export type Language = 'en' | 'ckb' | 'ar';

export const LANGUAGE_STORAGE_KEY = 'roomsplit_language_v4';

export function isRTLLanguage(lang: Language): boolean {
  return lang === 'ckb' || lang === 'ar';
}

export interface Translations {
  appName: string;
  appSubtitle: string;
  languageName: string;
  switchToLang: string;
  languageLabel: string;
  english: string;
  kurdish: string;
  arabic: string;

  // First visit & Welcome
  firstTimeSetup: string;
  stepOneOfOne: string;
  createYourAccount: string;
  createAccountDesc: string;
  yourFullName: string;
  fullNamePlaceholder: string;
  phoneNumber: string;
  roomNumber: string;
  roomPlaceholder: string;
  createAccountContinue: string;
  accountFieldsError: string;
  welcomeAccountReady: (name: string) => string;
  edit: string;
  joinAGroup: string;
  joinGroupHint: (name: string) => string;
  createAGroup: string;
  createGroupHint: string;
  savedRoomsOnDevice: string;
  roomCount: (n: number) => string;
  codeLabel: string;
  enter: string;
  roomAccess: string;
  joinAGroupTitle: string;
  joiningAs: string;
  verified: string;
  groupCode: string;
  groupCodeHint: string;
  groupPassword: string;
  enterGroupPassword: string;
  joinRoomEnter: string;
  newRoom: string;
  createAGroupTitle: string;
  mainAdminCreator: string;
  adminBadge: string;
  coAdminBadge: string;
  memberRoleLabel: string;
  groupName: string;
  groupNamePlaceholder: string;
  passwordForRoommates: string;
  currency: string;
  currencyIQD: string;
  currencyUSD: string;
  currencyEUR: string;
  createGroupNote: string;
  createGroupOpen: string;
  studentAccount: string;
  yourAccountProfile: string;
  signOut: string;
  saveChanges: string;
  accountUpdated: string;
  signedOut: string;
  enterRoomCodeError: string;
  createAccountFirstError: string;
  enterGroupNameError: string;
  setGroupPasswordError: string;

  // Navigation & Header
  tabOverview: string;
  tabExpenses: string;
  tabFund: string;
  tabLoans: string;
  tabSettle: string;
  switchDormRoom: string;
  returnToHome: string;
  recordTransaction: string;
  addSharedExpense: string;
  roomBadge: string;
  equalSplitDesc: string;
  addToGroupFund: string;
  adminOrCoAdminBadge: string;
  verifyCashDesc: string;
  recordPersonalLoan: string;
  oneOnOneBadge: string;
  privateLoanDesc: string;
  settleUpBalances: string;
  settleDesc: string;

  // Overview
  active: string;
  roomCodePrefix: string;
  yourRole: string;
  mainAdminLabel: string;
  coAdminLabel: string;
  roommateMemberLabel: string;
  remainingGroupBalance: string;
  liveBalance: string;
  collectedMinusSpent: string;
  collected: string;
  totalSpent: string;
  addExpense: string;
  recentPurchases: string;
  viewAll: (n: number) => string;
  noPurchasesYet: string;
  purchasedBy: string;
  groupFundSource: string;
  personalPaidSource: string;
  groupMembers: string;
  shareCodeToJoin: (code: string) => string;
  youBadge: string;
  given: string;
  recordFund: string;
  adminAuthorityOnly: string;
  recordMoneyReceived: string;
  recordingFundAs: (name: string, role: string) => string;
  selectRoommateGaveMoney: string;
  amountGivenBy: (name: string) => string;
  notes: string;
  confirmAddToFund: string;

  // Quick Add Expense
  quickEntry: string;
  whatDidYouBuy: string;
  whatBoughtPlaceholder: string;
  howMuchCost: string;
  purchasedByLabel: string;
  dateLabel: string;
  paidUsingGroupMoney: string;
  subtractFromFund: (bal: string) => string;
  saveExpense: string;

  // Expenses Tab
  sharedSpend: string;
  activeCycle: string;
  splitAcrossMembers: (n: number) => string;
  youPaid: string;
  yourShare: string;
  netPoolDue: string;
  sharedLedger: string;
  itemsInRoom: (n: number, room: string) => string;
  noSharedExpensesYet: string;
  tapAddExpenseHint: (room: string) => string;
  sharedTag: string;
  paidBy: (name: string) => string;
  splitWaysPerEa: (n: number, amt: string) => string;
  newSharedExpense: string;
  totalSpentAmount: string;
  perPersonSummary: (amt: string, n: number) => string;
  descriptionLabel: string;
  descriptionPlaceholder: string;
  paymentSourceLabel: string;
  fundRemainingShort: (amt: string) => string;
  groupFundTab: string;
  personalTab: string;
  bothMixTab: string;
  whoPaidPersonally: string;
  fromGroupFund: string;
  personalOutOfPocket: string;
  payerForRemainder: string;
  splitAmong: string;
  allCount: (n: number) => string;
  custom: string;
  excluded: string;
  sharePrefix: (amt: string) => string;
  mixedPay: string;
  backSuffix: (amt: string) => string;
  dueSuffix: (amt: string) => string;

  // Fund Tab
  totalCollected: string;
  fromMembersCount: (n: number) => string;
  remainingFund: string;
  spentFromFund: (amt: string) => string;
  authorizedAddFund: string;
  viewOnlyFund: string;
  addFund: string;
  membersFundSummary: string;
  lastAddedBy: (name: string) => string;
  totalGiven: string;
  addShort: string;
  fundGivenHistory: string;
  entriesCount: (n: number) => string;
  noFundsAddedYet: string;
  tapAddFundHint: string;
  givenByName: (name: string) => string;
  addedByName: (name: string) => string;
  whoGaveMoney: string;
  noteOptional: string;
  noteCashPlaceholder: string;

  // Loans Tab
  lentOut: string;
  youOwe: string;
  owedToYou: string;
  privateOneOnOneDebt: string;
  returnedProgress: (repaid: string, orig: string) => string;
  paidBackProgress: (repaid: string, orig: string) => string;
  yourNetLoanPosition: string;
  netOwedToYou: string;
  netYouOwe: string;
  allPersonalLoansBalanced: string;
  newLoan: string;
  netOneOnOneBalances: string;
  activeDebtLabel: (amt: string) => string;
  owesWord: string;
  loanContracts: (activeCount: number) => string;
  filterAll: string;
  filterActive: string;
  filterSettled: string;
  noPersonalLoans: string;
  noFilteredLoans: (filter: string) => string;
  tapNewLoanHint: string;
  settledAgreement: string;
  activeAgreement: string;
  settled100: string;
  pctPaid: (pct: number) => string;
  remaining: string;
  original: string;
  returnedWord: string;
  leftWord: string;
  recordRepayment: string;
  loanAuditLedger: string;
  repaidTotalLabel: (amt: string) => string;
  noLoanTransactions: string;
  loanAgreementTitle: string;
  fullRepaymentTitle: string;
  partialRepaymentTitle: string;
  borrowedFrom: (b: string, l: string, desc: string) => string;
  returnedTo: (b: string, l: string, note?: string) => string;
  originalLabel: (amt: string) => string;
  leftLabel: (amt: string) => string;
  repaymentAmount: string;
  debtLeftPreview: (debt: string, ret: string, left: string) => string;
  confirmRepayment: string;
  oneOnOneContract: string;
  recordNewLoan: string;
  borrower: string;
  lender: string;
  amountLabel: string;
  reasonItem: string;
  reasonPlaceholder: string;
  savePrivateLoan: string;

  // Settlement Tab
  contributionsShort: string;
  expensesShort: string;
  fundLeftShort: string;
  whoOwesWhom: string;
  totalDue: (amt: string) => string;
  allRoommatesSettled: string;
  nobodyOwesRoom: string;
  paysWord: string;
  directPeerSettlement: string;
  markPaid: string;
  detailedMemberLedger: string;
  ledgerFormulaHint: string;
  shouldReceive: string;
  owesRoom: string;
  balanced: string;
  contribShort: string;
  personalShort: string;
  fairShareShort: string;
  balanceShort: string;
  reportsAuditTrail: string;
  permanentHistory: string;
  filterFund: string;
  filterLoans: string;
  filterRepayments: string;
  noAuditRecords: string;
  recordedWord: string;

  // Settings Tab
  memberSettings: string;
  profileGroupAdmin: string;
  testIdentitySwitcher: string;
  roleSimulation: string;
  roleSimDesc: string;
  personalProfile: string;
  noEmailRequired: string;
  updateProfile: string;
  groupAdminControls: string;
  adminLocked: string;
  onlyMainAdminDesc: (adminName: string) => string;
  descriptionDormHall: string;
  targetContrib: string;
  memberRolesSection: string;
  noOtherMembersJoined: (code: string) => string;
  makeMember: string;
  makeCoAdmin: string;
  saveGroupSettings: string;
  dataAndStorage: string;
  resetRoomSplitData: string;
  clearsLocalStorage: string;

  // Toasts & Audit Types
  settlementRecordedToast: (amt: string, from: string, to: string) => string;
  profileUpdatedToast: string;
  onlyMainAdminSettingsToast: string;
  groupSettingsUpdatedToast: string;
  switchedIdentityToast: (name: string, role: string) => string;
  nowMemberToast: (name: string) => string;
  appointedCoAdminToast: (name: string) => string;
  resetDataToast: string;
  auditTypeLabels: Record<string, string>;

  // Member Rules & Fund Approval Requests
  requestFundApproval: string;
  approvalRequiredBadge: string;
  requestFundDesc: string;
  requestFundBtn: string;
  editRequestBtn: string;
  cancelRequestBtn: string;
  pendingFundRequests: string;
  yourFundRequests: string;
  pendingApprovalBadge: string;
  approvedBadge: string;
  declinedBadge: string;
  approveBtn: string;
  declineBtn: string;
  reviewedBy: (name: string) => string;
  requestFundInfoBanner: string;
  pendingRequestsBanner: (n: number) => string;
  submitFundRequest: string;
  updateFundRequest: string;
  editFundRequestTitle: string;
  amountYouGave: string;
  iLentMoney: string;
  iBorrowedMoney: string;
  loanDirectionLabel: string;
  memberPermissionsTitle: string;
  memberAccessDesc: string;
  adminAccessDesc: string;
  coAdminAccessDesc: string;
  leaveRoomBtn: string;
  newGroupPasswordPlaceholder: string;
  passwordLengthError: (min: number) => string;
  rateLimitedError: (seconds: number) => string;
  invalidAmountError: string;
  unauthorizedActionError: string;
  supabaseNotConfiguredError: string;

  // Account Registration, Login & Logout
  loginTab: string;
  registerTab: string;
  loginTitle: string;
  loginDesc: string;
  registerTitle: string;
  registerDesc: string;
  fullNameLabel: string;
  enterFullNamePlaceholder: string;
  fullNameHelper: string;
  usernameLabel: string;
  chooseUsernamePlaceholder: string;
  enterUsernamePlaceholder: string;
  usernameHelper: string;
  passwordLabel: string;
  createPasswordPlaceholder: string;
  enterPasswordPlaceholder: string;
  accountPasswordHelper: string;
  universityStageLabel: string;
  selectUniversityStagePlaceholder: string;
  universityStageHelper: string;
  stageOptions: {
    'Stage 1': string;
    'Stage 2': string;
    'Stage 3': string;
    'Stage 4': string;
  };
  loginSubmitBtn: string;
  registerSubmitBtn: string;
  noAccountPrompt: string;
  haveAccountPrompt: string;
  loginSuccessToast: (name: string) => string;
  registerSuccessToast: (name: string) => string;
  loginFieldsRequiredError: string;
  registerFieldsRequiredError: string;
  usernameFormatError: string;
  accountPasswordLengthError: string;
  phoneNumberOptional: string;
  roomNumberOptional: string;
  logOutAccountBtn: string;
  logOutDesc: string;
  localPreviewModeNotice: string;
  clerkNotConfiguredNotice: string;
  myAccountTitle: string;
  usernameReadOnlyLabel: string;
  usernameCannotBeChangedHint: string;
  switchAccountBtn: string;
  switchAccountDesc: string;
  switchedAccountToast: string;
  myGroupsTitle: string;
  noGroupsJoinedYet: string;
  membersCountShort: (n: number) => string;
  leaveThisGroupBtn: string;
  leaveThisGroupDesc: string;
  confirmLeaveGroupBtn: string;
  cancelActionBtn: string;
  leftGroupSuccessToast: (name: string) => string;
  removeMemberBtn: string;
  confirmRemoveMemberDesc: (name: string) => string;
  confirmRemoveBtn: string;
  memberRemovedToast: (name: string) => string;
  manageMembersSection: string;
  coAdminManageMembersDesc: string;
  transferOwnershipSection: string;
  transferOwnershipDesc: string;
  selectNewOwnerPlaceholder: string;
  transferOwnershipBtn: string;
  confirmTransferOwnershipDesc: (name: string) => string;
  confirmTransferBtn: string;
  ownershipTransferredToast: (name: string) => string;
  editExpenseTitle: string;
  updateExpenseBtn: string;
  purchaserLabel: string;
  purchaserShort: (name: string) => string;
  payersShort: (summary: string) => string;
  multiSourceTab: string;
  multipleMembersSplitBtn: string;
  personalAllocationsLabel: string;
  fillRestBtn: string;
  maxFundBtn: string;
  allocatedSummary: (allocated: string, total: string) => string;
  allocationMatchedLabel: string;
  allocationRemainingLabel: (amt: string) => string;
  allocationOverLabel: (amt: string) => string;
  deleteExpenseBtn: string;
  confirmDeleteExpenseDesc: (desc: string) => string;
  confirmDeleteBtn: string;
  expenseDeletedToast: (desc: string) => string;
  expenseUpdatedToast: (desc: string) => string;

  // Task 5: Loan Repayment Confirmation, Date Validation & Backdated Labels
  submitRepayment: string;
  repaymentStatusLabels: {
    pending: string;
    confirmed: string;
    rejected: string;
  };
  confirmBtn: string;
  rejectBtn: string;
  confirmedPaidLabel: string;
  pendingTotalLabel: string;
  availableToRepayLabel: (amt: string) => string;
  repaymentHistoryTitle: string;
  noRepaymentAttempts: string;
  pendingApprovalByLender: (lenderName: string) => string;
  awaitingYourConfirmation: string;
  repaymentDateLabel: string;
  futureDateNotAllowedError: string;
  backdatedLabel: string;

  // Task 6: Group Fund Adjustments & Money Returns
  addMoneyToFund: string;
  deductMoneyFromFund: string;
  returnMoneyFromFund: string;
  addMoneyShort: string;
  deductShort: string;
  returnShort: string;
  adjustmentReasonLabel: string;
  adjustmentReasonPlaceholderAdd: string;
  adjustmentReasonPlaceholderDeduct: string;
  adjustmentReasonPlaceholderReturn: string;
  recipientLabel: string;
  selectRecipientPlaceholder: string;
  availableBalanceLabel: (amt: string) => string;
  fundAdjustmentDateLabel: string;
  fundHistoryTitle: string;
  fundHistoryFilterAll: string;
  fundHistoryFilterAdded: string;
  fundHistoryFilterDeducted: string;
  fundHistoryFilterReturned: string;
  fundAddedBadge: string;
  fundMemberAddedBadge: string;
  fundDeductedBadge: string;
  fundReturnedBadge: string;
  addedByLabel: (name: string) => string;
  deductedByLabel: (name: string) => string;
  authorizedByLabel: (name: string) => string;
  returnedToLabel: (name: string) => string;
  reasonPrefix: (reason: string) => string;
  insufficientFundError: (available: string) => string;
  reasonRequiredError: string;
  confirmAddMoneyBtn: string;
  confirmDeductMoneyBtn: string;
  confirmReturnMoneyBtn: string;
  balanceAfterPreview: (current: string, delta: string, after: string) => string;
  fundReturnsShort: string;
  adjustedFundNetHint: (added: string, out: string) => string;

  // Task 7: Account Expiry
  accountExpiresLabel: string;
  accountExpiresHelper: string;
  accountExpiredError: string;
  stageRemainingYearsHint: (expiryLabel: string) => string;

  // Task 8: Validation & Groups overview localization
  expenseAmountRequiredError: string;
  expenseDescriptionRequiredError: string;
  expenseParticipantRequiredError: string;
  expensePayerRequiredError: string;
  expenseFundAllocInvalidError: string;
  expenseMemberAllocInvalidError: (name: string) => string;
  expenseAllocationMismatchError: (allocated: string, total: string, currency: string) => string;
  repaymentAmountInvalidError: string;
  repaymentExceedsBalanceError: (available: string, currency: string) => string;
  loanSamePersonError: string;
  loanAmountInvalidError: string;
  loanDescriptionRequiredError: string;
  welcomeBackShort: string;
  yourBalanceLabel: string;
  groupFundLeftLabel: string;
  analyticsLabel: string;
  sixDigitPinLabel: string;
  myDormGroupsTitle: string;
  archivedBadge: string;
  totalSpendLabel: string;
  switchToGroup: (name: string) => string;
  copyGroupCodeTitle: string;
  copiedCodeToast: (code: string) => string;
  sharedDormRoomFallback: string;
  roomCreatedCodeToast: (name: string, code: string) => string;
  joinedGroupSuccessToast: string;
  createNewRoomTitle: string;
  becomeMainAdminHint: string;
  joinExistingRoomTitle: string;
  enterCodePasswordHint: string;
  roomSplitCodeLabel: string;
  expectedContribPerMember: (currency: string) => string;
  verifyAndEnterGroup: string;
  yourRoomProfileLabel: string;
  roommateCountSummary: (room: string, count: number, currency: string) => string;
  enterGroupLabel: (name: string) => string;
  switchedActiveGroupToast: (name: string) => string;
  ledgerLabel: string;

  // Task 9: Advanced Fund Customization & Member Fund Management
  groupFundsSectionTitle: string;
  primaryFundBadge: string;
  additionalFundBadge: string;
  newFundBtn: string;
  customizeFundBtn: string;
  customizeFundModalTitle: string;
  createAdditionalFundTitle: string;
  fundNameLabel: string;
  fundNamePlaceholder: string;
  fundDescriptionLabel: string;
  fundDescriptionPlaceholder: string;
  contributionModeLabel: string;
  modeEqualLabel: string;
  modeCustomLabel: string;
  modeFlexibleLabel: string;
  defaultTargetPerMemberLabel: (currency: string) => string;
  customMemberTargetsLabel: string;
  customizationReasonLabel: string;
  customizationReasonPlaceholder: string;
  saveFundSettingsBtn: string;
  initialDepositLabel: (currency: string) => string;
  initialDepositReasonLabel: string;
  createFundSubmitBtn: string;
  fundNameRequiredError: string;
  fundNameDuplicateError: string;
  memberTargetBadge: (amt: string) => string;
  flexibleTargetLabel: string;
  fundAvailableShort: (amt: string) => string;
  selectFundLabel: string;
  payFromWhichFundLabel: string;
  manageMemberBtn: string;
  manageMemberFundTitle: string;
  managingMemberBanner: (name: string) => string;
  actingAdminBanner: (name: string) => string;
  memberActionAddLabel: string;
  memberActionDeductLabel: string;
  memberActionSetTargetLabel: string;
  memberCurrentContribLabel: (amt: string) => string;
  memberTargetAmountLabel: (currency: string) => string;
  memberManageReasonPlaceholder: string;
  confirmMemberAddBtn: string;
  confirmMemberDeductBtn: string;
  confirmMemberTargetBtn: string;
  fundHistoryFilterCustomized: string;
  fundCustomizedBadge: string;
  memberDeductBadge: string;
  memberFundAffectedLabel: (name: string) => string;
  customizedByLabel: (name: string) => string;

  // Button Loading Feedback
  signingInLabel: string;
  creatingAccountLabel: string;
  creatingLabel: string;
  joiningLabel: string;
  savingLabel: string;
  processingLabel: string;
  signingOutLabel: string;

  // Departed Member Write-Offs & Written-Off Loans
  writtenOffBadge: string;
  writtenOffAgreement: string;
  writtenOffAmountLabel: (amt: string) => string;
  totalWrittenOffLabel: (amt: string) => string;
  departedWriteOffsTitle: string;
  uncollectibleDebtLabel: string;
  forfeitedCreditLabel: string;
  loanWrittenOffLabel: string;
  departedLedgerCleanLabel: string;
  formerMemberLabel: string;
  departedExpenseLockedHint: string;
}

export const en: Translations = {
  appName: 'RoomSplit',
  appSubtitle: 'Manage shared money with your roommates.',
  languageName: 'English',
  switchToLang: 'کوردی',
  languageLabel: 'Language',
  english: 'English',
  kurdish: 'کوردی',
  arabic: 'العربية',

  firstTimeSetup: 'First-Time Setup',
  stepOneOfOne: 'Step 1 of 1',
  createYourAccount: 'Create Your Account',
  createAccountDesc: 'Enter your details once. You will use this account to create a room or join someone else’s room.',
  yourFullName: 'Your Full Name *',
  fullNamePlaceholder: 'e.g. Abdullah Iman',
  phoneNumber: 'Phone Number *',
  roomNumber: 'Room Number *',
  roomPlaceholder: 'e.g. Room 65',
  createAccountContinue: 'Create Account & Continue',
  accountFieldsError: 'Please provide your full name, phone number, and room number.',
  welcomeAccountReady: (name) => `Welcome, ${name}! Your account is ready.`,
  edit: 'Edit',
  joinAGroup: 'JOIN A GROUP',
  joinGroupHint: (name) => `Join as ${name} using room code & password`,
  createAGroup: 'CREATE A GROUP',
  createGroupHint: 'Set up a new room as Main Admin',
  savedRoomsOnDevice: 'Saved Rooms on this device',
  roomCount: (n) => `${n} ${n === 1 ? 'room' : 'rooms'}`,
  codeLabel: 'Code',
  enter: 'Enter',
  roomAccess: 'Room Access',
  joinAGroupTitle: 'Join a Group',
  joiningAs: 'Joining as',
  verified: 'Verified',
  groupCode: 'Group Code *',
  groupCodeHint: 'Enter the room code shared by your group admin.',
  groupPassword: 'Group Password',
  enterGroupPassword: 'Enter group password',
  joinRoomEnter: 'Join Room & Enter',
  newRoom: 'New Room',
  createAGroupTitle: 'Create a Group',
  mainAdminCreator: 'Main Admin (Creator)',
  adminBadge: 'ADMIN',
  coAdminBadge: 'CO-ADMIN',
  memberRoleLabel: 'Member',
  groupName: 'Group Name *',
  groupNamePlaceholder: 'e.g. Room 3, Room 65',
  passwordForRoommates: 'Password for roommates to join',
  currency: 'Currency',
  currencyIQD: 'IQD (Iraqi Dinar)',
  currencyUSD: 'USD ($)',
  currencyEUR: 'EUR (€)',
  createGroupNote: 'After creating the group, you can add your fund inside and share the room code so members can join.',
  createGroupOpen: 'Create Group & Open Dashboard',
  studentAccount: 'Student Account',
  yourAccountProfile: 'Your Account Profile',
  signOut: 'Sign Out',
  saveChanges: 'Save Changes',
  accountUpdated: 'Account profile updated!',
  signedOut: 'Account signed out.',
  enterRoomCodeError: 'Please enter a room code (e.g. RS-6582).',
  createAccountFirstError: 'Please create your account first.',
  enterGroupNameError: 'Please enter a group name.',
  setGroupPasswordError: 'Please set a group password for roommates.',

  tabOverview: 'Overview',
  tabExpenses: 'Expenses',
  tabFund: 'Fund',
  tabLoans: 'Loans',
  tabSettle: 'Settle',
  switchDormRoom: 'Switch Dorm Room',
  returnToHome: 'Return to Home',
  recordTransaction: 'Record Transaction',
  addSharedExpense: 'Add Shared Expense',
  roomBadge: 'Room',
  equalSplitDesc: 'Equal split or custom roommates list',
  addToGroupFund: 'Add to Group Fund',
  adminOrCoAdminBadge: 'Admin',
  verifyCashDesc: 'Add fund received from yourself or roommates',
  recordPersonalLoan: 'Record Personal Loan',
  oneOnOneBadge: '1-on-1',
  privateLoanDesc: 'Private peer borrowing, isolated from dorm expenses',
  settleUpBalances: 'Settle Up Balances',
  settleDesc: 'Calculate who owes whom with minimal peer transfers',

  active: 'Active',
  roomCodePrefix: 'Room Code',
  yourRole: 'Your Role',
  mainAdminLabel: 'Main Admin',
  coAdminLabel: 'Co-Admin',
  roommateMemberLabel: 'Roommate (Member)',
  remainingGroupBalance: 'Remaining Group Balance',
  liveBalance: 'Live Balance',
  collectedMinusSpent: 'Total Collected − Spent from Group Fund',
  collected: 'Collected',
  totalSpent: 'Total Spent',
  addExpense: 'Add Expense',
  recentPurchases: 'Recent Purchases',
  viewAll: (n) => `View all (${n})`,
  noPurchasesYet: 'No purchases recorded yet. Tap "Add Expense" above to log items.',
  purchasedBy: 'Purchased by',
  groupFundSource: 'Group Fund',
  personalPaidSource: 'Personal Paid',
  groupMembers: 'Group Members',
  shareCodeToJoin: (code) => `Share code ${code} to join`,
  youBadge: 'YOU',
  given: 'Given',
  recordFund: 'Record Fund',
  adminAuthorityOnly: 'Admin Authority',
  recordMoneyReceived: 'Record Money Received',
  recordingFundAs: (name, role) => `Recording as ${name} (${role}). Only Admin or Co-Admin can add funds.`,
  selectRoommateGaveMoney: 'Select Roommate who gave the money:',
  amountGivenBy: (name) => `Amount Given by ${name}`,
  notes: 'Notes',
  confirmAddToFund: 'Confirm & Add to Group Fund',

  quickEntry: 'Quick Entry',
  whatDidYouBuy: 'What did you buy? (Description) *',
  whatBoughtPlaceholder: 'e.g. Oil, rice, drinking water...',
  howMuchCost: 'How much did it cost?',
  purchasedByLabel: 'Purchased by *',
  dateLabel: 'Date',
  paidUsingGroupMoney: 'Paid using group money',
  subtractFromFund: (bal) => `Subtract from group fund (Balance: ${bal})`,
  saveExpense: 'Save Expense',

  sharedSpend: 'Shared Spend',
  activeCycle: 'Active Cycle',
  splitAcrossMembers: (n) => `Split across ${n} ${n === 1 ? 'roommate' : 'roommates'}`,
  youPaid: 'You Paid',
  yourShare: 'Your Share',
  netPoolDue: 'Net Pool Due',
  sharedLedger: 'Shared Ledger',
  itemsInRoom: (n, room) => `${n} items · ${room}`,
  noSharedExpensesYet: 'No shared expenses recorded yet',
  tapAddExpenseHint: (room) => `Tap "Add Expense" to log shared items for ${room}.`,
  sharedTag: 'Shared',
  paidBy: (name) => `Paid by ${name}`,
  splitWaysPerEa: (n, amt) => `Split ${n} ways · ${amt}/ea`,
  newSharedExpense: 'New Shared Expense',
  totalSpentAmount: 'Total Spent Amount',
  perPersonSummary: (amt, n) => `${amt} / person (${n} roommates)`,
  descriptionLabel: 'Description *',
  descriptionPlaceholder: 'e.g. Rice, tomatoes, dorm Wi-Fi...',
  paymentSourceLabel: 'Payment Source *',
  fundRemainingShort: (amt) => `Fund: ${amt}`,
  groupFundTab: 'Group Fund',
  personalTab: 'Personal',
  bothMixTab: 'Both (Mix)',
  whoPaidPersonally: 'Who paid personally?',
  fromGroupFund: 'From Group Fund:',
  personalOutOfPocket: 'Personal Out-of-Pocket:',
  payerForRemainder: 'Payer for the remainder:',
  splitAmong: 'Split Among',
  allCount: (n) => `All (${n})`,
  custom: 'Custom',
  excluded: 'Excluded',
  sharePrefix: (amt) => `Share: ${amt}`,
  mixedPay: 'Mixed Pay',
  backSuffix: (amt) => `+${amt} back`,
  dueSuffix: (amt) => `-${amt} due`,

  totalCollected: 'Total Collected',
  fromMembersCount: (n) => `From ${n} ${n === 1 ? 'member' : 'members'}`,
  remainingFund: 'Remaining Fund',
  spentFromFund: (amt) => `Spent: ${amt} from fund`,
  authorizedAddFund: 'You can add funds for yourself or any member',
  viewOnlyFund: 'View only (Admin & Co-Admin manage funds)',
  addFund: 'Add Fund',
  membersFundSummary: 'Members Fund Summary',
  lastAddedBy: (name) => `Last added by ${name}`,
  totalGiven: 'Total Given',
  addShort: 'Add',
  fundGivenHistory: 'Fund Given History',
  entriesCount: (n) => `${n} ${n === 1 ? 'entry' : 'entries'}`,
  noFundsAddedYet: 'No funds have been added yet.',
  tapAddFundHint: 'Tap "Add Fund" above to add from your side or a member.',
  givenByName: (name) => `Given by ${name}`,
  addedByName: (name) => `Added by ${name}`,
  whoGaveMoney: 'Who gave this money?',
  noteOptional: 'Note (Optional)',
  noteCashPlaceholder: 'e.g. Cash handed in room',

  lentOut: 'Lent Out',
  youOwe: 'You Owe',
  owedToYou: 'Owed to you',
  privateOneOnOneDebt: 'Private 1-on-1 debt',
  returnedProgress: (repaid, orig) => `${repaid} / ${orig} returned`,
  paidBackProgress: (repaid, orig) => `${repaid} / ${orig} paid back`,
  yourNetLoanPosition: 'Your Net Loan Position',
  netOwedToYou: 'Net owed to you across 1-on-1 loans',
  netYouOwe: 'Net amount you owe across 1-on-1 loans',
  allPersonalLoansBalanced: 'All personal loans balanced',
  newLoan: 'New Loan',
  netOneOnOneBalances: 'Net 1-on-1 Loan Balances',
  activeDebtLabel: (amt) => `Active Debt: ${amt}`,
  owesWord: 'owes',
  loanContracts: (n) => `Loan Contracts (${n} active)`,
  filterAll: 'All',
  filterActive: 'Active',
  filterSettled: 'Settled',
  noPersonalLoans: 'No personal loans recorded',
  noFilteredLoans: (f) => `No ${f} loans`,
  tapNewLoanHint: 'Tap "New Loan" to track private peer agreements outside room splits.',
  settledAgreement: 'Settled Agreement',
  activeAgreement: 'Active Agreement',
  settled100: '100% Settled',
  pctPaid: (pct) => `${pct}% Paid`,
  remaining: 'Remaining',
  original: 'Original',
  returnedWord: 'returned',
  leftWord: 'left',
  recordRepayment: 'Record Repayment',
  loanAuditLedger: 'Loan Audit Ledger',
  repaidTotalLabel: (amt) => `Repaid Total: ${amt}`,
  noLoanTransactions: 'No loan transactions recorded yet.',
  loanAgreementTitle: 'Loan Agreement',
  fullRepaymentTitle: 'Full Repayment',
  partialRepaymentTitle: 'Partial Repayment',
  borrowedFrom: (b, l, desc) => `${b} borrowed from ${l} · ${desc}`,
  returnedTo: (b, l, note) => `${b} returned to ${l}${note ? ` · ${note}` : ''}`,
  originalLabel: (amt) => `Original: ${amt}`,
  leftLabel: (amt) => `Left: ${amt}`,
  repaymentAmount: 'Repayment Amount',
  debtLeftPreview: (debt, ret, left) => `Debt: ${debt} − Return: ${ret} = Left: ${left}`,
  confirmRepayment: 'Confirm Repayment',
  oneOnOneContract: '1-on-1 Contract',
  recordNewLoan: 'Record New Loan',
  borrower: 'Borrower',
  lender: 'Lender',
  amountLabel: 'Amount',
  reasonItem: 'Reason / Item *',
  reasonPlaceholder: 'e.g. Textbook printing',
  savePrivateLoan: 'Save Private Loan',

  contributionsShort: 'Fund',
  expensesShort: 'Expenses',
  fundLeftShort: 'Fund Left',
  whoOwesWhom: 'Who Owes Whom',
  totalDue: (amt) => `Total Due: ${amt}`,
  allRoommatesSettled: 'All Roommates Settled!',
  nobodyOwesRoom: 'Nobody currently owes money for shared group expenses.',
  paysWord: 'pays',
  directPeerSettlement: 'Direct peer settlement',
  markPaid: 'Mark Paid',
  detailedMemberLedger: 'Detailed Member Ledger',
  ledgerFormulaHint: 'Contrib + Personal - Fair Share',
  shouldReceive: 'Should Receive',
  owesRoom: 'Owes Room',
  balanced: 'Balanced',
  contribShort: 'Contrib',
  personalShort: 'Personal',
  fairShareShort: 'Fair Share',
  balanceShort: 'Balance',
  reportsAuditTrail: 'Reports & Audit Trail',
  permanentHistory: 'Permanent History',
  filterFund: 'Fund',
  filterLoans: 'Loans',
  filterRepayments: 'Repayments',
  noAuditRecords: 'No audit records matching this filter.',
  recordedWord: 'Recorded',

  memberSettings: 'Member Settings',
  profileGroupAdmin: 'Profile & Group Admin',
  testIdentitySwitcher: 'Test Identity Switcher',
  roleSimulation: 'Role Simulation',
  roleSimDesc: 'Switch between roommates to verify that only admins can update settings and confirm funds:',
  personalProfile: 'Personal Profile',
  noEmailRequired: 'No email required',
  updateProfile: 'Update Profile',
  groupAdminControls: 'Group Admin Controls',
  adminLocked: 'Admin Locked',
  onlyMainAdminDesc: (adminName) =>
    `Only the Main Admin (${adminName}) can change group details, manage passwords, or appoint co-admins.`,
  descriptionDormHall: 'Description / Dorm Hall',
  targetContrib: 'Target Contrib',
  memberRolesSection: 'Member Roles (Co-Admin / Member):',
  noOtherMembersJoined: (code) =>
    `No other roommates have joined yet. Share your room code (${code}) so members can join.`,
  makeMember: 'Make Member',
  makeCoAdmin: 'Make Co-Admin',
  saveGroupSettings: 'Save Group Settings',
  dataAndStorage: 'Data & Storage',
  resetRoomSplitData: 'Reset RoomSplit Data',
  clearsLocalStorage: 'Clears local storage on this device',

  settlementRecordedToast: (amt, from, to) => `✅ Recorded ${amt} settlement from ${from} to ${to}!`,
  profileUpdatedToast: '✅ Profile information updated successfully!',
  onlyMainAdminSettingsToast: '⚠️ Only the Main Admin can update group settings.',
  groupSettingsUpdatedToast: '✅ Group details and settings updated!',
  switchedIdentityToast: (name, role) => `Switched active identity to ${name} (${role})`,
  nowMemberToast: (name) => `${name} is now a regular Member.`,
  appointedCoAdminToast: (name) => `Appointed ${name} as Co-Admin!`,
  resetDataToast: 'Reset all local storage data',
  auditTypeLabels: {
    shared_expense: 'shared expense',
    contribution: 'fund',
    fund_adjustment: 'fund adjustment',
    personal_loan: 'personal loan',
    loan_repayment: 'loan repayment',
    settlement: 'settlement',
    member_joined: 'member',
  },

  requestFundApproval: 'Request Fund Approval',
  approvalRequiredBadge: 'Approval',
  requestFundDesc: 'Submit money you gave for admin approval',
  requestFundBtn: 'Request Fund',
  editRequestBtn: 'Edit',
  cancelRequestBtn: 'Cancel',
  pendingFundRequests: 'Pending Fund Requests',
  yourFundRequests: 'Your Fund Requests',
  pendingApprovalBadge: 'Pending Approval',
  approvedBadge: 'Approved',
  declinedBadge: 'Declined',
  approveBtn: 'Approve',
  declineBtn: 'Decline',
  reviewedBy: (name) => `Reviewed by ${name}`,
  requestFundInfoBanner:
    'Members cannot add directly to the fund. Submit your amount below — it enters the group fund once an Admin or Co-Admin approves it.',
  pendingRequestsBanner: (n) =>
    `${n} pending fund ${n === 1 ? 'request' : 'requests'} awaiting approval`,
  submitFundRequest: 'Submit for Admin Approval',
  updateFundRequest: 'Update Pending Request',
  editFundRequestTitle: 'Edit Fund Request',
  amountYouGave: 'Amount You Gave',
  iLentMoney: 'I Lent Money',
  iBorrowedMoney: 'I Borrowed Money',
  loanDirectionLabel: 'Your Role in Loan',
  memberPermissionsTitle: 'Your Role & Access',
  memberAccessDesc:
    'You can log shared expenses, submit fund requests for admin approval, and manage your own 1-on-1 loans.',
  adminAccessDesc:
    'Full Main Admin control: manage room settings, appoint co-admins, add funds directly, and approve member requests.',
  coAdminAccessDesc:
    'Co-Admin access: add funds directly, approve member fund requests, and manage settlements.',
  leaveRoomBtn: 'Back to Rooms List',
  newGroupPasswordPlaceholder: 'Leave blank to keep current',
  passwordLengthError: (min) => `Password must be at least ${min} characters long.`,
  rateLimitedError: (seconds) => `Too many failed attempts. Please wait ${seconds}s before trying again.`,
  invalidAmountError: 'Please enter a valid positive amount.',
  unauthorizedActionError: 'Permission denied or session expired.',
  supabaseNotConfiguredError:
    'Supabase is not configured. Set VITE_SUPABASE_URL and VITE_SUPABASE_ANON_KEY in your environment.',

  loginTab: 'Login',
  registerTab: 'Register',
  loginTitle: 'Welcome Back',
  loginDesc: 'Sign in with your username and password to access your rooms on this device.',
  registerTitle: 'Create Your Account',
  registerDesc: 'Register once with your student details to create or join roommate groups.',
  fullNameLabel: 'Full Name *',
  enterFullNamePlaceholder: 'Enter your full name',
  fullNameHelper: 'Your display name shown to roommates (does not need to be unique).',
  usernameLabel: 'Username *',
  chooseUsernamePlaceholder: 'Choose a username',
  enterUsernamePlaceholder: 'Enter your username',
  usernameHelper: 'Unique username (3–30 chars: letters, numbers, . _ -). Case-insensitive.',
  passwordLabel: 'Password *',
  createPasswordPlaceholder: 'Create a password',
  enterPasswordPlaceholder: 'Enter your password',
  accountPasswordHelper: 'At least 6 characters. Secured with Supabase Authentication.',
  universityStageLabel: 'University Stage *',
  selectUniversityStagePlaceholder: 'Select your stage',
  universityStageHelper: 'Choose your current university study stage.',
  stageOptions: {
    'Stage 1': 'Stage 1',
    'Stage 2': 'Stage 2',
    'Stage 3': 'Stage 3',
    'Stage 4': 'Stage 4',
  },
  loginSubmitBtn: 'Log In',
  registerSubmitBtn: 'Create Account',
  noAccountPrompt: 'Don’t have an account?',
  haveAccountPrompt: 'Already have an account?',
  loginSuccessToast: (name) => `Welcome back, ${name}!`,
  registerSuccessToast: (name) => `Account created! Welcome, ${name}.`,
  loginFieldsRequiredError: 'Please enter both your username and password.',
  registerFieldsRequiredError: 'Please fill in your full name, username, password, and university stage.',
  usernameFormatError: 'Username must be 3–30 characters (letters, numbers, dots, underscores, hyphens).',
  accountPasswordLengthError: 'Password must be at least 6 characters long.',
  phoneNumberOptional: 'Phone Number (Optional)',
  roomNumberOptional: 'Room Number (Optional)',
  logOutAccountBtn: 'Log Out',
  logOutDesc: 'Signs out only on this device. Your account and groups remain saved.',
  localPreviewModeNotice:
    'Local preview mode active (Supabase env vars not configured yet). You can log in or register on this device.',
  clerkNotConfiguredNotice:
    'Clerk authentication is not configured yet. Add VITE_CLERK_PUBLISHABLE_KEY to your environment settings.',
  myAccountTitle: 'My Account',
  usernameReadOnlyLabel: 'Username',
  usernameCannotBeChangedHint: 'Username cannot be changed.',
  switchAccountBtn: 'Switch Account',
  switchAccountDesc:
    'Sign out on this device and log in with another account. Accounts and group memberships stay saved.',
  switchedAccountToast: 'Signed out. You can now log in with another account.',
  myGroupsTitle: 'My Groups',
  noGroupsJoinedYet: 'You have not joined any groups yet. Join or create a group above.',
  membersCountShort: (n) => `${n} ${n === 1 ? 'member' : 'members'}`,
  leaveThisGroupBtn: 'Leave This Group',
  leaveThisGroupDesc:
    'Leave only this group. Your account and any other joined groups remain untouched.',
  confirmLeaveGroupBtn: 'Confirm Leave',
  cancelActionBtn: 'Cancel',
  leftGroupSuccessToast: (name) => `You left ${name}. Your other groups are unchanged.`,
  removeMemberBtn: 'Remove',
  confirmRemoveMemberDesc: (name) =>
    `Remove ${name} from this group? They will lose access to this group immediately, while their personal account, other groups, and financial records remain intact.`,
  confirmRemoveBtn: 'Confirm Remove',
  memberRemovedToast: (name) => `${name} was removed from this group.`,
  manageMembersSection: 'Manage Members',
  coAdminManageMembersDesc:
    'Co-Admins can remove ordinary members. Main Admin and other Co-Admins cannot be removed.',
  transferOwnershipSection: 'Transfer Main Ownership',
  transferOwnershipDesc:
    'Transfer Main Admin ownership to another group member. After transferring, you will become an ordinary Member.',
  selectNewOwnerPlaceholder: 'Select new Main Admin',
  transferOwnershipBtn: 'Transfer Ownership',
  confirmTransferOwnershipDesc: (name) =>
    `Transfer Main Admin ownership to ${name}? ${name} will become Main Admin, and you will become an ordinary Member.`,
  confirmTransferBtn: 'Confirm Transfer',
  ownershipTransferredToast: (name) => `Main Admin ownership transferred to ${name}.`,
  editExpenseTitle: 'Edit Shared Expense',
  updateExpenseBtn: 'Update Expense',
  purchaserLabel: 'Purchaser (Who bought the item) *',
  purchaserShort: (name) => `Bought by ${name}`,
  payersShort: (summary) => `Paid: ${summary}`,
  multiSourceTab: 'Multi-Source',
  multipleMembersSplitBtn: 'Split across multiple members / sources',
  personalAllocationsLabel: 'Personal Member Payments',
  fillRestBtn: 'Fill rest',
  maxFundBtn: 'Max',
  allocatedSummary: (allocated, total) => `Allocated ${allocated} / ${total}`,
  allocationMatchedLabel: 'Matches total',
  allocationRemainingLabel: (amt) => `Remaining: ${amt}`,
  allocationOverLabel: (amt) => `Over by: ${amt}`,
  deleteExpenseBtn: 'Delete',
  confirmDeleteExpenseDesc: (desc) =>
    `Delete "${desc}"? Group fund and member balances will recalculate automatically.`,
  confirmDeleteBtn: 'Confirm Delete',
  expenseDeletedToast: (desc) => `Deleted "${desc}" and updated balances.`,
  expenseUpdatedToast: (desc) => `Updated "${desc}"!`,

  submitRepayment: 'Submit Repayment',
  repaymentStatusLabels: {
    pending: 'Pending',
    confirmed: 'Confirmed',
    rejected: 'Rejected',
  },
  confirmBtn: 'Confirm',
  rejectBtn: 'Reject',
  confirmedPaidLabel: 'Confirmed Paid',
  pendingTotalLabel: 'Pending',
  availableToRepayLabel: (amt) => `Available to submit: ${amt}`,
  repaymentHistoryTitle: 'Repayment Attempts',
  noRepaymentAttempts: 'No repayments submitted yet.',
  pendingApprovalByLender: (lenderName) =>
    `Full remaining balance is awaiting confirmation from ${lenderName}.`,
  awaitingYourConfirmation: 'Awaiting your confirmation',
  repaymentDateLabel: 'Repayment Date',
  futureDateNotAllowedError: 'Future dates are not allowed. Please select today or a past date.',
  backdatedLabel: 'Backdated',

  addMoneyToFund: 'Add Money to Fund',
  deductMoneyFromFund: 'Deduct Money from Fund',
  returnMoneyFromFund: 'Return Money from Fund',
  addMoneyShort: 'Add Money',
  deductShort: 'Deduct',
  returnShort: 'Return',
  adjustmentReasonLabel: 'Reason *',
  adjustmentReasonPlaceholderAdd: 'e.g. Room reserve top-up, electricity refund',
  adjustmentReasonPlaceholderDeduct: 'e.g. Emergency repair fee, bank charge',
  adjustmentReasonPlaceholderReturn: 'e.g. Surplus cash return to roommate',
  recipientLabel: 'Recipient Member *',
  selectRecipientPlaceholder: 'Select recipient',
  availableBalanceLabel: (amt) => `Available Fund Balance: ${amt}`,
  fundAdjustmentDateLabel: 'Transaction Date',
  fundHistoryTitle: 'Fund History',
  fundHistoryFilterAll: 'All',
  fundHistoryFilterAdded: 'Added',
  fundHistoryFilterDeducted: 'Deducted',
  fundHistoryFilterReturned: 'Returned',
  fundAddedBadge: 'Money Added',
  fundMemberAddedBadge: 'Member Fund',
  fundDeductedBadge: 'Money Deducted',
  fundReturnedBadge: 'Money Returned',
  addedByLabel: (name) => `Added by ${name}`,
  deductedByLabel: (name) => `Deducted by ${name}`,
  authorizedByLabel: (name) => `Authorized by ${name}`,
  returnedToLabel: (name) => `To ${name}`,
  reasonPrefix: (reason) => `Reason: ${reason}`,
  insufficientFundError: (available) =>
    `Amount exceeds available fund balance (${available}).`,
  reasonRequiredError: 'Please enter a clear reason for this transaction.',
  confirmAddMoneyBtn: 'Add to Fund Balance',
  confirmDeductMoneyBtn: 'Deduct from Fund',
  confirmReturnMoneyBtn: 'Return Money from Fund',
  balanceAfterPreview: (current, delta, after) => `${current} ${delta} = ${after}`,
  fundReturnsShort: 'Returned',
  adjustedFundNetHint: (added, out) => `Added: +${added} · Out: -${out}`,

  accountExpiresLabel: 'Account Expires',
  accountExpiresHelper:
    'Set permanently at registration (July 31 of your final academic year). Updating stage does not extend expiry.',
  accountExpiredError:
    'This university account has expired and can no longer access RoomSplit.',
  stageRemainingYearsHint: (expiryLabel) => `Permanent account expiry: ${expiryLabel}`,

  expenseAmountRequiredError: 'Please enter a valid expense amount.',
  expenseDescriptionRequiredError: 'Please enter what the expense was for.',
  expenseParticipantRequiredError: 'Please select at least one roommate sharing this expense.',
  expensePayerRequiredError: 'Please select who paid for this expense.',
  expenseFundAllocInvalidError: 'Group fund allocation cannot be negative or invalid.',
  expenseMemberAllocInvalidError: (name) =>
    `Invalid payment amount for ${name}. Negative values are not allowed.`,
  expenseAllocationMismatchError: (allocated, total, currency) =>
    `Allocated total (${allocated} ${currency}) must exactly equal ${total} ${currency}.`,
  repaymentAmountInvalidError: 'Please enter a valid repayment amount.',
  repaymentExceedsBalanceError: (available, currency) =>
    `Amount exceeds available outstanding balance (${available} ${currency}).`,
  loanSamePersonError: 'Borrower and lender must be different roommates.',
  loanAmountInvalidError: 'Please enter a valid loan amount.',
  loanDescriptionRequiredError: 'Please enter a reason or description.',
  welcomeBackShort: 'Welcome back',
  yourBalanceLabel: 'Your Balance',
  groupFundLeftLabel: 'Group Fund Left',
  analyticsLabel: 'Analytics',
  sixDigitPinLabel: 'Room Code & Password',
  myDormGroupsTitle: 'My Dorm & Groups',
  archivedBadge: 'Archived',
  totalSpendLabel: 'Total Spend',
  switchToGroup: (name) => `Switch to ${name}`,
  copyGroupCodeTitle: 'Copy Group Code',
  copiedCodeToast: (code) => `Copied code ${code} to clipboard!`,
  sharedDormRoomFallback: 'Shared dorm room',
  roomCreatedCodeToast: (name, code) => `Room "${name}" created! Code: ${code}`,
  joinedGroupSuccessToast: 'Joined dorm group successfully!',
  createNewRoomTitle: 'Create New Room',
  becomeMainAdminHint: 'You will automatically become the Main Admin',
  joinExistingRoomTitle: 'Join Existing Room',
  enterCodePasswordHint: 'Enter the code and password from your roommate',
  roomSplitCodeLabel: 'Room Split Code *',
  expectedContribPerMember: (currency) => `Expected Contribution per Member (${currency})`,
  verifyAndEnterGroup: 'Verify & Enter Group',
  yourRoomProfileLabel: 'Your Room Profile',
  roommateCountSummary: (room, count, currency) =>
    `${room} · ${count} ${count === 1 ? 'Roommate' : 'Roommates'} · ${currency} Ledger`,
  enterGroupLabel: (name) => `Enter ${name}`,
  switchedActiveGroupToast: (name) => `Switched active context to ${name}`,
  ledgerLabel: 'Ledger',

  groupFundsSectionTitle: 'Group Funds',
  primaryFundBadge: 'Primary',
  additionalFundBadge: 'Additional',
  newFundBtn: 'New Fund',
  customizeFundBtn: 'Customize',
  customizeFundModalTitle: 'Customize Fund Settings',
  createAdditionalFundTitle: 'Create Additional Fund',
  fundNameLabel: 'Fund Name *',
  fundNamePlaceholder: 'e.g. Kitchen Fund, Internet & Bills',
  fundDescriptionLabel: 'Description (Optional)',
  fundDescriptionPlaceholder: 'What this fund is used for...',
  contributionModeLabel: 'Contribution Arrangement',
  modeEqualLabel: 'Equal',
  modeCustomLabel: 'Custom',
  modeFlexibleLabel: 'Flexible',
  defaultTargetPerMemberLabel: (currency) => `Expected per Member (${currency})`,
  customMemberTargetsLabel: 'Per-Member Contribution Targets',
  customizationReasonLabel: 'Reason / Note (Optional)',
  customizationReasonPlaceholder: 'e.g. Updated semester contribution target',
  saveFundSettingsBtn: 'Save Fund Settings',
  initialDepositLabel: (currency) => `Initial Deposit (${currency}) (Optional)`,
  initialDepositReasonLabel: 'Initial Deposit Reason',
  createFundSubmitBtn: 'Create Additional Fund',
  fundNameRequiredError: 'Please enter a valid fund name.',
  fundNameDuplicateError: 'A fund with this name already exists in this group.',
  memberTargetBadge: (amt) => `Target: ${amt}`,
  flexibleTargetLabel: 'Flexible (no fixed target)',
  fundAvailableShort: (amt) => `Available: ${amt}`,
  selectFundLabel: 'Fund',
  payFromWhichFundLabel: 'Pay from Fund',
  manageMemberBtn: 'Manage',
  manageMemberFundTitle: 'Manage Member Fund',
  managingMemberBanner: (name) => `Member Fund: ${name}`,
  actingAdminBanner: (name) => `Performed by Main Admin: ${name}`,
  memberActionAddLabel: 'Add',
  memberActionDeductLabel: 'Deduct',
  memberActionSetTargetLabel: 'Set Target',
  memberCurrentContribLabel: (amt) => `Contributed in this fund: ${amt}`,
  memberTargetAmountLabel: (currency) => `Expected Target (${currency})`,
  memberManageReasonPlaceholder: 'e.g. Monthly cash paid, correction, custom share...',
  confirmMemberAddBtn: 'Add to Member Fund',
  confirmMemberDeductBtn: 'Deduct from Member Fund',
  confirmMemberTargetBtn: 'Save Member Target',
  fundHistoryFilterCustomized: 'Customized',
  fundCustomizedBadge: 'Customized',
  memberDeductBadge: 'Member Deducted',
  memberFundAffectedLabel: (name) => `Member fund: ${name}`,
  customizedByLabel: (name) => `Updated by ${name}`,

  signingInLabel: 'Signing in...',
  creatingAccountLabel: 'Creating account...',
  creatingLabel: 'Creating...',
  joiningLabel: 'Joining...',
  savingLabel: 'Saving...',
  processingLabel: 'Processing...',
  signingOutLabel: 'Signing out...',

  writtenOffBadge: 'Written Off',
  writtenOffAgreement: 'Written Off (Departed)',
  writtenOffAmountLabel: (amt) => `Written off: ${amt}`,
  totalWrittenOffLabel: (amt) => `Written Off: ${amt}`,
  departedWriteOffsTitle: 'Departed Member Write-Offs',
  uncollectibleDebtLabel: 'Uncollectible Debt',
  forfeitedCreditLabel: 'Forfeited Credit',
  loanWrittenOffLabel: 'Loan Written Off',
  departedLedgerCleanLabel: 'Settled Cleanly',
  formerMemberLabel: 'Former Member',
  departedExpenseLockedHint:
    'This expense includes a former member. Only the description and date can be edited so remaining balances stay accurate.',
};

export const ckb: Translations = {
  appName: 'RoomSplit',
  appSubtitle: 'بەڕێوەبردنی خەرجی و پارەی هاوبەش لەگەڵ هاوژوورەکانت.',
  languageName: 'کوردی',
  switchToLang: 'English',
  languageLabel: 'زمان',
  english: 'English',
  kurdish: 'کوردی',
  arabic: 'العربية',

  firstTimeSetup: 'ڕێکخستنی سەرەتایی',
  stepOneOfOne: 'هەنگاوی ١ لە ١',
  createYourAccount: 'هەژمارەکەت دروست بکە',
  createAccountDesc: 'زانیارییەکانت یەکجار بنووسە. ئەم هەژمارە بۆ دروستکردنی گرووپ یان چوونە ناو گرووپێکی تر بەکاردەهێنیت.',
  yourFullName: 'ناوی تەواو *',
  fullNamePlaceholder: 'نموونە: عەبدوڵڵا ئیمان',
  phoneNumber: 'ژمارەی مۆبایل *',
  roomNumber: 'ژمارەی ژوور *',
  roomPlaceholder: 'نموونە: ژووری 65',
  createAccountContinue: 'دروستکردنی هەژمار و بەردەوامبوون',
  accountFieldsError: 'تکایە ناوی تەواو، ژمارەی مۆبایل و ژمارەی ژوور بنووسە.',
  welcomeAccountReady: (name) => `بەخێربێیت، ${name}! هەژمارەکەت ئامادەیە.`,
  edit: 'دەستکاری',
  joinAGroup: 'چوونە ناو گرووپ',
  joinGroupHint: (name) => `بە ناوی ${name} بچۆرە ناو گرووپ بە کۆد و وشەی نهێنی`,
  createAGroup: 'دروستکردنی گرووپ',
  createGroupHint: 'ژوورێکی نوێ دروست بکە وەک سەرپەرشتی سەرەکی',
  savedRoomsOnDevice: 'ژوورە پاشەکەوتکراوەکانی ئەم ئامێرە',
  roomCount: (n) => `${n} ژوور`,
  codeLabel: 'کۆد',
  enter: 'چوونەژوورەوە',
  roomAccess: 'چوونە ناو ژوور',
  joinAGroupTitle: 'چوونە ناو گرووپ',
  joiningAs: 'بەشداربوون وەک',
  verified: 'پەسەندکراو',
  groupCode: 'کۆدی گرووپ *',
  groupCodeHint: 'ئەو کۆدەی ژوور بنووسە کە سەرپەرشتی گرووپ پێی داویت.',
  groupPassword: 'وشەی نهێنیی گرووپ',
  enterGroupPassword: 'وشەی نهێنیی گرووپ بنووسە',
  joinRoomEnter: 'بەشداربوون و چوونەژوورەوە',
  newRoom: 'ژووری نوێ',
  createAGroupTitle: 'دروستکردنی گرووپی نوێ',
  mainAdminCreator: 'سەرپەرشتی سەرەکی (دروستکەر)',
  adminBadge: 'سەرپەرشت',
  coAdminBadge: 'هاوسەرپەرشت',
  memberRoleLabel: 'ئەندام',
  groupName: 'ناوی گرووپ *',
  groupNamePlaceholder: 'نموونە: ژووری ٣، ژووری 65',
  passwordForRoommates: 'وشەی نهێنی بۆ هاوژوورەکان',
  currency: 'دراو',
  currencyIQD: 'IQD (دیناری عێراقی)',
  currencyUSD: 'USD (دۆلار)',
  currencyEUR: 'EUR (یۆرۆ)',
  createGroupNote: 'دوای دروستکردنی گرووپ، دەتوانیت پارە بخەیتە سندووق و کۆدی ژوور هاوبەش بکەیت بۆ ئەندامەکان.',
  createGroupOpen: 'دروستکردنی گرووپ و کردنەوەی داشبۆرد',
  studentAccount: 'هەژماری خوێندکار',
  yourAccountProfile: 'پرۆفایلی هەژمارەکەت',
  signOut: 'چوونەدەرەوە',
  saveChanges: 'پاشەکەوتکردن',
  accountUpdated: 'زانیارییەکانی هەژمار نوێکرایەوە!',
  signedOut: 'لە هەژمار چوویتە دەرەوە.',
  enterRoomCodeError: 'تکایە کۆدی ژوور بنووسە (نموونە: RS-6582).',
  createAccountFirstError: 'تکایە سەرەتا هەژمارەکەت دروست بکە.',
  enterGroupNameError: 'تکایە ناوی گرووپ بنووسە.',
  setGroupPasswordError: 'تکایە وشەی نهێنی بۆ هاوژوورەکان دابنێ.',

  tabOverview: 'سەرەکی',
  tabExpenses: 'خەرجییەکان',
  tabFund: 'سندووق',
  tabLoans: 'قەرزەکان',
  tabSettle: 'یەکلاکردنەوە',
  switchDormRoom: 'گۆڕینی ژوور',
  returnToHome: 'گەڕانەوە بۆ سەرەتا',
  recordTransaction: 'تۆمارکردنی مامەڵە',
  addSharedExpense: 'زیادکردنی خەرجیی هاوبەش',
  roomBadge: 'ژوور',
  equalSplitDesc: 'دابەشکردنی یەکسان یان هەڵبژاردنی ئەندامەکان',
  addToGroupFund: 'زیادکردن بۆ سندووقی گرووپ',
  adminOrCoAdminBadge: 'سەرپەرشت',
  verifyCashDesc: 'تۆمارکردنی پارەی وەرگیراو لە خۆت یان هاوژوورەکان',
  recordPersonalLoan: 'تۆمارکردنی قەرزی کەسی',
  oneOnOneBadge: '١ بە ١',
  privateLoanDesc: 'قەرزی تایبەتی نێوان دوو کەس، جیا لە خەرجییەکانی ژوور',
  settleUpBalances: 'یەکلاکردنەوەی حسابات',
  settleDesc: 'هەژمارکردنی کێ قەرزاری کێیە بە کەمترین گواستنەوە',

  active: 'چالاک',
  roomCodePrefix: 'کۆدی ژوور',
  yourRole: 'ڕۆڵی تۆ',
  mainAdminLabel: 'سەرپەرشتی سەرەکی',
  coAdminLabel: 'هاوسەرپەرشت',
  roommateMemberLabel: 'ئەندامی ژوور',
  remainingGroupBalance: 'باڵانسی ماوەی گرووپ',
  liveBalance: 'باڵانسی ئێستا',
  collectedMinusSpent: 'کۆی گشتی کۆکراوە − خەرجکراو لە سندووق',
  collected: 'کۆکراوە',
  totalSpent: 'کۆی خەرجی',
  addExpense: 'زیادکردنی خەرجی',
  recentPurchases: 'کڕینەکانی دوایی',
  viewAll: (n) => `بینینی هەمووی (${n})`,
  noPurchasesYet: 'هێشتا هیچ کڕینێک تۆمار نەکراوە. لەسەرەوە کلیک لە "زیادکردنی خەرجی" بکە.',
  purchasedBy: 'کڕیار',
  groupFundSource: 'سندووقی گرووپ',
  personalPaidSource: 'پارەدانی کەسی',
  groupMembers: 'ئەندامانی گرووپ',
  shareCodeToJoin: (code) => `کۆدی ${code} هاوبەش بکە بۆ بەشداربوون`,
  youBadge: 'تۆ',
  given: 'دراو',
  recordFund: 'تۆمارکردنی سندووق',
  adminAuthorityOnly: 'دەسەڵاتی سەرپەرشت',
  recordMoneyReceived: 'تۆمارکردنی پارەی وەرگیراو',
  recordingFundAs: (name, role) => `تۆمارکردن وەک ${name} (${role}). تەنها سەرپەرشت یان هاوسەرپەرشت دەتوانێت پارە زیاد بکات.`,
  selectRoommateGaveMoney: 'ئەو ئەندامە هەڵبژێرە کە پارەکەی داوە:',
  amountGivenBy: (name) => `بڕی دراو لەلایەن ${name}`,
  notes: 'تێبینی',
  confirmAddToFund: 'پەسەندکردن و زیادکردن بۆ سندووق',

  quickEntry: 'تۆمارکردنی خێرا',
  whatDidYouBuy: 'چیت کڕی؟ (وەسف) *',
  whatBoughtPlaceholder: 'نموونە: ڕۆن، برنج، ئاوی خواردنەوە...',
  howMuchCost: 'بەهاکەی چەند بوو؟',
  purchasedByLabel: 'کڕیار *',
  dateLabel: 'بەروار',
  paidUsingGroupMoney: 'بە پارەی سندووقی گرووپ دراوە',
  subtractFromFund: (bal) => `داشکاندن لە سندووقی گرووپ (باڵانس: ${bal})`,
  saveExpense: 'پاشەکەوتکردنی خەرجی',

  sharedSpend: 'خەرجیی هاوبەش',
  activeCycle: 'سوڕی چالاک',
  splitAcrossMembers: (n) => `دابەشکراو بەسەر ${n} ئەندامدا`,
  youPaid: 'تۆ داوتە',
  yourShare: 'پشکی تۆ',
  netPoolDue: 'باڵانسی صافی',
  sharedLedger: 'تۆماری خەرجییە هاوبەشەکان',
  itemsInRoom: (n, room) => `${n} دانە · ${room}`,
  noSharedExpensesYet: 'هێشتا هیچ خەرجییەکی هاوبەش تۆمار نەکراوە',
  tapAddExpenseHint: (room) => `کلیک لە "زیادکردنی خەرجی" بکە بۆ تۆمارکردنی کڕینە هاوبەشەکان بۆ ${room}.`,
  sharedTag: 'هاوبەش',
  paidBy: (name) => `پارەکە لەلایەن ${name} دراوە`,
  splitWaysPerEa: (n, amt) => `دابەش بەسەر ${n} · ${amt} بۆ هەر کەسێک`,
  newSharedExpense: 'خەرجیی هاوبەشی نوێ',
  totalSpentAmount: 'کۆی گشتی خەرجی',
  perPersonSummary: (amt, n) => `${amt} / بۆ هەر کەسێک (${n} ئەندام)`,
  descriptionLabel: 'وەسف *',
  descriptionPlaceholder: 'نموونە: برنج، تەماتە، ئینتەرنێتی ژوور...',
  paymentSourceLabel: 'سەرچاوەی پارەدان *',
  fundRemainingShort: (amt) => `سندووق: ${amt}`,
  groupFundTab: 'سندووقی گرووپ',
  personalTab: 'کەسی',
  bothMixTab: 'تێکەڵاو',
  whoPaidPersonally: 'کێ بە شێوەی کەسی پارەکەی داوە؟',
  fromGroupFund: 'لە سندووقی گرووپ:',
  personalOutOfPocket: 'پارەدانی کەسی:',
  payerForRemainder: 'پارەدەری بڕی ماوە:',
  splitAmong: 'دابەشکردن بەسەر',
  allCount: (n) => `هەمووان (${n})`,
  custom: 'دیاریکراو',
  excluded: 'بێبەش',
  sharePrefix: (amt) => `پشک: ${amt}`,
  mixedPay: 'پارەدانی تێکەڵاو',
  backSuffix: (amt) => `+${amt} وەردەگرێتەوە`,
  dueSuffix: (amt) => `-${amt} قەرزارە`,

  totalCollected: 'کۆی گشتی کۆکراوە',
  fromMembersCount: (n) => `لە ${n} ئەندام`,
  remainingFund: 'باڵانسی ماوەی سندووق',
  spentFromFund: (amt) => `خەرجکراو لە سندووق: ${amt}`,
  authorizedAddFund: 'دەتوانیت پارە بۆ خۆت یان هەر ئەندامێک زیاد بکەیت',
  viewOnlyFund: 'تەنها بینین (سەرپەرشت و هاوسەرپەرشت سندووق بەڕێوەدەبەن)',
  addFund: 'زیادکردنی سندووق',
  membersFundSummary: 'پوختەی بەشداریی ئەندامان',
  lastAddedBy: (name) => `دوایین زیادکردن لەلایەن ${name}`,
  totalGiven: 'کۆی دراو',
  addShort: 'زیادکردن',
  fundGivenHistory: 'مێژووی پارە خستنە سندووق',
  entriesCount: (n) => `${n} تۆمار`,
  noFundsAddedYet: 'هێشتا هیچ پارەیەک نەخراوەتە سندووق.',
  tapAddFundHint: 'لەسەرەوە کلیک لە "زیادکردنی سندووق" بکە بۆ زیادکردن لەلایەن خۆت یان ئەندامێک.',
  givenByName: (name) => `لەلایەن ${name} دراوە`,
  addedByName: (name) => `لەلایەن ${name} زیادکراوە`,
  whoGaveMoney: 'کێ ئەم پارەیەی داوە؟',
  noteOptional: 'تێبینی (دڵخوازانە)',
  noteCashPlaceholder: 'نموونە: بە کاش لە ژوور',

  lentOut: 'قەرزت داوە',
  youOwe: 'قەرزاریت',
  owedToYou: 'مافداریت',
  privateOneOnOneDebt: 'قەرزی تایبەتی ١ بە ١',
  returnedProgress: (repaid, orig) => `${repaid} / ${orig} گەڕێندراوەتەوە`,
  paidBackProgress: (repaid, orig) => `${repaid} / ${orig} دراوەتەوە`,
  yourNetLoanPosition: 'دۆخی گشتیی قەرزەکانت',
  netOwedToYou: 'کۆی گشتی ئەوەی لە قەرزە تایبەتەکاندا پێت دەدرێتەوە',
  netYouOwe: 'کۆی گشتی ئەوەی لە قەرزە تایبەتەکاندا قەرزاریت',
  allPersonalLoansBalanced: 'هەموو قەرزە کەسییەکان یەکلابوونەتەوە',
  newLoan: 'قەرزی نوێ',
  netOneOnOneBalances: 'باڵانسی قەرزە تایبەتەکان (١ بە ١)',
  activeDebtLabel: (amt) => `قەرزی چالاک: ${amt}`,
  owesWord: 'قەرزارە بە',
  loanContracts: (n) => `گرێبەستەکانی قەرز (${n} چالاک)`,
  filterAll: 'هەمووی',
  filterActive: 'چالاکەکان',
  filterSettled: 'تەواوبووەکان',
  noPersonalLoans: 'هیچ قەرزێکی کەسی تۆمار نەکراوە',
  noFilteredLoans: (f) => `هیچ قەرزێکی ${f} نییە`,
  tapNewLoanHint: 'کلیک لە "قەرزی نوێ" بکە بۆ تۆمارکردنی قەرزی تایبەت جیا لە خەرجیی ژوور.',
  settledAgreement: 'گرێبەستی تەواوبوو',
  activeAgreement: 'گرێبەستی چالاک',
  settled100: '١٠٠٪ دراوەتەوە',
  pctPaid: (pct) => `${pct}% دراوەتەوە`,
  remaining: 'ماوە',
  original: 'بنەڕەتی',
  returnedWord: 'دراوەتەوە',
  leftWord: 'ماوە',
  recordRepayment: 'تۆمارکردنی دانەوە',
  loanAuditLedger: 'تۆماری پشکنینی قەرزەکان',
  repaidTotalLabel: (amt) => `کۆی گەڕێندراوە: ${amt}`,
  noLoanTransactions: 'هێشتا هیچ مامەڵەیەکی قەرز تۆمار نەکراوە.',
  loanAgreementTitle: 'گرێبەستی قەرز',
  fullRepaymentTitle: 'دانەوەی تەواو',
  partialRepaymentTitle: 'دانەوەی بەشێک',
  borrowedFrom: (b, l, desc) => `${b} لە ${l} قەرزی کرد · ${desc}`,
  returnedTo: (b, l, note) => `${b} گەڕاندییەوە بۆ ${l}${note ? ` · ${note}` : ''}`,
  originalLabel: (amt) => `بنەڕەتی: ${amt}`,
  leftLabel: (amt) => `ماوە: ${amt}`,
  repaymentAmount: 'بڕی دانەوە',
  debtLeftPreview: (debt, ret, left) => `قەرز: ${debt} − دانەوە: ${ret} = ماوە: ${left}`,
  confirmRepayment: 'پەسەندکردنی دانەوە',
  oneOnOneContract: 'گرێبەستی ١ بە ١',
  recordNewLoan: 'تۆمارکردنی قەرزی نوێ',
  borrower: 'قەرزوەرگر',
  lender: 'قەرزدەر',
  amountLabel: 'بڕ',
  reasonItem: 'هۆکار / بابەت *',
  reasonPlaceholder: 'نموونە: چاپی کتێب، خەرجی تایبەت',
  savePrivateLoan: 'پاشەکەوتکردنی قەرزی کەسی',

  contributionsShort: 'سندووق',
  expensesShort: 'خەرجییەکان',
  fundLeftShort: 'ماوەی سندووق',
  whoOwesWhom: 'کێ قەرزاری کێیە',
  totalDue: (amt) => `کۆی گشتی قەرزەکان: ${amt}`,
  allRoommatesSettled: 'هەموو هاوژوورەکان یەکلابوونەوە!',
  nobodyOwesRoom: 'لە ئێستادا هیچ کەسێک قەرزار نییە بۆ خەرجییە هاوبەشەکانی گرووپ.',
  paysWord: 'دەدات بە',
  directPeerSettlement: 'یەکلاکردنەوەی ڕاستەوخۆ',
  markPaid: 'دراوە',
  detailedMemberLedger: 'حساباتی وردی ئەندامان',
  ledgerFormulaHint: 'سندووق + کەسی − پشکی یەکسان',
  shouldReceive: 'وەردەگرێت',
  owesRoom: 'قەرزارە',
  balanced: 'هاوسەنگە',
  contribShort: 'سندووق',
  personalShort: 'کەسی',
  fairShareShort: 'پشک',
  balanceShort: 'باڵانس',
  reportsAuditTrail: 'ڕاپۆرت و مێژووی گشتی',
  permanentHistory: 'مێژووی هەمیشەیی',
  filterFund: 'سندووق',
  filterLoans: 'قەرزەکان',
  filterRepayments: 'دانەوەکان',
  noAuditRecords: 'هیچ تۆمارێک بۆ ئەم فلتەرە نەدۆزرایەوە.',
  recordedWord: 'تۆمارکراو',

  memberSettings: 'ڕێکخستنەکانی ئەندام',
  profileGroupAdmin: 'پرۆفایل و سەرپەرشتیی گرووپ',
  testIdentitySwitcher: 'گۆڕینی ناسنامەی تاقیکاری',
  roleSimulation: 'نموونەسازیی ڕۆڵ',
  roleSimDesc: 'لەنێوان هاوژوورەکاندا بگۆڕە بۆ دڵنیابوون لە دەسەڵاتی سەرپەرشت:',
  personalProfile: 'پرۆفایلی کەسی',
  noEmailRequired: 'ئیمەیڵ پێویست نییە',
  updateProfile: 'نوێکردنەوەی پرۆفایل',
  groupAdminControls: 'دەسەڵاتەکانی سەرپەرشتی سەرەکی',
  adminLocked: 'تایبەت بە سەرپەرشت',
  onlyMainAdminDesc: (adminName) =>
    `تەنها سەرپەرشتی سەرەکی (${adminName}) دەتوانێت زانیاریی گرووپ، وشەی نهێنی یان هاوسەرپەرشتەکان بگۆڕێت.`,
  descriptionDormHall: 'وەسف / بەشەناوخۆیی',
  targetContrib: 'بەشداریی پێشبینیکراو',
  memberRolesSection: 'ڕۆڵی ئەندامان (هاوسەرپەرشت / ئەندام):',
  noOtherMembersJoined: (code) =>
    `هێشتا هیچ هاوژوورێکی تر بەشدار نەبووە. کۆدی ژوور (${code}) هاوبەش بکە تا بێنە ناوەوە.`,
  makeMember: 'کردن بە ئەندام',
  makeCoAdmin: 'کردن بە هاوسەرپەرشت',
  saveGroupSettings: 'پاشەکەوتکردنی ڕێکخستنی گرووپ',
  dataAndStorage: 'داتا و کۆگا',
  resetRoomSplitData: 'سڕینەوەی داتای RoomSplit',
  clearsLocalStorage: 'داتا ناوخۆییەکانی ئەم ئامێرە دەسڕێتەوە',

  settlementRecordedToast: (amt, from, to) => `✅ یەکلاکردنەوەی ${amt} لە ${from} بۆ ${to} تۆمارکرا!`,
  profileUpdatedToast: '✅ زانیاریی پرۆفایل بە سەرکەوتوویی نوێکرایەوە!',
  onlyMainAdminSettingsToast: '⚠️ تەنها سەرپەرشتی سەرەکی دەتوانێت ڕێکخستنی گرووپ بگۆڕێت.',
  groupSettingsUpdatedToast: '✅ زانیاری و ڕێکخستنەکانی گرووپ نوێکرانەوە!',
  switchedIdentityToast: (name, role) => `گۆڕدرا بۆ ناسنامەی ${name} (${role})`,
  nowMemberToast: (name) => `${name} ئێستا ئەندامی ئاساییە.`,
  appointedCoAdminToast: (name) => `${name} وەک هاوسەرپەرشت دیاریکرا!`,
  resetDataToast: 'هەموو داتا ناوخۆییەکان سڕانەوە',
  auditTypeLabels: {
    shared_expense: 'خەرجیی هاوبەش',
    contribution: 'سندووق',
    fund_adjustment: 'ڕێکخستنی سندووق',
    personal_loan: 'قەرزی کەسی',
    loan_repayment: 'دانەوەی قەرز',
    settlement: 'یەکلاکردنەوە',
    member_joined: 'ئەندام',
  },

  requestFundApproval: 'داواکاریی پەسەندکردنی سندووق',
  approvalRequiredBadge: 'پەسەندکردن',
  requestFundDesc: 'ئەو بڕەی داوتە بنێرە بۆ پەسەندکردنی سەرپەرشت',
  requestFundBtn: 'داواکاریی سندووق',
  editRequestBtn: 'دەستکاری',
  cancelRequestBtn: 'هەڵوەشاندنەوە',
  pendingFundRequests: 'داواکارییە چاوەڕوانکراوەکانی سندووق',
  yourFundRequests: 'داواکارییەکانی سندووقی تۆ',
  pendingApprovalBadge: 'چاوەڕوانی پەسەندکردن',
  approvedBadge: 'پەسەندکراو',
  declinedBadge: 'ڕەتکراوە',
  approveBtn: 'پەسەندکردن',
  declineBtn: 'ڕەتکردنەوە',
  reviewedBy: (name) => `پێداچوونەوە لەلایەن ${name}`,
  requestFundInfoBanner:
    'ئەندامان ناتوانن ڕاستەوخۆ پارە بخەنە سندووق. بڕەکەت بنێرە و دوای پەسەندکردنی سەرپەرشت یان هاوسەرپەرشت دەچێتە سندووقەوە.',
  pendingRequestsBanner: (n) =>
    `${n} داواکاریی سندووق چاوەڕوانی پەسەندکردنە`,
  submitFundRequest: 'ناردن بۆ پەسەندکردنی سەرپەرشت',
  updateFundRequest: 'نوێکردنەوەی داواکاری',
  editFundRequestTitle: 'دەستکاریکردنی داواکاریی سندووق',
  amountYouGave: 'ئەو بڕەی داوتە',
  iLentMoney: 'من قەرزم داوە',
  iBorrowedMoney: 'من قەرزم کردووە',
  loanDirectionLabel: 'ڕۆڵی تۆ لە قەرزدا',
  memberPermissionsTitle: 'ڕۆڵ و دەسەڵاتەکانت',
  memberAccessDesc:
    'دەتوانیت خەرجیی هاوبەش تۆمار بکەیت، داواکاریی سندووق بنێریت بۆ پەسەندکردنی سەرپەرشت، و قەرزە ١ بە ١کانت بەڕێوەببەیت.',
  adminAccessDesc:
    'دەسەڵاتی تەواوی سەرپەرشتی سەرەکی: بەڕێوەبردنی ژوور، دیاریکردنی هاوسەرپەرشت، زیادکردنی ڕاستەوخۆی سندووق و پەسەندکردنی داواکارییەکان.',
  coAdminAccessDesc:
    'دەسەڵاتی هاوسەرپەرشت: زیادکردنی ڕاستەوخۆی سندووق، پەسەندکردنی داواکاریی ئەندامان و بەڕێوەبردنی یەکلاکردنەوەکان.',
  leaveRoomBtn: 'گەڕانەوە بۆ لیستی ژوورەکان',
  newGroupPasswordPlaceholder: 'بە بەتاڵی جێیبهێڵە بۆ هێشتنەوەی ئێستا',
  passwordLengthError: (min) => `وشەی نهێنی دەبێت لانیکەم ${min} پیت یان ژمارە بێت.`,
  rateLimitedError: (seconds) => `هەوڵی هەڵەی زۆر درا. تکایە ${seconds} چرکە چاوەڕێ بکە.`,
  invalidAmountError: 'تکایە بڕێکی دروستی گەورەتر لە سفر بنووسە.',
  unauthorizedActionError: 'دەسەڵاتت نییە یان ماوەی چوونەژوورەوە بەسەرچووە.',
  supabaseNotConfiguredError:
    'Supabase ڕێکنەخراوە. تکایە VITE_SUPABASE_URL و VITE_SUPABASE_ANON_KEY لە ژینگەکەدا دابنێ.',

  loginTab: 'چوونەژوورەوە',
  registerTab: 'تۆمارکردن',
  loginTitle: 'بەخێربێیتەوە',
  loginDesc: 'بە ناوی بەکارهێنەر و وشەی نهێنی بچۆرە ژوورەوە بۆ گەیشتن بە گرووپەکانت لەسەر ئەم ئامێرە.',
  registerTitle: 'هەژمارەکەت دروست بکە',
  registerDesc: 'یەکجار بە زانیاریی خوێندکاری خۆت تۆمار بکە بۆ دروستکردن یان چوونە ناو گرووپەکانی هاوژووران.',
  fullNameLabel: 'ناوی تەواو *',
  enterFullNamePlaceholder: 'ناوی تەواوی خۆت بنووسە',
  fullNameHelper: 'ئەو ناوەی لای هاوژوورەکانت دەردەکەوێت (مەرج نییە بێهاوتا بێت).',
  usernameLabel: 'ناوی بەکارهێنەر *',
  chooseUsernamePlaceholder: 'ناوێکی بەکارهێنەر هەڵبژێرە',
  enterUsernamePlaceholder: 'ناوی بەکارهێنەرەکەت بنووسە',
  usernameHelper: 'ناوێکی بێهاوتا (٣ تا ٣٠ پیت: پیتی ئینگلیزی، ژمارە، . _ -). جیاوازی گەورە و بچووکی پیت گرنگ نییە.',
  passwordLabel: 'وشەی نهێنی *',
  createPasswordPlaceholder: 'وشەیەکی نهێنی دروست بکە',
  enterPasswordPlaceholder: 'وشەی نهێنییەکەت بنووسە',
  accountPasswordHelper: 'لانیکەم ٦ پیت یان ژمارە. پارێزراوە لە ڕێگەی Supabase Authentication.',
  universityStageLabel: 'قۆناغی زانکۆ *',
  selectUniversityStagePlaceholder: 'قۆناغەکەت هەڵبژێرە',
  universityStageHelper: 'قۆناغی ئێستای خوێندنت لە زانکۆ هەڵبژێرە.',
  stageOptions: {
    'Stage 1': 'قۆناغی یەکەم (Stage 1)',
    'Stage 2': 'قۆناغی دووەم (Stage 2)',
    'Stage 3': 'قۆناغی سێیەم (Stage 3)',
    'Stage 4': 'قۆناغی چوارەم (Stage 4)',
  },
  loginSubmitBtn: 'چوونەژوورەوە',
  registerSubmitBtn: 'دروستکردنی هەژمار',
  noAccountPrompt: 'هەژمارت نییە؟',
  haveAccountPrompt: 'پێشتر هەژمارت هەیە؟',
  loginSuccessToast: (name) => `بەخێربێیتەوە، ${name}!`,
  registerSuccessToast: (name) => `هەژمار دروستکرا! بەخێربێیت، ${name}.`,
  loginFieldsRequiredError: 'تکایە هەردوو ناوی بەکارهێنەر و وشەی نهێنی بنووسە.',
  registerFieldsRequiredError: 'تکایە ناوی تەواو، ناوی بەکارهێنەر، وشەی نهێنی و قۆناغی زانکۆ پڕبکەرەوە.',
  usernameFormatError: 'ناوی بەکارهێنەر دەبێت ٣–٣٠ پیت بێت (پیتی ئینگلیزی، ژمارە، خاڵ، هێڵی ژێر یان هێڵ).',
  accountPasswordLengthError: 'وشەی نهێنی دەبێت لانیکەم ٦ پیت یان ژمارە بێت.',
  phoneNumberOptional: 'ژمارەی مۆبایل (دڵخوازانە)',
  roomNumberOptional: 'ژمارەی ژوور (دڵخوازانە)',
  logOutAccountBtn: 'چوونەدەرەوە',
  logOutDesc: 'تەنها لەم ئامێرە دەردەچیت. هەژمار و گرووپەکانت بە پارێزراوی دەمێننەوە.',
  localPreviewModeNotice:
    'دۆخی پێشبینینی ناوخۆیی چالاکە (هێشتا Supabase ڕێکنەخراوە). دەتوانیت لەسەر ئەم ئامێرە تۆمار بکەیت یان بچیتە ژوورەوە.',
  clerkNotConfiguredNotice:
    'چوونەژوورەوەی Clerk هێشتا ڕێکنەخراوە. تکایە VITE_CLERK_PUBLISHABLE_KEY زیاد بکە بۆ ڕێکخستنەکانی ژینگە.',
  myAccountTitle: 'هەژمارەکەم',
  usernameReadOnlyLabel: 'ناوی بەکارهێنەر',
  usernameCannotBeChangedHint: 'ناوی بەکارهێنەر ناگۆڕدرێت.',
  switchAccountBtn: 'گۆڕینی هەژمار',
  switchAccountDesc:
    'لەم ئامێرە بچۆرە دەرەوە و بە هەژمارێکی تر بچۆرە ژوورەوە. هەژمار و گرووپەکان وەک خۆیان دەمێننەوە.',
  switchedAccountToast: 'چوویتە دەرەوە. ئێستا دەتوانیت بە هەژمارێکی تر بچیتە ژوورەوە.',
  myGroupsTitle: 'گرووپەکانم',
  noGroupsJoinedYet: 'هێشتا بەشداری هیچ گرووپێکت نەکردووە. لەسەرەوە بەشداری بکە یان گرووپێک دروست بکە.',
  membersCountShort: (n) => `${n} ئەندام`,
  leaveThisGroupBtn: 'بەجێهێشتنی ئەم گرووپە',
  leaveThisGroupDesc:
    'تەنها ئەم گرووپە جێدەهێڵیت. هەژمارەکەت و گرووپەکانی ترت بێ دەستکاری دەمێننەوە.',
  confirmLeaveGroupBtn: 'پەسەندکردنی جێهێشتن',
  cancelActionBtn: 'پاشگەزبوونەوە',
  leftGroupSuccessToast: (name) => `گرووپی ${name} جێهێڵدرا. گرووپەکانی ترت نەگۆڕاون.`,
  removeMemberBtn: 'لابردن',
  confirmRemoveMemberDesc: (name) =>
    `${name} لەم گرووپە لادەبەیت؟ دەستبەجێ دەستگەیشتنی بۆ ئەم گرووپە نامێنێت، بەڵام هەژمارە کەسییەکەی، گرووپەکانی تری و تۆمارە داراییەکان وەک خۆیان دەمێننەوە.`,
  confirmRemoveBtn: 'پەسەندکردنی لابردن',
  memberRemovedToast: (name) => `${name} لەم گرووپە لابرا.`,
  manageMembersSection: 'بەڕێوەبردنی ئەندامان',
  coAdminManageMembersDesc:
    'هاوسەرپەرشت تەنها دەتوانێت ئەندامە ئاساییەکان لاببات. سەرپەرشتی سەرەکی و هاوسەرپەرشتەکانی تر لاناچن.',
  transferOwnershipSection: 'گواستنەوەی سەرپەرشتیی سەرەکی',
  transferOwnershipDesc:
    'سەرپەرشتیی سەرەکی بگوازەرەوە بۆ ئەندامێکی تری گرووپ. دوای گواستنەوە، تۆ دەبیتە ئەندامی ئاسایی.',
  selectNewOwnerPlaceholder: 'سەرپەرشتی سەرەکیی نوێ هەڵبژێرە',
  transferOwnershipBtn: 'گواستنەوەی سەرپەرشتی',
  confirmTransferOwnershipDesc: (name) =>
    `سەرپەرشتیی سەرەکی دەگوازیتەوە بۆ ${name}؟ ${name} دەبێتە سەرپەرشتی سەرەکی و تۆ دەبیتە ئەندامی ئاسایی.`,
  confirmTransferBtn: 'پەسەندکردنی گواستنەوە',
  ownershipTransferredToast: (name) => `سەرپەرشتیی سەرەکی گوازرایەوە بۆ ${name}.`,
  editExpenseTitle: 'دەستکاریکردنی خەرجیی هاوبەش',
  updateExpenseBtn: 'نوێکردنەوەی خەرجی',
  purchaserLabel: 'کڕیار (کێ شتەکەی کڕیوە) *',
  purchaserShort: (name) => `لەلایەن ${name} کڕدراوە`,
  payersShort: (summary) => `پارەدان: ${summary}`,
  multiSourceTab: 'فرە سەرچاوە',
  multipleMembersSplitBtn: 'دابەشکردنی پارەدان بەسەر چەند ئەندام یان سەرچاوەیەکدا',
  personalAllocationsLabel: 'پارەدانە کەسییەکانی ئەندامان',
  fillRestBtn: 'تەواوکردنی باقی',
  maxFundBtn: 'بەرزترین',
  allocatedSummary: (allocated, total) => `دابەشکراو ${allocated} / ${total}`,
  allocationMatchedLabel: 'یەکسانە بە کۆی گشتی',
  allocationRemainingLabel: (amt) => `ماوە بۆ دابەشکردن: ${amt}`,
  allocationOverLabel: (amt) => `زیادە بە بڕی: ${amt}`,
  deleteExpenseBtn: 'سڕینەوە',
  confirmDeleteExpenseDesc: (desc) =>
    `"${desc}" دەسڕیتەوە؟ سندووقی گرووپ و باڵانسی ئەندامان خۆکارانە نوێ دەکرێنەوە.`,
  confirmDeleteBtn: 'پەسەندکردنی سڕینەوە',
  expenseDeletedToast: (desc) => `"${desc}" سڕایەوە و باڵانسەکان نوێکرانەوە.`,
  expenseUpdatedToast: (desc) => `"${desc}" نوێکرایەوە!`,

  submitRepayment: 'ناردنی داواکاریی دانەوە',
  repaymentStatusLabels: {
    pending: 'چاوەڕوانکراو',
    confirmed: 'پەسەندکراو',
    rejected: 'ڕەتکراوە',
  },
  confirmBtn: 'پەسەندکردن',
  rejectBtn: 'ڕەتکردنەوە',
  confirmedPaidLabel: 'دراوەی پەسەندکراو',
  pendingTotalLabel: 'چاوەڕوانکراو',
  availableToRepayLabel: (amt) => `بەردەستە بۆ دانەوە: ${amt}`,
  repaymentHistoryTitle: 'هەوڵەکانی دانەوەی قەرز',
  noRepaymentAttempts: 'هێشتا هیچ دانەوەیەک نەنێردراوە.',
  pendingApprovalByLender: (lenderName) =>
    `تەواوی بڕی ماوە چاوەڕوانی پەسەندکردنە لەلایەن ${lenderName}.`,
  awaitingYourConfirmation: 'چاوەڕوانی پەسەندکردنی تۆیە',
  repaymentDateLabel: 'بەرواری دانەوە',
  futureDateNotAllowedError: 'بەرواری داهاتوو ڕێگەپێدراو نییە. تکایە ئەمڕۆ یان بەروارێکی ڕابردوو هەڵبژێرە.',
  backdatedLabel: 'بەرواری ڕابردوو',

  addMoneyToFund: 'زیادکردنی پارە بۆ سندووق',
  deductMoneyFromFund: 'داشکاندنی پارە لە سندووق',
  returnMoneyFromFund: 'گەڕاندنەوەی پارە لە سندووق',
  addMoneyShort: 'زیادکردن',
  deductShort: 'داشکاندن',
  returnShort: 'گەڕاندنەوە',
  adjustmentReasonLabel: 'هۆکار *',
  adjustmentReasonPlaceholderAdd: 'نموونە: پڕکردنەوەی سندووقی ژوور، گەڕاندنەوەی پارەی کارەبا',
  adjustmentReasonPlaceholderDeduct: 'نموونە: چاککردنەوەی پێویست، رسومات',
  adjustmentReasonPlaceholderReturn: 'نموونە: گەڕاندنەوەی زیادەی سندووق بۆ ئەندام',
  recipientLabel: 'ئەندامی وەرگر *',
  selectRecipientPlaceholder: 'وەرگر هەڵبژێرە',
  availableBalanceLabel: (amt) => `باڵانسی بەردەست لە سندووق: ${amt}`,
  fundAdjustmentDateLabel: 'بەرواری مامەڵە',
  fundHistoryTitle: 'مێژووی سندووق',
  fundHistoryFilterAll: 'هەمووی',
  fundHistoryFilterAdded: 'زیادکراو',
  fundHistoryFilterDeducted: 'داشکێنراو',
  fundHistoryFilterReturned: 'گەڕێندراوە',
  fundAddedBadge: 'پارە زیادکرا',
  fundMemberAddedBadge: 'سندووقی ئەندام',
  fundDeductedBadge: 'پارە داشکێنرا',
  fundReturnedBadge: 'پارە گەڕێندرایەوە',
  addedByLabel: (name) => `لەلایەن ${name} زیادکرا`,
  deductedByLabel: (name) => `لەلایەن ${name} داشکێنرا`,
  authorizedByLabel: (name) => `بە بڕیاری ${name}`,
  returnedToLabel: (name) => `بۆ ${name}`,
  reasonPrefix: (reason) => `هۆکار: ${reason}`,
  insufficientFundError: (available) =>
    `بڕەکە لە باڵانسی بەردەستی سندووق (${available}) زیاترە.`,
  reasonRequiredError: 'تکایە هۆکارێکی ڕوون بۆ ئەم مامەڵەیە بنووسە.',
  confirmAddMoneyBtn: 'زیادکردن بۆ باڵانسی سندووق',
  confirmDeductMoneyBtn: 'داشکاندن لە سندووق',
  confirmReturnMoneyBtn: 'گەڕاندنەوەی پارە لە سندووق',
  balanceAfterPreview: (current, delta, after) => `${current} ${delta} = ${after}`,
  fundReturnsShort: 'گەڕێندراوە',
  adjustedFundNetHint: (added, out) => `زیادکراو: +${added} · دەرچوو: -${out}`,

  accountExpiresLabel: 'بەسەرچوونی هەژمار',
  accountExpiresHelper:
    'لە کاتی تۆمارکردندا بە هەمیشەیی دیاری دەکرێت (٣١ی تەمموزی کۆتا ساڵی خوێندن). گۆڕینی قۆناغ ماوەکەی درێژ ناکاتەوە.',
  accountExpiredError:
    'ماوەی ئەم هەژمارە زانکۆییە بەسەرچووە و چیتر ناتوانێت بچێتە ناو RoomSplit.',
  stageRemainingYearsHint: (expiryLabel) => `بەرواری هەمیشەیی بەسەرچوونی هەژمار: ${expiryLabel}`,

  expenseAmountRequiredError: 'تکایە بڕێکی دروست بۆ خەرجییەکە بنووسە.',
  expenseDescriptionRequiredError: 'تکایە بنووسە خەرجییەکە بۆ چی بووە.',
  expenseParticipantRequiredError: 'تکایە لانیکەم یەک هاوژوور هەڵبژێرە بۆ بەشداری لەم خەرجییەدا.',
  expensePayerRequiredError: 'تکایە دیاری بکە کێ پارەی ئەم خەرجییەی داوە.',
  expenseFundAllocInvalidError: 'بەشی سندووقی گرووپ نابێت کەمتر لە سفر یان نادروست بێت.',
  expenseMemberAllocInvalidError: (name) =>
    `بڕی پارەدانی نادروست بۆ ${name}. بەهای نەرێنی ڕێگەپێدراو نییە.`,
  expenseAllocationMismatchError: (allocated, total, currency) =>
    `کۆی گشتی دابەشکراو (${allocated} ${currency}) دەبێت بە تەواوی یەکسان بێت بە ${total} ${currency}.`,
  repaymentAmountInvalidError: 'تکایە بڕێکی دروست بۆ دانەوە بنووسە.',
  repaymentExceedsBalanceError: (available, currency) =>
    `بڕەکە لە قەرزی ماوەی بەردەست (${available} ${currency}) زیاترە.`,
  loanSamePersonError: 'قەرزوەرگر و قەرزدەر دەبێت دوو کەسی جیاواز بن.',
  loanAmountInvalidError: 'تکایە بڕێکی دروست بۆ قەرز بنووسە.',
  loanDescriptionRequiredError: 'تکایە هۆکار یان وەسف بنووسە.',
  welcomeBackShort: 'بەخێربێیتەوە',
  yourBalanceLabel: 'باڵانسی تۆ',
  groupFundLeftLabel: 'ماوەی سندووقی گرووپ',
  analyticsLabel: 'شیکاری',
  sixDigitPinLabel: 'کۆد و وشەی نهێنی',
  myDormGroupsTitle: 'ژوور و گرووپەکانم',
  archivedBadge: 'ئەرشیفکراو',
  totalSpendLabel: 'کۆی خەرجی',
  switchToGroup: (name) => `گۆڕین بۆ ${name}`,
  copyGroupCodeTitle: 'کۆپیکردنی کۆدی گرووپ',
  copiedCodeToast: (code) => `کۆدی ${code} کۆپی کرا!`,
  sharedDormRoomFallback: 'ژووری هاوبەشی بەشەناوخۆیی',
  roomCreatedCodeToast: (name, code) => `ژووری "${name}" دروستکرا! کۆد: ${code}`,
  joinedGroupSuccessToast: 'بە سەرکەوتوویی چوویتە ناو گرووپی ژوور!',
  createNewRoomTitle: 'دروستکردنی ژووری نوێ',
  becomeMainAdminHint: 'خۆکارانە دەبیتە سەرپەرشتی سەرەکی',
  joinExistingRoomTitle: 'چوونە ناو ژووری بەردەست',
  enterCodePasswordHint: 'کۆد و وشەی نهێنی لە هاوژوورەکەت وەربگرە و بینووسە',
  roomSplitCodeLabel: 'کۆدی RoomSplit *',
  expectedContribPerMember: (currency) => `بەشداریی پێشبینیکراو بۆ هەر ئەندامێک (${currency})`,
  verifyAndEnterGroup: 'پشکنین و چوونە ناو گرووپ',
  yourRoomProfileLabel: 'پرۆفایلی ژوورەکەت',
  roommateCountSummary: (room, count, currency) =>
    `${room} · ${count} هاوژوور · تۆماری ${currency}`,
  enterGroupLabel: (name) => `چوونە ناو ${name}`,
  switchedActiveGroupToast: (name) => `گرووپی چالاک گۆڕدرا بۆ ${name}`,
  ledgerLabel: 'تۆمار',

  groupFundsSectionTitle: 'سندووقەکانی گرووپ',
  primaryFundBadge: 'سەرەکی',
  additionalFundBadge: 'زیادە',
  newFundBtn: 'سندووقی نوێ',
  customizeFundBtn: 'دەستکاریکردن',
  customizeFundModalTitle: 'ڕێکخستنی سندووق',
  createAdditionalFundTitle: 'دروستکردنی سندووقی زیادە',
  fundNameLabel: 'ناوی سندووق *',
  fundNamePlaceholder: 'نموونە: سندووقی چێشتخانە، ئینتەرنێت و کارەبا',
  fundDescriptionLabel: 'وەسف (دڵخوازانە)',
  fundDescriptionPlaceholder: 'ئەم سندووقە بۆ چی بەکاردێت...',
  contributionModeLabel: 'شێوازی بەشداریکردن',
  modeEqualLabel: 'یەکسان',
  modeCustomLabel: 'تایبەت',
  modeFlexibleLabel: 'کراوە',
  defaultTargetPerMemberLabel: (currency) => `بڕی دیاریکراو بۆ هەر ئەندامێک (${currency})`,
  customMemberTargetsLabel: 'بڕی دیاریکراو بۆ هەر ئەندامێک بە جیا',
  customizationReasonLabel: 'هۆکار / تێبینی (دڵخوازانە)',
  customizationReasonPlaceholder: 'نموونە: نوێکردنەوەی بڕی بەشداری بۆ وەرزی نوێ',
  saveFundSettingsBtn: 'پاشەکەوتکردنی ڕێکخستنەکان',
  initialDepositLabel: (currency) => `پارەی سەرەتایی (${currency}) (دڵخوازانە)`,
  initialDepositReasonLabel: 'هۆکاری پارەی سەرەتایی',
  createFundSubmitBtn: 'دروستکردنی سندووقی زیادە',
  fundNameRequiredError: 'تکایە ناوێکی دروست بۆ سندووقەکە بنووسە.',
  fundNameDuplicateError: 'سندووقێک بەم ناوەوە پێشتر لەم گرووپەدا هەیە.',
  memberTargetBadge: (amt) => `دیاریکراو: ${amt}`,
  flexibleTargetLabel: 'کراوە (بێ سنووری جێگیر)',
  fundAvailableShort: (amt) => `بەردەست: ${amt}`,
  selectFundLabel: 'سندووق',
  payFromWhichFundLabel: 'پارەدان لە کام سندووق',
  manageMemberBtn: 'بەڕێوەبردن',
  manageMemberFundTitle: 'بەڕێوەبردنی سندووقی ئەندام',
  managingMemberBanner: (name) => `سندووقی ئەندام: ${name}`,
  actingAdminBanner: (name) => `جێبەجێکار (سەرپەرشتی سەرەکی): ${name}`,
  memberActionAddLabel: 'زیادکردن',
  memberActionDeductLabel: 'کەمکردنەوە',
  memberActionSetTargetLabel: 'بڕی دیاریکراو',
  memberCurrentContribLabel: (amt) => `بەشداری لەم سندووقەدا: ${amt}`,
  memberTargetAmountLabel: (currency) => `بڕی دیاریکراوی نوێ (${currency})`,
  memberManageReasonPlaceholder: 'نموونە: پارەی نەختی داوە، ڕاستکردنەوە، پشکی تایبەت...',
  confirmMemberAddBtn: 'زیادکردن بۆ سندووقی ئەندام',
  confirmMemberDeductBtn: 'کەمکردنەوە لە سندووقی ئەندام',
  confirmMemberTargetBtn: 'پاشەکەوتکردنی بڕی ئەندام',
  fundHistoryFilterCustomized: 'دەستکاریکراو',
  fundCustomizedBadge: 'دەستکاریکرا',
  memberDeductBadge: 'لە ئەندام کەمکرایەوە',
  memberFundAffectedLabel: (name) => `سندووقی ئەندام: ${name}`,
  customizedByLabel: (name) => `نوێکرایەوە لەلایەن ${name}`,

  signingInLabel: 'چوونەژوورەوە...',
  creatingAccountLabel: 'دروستکردنی هەژمار...',
  creatingLabel: 'دروستکردن...',
  joiningLabel: 'بەشداربوون...',
  savingLabel: 'پاشەکەوتکردن...',
  processingLabel: 'جێبەجێکردن...',
  signingOutLabel: 'چوونەدەرەوە...',

  writtenOffBadge: 'سڕاوەتەوە (بەسەرچوو)',
  writtenOffAgreement: 'قەرزی سڕاوە (ئەندامی ڕۆیشتوو)',
  writtenOffAmountLabel: (amt) => `بڕی سڕاوە: ${amt}`,
  totalWrittenOffLabel: (amt) => `کۆی سڕاوە: ${amt}`,
  departedWriteOffsTitle: 'سڕینەوە داراییەکانی ئەندامانی ڕۆیشتوو',
  uncollectibleDebtLabel: 'قەرزی وەرنەگیراو',
  forfeitedCreditLabel: 'باڵانسی بەجێماو',
  loanWrittenOffLabel: 'قەرزی تاکەکەسی سڕاوە',
  departedLedgerCleanLabel: 'بێ قەرز یەکلایی بووەتەوە',
  formerMemberLabel: 'ئەندامی پێشوو',
  departedExpenseLockedHint:
    'ئەم خەرجییە ئەندامێکی پێشووی تێدایە. تەنها ناونیشان و بەروار دەتوانرێت دەستکاری بکرێن بۆ ئەوەی باڵانسی ئەندامانی تر نەگۆڕێت.',
};

export const ar: Translations = {
  appName: 'روم سبليت',
  appSubtitle: 'إدارة الأموال والمصاريف المشتركة مع زملاء السكن.',
  languageName: 'العربية',
  switchToLang: 'English',
  languageLabel: 'اللغة',
  english: 'English',
  kurdish: 'کوردی',
  arabic: 'العربية',

  firstTimeSetup: 'الإعداد الأولي',
  stepOneOfOne: 'الخطوة ١ من ١',
  createYourAccount: 'إنشاء حسابك',
  createAccountDesc: 'أدخل بياناتك مرة واحدة. ستستخدم هذا الحساب لإنشاء مجموعة أو الانضمام إلى مجموعة أخرى.',
  yourFullName: 'الاسم الكامل *',
  fullNamePlaceholder: 'مثال: عبدالله إيمان',
  phoneNumber: 'رقم الهاتف *',
  roomNumber: 'رقم الغرفة *',
  roomPlaceholder: 'مثال: غرفة 65',
  createAccountContinue: 'إنشاء الحساب والمتابعة',
  accountFieldsError: 'يرجى إدخال الاسم الكامل ورقم الهاتف ورقم الغرفة.',
  welcomeAccountReady: (name) => `أهلاً بك، ${name}! حسابك جاهز الآن.`,
  edit: 'تعديل',
  joinAGroup: 'الانضمام إلى مجموعة',
  joinGroupHint: (name) => `انضم باسم ${name} عبر رمز الغرفة وكلمة المرور`,
  createAGroup: 'إنشاء مجموعة',
  createGroupHint: 'أنشئ غرفة جديدة بصلاحية المشرف الرئيسي',
  savedRoomsOnDevice: 'الغرف المحفوظة على هذا الجهاز',
  roomCount: (n) => `${n} ${n === 1 ? 'غرفة' : 'غرف'}`,
  codeLabel: 'الرمز',
  enter: 'دخول',
  roomAccess: 'الدخول للغرفة',
  joinAGroupTitle: 'الانضمام إلى مجموعة',
  joiningAs: 'الانضمام باسم',
  verified: 'موثق',
  groupCode: 'رمز المجموعة *',
  groupCodeHint: 'أدخل رمز الغرفة الذي شاركه معك مشرف المجموعة.',
  groupPassword: 'كلمة مرور المجموعة',
  enterGroupPassword: 'أدخل كلمة مرور المجموعة',
  joinRoomEnter: 'انضمام ودخول الغرفة',
  newRoom: 'غرفة جديدة',
  createAGroupTitle: 'إنشاء مجموعة جديدة',
  mainAdminCreator: 'المشرف الرئيسي (المنشئ)',
  adminBadge: 'مشرف',
  coAdminBadge: 'مشرف مساعد',
  memberRoleLabel: 'عضو',
  groupName: 'اسم المجموعة *',
  groupNamePlaceholder: 'مثال: غرفة 3، غرفة 65',
  passwordForRoommates: 'كلمة مرور انضمام الزملاء',
  currency: 'العملة',
  currencyIQD: 'IQD (دينار عراقي)',
  currencyUSD: 'USD (دولار)',
  currencyEUR: 'EUR (يورو)',
  createGroupNote: 'بعد إنشاء المجموعة، يمكنك إضافة مبلغ الصندوق من طرفك ومشاركة رمز الغرفة لينضم الأعضاء.',
  createGroupOpen: 'إنشاء المجموعة وفتح اللوحة',
  studentAccount: 'حساب الطالب',
  yourAccountProfile: 'ملف حسابك الشخصي',
  signOut: 'تسجيل الخروج',
  saveChanges: 'حفظ التغييرات',
  accountUpdated: 'تم تحديث بيانات الحساب!',
  signedOut: 'تم تسجيل الخروج من الحساب.',
  enterRoomCodeError: 'يرجى إدخال رمز الغرفة (مثال: RS-6582).',
  createAccountFirstError: 'يرجى إنشاء حسابك أولاً.',
  enterGroupNameError: 'يرجى إدخال اسم المجموعة.',
  setGroupPasswordError: 'يرجى تعيين كلمة مرور للغرفة.',

  tabOverview: 'الرئيسية',
  tabExpenses: 'المصاريف',
  tabFund: 'الصندوق',
  tabLoans: 'الديون',
  tabSettle: 'التسوية',
  switchDormRoom: 'تبديل الغرفة',
  returnToHome: 'العودة للصفحة الرئيسية',
  recordTransaction: 'تسجيل عملية',
  addSharedExpense: 'إضافة مصروف مشترك',
  roomBadge: 'غرفة',
  equalSplitDesc: 'تقسيم متساوٍ أو اختيار أعضاء محددين',
  addToGroupFund: 'إضافة إلى صندوق المجموعة',
  adminOrCoAdminBadge: 'مشرف',
  verifyCashDesc: 'تسجيل مبلغ مضاف من طرفك أو من الأعضاء',
  recordPersonalLoan: 'تسجيل دين شخصي',
  oneOnOneBadge: '١ إلى ١',
  privateLoanDesc: 'سلفة شخصية خاصة معزولة عن مصاريف الغرفة',
  settleUpBalances: 'تسوية الحسابات',
  settleDesc: 'حساب من يدين لمن بأقل عدد من التحويلات',

  active: 'نشط',
  roomCodePrefix: 'رمز الغرفة',
  yourRole: 'صلاحيتك',
  mainAdminLabel: 'المشرف الرئيسي',
  coAdminLabel: 'مشرف مساعد',
  roommateMemberLabel: 'عضو الغرفة',
  remainingGroupBalance: 'رصيد المجموعة المتبقي',
  liveBalance: 'الرصيد المباشر',
  collectedMinusSpent: 'إجمالي المجموع − المصروف من الصندوق',
  collected: 'المحصّل',
  totalSpent: 'إجمالي المصروف',
  addExpense: 'إضافة مصروف',
  recentPurchases: 'المشتريات الأخيرة',
  viewAll: (n) => `عرض الكل (${n})`,
  noPurchasesYet: 'لا توجد مشتريات مسجلة بعد. اضغط على "إضافة مصروف" بالأعلى.',
  purchasedBy: 'بواسطة',
  groupFundSource: 'من الصندوق',
  personalPaidSource: 'دفع شخصي',
  groupMembers: 'أعضاء المجموعة',
  shareCodeToJoin: (code) => `شارك الرمز ${code} للانضمام`,
  youBadge: 'أنت',
  given: 'المدفوع',
  recordFund: 'إضافة مبلغ',
  adminAuthorityOnly: 'صلاحية المشرف',
  recordMoneyReceived: 'تسجيل مبلغ مستلم للصندوق',
  recordingFundAs: (name, role) => `تسجيل بواسطة ${name} (${role}). المشرف والمشرف المساعد فقط يمكنهم إضافة الأموال.`,
  selectRoommateGaveMoney: 'اختر العضو الذي قدّم المبلغ:',
  amountGivenBy: (name) => `المبلغ المقدم من ${name}`,
  notes: 'ملاحظات',
  confirmAddToFund: 'تأكيد وإضافة للصندوق',

  quickEntry: 'إدخال سريع',
  whatDidYouBuy: 'ماذا اشتريت؟ (الوصف) *',
  whatBoughtPlaceholder: 'مثال: زيت، أرز، ماء شرب...',
  howMuchCost: 'كم كان السعر؟',
  purchasedByLabel: 'المشتري *',
  dateLabel: 'التاريخ',
  paidUsingGroupMoney: 'دفع من أموال الصندوق المشترك',
  subtractFromFund: (bal) => `خصم من الصندوق (الرصيد: ${bal})`,
  saveExpense: 'حفظ المصروف',

  sharedSpend: 'المصروف المشترك',
  activeCycle: 'الدورة الحالية',
  splitAcrossMembers: (n) => `موزع على ${n} ${n === 1 ? 'عضو' : 'أعضاء'}`,
  youPaid: 'دفعت شخصياً',
  yourShare: 'حصتك',
  netPoolDue: 'الصافي المستحق',
  sharedLedger: 'سجل المصاريف المشتركة',
  itemsInRoom: (n, room) => `${n} عناصر · ${room}`,
  noSharedExpensesYet: 'لا توجد مصاريف مشتركة مسجلة بعد',
  tapAddExpenseHint: (room) => `اضغط "إضافة مصروف" لتسجيل المشتريات المشتركة لغرفة ${room}.`,
  sharedTag: 'مشترك',
  paidBy: (name) => `دفعها ${name}`,
  splitWaysPerEa: (n, amt) => `تقسيم على ${n} · ${amt} للواحد`,
  newSharedExpense: 'مصروف مشترك جديد',
  totalSpentAmount: 'إجمالي المبلغ المصروف',
  perPersonSummary: (amt, n) => `${amt} / للشخص (${n} أعضاء)`,
  descriptionLabel: 'الوصف *',
  descriptionPlaceholder: 'مثال: أرز، طماطم، إنترنت السكن...',
  paymentSourceLabel: 'مصدر الدفع *',
  fundRemainingShort: (amt) => `الصندوق: ${amt}`,
  groupFundTab: 'من الصندوق',
  personalTab: 'دفع شخصي',
  bothMixTab: 'مختلط',
  whoPaidPersonally: 'من دفع من حسابه الشخصي؟',
  fromGroupFund: 'من صندوق المجموعة:',
  personalOutOfPocket: 'مدفوع شخصياً:',
  payerForRemainder: 'دافع المبلغ المتبقي:',
  splitAmong: 'تقسيم على',
  allCount: (n) => `الكل (${n})`,
  custom: 'مخصص',
  excluded: 'مستبعد',
  sharePrefix: (amt) => `الحصة: ${amt}`,
  mixedPay: 'دفع مختلط',
  backSuffix: (amt) => `+${amt} يسترد`,
  dueSuffix: (amt) => `-${amt} عليه`,

  totalCollected: 'إجمالي المجموع',
  fromMembersCount: (n) => `من ${n} ${n === 1 ? 'عضو' : 'أعضاء'}`,
  remainingFund: 'الرصيد المتبقي',
  spentFromFund: (amt) => `المصروف من الصندوق: ${amt}`,
  authorizedAddFund: 'يمكنك إضافة مبلغ من طرفك أو لأي عضو',
  viewOnlyFund: 'عرض فقط (الإضافة للمشرف والمشرف المساعد)',
  addFund: 'إضافة مبلغ',
  membersFundSummary: 'أعضاء الصندوق ومساهماتهم',
  lastAddedBy: (name) => `آخر إضافة بواسطة ${name}`,
  totalGiven: 'إجمالي المدفوع',
  addShort: 'إضافة',
  fundGivenHistory: 'سجل المبالغ المضافة للصندوق',
  entriesCount: (n) => `${n} ${n === 1 ? 'عملية' : 'عمليات'}`,
  noFundsAddedYet: 'لم تتم إضافة أي مبالغ للصندوق بعد.',
  tapAddFundHint: 'اضغط "إضافة مبلغ" بالأعلى للإضافة من طرفك أو من أي عضو.',
  givenByName: (name) => `مقدم من ${name}`,
  addedByName: (name) => `أضافه ${name}`,
  whoGaveMoney: 'من قدّم هذا المبلغ؟',
  noteOptional: 'ملاحظة (اختياري)',
  noteCashPlaceholder: 'مثال: نقداً في الغرفة',

  lentOut: 'أقرضت',
  youOwe: 'عليك دين',
  owedToYou: 'مستحق لك',
  privateOneOnOneDebt: 'دين شخصي ١ إلى ١',
  returnedProgress: (repaid, orig) => `تم استرداد ${repaid} / ${orig}`,
  paidBackProgress: (repaid, orig) => `تم سداد ${repaid} / ${orig}`,
  yourNetLoanPosition: 'صافي موقف الديون الشخصية',
  netOwedToYou: 'الصافي المستحق لك في الديون الشخصية',
  netYouOwe: 'صافي المبلغ الذي تدين به للآخرين',
  allPersonalLoansBalanced: 'جميع الديون الشخصية مسددة',
  newLoan: 'دين جديد',
  netOneOnOneBalances: 'صافي الديون الفردية (١ إلى ١)',
  activeDebtLabel: (amt) => `الديون النشطة: ${amt}`,
  owesWord: 'مدين لـ',
  loanContracts: (n) => `عقود الديون (${n} نشط)`,
  filterAll: 'الكل',
  filterActive: 'النشطة',
  filterSettled: 'المسددة',
  noPersonalLoans: 'لا توجد ديون شخصية مسجلة',
  noFilteredLoans: (f) => `لا توجد ديون ${f}`,
  tapNewLoanHint: 'اضغط "دين جديد" لتسجيل سلفة شخصية منفصلة عن مصاريف الغرفة.',
  settledAgreement: 'اتفاقية مسددة',
  activeAgreement: 'اتفاقية نشطة',
  settled100: 'مسدد ١٠٠٪',
  pctPaid: (pct) => `مدفوع ${pct}%`,
  remaining: 'المتبقي',
  original: 'الأصل',
  returnedWord: 'مسدد',
  leftWord: 'متبقي',
  recordRepayment: 'تسجيل سداد',
  loanAuditLedger: 'سجل تدقيق الديون',
  repaidTotalLabel: (amt) => `إجمالي المسدد: ${amt}`,
  noLoanTransactions: 'لا توجد عمليات ديون مسجلة بعد.',
  loanAgreementTitle: 'اتفاقية دين',
  fullRepaymentTitle: 'سداد كامل',
  partialRepaymentTitle: 'سداد جزئي',
  borrowedFrom: (b, l, desc) => `اقترض ${b} من ${l} · ${desc}`,
  returnedTo: (b, l, note) => `أرجع ${b} إلى ${l}${note ? ` · ${note}` : ''}`,
  originalLabel: (amt) => `الأصل: ${amt}`,
  leftLabel: (amt) => `المتبقي: ${amt}`,
  repaymentAmount: 'مبلغ السداد',
  debtLeftPreview: (debt, ret, left) => `الدين: ${debt} − السداد: ${ret} = المتبقي: ${left}`,
  confirmRepayment: 'تأكيد السداد',
  oneOnOneContract: 'عقد ١ إلى ١',
  recordNewLoan: 'تسجيل دين جديد',
  borrower: 'المقترض',
  lender: 'المُقرض',
  amountLabel: 'المبلغ',
  reasonItem: 'السبب / الغرض *',
  reasonPlaceholder: 'مثال: طباعة ملازم، مصاريف خاصة',
  savePrivateLoan: 'حفظ الدين الشخصي',

  contributionsShort: 'الصندوق',
  expensesShort: 'المصاريف',
  fundLeftShort: 'المتبقي',
  whoOwesWhom: 'من يدين لمن',
  totalDue: (amt) => `إجمالي المستحق: ${amt}`,
  allRoommatesSettled: 'جميع الأعضاء متساوون!',
  nobodyOwesRoom: 'لا يوجد أي عضو مدين حالياً لمصاريف المجموعة المشتركة.',
  paysWord: 'يدفع لـ',
  directPeerSettlement: 'تسوية مباشرة بين الأعضاء',
  markPaid: 'تم الدفع',
  detailedMemberLedger: 'كشف حساب الأعضاء التفصيلي',
  ledgerFormulaHint: 'الصندوق + الشخصي − الحصة',
  shouldReceive: 'يستلم',
  owesRoom: 'عليه دفع',
  balanced: 'متوازن',
  contribShort: 'الصندوق',
  personalShort: 'شخصي',
  fairShareShort: 'الحصة',
  balanceShort: 'الرصيد',
  reportsAuditTrail: 'التقارير وسجل التدقيق',
  permanentHistory: 'سجل دائم',
  filterFund: 'الصندوق',
  filterLoans: 'الديون',
  filterRepayments: 'السداد',
  noAuditRecords: 'لا توجد سجلات مطابقة لهذا التصنيف.',
  recordedWord: 'تم التسجيل',

  memberSettings: 'إعدادات العضو',
  profileGroupAdmin: 'الملف الشخصي وإعدادات المشرف',
  testIdentitySwitcher: 'تبديل الهوية للتجربة',
  roleSimulation: 'محاكاة الصلاحية',
  roleSimDesc: 'بدّل بين الأعضاء للتحقق من أن المشرف والمشرف المساعد فقط يملكون الصلاحيات:',
  personalProfile: 'الملف الشخصي',
  noEmailRequired: 'لا يتطلب بريد إلكتروني',
  updateProfile: 'تحديث الملف الشخصي',
  groupAdminControls: 'تحكم المشرف الرئيسي',
  adminLocked: 'خاص بالمشرف',
  onlyMainAdminDesc: (adminName) =>
    `المشرف الرئيسي (${adminName}) فقط يمكنه تعديل بيانات المجموعة، كلمة المرور، أو تعيين مشرفين مساعدين.`,
  descriptionDormHall: 'الوصف / السكن',
  targetContrib: 'المبلغ المستهدف',
  memberRolesSection: 'صلاحيات الأعضاء (مشرف مساعد / عضو):',
  noOtherMembersJoined: (code) =>
    `لم ينضم أعضاء آخرون بعد. شارك رمز الغرفة (${code}) ليتمكنوا من الانضمام.`,
  makeMember: 'تحويل لعضو',
  makeCoAdmin: 'ترقية لمشرف مساعد',
  saveGroupSettings: 'حفظ إعدادات المجموعة',
  dataAndStorage: 'البيانات والتخزين',
  resetRoomSplitData: 'إعادة ضبط بيانات التطبيق',
  clearsLocalStorage: 'يمسح جميع البيانات المحفوظة على هذا الجهاز',

  settlementRecordedToast: (amt, from, to) => `✅ تم تسجيل تسوية بمبلغ ${amt} من ${from} إلى ${to}!`,
  profileUpdatedToast: '✅ تم تحديث بيانات الملف الشخصي بنجاح!',
  onlyMainAdminSettingsToast: '⚠️ المشرف الرئيسي فقط يمكنه تعديل إعدادات المجموعة.',
  groupSettingsUpdatedToast: '✅ تم تحديث بيانات وإعدادات المجموعة!',
  switchedIdentityToast: (name, role) => `تم التبديل إلى هوية ${name} (${role})`,
  nowMemberToast: (name) => `أصبح ${name} عضواً عادياً الآن.`,
  appointedCoAdminToast: (name) => `تم تعيين ${name} كمشرف مساعد!`,
  resetDataToast: 'تم مسح جميع البيانات المحلية',
  auditTypeLabels: {
    shared_expense: 'مصروف مشترك',
    contribution: 'الصندوق',
    fund_adjustment: 'تعديل الصندوق',
    personal_loan: 'دين شخصي',
    loan_repayment: 'سداد دين',
    settlement: 'تسوية',
    member_joined: 'عضو',
  },

  requestFundApproval: 'طلب موافقة إضافة صندوق',
  approvalRequiredBadge: 'بموافقة',
  requestFundDesc: 'أرسل المبلغ الذي دفعته ليوافق عليه المشرف',
  requestFundBtn: 'طلب إضافة',
  editRequestBtn: 'تعديل',
  cancelRequestBtn: 'إلغاء',
  pendingFundRequests: 'طلبات الصندوق المعلقة',
  yourFundRequests: 'طلبات الصندوق الخاصة بك',
  pendingApprovalBadge: 'بانتظار الموافقة',
  approvedBadge: 'تمت الموافقة',
  declinedBadge: 'مرفوض',
  approveBtn: 'موافقة',
  declineBtn: 'رفض',
  reviewedBy: (name) => `راجعه ${name}`,
  requestFundInfoBanner:
    'لا يمكن للأعضاء إضافة الأموال مباشرة. أرسل طلبك أدناه وسيضاف للصندوق فور موافقة المشرف أو المشرف المساعد.',
  pendingRequestsBanner: (n) =>
    `${n} ${n === 1 ? 'طلب صندوق معلق' : 'طلبات صندوق معلقة'} بانتظار الموافقة`,
  submitFundRequest: 'إرسال الطلب لموافقة المشرف',
  updateFundRequest: 'تحديث الطلب المعلق',
  editFundRequestTitle: 'تعديل طلب الصندوق',
  amountYouGave: 'المبلغ الذي قدمته',
  iLentMoney: 'أنا أقرضت',
  iBorrowedMoney: 'أنا اقترضت',
  loanDirectionLabel: 'دورك في الدين',
  memberPermissionsTitle: 'دورك وصلاحياتك',
  memberAccessDesc:
    'يمكنك تسجيل المصاريف المشتركة، إرسال طلبات إضافة للصندوق لموافقة المشرف، وإدارة ديونك الشخصية.',
  adminAccessDesc:
    'تحكم المشرف الرئيسي: تعديل إعدادات الغرفة، تعيين مشرفين مساعدين، إضافة الأموال مباشرة، والموافقة على الطلبات.',
  coAdminAccessDesc:
    'صلاحية المشرف المساعد: إضافة الأموال مباشرة، الموافقة على طلبات الأعضاء، وإدارة التسويات.',
  leaveRoomBtn: 'العودة لقائمة الغرف',
  newGroupPasswordPlaceholder: 'اتركه فارغاً للإبقاء على الحالية',
  passwordLengthError: (min) => `يجب أن تكون كلمة المرور ${min} أحرف على الأقل.`,
  rateLimitedError: (seconds) => `محاولات فاشلة كثيرة. يرجى الانتظار ${seconds} ثانية قبل المحاولة مرة أخرى.`,
  invalidAmountError: 'يرجى إدخال مبلغ صحيح أكبر من صفر.',
  unauthorizedActionError: 'ليس لديك صلاحية أو انتهت الجلسة.',
  supabaseNotConfiguredError:
    'لم يتم ربط Supabase بعد. أضف متغيرات VITE_SUPABASE_URL و VITE_SUPABASE_ANON_KEY في إعدادات البيئة.',

  loginTab: 'تسجيل الدخول',
  registerTab: 'إنشاء حساب',
  loginTitle: 'مرحباً بعودتك',
  loginDesc: 'سجّل الدخول باسم المستخدم وكلمة المرور للوصول إلى مجموعاتك من هذا الجهاز.',
  registerTitle: 'إنشاء حساب جديد',
  registerDesc: 'سجّل بياناتك الدراسية مرة واحدة لإنشاء غرفة أو الانضمام لمجموعات السكن.',
  fullNameLabel: 'الاسم الكامل *',
  enterFullNamePlaceholder: 'أدخل اسمك الكامل',
  fullNameHelper: 'الاسم الظاهر لزملائك (لا يشترط أن يكون فريداً).',
  usernameLabel: 'اسم المستخدم *',
  chooseUsernamePlaceholder: 'اختر اسم مستخدم فريداً',
  enterUsernamePlaceholder: 'أدخل اسم المستخدم',
  usernameHelper: 'اسم فريد (3 إلى 30 حرفاً: حروف إنجليزية، أرقام، نقطة، _ أو -). لا يتأثر بحالة الأحرف.',
  passwordLabel: 'كلمة المرور *',
  createPasswordPlaceholder: 'أنشئ كلمة مرور',
  enterPasswordPlaceholder: 'أدخل كلمة المرور',
  accountPasswordHelper: '6 أحرف على الأقل. محمية عبر نظام مصادقة Supabase.',
  universityStageLabel: 'المرحلة الجامعية *',
  selectUniversityStagePlaceholder: 'اختر المرحلة',
  universityStageHelper: 'اختر مرحلتك الدراسية الحالية.',
  stageOptions: {
    'Stage 1': 'المرحلة الأولى (Stage 1)',
    'Stage 2': 'المرحلة الثانية (Stage 2)',
    'Stage 3': 'المرحلة الثالثة (Stage 3)',
    'Stage 4': 'المرحلة الرابعة (Stage 4)',
  },
  loginSubmitBtn: 'تسجيل الدخول',
  registerSubmitBtn: 'إنشاء الحساب',
  noAccountPrompt: 'ليس لديك حساب؟',
  haveAccountPrompt: 'لديك حساب بالفعل؟',
  loginSuccessToast: (name) => `أهلاً بعودتك، ${name}!`,
  registerSuccessToast: (name) => `تم إنشاء الحساب! أهلاً بك، ${name}.`,
  loginFieldsRequiredError: 'يرجى إدخال اسم المستخدم وكلمة المرور.',
  registerFieldsRequiredError: 'يرجى إدخال الاسم الكامل واسم المستخدم وكلمة المرور والمرحلة الجامعية.',
  usernameFormatError: 'اسم المستخدم يجب أن يكون 3–30 حرفاً (حروف إنجليزية، أرقام، . _ -).',
  accountPasswordLengthError: 'يجب أن تتكون كلمة المرور من 6 أحرف على الأقل.',
  phoneNumberOptional: 'رقم الهاتف (اختياري)',
  roomNumberOptional: 'رقم الغرفة (اختياري)',
  logOutAccountBtn: 'تسجيل الخروج',
  logOutDesc: 'يخرج من هذا الجهاز فقط ولا يحذف حسابك أو مجموعاتك.',
  localPreviewModeNotice:
    'وضع المعاينة المحلي نشط (لم يتم ربط Supabase بعد). يمكنك تسجيل الدخول أو إنشاء حساب على هذا الجهاز.',
  clerkNotConfiguredNotice:
    'لم يتم إعداد مصادقة Clerk بعد. يرجى إضافة VITE_CLERK_PUBLISHABLE_KEY في متغيرات البيئة.',
  myAccountTitle: 'حسابي',
  usernameReadOnlyLabel: 'اسم المستخدم',
  usernameCannotBeChangedHint: 'لا يمكن تغيير اسم المستخدم.',
  switchAccountBtn: 'تبديل الحساب',
  switchAccountDesc:
    'تسجيل الخروج من هذا الجهاز والدخول بحساب آخر. تبقى الحسابات وعضويات المجموعات محفوظة.',
  switchedAccountToast: 'تم تسجيل الخروج. يمكنك الآن تسجيل الدخول بحساب آخر.',
  myGroupsTitle: 'مجموعاتي',
  noGroupsJoinedYet: 'لم تنضم إلى أي مجموعة بعد. انضم برمز غرفة أو أنشئ مجموعة جديدة أعلاه.',
  membersCountShort: (n) => `${n} ${n === 1 ? 'عضو' : 'أعضاء'}`,
  leaveThisGroupBtn: 'مغادرة هذه المجموعة',
  leaveThisGroupDesc:
    'مغادرة هذه المجموعة فقط. سيبقى حسابك وجميع مجموعاتك الأخرى كما هي.',
  confirmLeaveGroupBtn: 'تأكيد المغادرة',
  cancelActionBtn: 'إلغاء',
  leftGroupSuccessToast: (name) => `تمت مغادرة ${name}. مجموعاتك الأخرى لم تتأثر.`,
  removeMemberBtn: 'إزالة',
  confirmRemoveMemberDesc: (name) =>
    `هل تريد إزالة ${name} من هذه المجموعة؟ سيفقد الوصول لهذه المجموعة فوراً، بينما يبقى حسابه الشخصي ومجموعاته الأخرى وسجلات المجموعة المالية محفوظة.`,
  confirmRemoveBtn: 'تأكيد الإزالة',
  memberRemovedToast: (name) => `تمت إزالة ${name} من هذه المجموعة.`,
  manageMembersSection: 'إدارة الأعضاء',
  coAdminManageMembersDesc:
    'يمكن للمشرف المساعد إزالة الأعضاء العاديين فقط. لا يمكن إزالة المشرف الرئيسي أو مشرف مساعد آخر.',
  transferOwnershipSection: 'نقل الملكية الرئيسية',
  transferOwnershipDesc:
    'انقل صلاحية المشرف الرئيسي إلى عضو آخر في المجموعة. ستصبح عضواً عادياً بعد إتمام النقل.',
  selectNewOwnerPlaceholder: 'اختر المشرف الرئيسي الجديد',
  transferOwnershipBtn: 'نقل الملكية',
  confirmTransferOwnershipDesc: (name) =>
    `هل تريد نقل الملكية الرئيسية إلى ${name}؟ سيصبح ${name} المشرف الرئيسي وستصبح أنت عضواً عادياً.`,
  confirmTransferBtn: 'تأكيد النقل',
  ownershipTransferredToast: (name) => `تم نقل صلاحية المشرف الرئيسي إلى ${name}.`,
  editExpenseTitle: 'تعديل المصروف المشترك',
  updateExpenseBtn: 'تحديث المصروف',
  purchaserLabel: 'المشتري (من قام بالشراء) *',
  purchaserShort: (name) => `اشتراه ${name}`,
  payersShort: (summary) => `الدفع: ${summary}`,
  multiSourceTab: 'متعدد المصادر',
  multipleMembersSplitBtn: 'تقسيم الدفع على عدة أعضاء أو مصادر',
  personalAllocationsLabel: 'مدفوعات الأعضاء الشخصية',
  fillRestBtn: 'أكمل الباقي',
  maxFundBtn: 'المتاح',
  allocatedSummary: (allocated, total) => `الموزع ${allocated} / ${total}`,
  allocationMatchedLabel: 'مطابق للإجمالي',
  allocationRemainingLabel: (amt) => `متبقي للتوزيع: ${amt}`,
  allocationOverLabel: (amt) => `زيادة بمقدار: ${amt}`,
  deleteExpenseBtn: 'حذف',
  confirmDeleteExpenseDesc: (desc) =>
    `هل تريد حذف "${desc}"؟ سيتم عكس المبالغ وإعادة حساب الأرصدة تلقائياً.`,
  confirmDeleteBtn: 'تأكيد الحذف',
  expenseDeletedToast: (desc) => `تم حذف "${desc}" وتحديث الأرصدة.`,
  expenseUpdatedToast: (desc) => `تم تحديث "${desc}"!`,

  submitRepayment: 'تقديم طلب سداد',
  repaymentStatusLabels: {
    pending: 'قيد الانتظار',
    confirmed: 'مؤكد',
    rejected: 'مرفوض',
  },
  confirmBtn: 'تأكيد',
  rejectBtn: 'رفض',
  confirmedPaidLabel: 'المدفوع المؤكد',
  pendingTotalLabel: 'قيد الانتظار',
  availableToRepayLabel: (amt) => `المتاح للتقديم: ${amt}`,
  repaymentHistoryTitle: 'سجل محاولات السداد',
  noRepaymentAttempts: 'لم يتم تقديم أي دفعات سداد بعد.',
  pendingApprovalByLender: (lenderName) =>
    `كامل المبلغ المتبقي بانتظار تأكيد المُقرض (${lenderName}).`,
  awaitingYourConfirmation: 'بانتظار تأكيدك',
  repaymentDateLabel: 'تاريخ السداد',
  futureDateNotAllowedError: 'لا يُسمح باختيار تاريخ مستقبلي. يرجى اختيار اليوم أو تاريخ سابق.',
  backdatedLabel: 'بتاريخ سابق',

  addMoneyToFund: 'إضافة مبلغ إلى الصندوق',
  deductMoneyFromFund: 'خصم مبلغ من الصندوق',
  returnMoneyFromFund: 'إرجاع مبلغ من الصندوق',
  addMoneyShort: 'إضافة مبلغ',
  deductShort: 'خصم',
  returnShort: 'إرجاع',
  adjustmentReasonLabel: 'السبب *',
  adjustmentReasonPlaceholderAdd: 'مثال: دعم رصيد الغرفة، استرداد كهرباء',
  adjustmentReasonPlaceholderDeduct: 'مثال: صيانة طارئة، رسوم أو فرق حساب',
  adjustmentReasonPlaceholderReturn: 'مثال: إرجاع فائض الصندوق للعضو',
  recipientLabel: 'العضو المستلم *',
  selectRecipientPlaceholder: 'اختر المستلم',
  availableBalanceLabel: (amt) => `الرصيد المتاح في الصندوق: ${amt}`,
  fundAdjustmentDateLabel: 'تاريخ العملية',
  fundHistoryTitle: 'سجل عمليات الصندوق',
  fundHistoryFilterAll: 'الكل',
  fundHistoryFilterAdded: 'إضافة',
  fundHistoryFilterDeducted: 'خصم',
  fundHistoryFilterReturned: 'إرجاع',
  fundAddedBadge: 'مبلغ مضاف',
  fundMemberAddedBadge: 'دفع عضو',
  fundDeductedBadge: 'مبلغ مخصوم',
  fundReturnedBadge: 'مبلغ مُرجع',
  addedByLabel: (name) => `أضافه ${name}`,
  deductedByLabel: (name) => `خصمه ${name}`,
  authorizedByLabel: (name) => `بموافقة ${name}`,
  returnedToLabel: (name) => `إلى ${name}`,
  reasonPrefix: (reason) => `السبب: ${reason}`,
  insufficientFundError: (available) =>
    `المبلغ يتجاوز الرصيد المتاح في الصندوق (${available}).`,
  reasonRequiredError: 'يرجى كتابة سبب واضح لهذه العملية.',
  confirmAddMoneyBtn: 'تأكيد الإضافة للصندوق',
  confirmDeductMoneyBtn: 'تأكيد الخصم من الصندوق',
  confirmReturnMoneyBtn: 'تأكيد إرجاع المبلغ',
  balanceAfterPreview: (current, delta, after) => `${current} ${delta} = ${after}`,
  fundReturnsShort: 'مُرجع',
  adjustedFundNetHint: (added, out) => `إضافة: +${added} · سحب/إرجاع: -${out}`,

  accountExpiresLabel: 'ينتهي الحساب في',
  accountExpiresHelper:
    'يُحدد بشكل دائم عند التسجيل (31 تموز من آخر سنة دراسية)، ولا يُمدد عند تعديل المرحلة.',
  accountExpiredError:
    'انتهت صلاحية هذا الحساب الجامعي ولم يعد بإمكانه الوصول إلى RoomSplit.',
  stageRemainingYearsHint: (expiryLabel) => `تاريخ انتهاء الحساب الدائم: ${expiryLabel}`,

  expenseAmountRequiredError: 'يرجى إدخال مبلغ صحيح للمصروف.',
  expenseDescriptionRequiredError: 'يرجى إدخال وصف المصروف.',
  expenseParticipantRequiredError: 'يرجى تحديد عضو واحد على الأقل مشارك في هذا المصروف.',
  expensePayerRequiredError: 'يرجى تحديد من دفع هذا المصروف.',
  expenseFundAllocInvalidError: 'لا يمكن أن يكون مبلغ الصندوق سالباً أو غير صالح.',
  expenseMemberAllocInvalidError: (name) =>
    `مبلغ دفع غير صالح للعضو ${name}. القيم السالبة غير مسموحة.`,
  expenseAllocationMismatchError: (allocated, total, currency) =>
    `إجمالي التوزيع (${allocated} ${currency}) يجب أن يساوي تماماً ${total} ${currency}.`,
  repaymentAmountInvalidError: 'يرجى إدخال مبلغ سداد صحيح.',
  repaymentExceedsBalanceError: (available, currency) =>
    `المبلغ يتجاوز الرصيد المتبقي المتاح (${available} ${currency}).`,
  loanSamePersonError: 'يجب أن يكون المقترض والمُقرض شخصين مختلفين.',
  loanAmountInvalidError: 'يرجى إدخال مبلغ دين صحيح.',
  loanDescriptionRequiredError: 'يرجى إدخال سبب أو وصف للدين.',
  welcomeBackShort: 'مرحباً بعودتك',
  yourBalanceLabel: 'رصيدك',
  groupFundLeftLabel: 'المتبقي في الصندوق',
  analyticsLabel: 'التحليلات',
  sixDigitPinLabel: 'الرمز وكلمة المرور',
  myDormGroupsTitle: 'غرفي ومجموعاتي',
  archivedBadge: 'مؤرشف',
  totalSpendLabel: 'إجمالي الإنفاق',
  switchToGroup: (name) => `التبديل إلى ${name}`,
  copyGroupCodeTitle: 'نسخ رمز المجموعة',
  copiedCodeToast: (code) => `تم نسخ الرمز ${code}!`,
  sharedDormRoomFallback: 'غرفة سكن مشتركة',
  roomCreatedCodeToast: (name, code) => `تم إنشاء غرفة "${name}"! الرمز: ${code}`,
  joinedGroupSuccessToast: 'تم الانضمام إلى المجموعة بنجاح!',
  createNewRoomTitle: 'إنشاء غرفة جديدة',
  becomeMainAdminHint: 'ستصبح تلقائياً المشرف الرئيسي',
  joinExistingRoomTitle: 'الانضمام لغرفة موجودة',
  enterCodePasswordHint: 'أدخل الرمز وكلمة المرور من زميلك',
  roomSplitCodeLabel: 'رمز RoomSplit *',
  expectedContribPerMember: (currency) => `المساهمة المتوقعة لكل عضو (${currency})`,
  verifyAndEnterGroup: 'تحقق ودخول المجموعة',
  yourRoomProfileLabel: 'ملفك في الغرفة',
  roommateCountSummary: (room, count, currency) =>
    `${room} · ${count} ${count === 1 ? 'عضو' : 'أعضاء'} · سجل ${currency}`,
  enterGroupLabel: (name) => `دخول ${name}`,
  switchedActiveGroupToast: (name) => `تم التبديل إلى ${name}`,
  ledgerLabel: 'السجل',

  groupFundsSectionTitle: 'صناديق المجموعة',
  primaryFundBadge: 'أساسي',
  additionalFundBadge: 'إضافي',
  newFundBtn: 'صندوق جديد',
  customizeFundBtn: 'تخصيص',
  customizeFundModalTitle: 'تخصيص إعدادات الصندوق',
  createAdditionalFundTitle: 'إنشاء صندوق إضافي',
  fundNameLabel: 'اسم الصندوق *',
  fundNamePlaceholder: 'مثال: صندوق المطبخ، الإنترنت والكهرباء',
  fundDescriptionLabel: 'الوصف (اختياري)',
  fundDescriptionPlaceholder: 'الغرض من هذا الصندوق...',
  contributionModeLabel: 'نظام المساهمة',
  modeEqualLabel: 'متساوٍ',
  modeCustomLabel: 'مخصص',
  modeFlexibleLabel: 'مرن',
  defaultTargetPerMemberLabel: (currency) => `المبلغ المتوقع لكل عضو (${currency})`,
  customMemberTargetsLabel: 'المبالغ المخصصة لكل عضو',
  customizationReasonLabel: 'السبب / ملاحظة (اختياري)',
  customizationReasonPlaceholder: 'مثال: تحديث مبلغ المساهمة للفصل الثاني',
  saveFundSettingsBtn: 'حفظ إعدادات الصندوق',
  initialDepositLabel: (currency) => `إيداع أولي (${currency}) (اختياري)`,
  initialDepositReasonLabel: 'سبب الإيداع الأولي',
  createFundSubmitBtn: 'إنشاء صندوق إضافي',
  fundNameRequiredError: 'يرجى إدخال اسم صحيح للصندوق.',
  fundNameDuplicateError: 'يوجد صندوق بهذا الاسم بالفعل في هذه المجموعة.',
  memberTargetBadge: (amt) => `المطلوب: ${amt}`,
  flexibleTargetLabel: 'مرن (بدون مبلغ ثابت)',
  fundAvailableShort: (amt) => `المتاح: ${amt}`,
  selectFundLabel: 'الصندوق',
  payFromWhichFundLabel: 'الدفع من صندوق',
  manageMemberBtn: 'إدارة',
  manageMemberFundTitle: 'إدارة صندوق العضو',
  managingMemberBanner: (name) => `صندوق العضو: ${name}`,
  actingAdminBanner: (name) => `بواسطة المشرف الرئيسي: ${name}`,
  memberActionAddLabel: 'إضافة',
  memberActionDeductLabel: 'خصم',
  memberActionSetTargetLabel: 'تحديد المبلغ',
  memberCurrentContribLabel: (amt) => `المساهمة في هذا الصندوق: ${amt}`,
  memberTargetAmountLabel: (currency) => `المبلغ المتوقع (${currency})`,
  memberManageReasonPlaceholder: 'مثال: دفعة نقدية، تصحيح، حصة مخصصة...',
  confirmMemberAddBtn: 'إضافة لصندوق العضو',
  confirmMemberDeductBtn: 'خصم من صندوق العضو',
  confirmMemberTargetBtn: 'حفظ المبلغ المطلوب',
  fundHistoryFilterCustomized: 'تخصيصات',
  fundCustomizedBadge: 'مخصص',
  memberDeductBadge: 'خصم من عضو',
  memberFundAffectedLabel: (name) => `صندوق العضو: ${name}`,
  customizedByLabel: (name) => `تم التحديث بواسطة ${name}`,

  signingInLabel: 'جاري تسجيل الدخول...',
  creatingAccountLabel: 'جاري إنشاء الحساب...',
  creatingLabel: 'جاري الإنشاء...',
  joiningLabel: 'جاري الانضمام...',
  savingLabel: 'جاري الحفظ...',
  processingLabel: 'جاري المعالجة...',
  signingOutLabel: 'جاري تسجيل الخروج...',

  writtenOffBadge: 'شطب دين',
  writtenOffAgreement: 'تم شطبه (عضو مغادر)',
  writtenOffAmountLabel: (amt) => `المبلغ المشطوب: ${amt}`,
  totalWrittenOffLabel: (amt) => `المشطوب: ${amt}`,
  departedWriteOffsTitle: 'تسويات الأعضاء المغادرين',
  uncollectibleDebtLabel: 'دين غير قابل للتحصيل',
  forfeitedCreditLabel: 'رصيد متنازل عنه',
  loanWrittenOffLabel: 'قرض مشطوب',
  departedLedgerCleanLabel: 'مسوّى بالكامل',
  formerMemberLabel: 'عضو سابق',
  departedExpenseLockedHint:
    'يتضمن هذا المصروف عضواً سابقاً. يمكن تعديل الوصف والتاريخ فقط للحفاظ على دقة أرصدة الأعضاء الباقين.',
};

export function getTranslationsForLanguage(lang: Language): Translations {
  if (lang === 'ckb') return ckb;
  if (lang === 'ar') return ar;
  return en;
}

interface LanguageContextType {
  language: Language;
  setLanguage: (lang: Language) => void;
  toggleLanguage: () => void;
  isRTL: boolean;
  t: Translations;
}

const LanguageContext = createContext<LanguageContextType | undefined>(undefined);

export const LanguageProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [language, setLanguageState] = useState<Language>(() => {
    try {
      const saved = localStorage.getItem(LANGUAGE_STORAGE_KEY);
      if (saved === 'en' || saved === 'ckb' || saved === 'ar') return saved;
      return 'en';
    } catch {
      return 'en';
    }
  });

  useEffect(() => {
    const isRTL = isRTLLanguage(language);
    document.documentElement.dir = isRTL ? 'rtl' : 'ltr';
    document.documentElement.lang = language;
    try {
      localStorage.setItem(LANGUAGE_STORAGE_KEY, language);
    } catch {
      // Ignore storage errors
    }
  }, [language]);

  const setLanguage = (lang: Language) => setLanguageState(lang);
  const toggleLanguage = () =>
    setLanguageState((prev) => (prev === 'en' ? 'ckb' : prev === 'ckb' ? 'ar' : 'en'));
  const isRTL = isRTLLanguage(language);
  const t = getTranslationsForLanguage(language);

  return (
    <LanguageContext.Provider value={{ language, setLanguage, toggleLanguage, isRTL, t }}>
      {children}
    </LanguageContext.Provider>
  );
};

export const useLanguage = (): LanguageContextType => {
  const ctx = useContext(LanguageContext);
  if (!ctx) {
    throw new Error('useLanguage must be used within a LanguageProvider');
  }
  return ctx;
};
