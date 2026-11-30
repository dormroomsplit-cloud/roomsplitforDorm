import type {
  ActivityItem,
  Contribution,
  CreateAdditionalFundInput,
  CustomizeFundInput,
  DepartedMemberWriteOff,
  DepartedWriteOffType,
  Expense,
  ExpenseInput,
  FundAdjustment,
  FundAdjustmentType,
  FundRequest,
  Group,
  GroupFund,
  GroupSettingsUpdateInput,
  LifecycleCleanupReport,
  LifecycleMembershipRemovalPlan,
  LifecycleOwnershipTransferPlan,
  LoanRepayment,
  ManageMemberFundInput,
  Member,
  PersonalLoan,
  SettlementTransfer,
  UniversityStage,
  UserAccount,
} from '../types';
import type { HydratedGroupBundle } from './supabaseService';
import {
  calculateGroupFinancialSummary,
  calculateGroupFundBreakdowns,
  getMemberEffectiveExpectedTarget,
} from '../utils/calculations';
import {
  validateCreateAdditionalFundPayload,
  validateCustomizeFundPayload,
  validateExpenseDelete,
  validateExpenseEdit,
  validateExpensePayload,
  validateFundAdjustmentPayload,
  validateLoanPayload,
  validateLoanRepaymentPayload,
  validateLoanRepaymentReview,
  validateLoanRepaymentSubmission,
  validateManageMemberFundPayload,
  validateSettlementPayload,
} from '../data/storeLogic';
import {
  calculateAccountExpiryDate,
  checkJoinRateLimit,
  clearJoinRateLimit,
  generateRoomCode,
  generateSecureId,
  getTodayIsoDate,
  hashGroupPassword,
  isAccountExpired,
  isValidUniversityStage,
  recordFailedJoinAttempt,
  sanitizePhone,
  sanitizeText,
  validateAccountPassword,
  validateDescription,
  validateFinancialAmount,
  validateUsername,
  verifyGroupPassword,
} from '../utils/security';
import {
  canApproveFundRequests,
  canDirectAddFund,
  canEditGroupSettings,
  canManageCoAdmins,
  canMarkSettlementPaid,
  canRemoveGroupMember,
  canTransferMainOwnership,
  isMainAdmin,
} from '../utils/permissions';

const PREVIEW_DB_KEY = 'roomsplit_preview_db_v1';
const PREVIEW_SESSION_KEY = 'roomsplit_preview_session_v1';

interface PreviewUserRecord {
  id: string;
  name: string;
  username: string;
  normalizedUsername: string;
  universityStage: UniversityStage;
  accountExpiresAt?: string;
  lastActivityAt?: string;
  forceLogoutAfter?: string;
  phone: string;
  roomNumber: string;
  passwordHash: string;
  passwordSalt: string;
  createdAt: string;
}

interface PreviewGroupRecord extends Group {
  passwordHash: string;
  passwordSalt: string;
  createdAt: string;
  lastActivityAt?: string;
}

interface PreviewDatabase {
  users: PreviewUserRecord[];
  groups: PreviewGroupRecord[];
  groupFunds: GroupFund[];
  contributions: Contribution[];
  fundRequests: FundRequest[];
  fundAdjustments: FundAdjustment[];
  expenses: Expense[];
  loans: PersonalLoan[];
  settlementTransfers: SettlementTransfer[];
  activities: ActivityItem[];
  departedWriteOffs: DepartedMemberWriteOff[];
}

/**
 * Pre-seeded starter account (salted PBKDF2-SHA256 hash only — zero plain-text passwords stored).
 */
const STARTER_PREVIEW_USER: PreviewUserRecord = {
  id: 'preview-user-emaan-001',
  name: 'Emaan Abdullah',
  username: 'emaan',
  normalizedUsername: 'emaan',
  universityStage: 'Stage 2',
  accountExpiresAt: '2029-07-31',
  phone: '',
  roomNumber: '',
  passwordSalt: 'a1b2c3d4e5f60718293a4b5c6d7e8f90',
  passwordHash: '7d5017bcfc6de13127963c34feb1e05f6c2ad38091b144c870e59f2fe50a589d',
  createdAt: '2026-11-13T00:00:00.000Z',
  lastActivityAt: '2026-11-13T00:00:00.000Z',
};

interface PreviewSessionRecord {
  userId: string;
  issuedAt: string;
}

let memoryDbFallback: PreviewDatabase | null = null;
let memorySessionFallback: PreviewSessionRecord | null = null;

function createDefaultDb(): PreviewDatabase {
  return {
    users: [{ ...STARTER_PREVIEW_USER }],
    groups: [],
    groupFunds: [],
    contributions: [],
    fundRequests: [],
    fundAdjustments: [],
    expenses: [],
    loans: [],
    settlementTransfers: [],
    activities: [],
    departedWriteOffs: [],
  };
}

function applyOneTimePreviewExpiryBackfill(db: PreviewDatabase): boolean {
  let mutated = false;
  for (const u of db.users) {
    if (!u.accountExpiresAt) {
      const stage: UniversityStage = isValidUniversityStage(u.universityStage)
        ? u.universityStage
        : 'Stage 1';
      u.accountExpiresAt = calculateAccountExpiryDate(stage, u.createdAt);
      mutated = true;
    }
    if (!u.lastActivityAt) {
      u.lastActivityAt = u.createdAt || new Date().toISOString();
      mutated = true;
    }
  }
  for (const g of db.groups) {
    if (!g.lastActivityAt) {
      g.lastActivityAt = g.createdAt || new Date().toISOString();
      mutated = true;
    }
  }
  return mutated;
}

function ensurePrimaryFundForGroup(db: PreviewDatabase, group: PreviewGroupRecord): GroupFund {
  const existing = db.groupFunds.find((f) => f.groupId === group.id && f.isPrimary);
  if (existing) return existing;
  const created: GroupFund = {
    id: generateSecureId('fund'),
    groupId: group.id,
    name: 'Main Group Fund',
    description: group.description,
    isPrimary: true,
    contributionMode: 'equal',
    expectedContributionPerMember: group.expectedContributionPerMember ?? 10000,
    memberTargets: {},
    createdById: group.mainAdminId,
    updatedById: group.mainAdminId,
    createdAt: group.createdAt || new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
  db.groupFunds.push(created);
  return created;
}

function ensurePrimaryFundsForAllGroups(db: PreviewDatabase): boolean {
  let mutated = false;
  for (const g of db.groups) {
    if (!db.groupFunds.some((f) => f.groupId === g.id && f.isPrimary)) {
      ensurePrimaryFundForGroup(db, g);
      mutated = true;
    }
  }
  return mutated;
}

function loadPreviewDb(): PreviewDatabase {
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      const raw = window.localStorage.getItem(PREVIEW_DB_KEY);
      if (raw) {
        const parsed = JSON.parse(raw) as Partial<PreviewDatabase>;
        if (parsed && Array.isArray(parsed.users)) {
          const users = [...parsed.users];
          if (!users.some((u) => u.normalizedUsername === STARTER_PREVIEW_USER.normalizedUsername)) {
            users.unshift({ ...STARTER_PREVIEW_USER });
          }
          const loaded: PreviewDatabase = {
            users,
            groups: Array.isArray(parsed.groups) ? parsed.groups : [],
            groupFunds: Array.isArray(parsed.groupFunds) ? parsed.groupFunds : [],
            contributions: Array.isArray(parsed.contributions) ? parsed.contributions : [],
            fundRequests: Array.isArray(parsed.fundRequests) ? parsed.fundRequests : [],
            fundAdjustments: Array.isArray(parsed.fundAdjustments) ? parsed.fundAdjustments : [],
            expenses: Array.isArray(parsed.expenses) ? parsed.expenses : [],
            loans: Array.isArray(parsed.loans) ? parsed.loans : [],
            settlementTransfers: Array.isArray(parsed.settlementTransfers)
              ? parsed.settlementTransfers
              : [],
            activities: Array.isArray(parsed.activities) ? parsed.activities : [],
            departedWriteOffs: Array.isArray(parsed.departedWriteOffs)
              ? parsed.departedWriteOffs
              : [],
          };
          const expiryBackfilled = applyOneTimePreviewExpiryBackfill(loaded);
          const fundsBackfilled = ensurePrimaryFundsForAllGroups(loaded);
          if (expiryBackfilled || fundsBackfilled) {
            savePreviewDb(loaded);
          }
          return loaded;
        }
      }
    }
  } catch {
    // Fall back to in-memory store if storage is blocked
  }

  if (!memoryDbFallback) {
    memoryDbFallback = createDefaultDb();
    savePreviewDb(memoryDbFallback);
  }
  return memoryDbFallback;
}

function savePreviewDb(db: PreviewDatabase): void {
  memoryDbFallback = db;
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      window.localStorage.setItem(PREVIEW_DB_KEY, JSON.stringify(db));
    }
  } catch {
    // Ignore storage quota / privacy restrictions
  }
}

function readPreviewSession(): PreviewSessionRecord | null {
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      const raw = window.localStorage.getItem(PREVIEW_SESSION_KEY);
      if (!raw) return null;
      if (raw.startsWith('{')) {
        const parsed = JSON.parse(raw) as Partial<PreviewSessionRecord>;
        if (parsed && typeof parsed.userId === 'string' && parsed.userId) {
          return {
            userId: parsed.userId,
            issuedAt: typeof parsed.issuedAt === 'string' ? parsed.issuedAt : '',
          };
        }
        return null;
      }
      return { userId: raw, issuedAt: '' };
    }
  } catch {
    // Ignore
  }
  return memorySessionFallback;
}

function readPreviewSessionUserId(): string | null {
  return readPreviewSession()?.userId ?? null;
}

function writePreviewSessionUserId(userId: string | null, issuedAt?: string): void {
  const nextSession = userId
    ? { userId, issuedAt: issuedAt || new Date().toISOString() }
    : null;
  memorySessionFallback = nextSession;
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      if (nextSession) {
        window.localStorage.setItem(PREVIEW_SESSION_KEY, JSON.stringify(nextSession));
      } else {
        window.localStorage.removeItem(PREVIEW_SESSION_KEY);
      }
    }
  } catch {
    // Ignore
  }
}

function toUserAccount(u: PreviewUserRecord): UserAccount {
  return {
    id: u.id,
    name: u.name,
    username: u.username,
    universityStage: u.universityStage,
    accountExpiresAt: u.accountExpiresAt,
    lastActivityAt: u.lastActivityAt || u.createdAt,
    forceLogoutAfter: u.forceLogoutAfter,
    phone: u.phone,
    roomNumber: u.roomNumber,
    createdAt: u.createdAt,
  };
}

function stripGroupSecrets(g: PreviewGroupRecord): Group {
  const { passwordHash: _h, passwordSalt: _s, createdAt: _c, ...publicGroup } = g;
  return {
    ...publicGroup,
    lastActivityAt: g.lastActivityAt || g.createdAt,
  };
}

function touchPreviewActivity(
  db: PreviewDatabase,
  groupId: string | null | undefined,
  actorUserId: string | null | undefined,
  timestampIso?: string
): void {
  const nowIso = timestampIso || new Date().toISOString();
  if (groupId) {
    const grp = db.groups.find((g) => g.id === groupId);
    if (grp) {
      grp.lastActivityAt = nowIso;
    }
  }
  if (actorUserId) {
    const usr = db.users.find((u) => u.id === actorUserId);
    if (usr) {
      usr.lastActivityAt = nowIso;
    }
  }
}

function toUtcDatePart(isoTimestamp: string | undefined): string {
  if (!isoTimestamp) return '1970-01-01';
  const ms = Date.parse(isoTimestamp);
  if (!Number.isFinite(ms)) return '1970-01-01';
  return new Date(ms).toISOString().slice(0, 10);
}

function subtractCalendarMonthsUtcDate(isoDate: string, months: number): string {
  const [yStr, mStr, dStr] = isoDate.split('-');
  const y = Number(yStr);
  const m = Number(mStr);
  const d = Number(dStr);
  const totalMonths = y * 12 + (m - 1) - months;
  const targetY = Math.floor(totalMonths / 12);
  const targetM0 = ((totalMonths % 12) + 12) % 12;
  const maxDay = new Date(Date.UTC(targetY, targetM0 + 1, 0)).getUTCDate();
  const clampedDay = Math.min(d, maxDay);
  return `${String(targetY).padStart(4, '0')}-${String(targetM0 + 1).padStart(2, '0')}-${String(
    clampedDay
  ).padStart(2, '0')}`;
}

export async function previewSetActivityTimestampsForTest(input: {
  userId?: string;
  userLastActivityAt?: string;
  userCreatedAt?: string;
  groupId?: string;
  groupLastActivityAt?: string;
  groupCreatedAt?: string;
}): Promise<void> {
  const db = loadPreviewDb();
  if (input.userId) {
    const usr = db.users.find((u) => u.id === input.userId);
    if (usr) {
      if (input.userLastActivityAt !== undefined) usr.lastActivityAt = input.userLastActivityAt;
      if (input.userCreatedAt !== undefined) usr.createdAt = input.userCreatedAt;
    }
  }
  if (input.groupId) {
    const grp = db.groups.find((g) => g.id === input.groupId);
    if (grp) {
      if (input.groupLastActivityAt !== undefined) grp.lastActivityAt = input.groupLastActivityAt;
      if (input.groupCreatedAt !== undefined) grp.createdAt = input.groupCreatedAt;
    }
  }
  savePreviewDb(db);
}

