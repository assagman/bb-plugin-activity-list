// Shared RPC contract between server.ts and the sidebar bundle. Built with
// minimal Standard Schema v1 validators so the plugin stays dependency-free
// and scripts/smoke.ts can validate it under plain Node.
import type {
  PluginRpcContract,
  StandardSchemaV1,
  StandardSchemaV1Result,
} from "@get-bb/plugin-sdk";
import {
  isPlainRecord,
  isSafeThreadId,
  isStoredOrigin,
  MAX_STORED_ORIGINS,
  MAX_STORED_ORIGINS_BYTES,
  ORIGINS_RPC_TAG,
  originsRecordJsonBytes,
  readOwnField,
  type StoredThreadOrigin,
} from "./origin.ts";

/** Vendor tag required by Standard Schema v1 metadata. */
const SCHEMA_VENDOR = "bb-plugin-activity-list";

/** Response payload of the listOrigins RPC method. */
export interface ListOriginsResponse {
  readonly origins: Readonly<Record<string, StoredThreadOrigin>>;
}

/** Synchronous Standard Schema v1 validator, assignable to StandardSchemaV1. */
interface SyncStandardSchema<T> extends StandardSchemaV1<T, T> {
  readonly "~standard": Omit<StandardSchemaV1<T, T>["~standard"], "validate"> & {
    readonly validate: (value: unknown) => StandardSchemaV1Result<T>;
  };
}

/** Wraps a pure validator function as a synchronous Standard Schema v1 object. */
function makeSchema<T>(
  validate: (value: unknown) => StandardSchemaV1Result<T>,
): SyncStandardSchema<T> {
  return {
    "~standard": {
      version: 1,
      vendor: SCHEMA_VENDOR,
      validate,
    },
  };
}

/** Validates an explicit null input for parameterless RPC reads. */
export const nullInputSchema = makeSchema<null>((value) => {
  if (value === null) return { value: null };
  return { issues: [{ message: "Expected null input" }] };
});

/** Validates `{ origins: Record<string, StoredThreadOrigin> }` against count and byte caps. */
function validateOriginsMap(
  rawOrigins: Record<string, unknown>,
): StandardSchemaV1Result<ListOriginsResponse> {
  const entries = Object.entries(rawOrigins);
  if (entries.length > MAX_STORED_ORIGINS) {
    return {
      issues: [
        {
          message: `Expected at most ${MAX_STORED_ORIGINS} origin entries`,
          path: ["origins"],
        },
      ],
    };
  }
  const origins: Record<string, StoredThreadOrigin> = {};
  for (const [id, origin] of entries) {
    if (!isSafeThreadId(id)) {
      return { issues: [{ message: "Invalid thread id", path: ["origins", id] }] };
    }
    if (!isStoredOrigin(origin)) {
      return {
        issues: [{ message: "Expected origin to be agent or automation", path: ["origins", id] }],
      };
    }
    origins[id] = origin;
  }
  if (originsRecordJsonBytes(origins) > MAX_STORED_ORIGINS_BYTES) {
    return {
      issues: [
        {
          message: `Expected origins payload under ${MAX_STORED_ORIGINS_BYTES} bytes`,
          path: ["origins"],
        },
      ],
    };
  }
  return { value: { origins } };
}

/** Validates `{ origins: Record<string, StoredThreadOrigin> }` strictly. */
export const listOriginsOutputSchema = makeSchema<ListOriginsResponse>((value) => {
  if (!isPlainRecord(value)) {
    return { issues: [{ message: "Expected an object" }] };
  }
  const keys = Object.keys(value);
  if (keys.length !== 1 || keys[0] !== "origins") {
    return { issues: [{ message: "Expected only the origins field" }] };
  }
  const rawOrigins = readOwnField(value, "origins");
  if (!isPlainRecord(rawOrigins)) {
    return { issues: [{ message: "Expected origins to be an object", path: ["origins"] }] };
  }
  return validateOriginsMap(rawOrigins);
});

/**
 * RPC contract shared by server.ts and ActivityList.tsx. Plain object matching
 * defineRpcContract's shape so the frontend never pulls in server SDK runtime.
 */
export const originRpcContract = {
  listOrigins: {
    input: nullInputSchema,
    output: listOriginsOutputSchema,
    tags: () => [ORIGINS_RPC_TAG],
  },
} as const satisfies PluginRpcContract;
