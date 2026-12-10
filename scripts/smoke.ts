// Release gate for the list model and the stored-prefs parser. Runs under
// plain Node (type stripping), without bb, so the push hook can prove the
// sort and status rules on every pushed tip. Exits non-zero on the first
// broken rule, naming it.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  ancestorIds,
  buildGroups,
  DAY_MS,
  formatAge,
  groupView,
  HOUR_MS,
  isUrgentStatus,
  MINUTE_MS,
  type ModelThread,
  projectName,
  ROLLUP_KINDS,
  rowProminence,
  rowState,
  STATUS_PRIORITY,
  settledStatus,
  statusFromIndicator,
  threadStatus,
  threadsWithStatus,
} from "../src/model.ts";
import {
  classifyDispatchOrigin,
  type DispatchOriginInput,
  EMPTY_ORIGINS,
  hasImmutableLiveOrigin,
  MAX_STORED_ORIGINS,
  MAX_STORED_ORIGINS_BYTES,
  type OriginThread,
  parseStoredOrigins,
  recordOrigin,
  resolveThreadOrigin,
  serializeOrigins,
  trackBoundedId,
} from "../src/origin.ts";
import {
  isBackfillMarkerComplete,
  mergeBackfilledOrigins,
  parseStartedThreadsLedger,
  STARTED_THREADS_FILENAME,
  scanStartedThreadsLedgers,
  THREAD_STORAGE_DIRNAME,
} from "../src/origin-backfill.ts";
import { listOriginsOutputSchema, nullInputSchema } from "../src/origin-contract.ts";
import { parsePrefs } from "../src/prefs-parse.ts";

/** Fixed clock so ages and orders never depend on when the gate runs. */
const NOW = Date.UTC(2026, 10, 20, 12, 0, 0);

/** No live work: what bb reports for a thread with nothing running. */
const IDLE_ACTIVITY: ModelThread["activity"] = {
  workflows: 0,
  backgroundAgents: 0,
  backgroundCommands: 0,
  planMode: 0,
};

function thread(
  id: string,
  projectId: string,
  minutesAgo: number,
  extra: Partial<ModelThread> = {},
): ModelThread {
  const at = NOW - minutesAgo * MINUTE_MS;
  return {
    id,
    projectId,
    parentThreadId: null,
    displayTitle: id,
    indicator: "none",
    activity: IDLE_ACTIVITY,
    isPinned: false,
    isHidden: false,
    isArchived: false,
    updatedAt: at,
    latestAttentionAt: 0,
    ...extra,
  };
}

function dispatch(overrides: Partial<DispatchOriginInput> = {}): DispatchOriginInput {
  return {
    thread: {
      id: "thr_1",
      status: "pending",
      originPluginId: null,
      parentThreadId: null,
      lifecycleOwnerThreadId: null,
      originKind: null,
      queuedMessageCount: 0,
    },
    origin: "app",
    originPluginId: null,
    initiator: "user",
    senderThreadId: null,
    parentThreadId: null,
    queuedMessages: [],
    ...overrides,
  };
}