export async function previewGetCurrentSessionAndProfile(asOfDate?: string): Promise<{
  userId: string | null;
  profile: UserAccount | null;
}> {
  const session = readPreviewSession();
  if (!session?.userId) return { userId: null, profile: null };

  const db = loadPreviewDb();
  const user = db.users.find((u) => u.id === session.userId);
  if (!user || isAccountExpired(user.accountExpiresAt, asOfDate)) {
    writePreviewSessionUserId(null);
    return { userId: null, profile: null };
  }

  if (user.forceLogoutAfter) {
    const forceMs = Date.parse(user.forceLogoutAfter);
    const issuedMs = session.issuedAt ? Date.parse(session.issuedAt) : 0;
    if (Number.isFinite(forceMs) && (!Number.isFinite(issuedMs) || issuedMs <= forceMs)) {
      writePreviewSessionUserId(null);
      return { userId: null, profile: null };
    }
  }

  return { userId: user.id, profile: toUserAccount(user) };
}

export async function previewRegisterAccount(
  fullName: string,
  username: string,
  password: string,
  universityStage: UniversityStage,
  registeredAtOverride?: string
): Promise<{ success: boolean; account?: UserAccount; message?: string }> {
  const cleanName = sanitizeText(fullName, 80);
  if (!cleanName) {
    return { success: false, message: 'Please enter your full name.' };
  }

  const usernameCheck = validateUsername(username);
  if (!usernameCheck.valid) {
    return {
      success: false,
      message:
        usernameCheck.reason === 'too_short' || usernameCheck.reason === 'too_long'
          ? 'Username must be between 3 and 30 characters.'
          : 'Username can only contain letters, numbers, dots, underscores, and hyphens.',
    };
  }

  const passCheck = validateAccountPassword(password);
  if (!passCheck.valid) {
    return {
      success: false,
      message:
        passCheck.reason === 'too_long'
          ? 'Password is too long.'
          : 'Password must be at least 6 characters long.',
    };
  }

  if (!isValidUniversityStage(universityStage)) {
    return { success: false, message: 'Please select your university stage (Stage 1–Stage 4).' };
  }

  const db = loadPreviewDb();
  if (db.users.some((u) => u.normalizedUsername === usernameCheck.normalized)) {
    return {
      success: false,
      message: 'This username is already taken. Please choose another one.',
    };
  }

  const hashed = await hashGroupPassword(password);
  const createdAtIso =
    registeredAtOverride && Number.isFinite(Date.parse(registeredAtOverride))
      ? new Date(registeredAtOverride).toISOString()
      : new Date().toISOString();
  const accountExpiresAt = calculateAccountExpiryDate(universityStage, createdAtIso);

  const newUser: PreviewUserRecord = {
    id: generateSecureId('preview-user'),
    name: cleanName,
    username: usernameCheck.clean,
    normalizedUsername: usernameCheck.normalized,
    universityStage,
    accountExpiresAt,
    phone: '',
    roomNumber: '',
    passwordHash: hashed.hash,
    passwordSalt: hashed.salt,
    createdAt: createdAtIso,
    lastActivityAt: createdAtIso,
  };

  db.users.push(newUser);
  savePreviewDb(db);
  writePreviewSessionUserId(newUser.id);

  return { success: true, account: toUserAccount(newUser) };
}

export async function previewLoginAccount(
  username: string,
  password: string,
  asOfDate?: string
): Promise<{ success: boolean; account?: UserAccount; message?: string }> {
  const normalized = username.trim().toLowerCase();
  if (!normalized || !password) {
    return { success: false, message: 'Please enter both username and password.' };
  }

  const db = loadPreviewDb();
  const user = db.users.find((u) => u.normalizedUsername === normalized);
  if (!user) {
    return { success: false, message: 'Invalid username or password.' };
  }

  if (isAccountExpired(user.accountExpiresAt, asOfDate)) {
    return {
      success: false,
      message: 'This university account has expired and can no longer access RoomSplit.',
    };
  }

  const valid = await verifyGroupPassword(password, user.passwordHash, user.passwordSalt);
  if (!valid) {
    return { success: false, message: 'Invalid username or password.' };
  }

  const forceMs = user.forceLogoutAfter ? Date.parse(user.forceLogoutAfter) : 0;
  const issuedMs = Math.max(Date.now(), Number.isFinite(forceMs) ? forceMs + 1 : 0);
  writePreviewSessionUserId(user.id, new Date(issuedMs).toISOString());
  return { success: true, account: toUserAccount(user) };
}

export async function previewSignOut(): Promise<void> {
  writePreviewSessionUserId(null);
}

export async function previewUpdateProfile(
  userId: string,
  name: string,
  phone: string,
  roomNumber: string,
  universityStage?: UniversityStage
): Promise<{ success: boolean; account?: UserAccount; message?: string }> {
  const db = loadPreviewDb();
  const user = db.users.find((u) => u.id === userId);
  if (!user) {
    return { success: false, message: 'Please log in first.' };
  }
  if (isAccountExpired(user.accountExpiresAt)) {
    return {
      success: false,
      message: 'This university account has expired and can no longer access RoomSplit.',
    };
  }

  const cleanName = sanitizeText(name, 80);
  if (!cleanName) {
    return { success: false, message: 'Full name is required.' };
  }
  const cleanPhone = sanitizePhone(phone);
  const cleanRoom = sanitizeText(roomNumber, 40);
  const nextStage = isValidUniversityStage(universityStage) ? universityStage : user.universityStage;

  user.name = cleanName;
  user.phone = cleanPhone;
  user.roomNumber = cleanRoom;
  user.universityStage = nextStage;

  // Sync display fields across groups this user belongs to
  for (const grp of db.groups) {
    for (const m of grp.members) {
      if (m.id === userId) {
        m.name = cleanName;
        m.phone = cleanPhone;
        m.roomNumber = cleanRoom;
        m.universityStage = nextStage;
      }
    }
  }
  for (const c of db.contributions) {
    if (c.memberId === userId) c.memberName = cleanName;
  }
  for (const r of db.fundRequests) {
    if (r.memberId === userId) r.memberName = cleanName;
  }

  savePreviewDb(db);
  return { success: true, account: toUserAccount(user) };
}

export async function previewFetchUserGroupsAndData(userId: string): Promise<HydratedGroupBundle> {
  const db = loadPreviewDb();
  const myGroups = db.groups.filter((g) => g.members.some((m) => m.id === userId));
  const myGroupIds = new Set(myGroups.map((g) => g.id));

  return {
    groups: myGroups.map(stripGroupSecrets),
    groupFunds: db.groupFunds.filter((f) => myGroupIds.has(f.groupId)),
    contributions: db.contributions.filter((c) => myGroupIds.has(c.groupId)),
    fundRequests: db.fundRequests.filter((r) => myGroupIds.has(r.groupId)),
    fundAdjustments: db.fundAdjustments.filter((a) => myGroupIds.has(a.groupId)),
    expenses: db.expenses.filter((e) => myGroupIds.has(e.groupId)),
    loans: db.loans
      .filter((l) => myGroupIds.has(l.groupId))
      .map((l) => ({
        ...l,
        repayments: Array.isArray(l.repayments)
          ? l.repayments.map((r) => ({
              ...r,
              status:
                r.status === 'pending' || r.status === 'rejected'
                  ? r.status
                  : 'confirmed',
            }))
          : [],
      })),
    settlementTransfers: db.settlementTransfers.filter((s) => myGroupIds.has(s.groupId)),
    activities: db.activities.filter((a) => myGroupIds.has(a.groupId)),
    departedWriteOffs: db.departedWriteOffs.filter((w) => myGroupIds.has(w.groupId)),
  };
}

export async function previewCreateGroup(
  userId: string,
  name: string,
  password: string,
  initialFund: number,
  currency: 'IQD' | 'USD' | 'EUR',
  description: string
): Promise<{ success: boolean; groupId?: string; message?: string }> {
  const db = loadPreviewDb();
  const user = db.users.find((u) => u.id === userId);
  if (!user) return { success: false, message: 'Please log in first.' };
  if (isAccountExpired(user.accountExpiresAt)) {
    return {
      success: false,
      message: 'This university account has expired and can no longer access RoomSplit.',
    };
  }

  const descCheck = validateDescription(description, { required: false });
  if (!descCheck.valid) {
    return { success: false, message: descCheck.message || 'Please enter a valid description.' };
  }
  const cleanDescription = descCheck.value || undefined;

  const hashed = await hashGroupPassword(password);
  const code = generateRoomCode(db.groups.map((g) => g.code));
  const groupId = generateSecureId('grp');
  const today = getTodayIsoDate();

  const adminMember: Member = {
    id: user.id,
    name: user.name,
    username: user.username,
    universityStage: user.universityStage,
    accountExpiresAt: user.accountExpiresAt,
    joinedAt: new Date().toISOString(),
    phone: user.phone,
    roomNumber: user.roomNumber,
    role: 'main_admin',
  };

  const nowIso = new Date().toISOString();
  const newGroup: PreviewGroupRecord = {
    id: groupId,
    name,
    code,
    initialFund: initialFund || 0,
    description: cleanDescription,
    currency,
    mainAdminId: user.id,
    coAdminIds: [],
    members: [adminMember],
    expectedContributionPerMember: 10000,
    isArchived: false,
    passwordHash: hashed.hash,
    passwordSalt: hashed.salt,
    createdAt: nowIso,
    lastActivityAt: nowIso,
  };

  db.groups.unshift(newGroup);
  db.groupFunds.push({
    id: generateSecureId('fund'),
    groupId,
    name: 'Main Group Fund',
    description: cleanDescription,
    isPrimary: true,
    contributionMode: 'equal',
    expectedContributionPerMember: 10000,
    memberTargets: {},
    createdById: user.id,
    createdByName: user.name,
    updatedById: user.id,
    updatedByName: user.name,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  });
  db.contributions.push({
    id: generateSecureId('contrib'),
    groupId,
    memberId: user.id,
    memberName: user.name,
    expectedAmount: 10000,
    confirmedAmount: 0,
    status: 'pending',
  });
  if (initialFund > 0) {
    db.activities.unshift({
      id: generateSecureId('act'),
      groupId,
      type: 'contribution',
      title: 'Initial Group Fund',
      description: `${user.name} created ${name}`,
      amount: initialFund,
      actorName: user.name,
      targetName: user.name,
      date: today,
      timestamp: Date.now(),
    });
  }

  touchPreviewActivity(db, groupId, user.id, nowIso);
  savePreviewDb(db);
  return { success: true, groupId };
}

export async function previewJoinGroup(
  userId: string,
  code: string,
  password: string
): Promise<{
  success: boolean;
  groupId?: string;
  message?: string;
  retryAfterSeconds?: number;
}> {
  const rate = checkJoinRateLimit(code);
  if (!rate.allowed) {
    return {
      success: false,
      retryAfterSeconds: rate.retryAfterSeconds,
      message: `Too many failed attempts. Please wait ${rate.retryAfterSeconds}s before trying again.`,
    };
  }

  const db = loadPreviewDb();
  const user = db.users.find((u) => u.id === userId);
  if (!user) return { success: false, message: 'Please log in first.' };
  if (isAccountExpired(user.accountExpiresAt)) {
    return {
      success: false,
      message: 'This university account has expired and can no longer access RoomSplit.',
    };
  }

  const cleanCode = code.trim().toUpperCase();
  const group = db.groups.find((g) => g.code.toUpperCase() === cleanCode);
  if (!group) {
    const attempt = recordFailedJoinAttempt(code);
    return {
      success: false,
      retryAfterSeconds: attempt.locked ? attempt.retryAfterSeconds : undefined,
      message: 'Invalid room code or password.',
    };
  }

  const alreadyMember = group.members.some((m) => m.id === userId);
  if (alreadyMember) {
    clearJoinRateLimit(code);
    return { success: true, groupId: group.id };
  }

  const passOk = await verifyGroupPassword(password, group.passwordHash, group.passwordSalt);
  if (!passOk) {
    const attempt = recordFailedJoinAttempt(code);
    return {
      success: false,
      retryAfterSeconds: attempt.locked ? attempt.retryAfterSeconds : undefined,
      message: attempt.locked
        ? `Too many failed attempts. Please wait ${attempt.retryAfterSeconds}s before trying again.`
        : 'Invalid room code or password.',
    };
  }

  clearJoinRateLimit(code);

  const member: Member = {
    id: user.id,
    name: user.name,
    username: user.username,
    universityStage: user.universityStage,
    accountExpiresAt: user.accountExpiresAt,
    joinedAt: new Date().toISOString(),
    phone: user.phone,
    roomNumber: user.roomNumber,
    role: 'member',
  };
  group.members.push(member);

  const expectedAmount = group.expectedContributionPerMember ?? 10000;
  db.contributions.push({
    id: generateSecureId('contrib'),
    groupId: group.id,
    memberId: user.id,
    memberName: user.name,
    expectedAmount,
    confirmedAmount: 0,
    status: 'pending',
  });

  touchPreviewActivity(db, group.id, user.id);
  savePreviewDb(db);
  return { success: true, groupId: group.id };
}

