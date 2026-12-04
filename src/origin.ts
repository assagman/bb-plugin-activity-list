// Pure thread-origin classification and bounded storage helpers. Kept free of
// React, Node, and SDK runtime imports so scripts/smoke.ts runs under plain
// Node and the browser bundle stays Node-free. Distinguishes user-opened
// threads from agent-spawned and automation threads so the sidebar can subtly
// mark non-user rows.
import type { MessageDispatchHookContext } from "@get-bb/plugin-sdk";
import type { PluginSidebarThread } from "@get-bb/plugin-sdk/app";

/** Plugin id bb's bundled Automations plugin stamps onto threads it creates. */
export const AUTOMATIONS_PLUGIN_ID = "automations";

/** Versioned plugin KV key storing non-user origins captured at thread creation. */
export const ORIGINS_STORAGE_KEY = "thread-origins:v1";

/** RPC cache tag invalidated whenever stored thread origins change. */
export const ORIGINS_RPC_TAG = "thread-origins";

/** Cap on stored thread origin entries for predictable RPC and memory cost. */
export const MAX_STORED_ORIGINS = 4_000;

/**
 * Authoritative UTF-8 JSON byte budget for the serialized origins object, kept
 * safely under bb's 256 KiB (262,144 byte) plugin KV value limit even if long
 * or multi-byte thread ids appear.
 */
export const MAX_STORED_ORIGINS_BYTES = 200 * 1024;

/** Upper bound on accepted thread ids, matching prefs-parse.ts. */
const MAX_THREAD_ID_LENGTH = 256;

/** Property names never accepted as keys in plain JSON records. */
const FORBIDDEN_KEYS: ReadonlySet<string> = new Set(["__proto__", "constructor", "prototype"]);

/** Non-user dispatch origins representing programmatic agent/CLI/SDK creation. */
const AGENT_DISPATCH_ORIGINS: ReadonlySet<string> = new Set(["cli", "sdk", "plugin"]);

/** Initiators that denote an agent or system created the initial turn. */
const AGENT_INITIATORS: ReadonlySet<string> = new Set(["agent", "system"]);

/** Shared UTF-8 encoder for exact JSON byte accounting without Node Buffer. */
const UTF8_ENCODER = new TextEncoder();

/** Empty JSON object `{}` size in UTF-8 bytes. */
const EMPTY_JSON_OBJECT_BYTES = 2;

/**
 * Non-empty JSON object framing overhead when each entry counts its own
 * `"key":"val",` syntax (`2` braces minus `1` trailing comma = `1` byte).
 */
const JSON_NON_EMPTY_OVERHEAD_BYTES = 1;

/** Per-entry JSON syntax bytes (`:` + two quotes around value + `,` separator). */
const JSON_ENTRY_SYNTAX_BYTES = 4;

/** Who opened a thread: the user in the UI, an agent, or an automation. */
export type ThreadOrigin = "user" | "agent" | "automation";

/** Non-user origins worth persisting and marking; user threads are the default. */
export type StoredThreadOrigin = Exclude<ThreadOrigin, "user">;

/** Map of thread id to recorded non-user origin served over RPC. */
export type OriginRecord = Readonly<Record<string, StoredThreadOrigin>>;

/** Shared empty record so initial renders avoid allocating a new object. */
export const EMPTY_ORIGINS: OriginRecord = Object.freeze({});

/** Accessible labels for non-user origins, shared by rows and the legend. */
export const ORIGIN_LABEL: Readonly<Record<StoredThreadOrigin, string>> = {
  agent: "Agent",
  automation: "Automation",
};

/** Stored origins in display order for the collapsible legend. */
export const STORED_ORIGIN_KINDS: readonly StoredThreadOrigin[] = ["agent", "automation"];

/** Queued dispatch fields needed to classify creator origin, derived from bb SDK types. */
export type DispatchOriginRow = Pick<
  MessageDispatchHookContext["queuedMessages"][number],
  "origin" | "originPluginId" | "initiator" | "senderThreadId"
>;

/** Message dispatch fields needed to classify creator origin, derived from bb SDK types. */
export type DispatchOriginInput = Pick<
  MessageDispatchHookContext,
  "origin" | "originPluginId" | "initiator" | "senderThreadId" | "parentThreadId"
> & {
  readonly thread: Pick<
    MessageDispatchHookContext["thread"],
    | "id"
    | "status"
    | "originPluginId"
    | "parentThreadId"
    | "lifecycleOwnerThreadId"
    | "originKind"
    | "queuedMessageCount"
  >;
  readonly queuedMessages: readonly DispatchOriginRow[];
};

