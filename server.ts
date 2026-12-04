// bb-plugin-activity-list backend entry.
//
// Passively observes initial thread creation through message.dispatch so
// standalone threads spawned by agents or automations (which lose request
// origin once bb creates the row) can be distinguished from user-opened
// threads. On first load, performs a bounded one-time read-only backfill from
// historical started-threads.txt ledgers under bb's data directory. The
// dispatch hook stays synchronous, fail-open, and never blocks any turn.
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import {
  classifyDispatchOrigin,
  type DispatchOriginInput,
  hasImmutableLiveOrigin,
  ORIGINS_RPC_TAG,
  ORIGINS_STORAGE_KEY,
  parseStoredOrigins,
  recordOrigin,
  type StoredThreadOrigin,
  serializeOrigins,
  trackBoundedId,
} from "./src/origin.ts";
import {
  isBackfillMarkerComplete,
  mergeBackfilledOrigins,
  ORIGINS_BACKFILL_KEY,
  scanStartedThreadsLedgers,
} from "./src/origin-backfill.ts";
import { originRpcContract } from "./src/origin-contract.ts";

/** Formats an unknown failure concisely for plugin logs. */
function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Reads bb's server data directory safely, returning null when unavailable. */
function readServerDataDir(bb: BbPluginApi): string | null {
  try {
    const dir = bb.server?.experimental_dataDir;
    return typeof dir === "string" && dir.length > 0 ? dir : null;
  } catch (error) {
    bb.log.warn(`Could not read bb server dataDir: ${errorMessage(error)}`);
    return null;
  }
}

/** Hydrates persisted origins and the one-time backfill marker in parallel. */
async function hydrateOriginState(
  bb: BbPluginApi,
): Promise<{ origins: Map<string, StoredThreadOrigin>; backfillDone: boolean }> {
  const [originsRes, markerRes] = await Promise.allSettled([
    bb.storage.kv.get<unknown>(ORIGINS_STORAGE_KEY),
    bb.storage.kv.get<unknown>(ORIGINS_BACKFILL_KEY),
  ]);

  let origins = new Map<string, StoredThreadOrigin>();
  if (originsRes.status === "fulfilled") {
    origins = parseStoredOrigins(originsRes.value);
  } else {
    bb.log.warn(
      `Could not read stored thread origins; starting empty: ${errorMessage(originsRes.reason)}`,
    );
  }

  let backfillDone = true;
  if (markerRes.status === "fulfilled") {
    backfillDone = isBackfillMarkerComplete(markerRes.value);
  } else {
    bb.log.warn(
      `Could not read backfill status; skipping backfill: ${errorMessage(markerRes.reason)}`,
    );
  }

  return { origins, backfillDone };
}

/** Owns the live in-memory origin map, coalesced KV writes, and one-time backfill. */
class OriginTracker {
  private readonly bb: BbPluginApi;
  private origins: Map<string, StoredThreadOrigin>;
  // Remembers pending user-created threads in memory so a follow-up before the
  // initial turn leaves "pending" cannot reclassify them.
  private readonly observedUserThreads = new Set<string>();
  private readonly lifecycle = new AbortController();
  private deletedDuringBackfill: Set<string> | null = null;
  private dirty = false;
  private persistInFlight: Promise<boolean> | null = null;
  private backfillInFlight: Promise<void> | null = null;

  constructor(bb: BbPluginApi, initialOrigins: Map<string, StoredThreadOrigin>) {
    this.bb = bb;
    this.origins = initialOrigins;
  }

  private get disposed(): boolean {
    return this.lifecycle.signal.aborted;
  }

  /** Serializes current recorded non-user origins for RPC reads. */
  snapshot(): Record<string, StoredThreadOrigin> {
    return serializeOrigins(this.origins);
  }

  /** Observes one message.dispatch synchronously without ever throwing. */
  observeDispatch(ctx: DispatchOriginInput): void {
    if (this.disposed) return;
    try {
      // Threads with immutable bb origin fields (automations, plugins, lifecycle owners)
      // resolve directly on the sidebar row and never need KV storage or RPC refetches.
      if (hasImmutableLiveOrigin(ctx.thread)) return;
      const threadId = ctx.thread.id;
      if (this.origins.has(threadId) || this.observedUserThreads.has(threadId)) return;
      const detected = classifyDispatchOrigin(ctx);
      if (detected === "user") {
        trackBoundedId(this.observedUserThreads, threadId);
      } else if (detected !== null && recordOrigin(this.origins, threadId, detected)) {
        this.invalidateOrigins();
        void this.schedulePersist();
      }
    } catch (error) {
      this.bb.log.warn(`Could not classify thread origin: ${errorMessage(error)}`);
    }
  }