export async function previewLeaveGroupMembership(
  userId: string,
  groupId: string
): Promise<{ success: boolean; message?: string }> {
  const db = loadPreviewDb();
  const group = db.groups.find((g) => g.id === groupId);
  if (!group) return { success: false, message: 'Group not found.' };

  const member = group.members.find((m) => m.id === userId);
  if (!member) return { success: false, message: 'You are not a member of this group.' };

  if (group.mainAdminId === userId) {
    return { success: false, message: 'Main Admin cannot leave their own group.' };
  }

  group.members = group.members.filter((m) => m.id !== userId);
  group.coAdminIds = group.coAdminIds.filter((id) => id !== userId);

  db.activities.unshift({
    id: generateSecureId('act'),
    groupId: group.id,
    type: 'settlement',
    title: 'Member Left Group',
    description: `${member.name} left the group`,
    amount: 0,
    actorName: member.name,
    date: getTodayIsoDate(),
    timestamp: Date.now(),
  });

  touchPreviewActivity(db, group.id, userId);
  savePreviewDb(db);
  return { success: true, message: `Left ${group.name}.` };
}

export async function previewUpdateGroupSettings(
  userId: string,
  groupId: string,
  input: GroupSettingsUpdateInput
): Promise<{ success: boolean; message?: string }> {
  const db = loadPreviewDb();
  const group = db.groups.find((g) => g.id === groupId);
  if (!group) return { success: false, message: 'Group not found.' };
  const actor = group.members.find((m) => m.id === userId) || null;
  if (!canEditGroupSettings(actor)) {
    return { success: false, message: 'Only the Main Admin can update group settings.' };
  }

  if (input.name !== undefined) {
    const clean = sanitizeText(input.name, 80);
    if (!clean) return { success: false, message: 'Group name cannot be empty.' };
    group.name = clean;
  }
  if (input.description !== undefined) {
    const descCheck = validateDescription(input.description, { required: false });
    if (!descCheck.valid) {
      return { success: false, message: descCheck.message || 'Please enter a valid description.' };
    }
    group.description = descCheck.value || undefined;
  }
  if (input.expectedContributionPerMember !== undefined) {
    const chk = validateFinancialAmount(input.expectedContributionPerMember, { allowZero: true });
    if (!chk.valid) return { success: false, message: 'Invalid expected contribution.' };
    group.expectedContributionPerMember = chk.value;
    const primaryFund = ensurePrimaryFundForGroup(db, group);
    primaryFund.expectedContributionPerMember = chk.value;
    primaryFund.updatedById = actor?.id;
    primaryFund.updatedByName = actor?.name;
    primaryFund.updatedAt = new Date().toISOString();
    for (const c of db.contributions) {
      if (c.groupId === groupId) {
        const nextExpected =
          primaryFund.contributionMode === 'custom' &&
          primaryFund.memberTargets?.[c.memberId] !== undefined
            ? primaryFund.memberTargets[c.memberId]
            : chk.value;
        c.expectedAmount = nextExpected;
        c.status =
          nextExpected === 0 && c.confirmedAmount > 0
            ? 'fully_paid'
            : c.confirmedAmount >= nextExpected && nextExpected > 0
            ? 'fully_paid'
            : c.confirmedAmount > 0
            ? 'partially_paid'
            : 'pending';
      }
    }
  }
  if (input.newPassword && input.newPassword.trim()) {
    const hashed = await hashGroupPassword(input.newPassword.trim());
    group.passwordHash = hashed.hash;
    group.passwordSalt = hashed.salt;
  }

  touchPreviewActivity(db, groupId, userId);
  savePreviewDb(db);
  return { success: true };
}

export async function previewSetMemberRole(
  userId: string,
  groupId: string,
  targetUserId: string,
  role: 'co_admin' | 'member'
): Promise<boolean> {
  const db = loadPreviewDb();
  const group = db.groups.find((g) => g.id === groupId);
  if (!group) return false;
  const actor = group.members.find((m) => m.id === userId) || null;
  if (!canManageCoAdmins(actor) || targetUserId === group.mainAdminId) return false;

  const target = group.members.find((m) => m.id === targetUserId);
  if (!target) return false;
  target.role = role;
  group.coAdminIds = group.members.filter((m) => m.role === 'co_admin').map((m) => m.id);
  touchPreviewActivity(db, groupId, userId);
  savePreviewDb(db);
  return true;
}

export async function previewRemoveGroupMember(
  userId: string,
  groupId: string,
  targetUserId: string
): Promise<{ success: boolean; message?: string }> {
  const db = loadPreviewDb();
  const group = db.groups.find((g) => g.id === groupId);
  if (!group) return { success: false, message: 'Group not found.' };

  const actor = group.members.find((m) => m.id === userId) || null;
  if (!actor) return { success: false, message: 'Permission denied.' };

  const target = group.members.find((m) => m.id === targetUserId) || null;
  if (!target) return { success: false, message: 'Member not found in this group.' };

  if (targetUserId === userId) {
    return { success: false, message: 'Use Leave This Group to remove yourself.' };
  }
  if (targetUserId === group.mainAdminId || target.role === 'main_admin') {
    return { success: false, message: 'Main Admin cannot be removed from the group.' };
  }
  if (!canRemoveGroupMember(actor, target)) {
    return {
      success: false,
      message:
        actor.role === 'co_admin'
          ? 'Co-Admins can only remove ordinary members.'
          : 'Permission denied: Members cannot remove other members.',
    };
  }

  // Remove ONLY from this group's member list; preserve personal account, other groups, and financial history
  group.members = group.members.filter((m) => m.id !== targetUserId);
  group.coAdminIds = group.members.filter((m) => m.role === 'co_admin').map((m) => m.id);

  db.activities.unshift({
    id: generateSecureId('act'),
    groupId: group.id,
    type: 'settlement',
    title: 'Member Removed',
    description: `${target.name} was removed by ${actor.name}`,
    amount: 0,
    actorName: actor.name,
    targetName: target.name,
    date: getTodayIsoDate(),
    timestamp: Date.now(),
  });

  touchPreviewActivity(db, group.id, userId);
  savePreviewDb(db);
  return { success: true, message: `${target.name} was removed from ${group.name}.` };
}

export async function previewTransferGroupOwnership(
  userId: string,
  groupId: string,
  newOwnerId: string
): Promise<{ success: boolean; message?: string }> {
  const db = loadPreviewDb();
  const group = db.groups.find((g) => g.id === groupId);
  if (!group) return { success: false, message: 'Group not found.' };

  const actor = group.members.find((m) => m.id === userId) || null;
  if (!isMainAdmin(actor) || group.mainAdminId !== userId) {
    return { success: false, message: 'Only the Main Admin can transfer main ownership.' };
  }

  if (newOwnerId === userId) {
    return { success: false, message: 'You are already the Main Admin of this group.' };
  }

  const target = group.members.find((m) => m.id === newOwnerId) || null;
  if (!target || !canTransferMainOwnership(actor, target)) {
    return { success: false, message: 'Selected member does not belong to this group.' };
  }

  // Previous owner becomes an ordinary member; new owner becomes Main Admin
  actor!.role = 'member';
  target.role = 'main_admin';
  group.mainAdminId = target.id;
  group.coAdminIds = group.members.filter((m) => m.role === 'co_admin').map((m) => m.id);

  db.activities.unshift({
    id: generateSecureId('act'),
    groupId: group.id,
    type: 'settlement',
    title: 'Ownership Transferred',
    description: `${actor!.name} transferred Main Admin ownership to ${target.name}`,
    amount: 0,
    actorName: actor!.name,
    targetName: target.name,
    date: getTodayIsoDate(),
    timestamp: Date.now(),
  });

  touchPreviewActivity(db, group.id, userId);
  savePreviewDb(db);
  return {
    success: true,
    message: `${target.name} is now the Main Admin of ${group.name}.`,
  };
}

export async function previewConfirmContribution(
  userId: string,
  groupId: string,
  memberId: string,
  amount: number,
  notes?: string
): Promise<{ success: boolean; message: string }> {
  const db = loadPreviewDb();
  const group = db.groups.find((g) => g.id === groupId);
  if (!group) return { success: false, message: 'Group not found.' };
  const actor = group.members.find((m) => m.id === userId) || null;
  const target = group.members.find((m) => m.id === memberId) || null;
  if (!canDirectAddFund(actor) || !target) {
    return { success: false, message: 'Permission denied.' };
  }

  const primaryFund = ensurePrimaryFundForGroup(db, group);
  const expectedAmount = getMemberEffectiveExpectedTarget(
    primaryFund,
    memberId,
    group.expectedContributionPerMember ?? 10000
  );
  let contrib = db.contributions.find((c) => c.groupId === groupId && c.memberId === memberId);
  if (!contrib) {
    const created: Contribution = {
      id: generateSecureId('contrib'),
      groupId,
      memberId,
      memberName: target.name,
      expectedAmount,
      confirmedAmount: 0,
      status: 'pending',
    };
    db.contributions.push(created);
    contrib = created;
  }

  contrib.confirmedAmount = Math.round((contrib.confirmedAmount + amount) * 100) / 100;
  contrib.status =
    contrib.expectedAmount === 0 && contrib.confirmedAmount > 0
      ? 'fully_paid'
      : contrib.confirmedAmount >= contrib.expectedAmount && contrib.expectedAmount > 0
      ? 'fully_paid'
      : contrib.confirmedAmount > 0
      ? 'partially_paid'
      : 'pending';
  contrib.confirmedByAdminId = actor!.id;
  contrib.confirmedByAdminName = actor!.name;
  contrib.confirmedAt = new Date().toISOString();
  if (notes) contrib.notes = notes;

  db.activities.unshift({
    id: generateSecureId('act'),
    groupId,
    type: 'contribution',
    title: 'Fund Added',
    description: `${target.name} added ${amount.toLocaleString()} ${group.currency}${notes ? ` · ${notes}` : ''}`,
    amount,
    actorName: actor!.name,
    targetName: target.name,
    date: getTodayIsoDate(),
    timestamp: Date.now(),
  });

  touchPreviewActivity(db, groupId, userId);
  savePreviewDb(db);
  return {
    success: true,
    message: `Added ${amount.toLocaleString()} ${group.currency} for ${target.name}.`,
  };
}

export async function previewSubmitFundRequest(
  userId: string,
  groupId: string,
  amount: number,
  notes?: string
): Promise<{ success: boolean; message: string }> {
  const db = loadPreviewDb();
  const group = db.groups.find((g) => g.id === groupId);
  const member = group?.members.find((m) => m.id === userId);
  if (!group || !member) return { success: false, message: 'Group access denied.' };

  const today = getTodayIsoDate();
  db.fundRequests.unshift({
    id: generateSecureId('freq'),
    groupId,
    memberId: member.id,
    memberName: member.name,
    amount,
    notes: notes || undefined,
    status: 'pending',
    date: today,
    createdAt: new Date().toISOString(),
  });

  touchPreviewActivity(db, groupId, userId);
  savePreviewDb(db);
  return { success: true, message: 'Submitted fund request for Admin approval.' };
}

export async function previewUpdateFundRequest(
  userId: string,
  groupId: string,
  requestId: string,
  amount: number,
  notes?: string
): Promise<{ success: boolean; message: string }> {
  const db = loadPreviewDb();
  const req = db.fundRequests.find((r) => r.id === requestId && r.groupId === groupId);
  if (!req || req.memberId !== userId || req.status !== 'pending') {
    return { success: false, message: 'Only your own pending requests can be edited.' };
  }
  req.amount = amount;
  req.notes = notes || undefined;
  touchPreviewActivity(db, groupId, userId);
  savePreviewDb(db);
  return { success: true, message: 'Updated pending fund request.' };
}

export async function previewCancelFundRequest(
  userId: string,
  groupId: string,
  requestId: string
): Promise<{ success: boolean; message: string }> {
  const db = loadPreviewDb();
  const group = db.groups.find((g) => g.id === groupId);
  const actor = group?.members.find((m) => m.id === userId) || null;
  const idx = db.fundRequests.findIndex((r) => r.id === requestId && r.groupId === groupId);
  if (idx === -1) return { success: false, message: 'Fund request not found.' };
  const req = db.fundRequests[idx];
  if (req.status !== 'pending' || (req.memberId !== userId && !canApproveFundRequests(actor))) {
    return { success: false, message: 'Unable to cancel pending request.' };
  }
  db.fundRequests.splice(idx, 1);
  touchPreviewActivity(db, groupId, userId);
  savePreviewDb(db);
  return { success: true, message: 'Cancelled pending fund request.' };
}