/** Subset of PluginSidebarThread needed to resolve a row's display origin. */
export type OriginThread = Pick<
  PluginSidebarThread,
  "id" | "parentThreadId" | "lifecycleOwnerThreadId" | "originPluginId" | "originKind"
>;

/** Narrows an untrusted JSON value to a plain object record (Object or null prototype). */
export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/** Reads an own property from a record safely without prototype lookup. */
export function readOwnField(record: Readonly<Record<string, unknown>>, key: string): unknown {
  return Object.hasOwn(record, key) ? record[key] : undefined;
}

/** Rejects empty, oversized, or prototype-polluting strings used as map keys. */
export function isSafeThreadId(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= MAX_THREAD_ID_LENGTH &&
    !FORBIDDEN_KEYS.has(value)
  );
}

/** Narrows an untrusted value to a persisted non-user origin. */
export function isStoredOrigin(value: unknown): value is StoredThreadOrigin {
  return value === "agent" || value === "automation";
}

/** Exact UTF-8 JSON byte contribution of one `"id":"origin",` entry inside a serialized record. */
function originEntryJsonBytes(id: string, origin: StoredThreadOrigin): number {
  return (
    UTF8_ENCODER.encode(JSON.stringify(id)).byteLength + origin.length + JSON_ENTRY_SYNTAX_BYTES
  );
}

/** Serialized UTF-8 byte length of an origin map's JSON object representation. */
function originsMapJsonBytes(origins: ReadonlyMap<string, StoredThreadOrigin>): number {
  if (origins.size === 0) return EMPTY_JSON_OBJECT_BYTES;
  let total = JSON_NON_EMPTY_OVERHEAD_BYTES;
  for (const [id, origin] of origins) {
    total += originEntryJsonBytes(id, origin);
  }
  return total;
}

/** Exact serialized UTF-8 JSON byte length of a validated origin record. */
export function originsRecordJsonBytes(origins: OriginRecord): number {
  return UTF8_ENCODER.encode(JSON.stringify(origins)).byteLength;
}

/** Evicts oldest insertion-ordered keys until collection size is at most maxEntries. */
function evictOldest(collection: Map<string, unknown> | Set<string>, maxEntries: number): void {
  const limit = Math.max(0, maxEntries);
  while (collection.size > limit) {
    const oldest = collection.keys().next().value;
    if (oldest === undefined) break;
    collection.delete(oldest);
  }
}

/**
 * Trims oldest origin entries in place until both entry count and serialized
 * UTF-8 JSON byte length fit within their caps.
 */
export function trimOriginsToBudget(
  origins: Map<string, StoredThreadOrigin>,
  maxEntries: number = MAX_STORED_ORIGINS,
  maxBytes: number = MAX_STORED_ORIGINS_BYTES,
): void {
  if (maxEntries <= 0 || maxBytes < EMPTY_JSON_OBJECT_BYTES) {
    origins.clear();
    return;
  }
  evictOldest(origins, maxEntries);
  let bytes = originsMapJsonBytes(origins);
  while (bytes > maxBytes && origins.size > 0) {
    const oldest = origins.entries().next().value;
    if (oldest === undefined) break;
    origins.delete(oldest[0]);
    bytes =
      origins.size === 0
        ? EMPTY_JSON_OBJECT_BYTES
        : bytes - originEntryJsonBytes(oldest[0], oldest[1]);
  }
}

/**
 * Resolves origin solely from live bb thread fields, returning null for plain
 * user threads, UI forks, and standalone CLI/SDK root threads. Shared by both
 * server classification and sidebar rendering so the two cannot drift.
 */
export function liveThreadOrigin(thread: Omit<OriginThread, "id">): StoredThreadOrigin | null {
  if (thread.originPluginId === AUTOMATIONS_PLUGIN_ID) return "automation";
  if (thread.originPluginId !== null || thread.lifecycleOwnerThreadId !== null) return "agent";
  // UI forks carry parentThreadId with originKind === "fork" and remain user-opened.
  if (thread.parentThreadId !== null && thread.originKind !== "fork") return "agent";
  return null;
}

/**
 * True when bb permanently stamps origin on the thread row itself, so server
 * KV storage and RPC invalidation would duplicate immutable live fields.
 */
export function hasImmutableLiveOrigin(
  thread: Pick<OriginThread, "originPluginId" | "lifecycleOwnerThreadId">,
): boolean {
  return thread.originPluginId !== null || thread.lifecycleOwnerThreadId !== null;
}

