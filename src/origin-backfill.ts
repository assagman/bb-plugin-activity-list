// One-time read-only backfill from historical started-threads.txt ledgers under
// bb's server data directory. Owns all backfill constants, ledger parsing,
// budget-aware merging, and symlink-safe streaming filesystem scans so browser
// modules never import Node filesystem code or backfill-only helpers.
import { type Dirent, constants as fsConstants } from "node:fs";
import { type FileHandle, lstat, open, readdir } from "node:fs/promises";
import path from "node:path";
import {
  isPlainRecord,
  isSafeThreadId,
  isStoredOrigin,
  MAX_STORED_ORIGINS,
  MAX_STORED_ORIGINS_BYTES,
  readOwnField,
  type StoredThreadOrigin,
  trimOriginsToBudget,
} from "./origin.ts";

/** Versioned plugin KV marker recording that one-time ledger backfill finished. */
export const ORIGINS_BACKFILL_KEY = "thread-origins-backfill:v1";

/** Subdirectory under bb's dataDir holding per-thread storage directories. */
export const THREAD_STORAGE_DIRNAME = "thread-storage";

/** Ledger file where agents record spawned helper and main thread ids. */
export const STARTED_THREADS_FILENAME = "started-threads.txt";

/** Upper bound on thread-storage directories scanned during one-time backfill. */
export const MAX_LEDGER_DIRS = 5_000;

/** Upper bound on one ledger file size so malformed files cannot exhaust memory. */
export const MAX_LEDGER_FILE_BYTES = 64 * 1024;

/** Bounded parallel file reads during backfill to keep startup I/O gentle. */
const LEDGER_READ_CONCURRENCY = 16;

/** Strict bb thread id shape accepted from untrusted ledger files (live ids are 14 chars). */
const LEDGER_THREAD_ID_PATTERN = /^thr_[A-Za-z0-9_-]{1,60}$/;

/** Strict directory name for thread-storage entries, rejecting traversal paths. */
const THREAD_DIR_PATTERN = /^[A-Za-z0-9_-]{1,256}$/;

/** Optional bounds and cancellation signal for ledger scanning. */
export interface LedgerScanOptions {
  readonly signal?: AbortSignal;
  readonly maxDirs?: number;
  readonly maxFileBytes?: number;
  readonly maxResults?: number;
}

/** Outcome of scanning historical thread ledgers, oldest ledger first. */
export interface LedgerScanResult {
  readonly threadIds: readonly string[];
  readonly ledgerCount: number;
  readonly skippedCount: number;
}

/** Result of merging historical backfill ids into the live origins map. */
export interface BackfillMergeResult {
  readonly origins: Map<string, StoredThreadOrigin>;
  readonly added: number;
}

interface LedgerRecord {
  readonly mtimeMs: number;
  readonly ids: readonly string[];
}

/** Three mutually exclusive outcomes of reading one candidate ledger path. */
type LedgerReadResult = LedgerRecord | "absent" | "skipped";

/** True when an error simply means no ledger exists at that path. */
function isAbsentPathError(error: unknown): boolean {
  if (!(error instanceof Error) && !isPlainRecord(error)) return false;
  const code = "code" in error ? (error as { code?: unknown }).code : undefined;
  return code === "ENOENT" || code === "ENOTDIR";
}

/** Validates the persisted one-time backfill completion marker from KV. */
export function isBackfillMarkerComplete(raw: unknown): boolean {
  if (!isPlainRecord(raw)) return false;
  const completedAt = readOwnField(raw, "completedAt");
  return typeof completedAt === "number" && Number.isFinite(completedAt) && completedAt > 0;
}

/**
 * Parses unique thread ids from one started-threads.txt ledger (`<id>` or
 * `<id> <role>`), keeping the newest occurrence within the file and ignoring
 * blanks, `#` comments, malformed tokens, and any self-reference.
 */