export async function previewReviewFundRequest(
  userId: string,
  requestId: string,
  decision: 'approved' | 'rejected'
): Promise<{ success: boolean; message: string }> {
  const db = loadPreviewDb();
  const req = db.fundRequests.find((r) => r.id === requestId);
  if (!req) return { success: false, message: 'Fund request not found.' };
  const group = db.groups.find((g) => g.id === req.groupId);
  const actor = group?.members.find((m) => m.id === userId) || null;
  if (!group || !canApproveFundRequests(actor) || req.status !== 'pending') {
    return { success: false, message: 'Unable to process fund request.' };
  }

  req.status = decision;
  req.reviewedByAdminId = actor!.id;
  req.reviewedByAdminName = actor!.name;
  req.reviewedAt = new Date().toISOString();

  if (decision === 'approved') {
    const primaryFund = ensurePrimaryFundForGroup(db, group);
    const expectedAmount = getMemberEffectiveExpectedTarget(
      primaryFund,
      req.memberId,
      group.expectedContributionPerMember ?? 10000
    );
    let contrib = db.contributions.find(
      (c) => c.groupId === group.id && c.memberId === req.memberId
    );
    if (!contrib) {
      const created: Contribution = {
        id: generateSecureId('contrib'),
        groupId: group.id,
        memberId: req.memberId,
        memberName: req.memberName,
        expectedAmount,
        confirmedAmount: 0,
        status: 'pending',
      };
      db.contributions.push(created);
      contrib = created;
    }
    contrib.confirmedAmount = Math.round((contrib.confirmedAmount + req.amount) * 100) / 100;
    contrib.status =
      contrib.expectedAmount === 0 && contrib.confirmedAmount > 0
        ? 'fully_paid'
        : contrib.confirmedAmount >= contrib.expectedAmount && contrib.expectedAmount > 0
        ? 'fully_paid'
        : contrib.confirmedAmount > 0
        ? 'partially_paid'
        : 'pending';
    contrib.confirmedByAdminId = actor!.id;
    contrib.confirmedByAdminName = actor!.name;
    contrib.confirmedAt = new Date().toISOString();

    db.activities.unshift({
      id: generateSecureId('act'),
      groupId: group.id,
      type: 'contribution',
      title: 'Fund Request Approved',
      description: `${req.memberName} added ${req.amount.toLocaleString()} ${group.currency}`,
      amount: req.amount,
      actorName: actor!.name,
      targetName: req.memberName,
      date: getTodayIsoDate(),
      timestamp: Date.now(),
    });
  }

  touchPreviewActivity(db, group.id, userId);
  savePreviewDb(db);
  return {
    success: true,
    message:
      decision === 'approved'
        ? `Approved ${req.amount.toLocaleString()} ${group.currency} for ${req.memberName}.`
        : `Declined fund request from ${req.memberName}.`,
  };
}

function computePreviewRemainingFund(db: PreviewDatabase, group: PreviewGroupRecord): number {
  const totalCollected = db.contributions
    .filter((c) => c.groupId === group.id)
    .reduce((sum, c) => sum + (c.confirmedAmount || 0), 0);
  const totalAdded = db.fundAdjustments
    .filter((a) => a.groupId === group.id && a.type === 'add')
    .reduce((sum, a) => sum + (a.amount || 0), 0);
  const totalDeducted = db.fundAdjustments
    .filter((a) => a.groupId === group.id && a.type === 'deduct')
    .reduce((sum, a) => sum + (a.amount || 0), 0);
  const totalReturned = db.fundAdjustments
    .filter((a) => a.groupId === group.id && a.type === 'return')
    .reduce((sum, a) => sum + (a.amount || 0), 0);
  const totalSpentFromFund = db.expenses
    .filter((e) => e.groupId === group.id)
    .reduce((sum, e) => sum + (e.paidFromGroupFund || 0), 0);
  return (
    Math.round(
      ((group.initialFund || 0) +
        totalCollected +
        totalAdded -
        totalSpentFromFund -
        totalDeducted -
        totalReturned) *
        100
    ) / 100
  );
}

export async function previewCustomizeGroupFund(
  userId: string,
  groupId: string,
  fundId: string,
  input: CustomizeFundInput
): Promise<{ success: boolean; message: string; fundId?: string }> {
  const db = loadPreviewDb();
  const group = db.groups.find((g) => g.id === groupId) || null;
  const actor = group?.members.find((m) => m.id === userId) || null;
  if (!group || !actor) {
    return { success: false, message: 'Group access denied.' };
  }

  const primary = ensurePrimaryFundForGroup(db, group);
  const targetFund = db.groupFunds.find((f) => f.id === fundId && f.groupId === groupId) ||
    (fundId === primary.id ? primary : undefined);

  const check = validateCustomizeFundPayload(group, actor, targetFund, db.groupFunds, input);
  if (!check.valid || !targetFund) {
    return { success: false, message: check.valid ? 'Fund not found.' : check.message };
  }

  const previousName = targetFund.name;
  const previousMode = targetFund.contributionMode;
  const previousExpected = targetFund.expectedContributionPerMember;

  targetFund.name = check.data.name;
  targetFund.description = check.data.description || undefined;
  targetFund.contributionMode = check.data.contributionMode;
  targetFund.expectedContributionPerMember = check.data.expectedContributionPerMember;
  targetFund.memberTargets = { ...(check.data.memberTargets || {}) };
  targetFund.updatedById = actor.id;
  targetFund.updatedByName = actor.name;
  targetFund.updatedAt = new Date().toISOString();

  // Sync Primary Fund expected targets without modifying historical confirmed amounts or transactions
  if (targetFund.isPrimary) {
    group.expectedContributionPerMember = check.data.expectedContributionPerMember;
    for (const member of group.members) {
      const memTarget = getMemberEffectiveExpectedTarget(
        targetFund,
        member.id,
        check.data.expectedContributionPerMember
      );
      const contrib = db.contributions.find(
        (c) => c.groupId === groupId && c.memberId === member.id
      );
      if (contrib) {
        contrib.expectedAmount = memTarget;
        contrib.status =
          memTarget === 0 && contrib.confirmedAmount > 0
            ? 'fully_paid'
            : contrib.confirmedAmount >= memTarget && memTarget > 0
            ? 'fully_paid'
            : contrib.confirmedAmount > 0
            ? 'partially_paid'
            : 'pending';
      }
    }
  }

  const reasonText =
    check.data.reason ||
    `Customized ${targetFund.name} (${targetFund.contributionMode}, target ${targetFund.expectedContributionPerMember.toLocaleString()} ${group.currency})`;

  db.fundAdjustments.unshift({
    id: generateSecureId('fadj'),
    groupId,
    fundId: targetFund.id,
    fundName: targetFund.name,
    type: 'customize',
    amount: 0,
    reason: reasonText,
    date: getTodayIsoDate(),
    createdById: actor.id,
    createdByName: actor.name,
    metadata: {
      action: 'customize_fund',
      previousName,
      newName: targetFund.name,
      previousMode,
      newMode: targetFund.contributionMode,
      previousExpected,
      newExpected: targetFund.expectedContributionPerMember,
    },
    createdAt: new Date().toISOString(),
  });

  db.activities.unshift({
    id: generateSecureId('act'),
    groupId,
    type: 'fund_adjustment',
    title: `Fund Customized: ${targetFund.name}`,
    description: reasonText,
    amount: 0,
    actorName: actor.name,
    date: getTodayIsoDate(),
    timestamp: Date.now(),
  });

  touchPreviewActivity(db, groupId, userId);
  savePreviewDb(db);
  return {
    success: true,
    fundId: targetFund.id,
    message: `Updated fund settings for ${targetFund.name}.`,
  };
}

export async function previewCreateAdditionalFund(
  userId: string,
  groupId: string,
  input: CreateAdditionalFundInput
): Promise<{ success: boolean; message: string; fundId?: string }> {
  const db = loadPreviewDb();
  const group = db.groups.find((g) => g.id === groupId) || null;
  const actor = group?.members.find((m) => m.id === userId) || null;
  if (!group || !actor) {
    return { success: false, message: 'Group access denied.' };
  }

  ensurePrimaryFundForGroup(db, group);
  const check = validateCreateAdditionalFundPayload(group, actor, db.groupFunds, input);
  if (!check.valid) {
    return { success: false, message: check.message };
  }

  const nowIso = new Date().toISOString();
  const newFund: GroupFund = {
    id: generateSecureId('fund'),
    groupId,
    name: check.data.name,
    description: check.data.description || undefined,
    isPrimary: false,
    contributionMode: check.data.contributionMode,
    expectedContributionPerMember: check.data.expectedContributionPerMember,
    memberTargets: { ...(check.data.memberTargets || {}) },
    createdById: actor.id,
    createdByName: actor.name,
    updatedById: actor.id,
    updatedByName: actor.name,
    createdAt: nowIso,
    updatedAt: nowIso,
  };
  db.groupFunds.push(newFund);

  const initialAmt = check.data.initialAmount ?? 0;
  if (initialAmt > 0) {
    db.fundAdjustments.unshift({
      id: generateSecureId('fadj'),
      groupId,
      fundId: newFund.id,
      fundName: newFund.name,
      type: 'add',
      amount: initialAmt,
      reason: check.data.initialReason || `Initial deposit for ${newFund.name}`,
      date: check.data.date,
      createdById: actor.id,
      createdByName: actor.name,
      metadata: { action: 'create_additional_fund', fundName: newFund.name },
      createdAt: nowIso,
    });
  } else {
    db.fundAdjustments.unshift({
      id: generateSecureId('fadj'),
      groupId,
      fundId: newFund.id,
      fundName: newFund.name,
      type: 'customize',
      amount: 0,
      reason: check.data.initialReason || `Created additional fund: ${newFund.name}`,
      date: check.data.date,
      createdById: actor.id,
      createdByName: actor.name,
      metadata: { action: 'create_additional_fund', fundName: newFund.name },
      createdAt: nowIso,
    });
  }

  db.activities.unshift({
    id: generateSecureId('act'),
    groupId,
    type: 'fund_adjustment',
    title: `Additional Fund Created: ${newFund.name}`,
    description:
      initialAmt > 0
        ? `Created ${newFund.name} with +${initialAmt.toLocaleString()} ${group.currency}`
        : `Created additional fund ${newFund.name}`,
    amount: initialAmt,
    actorName: actor.name,
    date: check.data.date,
    timestamp: Date.now(),
  });

  touchPreviewActivity(db, groupId, userId, nowIso);
  savePreviewDb(db);
  return {
    success: true,
    fundId: newFund.id,
    message: `Created additional fund "${newFund.name}".`,
  };
}

