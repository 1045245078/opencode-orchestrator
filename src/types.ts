export type RoleKey = "planner" | "reviewer" | "worker"

export type ToggleableRoleKey = "reviewer" | "worker"

export type OrchMode = "orchestrator" | "sync"

export interface ModelRef {
  readonly providerID: string
  readonly id: string
  readonly variant?: string
}

export interface RoleLineup {
  readonly planner: ModelRef
  readonly reviewer: ModelRef
  readonly worker: ModelRef
}

export interface RoleEnabled {
  readonly reviewer: boolean
  readonly worker: boolean
}

export interface OrchPreset {
  readonly id: string
  readonly label: string
  readonly shortLabel: string
  readonly mode: OrchMode
  readonly enabled: RoleEnabled
  readonly roles: RoleLineup
}

export interface OrchState {
  readonly version: 1
  readonly mode: OrchMode
  readonly showBar: boolean
  readonly writeGuard: boolean
  readonly activePreset: string | null
  readonly enabled: RoleEnabled
  readonly roles: RoleLineup
  readonly updatedAt: string
}

export type OrchPhase = "idle" | "planning" | "reviewing" | "working" | "replanning"

export type ReviewVerdict = "PASS" | "FAIL" | "UNKNOWN"

export interface OrchActiveJobSummary {
  readonly id: string
  readonly role: "reviewer" | "worker" | "other"
  readonly agent: string
  readonly description: string
  readonly startedAt: number
}

export interface OrchSessionRuntimeSnapshot {
  readonly epoch: string
  readonly sessionID: string
  readonly revision: number
  readonly phase: OrchPhase
  readonly activeJobs: readonly OrchActiveJobSummary[]
  readonly workerFailStreak: number
  readonly lastWorkerOutcome: "ok" | "fail" | null
  readonly lastReviewVerdict: ReviewVerdict | null
  readonly replanReasons: readonly string[]
  readonly blockedCount: number
  readonly lastBlockedReason: string | null
  readonly updatedAt: number
}

export interface RoleAgentMapping {
  readonly plannerAgent: string
  readonly reviewerAgent: string
  readonly workerAgent: string
}

export const DEFAULT_AGENT_MAPPING: RoleAgentMapping = {
  plannerAgent: "orchestrator",
  reviewerAgent: "reviewer",
  workerAgent: "worker",
}

export const DEFAULT_ROLE_ENABLED: RoleEnabled = {
  reviewer: true,
  worker: true,
}

export const DEFAULT_MODEL_ALIASES: Readonly<Record<string, string>> = {
  opus: "anthropic/claude-opus-4-5",
  sonnet: "anthropic/claude-sonnet-4-5",
  haiku: "anthropic/claude-haiku-4-5",
  gpt5: "openai/gpt-5",
  "gpt5-mini": "openai/gpt-5-mini",
  "gemini-pro": "google/gemini-2.5-pro",
  "gemini-flash": "google/gemini-2.5-flash",
  deepseek: "deepseek/deepseek-chat",
}

export const DEFAULT_PRESETS: readonly OrchPreset[] = [
  {
    id: "opus-gpt5-sonnet",
    label: "Claude Opus + GPT-5 + Sonnet",
    shortLabel: "Opus+GPT5+Sonnet",
    mode: "orchestrator",
    enabled: { reviewer: true, worker: true },
    roles: {
      planner: { providerID: "anthropic", id: "claude-opus-4-5", variant: "high" },
      reviewer: { providerID: "openai", id: "gpt-5", variant: "high" },
      worker: { providerID: "anthropic", id: "claude-sonnet-4-5", variant: "medium" },
    },
  },
  {
    id: "gemini-gpt5-flash",
    label: "Gemini Pro + GPT-5 + Gemini Flash",
    shortLabel: "Gemini+GPT5+Flash",
    mode: "orchestrator",
    enabled: { reviewer: true, worker: true },
    roles: {
      planner: { providerID: "google", id: "gemini-2.5-pro", variant: "high" },
      reviewer: { providerID: "openai", id: "gpt-5", variant: "high" },
      worker: { providerID: "google", id: "gemini-2.5-flash", variant: "high" },
    },
  },
  {
    id: "opus-sonnet-dual",
    label: "Claude Opus + Sonnet (No Reviewer)",
    shortLabel: "Opus+Sonnet (2-role)",
    mode: "orchestrator",
    enabled: { reviewer: false, worker: true },
    roles: {
      planner: { providerID: "anthropic", id: "claude-opus-4-5", variant: "high" },
      reviewer: { providerID: "openai", id: "gpt-5", variant: "high" },
      worker: { providerID: "anthropic", id: "claude-sonnet-4-5", variant: "medium" },
    },
  },
]

