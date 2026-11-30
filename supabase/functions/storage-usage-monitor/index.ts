// ============================================================================
// RoomSplit Server-Side Edge Function: storage-usage-monitor
// Measures Supabase Storage object metadata sizes across all buckets and
// records daily database + Storage snapshots via PostgreSQL RPCs.
//
// SECURITY & SAFETY:
// - Completely separate from account-lifecycle-cleanup.
// - Uses SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, and STORAGE_MONITOR_CRON_SECRET
//   strictly server-side (Deno.env).
// - Never reads LIFECYCLE_CRON_SECRET or touches account lifecycle tables/RPCs.
// - Never deletes, archives, modifies, or moves any buckets, files, or data.
// - Aborts before recording a snapshot if any bucket/object listing fails so
//   a false zero-byte snapshot is never persisted.
// ============================================================================

import { createClient, type SupabaseClient } from 'npm:@supabase/supabase-js@2';

interface MonitorRequestBody {
  dryRun?: boolean;
  notes?: string;
}

interface BucketUsageSummary {
  bucket_id: string;
  bucket_name: string;
  public: boolean;
  file_count: number;
  bytes: number;
}

interface StorageMeasurementResult {
  total_bytes: number;
  total_files: number;
  bucket_count: number;
  buckets: BucketUsageSummary[];
  measurement_method: 'storage_object_metadata_sum';
  is_estimate: true;
}

interface StorageListItem {
  id: string | null;
  name: string;
  metadata?: Record<string, unknown> | null;
}

const STORAGE_WARNING_THRESHOLD_BYTES = 900_000_000;
const STORAGE_LIST_PAGE_SIZE = 1000;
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

