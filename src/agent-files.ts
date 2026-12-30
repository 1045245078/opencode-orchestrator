import fs from "node:fs"
import path from "node:path"
import { ORCH_INSTRUCTIONS_MARKER } from "./agent-transform.js"
import { defaultAgentsDir, loadUserConfig } from "./config.js"
import {
  DEFAULT_AGENT_MAPPING,
  type ModelRef,
  type OrchState,
  type RoleAgentMapping,
  buildOrchestratorInstructions,
  formatModelRef,
} from "./types.js"

export function resolveAgentsDir(explicit?: string): string {
  if (explicit) return explicit
  if (process.env.OPENCODE_ORCH_AGENTS_DIR) return process.env.OPENCODE_ORCH_AGENTS_DIR
  const cfg = loadUserConfig()
  return cfg.agentsDir || defaultAgentsDir()
}

export function patchFrontmatterModel(markdown: string, ref: ModelRef): string {
  const modelLine = `model: ${formatModelRef(ref)}`
  const match = markdown.match(/^(---\r?\n)([\s\S]*?)(\r?\n---(?:\r?\n|$))/)
  if (!match) {
    return `---\n${modelLine}\n---\n\n${markdown}`
  }

  const [, openFence, body, closeFence] = match
  const rest = markdown.slice(match[0].length)
  const lines = body.split(/\r?\n/)
  const idx = lines.findIndex((line) => /^\s*model\s*:/.test(line))
  if (idx >= 0) {
    lines[idx] = modelLine
  } else {
    lines.push(modelLine)
  }
  return `${openFence}${lines.join("\n")}${closeFence}${rest}`
}

export function patchMarkedLineupBlock(markdown: string, lineupBlock: string): string {
  const tagged = `${ORCH_INSTRUCTIONS_MARKER}\n${lineupBlock}\n${ORCH_INSTRUCTIONS_MARKER}`
  const start = markdown.indexOf(ORCH_INSTRUCTIONS_MARKER)
  if (start >= 0) {
    const end = markdown.indexOf(ORCH_INSTRUCTIONS_MARKER, start + ORCH_INSTRUCTIONS_MARKER.length)
    if (end >= 0) {
      const before = markdown.slice(0, start).trimEnd()
      const after = markdown.slice(end + ORCH_INSTRUCTIONS_MARKER.length).trimStart()
      return after ? `${before}\n\n${tagged}\n\n${after}` : `${before}\n\n${tagged}\n`
    }
  }
  return `${markdown.trimEnd()}\n\n${tagged}\n`
}

function writeIfChanged(filePath: string, transform: (before: string) => string): boolean {
  if (!fs.existsSync(filePath)) return false
  const before = fs.readFileSync(filePath, "utf8")
  const after = transform(before)
  if (after === before) return false
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`
  fs.writeFileSync(tmpPath, after, "utf8")
  fs.renameSync(tmpPath, filePath)
  return true
}

export function syncAgentMarkdownModels(
  state: OrchState,
  agentsDir: string = resolveAgentsDir(),
  mapping: RoleAgentMapping = DEFAULT_AGENT_MAPPING,
): readonly string[] {
  const changed: string[] = []
  const lineupBlock = buildOrchestratorInstructions(state, mapping)

  const plannerFile = path.join(agentsDir, `${mapping.plannerAgent}.md`)
  try {
    if (
      writeIfChanged(plannerFile, (before) =>
        patchMarkedLineupBlock(patchFrontmatterModel(before, state.roles.planner), lineupBlock),
      )
    ) {
      changed.push(mapping.plannerAgent)
    }
  } catch {
    // Ignore unreadable file.
  }

  const subTargets: readonly [string, ModelRef, boolean][] = [
    [mapping.reviewerAgent, state.roles.reviewer, state.enabled.reviewer],
    [mapping.workerAgent, state.roles.worker, state.enabled.worker],
  ]

  for (const [agentId, ref, isEnabled] of subTargets) {
    if (!isEnabled) continue
    const filePath = path.join(agentsDir, `${agentId}.md`)
    try {
      if (writeIfChanged(filePath, (before) => patchFrontmatterModel(before, ref))) {
        changed.push(agentId)
      }
    } catch {
      // Never crash the server if a specific agent file is unreadable.
    }
  }
  return changed
}
