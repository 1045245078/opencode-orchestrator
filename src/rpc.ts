const modelRefSchema = {
  type: "object",
  properties: {
    providerID: { type: "string" },
    id: { type: "string" },
    variant: { type: "string" },
  },
  required: ["providerID", "id"],
  additionalProperties: false,
} as const

const rolesSchema = {
  type: "object",
  properties: {
    planner: modelRefSchema,
    reviewer: modelRefSchema,
    worker: modelRefSchema,
  },
  required: ["planner", "reviewer", "worker"],
  additionalProperties: false,
} as const

const enabledSchema = {
  type: "object",
  properties: {
    reviewer: { type: "boolean" },
    worker: { type: "boolean" },
  },
  required: ["reviewer", "worker"],
  additionalProperties: false,
} as const

const stateSchema = {
  type: "object",
  properties: {
    version: { type: "number" },
    mode: { type: "string", enum: ["orchestrator", "sync"] },
    showBar: { type: "boolean" },
    writeGuard: { type: "boolean" },
    activePreset: { anyOf: [{ type: "string" }, { type: "null" }] },
    enabled: enabledSchema,
    roles: rolesSchema,
    updatedAt: { type: "string" },
  },
  required: ["version", "mode", "showBar", "writeGuard", "activePreset", "enabled", "roles", "updatedAt"],
  additionalProperties: false,
} as const

const activeJobSummarySchema = {
  type: "object",
  properties: {
    id: { type: "string" },
    role: { type: "string", enum: ["reviewer", "worker", "other"] },
    agent: { type: "string" },
    description: { type: "string" },
    startedAt: { type: "number" },
  },
  required: ["id", "role", "agent", "description", "startedAt"],
  additionalProperties: false,
} as const

const runtimeSnapshotSchema = {
  type: "object",
  properties: {
    epoch: { type: "string" },
    sessionID: { type: "string" },
    revision: { type: "number" },
    phase: { type: "string", enum: ["idle", "planning", "reviewing", "working", "replanning"] },
    activeJobs: { type: "array", items: activeJobSummarySchema },
    workerFailStreak: { type: "number" },
    lastWorkerOutcome: { anyOf: [{ type: "string", enum: ["ok", "fail"] }, { type: "null" }] },
    lastReviewVerdict: {
      anyOf: [{ type: "string", enum: ["PASS", "FAIL", "UNKNOWN"] }, { type: "null" }],
    },
    replanReasons: { type: "array", items: { type: "string" } },
    blockedCount: { type: "number" },
    lastBlockedReason: { anyOf: [{ type: "string" }, { type: "null" }] },
    updatedAt: { type: "number" },
  },
  required: [
    "epoch",
    "sessionID",
    "revision",
    "phase",
    "activeJobs",
    "workerFailStreak",
    "lastWorkerOutcome",
    "lastReviewVerdict",
    "replanReasons",
    "blockedCount",
    "lastBlockedReason",
    "updatedAt",
  ],
  additionalProperties: false,
} as const

const mappingSchema = {
  type: "object",
  properties: {
    plannerAgent: { type: "string" },
    reviewerAgent: { type: "string" },
    workerAgent: { type: "string" },
  },
  required: ["plannerAgent", "reviewerAgent", "workerAgent"],
  additionalProperties: false,
} as const

const sessionIdSchema = {
  type: "object",
  properties: {
    sessionID: { type: "string" },
  },
  required: ["sessionID"],
  additionalProperties: false,
} as const

const applyResultSchema = {
  type: "object",
  properties: {
    state: stateSchema,
    switchedModel: { type: "boolean" },
    switchedAgent: { anyOf: [{ type: "string" }, { type: "null" }] },
    warning: { anyOf: [{ type: "string" }, { type: "null" }] },
  },
  required: ["state", "switchedModel", "switchedAgent", "warning"],
  additionalProperties: false,
} as const

export const OrchRpc = {
  id: "opencode-orchestrator",
  methods: {
    getState: {
      input: {
        type: "object",
        properties: {},
        additionalProperties: false,
      },
      output: stateSchema,
    },
    applyState: {
      input: {
        type: "object",
        properties: {
          sessionID: { type: "string" },
          mode: { type: "string", enum: ["orchestrator", "sync"] },
          showBar: { type: "boolean" },
          writeGuard: { type: "boolean" },
          enabled: enabledSchema,
          roles: rolesSchema,
        },
        required: ["mode", "roles"],
        additionalProperties: false,
      },
      output: applyResultSchema,
    },
    applyPreset: {
      input: {
        type: "object",
        properties: {
          sessionID: { type: "string" },
          preset: { type: "string" },
        },
        required: ["preset"],
        additionalProperties: false,
      },
      output: applyResultSchema,
    },
    setBarVisible: {
      input: {
        type: "object",
        properties: {
          showBar: { type: "boolean" },
        },
        required: ["showBar"],
        additionalProperties: false,
      },
      output: stateSchema,
    },
    getRuntime: {
      input: sessionIdSchema,
      output: runtimeSnapshotSchema,
    },
    resetRuntime: {
      input: sessionIdSchema,
      output: runtimeSnapshotSchema,
    },
    getMapping: {
      input: {
        type: "object",
        properties: {},
        additionalProperties: false,
      },
      output: mappingSchema,
    },
  },
  events: {
    runtimeChanged: {
      schema: runtimeSnapshotSchema,
    },
  },
} as const