export async function previewManageMemberFund(
  userId: string,
  groupId: string,
  input: ManageMemberFundInput
): Promise<{ success: boolean; message: string; adjustmentId?: string }> {
  const db = loadPreviewDb();
  const group = db.groups.find((g) => g.id === groupId) || null;
  const actor = group?.members.find((m) => m.id === userId) || null;
  if (!group || !actor) {
    return { success: false, message: 'Group access denied.' };
  }

  ensurePrimaryFundForGroup(db, group);
  const targetFund = db.groupFunds.find(
    (f) => f.id === input.fundId && f.groupId === groupId
  );

  const breakdowns = calculateGroupFundBreakdowns(
    group,
    db.groupFunds,
    db.contributions,
    db.expenses,
    db.fundAdjustments
  );
  const fundSummary = targetFund ? breakdowns.byFundId[targetFund.id] : undefined;
  const fundBalance = fundSummary?.availableBalance ?? 0;

  let memberContributionInFund = 0;
  if (targetFund) {
    if (targetFund.isPrimary) {
      const contrib = db.contributions.find(
        (c) => c.groupId === groupId && c.memberId === input.targetMemberId
      );
      const otherFundsSum = breakdowns.funds
        .filter((f) => !f.fund.isPrimary)
        .reduce((sum, f) => sum + (f.memberNetContributions[input.targetMemberId] || 0), 0);
      memberContributionInFund = Math.max(0, (contrib?.confirmedAmount || 0) - otherFundsSum);
    } else {
      memberContributionInFund = fundSummary?.memberNetContributions[input.targetMemberId] || 0;
    }
  }

  const check = validateManageMemberFundPayload(
    group,
    actor,
    targetFund,
    fundBalance,
    memberContributionInFund,
    input
  );
  if (!check.valid || !targetFund) {
    return { success: false, message: check.valid ? 'Validation error.' : check.message };
  }

  const { targetMember, action, amount, cleanReason, date } = check.data;
  const nowIso = new Date().toISOString();

  if (action === 'add') {
    const primaryFund = ensurePrimaryFundForGroup(db, group);
    const memberTarget = getMemberEffectiveExpectedTarget(
      primaryFund,
      targetMember.id,
      group.expectedContributionPerMember ?? 10000
    );
    let contrib = db.contributions.find(
      (c) => c.groupId === groupId && c.memberId === targetMember.id
    );
    if (!contrib) {
      contrib = {
        id: generateSecureId('contrib'),
        groupId,
        memberId: targetMember.id,
        memberName: targetMember.name,
        expectedAmount: memberTarget,
        confirmedAmount: 0,
        status: 'pending',
      };
      db.contributions.push(contrib);
    }
    contrib.confirmedAmount = Math.round((contrib.confirmedAmount + amount) * 100) / 100;
    contrib.status =
      contrib.expectedAmount === 0 && contrib.confirmedAmount > 0
        ? 'fully_paid'
        : contrib.confirmedAmount >= contrib.expectedAmount && contrib.expectedAmount > 0
        ? 'fully_paid'
        : 'partially_paid';
    contrib.confirmedByAdminId = actor.id;
    contrib.confirmedByAdminName = actor.name;
    contrib.confirmedAt = nowIso;
    contrib.notes = cleanReason;

    const adj: FundAdjustment = {
      id: generateSecureId('fadj'),
      groupId,
      fundId: targetFund.id,
      fundName: targetFund.name,
      type: 'member_add',
      amount,
      reason: cleanReason,
      date,
      createdById: actor.id,
      createdByName: actor.name,
      targetMemberId: targetMember.id,
      targetMemberName: targetMember.name,
      metadata: { action: 'member_add', fundName: targetFund.name },
      createdAt: nowIso,
    };
    db.fundAdjustments.unshift(adj);

    db.activities.unshift({
      id: generateSecureId('act'),
      groupId,
      type: 'contribution',
      title: `Member Fund Added (${targetFund.name})`,
      description: `${targetMember.name} +${amount.toLocaleString()} ${group.currency} by ${actor.name} · ${cleanReason}`,
      amount,
      actorName: actor.name,
      targetName: targetMember.name,
      date,
      timestamp: Date.now(),
    });

    touchPreviewActivity(db, groupId, userId, nowIso);
    savePreviewDb(db);
    return {
      success: true,
      adjustmentId: adj.id,
      message: `Added ${amount.toLocaleString()} ${group.currency} for ${targetMember.name} in ${targetFund.name}.`,
    };
  }

  if (action === 'deduct') {
    const contrib = db.contributions.find(
      (c) => c.groupId === groupId && c.memberId === targetMember.id
    );
    if (!contrib || amount > (contrib.confirmedAmount || 0) + 0.01) {
      return {
        success: false,
        message: `Cannot deduct more than ${targetMember.name}'s contributed balance in ${targetFund.name}.`,
      };
    }

    contrib.confirmedAmount = Math.max(0, Math.round((contrib.confirmedAmount - amount) * 100) / 100);
    contrib.status =
      contrib.expectedAmount === 0 && contrib.confirmedAmount > 0
        ? 'fully_paid'
        : contrib.confirmedAmount >= contrib.expectedAmount && contrib.expectedAmount > 0
        ? 'fully_paid'
        : contrib.confirmedAmount > 0
        ? 'partially_paid'
        : 'pending';
    contrib.confirmedByAdminId = actor.id;
    contrib.confirmedByAdminName = actor.name;
    contrib.confirmedAt = nowIso;
    contrib.notes = cleanReason;

    const adj: FundAdjustment = {
      id: generateSecureId('fadj'),
      groupId,
      fundId: targetFund.id,
      fundName: targetFund.name,
      type: 'member_deduct',
      amount,
      reason: cleanReason,
      date,
      createdById: actor.id,
      createdByName: actor.name,
      targetMemberId: targetMember.id,
      targetMemberName: targetMember.name,
      metadata: { action: 'member_deduct', fundName: targetFund.name },
      createdAt: nowIso,
    };
    db.fundAdjustments.unshift(adj);

    db.activities.unshift({
      id: generateSecureId('act'),
      groupId,
      type: 'fund_adjustment',
      title: `Member Fund Adjusted (${targetFund.name})`,
      description: `Deducted -${amount.toLocaleString()} ${group.currency} from ${targetMember.name} · Reason: ${cleanReason}`,
      amount,
      actorName: actor.name,
      targetName: targetMember.name,
      date,
      timestamp: Date.now(),
    });

    touchPreviewActivity(db, groupId, userId, nowIso);
    savePreviewDb(db);
    return {
      success: true,
      adjustmentId: adj.id,
      message: `Deducted ${amount.toLocaleString()} ${group.currency} from ${targetMember.name}'s contribution in ${targetFund.name}.`,
    };
  }

  // action === 'set_target'
  const nextTargets: Record<string, number> = { ...(targetFund.memberTargets || {}) };
  if (targetFund.contributionMode !== 'custom') {
    for (const m of group.members) {
      if (nextTargets[m.id] === undefined) {
        nextTargets[m.id] =
          targetFund.contributionMode === 'flexible'
            ? 0
            : targetFund.expectedContributionPerMember;
      }
    }
  }
  nextTargets[targetMember.id] = amount;
  targetFund.contributionMode = 'custom';
  targetFund.memberTargets = nextTargets;
  targetFund.updatedById = actor.id;
  targetFund.updatedByName = actor.name;
  targetFund.updatedAt = nowIso;

  if (targetFund.isPrimary) {
    let contrib = db.contributions.find(
      (c) => c.groupId === groupId && c.memberId === targetMember.id
    );
    if (!contrib) {
      contrib = {
        id: generateSecureId('contrib'),
        groupId,
        memberId: targetMember.id,
        memberName: targetMember.name,
        expectedAmount: amount,
        confirmedAmount: 0,
        status: 'pending',
      };
      db.contributions.push(contrib);
    } else {
      contrib.expectedAmount = amount;
      contrib.status =
        amount === 0 && contrib.confirmedAmount > 0
          ? 'fully_paid'
          : contrib.confirmedAmount >= amount && amount > 0
          ? 'fully_paid'
          : contrib.confirmedAmount > 0
          ? 'partially_paid'
          : 'pending';
    }
  }

  const adj: FundAdjustment = {
    id: generateSecureId('fadj'),
    groupId,
    fundId: targetFund.id,
    fundName: targetFund.name,
    type: 'customize',
    amount: 0,
    reason: cleanReason,
    date,
    createdById: actor.id,
    createdByName: actor.name,
    targetMemberId: targetMember.id,
    targetMemberName: targetMember.name,
    metadata: { action: 'set_member_target', targetAmount: amount, fundName: targetFund.name },
    createdAt: nowIso,
  };
  db.fundAdjustments.unshift(adj);

  db.activities.unshift({
    id: generateSecureId('act'),
    groupId,
    type: 'fund_adjustment',
    title: `Member Target Updated (${targetFund.name})`,
    description: cleanReason,
    amount: 0,
    actorName: actor.name,
    targetName: targetMember.name,
    date,
    timestamp: Date.now(),
  });

  touchPreviewActivity(db, groupId, userId, nowIso);
  savePreviewDb(db);
  return {
    success: true,
    adjustmentId: adj.id,
    message: `Updated contribution target for ${targetMember.name} in ${targetFund.name}.`,
  };
}

export async function previewCreateFundAdjustment(
  userId: string,
  groupId: string,
  adjustmentType: FundAdjustmentType,
  amount: number,
  reason: string,
  recipientId?: string,
  date?: string,
  fundId?: string
): Promise<{ success: boolean; message: string; adjustmentId?: string }> {
  const db = loadPreviewDb();
  const group = db.groups.find((g) => g.id === groupId) || null;
  const actor = group?.members.find((m) => m.id === userId) || null;
  if (!group || !actor) {
    return { success: false, message: 'Group access denied.' };
  }

  const primaryFund = ensurePrimaryFundForGroup(db, group);
  const targetFund = fundId
    ? db.groupFunds.find((f) => f.id === fundId && f.groupId === groupId)
    : primaryFund;
  if (!targetFund) {
    return { success: false, message: 'Selected fund was not found in this group.' };
  }
  if (!targetFund.isPrimary && actor.role !== 'main_admin') {
    return {
      success: false,
      message: 'Permission denied: Only the Main Admin can modify additional funds.',
    };
  }

  const remainingFund = computePreviewRemainingFund(db, group);
  const breakdowns = calculateGroupFundBreakdowns(
    group,
    db.groupFunds,
    db.contributions,
    db.expenses,
    db.fundAdjustments
  );
  const singleFundBal = breakdowns.byFundId[targetFund.id]?.availableBalance ?? remainingFund;

  const check = validateFundAdjustmentPayload(
    group,
    actor,
    remainingFund,
    adjustmentType,
    amount,
    reason,
    recipientId,
    date,
    {
      fundId: targetFund.id,
      fundName: targetFund.name,
      fundAvailableBalance: singleFundBal,
    }
  );
  if (!check.valid) {
    return { success: false, message: check.message };
  }

  const nowIso = new Date().toISOString();
  const adj: FundAdjustment = {
    id: generateSecureId('fadj'),
    groupId,
    fundId: targetFund.id,
    fundName: targetFund.name,
    type: check.data.adjustmentType,
    amount: check.data.amount,
    reason: check.data.cleanReason,
    date: check.data.date,
    createdById: actor.id,
    createdByName: actor.name,
    recipientId: check.data.recipient?.id,
    recipientName: check.data.recipient?.name,
    createdAt: nowIso,
  };
  db.fundAdjustments.unshift(adj);

  const actTitle =
    adj.type === 'add'
      ? 'Money Added to Fund'
      : adj.type === 'deduct'
      ? 'Money Deducted from Fund'
      : 'Money Returned from Fund';
  const actDescription =
    adj.type === 'add'
      ? `${actor.name} added ${adj.amount.toLocaleString()} ${group.currency} to ${targetFund.name} · ${adj.reason}`
      : adj.type === 'deduct'
      ? `${actor.name} deducted ${adj.amount.toLocaleString()} ${group.currency} from ${targetFund.name} · ${adj.reason}`
      : `${actor.name} returned ${adj.amount.toLocaleString()} ${group.currency} from ${targetFund.name} to ${adj.recipientName || 'Member'} · ${adj.reason}`;

  db.activities.unshift({
    id: generateSecureId('act'),
    groupId,
    type: 'fund_adjustment',
    title: actTitle,
    description: actDescription,
    amount: adj.amount,
    actorName: actor.name,
    targetName: adj.recipientName,
    date: adj.date,
    timestamp: Date.now(),
  });

  touchPreviewActivity(db, groupId, userId, nowIso);
  savePreviewDb(db);
  return {
    success: true,
    adjustmentId: adj.id,
    message:
      adj.type === 'add'
        ? `Added ${adj.amount.toLocaleString()} ${group.currency} to ${targetFund.name}.`
        : adj.type === 'deduct'
        ? `Deducted ${adj.amount.toLocaleString()} ${group.currency} from ${targetFund.name}.`
        : `Returned ${adj.amount.toLocaleString()} ${group.currency} from ${targetFund.name} to ${adj.recipientName}.`,
  };
}

function buildExpenseActivityDescription(
  expense: ExpenseInput,
  currency: string
): string {
  const purchaserLabel = expense.purchaserName || expense.personalPayerName || 'Member';
  const parts: string[] = [];
  if (expense.paidFromGroupFund > 0) {
    parts.push(`${expense.fundName || 'Group Fund'} ${expense.paidFromGroupFund.toLocaleString()}`);
  }
  if (expense.personalAllocations && expense.personalAllocations.length > 0) {
    expense.personalAllocations.forEach((alloc) => {
      parts.push(`${alloc.memberName} ${alloc.amount.toLocaleString()}`);
    });
  } else if (expense.paidPersonally > 0 && expense.personalPayerName) {
    parts.push(`${expense.personalPayerName} ${expense.paidPersonally.toLocaleString()}`);
  }
  const paidText = parts.length > 0 ? `${parts.join(' + ')} ${currency}` : `${expense.amount.toLocaleString()} ${currency}`;
  return `Purchaser: ${purchaserLabel} · Paid: ${paidText}`;
}

export async function previewCreateExpense(
  userId: string,
  groupId: string,
  expense: ExpenseInput
): Promise<{ success: boolean; message: string }> {
  const db = loadPreviewDb();
  const group = db.groups.find((g) => g.id === groupId) || null;
  const actor = group?.members.find((m) => m.id === userId) || null;
  if (!group || !actor) return { success: false, message: 'Group access denied.' };

  const primaryFund = ensurePrimaryFundForGroup(db, group);
  const targetFund = expense.fundId
    ? db.groupFunds.find((f) => f.id === expense.fundId && f.groupId === groupId)
    : primaryFund;
  if (expense.fundId && !targetFund) {
    return { success: false, message: 'Selected fund was not found in this group.' };
  }

  const remainingFund = computePreviewRemainingFund(db, group);
  const breakdowns = calculateGroupFundBreakdowns(
    group,
    db.groupFunds,
    db.contributions,
    db.expenses,
    db.fundAdjustments
  );
  const selectedFundAvailable = targetFund
    ? Math.min(remainingFund, breakdowns.byFundId[targetFund.id]?.availableBalance ?? remainingFund)
    : remainingFund;

  const check = validateExpensePayload(group, actor, selectedFundAvailable, expense);
  if (!check.valid) {
    return { success: false, message: check.message };
  }

  const normalized = check.data;
  const newExp: Expense = {
    ...normalized,
    fundId: normalized.paidFromGroupFund > 0 && targetFund ? targetFund.id : undefined,
    fundName: normalized.paidFromGroupFund > 0 && targetFund ? targetFund.name : undefined,
    id: generateSecureId('exp'),
    groupId,
    createdByMemberId: actor.id,
    createdByName: actor.name,
    createdAt: new Date().toISOString(),
  };
  db.expenses.unshift(newExp);
  db.activities.unshift({
    id: generateSecureId('act'),
    groupId,
    type: 'shared_expense',
    title: normalized.description,
    description: buildExpenseActivityDescription(newExp, group.currency),
    amount: normalized.amount,
    actorName: normalized.purchaserName || actor.name,
    date: normalized.date,
    timestamp: Date.now(),
  });

  touchPreviewActivity(db, groupId, userId);
  savePreviewDb(db);
  return { success: true, message: `Saved expense "${normalized.description}".` };
}