const checks: [string, () => void | Promise<void>][] = [
  [
    "projects sort by latest activity, not by creation order",
    () => {
      const projects = [
        { id: "old", name: "Old", isPersonal: false },
        { id: "busy", name: "Busy", isPersonal: false },
        { id: "empty", name: "Empty", isPersonal: false },
      ];
      const { projects: groups } = buildGroups(
        [thread("a", "old", 300), thread("b", "busy", 2), thread("c", "old", 60)],
        projects,
      );
      assert.deepEqual(
        groups.map((group) => group.key),
        ["busy", "old", "empty"],
      );
    },
  ],
  [
    "threads sort newest first and a busy child lifts its parent",
    () => {
      const { projects: groups } = buildGroups(
        [
          thread("parent", "p", 500),
          thread("child", "p", 1, { parentThreadId: "parent" }),
          thread("solo", "p", 30),
        ],
        [{ id: "p", name: "P", isPersonal: false }],
      );
      const roots = groups[0]?.roots ?? [];
      assert.deepEqual(
        roots.map((node) => node.thread.id),
        ["parent", "solo"],
      );
      assert.equal(roots[0]?.children[0]?.thread.id, "child");
    },
  ],
  [
    "attention time counts as activity",
    () => {
      const { projects: groups } = buildGroups(
        [thread("x", "p", 100), thread("y", "p", 200, { latestAttentionAt: NOW - MINUTE_MS })],
        [{ id: "p", name: "P", isPersonal: false }],
      );
      assert.equal(groups[0]?.roots[0]?.thread.id, "y");
    },
  ],
  [
    "pinned threads leave their project; hidden and archived threads never show",
    () => {
      const { pinned, projects: groups } = buildGroups(
        [
          thread("pin", "p", 5, { isPinned: true }),
          thread("hid", "p", 1, { isHidden: true }),
          thread("arc", "p", 1, { isArchived: true }),
          thread("keep", "p", 9),
        ],
        [{ id: "p", name: "P", isPersonal: false }],
      );
      assert.deepEqual(
        pinned.threads.map((t) => t.id),
        ["pin"],
      );
      assert.deepEqual(
        groups[0]?.threads.map((t) => t.id),
        ["keep"],
      );
    },
  ],
  [
    "orphans and parent cycles stay visible as roots",
    () => {
      const { projects: groups } = buildGroups(
        [
          thread("orphan", "p", 1, { parentThreadId: "gone" }),
          thread("c1", "p", 2, { parentThreadId: "c2" }),
          thread("c2", "p", 3, { parentThreadId: "c1" }),
        ],
        [{ id: "p", name: "P", isPersonal: false }],
      );
      const ids = new Set<string>();
      const walk = (nodes: NonNullable<(typeof groups)[0]>["roots"]) => {
        for (const node of nodes) {
          ids.add(node.thread.id);
          walk(node.children);
        }
      };
      walk(groups[0]?.roots ?? []);
      assert.deepEqual([...ids].sort(), ["c1", "c2", "orphan"]);
    },
  ],
  [
    "the personal project takes bb's Threads label, never null",
    () => {
      const personal = { id: "me", name: null as unknown as string, isPersonal: true };
      const { projects: groups } = buildGroups([thread("t", "me", 1)], [personal]);
      assert.equal(groups[0] && projectName(groups[0]), "Threads");
    },
  ],
  [
    "a thread of an unknown project keeps a group",
    () => {
      const { projects: groups } = buildGroups([thread("t", "late", 1)], []);
      assert.equal(groups[0]?.key, "late");
      assert.equal(groups[0]?.kind, "pending");
    },
  ],
  [
    "indicators map to status classes; unknown kinds fall back to idle",
    () => {
      assert.equal(statusFromIndicator("waiting-for-input"), "needs-input");
      assert.equal(statusFromIndicator("unread-error"), "error");
      assert.equal(statusFromIndicator("queued-failed"), "error");
      assert.equal(statusFromIndicator("runtime"), "working");
      assert.equal(statusFromIndicator("workflow"), "background");
      assert.equal(statusFromIndicator("queued-waiting"), "queued");
      assert.equal(statusFromIndicator("unread-success"), "unread");
      assert.equal(statusFromIndicator("some-future-kind"), "idle");
    },
  ],
  [
    "counts and the filter hold the unread state while background work is live",
    () => {
      // A provider ends a turn and starts the next by itself when a background
      // task returns. In that gap bb reports the unread dot over the live task.
      const { projects: groups, counts } = buildGroups(
        [
          thread("agent", "p", 1, {
            indicator: "unread-success",
            activity: { ...IDLE_ACTIVITY, backgroundAgents: 1 },
          }),
          thread("command", "p", 2, {
            indicator: "unread-success",
            activity: { ...IDLE_ACTIVITY, backgroundCommands: 2 },
          }),
          thread("done", "p", 3, { indicator: "unread-success" }),
          // Live work never hides a state that outranks it in bb's order.
          thread("failed", "p", 4, {
            indicator: "unread-error",
            activity: { ...IDLE_ACTIVITY, backgroundAgents: 1 },
          }),
        ],
        [{ id: "p", name: "P", isPersonal: false }],
      );
      const group = groups[0];
      assert.ok(group);
      assert.deepEqual(
        threadsWithStatus(group, "background").map((t) => t.id),
        ["agent", "command"],
      );
      assert.deepEqual(
        threadsWithStatus(group, "unread").map((t) => t.id),
        ["done"],
      );
      assert.equal(group.counts.get("background"), 2);
      assert.equal(counts.get("unread"), 1);
      assert.equal(counts.get("error"), 1);
    },
  ],
  [
    "a thread reads as unread only when its turn has fully completed",
    () => {
      const status = (
        indicator: Parameters<typeof threadStatus>[0]["indicator"],
        activity = IDLE_ACTIVITY,
      ) => threadStatus({ indicator, activity });
      const oneCommand = { ...IDLE_ACTIVITY, backgroundCommands: 1 };
      // An intermediate message: the turn is still open.
      assert.equal(status("runtime"), "working");
      // A silent continuation: the turn ended, but the command it waits for
      // is live, and the agent starts again when it returns. No clock is an
      // input, so this holds for as long as the command is live.
      assert.equal(status("unread-success", oneCommand), "background");
      // Genuine completion: the turn ended and nothing is live.
      assert.equal(status("unread-success"), "unread");
      // A read thread with live work was never unread; it stays background.
      assert.equal(status("background-command", oneCommand), "background");
    },
  ],
  [
    "only the unread state yields to live work",
    () => {
      const live = { activity: { ...IDLE_ACTIVITY, backgroundCommands: 1 } };
      const idle = { activity: IDLE_ACTIVITY };
      assert.equal(settledStatus("unread", live), "background");
      assert.equal(settledStatus("unread", idle), "unread");
      for (const kind of STATUS_PRIORITY.filter((other) => other !== "unread")) {
        assert.equal(settledStatus(kind, live), kind);
      }
    },
  ],
  [
    "a row's label follows the state it shows",
    () => {
      const live = { activity: { ...IDLE_ACTIVITY, backgroundAgents: 1 } };
      const unread = { indicator: "unread-success", label: "Unread thread succeeded" };
      // Held back: bb's label names the dot the row no longer shows.
      assert.deepEqual(rowState({ ...unread, rowStatus: null }, live), {
        kind: "background",
        label: "Background",
      });
      // Not held back: bb's own label stays.
      // The row's own thread is the only input, so a collapsed sub-thread's
      // work cannot reach this state.
      assert.deepEqual(rowState({ ...unread, rowStatus: null }, { activity: IDLE_ACTIVITY }), {
        kind: "unread",
        label: "Unread thread succeeded",
      });
      // Another plugin's status is what the row draws, so its label wins.
      assert.deepEqual(
        rowState(
          { indicator: "unread-success", label: "Syncing", rowStatus: { label: "Syncing" } },
          live,
        ),
        { kind: "background", label: "Syncing" },
      );
      assert.deepEqual(rowState({ indicator: "none", label: null, rowStatus: null }, live), {
        kind: "idle",
        label: "Idle",
      });
    },
  ],
  [
    "ages read as bb-style compact labels",
    () => {
      assert.equal(formatAge(NOW - 10_000, NOW), "now");
      assert.equal(formatAge(NOW - 5 * MINUTE_MS, NOW), "5m");
      assert.equal(formatAge(NOW - 3 * HOUR_MS, NOW), "3h");
      assert.equal(formatAge(NOW - 2 * DAY_MS, NOW), "2d");
      assert.equal(formatAge(NOW + MINUTE_MS, NOW), "now");
    },
  ],
  [
    "stored prefs are validated and fall back on bad data",
    () => {
      assert.deepEqual(parsePrefs("not json"), {
        collapsedGroups: [],
        collapsedThreads: [],
        filter: "all",
      });
      assert.deepEqual(
        parsePrefs(JSON.stringify({ collapsedGroups: ["a", 3, ""], filter: "rm -rf" })),
        { collapsedGroups: ["a"], collapsedThreads: [], filter: "all" },
      );
      assert.equal(parsePrefs(JSON.stringify({ filter: "needs-input" })).filter, "needs-input");
      // Calm states have no chip, so a stored filter on them would hide most
      // threads with nothing on screen to clear it.
      assert.equal(parsePrefs(JSON.stringify({ filter: "idle" })).filter, "all");
      assert.equal(parsePrefs(JSON.stringify({ filter: "draft" })).filter, "all");
      assert.equal(
        parsePrefs(JSON.stringify({ collapsedThreads: ["x".repeat(300)] })).collapsedThreads.length,
        0,
      );
    },
  ],
  [
    "chip states run in attention order and leave out the calm states",
    () => {
      assert.deepEqual(ROLLUP_KINDS, [
        "needs-input",
        "error",
        "working",
        "queued",
        "background",
        "unread",
      ]);
    },
  ],
  [
    "the open thread's ancestors are found, and a parent cycle ends",
    () => {
      const threads = [
        thread("root", "p", 1),
        thread("mid", "p", 1, { parentThreadId: "root" }),
        thread("leaf", "p", 1, { parentThreadId: "mid" }),
        thread("c1", "p", 1, { parentThreadId: "c2" }),
        thread("c2", "p", 1, { parentThreadId: "c1" }),
      ];
      assert.deepEqual([...ancestorIds(threads, "leaf")].sort(), ["mid", "root"]);
      assert.deepEqual([...ancestorIds(threads, "root")], []);
      assert.deepEqual([...ancestorIds(threads, null)], []);
      assert.deepEqual([...ancestorIds(threads, "c1")].sort(), ["c1", "c2"]);
      // Walked over one group's threads, a chain through a thread outside the
      // group (archived, pinned) stops there, as the rendered tree does.
      const withoutMid = threads.filter((t) => t.id !== "mid");
      assert.deepEqual([...ancestorIds(withoutMid, "leaf")], ["mid"]);
    },
  ],
  [
    "a status filter lists matching threads flat, newest first, ties by title",
    () => {
      const { projects: groups } = buildGroups(
        [
          thread("b", "p", 5, { indicator: "unread-success" }),
          thread("a", "p", 5, { indicator: "unread-success", parentThreadId: "z" }),
          thread("z", "p", 1, { indicator: "unread-success" }),
          thread("busy", "p", 0, { indicator: "runtime" }),
        ],
        [{ id: "p", name: "P", isPersonal: false }],
      );
      const group = groups[0];
      assert.ok(group);
      assert.equal(group.kind, "project");
      assert.deepEqual(
        threadsWithStatus(group, "unread").map((t) => t.id),
        ["z", "a", "b"],
      );
      assert.equal(group.counts.get("unread"), 3);
      assert.equal(group.counts.get("working"), 1);
    },
  ],
  [
    "a group's body: tree, filter matches with the open thread, or left out",
    () => {
      const { pinned, projects: groups } = buildGroups(
        [
          thread("busy", "p", 0, { indicator: "runtime" }),
          thread("open", "p", 3),
          thread("done", "p", 9, { indicator: "unread-success" }),
        ],
        [{ id: "p", name: "P", isPersonal: false }],
      );
      const group = groups[0];
      assert.ok(group);
      const ids = (view: ReturnType<typeof groupView>) =>
        view && view.mode === "flat" ? view.threads.map((t) => t.id) : view;
      assert.deepEqual(groupView(group, "all", false, "open"), {
        mode: "tree",
        expanded: true,
        toggleLocked: false,
      });
      // The header agrees with the body: closed when collapsed, locked open
      // under a filter.
      assert.equal(groupView(group, "all", true, "open")?.expanded, false);
      assert.equal(groupView(group, "working", true, "open")?.expanded, true);
      assert.equal(groupView(group, "working", true, "open")?.toggleLocked, true);
      // Collapsed: only the open thread stays; none open, an empty body.
      assert.deepEqual(ids(groupView(group, "all", true, "open")), ["open"]);
      assert.deepEqual(ids(groupView(group, "all", true, null)), []);
      // Filtered: matches plus the open thread first, collapse ignored.
      assert.deepEqual(ids(groupView(group, "working", true, "open")), ["open", "busy"]);
      assert.deepEqual(ids(groupView(group, "working", false, "busy")), ["busy"]);
      // No match and the open thread elsewhere: the group is left out.
      assert.equal(groupView(group, "needs-input", false, "other"), null);
      // Empty Pinned has no header, as in bb's list.
      assert.equal(groupView(pinned, "all", false, null), null);
    },
  ],
  [
    "dispatch origin classifies initial creation and keeps UI forks user",
    () => {
      // User opening or forking from the BB UI stays user.
      assert.equal(classifyDispatchOrigin(dispatch()), "user");
      assert.equal(
        classifyDispatchOrigin(
          dispatch({
            parentThreadId: "thr_parent",
            thread: {
              id: "thr_fork",
              status: "pending",
              originPluginId: null,
              parentThreadId: "thr_parent",
              lifecycleOwnerThreadId: null,
              originKind: "fork",
              queuedMessageCount: 0,
            },
          }),
        ),
        "user",
      );
      // Agent forking via CLI classifies as agent.
      assert.equal(
        classifyDispatchOrigin(
          dispatch({
            origin: "cli",
            parentThreadId: "thr_parent",
            thread: {
              id: "thr_cli_fork",
              status: "pending",
              originPluginId: null,
              parentThreadId: "thr_parent",
              lifecycleOwnerThreadId: null,
              originKind: "fork",
              queuedMessageCount: 0,
            },
          }),
        ),
        "agent",
      );
      // Standalone agent thread spawned via CLI or SDK without a parent.
      assert.equal(classifyDispatchOrigin(dispatch({ origin: "cli" })), "agent");
      assert.equal(classifyDispatchOrigin(dispatch({ origin: "sdk" })), "agent");
      // Automations plugin gets its own class; other plugins map to agent.
      assert.equal(
        classifyDispatchOrigin(dispatch({ origin: "plugin", originPluginId: "automations" })),
        "automation",
      );
      assert.equal(
        classifyDispatchOrigin(dispatch({ origin: "plugin", originPluginId: "super-agent" })),
        "agent",
      );
      // Non-fork child / lifecycle-owned threads classify as agent even with app origin.
      assert.equal(classifyDispatchOrigin(dispatch({ parentThreadId: "thr_parent" })), "agent");
    },
  ],
  [
    "dispatch origin ignores follow-ups, null origins, and skips immutable live origins from KV",
    () => {
      // Inline follow-up on a still-pending thread with queued creation messages is ignored.
      assert.equal(
        classifyDispatchOrigin(
          dispatch({
            origin: "plugin",
            originPluginId: "super-agent",
            thread: {
              id: "thr_queued_user",
              status: "pending",
              originPluginId: null,
              parentThreadId: null,
              lifecycleOwnerThreadId: null,
              originKind: null,
              queuedMessageCount: 1,
            },
          }),
        ),
        null,
      );
      // Core-driven sends/retries carry null origin and never classify as initial creation.
      assert.equal(classifyDispatchOrigin(dispatch({ origin: null, initiator: "agent" })), null);
      // Immutable live origin helper skips plugin/lifecycle-owned threads from KV writes.
      assert.equal(
        hasImmutableLiveOrigin({ originPluginId: "automations", lifecycleOwnerThreadId: null }),
        true,
      );
      assert.equal(
        hasImmutableLiveOrigin({ originPluginId: null, lifecycleOwnerThreadId: "thr_owner" }),
        true,
      );
      assert.equal(
        hasImmutableLiveOrigin({ originPluginId: null, lifecycleOwnerThreadId: null }),
        false,
      );
      // Grouped retry on a pending thread follows the first queued message.
      assert.equal(
        classifyDispatchOrigin(
          dispatch({
            origin: "mixed",
            initiator: "mixed",
            queuedMessages: [
              { origin: "app", originPluginId: null, initiator: "user", senderThreadId: null },
              {
                origin: "cli",
                originPluginId: null,
                initiator: "agent",
                senderThreadId: "thr_agent",
              },
            ],
          }),
        ),
        "user",
      );
      // Follow-up tell on an already-started user thread is ignored.
      assert.equal(
        classifyDispatchOrigin(
          dispatch({
            thread: {
              id: "thr_1",
              status: "idle",
              originPluginId: null,
              parentThreadId: null,
              lifecycleOwnerThreadId: null,
              originKind: null,
              queuedMessageCount: 0,
            },
            origin: "cli",
            initiator: "agent",
            senderThreadId: "thr_other",
          }),
        ),
        null,
      );
    },
  ],
  [
    "row origin prefers live bb fields, keeps UI forks user, and ignores prototype keys",
    () => {
      const row = (id: string, extra: Partial<OriginThread> = {}): OriginThread => ({
        id,
        parentThreadId: null,
        lifecycleOwnerThreadId: null,
        originPluginId: null,
        originKind: null,
        ...extra,
      });
      assert.equal(resolveThreadOrigin(row("thr_u"), EMPTY_ORIGINS), "user");
      assert.equal(
        resolveThreadOrigin(
          row("thr_ui_fork", { parentThreadId: "thr_p", originKind: "fork" }),
          EMPTY_ORIGINS,
        ),
        "user",
      );
      assert.equal(
        resolveThreadOrigin(row("thr_cli_fork", { parentThreadId: "thr_p", originKind: "fork" }), {
          thr_cli_fork: "agent",
        }),
        "agent",
      );
      assert.equal(
        resolveThreadOrigin(row("thr_auto", { originPluginId: "automations" }), EMPTY_ORIGINS),
        "automation",
      );
      assert.equal(
        resolveThreadOrigin(row("thr_child", { parentThreadId: "thr_p" }), EMPTY_ORIGINS),
        "agent",
      );
      assert.equal(
        resolveThreadOrigin(row("thr_owned", { lifecycleOwnerThreadId: "thr_p" }), EMPTY_ORIGINS),
        "agent",
      );
      assert.equal(
        resolveThreadOrigin(row("thr_plugin", { originPluginId: "super-agent" }), EMPTY_ORIGINS),
        "agent",
      );
      assert.equal(
        resolveThreadOrigin(row("thr_root_agent"), { thr_root_agent: "agent" }),
        "agent",
      );
      // Prototype property names must never resolve as non-user origins.
      assert.equal(resolveThreadOrigin(row("toString"), EMPTY_ORIGINS), "user");
      assert.equal(resolveThreadOrigin(row("constructor"), EMPTY_ORIGINS), "user");
    },
  ],
  [
    "stored origins enforce entry and UTF-8 JSON byte budgets with FIFO eviction",
    () => {
      const corrupt = JSON.parse(
        '{"thr_a":"agent","thr_b":"automation","thr_bad":"user","":"agent","__proto__":"agent"}',
      );
      const parsed = parseStoredOrigins(corrupt);
      assert.deepEqual(serializeOrigins(parsed), { thr_a: "agent", thr_b: "automation" });
      assert.equal(parseStoredOrigins(["not", "an", "object"]).size, 0);

      const bounded = new Map<string, "agent" | "automation">();
      assert.equal(recordOrigin(bounded, "thr_1", "agent", 2), true);
      assert.equal(recordOrigin(bounded, "thr_1", "automation", 2), false);
      assert.equal(recordOrigin(bounded, "thr_2", "automation", 2), true);
      assert.equal(recordOrigin(bounded, "thr_3", "agent", 2), true);
      assert.deepEqual(serializeOrigins(bounded), { thr_2: "automation", thr_3: "agent" });

      // Byte budget caps oversized ids well under bb's 256 KiB KV limit.
      const byteCapped = new Map<string, "agent" | "automation">();
      const longA = `thr_${"a".repeat(200)}`;
      const longB = `thr_${"b".repeat(200)}`;
      const longC = `thr_é${"c".repeat(200)}`;
      const smallByteLimit = 460;
      assert.equal(recordOrigin(byteCapped, longA, "agent", 10, smallByteLimit), true);
      assert.equal(recordOrigin(byteCapped, longB, "agent", 10, smallByteLimit), true);
      assert.equal(recordOrigin(byteCapped, longC, "agent", 10, smallByteLimit), true);
      assert.ok(
        Buffer.byteLength(JSON.stringify(serializeOrigins(byteCapped)), "utf8") <= smallByteLimit,
      );
      assert.equal(byteCapped.has(longC), true);
      assert.equal(byteCapped.has(longA), false);

      const userIds = new Set<string>();
      trackBoundedId(userIds, "u1", 2);
      trackBoundedId(userIds, "u2", 2);
      trackBoundedId(userIds, "u3", 2);
      assert.deepEqual([...userIds], ["u2", "u3"]);
    },
  ],
  [
    "origin RPC schemas accept valid payloads and reject count- or byte-oversized ones",
    () => {
      assert.deepEqual(nullInputSchema["~standard"].validate(null), { value: null });
      assert.ok(nullInputSchema["~standard"].validate({}).issues);
      assert.deepEqual(
        listOriginsOutputSchema["~standard"].validate({
          origins: { thr_1: "agent", thr_2: "automation" },
        }),
        { value: { origins: { thr_1: "agent", thr_2: "automation" } } },
      );
      assert.ok(
        listOriginsOutputSchema["~standard"].validate({ origins: { thr_1: "user" } }).issues,
      );
      assert.ok(listOriginsOutputSchema["~standard"].validate({ origins: {}, extra: true }).issues);
      const countOversized: Record<string, "agent"> = {};
      for (let i = 0; i <= MAX_STORED_ORIGINS; i += 1) countOversized[`t_${i}`] = "agent";
      assert.ok(listOriginsOutputSchema["~standard"].validate({ origins: countOversized }).issues);
      const byteOversized: Record<string, "agent"> = {};
      for (let i = 0; i < 1_000; i += 1) {
        const key = `thr_${String(i).padStart(4, "0")}_${"x".repeat(240)}`;
        byteOversized[key] = "agent";
      }
      assert.ok(
        Buffer.byteLength(JSON.stringify(byteOversized), "utf8") > MAX_STORED_ORIGINS_BYTES,
      );
      assert.ok(listOriginsOutputSchema["~standard"].validate({ origins: byteOversized }).issues);
    },
  ],
  [
    "started-threads ledger parsing and backfill merging keep live origins within byte and count caps",
    () => {
      const ledger = [
        "# comment line",
        "",
        "thr_helper1 helper",
        "thr_main1 main",
        "thr_helper1 main",
        "thr_bare\r",
        "thr_owner main",
        `thr_${"z".repeat(80)} main`,
        "not_a_thread helper",
        "__proto__ helper",
      ].join("\n");
      // Deduplicates keeping newest occurrence and rejects oversized (>64 char) forged ids.
      assert.deepEqual(parseStartedThreadsLedger(ledger, "thr_owner"), [
        "thr_main1",
        "thr_helper1",
        "thr_bare",
      ]);

      const existing = new Map<string, "agent" | "automation">([
        ["thr_auto", "automation"],
        ["thr_live", "agent"],
      ]);
      const merged = mergeBackfilledOrigins(
        existing,
        ["thr_old1", "thr_auto", "thr_excluded", "thr_old2", "thr_old1"],
        new Set(["thr_excluded"]),
        3,
      );
      // Cap of 3 keeps the newest backfilled id plus both live entries, never
      // overwriting thr_auto or evicting live entries behind older history.
      assert.equal(merged.added, 1);
      assert.deepEqual(serializeOrigins(merged.origins), {
        thr_old1: "agent",
        thr_auto: "automation",
        thr_live: "agent",
      });

      // Byte budget caps backfill so KV serialization can never exceed 256 KiB.
      const manyLong = Array.from(
        { length: 1_200 },
        (_, i) => `thr_${String(i).padStart(4, "0")}_${"a".repeat(200)}`,
      );
      const byteBounded = mergeBackfilledOrigins(existing, manyLong);
      assert.ok(
        Buffer.byteLength(JSON.stringify(serializeOrigins(byteBounded.origins)), "utf8") <=
          MAX_STORED_ORIGINS_BYTES,
      );
      assert.equal(byteBounded.origins.get("thr_auto"), "automation");
      assert.equal(byteBounded.origins.get("thr_live"), "agent");

      assert.equal(isBackfillMarkerComplete({ completedAt: 1_700_000_000_000 }), true);
      assert.equal(isBackfillMarkerComplete({ completedAt: 0 }), false);
      assert.equal(isBackfillMarkerComplete(null), false);
    },
  ],
  [
    "ledger backfill scanner orders by mtime, bounds results, skips symlinks/oversized, honors abort",
    async () => {
      const tmp = await mkdtemp(path.join(os.tmpdir(), "activity-list-smoke-"));
      try {
        // Missing thread-storage directory returns empty cleanly.
        assert.deepEqual(await scanStartedThreadsLedgers(tmp), {
          threadIds: [],
          ledgerCount: 0,
          skippedCount: 0,
        });

        const storage = path.join(tmp, THREAD_STORAGE_DIRNAME);
        // Deliberately name the older dir lexically first so it is scanned before the newer dir.
        const dirOld = path.join(storage, "thr_parent_a_old");
        const dirNew = path.join(storage, "thr_parent_z_new");
        const dirBig = path.join(storage, "thr_parent_big");
        const dirSymFile = path.join(storage, "thr_parent_sym");
        const externalDir = path.join(tmp, "outside");
        await Promise.all([
          mkdir(dirOld, { recursive: true }),
          mkdir(dirNew, { recursive: true }),
          mkdir(dirBig, { recursive: true }),
          mkdir(dirSymFile, { recursive: true }),
          mkdir(externalDir, { recursive: true }),
        ]);

        const oldFile = path.join(dirOld, STARTED_THREADS_FILENAME);
        const newFile = path.join(dirNew, STARTED_THREADS_FILENAME);
        const bigFile = path.join(dirBig, STARTED_THREADS_FILENAME);
        const outsideFile = path.join(externalDir, STARTED_THREADS_FILENAME);
        await writeFile(oldFile, "thr_first main\nthr_shared main\nthr_parent_a_old helper\n");
        await writeFile(newFile, "thr_second main\nthr_shared helper\n");
        await writeFile(bigFile, `${"thr_big main\n".repeat(40)}`);
        await writeFile(outsideFile, "thr_secret_leak main\n");

        const tOld = new Date("2026-01-01T00:00:00Z");
        const tNew = new Date("2026-02-01T00:00:00Z");
        await utimes(oldFile, tOld, tOld);
        await utimes(newFile, tNew, tNew);

        await symlink(outsideFile, path.join(dirSymFile, STARTED_THREADS_FILENAME));
        await symlink(externalDir, path.join(storage, "thr_symlink_dir"));

        const result = await scanStartedThreadsLedgers(tmp, { maxFileBytes: 128 });
        assert.deepEqual(result.threadIds, ["thr_first", "thr_second", "thr_shared"]);
        assert.equal(result.ledgerCount, 2);
        assert.equal(result.skippedCount, 2);

        const capped = await scanStartedThreadsLedgers(tmp, { maxFileBytes: 128, maxResults: 2 });
        assert.deepEqual(capped.threadIds, ["thr_second", "thr_shared"]);

        const aborted = new AbortController();
        aborted.abort();
        assert.deepEqual(await scanStartedThreadsLedgers(tmp, { signal: aborted.signal }), {
          threadIds: [],
          ledgerCount: 0,
          skippedCount: 0,
        });
      } finally {
        await rm(tmp, { recursive: true, force: true });
      }
    },
  ],
  [
    "row prominence dims resting agent rows while preserving active, menu, urgent, user, and automation states",
    () => {
      assert.equal(isUrgentStatus("needs-input"), true);
      assert.equal(isUrgentStatus("error"), true);
      assert.equal(isUrgentStatus("working"), false);
      assert.equal(isUrgentStatus("unread"), false);

      const base = {
        kind: "idle" as const,
        isActive: false,
        isUnread: false,
        isMenuOpen: false,
      };
      // Regular and automation rows never dim; unread or active makes them prominent.
      assert.equal(rowProminence({ ...base, origin: "user" }), "normal");
      assert.equal(rowProminence({ ...base, origin: "user", isUnread: true }), "prominent");
      assert.equal(rowProminence({ ...base, origin: "automation" }), "normal");
      assert.equal(rowProminence({ ...base, origin: "automation", isUnread: true }), "prominent");

      // Resting agent rows dim even when unread or working; open menus lift to normal without bolding.
      assert.equal(rowProminence({ ...base, origin: "agent" }), "dimmed");
      assert.equal(rowProminence({ ...base, origin: "agent", kind: "working" }), "dimmed");
      assert.equal(
        rowProminence({ ...base, origin: "agent", kind: "unread", isUnread: true }),
        "dimmed",
      );
      assert.equal(
        rowProminence({ ...base, origin: "agent", isUnread: true, isMenuOpen: true }),
        "normal",
      );
      assert.equal(rowProminence({ ...base, origin: "agent", isActive: true }), "prominent");

      // Urgent states (needs-input, error, or plugin error rowStatus) never dim.
      assert.equal(rowProminence({ ...base, origin: "agent", kind: "needs-input" }), "normal");
      assert.equal(
        rowProminence({ ...base, origin: "agent", kind: "error", isUnread: true }),
        "prominent",
      );
      assert.equal(rowProminence({ ...base, origin: "agent", rowStatusTone: "error" }), "normal");
      assert.equal(rowProminence({ ...base, origin: "agent", rowStatusTone: "running" }), "dimmed");
    },
  ],
];

let failed = 0;
for (const [name, run] of checks) {
  try {
    await run();
    console.log(`ok   ${name}`);
  } catch (error) {
    failed += 1;
    console.error(`FAIL ${name}\n${error instanceof Error ? error.message : String(error)}`);
  }
}
console.log(`${checks.length - failed}/${checks.length} smoke checks passed`);
if (failed > 0) process.exit(1);
