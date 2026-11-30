// ============================================================================
// RoomSplit Server-Side Edge Function: account-lifecycle-cleanup
// Runs university account expiry & group lifecycle cleanup on Supabase.
//
// SECURITY:
// - Uses SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY strictly server-side (Deno.env).
// - Never expose these credentials in frontend code or VITE_* env vars.
// - Defaults to DRY-RUN mode (`ENABLE_PERMANENT_ACCOUNT_DELETION !== 'true'`).
//   Permanent deletion only executes when BOTH:
//     1) Edge Function secret `ENABLE_PERMANENT_ACCOUNT_DELETION` is `'true'`
//     2) Request payload explicitly includes `{ "dryRun": false }`
// ============================================================================

import { createClient } from 'npm:@supabase/supabase-js@2';

interface CleanupRequestBody {
  dryRun?: boolean;
  asOfDate?: string;
  batchSize?: number;
}

const DEFAULT_BATCH_SIZE = 25;
const MAX_BATCH_SIZE = 100;
const HMAC_MAX_SKEW_MS = 5 * 60 * 1000;

function jsonResponse(body: Record<string, unknown>, status = 200): Response {
  return new Response(JSON.stringify(body, null, 2), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function constantTimeEqual(a: string, b: string): boolean {
  const encoder = new TextEncoder();
  const bytesA = encoder.encode(a);
  const bytesB = encoder.encode(b);
  const maxLen = Math.max(bytesA.length, bytesB.length);
  let diff = bytesA.length ^ bytesB.length;
  for (let i = 0; i < maxLen; i += 1) {
    const x = i < bytesA.length ? bytesA[i] : 0;
    const y = i < bytesB.length ? bytesB[i] : 0;
    diff |= x ^ y;
  }
  return diff === 0;
}

function parseLifecycleTimestampMs(rawTimestamp: string): number | null {
  const trimmed = rawTimestamp.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const num = Number(trimmed);
  if (!Number.isSafeInteger(num) || num <= 0) return null;
  return num < 1_000_000_000_000 ? num * 1000 : num;
}

function normalizeHmacSignatureHex(rawSignature: string): string | null {
  let cleaned = rawSignature.trim();
  if (/^sha256=/i.test(cleaned)) {
    cleaned = cleaned.slice(7).trim();
  }
  const lower = cleaned.toLowerCase();
  return /^[0-9a-f]{64}$/.test(lower) ? lower : null;
}

async function verifyHmacSignature(
  secret: string,
  timestampHeader: string,
  signatureHeader: string,
  rawBody: string
): Promise<boolean> {
  if (!secret || !timestampHeader || !signatureHeader) {
    return false;
  }

  const tsMs = parseLifecycleTimestampMs(timestampHeader);
  if (tsMs === null || Math.abs(Date.now() - tsMs) > HMAC_MAX_SKEW_MS) {
    return false;
  }

  const providedHex = normalizeHmacSignatureHex(signatureHeader);
  if (!providedHex) {
    return false;
  }

  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const payload = `${timestampHeader}.${rawBody}`;
  const sigBuffer = await crypto.subtle.sign('HMAC', key, encoder.encode(payload));
  const expectedHex = Array.from(new Uint8Array(sigBuffer))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');

  return constantTimeEqual(providedHex, expectedHex);
}

function isValidIsoDate(val: unknown): val is string {
  if (typeof val !== 'string') return false;
  const trimmed = val.trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) return false;
  const [yStr, mStr, dStr] = trimmed.split('-');
  const year = Number(yStr);
  const month = Number(mStr);
  const day = Number(dStr);
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) return false;
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const utc = new Date(Date.UTC(year, month - 1, day));
  return (
    utc.getUTCFullYear() === year &&
    utc.getUTCMonth() === month - 1 &&
    utc.getUTCDate() === day
  );
}

function parseBatchSize(val: unknown): { valid: true; value: number } | { valid: false; error: string } {
  if (val === undefined) {
    return { valid: true, value: DEFAULT_BATCH_SIZE };
  }
  if (typeof val !== 'number' || !Number.isInteger(val) || val < 1 || val > MAX_BATCH_SIZE) {
    return {
      valid: false,
      error: `Invalid batchSize. Expected an integer between 1 and ${MAX_BATCH_SIZE}.`,
    };
  }
  return { valid: true, value: val };
}