export async function previewUpdateExpense(
  userId: string,
  groupId: string,
  expenseId: string,
  expense: ExpenseInput
): Promise<{ success: boolean; message: string }> {
  const db = loadPreviewDb();
  const group = db.groups.find((g) => g.id === groupId) || null;
  const actor = group?.members.find((m) => m.id === userId) || null;
  if (!group || !actor) return { success: false, message: 'Group access denied.' };

  const idx = db.expenses.findIndex((e) => e.id === expenseId && e.groupId === groupId);
  const existing = idx >= 0 ? db.expenses[idx] : undefined;

  const primaryFund = ensurePrimaryFundForGroup(db, group);
  const targetFund = expense.fundId
    ? db.groupFunds.find((f) => f.id === expense.fundId && f.groupId === groupId)
    : primaryFund;
  if (expense.fundId && !targetFund) {
    return { success: false, message: 'Selected fund was not found in this group.' };
  }

  const remainingFund = computePreviewRemainingFund(db, group);
  const breakdowns = calculateGroupFundBreakdowns(
    group,
    db.groupFunds,
    db.contributions,
    db.expenses,
    db.fundAdjustments
  );
  const selectedFundAvailable = targetFund
    ? breakdowns.byFundId[targetFund.id]?.availableBalance ?? remainingFund
    : remainingFund;

  const sameFundAsExisting =
    existing &&
    targetFund &&
    ((existing.fundId && existing.fundId === targetFund.id) || (!existing.fundId && targetFund.isPrimary));

  // If moving an expense from fund A to fund B, fund B only gets what fund B already has (do not inflate fund B with fund A's refund)
  const check = validateExpenseEdit(
    group,
    actor,
    existing,
    sameFundAsExisting
      ? Math.min(remainingFund, selectedFundAvailable)
      : Math.min(remainingFund, selectedFundAvailable) - (existing?.paidFromGroupFund || 0),
    expense
  );
  if (!check.valid) {
    return { success: false, message: check.message };
  }

  const normalized = check.data.normalized;
  const updatedExp: Expense = {
    ...check.data.existingExpense,
    ...normalized,
    fundId: normalized.paidFromGroupFund > 0 && targetFund ? targetFund.id : undefined,
    fundName: normalized.paidFromGroupFund > 0 && targetFund ? targetFund.name : undefined,
  };
  db.expenses[idx] = updatedExp;
  db.activities.unshift({
    id: generateSecureId('act'),
    groupId,
    type: 'shared_expense',
    title: `Updated: ${normalized.description}`,
    description: `Was ${check.data.existingExpense.amount.toLocaleString()} ${group.currency} · ${buildExpenseActivityDescription(updatedExp, group.currency)}`,
    amount: normalized.amount,
    actorName: actor.name,
    date: normalized.date,
    timestamp: Date.now(),
  });

  touchPreviewActivity(db, groupId, userId);
  savePreviewDb(db);
  return { success: true, message: `Updated "${normalized.description}".` };
}

export async function previewDeleteExpense(
  userId: string,
  groupId: string,
  expenseId: string
): Promise<{ success: boolean; message: string }> {
  const db = loadPreviewDb();
  const group = db.groups.find((g) => g.id === groupId) || null;
  const actor = group?.members.find((m) => m.id === userId) || null;
  if (!group || !actor) return { success: false, message: 'Group access denied.' };

  const idx = db.expenses.findIndex((e) => e.id === expenseId && e.groupId === groupId);
  const existing = idx >= 0 ? db.expenses[idx] : undefined;
  const check = validateExpenseDelete(group, actor, existing);
  if (!check.valid) {
    return { success: false, message: check.message };
  }

  db.expenses.splice(idx, 1);
  db.activities.unshift({
    id: generateSecureId('act'),
    groupId,
    type: 'shared_expense',
    title: `Deleted: ${check.data.expense.description}`,
    description: `Removed expense (${check.data.expense.amount.toLocaleString()} ${group.currency}) and reversed allocations`,
    amount: check.data.expense.amount,
    actorName: actor.name,
    date: getTodayIsoDate(),
    timestamp: Date.now(),
  });

  touchPreviewActivity(db, groupId, userId);
  savePreviewDb(db);
  return {
    success: true,
    message: `Deleted "${check.data.expense.description}" and recalculated balances.`,
  };
}

export async function previewCreateLoan(
  userId: string,
  groupId: string,
  borrowerId: string,
  lenderId: string,
  amount: number,
  description: string,
  date: string
): Promise<{ success: boolean; message: string }> {
  const db = loadPreviewDb();
  const group = db.groups.find((g) => g.id === groupId) || null;
  const actor = group?.members.find((m) => m.id === userId) || null;
  const check = validateLoanPayload(group, actor, borrowerId, lenderId, amount, description, date);
  if (!check.valid || !group || !actor) {
    return { success: false, message: check.valid ? 'Permission denied.' : check.message };
  }

  const loan: PersonalLoan = {
    id: generateSecureId('loan'),
    groupId,
    borrowerId: check.data.borrower.id,
    borrowerName: check.data.borrower.name,
    lenderId: check.data.lender.id,
    lenderName: check.data.lender.name,
    originalAmount: check.data.amount,
    remainingAmount: check.data.amount,
    description: check.data.description,
    date: check.data.date,
    status: 'active',
    repayments: [],
    createdAt: Date.now(),
  };
  db.loans.unshift(loan);
  db.activities.unshift({
    id: generateSecureId('act'),
    groupId,
    type: 'personal_loan',
    title: 'Personal Loan',
    description: `${check.data.borrower.name} borrowed ${check.data.amount.toLocaleString()} ${group.currency} from ${check.data.lender.name}: ${check.data.description}`,
    amount: check.data.amount,
    actorName: check.data.lender.name,
    targetName: check.data.borrower.name,
    date: loan.date,
    timestamp: Date.now(),
  });

  touchPreviewActivity(db, groupId, userId);
  savePreviewDb(db);
  return { success: true, message: 'Recorded personal loan.' };
}

export async function previewSubmitLoanRepayment(
  userId: string,
  loanId: string,
  amount: number,
  date: string,
  note?: string
): Promise<{ success: boolean; message: string; repaymentId?: string }> {
  const db = loadPreviewDb();
  const loan = db.loans.find((l) => l.id === loanId);
  if (!loan) return { success: false, message: 'Loan not found.' };
  const group = db.groups.find((g) => g.id === loan.groupId) || null;
  const actor = group?.members.find((m) => m.id === userId) || null;

  const check = validateLoanRepaymentSubmission(group, actor, loan, amount, date, note);
  if (!check.valid || !group || !actor) {
    return { success: false, message: check.valid ? 'Permission denied.' : check.message };
  }

  const repayment: LoanRepayment = {
    id: generateSecureId('rep'),
    loanId,
    amount: check.data.repayAmount,
    date: check.data.date,
    note: check.data.cleanNote,
    status: 'pending',
    remainingAfter: loan.remainingAmount,
    submittedById: actor.id,
    createdAt: Date.now(),
  };

  if (!Array.isArray(loan.repayments)) {
    loan.repayments = [];
  }
  loan.repayments.unshift(repayment);

  db.activities.unshift({
    id: generateSecureId('act'),
    groupId: group.id,
    type: 'loan_repayment',
    title: 'Loan Repayment Submitted (Pending)',
    description: `${loan.borrowerName} submitted ${check.data.repayAmount.toLocaleString()} ${group.currency} repayment to ${loan.lenderName} (awaiting lender confirmation)`,
    amount: check.data.repayAmount,
    actorName: loan.borrowerName,
    targetName: loan.lenderName,
    date: repayment.date,
    timestamp: Date.now(),
  });

  touchPreviewActivity(db, group.id, userId);
  savePreviewDb(db);
  return {
    success: true,
    repaymentId: repayment.id,
    message: `Submitted repayment of ${check.data.repayAmount.toLocaleString()} ${group.currency} (Pending confirmation from ${loan.lenderName}).`,
  };
}

export async function previewReviewLoanRepayment(
  userId: string,
  loanId: string,
  repaymentId: string,
  decision: 'confirmed' | 'rejected'
): Promise<{ success: boolean; message: string }> {
  const db = loadPreviewDb();
  const loan = db.loans.find((l) => l.id === loanId);
  if (!loan) return { success: false, message: 'Loan not found.' };
  const group = db.groups.find((g) => g.id === loan.groupId) || null;
  const actor = group?.members.find((m) => m.id === userId) || null;

  const check = validateLoanRepaymentReview(group, actor, loan, repaymentId, decision);
  if (!check.valid || !group || !actor) {
    return { success: false, message: check.valid ? 'Permission denied.' : check.message };
  }

  const targetRep = loan.repayments.find((r) => r.id === repaymentId)!;
  targetRep.status = decision;
  targetRep.reviewedById = actor.id;
  targetRep.reviewedAt = new Date().toISOString();

  if (decision === 'confirmed') {
    targetRep.remainingAfter = check.data.newRemaining;
    loan.remainingAmount = check.data.newRemaining;
    loan.status = check.data.isSettled ? 'settled' : 'partially_repaid';

    db.activities.unshift({
      id: generateSecureId('act'),
      groupId: group.id,
      type: 'loan_repayment',
      title: check.data.isSettled ? 'Personal Loan Fully Settled' : 'Loan Repayment Confirmed',
      description: `${loan.lenderName} confirmed ${targetRep.amount.toLocaleString()} ${group.currency} repayment from ${loan.borrowerName}`,
      amount: targetRep.amount,
      actorName: loan.lenderName,
      targetName: loan.borrowerName,
      date: targetRep.date || getTodayIsoDate(),
      timestamp: Date.now(),
    });

    touchPreviewActivity(db, group.id, userId);
    savePreviewDb(db);
    return {
      success: true,
      message: check.data.isSettled
        ? `Confirmed ${targetRep.amount.toLocaleString()} ${group.currency} repayment — loan fully settled!`
        : `Confirmed ${targetRep.amount.toLocaleString()} ${group.currency} repayment.`,
    };
  }

  targetRep.remainingAfter = loan.remainingAmount;
  db.activities.unshift({
    id: generateSecureId('act'),
    groupId: group.id,
    type: 'loan_repayment',
    title: 'Loan Repayment Rejected',
    description: `${loan.lenderName} rejected ${targetRep.amount.toLocaleString()} ${group.currency} repayment attempt from ${loan.borrowerName}`,
    amount: targetRep.amount,
    actorName: loan.lenderName,
    targetName: loan.borrowerName,
    date: targetRep.date || getTodayIsoDate(),
    timestamp: Date.now(),
  });

  touchPreviewActivity(db, group.id, userId);
  savePreviewDb(db);
  return {
    success: true,
    message: `Rejected repayment attempt of ${targetRep.amount.toLocaleString()} ${group.currency}.`,
  };
}

export async function previewRecordLoanRepayment(
  userId: string,
  loanId: string,
  amount: number,
  date: string,
  note?: string
): Promise<{ success: boolean; message: string }> {
  const db = loadPreviewDb();
  const loan = db.loans.find((l) => l.id === loanId);
  if (!loan) return { success: false, message: 'Loan not found.' };
  const group = db.groups.find((g) => g.id === loan.groupId) || null;
  const actor = group?.members.find((m) => m.id === userId) || null;
  const check = validateLoanRepaymentPayload(group, actor, loan, amount, date, note);
  if (!check.valid || !group || !actor) {
    return { success: false, message: check.valid ? 'Permission denied.' : check.message };
  }

  const repayment: LoanRepayment = {
    id: generateSecureId('rep'),
    loanId,
    amount: check.data.repayAmount,
    date: check.data.date,
    note: check.data.cleanNote,
    status: 'confirmed',
    remainingAfter: check.data.newRemaining,
    submittedById: loan.borrowerId,
    reviewedById: actor.id,
    reviewedAt: new Date().toISOString(),
    createdAt: Date.now(),
  };
  if (!Array.isArray(loan.repayments)) {
    loan.repayments = [];
  }
  loan.repayments.unshift(repayment);
  loan.remainingAmount = check.data.newRemaining;
  loan.status = check.data.isSettled ? 'settled' : 'partially_repaid';

  db.activities.unshift({
    id: generateSecureId('act'),
    groupId: group.id,
    type: 'loan_repayment',
    title: check.data.isSettled ? 'Personal Loan Fully Settled' : 'Partial Loan Repayment',
    description: `${loan.borrowerName} returned ${check.data.repayAmount.toLocaleString()} ${group.currency} to ${loan.lenderName}`,
    amount: check.data.repayAmount,
    actorName: actor.name,
    targetName: loan.lenderName,
    date: repayment.date,
    timestamp: Date.now(),
  });

  touchPreviewActivity(db, group.id, userId);
  savePreviewDb(db);
  return { success: true, message: 'Recorded loan repayment.' };
}