  /** Removes deleted threads from memory and schedules KV cleanup. */
  handleDeleted(threadId: string): void {
    if (this.disposed) return;
    this.observedUserThreads.delete(threadId);
    if (this.deletedDuringBackfill !== null) {
      trackBoundedId(this.deletedDuringBackfill, threadId);
    }
    if (this.origins.delete(threadId)) {
      this.invalidateOrigins();
      void this.schedulePersist();
    }
  }

  /** Kicks off the one-time historical ledger scan in the background. */
  startBackfill(dataDir: string): void {
    this.backfillInFlight = this.runOneTimeBackfill(dataDir);
  }

  /** Aborts any active backfill and drains in-flight KV persistence on unload. */
  async dispose(): Promise<void> {
    this.lifecycle.abort();
    if (this.backfillInFlight !== null) {
      await this.backfillInFlight;
    }
    if (this.persistInFlight !== null) {
      await this.persistInFlight;
    }
  }

  /** Coalesces rapid updates into one serialized KV write at a time. */
  private schedulePersist(): Promise<boolean> {
    this.dirty = true;
    if (this.persistInFlight === null) {
      this.persistInFlight = this.flushPersistLoop();
    }
    return this.persistInFlight;
  }

  private async flushPersistLoop(): Promise<boolean> {
    let ok = true;
    try {
      while (this.dirty) {
        this.dirty = false;
        const snapshot = serializeOrigins(this.origins);
        try {
          await this.bb.storage.kv.set(ORIGINS_STORAGE_KEY, snapshot);
          ok = true;
        } catch (error) {
          ok = false;
          this.bb.log.warn(`Could not persist thread origins: ${errorMessage(error)}`);
          break;
        }
      }
      return ok;
    } finally {
      this.persistInFlight = null;
    }
  }

  private invalidateOrigins(): void {
    if (this.disposed) return;
    try {
      this.bb.rpc.experimental_invalidate([ORIGINS_RPC_TAG]);
    } catch (error) {
      this.bb.log.warn(`Could not invalidate thread origins query: ${errorMessage(error)}`);
    }
  }

  private async runOneTimeBackfill(dataDir: string): Promise<void> {
    const deleted = new Set<string>();
    this.deletedDuringBackfill = deleted;
    try {
      const scan = await scanStartedThreadsLedgers(dataDir, { signal: this.lifecycle.signal });
      if (this.disposed) return;

      const excluded = new Set<string>([...this.observedUserThreads, ...deleted]);
      const merged = mergeBackfilledOrigins(this.origins, scan.threadIds, excluded);
      let persisted = true;
      if (merged.added > 0) {
        this.origins = merged.origins;
        this.invalidateOrigins();
        persisted = await this.schedulePersist();
      }
      if (!persisted || this.disposed) return;

      await this.bb.storage.kv.set(ORIGINS_BACKFILL_KEY, {
        completedAt: Date.now(),
        imported: merged.added,
        ledgers: scan.ledgerCount,
      });
      const skippedNote = scan.skippedCount > 0 ? ` (${scan.skippedCount} skipped)` : "";
      this.bb.log.info(
        `Backfilled ${merged.added} thread origin(s) from ${scan.ledgerCount} ledger(s)${skippedNote}`,
      );
    } catch (error) {
      if (!this.disposed) {
        this.bb.log.warn(`Thread origin backfill failed: ${errorMessage(error)}`);
      }
    } finally {
      this.deletedDuringBackfill = null;
      this.backfillInFlight = null;
    }
  }
}

/** Registers passive thread-origin tracking, one-time backfill, cleanup, and RPC. */
export default async function activityListPlugin(bb: BbPluginApi): Promise<void> {
  const initial = await hydrateOriginState(bb);
  const tracker = new OriginTracker(bb, initial.origins);

  bb.rpc.register(originRpcContract, {
    listOrigins() {
      return { origins: tracker.snapshot() };
    },
  });

  // Runs inside core's fail-closed admission checkpoint: stay synchronous,
  // swallow any observation failure, and always return "proceed".
  bb.experimental_hooks.on("message.dispatch", (ctx) => {
    tracker.observeDispatch(ctx);
    return { action: "proceed" };
  });

  bb.events.on("thread.deleted", ({ thread }) => {
    tracker.handleDeleted(thread.id);
  });

  bb.onDispose(async () => {
    await tracker.dispose();
  });

  if (!initial.backfillDone) {
    const dataDir = readServerDataDir(bb);
    if (dataDir !== null) {
      tracker.startBackfill(dataDir);
    }
  }
}