export const DEFAULT_CURATED_MODELS_BY_ROLE: Readonly<Record<RoleKey, readonly string[]>> = {
  planner: [
    "anthropic/claude-opus-4-5",
    "google/gemini-2.5-pro",
    "openai/gpt-5",
    "anthropic/claude-sonnet-4-5",
  ],
  reviewer: [
    "openai/gpt-5",
    "anthropic/claude-opus-4-5",
    "google/gemini-2.5-pro",
  ],
  worker: [
    "anthropic/claude-sonnet-4-5",
    "google/gemini-2.5-flash",
    "openai/gpt-5-mini",
    "deepseek/deepseek-chat",
  ],
}

/** Legacy alias preserved for hot-reloading already-running TUI processes. */
export const CURATED_MODELS_BY_ROLE = DEFAULT_CURATED_MODELS_BY_ROLE

export const FALLBACK_EFFORTS: readonly (string | undefined)[] = [
  undefined,
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
]

export function defaultState(presets: readonly OrchPreset[] = DEFAULT_PRESETS): OrchState {
  const preset = presets[0] ?? DEFAULT_PRESETS[0]
  return {
    version: 1,
    mode: "sync",
    showBar: true,
    writeGuard: true,
    activePreset: preset.id,
    enabled: { ...preset.enabled },
    roles: {
      planner: { ...preset.roles.planner },
      reviewer: { ...preset.roles.reviewer },
      worker: { ...preset.roles.worker },
    },
    updatedAt: new Date(0).toISOString(),
  }
}

export function formatModelRef(ref: ModelRef): string {
  return ref.variant ? `${ref.providerID}/${ref.id}#${ref.variant}` : `${ref.providerID}/${ref.id}`
}

export function formatModelKey(ref: Pick<ModelRef, "providerID" | "id">): string {
  return `${ref.providerID}/${ref.id}`
}

export function shortModelLabel(ref: ModelRef): string {
  const base = ref.id
    .replace(/^claude-/, "")
    .replace(/^gemini-\d+(?:\.\d+)?-/, "gem-")
    .replace(/^deepseek-([^-]+)-flash-\d+$/, "ds-$1")
    .replace(/^deepseek-([^-]+)-flash$/, "ds-$1")
  const variant = ref.variant ? `#${ref.variant}` : ""
  return `${base}${variant}`
}

export function tinyModelLabel(ref: ModelRef): string {
  const compact = ref.id
    .replace(/^claude-/, "")
    .replace(/^gemini-\d+(?:\.\d+)?-/, "")
    .replace(/^gemini-/, "")
    .replace(/^deepseek-v\d+(?:\.\d+)?-flash(?:-\d+)?$/, "ds")
    .replace(/^deepseek-chat$/, "ds")
    .replace(/-latest$/, "")
  const base = compact.length > 10 ? compact.slice(0, 10) : compact
  const eff = ref.variant
    ? `#${ref.variant === "medium" ? "m" : ref.variant === "xhigh" ? "xh" : ref.variant[0]}`
    : ""
  return `${base}${eff}`
}