export async function previewRecordSettlement(
  userId: string,
  groupId: string,
  fromMemberId: string,
  toMemberId: string,
  amount: number
): Promise<{ success: boolean; message: string }> {
  const db = loadPreviewDb();
  const group = db.groups.find((g) => g.id === groupId) || null;
  const actor = group?.members.find((m) => m.id === userId) || null;
  if (!group || !actor) {
    return { success: false, message: 'Permission denied.' };
  }
  if (group.isArchived) {
    return { success: false, message: 'This room is archived and settlements cannot be recorded.' };
  }
  const today = getTodayIsoDate();
  if (group.archivedThroughDate && today <= group.archivedThroughDate) {
    return {
      success: false,
      message: `Cannot record a settlement transfer on or before the group archive cutoff (${group.archivedThroughDate}).`,
    };
  }

  const financialSummary = calculateGroupFinancialSummary(
    group,
    db.contributions,
    db.expenses,
    db.loans,
    db.settlementTransfers,
    db.fundAdjustments,
    db.departedWriteOffs
  );
  const check = validateSettlementPayload(
    group,
    actor,
    financialSummary,
    fromMemberId,
    toMemberId,
    amount
  );
  if (!check.valid) {
    return { success: false, message: check.message };
  }

  const { fromMember, toMember, amount: validAmount } = check.data;
  db.settlementTransfers.unshift({
    id: generateSecureId('stl'),
    groupId,
    fromMemberId,
    toMemberId,
    amount: validAmount,
    date: today,
    timestamp: Date.now(),
  });

  db.activities.unshift({
    id: generateSecureId('act'),
    groupId,
    type: 'settlement',
    title: 'Peer Settlement',
    description: `${fromMember.name} paid ${toMember.name}`,
    amount: validAmount,
    actorName: actor.name,
    targetName: toMember.name,
    date: today,
    timestamp: Date.now(),
  });

  touchPreviewActivity(db, groupId, userId);
  savePreviewDb(db);
  return { success: true, message: 'Recorded settlement transfer.' };
}

