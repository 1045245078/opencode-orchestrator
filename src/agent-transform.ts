import {
  DEFAULT_AGENT_MAPPING,
  type ModelRef,
  type OrchState,
  type RoleAgentMapping,
  buildOrchestratorInstructions,
} from "./types.js"

export const ORCH_INSTRUCTIONS_MARKER = "<!-- OPENCODE-ORCHESTRATOR:LINEUP -->"

export interface AgentLike {
  model?: {
    providerID: string
    id: string
    variant?: string
  }
  instructions?: string | { selected: string; unselected: string }
}

export interface AgentEditorLike {
  get(id: string): AgentLike | undefined
  default(id: string | undefined): void
  update(id: string, update: (agent: AgentLike) => void): void
}

export function resolveAgentMapping(options?: Readonly<Record<string, unknown>>): RoleAgentMapping {
  const str = (key: string, fallback: string) => {
    const value = options?.[key]
    return typeof value === "string" && value.trim() ? value.trim() : fallback
  }
  return {
    plannerAgent: str("plannerAgent", DEFAULT_AGENT_MAPPING.plannerAgent),
    reviewerAgent: str("reviewerAgent", DEFAULT_AGENT_MAPPING.reviewerAgent),
    workerAgent: str("workerAgent", DEFAULT_AGENT_MAPPING.workerAgent),
  }
}

export function mergeLineupInstructions(
  existing: string | { selected: string; unselected: string } | undefined,
  lineupBlock: string,
): string | { selected: string; unselected: string } {
  const tagged = `${ORCH_INSTRUCTIONS_MARKER}\n${lineupBlock}\n${ORCH_INSTRUCTIONS_MARKER}`
  const stripOld = (text: string) => {
    const start = text.indexOf(ORCH_INSTRUCTIONS_MARKER)
    if (start < 0) return text.trim()
    const end = text.indexOf(ORCH_INSTRUCTIONS_MARKER, start + ORCH_INSTRUCTIONS_MARKER.length)
    if (end < 0) return text.slice(0, start).trim()
    const before = text.slice(0, start).trim()
    const after = text.slice(end + ORCH_INSTRUCTIONS_MARKER.length).trim()
    return [before, after].filter(Boolean).join("\n\n")
  }

  if (existing && typeof existing === "object") {
    const base = stripOld(existing.selected)
    return {
      selected: base ? `${base}\n\n${tagged}` : tagged,
      unselected: existing.unselected,
    }
  }
  const base = typeof existing === "string" ? stripOld(existing) : ""
  return base ? `${base}\n\n${tagged}` : tagged
}

function toAgentModel(ref: ModelRef): { providerID: string; id: string; variant?: string } {
  return ref.variant
    ? { providerID: ref.providerID, id: ref.id, variant: ref.variant }
    : { providerID: ref.providerID, id: ref.id }
}

export function applyAgentTransform(
  editor: AgentEditorLike,
  state: OrchState,
  mapping: RoleAgentMapping = DEFAULT_AGENT_MAPPING,
  options: { overrideDefault?: boolean } = {},
): void {
  const lineupBlock = buildOrchestratorInstructions(state, mapping)

  if (editor.get(mapping.plannerAgent)) {
    editor.update(mapping.plannerAgent, (agent) => {
      agent.model = toAgentModel(state.roles.planner)
      agent.instructions = mergeLineupInstructions(agent.instructions, lineupBlock)
    })
  }
  if (options.overrideDefault && state.mode === "orchestrator") {
    editor.default(mapping.plannerAgent)
  }

  if (state.enabled.reviewer && editor.get(mapping.reviewerAgent)) {
    editor.update(mapping.reviewerAgent, (agent) => {
      agent.model = toAgentModel(state.roles.reviewer)
    })
  }

  if (state.enabled.worker && editor.get(mapping.workerAgent)) {
    editor.update(mapping.workerAgent, (agent) => {
      agent.model = toAgentModel(state.roles.worker)
    })
  }
}
