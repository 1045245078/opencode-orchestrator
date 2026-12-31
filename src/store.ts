import fs from "node:fs"
import path from "node:path"
import { defaultStatePath, loadUserConfig } from "./config.js"
import {
  DEFAULT_ROLE_ENABLED,
  type ModelRef,
  type OrchMode,
  type OrchPreset,
  type OrchState,
  type RoleEnabled,
  defaultState,
  detectMatchingPreset,
  findPreset,
  parseModelSpec,
} from "./types.js"

export function resolveStatePath(explicit?: string): string {
  if (explicit) return explicit
  if (process.env.OPENCODE_ORCH_STATE_PATH) return process.env.OPENCODE_ORCH_STATE_PATH
  const cfg = loadUserConfig()
  return cfg.statePath || defaultStatePath()
}

function isModelRef(value: unknown): value is ModelRef {
  if (!value || typeof value !== "object") return false
  const obj = value as Record<string, unknown>
  if (typeof obj.providerID !== "string" || !obj.providerID.trim()) return false
  if (typeof obj.id !== "string" || !obj.id.trim()) return false
  if (obj.variant !== undefined && typeof obj.variant !== "string") return false
  return true
}

function normalizeModelRef(ref: ModelRef): ModelRef {
  const variant = ref.variant?.trim()
  return variant
    ? { providerID: ref.providerID.trim(), id: ref.id.trim(), variant }
    : { providerID: ref.providerID.trim(), id: ref.id.trim() }
}

function normalizeEnabled(raw: unknown): RoleEnabled {
  if (!raw || typeof raw !== "object") return { ...DEFAULT_ROLE_ENABLED }
  const obj = raw as Record<string, unknown>
  return {
    reviewer: typeof obj.reviewer === "boolean" ? obj.reviewer : true,
    worker: typeof obj.worker === "boolean" ? obj.worker : true,
  }
}

export function normalizeState(raw: unknown, presets?: readonly OrchPreset[]): OrchState {
  const activePresets = presets ?? loadUserConfig().presets
  const fallback = defaultState(activePresets)
  if (!raw || typeof raw !== "object") return fallback
  const obj = raw as Record<string, unknown>
  const mode: OrchMode = obj.mode === "orchestrator" ? "orchestrator" : "sync"
  const showBar = typeof obj.showBar === "boolean" ? obj.showBar : true
  const writeGuard = typeof obj.writeGuard === "boolean" ? obj.writeGuard : true
  const enabled = normalizeEnabled(obj.enabled)
  const rawRoles = (obj.roles && typeof obj.roles === "object"
    ? obj.roles
    : {}) as Record<string, unknown>

  const planner = isModelRef(rawRoles.planner)
    ? normalizeModelRef(rawRoles.planner)
    : fallback.roles.planner
  const reviewer = isModelRef(rawRoles.reviewer)
    ? normalizeModelRef(rawRoles.reviewer)
    : fallback.roles.reviewer
  const worker = isModelRef(rawRoles.worker)
    ? normalizeModelRef(rawRoles.worker)
    : fallback.roles.worker

  const roles = { planner, reviewer, worker }
  const activePreset = detectMatchingPreset(roles, mode, enabled, activePresets)
  const updatedAt =
    typeof obj.updatedAt === "string" && obj.updatedAt ? obj.updatedAt : new Date().toISOString()

  return {
    version: 1,
    mode,
    showBar,
    writeGuard,
    activePreset,
    enabled,
    roles,
    updatedAt,
  }
}

function isOffToken(value: string): boolean {
  const v = value.trim().toLowerCase()
  return v === "off" || v === "false" || v === "0" || v === "none" || v === "disabled"
}

function isOnToken(value: string): boolean {
  const v = value.trim().toLowerCase()
  return v === "on" || v === "true" || v === "1" || v === "enabled"
}