export function parseStartedThreadsLedger(content: string, ownerThreadId?: string): string[] {
  const seen = new Set<string>();
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.length === 0 || line.startsWith("#")) continue;
    const token = line.split(/\s+/, 1)[0];
    if (token === undefined || token === ownerThreadId || !LEDGER_THREAD_ID_PATTERN.test(token)) {
      continue;
    }
    seen.delete(token);
    seen.add(token);
  }
  return [...seen];
}

/**
 * Merges historical agent-spawned thread ids behind live origins so existing
 * records keep their classification and sit at the newest end of strict FIFO
 * entry and UTF-8 byte budgets.
 */
export function mergeBackfilledOrigins(
  existing: ReadonlyMap<string, StoredThreadOrigin>,
  backfilledIds: readonly string[],
  excludedIds: ReadonlySet<string> = new Set(),
  maxEntries: number = MAX_STORED_ORIGINS,
  maxBytes: number = MAX_STORED_ORIGINS_BYTES,
): BackfillMergeResult {
  const live = new Map<string, StoredThreadOrigin>();
  for (const [id, origin] of existing) {
    if (isSafeThreadId(id) && isStoredOrigin(origin)) live.set(id, origin);
  }
  trimOriginsToBudget(live, maxEntries, maxBytes);

  const origins = new Map<string, StoredThreadOrigin>();
  for (const id of backfilledIds) {
    if (!isSafeThreadId(id) || excludedIds.has(id) || live.has(id)) continue;
    origins.delete(id);
    origins.set(id, "agent");
  }
  for (const [id, origin] of live) {
    origins.set(id, origin);
  }
  trimOriginsToBudget(origins, maxEntries, maxBytes);
  return { origins, added: origins.size - live.size };
}

/** Reads at most maxFileBytes from an open handle; returns null if file grew past the cap. */
async function readBoundedUtf8(handle: FileHandle, maxFileBytes: number): Promise<string | null> {
  const buf = Buffer.allocUnsafe(maxFileBytes + 1);
  let offset = 0;
  while (offset < buf.length) {
    const { bytesRead } = await handle.read(buf, offset, buf.length - offset, null);
    if (bytesRead === 0) break;
    offset += bytesRead;
  }
  return offset > maxFileBytes ? null : buf.subarray(0, offset).toString("utf8");
}

/**
 * Reads one regular ledger file without following symlinks or blocking on
 * FIFOs, enforcing maxFileBytes via both stat and bounded fd read.
 */
async function readSafeLedgerFile(
  filePath: string,
  ownerThreadId: string,
  maxFileBytes: number,
): Promise<LedgerReadResult> {
  let handle: FileHandle | null = null;
  try {
    // On platforms without O_NOFOLLOW, check lstat before open to reject symlinks.
    if (fsConstants.O_NOFOLLOW === undefined) {
      const pre = await lstat(filePath);
      if (!pre.isFile() || pre.size > maxFileBytes) return "skipped";
    }
    const flags =
      fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0);
    handle = await open(filePath, flags);
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > maxFileBytes) return "skipped";

    const text = await readBoundedUtf8(handle, maxFileBytes);
    if (text === null) return "skipped";
    return { mtimeMs: stat.mtimeMs, ids: parseStartedThreadsLedger(text, ownerThreadId) };
  } catch (error) {
    return isAbsentPathError(error) ? "absent" : "skipped";
  } finally {
    if (handle !== null) await handle.close();
  }
}

/** Reads sorted valid non-symlink thread directories under `<dataDir>/thread-storage`. */
async function listSafeStorageDirs(
  storageRoot: string,
  maxDirs: number,
): Promise<{ targets: string[]; overflowCount: number } | null> {
  let entries: Dirent[];
  try {
    entries = await readdir(storageRoot, { withFileTypes: true });
  } catch (error) {
    if (isAbsentPathError(error)) return null;
    throw error;
  }

  const dirs: string[] = [];
  for (const entry of entries) {
    if (entry.isDirectory() && THREAD_DIR_PATTERN.test(entry.name) && isSafeThreadId(entry.name)) {
      dirs.push(entry.name);
    }
  }
  dirs.sort();
  return {
    targets: dirs.slice(0, maxDirs),
    overflowCount: Math.max(0, dirs.length - maxDirs),
  };
}