function roundMoney2(value: number): number {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

function removeInactiveUserFromSurvivingGroupFinances(
  db: PreviewDatabase,
  group: PreviewGroupRecord,
  deletedUserId: string,
  departureReason: 'user_inactivity_5m' | 'stage_expired',
  asOfDate: string,
  originalDisplayName: string | undefined,
  writeOffsRecorded: Array<{
    groupId: string;
    formerMemberId: string;
    writeOffType: DepartedWriteOffType;
    netBalanceAtDeparture?: number;
    loanWriteOffAmount?: number;
  }>
): void {
  const hasInvolvement =
    Boolean(originalDisplayName) ||
    db.contributions.some((c) => c.groupId === group.id && c.memberId === deletedUserId) ||
    db.fundRequests.some((r) => r.groupId === group.id && r.memberId === deletedUserId) ||
    db.fundAdjustments.some(
      (a) =>
        a.groupId === group.id &&
        (a.recipientId === deletedUserId ||
          a.targetMemberId === deletedUserId ||
          a.createdById === deletedUserId)
    ) ||
    db.loans.some(
      (l) =>
        l.groupId === group.id && (l.borrowerId === deletedUserId || l.lenderId === deletedUserId)
    ) ||
    db.settlementTransfers.some(
      (s) =>
        s.groupId === group.id &&
        (s.fromMemberId === deletedUserId || s.toMemberId === deletedUserId)
    ) ||
    db.expenses.some(
      (e) =>
        e.groupId === group.id &&
        (e.sharedMemberIds.includes(deletedUserId) ||
          e.personalPayerId === deletedUserId ||
          e.purchaserId === deletedUserId ||
          e.createdByMemberId === deletedUserId ||
          Boolean(e.personalAllocations?.some((a) => a.memberId === deletedUserId)))
    ) ||
    db.groupFunds.some(
      (f) =>
        f.groupId === group.id &&
        (Boolean(f.memberTargets && Object.prototype.hasOwnProperty.call(f.memberTargets, deletedUserId)) ||
          f.createdById === deletedUserId ||
          f.updatedById === deletedUserId)
    );

  if (!hasInvolvement) return;

  const formerMemberId = generateSecureId('former');

  // Snapshot exact pre-anonymization ledger components for deletedUserId
  const groupContribs = db.contributions.filter((c) => c.groupId === group.id);
  const groupAdjs = db.fundAdjustments.filter((a) => a.groupId === group.id);
  const groupExps = db.expenses.filter((e) => e.groupId === group.id);
  const groupTransfers = db.settlementTransfers.filter((s) => s.groupId === group.id);

  const contribSum = groupContribs
    .filter((c) => c.memberId === deletedUserId)
    .reduce((sum, c) => sum + (c.confirmedAmount || 0), 0);

  const returnsSum = groupAdjs
    .filter((a) => a.type === 'return' && a.recipientId === deletedUserId)
    .reduce((sum, a) => sum + (a.amount || 0), 0);

  const personalPaidSum = groupExps.reduce((sum, exp) => {
    if (Array.isArray(exp.personalAllocations) && exp.personalAllocations.length > 0) {
      return (
        sum +
        exp.personalAllocations
          .filter((a) => a.memberId === deletedUserId && a.amount > 0)
          .reduce((s, a) => s + a.amount, 0)
      );
    }
    if (exp.personalPayerId === deletedUserId && exp.paidPersonally > 0) {
      return sum + exp.paidPersonally;
    }
    return sum;
  }, 0);

  const fairShareSum = groupExps.reduce((sum, exp) => {
    if (exp.sharedMemberIds.includes(deletedUserId) && exp.sharedMemberIds.length > 0) {
      return sum + exp.amount / exp.sharedMemberIds.length;
    }
    return sum;
  }, 0);

  const sentSettleSum = groupTransfers
    .filter((t) => t.fromMemberId === deletedUserId)
    .reduce((sum, t) => sum + t.amount, 0);

  const recvSettleSum = groupTransfers
    .filter((t) => t.toMemberId === deletedUserId)
    .reduce((sum, t) => sum + t.amount, 0);

  const fundNet = roundMoney2(contribSum - returnsSum);
  const personalNet = roundMoney2(personalPaidSum - fairShareSum + sentSettleSum - recvSettleSum);
  const netBalance = roundMoney2(fundNet + personalNet);

  const writeOffType: DepartedWriteOffType =
    netBalance < -0.5
      ? 'uncollectible_debt'
      : netBalance > 0.5
      ? 'forfeited_credit'
      : 'settled_cleanly';

  if (
    Math.abs(netBalance) >= 0.5 ||
    contribSum > 0 ||
    personalPaidSum > 0 ||
    fairShareSum > 0 ||
    sentSettleSum > 0 ||
    recvSettleSum > 0
  ) {
    db.departedWriteOffs.unshift({
      id: generateSecureId('wo'),
      groupId: group.id,
      formerMemberId,
      displayName: 'Former Member',
      writeOffType,
      netBalanceAtDeparture: netBalance,
      fundNetAtDeparture: fundNet,
      personalNetAtDeparture: personalNet,
      loanWriteOffAmount: 0,
      departureReason,
      notes:
        writeOffType === 'uncollectible_debt'
          ? 'Departed member unpaid balance written off without transferring debt to remaining members.'
          : writeOffType === 'forfeited_credit'
          ? 'Departed member unclaimed positive credit retained without creating negative fund cash.'
          : 'Departed member ledger was settled cleanly at departure.',
      departedAt: asOfDate,
      createdAt: new Date().toISOString(),
    });
    writeOffsRecorded.push({
      groupId: group.id,
      formerMemberId,
      writeOffType,
      netBalanceAtDeparture: netBalance,
    });
  }

  // 1. Fund requests: remove pending requests (never added cash); anonymize historical reviewed requests
  db.fundRequests = db.fundRequests.filter((r) => {
    if (r.groupId !== group.id) return true;
    if (r.memberId === deletedUserId && r.status === 'pending') return false;
    if (r.memberId === deletedUserId) {
      r.memberId = formerMemberId;
      r.memberName = 'Former Member';
    }
    if (r.reviewedByAdminId === deletedUserId) {
      r.reviewedByAdminId = formerMemberId;
      r.reviewedByAdminName = 'Former Member';
    }
    return true;
  });

  // 2. Contributions: PRESERVE confirmed cash & anonymize PII
  for (const c of db.contributions) {
    if (c.groupId !== group.id) continue;
    if (c.memberId === deletedUserId) {
      c.memberId = formerMemberId;
      c.memberName = 'Former Member';
      c.notes = undefined;
    }
    if (c.confirmedByAdminId === deletedUserId) {
      c.confirmedByAdminId = formerMemberId;
      c.confirmedByAdminName = 'Former Member';
    }
  }

  // 3. Fund adjustments: PRESERVE all cash & per-fund member adjustments & anonymize
  for (const a of db.fundAdjustments) {
    if (a.groupId !== group.id) continue;
    if (a.createdById === deletedUserId) {
      a.createdById = formerMemberId;
      a.createdByName = 'Former Member';
    }
    if (a.recipientId === deletedUserId) {
      a.recipientId = formerMemberId;
      a.recipientName = 'Former Member';
    }
    if (a.targetMemberId === deletedUserId) {
      a.targetMemberId = formerMemberId;
      a.targetMemberName = 'Former Member';
    }
  }

  // 4. Group funds: REMOVE custom memberTargets key & anonymize audit fields
  for (const f of db.groupFunds) {
    if (f.groupId !== group.id) continue;
    if (f.memberTargets && Object.prototype.hasOwnProperty.call(f.memberTargets, deletedUserId)) {
      const nextTargets = { ...f.memberTargets };
      delete nextTargets[deletedUserId];
      f.memberTargets = nextTargets;
    }
    if (f.createdById === deletedUserId) {
      f.createdById = formerMemberId;
      f.createdByName = 'Former Member';
    }
    if (f.updatedById === deletedUserId) {
      f.updatedById = formerMemberId;
      f.updatedByName = 'Former Member';
    }
  }

  // 5. Personal loans & repayments: reject pending claims, preserve confirmed, write off remaining open debt & anonymize
  for (const l of db.loans) {
    if (l.groupId !== group.id) continue;
    const involvesDeleted = l.borrowerId === deletedUserId || l.lenderId === deletedUserId;

    if (Array.isArray(l.repayments)) {
      for (const rep of l.repayments) {
        if (involvesDeleted && rep.status === 'pending') {
          rep.status = 'rejected';
          rep.remainingAfter = l.remainingAmount;
          rep.reviewedAt = new Date().toISOString();
        }
        if (rep.submittedById === deletedUserId) rep.submittedById = formerMemberId;
        if (rep.reviewedById === deletedUserId) rep.reviewedById = formerMemberId;
      }
    }

    if (involvesDeleted) {
      const borrowerDeparted = l.borrowerId === deletedUserId;
      if (l.remainingAmount > 0 && l.status !== 'settled' && l.status !== 'written_off') {
        const loanWoType: DepartedWriteOffType = borrowerDeparted
          ? 'loan_uncollectible'
          : 'loan_forfeited';
        const affectedMemberId = borrowerDeparted ? l.lenderId : l.borrowerId;
        const affectedMemberName = borrowerDeparted ? l.lenderName : l.borrowerName;
        const loanWoAmt = roundMoney2(l.remainingAmount);

        db.departedWriteOffs.unshift({
          id: generateSecureId('wo'),
          groupId: group.id,
          formerMemberId,
          displayName: 'Former Member',
          writeOffType: loanWoType,
          netBalanceAtDeparture: 0,
          fundNetAtDeparture: 0,
          personalNetAtDeparture: 0,
          loanWriteOffAmount: loanWoAmt,
          affectedMemberId,
          affectedMemberName,
          departureReason,
          notes: `Personal loan (${l.description}) written off upon account deletion.`,
          departedAt: asOfDate,
          createdAt: new Date().toISOString(),
        });
        writeOffsRecorded.push({
          groupId: group.id,
          formerMemberId,
          writeOffType: loanWoType,
          loanWriteOffAmount: loanWoAmt,
        });

        l.writtenOffAmount = roundMoney2((l.writtenOffAmount || 0) + loanWoAmt);
        l.remainingAmount = 0;
        l.status = 'written_off';
      }

      if (l.borrowerId === deletedUserId) {
        l.borrowerId = formerMemberId;
        l.borrowerName = 'Former Member';
      }
      if (l.lenderId === deletedUserId) {
        l.lenderId = formerMemberId;
        l.lenderName = 'Former Member';
      }
    }
  }

  // 6. Settlement transfers: PRESERVE completed peer settlements & anonymize IDs
  for (const s of db.settlementTransfers) {
    if (s.groupId !== group.id) continue;
    if (s.fromMemberId === deletedUserId) s.fromMemberId = formerMemberId;
    if (s.toMemberId === deletedUserId) s.toMemberId = formerMemberId;
  }

  // 7. Expenses: PRESERVE exact amounts, fund amounts, shares, and personal allocations; anonymize IDs & names
  for (const exp of db.expenses) {
    if (exp.groupId !== group.id) continue;
    const referencesUser =
      exp.sharedMemberIds.includes(deletedUserId) ||
      exp.personalPayerId === deletedUserId ||
      exp.purchaserId === deletedUserId ||
      exp.createdByMemberId === deletedUserId ||
      Boolean(exp.personalAllocations?.some((a) => a.memberId === deletedUserId));

    if (!referencesUser) continue;

    exp.sharedMemberIds = Array.from(
      new Set(exp.sharedMemberIds.map((id) => (id === deletedUserId ? formerMemberId : id)))
    );

    if (Array.isArray(exp.personalAllocations) && exp.personalAllocations.length > 0) {
      exp.personalAllocations = exp.personalAllocations.map((a) =>
        a.memberId === deletedUserId
          ? { ...a, memberId: formerMemberId, memberName: 'Former Member' }
          : a
      );
      exp.personalPayerId = exp.personalAllocations[0]?.memberId;
      exp.personalPayerName = exp.personalAllocations.map((a) => a.memberName).join(', ');
    } else if (exp.personalPayerId === deletedUserId) {
      exp.personalPayerId = formerMemberId;
      exp.personalPayerName = 'Former Member';
    }

    if (exp.purchaserId === deletedUserId) {
      exp.purchaserId = formerMemberId;
      exp.purchaserName = 'Former Member';
    }
    if (exp.createdByMemberId === deletedUserId) {
      exp.createdByMemberId = formerMemberId;
      exp.createdByName = 'Former Member';
    }
  }

  // 8. Activities: scrub departed user's name to 'Former Member' while preserving financial audit rows
  if (originalDisplayName && originalDisplayName.trim()) {
    for (const act of db.activities) {
      if (act.groupId !== group.id) continue;
      if (act.actorName === originalDisplayName) act.actorName = 'Former Member';
      if (act.targetName === originalDisplayName) act.targetName = 'Former Member';
      if (act.description.includes(originalDisplayName)) {
        act.description = act.description.split(originalDisplayName).join('Former Member');
      }
    }
  }
}

/**
 * Coordinated Automatic Account & Group Lifecycle Processor (local preview parity).
 * - Rule A: 3 consecutive months of group inactivity -> delete entire group & all related data,
 *   log out affected surviving members, and preserve their personal accounts.
 * - Rule B: 5 consecutive months of user inactivity in any group -> permanently delete user account,
 *   remove from surviving groups, snapshot explicit write-offs & anonymize immutable historical ledger.
 * - Rule C: University-stage expiry -> handled with identical immutable ledger & write-off safety.
 * Defaults to DRY-RUN mode (`dryRun = true` and `enablePermanentDeletion !== true`).
 */
export async function previewRunAccountLifecycleCleanup(options: {
  dryRun?: boolean;
  asOfDate?: string;
  enablePermanentDeletion?: boolean;
} = {}): Promise<LifecycleCleanupReport> {
  const requestedDryRun = options.dryRun !== false;
  const effectiveDryRun = requestedDryRun || options.enablePermanentDeletion !== true;
  const asOfDate =
    options.asOfDate && /^\d{4}-\d{2}-\d{2}$/.test(options.asOfDate.trim())
      ? options.asOfDate.trim()
      : new Date().toISOString().slice(0, 10);

  const groupCutoffDate = subtractCalendarMonthsUtcDate(asOfDate, 3);
  const userCutoffDate = subtractCalendarMonthsUtcDate(asOfDate, 5);

  const db = loadPreviewDb();

  // Step 1: Collect stage-expired users and 5-month inactive users in separate buckets
  const expiredUsers: PreviewUserRecord[] = [];
  const inactiveUsers: PreviewUserRecord[] = [];

  for (const u of db.users) {
    if (isAccountExpired(u.accountExpiresAt, asOfDate)) {
      expiredUsers.push(u);
    } else if (toUtcDatePart(u.lastActivityAt || u.createdAt) <= userCutoffDate) {
      inactiveUsers.push(u);
    }
  }

  const expiredUserIds = new Set(expiredUsers.map((u) => u.id));
  const inactiveUserIds = new Set(inactiveUsers.map((u) => u.id));
  const deletedUserIds = new Set([...expiredUserIds, ...inactiveUserIds]);

  const userById = new Map(db.users.map((u) => [u.id, u]));
  const ownershipTransfers: LifecycleOwnershipTransferPlan[] = [];
  const membershipRemovals: LifecycleMembershipRemovalPlan[] = [];
  const groupsToDelete: Array<{
    groupId: string;
    groupName: string;
    code: string;
    reason?: 'group_inactivity_3m' | 'no_active_members';
    lastActivityAt?: string;
  }> = [];
  const inactiveGroupsToDelete: Array<{
    groupId: string;
    groupName: string;
    code: string;
    reason?: 'group_inactivity_3m' | 'no_active_members';
    lastActivityAt?: string;
  }> = [];
  const loggedOutUsers: Array<{
    userId: string;
    name: string;
    username?: string;
    groupId: string;
    groupName: string;
    reason: 'group_inactivity_3m';
  }> = [];
  const preservedGroups: Array<{
    groupId: string;
    groupName: string;
    remainingActiveCount: number;
  }> = [];
  const writeOffsRecorded: Array<{
    groupId: string;
    formerMemberId: string;
    writeOffType: DepartedWriteOffType;
    netBalanceAtDeparture?: number;
    loanWriteOffAmount?: number;
  }> = [];

  // Step 2: Evaluate all groups for 3-month group inactivity OR surviving membership
  for (const g of db.groups) {
    const groupLastActivity = g.lastActivityAt || g.createdAt;
    const isGroupInactive3m = toUtcDatePart(groupLastActivity) <= groupCutoffDate;

    const indexedMembers = g.members.map((m, idx) => ({ m, idx }));
    const activeEntries = indexedMembers.filter(
      ({ m }) => userById.has(m.id) && !deletedUserIds.has(m.id)
    );

    if (isGroupInactive3m || activeEntries.length === 0) {
      const reason = isGroupInactive3m ? 'group_inactivity_3m' : 'no_active_members';
      groupsToDelete.push({
        groupId: g.id,
        groupName: g.name,
        code: g.code,
        reason,
        lastActivityAt: groupLastActivity,
      });

      if (isGroupInactive3m) {
        inactiveGroupsToDelete.push({
          groupId: g.id,
          groupName: g.name,
          code: g.code,
          reason: 'group_inactivity_3m',
          lastActivityAt: groupLastActivity,
        });
      }
      continue;
    }

    preservedGroups.push({
      groupId: g.id,
      groupName: g.name,
      remainingActiveCount: activeEntries.length,
    });

    if (!activeEntries.some(({ m }) => m.id === g.mainAdminId)) {
      const sortedCandidates = [...activeEntries].sort((a, b) => {
        const rankA = a.m.role === 'co_admin' ? 0 : 1;
        const rankB = b.m.role === 'co_admin' ? 0 : 1;
        if (rankA !== rankB) return rankA - rankB;
        const timeA = a.m.joinedAt ? Date.parse(a.m.joinedAt) : 0;
        const timeB = b.m.joinedAt ? Date.parse(b.m.joinedAt) : 0;
        if (Number.isFinite(timeA) && Number.isFinite(timeB) && timeA !== timeB) {
          return timeA - timeB;
        }
        return a.idx - b.idx;
      });
      const successor = sortedCandidates[0]?.m;
      if (successor) {
        ownershipTransfers.push({
          groupId: g.id,
          groupName: g.name,
          previousOwnerId: g.mainAdminId,
          newOwnerId: successor.id,
          newOwnerName: successor.name,
          newOwnerPreviousRole: successor.role,
        });
      }
    }

    for (const m of g.members) {
      if (deletedUserIds.has(m.id) || !userById.has(m.id)) {
        membershipRemovals.push({
          groupId: g.id,
          groupName: g.name,
          userId: m.id,
          userName: m.name,
          reason: inactiveUserIds.has(m.id) ? 'user_inactivity_5m' : 'stage_expired',
        });
      }
    }
  }

  // Step 3: Apply mutations ONLY in approved execute mode
  if (!effectiveDryRun) {
    const transferMap = new Map(ownershipTransfers.map((t) => [t.groupId, t]));
    const deleteGroupIds = new Set(groupsToDelete.map((g) => g.groupId));

    for (const g of db.groups) {
      if (deleteGroupIds.has(g.id)) continue;

      const transfer = transferMap.get(g.id);
      if (transfer) {
        g.mainAdminId = transfer.newOwnerId;
        for (const m of g.members) {
          if (m.id === transfer.newOwnerId) {
            m.role = 'main_admin';
          } else if (m.id === transfer.previousOwnerId && m.role === 'main_admin') {
            m.role = 'member';
          }
        }
        db.activities.unshift({
          id: generateSecureId('act'),
          groupId: g.id,
          type: 'settlement',
          title: 'Automatic Ownership Transfer',
          description: `Main Admin ownership transferred to ${transfer.newOwnerName} after account removal`,
          amount: 0,
          actorName: transfer.newOwnerName,
          targetName: transfer.newOwnerName,
          date: asOfDate,
          timestamp: Date.now(),
        });
      }

      // Capture original display names before removing deleted memberships
      const displayNameByUid = new Map<string, string>();
      for (const m of g.members) {
        if (deletedUserIds.has(m.id)) {
          displayNameByUid.set(m.id, m.name);
        }
      }

      // Remove deleted memberships (both stage-expired and 5-month inactive)
      g.members = g.members.filter((m) => userById.has(m.id) && !deletedUserIds.has(m.id));
      g.coAdminIds = g.members.filter((m) => m.role === 'co_admin').map((m) => m.id);

      // Snapshot write-offs and anonymize historical involvement without changing remaining members' balances
      for (const deletedUid of deletedUserIds) {
        const depReason: 'user_inactivity_5m' | 'stage_expired' = inactiveUserIds.has(deletedUid)
          ? 'user_inactivity_5m'
          : 'stage_expired';
        const origName = displayNameByUid.get(deletedUid) || userById.get(deletedUid)?.name;
        removeInactiveUserFromSurvivingGroupFinances(
          db,
          g,
          deletedUid,
          depReason,
          asOfDate,
          origName,
          writeOffsRecorded
        );
      }
    }

    if (deleteGroupIds.size > 0) {
      db.groups = db.groups.filter((g) => !deleteGroupIds.has(g.id));
      db.groupFunds = db.groupFunds.filter((f) => !deleteGroupIds.has(f.groupId));
      db.contributions = db.contributions.filter((c) => !deleteGroupIds.has(c.groupId));
      db.fundRequests = db.fundRequests.filter((r) => !deleteGroupIds.has(r.groupId));
      db.fundAdjustments = db.fundAdjustments.filter((a) => !deleteGroupIds.has(a.groupId));
      db.expenses = db.expenses.filter((e) => !deleteGroupIds.has(e.groupId));
      db.loans = db.loans.filter((l) => !deleteGroupIds.has(l.groupId));
      db.settlementTransfers = db.settlementTransfers.filter(
        (s) => !deleteGroupIds.has(s.groupId)
      );
      db.activities = db.activities.filter((a) => !deleteGroupIds.has(a.groupId));
      db.departedWriteOffs = db.departedWriteOffs.filter((w) => !deleteGroupIds.has(w.groupId));
    }

    // Permanently delete stage-expired & 5-month inactive user profiles
    if (deletedUserIds.size > 0) {
      db.users = db.users.filter((u) => !deletedUserIds.has(u.id));
    }

    const activeSessionUserId = readPreviewSessionUserId();
    if (activeSessionUserId && deletedUserIds.has(activeSessionUserId)) {
      writePreviewSessionUserId(null);
    }

    savePreviewDb(db);
  }

  return {
    success: true,
    dryRun: effectiveDryRun,
    asOfDate,
    expiredAccounts: expiredUsers.map((u) => ({
      userId: u.id,
      name: u.name,
      username: u.username,
      universityStage: u.universityStage,
      accountExpiresAt:
        u.accountExpiresAt || calculateAccountExpiryDate(u.universityStage, u.createdAt),
    })),
    inactiveAccounts: inactiveUsers.map((u) => ({
      userId: u.id,
      name: u.name,
      username: u.username,
      lastActivityAt: u.lastActivityAt || u.createdAt,
    })),
    ownershipTransfers,
    membershipRemovals,
    groupsToDelete,
    inactiveGroupsToDelete,
    loggedOutUsers,
    preservedGroups,
    writeOffsRecorded,
    counts: {
      expiredAccounts: expiredUsers.length,
      inactiveAccounts: inactiveUsers.length,
      ownershipTransfers: ownershipTransfers.length,
      membershipRemovals: membershipRemovals.length,
      groupsDeleted: effectiveDryRun ? 0 : groupsToDelete.length,
      inactiveGroupsDeleted: effectiveDryRun ? 0 : inactiveGroupsToDelete.length,
      loggedOutUsers: loggedOutUsers.length,
      groupsPreserved: preservedGroups.length,
      writeOffsRecorded: writeOffsRecorded.length,
    },
  };
}

