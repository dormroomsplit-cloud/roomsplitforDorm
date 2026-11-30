const rawClerkPublishableKey =
  (import.meta.env?.VITE_CLERK_PUBLISHABLE_KEY as string | undefined)?.trim() || '';

function isValidClerkPublishableKey(key: string): boolean {
  if (!key) return false;
  if (key.includes('YOUR_CLERK') || key.includes('MY_CLERK')) return false;
  return key.startsWith('pk_test_') || key.startsWith('pk_live_');
}

export const CLERK_PUBLISHABLE_KEY = isValidClerkPublishableKey(rawClerkPublishableKey)
  ? rawClerkPublishableKey
  : '';

export const isClerkConfigured = Boolean(CLERK_PUBLISHABLE_KEY);

export interface ClerkAuthActionResult {
  success: boolean;
  clerkUserId?: string;
  message?: string;
}

export interface ClerkAuthAdapter {
  isLoaded: boolean;
  isSignedIn: boolean;
  userId: string | null;
  sessionCreatedAt?: string | null;
  getToken: () => Promise<string | null>;
  signUpWithUsernameAndPassword: (
    username: string,
    password: string
  ) => Promise<ClerkAuthActionResult>;
  signInWithUsernameAndPassword: (
    username: string,
    password: string
  ) => Promise<ClerkAuthActionResult>;
  signOut: () => Promise<void>;
}

interface ClerkErrorLike {
  code?: unknown;
  message?: unknown;
  longMessage?: unknown;
  errors?: Array<{
    code?: unknown;
    message?: unknown;
    longMessage?: unknown;
  }>;
}

export function getSafeClerkError(
  error: unknown,
  fallback = 'Authentication could not be completed.',
  mode: 'login' | 'register' = 'login'
): string {
  if (!error) return fallback;

  const errObj = error as ClerkErrorLike;
  const firstInner = Array.isArray(errObj.errors) && errObj.errors.length > 0 ? errObj.errors[0] : null;
  const code = String(firstInner?.code ?? errObj.code ?? '').trim().toLowerCase();
  const longMessage = String(firstInner?.longMessage ?? errObj.longMessage ?? '').trim();
  const message =
    typeof error === 'string'
      ? error.trim()
      : String(firstInner?.message ?? errObj.message ?? '').trim();

  if (code === 'form_identifier_exists') {
    return 'This username is already taken. Please choose another one.';
  }

  if (
    code === 'form_identifier_not_found' ||
    code === 'form_password_incorrect' ||
    code === 'strategy_for_user_invalid'
  ) {
    return 'Invalid username or password.';
  }

  if (code === 'form_password_pwned') {
    return 'This password is too common. Please choose a stronger, unique password.';
  }

  if (
    code === 'form_password_length_too_short' ||
    code === 'form_password_not_strong_enough' ||
    code === 'form_password_validation_failed'
  ) {
    return longMessage || 'Password must meet security requirements (minimum length/strength).';
  }

  if (
    code === 'form_username_invalid_length' ||
    code === 'form_username_invalid_character' ||
    code === 'form_param_format_invalid'
  ) {
    return longMessage || 'Username format is not valid.';
  }

  if (code === 'too_many_requests' || message.toLowerCase().includes('too many requests')) {
    return 'Too many attempts. Please wait a moment and try again.';
  }

  if (code.includes('captcha') || code.includes('protect')) {
    return 'Security verification could not be completed. Please try again.';
  }

  if (code === 'session_exists') {
    return 'Another session is active on this device. Please sign out and try again.';
  }

  const lower = (longMessage || message).toLowerCase();
  if (lower.includes('network') || lower.includes('failed to fetch')) {
    return 'Network error communicating with authentication service. Please check your connection.';
  }

  if (mode === 'login' && (lower.includes('password') || lower.includes('identifier') || lower.includes('not found'))) {
    return 'Invalid username or password.';
  }

  const resolved = longMessage || message;
  return resolved ? resolved.slice(0, 220) : fallback;
}