function parseTimestampMs(rawTimestamp: string): number | null {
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

  const tsMs = parseTimestampMs(timestampHeader);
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

function parseObjectSizeBytes(
  item: StorageListItem,
  bucketName: string,
  prefix: string
): number {
  const rawSize = item.metadata?.size;
  let sizeBytes: number | null = null;

  if (typeof rawSize === 'number' && Number.isFinite(rawSize) && rawSize >= 0) {
    sizeBytes = Math.trunc(rawSize);
  } else if (typeof rawSize === 'string' && /^\d+$/.test(rawSize.trim())) {
    const parsed = Number(rawSize.trim());
    if (Number.isSafeInteger(parsed) && parsed >= 0) {
      sizeBytes = parsed;
    }
  }

  if (sizeBytes === null || !Number.isSafeInteger(sizeBytes)) {
    const objectPath = prefix ? `${prefix}/${item.name}` : item.name;
    throw new Error(
      `Missing or invalid metadata.size for Storage object "${bucketName}/${objectPath}".`
    );
  }

  return sizeBytes;
}

async function measureStorageUsage(
  supabaseAdmin: SupabaseClient
): Promise<StorageMeasurementResult> {
  const { data: buckets, error: bucketsError } = await supabaseAdmin.storage.listBuckets();
  if (bucketsError || !Array.isArray(buckets)) {
    throw new Error(
      `Failed to list Supabase Storage buckets: ${bucketsError?.message || 'Unexpected empty response.'}`
    );
  }

  const sortedBuckets = [...buckets].sort((a, b) => a.name.localeCompare(b.name));
  const bucketSummaries: BucketUsageSummary[] = [];
  let totalBytes = 0;
  let totalFiles = 0;

  for (const bucket of sortedBuckets) {
    if (!bucket?.id) {
      throw new Error('Encountered Storage bucket record without a valid bucket id.');
    }

    const prefixesToVisit: string[] = [''];
    const visitedPrefixes = new Set<string>();
    let bucketBytes = 0;
    let bucketFiles = 0;

    while (prefixesToVisit.length > 0) {
      const prefix = prefixesToVisit.pop() ?? '';
      if (visitedPrefixes.has(prefix)) {
        continue;
      }
      visitedPrefixes.add(prefix);

      let offset = 0;
      while (true) {
        const { data: entries, error: listError } = await supabaseAdmin.storage
          .from(bucket.id)
          .list(prefix, {
            limit: STORAGE_LIST_PAGE_SIZE,
            offset,
            sortBy: { column: 'name', order: 'asc' },
          });

        if (listError || !Array.isArray(entries)) {
          throw new Error(
            `Failed to list Storage objects in bucket "${bucket.name}" at "${prefix || '/'}": ${
              listError?.message || 'Unexpected empty response.'
            }`
          );
        }

        const typedEntries = entries as StorageListItem[];
        for (const entry of typedEntries) {
          if (!entry || typeof entry.name !== 'string') {
            throw new Error(
              `Encountered malformed Storage entry in bucket "${bucket.name}" at "${prefix || '/'}".`
            );
          }

          // Supabase Storage list() returns folder prefixes with id === null
          if (entry.id === null || entry.id === undefined) {
            if (entry.name.length > 0) {
              const childPrefix = prefix ? `${prefix}/${entry.name}` : entry.name;
              if (!visitedPrefixes.has(childPrefix)) {
                prefixesToVisit.push(childPrefix);
              }
            }
            continue;
          }

          const fileBytes = parseObjectSizeBytes(entry, bucket.name, prefix);
          if (!Number.isSafeInteger(totalBytes + fileBytes)) {
            throw new Error('Measured Storage byte total exceeded JavaScript safe integer range.');
          }
          bucketBytes += fileBytes;
          bucketFiles += 1;
          totalBytes += fileBytes;
          totalFiles += 1;
        }

        if (typedEntries.length < STORAGE_LIST_PAGE_SIZE) {
          break;
        }
        offset += typedEntries.length;
      }
    }

    bucketSummaries.push({
      bucket_id: bucket.id,
      bucket_name: bucket.name,
      public: Boolean(bucket.public),
      file_count: bucketFiles,
      bytes: bucketBytes,
    });
  }

  return {
    total_bytes: totalBytes,
    total_files: totalFiles,
    bucket_count: bucketSummaries.length,
    buckets: bucketSummaries,
    measurement_method: 'storage_object_metadata_sum',
    is_estimate: true,
  };
}

Deno.serve(async (req: Request): Promise<Response> => {
  if (req.method !== 'POST') {
    return jsonResponse({ error: 'Method not allowed. Use POST.' }, 405);
  }

  const supabaseUrl = Deno.env.get('SUPABASE_URL') ?? '';
  const serviceRoleKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '';
  const monitorCronSecret = (Deno.env.get('STORAGE_MONITOR_CRON_SECRET') ?? '').trim();

  if (!supabaseUrl || !serviceRoleKey) {
    return jsonResponse({ error: 'Server environment is missing Supabase credentials.' }, 500);
  }

  if (!monitorCronSecret) {
    return jsonResponse(
      { error: 'Server environment is missing STORAGE_MONITOR_CRON_SECRET.' },
      500
    );
  }

  const rawBody = await req.text();

  // Require dedicated STORAGE_MONITOR_CRON_SECRET via HMAC-SHA256
  // (x-monitor-timestamp + x-monitor-signature) or direct secret headers.
  const authHeader = req.headers.get('authorization') ?? '';
  const monitorHeader = (req.headers.get('x-monitor-cron-secret') ?? '').trim();
  const timestampHeader = (req.headers.get('x-monitor-timestamp') ?? '').trim();
  const signatureHeader = (req.headers.get('x-monitor-signature') ?? '').trim();
  const bearerToken = authHeader.toLowerCase().startsWith('bearer ')
    ? authHeader.slice(7).trim()
    : '';

  const authorizedByHmac = await verifyHmacSignature(
    monitorCronSecret,
    timestampHeader,
    signatureHeader,
    rawBody
  );
  const authorizedBySecret =
    (monitorHeader.length > 0 && constantTimeEqual(monitorHeader, monitorCronSecret)) ||
    (bearerToken.length > 0 && constantTimeEqual(bearerToken, monitorCronSecret));

  if (!authorizedByHmac && !authorizedBySecret) {
    return jsonResponse({ error: 'Unauthorized storage monitor trigger.' }, 401);
  }

  let body: MonitorRequestBody = {};
  try {
    if (rawBody.trim()) {
      const parsed = JSON.parse(rawBody);
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return jsonResponse({ error: 'Invalid JSON request body.' }, 400);
      }
      body = parsed as MonitorRequestBody;
    }
  } catch {
    return jsonResponse({ error: 'Invalid JSON request body.' }, 400);
  }

  if (body.dryRun !== undefined && typeof body.dryRun !== 'boolean') {
    return jsonResponse({ error: 'Invalid dryRun flag. Expected a boolean.' }, 400);
  }

  if (body.notes !== undefined && typeof body.notes !== 'string') {
    return jsonResponse({ error: 'Invalid notes field. Expected a string.' }, 400);
  }

  const isDryRun = body.dryRun === true;
  const cleanNotes =
    typeof body.notes === 'string' && body.notes.trim().length > 0
      ? body.notes.trim().slice(0, 500)
      : null;

  const supabaseAdmin = createClient(supabaseUrl, serviceRoleKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });

  // 1. Measure Storage object metadata across all buckets first.
  //    Never record a snapshot if Storage measurement fails.
  let storageMeasurement: StorageMeasurementResult;
  try {
    storageMeasurement = await measureStorageUsage(supabaseAdmin);
  } catch (err) {
    return jsonResponse(
      {
        success: false,
        mode: isDryRun ? 'dry_run' : 'record',
        snapshot_recorded: false,
        error:
          err instanceof Error
            ? err.message
            : 'Failed to measure Supabase Storage usage across buckets.',
      },
      502
    );
  }

  const storageWarningTriggered =
    storageMeasurement.total_bytes >= STORAGE_WARNING_THRESHOLD_BYTES;
  const storageUtilizationPct =
    Math.round((storageMeasurement.total_bytes / STORAGE_WARNING_THRESHOLD_BYTES) * 10000) /
    100;

  // 2. Dry-run mode: read DB metrics only, without inserting into storage_usage_snapshots
  if (isDryRun) {
    const { data: dbMetrics, error: dbMetricsErr } = await supabaseAdmin.rpc(
      'get_roomsplit_storage_metrics'
    );

    if (dbMetricsErr) {
      return jsonResponse(
        {
          success: false,
          mode: 'dry_run',
          snapshot_recorded: false,
          storage: storageMeasurement,
          error: `Failed to fetch database usage metrics: ${dbMetricsErr.message}`,
        },
        500
      );
    }

    return jsonResponse({
      success: true,
      mode: 'dry_run',
      snapshot_recorded: false,
      storage_warning_threshold_bytes: STORAGE_WARNING_THRESHOLD_BYTES,
      storage_warning_triggered: storageWarningTriggered,
      storage_utilization_pct: storageUtilizationPct,
      storage_usage_is_estimate: true,
      warning_message: storageWarningTriggered
        ? `Estimated Supabase Storage usage (${storageMeasurement.total_bytes} bytes) reached or exceeded ${STORAGE_WARNING_THRESHOLD_BYTES} bytes.`
        : null,
      storage: storageMeasurement,
      database: dbMetrics,
    });
  }

  // 3. Record mode: call record_roomsplit_storage_usage_snapshot with measured Storage bytes
  const { data: snapshot, error: snapshotErr } = await supabaseAdmin.rpc(
    'record_roomsplit_storage_usage_snapshot',
    {
      p_storage_bucket_bytes: storageMeasurement.total_bytes,
      p_storage_warning_threshold_bytes: STORAGE_WARNING_THRESHOLD_BYTES,
      p_alert_dispatched: false,
      p_notes: cleanNotes,
    }
  );

  if (snapshotErr) {
    return jsonResponse(
      {
        success: false,
        mode: 'record',
        snapshot_recorded: false,
        storage: storageMeasurement,
        error: `Failed to record storage usage snapshot: ${snapshotErr.message}`,
      },
      500
    );
  }

  return jsonResponse({
    success: true,
    mode: 'record',
    snapshot_recorded: true,
    storage_warning_threshold_bytes: STORAGE_WARNING_THRESHOLD_BYTES,
    storage_warning_triggered: storageWarningTriggered,
    storage_utilization_pct: storageUtilizationPct,
    storage_usage_is_estimate: true,
    warning_message: storageWarningTriggered
      ? `Estimated Supabase Storage usage (${storageMeasurement.total_bytes} bytes) reached or exceeded ${STORAGE_WARNING_THRESHOLD_BYTES} bytes.`
      : null,
    storage: storageMeasurement,
    snapshot,
  });
});
