import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import {
  DEFAULT_AGENT_MAPPING,
  DEFAULT_CURATED_MODELS_BY_ROLE,
  DEFAULT_MODEL_ALIASES,
  DEFAULT_PRESETS,
  type ModelRef,
  type OrchPreset,
  type RoleAgentMapping,
  type RoleKey,
} from "./types.js"

export interface UserOrchConfig {
  readonly statePath?: string
  readonly agentsDir?: string
  readonly agentMapping: RoleAgentMapping
  readonly aliases: Readonly<Record<string, string>>
  readonly curatedModels: Readonly<Record<RoleKey, readonly string[]>>
  readonly presets: readonly OrchPreset[]
}

export function resolveConfigDir(): string {
  return process.env.XDG_CONFIG_HOME
    ? path.join(process.env.XDG_CONFIG_HOME, "opencode")
    : path.join(os.homedir(), ".config", "opencode")
}

export function resolveUserConfigPath(explicit?: string): string {
  return explicit || process.env.OPENCODE_ORCH_CONFIG_PATH || path.join(resolveConfigDir(), "orchestrator.json")
}

export function defaultStatePath(): string {
  const stateHome = process.env.XDG_STATE_HOME || path.join(os.homedir(), ".local", "state")
  return path.join(stateHome, "opencode-orchestrator", "state.json")
}

export function defaultAgentsDir(): string {
  return path.join(resolveConfigDir(), "agents")
}

function isModelRef(value: unknown): value is ModelRef {
  if (!value || typeof value !== "object") return false
  const obj = value as Record<string, unknown>
  return (
    typeof obj.providerID === "string" &&
    obj.providerID.trim().length > 0 &&
    typeof obj.id === "string" &&
    obj.id.trim().length > 0 &&
    (obj.variant === undefined || typeof obj.variant === "string")
  )
}

function parsePreset(raw: unknown): OrchPreset | null {
  if (!raw || typeof raw !== "object") return null
  const obj = raw as Record<string, unknown>
  if (typeof obj.id !== "string" || !obj.id.trim()) return null
  const roles = obj.roles as Record<string, unknown> | undefined
  if (!roles || !isModelRef(roles.planner) || !isModelRef(roles.reviewer) || !isModelRef(roles.worker)) {
    return null
  }
  const enabledRaw = (obj.enabled ?? {}) as Record<string, unknown>
  return {
    id: obj.id.trim(),
    label: typeof obj.label === "string" && obj.label.trim() ? obj.label.trim() : obj.id.trim(),
    shortLabel:
      typeof obj.shortLabel === "string" && obj.shortLabel.trim()
        ? obj.shortLabel.trim()
        : obj.id.trim(),
    mode: obj.mode === "sync" ? "sync" : "orchestrator",
    enabled: {
      reviewer: typeof enabledRaw.reviewer === "boolean" ? enabledRaw.reviewer : true,
      worker: typeof enabledRaw.worker === "boolean" ? enabledRaw.worker : true,
    },
    roles: {
      planner: roles.planner,
      reviewer: roles.reviewer,
      worker: roles.worker,
    },
  }
}

export function loadUserConfig(explicitPath?: string): UserOrchConfig {
  const configPath = resolveUserConfigPath(explicitPath)
  let raw: Record<string, unknown> = {}
  try {
    if (fs.existsSync(configPath)) {
      const parsed = JSON.parse(fs.readFileSync(configPath, "utf8"))
      if (parsed && typeof parsed === "object") {
        raw = parsed as Record<string, unknown>
      }
    }
  } catch {
    raw = {}
  }

  const aliases: Record<string, string> = { ...DEFAULT_MODEL_ALIASES }
  if (raw.aliases && typeof raw.aliases === "object") {
    for (const [k, v] of Object.entries(raw.aliases as Record<string, unknown>)) {
      if (typeof v === "string" && v.includes("/")) {
        aliases[k.toLowerCase()] = v.trim()
      }
    }
  }

  const curatedRaw = (raw.curatedModels ?? {}) as Record<string, unknown>
  const readRoleList = (role: RoleKey): readonly string[] => {
    const list = curatedRaw[role]
    if (Array.isArray(list)) {
      const cleaned = list.filter((x): x is string => typeof x === "string" && x.includes("/"))
      if (cleaned.length > 0) return cleaned
    }
    return DEFAULT_CURATED_MODELS_BY_ROLE[role]
  }

  let presets: readonly OrchPreset[] = DEFAULT_PRESETS
  if (Array.isArray(raw.presets)) {
    const parsed = raw.presets.map(parsePreset).filter((p): p is OrchPreset => p !== null)
    if (parsed.length > 0) presets = parsed
  }

  const mappingRaw = (raw.agentMapping ?? {}) as Record<string, unknown>
  const str = (val: unknown, fallback: string) =>
    typeof val === "string" && val.trim() ? val.trim() : fallback

  return {
    statePath: typeof raw.statePath === "string" && raw.statePath.trim() ? raw.statePath.trim() : undefined,
    agentsDir: typeof raw.agentsDir === "string" && raw.agentsDir.trim() ? raw.agentsDir.trim() : undefined,
    agentMapping: {
      plannerAgent: str(mappingRaw.plannerAgent, DEFAULT_AGENT_MAPPING.plannerAgent),
      reviewerAgent: str(mappingRaw.reviewerAgent, DEFAULT_AGENT_MAPPING.reviewerAgent),
      workerAgent: str(mappingRaw.workerAgent, DEFAULT_AGENT_MAPPING.workerAgent),
    },
    aliases,
    curatedModels: {
      planner: readRoleList("planner"),
      reviewer: readRoleList("reviewer"),
      worker: readRoleList("worker"),
    },
    presets,
  }
}