export function shortProviderLabel(providerID: string): string {
  const cleaned = providerID
    .replace(/-token-plan$/, "")
    .replace(/-ai-plan$/, "")
    .replace(/^antigravity-/, "")
  return cleaned.length > 12 ? cleaned.slice(0, 12) : cleaned
}

export function parseModelSpec(
  input: string,
  defaultVariant?: string,
  aliases: Readonly<Record<string, string>> = DEFAULT_MODEL_ALIASES,
): ModelRef {
  const raw = input.trim()
  if (!raw) {
    throw new Error("Empty model spec")
  }
  const hashIndex = raw.indexOf("#")
  const head = (hashIndex >= 0 ? raw.slice(0, hashIndex) : raw).trim()
  const parsedVariant = hashIndex >= 0 ? raw.slice(hashIndex + 1).trim() : ""
  const variant = parsedVariant || defaultVariant || undefined

  const aliasTarget = aliases[head.toLowerCase()]
  const resolved = aliasTarget ?? head
  const slashIndex = resolved.indexOf("/")
  if (slashIndex <= 0 || slashIndex === resolved.length - 1) {
    throw new Error(
      `Invalid model spec "${input}". Expected "provider/model[#effort]" or alias (${Object.keys(aliases).join(", ")}).`,
    )
  }
  const providerID = resolved.slice(0, slashIndex).trim()
  const id = resolved.slice(slashIndex + 1).trim()
  if (!providerID || !id) {
    throw new Error(`Invalid model spec "${input}".`)
  }
  return variant ? { providerID, id, variant } : { providerID, id }
}

export function sameModelRef(a: ModelRef, b: ModelRef): boolean {
  return a.providerID === b.providerID && a.id === b.id && (a.variant ?? "") === (b.variant ?? "")
}

export function detectMatchingPreset(
  roles: RoleLineup,
  _mode?: OrchMode,
  enabled: RoleEnabled = DEFAULT_ROLE_ENABLED,
  presets: readonly OrchPreset[] = DEFAULT_PRESETS,
): string | null {
  for (const preset of presets) {
    if (
      preset.enabled.reviewer === enabled.reviewer &&
      preset.enabled.worker === enabled.worker &&
      sameModelRef(preset.roles.planner, roles.planner) &&
      sameModelRef(preset.roles.reviewer, roles.reviewer) &&
      sameModelRef(preset.roles.worker, roles.worker)
    ) {
      return preset.id
    }
  }
  return null
}

export function findPreset(
  query: string,
  presets: readonly OrchPreset[] = DEFAULT_PRESETS,
): OrchPreset | undefined {
  const trimmed = query.trim().toLowerCase()
  if (!trimmed) return undefined
  const num = Number(trimmed)
  if (Number.isInteger(num) && num >= 1 && num <= presets.length) {
    return presets[num - 1]
  }
  return presets.find(
    (p) =>
      p.id.toLowerCase() === trimmed ||
      p.shortLabel.toLowerCase() === trimmed ||
      p.label.toLowerCase() === trimmed,
  )
}

function formatRuntimeBadges(
  state: OrchState,
  narrow: boolean,
  runtime: OrchSessionRuntimeSnapshot,
): string[] {
  const badges: string[] = []
  if (runtime.phase === "replanning") {
    badges.push(narrow ? "[⚠Replan]" : "[⚠ Re-plan]")
  } else if (runtime.phase === "reviewing") {
    const count = runtime.activeJobs.filter((j) => j.role === "reviewer").length || 1
    badges.push(`[Rev⟳${count}]`)
  } else if (runtime.phase === "working") {
    const count = runtime.activeJobs.filter((j) => j.role === "worker").length || 1
    badges.push(`[Work⟳${count}]`)
  } else {
    badges.push("[Plan]")
  }
  if (
    runtime.phase !== "reviewing" &&
    (runtime.lastReviewVerdict === "PASS" || runtime.lastReviewVerdict === "FAIL")
  ) {
    badges.push(`R:${runtime.lastReviewVerdict}`)
  }
  if (!narrow && state.enabled.worker && state.writeGuard) {
    badges.push("[护]")
  }
  return badges
}