/** Returns at most maxResults `(id, mtimeMs)` pairs ordered oldest-first. */
function newestEntries(
  newestById: ReadonlyMap<string, number>,
  maxResults: number,
): [string, number][] {
  return [...newestById.entries()].sort((a, b) => a[1] - b[1]).slice(-maxResults);
}

/** Folds one batch of ledger read results into the streaming id -> mtimeMs map. */
function mergeBatchResults(
  newestById: Map<string, number>,
  results: readonly LedgerReadResult[],
): { ledgers: number; skipped: number } {
  let ledgers = 0;
  let skipped = 0;
  for (const item of results) {
    if (item === "absent") continue;
    if (item === "skipped") {
      skipped += 1;
      continue;
    }
    ledgers += 1;
    for (const id of item.ids) {
      const prev = newestById.get(id);
      if (prev === undefined || item.mtimeMs >= prev) {
        // Refresh insertion slot so equal-mtime stable sort preserves newer-ledger line order.
        newestById.delete(id);
        newestById.set(id, item.mtimeMs);
      }
    }
  }
  return { ledgers, skipped };
}

/** Normalizes scan bounds from caller options with safe defaults. */
function resolveScanBounds(options: LedgerScanOptions): {
  maxDirs: number;
  maxFileBytes: number;
  maxResults: number;
} {
  return {
    maxDirs: options.maxDirs ?? MAX_LEDGER_DIRS,
    maxFileBytes: options.maxFileBytes ?? MAX_LEDGER_FILE_BYTES,
    maxResults: options.maxResults ?? MAX_STORED_ORIGINS,
  };
}

/**
 * Scans `<dataDir>/thread-storage/<threadId>/started-threads.txt` once and
 * returns up to maxResults discovered thread ids ordered oldest ledger first.
 * Streams into a bounded mtime map so many large ledgers cannot spike heap.
 */
export async function scanStartedThreadsLedgers(
  dataDir: string,
  options: LedgerScanOptions = {},
): Promise<LedgerScanResult> {
  const empty: LedgerScanResult = { threadIds: [], ledgerCount: 0, skippedCount: 0 };
  const { maxDirs, maxFileBytes, maxResults } = resolveScanBounds(options);
  const aborted = (): boolean => options.signal?.aborted === true;
  if (!dataDir || aborted() || maxDirs <= 0 || maxFileBytes <= 0 || maxResults <= 0) {
    return empty;
  }

  const storageRoot = path.join(dataDir, THREAD_STORAGE_DIRNAME);
  const listing = await listSafeStorageDirs(storageRoot, maxDirs);
  if (listing === null || aborted()) return empty;

  let ledgerCount = 0;
  let skippedCount = listing.overflowCount;
  let newestById = new Map<string, number>();

  for (let i = 0; i < listing.targets.length; i += LEDGER_READ_CONCURRENCY) {
    if (aborted()) return empty;
    const batch = listing.targets.slice(i, i + LEDGER_READ_CONCURRENCY);
    const results = await Promise.all(
      batch.map((dirName) =>
        readSafeLedgerFile(
          path.join(storageRoot, dirName, STARTED_THREADS_FILENAME),
          dirName,
          maxFileBytes,
        ),
      ),
    );
    const counts = mergeBatchResults(newestById, results);
    ledgerCount += counts.ledgers;
    skippedCount += counts.skipped;
    if (newestById.size > maxResults * 2) {
      newestById = new Map(newestEntries(newestById, maxResults));
    }
  }

  if (aborted()) return empty;
  return {
    threadIds: newestEntries(newestById, maxResults).map(([id]) => id),
    ledgerCount,
    skippedCount,
  };
}
