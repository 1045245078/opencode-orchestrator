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
    activePreset: { anyOf: [{ type: "string" }, { type: "null" }] },
    enabled: enabledSchema,
    roles: rolesSchema,
    updatedAt: { type: "string" },
  },
  required: ["version", "mode", "showBar", "activePreset", "enabled", "roles", "updatedAt"],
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
  },
  events: {},
} as const