Deno.serve(async (req: Request): Promise<Response> => {
  if (req.method !== 'POST') {
    return jsonResponse({ error: 'Method not allowed. Use POST.' }, 405);
  }

  const supabaseUrl = Deno.env.get('SUPABASE_URL') ?? '';
  const serviceRoleKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '';
  const cronSecret = Deno.env.get('LIFECYCLE_CRON_SECRET') ?? '';

  if (!supabaseUrl || !serviceRoleKey) {
    return jsonResponse({ error: 'Server environment is missing Supabase credentials.' }, 500);
  }

  const rawBody = await req.text();

  // Require authorization via HMAC-SHA256 (x-lifecycle-timestamp + x-lifecycle-signature),
  // LIFECYCLE_CRON_SECRET (manual testing), or SUPABASE_SERVICE_ROLE_KEY (constant-time)
  const authHeader = req.headers.get('authorization') ?? '';
  const cronHeader = (req.headers.get('x-lifecycle-cron-secret') ?? '').trim();
  const timestampHeader = (req.headers.get('x-lifecycle-timestamp') ?? '').trim();
  const signatureHeader = (req.headers.get('x-lifecycle-signature') ?? '').trim();
  const bearerToken = authHeader.toLowerCase().startsWith('bearer ')
    ? authHeader.slice(7).trim()
    : '';

  const authorizedByHmac = await verifyHmacSignature(
    cronSecret,
    timestampHeader,
    signatureHeader,
    rawBody
  );
  const authorizedBySecret = Boolean(
    cronSecret &&
      ((cronHeader.length > 0 && constantTimeEqual(cronHeader, cronSecret)) ||
        (bearerToken.length > 0 && constantTimeEqual(bearerToken, cronSecret)))
  );
  const authorizedByServiceRole = Boolean(
    bearerToken.length > 0 && constantTimeEqual(bearerToken, serviceRoleKey)
  );

  if (!authorizedByHmac && !authorizedBySecret && !authorizedByServiceRole) {
    return jsonResponse({ error: 'Unauthorized lifecycle trigger.' }, 401);
  }

  let body: CleanupRequestBody = {};
  try {
    if (rawBody.trim()) {
      const parsed = JSON.parse(rawBody);
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return jsonResponse({ error: 'Invalid JSON request body.' }, 400);
      }
      body = parsed as CleanupRequestBody;
    }
  } catch {
    return jsonResponse({ error: 'Invalid JSON request body.' }, 400);
  }

  if (body.asOfDate !== undefined && !isValidIsoDate(body.asOfDate)) {
    return jsonResponse(
      { error: 'Invalid asOfDate. Expected a valid calendar date in YYYY-MM-DD format.' },
      400
    );
  }

  const batchResult = parseBatchSize(body.batchSize);
  if (!batchResult.valid) {
    return jsonResponse({ error: batchResult.error }, 400);
  }
  const batchSize = batchResult.value;

  // Dry-run safety gate: NEVER delete permanently unless explicitly opted-in after review
  const permanentEnabled = Deno.env.get('ENABLE_PERMANENT_ACCOUNT_DELETION') === 'true';
  const requestedExecute = body.dryRun === false;
  const effectiveDryRun = !(permanentEnabled && requestedExecute);
  const clerkSecretKey = (Deno.env.get('CLERK_SECRET_KEY') ?? '').trim();

  const asOfDate = body.asOfDate !== undefined
    ? body.asOfDate.trim()
    : new Date().toISOString().slice(0, 10);

  const supabaseAdmin = createClient(supabaseUrl, serviceRoleKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });

  // 1. Run idempotent PostgreSQL lifecycle report / execution
  const { data: report, error: rpcErr } = await supabaseAdmin.rpc(
    'process_roomsplit_account_lifecycle',
    {
      p_dry_run: effectiveDryRun,
      p_as_of_date: asOfDate,
    }
  );

  if (rpcErr) {
    return jsonResponse(
      {
        success: false,
        dry_run: effectiveDryRun,
        error: rpcErr.message,
      },
      500
    );
  }

  // 2. If in dry-run mode, return immediately without deleting Clerk / Auth accounts or revoking sessions
  if (effectiveDryRun) {
    return jsonResponse({
      success: true,
      mode: 'dry_run',
      permanent_deletion_enabled: permanentEnabled,
      clerk_configured: Boolean(clerkSecretKey),
      batch_limit: batchSize,
      report,
    });
  }

  // 3. In approved execute mode, purge queued Clerk & Auth accounts in controlled batches
  const { data: pendingRows, error: pendingErr } = await supabaseAdmin
    .from('pending_auth_deletions')
    .select('user_id, clerk_user_id, deletion_reason')
    .is('completed_at', null)
    .order('queued_at', { ascending: true })
    .limit(batchSize);

  if (pendingErr) {
    return jsonResponse(
      {
        success: false,
        mode: 'execute',
        clerk_configured: Boolean(clerkSecretKey),
        batch_limit: batchSize,
        report,
        auth_cleanup_error: pendingErr.message,
      },
      500
    );
  }

  const deletedAuthIds: string[] = [];
  const deletedClerkUserIds: string[] = [];
  const failedAuthDeletes: Array<{ user_id: string; clerk_user_id?: string | null; error: string }> = [];
  const failedStatusUpdates: Array<{ user_id: string; error: string }> = [];

  for (const row of pendingRows ?? []) {
    const typedRow = row as {
      user_id: string;
      clerk_user_id?: string | null;
      deletion_reason?: string | null;
    };
    const uid = String(typedRow.user_id);
    const clerkUserId = typedRow.clerk_user_id ? String(typedRow.clerk_user_id).trim() : '';

    let delErr: { status?: number; message: string } | null = null;

    if (clerkUserId) {
      if (!clerkSecretKey) {
        delErr = {
          status: 500,
          message: 'CLERK_SECRET_KEY is not configured in Edge Function secrets.',
        };
      } else {
        try {
          const clerkRes = await fetch(
            `https://api.clerk.com/v1/users/${encodeURIComponent(clerkUserId)}`,
            {
              method: 'DELETE',
              headers: {
                Authorization: `Bearer ${clerkSecretKey}`,
                'Content-Type': 'application/json',
              },
            }
          );
          if (!clerkRes.ok) {
            const errText = await clerkRes.text().catch(() => '');
            delErr = {
              status: clerkRes.status,
              message: errText || `Clerk delete failed with HTTP ${clerkRes.status}`,
            };
          }
        } catch (err) {
          delErr = {
            status: 502,
            message: err instanceof Error ? err.message : 'Clerk API request failed.',
          };
        }
      }
    } else {
      const { error: sbDelErr } = await supabaseAdmin.auth.admin.deleteUser(uid);
      if (sbDelErr) {
        delErr = { status: sbDelErr.status, message: sbDelErr.message };
      }
    }

    // Treat 404 / "not found" as already deleted so duplicate runs stay idempotent
    const notFound = Boolean(
      delErr && (delErr.status === 404 || /not found/i.test(delErr.message))
    );
    if (!delErr || notFound) {
      const { error: updateErr } = await supabaseAdmin
        .from('pending_auth_deletions')
        .update({ completed_at: new Date().toISOString() })
        .eq('user_id', uid);

      deletedAuthIds.push(uid);
      if (clerkUserId) {
        deletedClerkUserIds.push(clerkUserId);
      }
      if (updateErr) {
        failedStatusUpdates.push({ user_id: uid, error: updateErr.message });
      }
    } else {
      // Preserve completed_at = NULL so transient delete failures are retried in later runs
      failedAuthDeletes.push({
        user_id: uid,
        clerk_user_id: clerkUserId || null,
        error: delErr.message,
      });
    }
  }

  // 4. Members of deleted 3-month inactive groups are removed from that group only;
  // their personal accounts and active Clerk sessions remain intact.
  const revokedSessionUserIds: string[] = [];
  const failedSessionRevocations: Array<{ user_id: string; error: string }> = [];

  const { count: remainingAuthCount, error: remainingAuthErr } = await supabaseAdmin
    .from('pending_auth_deletions')
    .select('user_id', { count: 'exact', head: true })
    .is('completed_at', null);

  const remainingCountError = remainingAuthErr
    ? `pending_auth_deletions: ${remainingAuthErr.message}`
    : null;
  const remainingPendingCount = remainingCountError
    ? null
    : (remainingAuthCount ?? 0);

  const hasFailures =
    failedAuthDeletes.length > 0 ||
    failedStatusUpdates.length > 0 ||
    Boolean(remainingCountError);

  return jsonResponse(
    {
      success: !hasFailures,
      mode: 'execute',
      clerk_configured: Boolean(clerkSecretKey),
      batch_limit: batchSize,
      remaining_pending_count: remainingPendingCount,
      remaining_auth_deletion_count: remainingAuthErr ? null : (remainingAuthCount ?? 0),
      remaining_session_logout_count: 0,
      remaining_count_error: remainingCountError,
      report,
      deleted_auth_user_ids: deletedAuthIds,
      deleted_clerk_user_ids: deletedClerkUserIds,
      failed_auth_deletes: failedAuthDeletes,
      failed_status_updates: failedStatusUpdates,
      revoked_session_user_ids: revokedSessionUserIds,
      failed_session_revocations: failedSessionRevocations,
    },
    hasFailures ? 207 : 200
  );
});