/** True when dispatch metadata indicates a non-user agent/CLI/SDK/child spawn. */
function isAgentDispatch(
  ctx: DispatchOriginInput,
  source: DispatchOriginRow | DispatchOriginInput,
): boolean {
  if (ctx.parentThreadId !== null && ctx.thread.originKind !== "fork") return true;
  if (AGENT_INITIATORS.has(source.initiator)) return true;
  if (source.senderThreadId !== null && source.senderThreadId !== "mixed") return true;
  return source.origin !== null && AGENT_DISPATCH_ORIGINS.has(source.origin);
}

/**
 * Classifies a thread's creator from a message.dispatch checkpoint, or returns
 * null when the dispatch is not the thread's initial creation attempt.
 *
 * bb starts every newly created thread in "pending" and drops request origin
 * after creation. Checking "pending" (and ignoring inline sends while earlier
 * creation messages are already queued, or core-driven sends with null origin)
 * ensures a follow-up on a user-opened thread never reclassifies it.
 */
export function classifyDispatchOrigin(ctx: DispatchOriginInput): ThreadOrigin | null {
  if (ctx.thread.status !== "pending") return null;

  const live = liveThreadOrigin(ctx.thread);
  if (live !== null) return live;

  // An inline send arriving while initial message(s) are already queued is a follow-up.
  if (ctx.queuedMessages.length === 0 && ctx.thread.queuedMessageCount > 0) return null;

  const source = ctx.queuedMessages[0] ?? ctx;
  // Initial thread creation and fork requests always carry a non-null origin; null is a follow-up/retry.
  if (source.origin === null) return null;

  const dispatchPluginId = source.originPluginId !== "mixed" ? source.originPluginId : null;
  if (dispatchPluginId === AUTOMATIONS_PLUGIN_ID) return "automation";
  if (dispatchPluginId !== null) return "agent";
  return isAgentDispatch(ctx, source) ? "agent" : "user";
}

/**
 * Resolves a sidebar row's origin from live bb thread fields first, then the
 * server-recorded map for standalone threads spawned via CLI or SDK.
 */
export function resolveThreadOrigin(
  thread: OriginThread,
  storedOrigins: OriginRecord,
): ThreadOrigin {
  const live = liveThreadOrigin(thread);
  if (live !== null) return live;
  const stored = readOwnField(storedOrigins, thread.id);
  return isStoredOrigin(stored) ? stored : "user";
}

/**
 * Parses untrusted KV storage into a bounded insertion-ordered map, dropping
 * malformed entries and keeping the newest records within entry and byte caps.
 */
export function parseStoredOrigins(
  raw: unknown,
  maxEntries: number = MAX_STORED_ORIGINS,
  maxBytes: number = MAX_STORED_ORIGINS_BYTES,
): Map<string, StoredThreadOrigin> {
  const result = new Map<string, StoredThreadOrigin>();
  if (!isPlainRecord(raw)) return result;

  for (const [id, origin] of Object.entries(raw)) {
    if (isSafeThreadId(id) && isStoredOrigin(origin)) {
      result.set(id, origin);
    }
  }
  trimOriginsToBudget(result, maxEntries, maxBytes);
  return result;
}

/**
 * Records a thread's initial non-user origin once, evicting the oldest entries
 * when entry or byte caps are reached. Returns true only when the map changed.
 */
export function recordOrigin(
  origins: Map<string, StoredThreadOrigin>,
  threadId: string,
  origin: StoredThreadOrigin,
  maxEntries: number = MAX_STORED_ORIGINS,
  maxBytes: number = MAX_STORED_ORIGINS_BYTES,
): boolean {
  if (!isSafeThreadId(threadId) || maxEntries <= 0 || origins.has(threadId)) return false;
  if (JSON_NON_EMPTY_OVERHEAD_BYTES + originEntryJsonBytes(threadId, origin) > maxBytes) {
    return false;
  }
  origins.set(threadId, origin);
  trimOriginsToBudget(origins, maxEntries, maxBytes);
  return origins.has(threadId);
}

/**
 * Adds a thread id to a bounded FIFO set, used to remember pending user threads
 * in memory without persisting them to disk.
 */
export function trackBoundedId(
  ids: Set<string>,
  threadId: string,
  maxEntries: number = MAX_STORED_ORIGINS,
): void {
  if (!isSafeThreadId(threadId) || maxEntries <= 0 || ids.has(threadId)) return;
  evictOldest(ids, maxEntries - 1);
  ids.add(threadId);
}

/** Converts the origin map into a plain JSON-safe object for KV and RPC. */
export function serializeOrigins(
  origins: ReadonlyMap<string, StoredThreadOrigin>,
): Record<string, StoredThreadOrigin> {
  const out: Record<string, StoredThreadOrigin> = {};
  for (const [id, origin] of origins) {
    if (isSafeThreadId(id) && isStoredOrigin(origin)) {
      out[id] = origin;
    }
  }
  return out;
}