export function formatStatusSummary(
  state: OrchState,
  narrow: boolean,
  runtime?: OrchSessionRuntimeSnapshot | null,
): string {
  const parts: string[] = []
  if (narrow) {
    parts.push(`P:${tinyModelLabel(state.roles.planner)}`)
    if (state.enabled.reviewer) parts.push(`R:${tinyModelLabel(state.roles.reviewer)}`)
    if (state.enabled.worker) parts.push(`W:${tinyModelLabel(state.roles.worker)}`)
    if (!state.enabled.reviewer && !state.enabled.worker) parts.push("(solo)")
    const base = parts.join(" ")
    if (!runtime) return base
    const badges = formatRuntimeBadges(state, true, runtime)
    return `${base} ${badges.join(" ")}`
  }
  parts.push(`Plan:${shortModelLabel(state.roles.planner)}`)
  if (state.enabled.reviewer) parts.push(`Rev:${shortModelLabel(state.roles.reviewer)}`)
  if (state.enabled.worker) parts.push(`Work:${shortModelLabel(state.roles.worker)}`)
  if (!state.enabled.reviewer && !state.enabled.worker) parts.push("(solo)")
  if (!runtime) return `${parts.join(" · ")}  (/orch)`
  const badges = formatRuntimeBadges(state, false, runtime)
  return `${parts.join(" · ")} ${badges.join(" ")}  (/orch)`
}

export function buildOrchestratorInstructions(
  state: OrchState,
  mapping: RoleAgentMapping = DEFAULT_AGENT_MAPPING,
): string {
  const lines = [
    "## Active Orchestrator Lineup",
    `- Planner (you, current primary agent): ${formatModelRef(state.roles.planner)} [ON]`,
    `- Reviewer (subagent \`${mapping.reviewerAgent}\`): ${
      state.enabled.reviewer ? `${formatModelRef(state.roles.reviewer)} [ON]` : "[OFF - disabled]"
    }`,
    `- Worker (subagent \`${mapping.workerAgent}\`): ${
      state.enabled.worker ? `${formatModelRef(state.roles.worker)} [ON]` : "[OFF - disabled]"
    }`,
    "",
    "Follow the active workflow strictly for non-trivial changes:",
    "1. Plan first in read-only mode (explore files, define acceptance criteria and re-plan triggers).",
  ]

  let step = 2
  if (state.enabled.reviewer) {
    lines.push(
      `${step}. For architectural/risky changes or diffs, invoke subagent \`${mapping.reviewerAgent}\` for independent falsification review before finalizing.`,
    )
    step += 1
  } else {
    lines.push(
      `- Reviewer is OFF and blocked by runtime guard; do NOT call \`${mapping.reviewerAgent}\` until re-enabled in /orch.`,
    )
  }

  if (state.enabled.worker) {
    lines.push(
      `${step}. Delegate mechanical multi-file edits, builds, and test runs to subagent \`${mapping.workerAgent}\` with explicit file paths and verification commands.`,
    )
    step += 1
    if (state.writeGuard) {
      lines.push(
        `- Direct Edit Guard is ON: Planner direct file edits are blocked; delegate code/file edits to subagent \`${mapping.workerAgent}\` (read-only exploration and verification commands remain allowed).`,
      )
    } else {
      lines.push(
        `- Direct Edit Guard is OFF: prefer delegating multi-file edits to \`${mapping.workerAgent}\`, though direct edits are permitted.`,
      )
    }
    lines.push(
      `${step}. Re-plan whenever verification fails twice, an interface behaves unexpectedly, or a design decision is unsettled.`,
    )
  } else {
    lines.push(
      `- Worker is OFF: do NOT auto-invoke \`${mapping.workerAgent}\`; carry out edits and verification directly as Planner.`,
    )
  }

  lines.push(
    "For pure Q&A or trivial 1-line inspections, answer directly without unnecessary delegation.",
  )
  return lines.join("\n")
}