export function applyEnvOverrides(
  base: OrchState,
  env: Readonly<Record<string, string | undefined>> = process.env,
  configOverride?: {
    readonly presets?: readonly OrchPreset[]
    readonly aliases?: Readonly<Record<string, string>>
  },
): OrchState {
  const needLoad = !configOverride?.presets || !configOverride?.aliases
  const cfg = needLoad ? loadUserConfig() : null
  const presets = configOverride?.presets ?? cfg!.presets
  const aliases = configOverride?.aliases ?? cfg!.aliases
  let next: OrchState = base

  if (env.OPENCODE_ORCH_PRESET) {
    const preset = findPreset(env.OPENCODE_ORCH_PRESET, presets)
    if (preset) {
      next = {
        ...next,
        mode: preset.mode,
        enabled: { ...preset.enabled },
        roles: {
          planner: { ...preset.roles.planner },
          reviewer: { ...preset.roles.reviewer },
          worker: { ...preset.roles.worker },
        },
      }
    }
  }

  const roles = { ...next.roles }
  const enabled = { ...next.enabled }

  if (env.OPENCODE_ORCH_PLANNER) {
    roles.planner = parseModelSpec(env.OPENCODE_ORCH_PLANNER, undefined, aliases)
  }
  if (env.OPENCODE_ORCH_REVIEWER) {
    if (isOffToken(env.OPENCODE_ORCH_REVIEWER)) {
      enabled.reviewer = false
    } else {
      enabled.reviewer = true
      roles.reviewer = parseModelSpec(env.OPENCODE_ORCH_REVIEWER, undefined, aliases)
    }
  }
  if (env.OPENCODE_ORCH_WORKER) {
    if (isOffToken(env.OPENCODE_ORCH_WORKER)) {
      enabled.worker = false
    } else {
      enabled.worker = true
      roles.worker = parseModelSpec(env.OPENCODE_ORCH_WORKER, undefined, aliases)
    }
  }

  let mode: OrchMode = next.mode
  if (env.OPENCODE_ORCH_MODE === "orchestrator" || env.OPENCODE_ORCH_MODE === "sync") {
    mode = env.OPENCODE_ORCH_MODE
  }

  let writeGuard: boolean = typeof next.writeGuard === "boolean" ? next.writeGuard : true
  if (env.OPENCODE_ORCH_WRITE_GUARD !== undefined) {
    if (isOffToken(env.OPENCODE_ORCH_WRITE_GUARD)) {
      writeGuard = false
    } else if (isOnToken(env.OPENCODE_ORCH_WRITE_GUARD)) {
      writeGuard = true
    }
  }

  return {
    ...next,
    mode,
    writeGuard,
    enabled,
    roles,
    activePreset: detectMatchingPreset(roles, mode, enabled, presets),
  }
}

export function readState(
  statePath: string = resolveStatePath(),
  options: { applyEnv?: boolean; presets?: readonly OrchPreset[] } = {},
): OrchState {
  const presets = options.presets ?? loadUserConfig().presets
  let state = defaultState(presets)
  try {
    if (fs.existsSync(statePath)) {
      const content = fs.readFileSync(statePath, "utf8")
      state = normalizeState(JSON.parse(content), presets)
    }
  } catch {
    state = defaultState(presets)
  }
  return options.applyEnv ? applyEnvOverrides(state, process.env, { presets }) : state
}

export function writeState(
  state: OrchState,
  statePath: string = resolveStatePath(),
  presets?: readonly OrchPreset[],
): OrchState {
  const normalized = normalizeState(
    {
      ...state,
      updatedAt: new Date().toISOString(),
    },
    presets,
  )
  const dir = path.dirname(statePath)
  fs.mkdirSync(dir, { recursive: true })
  const tmpPath = `${statePath}.${process.pid}.${Date.now()}.tmp`
  fs.writeFileSync(tmpPath, `${JSON.stringify(normalized, null, 2)}\n`, "utf8")
  fs.renameSync(tmpPath, statePath)
  return normalized
}

export function stateFromPreset(
  presetQuery: string,
  current?: OrchState,
  presets?: readonly OrchPreset[],
): OrchState {
  const activePresets = presets ?? loadUserConfig().presets
  const preset = findPreset(presetQuery, activePresets)
  if (!preset) {
    const names = activePresets.map((p, i) => `${i + 1}:${p.id}`).join(", ")
    throw new Error(`Unknown preset "${presetQuery}". Available: ${names}`)
  }
  return normalizeState(
    {
      version: 1,
      mode: preset.mode,
      showBar: current?.showBar ?? true,
      writeGuard: current?.writeGuard ?? true,
      activePreset: preset.id,
      enabled: { ...preset.enabled },
      roles: {
        planner: { ...preset.roles.planner },
        reviewer: { ...preset.roles.reviewer },
        worker: { ...preset.roles.worker },
      },
      updatedAt: new Date().toISOString(),
    },
    activePresets,
  )
}
