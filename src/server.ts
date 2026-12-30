import { resolveAgentsDir, syncAgentMarkdownModels } from "./agent-files.js"
import {
  type AgentEditorLike,
  applyAgentTransform,
  resolveAgentMapping,
} from "./agent-transform.js"
import { loadUserConfig } from "./config.js"
import { OrchRpc } from "./rpc.js"
import { readState, resolveStatePath, stateFromPreset, writeState } from "./store.js"
import type { ModelRef, OrchMode, OrchState } from "./types.js"

function normalizeRef(ref: ModelRef): ModelRef {
  const variant = ref.variant?.trim()
  return variant
    ? { providerID: ref.providerID.trim(), id: ref.id.trim(), variant }
    : { providerID: ref.providerID.trim(), id: ref.id.trim() }
}

export default {
  id: "opencode-orchestrator",
  async setup(ctx: any) {
    const statePath = resolveStatePath(
      typeof ctx.options?.statePath === "string" ? ctx.options.statePath : undefined,
    )
    const agentsDir = resolveAgentsDir(
      typeof ctx.options?.agentsDir === "string" ? ctx.options.agentsDir : undefined,
    )
    const cfg = loadUserConfig()
    const mapping = resolveAgentMapping({ ...cfg.agentMapping, ...(ctx.options ?? {}) })
    let currentState: OrchState = readState(statePath, { applyEnv: true })
    syncAgentMarkdownModels(currentState, agentsDir, mapping)

    await ctx.agent.transform((editor: any) => {
      currentState = readState(statePath, { applyEnv: true })
      const overrideDefault = process.env.OPENCODE_ORCH_DEFAULT_AGENT === "1"
      applyAgentTransform(editor as unknown as AgentEditorLike, currentState, mapping, {
        overrideDefault,
      })
    })

    const applyAndSync = async (
      nextState: OrchState,
      sessionID?: string,
    ): Promise<{
      state: OrchState
      switchedModel: boolean
      switchedAgent: string | null
      warning: string | null
    }> => {
      currentState = writeState(nextState, statePath)
      const warnings: string[] = []

      try {
        syncAgentMarkdownModels(currentState, agentsDir, mapping)
      } catch (err) {
        warnings.push(`syncAgentMarkdownModels failed: ${String(err)}`)
      }

      try {
        await ctx.agent.reload()
      } catch (err) {
        warnings.push(`agent.reload failed: ${String(err)}`)
      }

      let switchedModel = false
      let switchedAgent: string | null = null

      if (sessionID) {
        const targetAgent =
          currentState.mode === "orchestrator" ? mapping.plannerAgent : "build"
        try {
          await ctx.session.switchAgent({
            sessionID,
            agent: targetAgent,
          })
          switchedAgent = targetAgent
        } catch (err) {
          warnings.push(`switchAgent(${targetAgent}) skipped: ${String(err)}`)
        }

        try {
          await ctx.session.switchModel({
            sessionID,
            model: normalizeRef(currentState.roles.planner),
          })
          switchedModel = true
        } catch (err) {
          warnings.push(`switchModel failed: ${String(err)}`)
        }
      }

      return {
        state: currentState,
        switchedModel,
        switchedAgent,
        warning: warnings.length > 0 ? warnings.join("; ") : null,
      }
    }

    await ctx.rpc.register(OrchRpc, {
      getState: async () => {
        currentState = readState(statePath, { applyEnv: true })
        return currentState
      },
      applyState: async (input: any) => {
        const next: OrchState = {
          version: 1,
          mode: input.mode as OrchMode,
          showBar: input.showBar ?? currentState.showBar,
          activePreset: null,
          enabled: input.enabled
            ? {
                reviewer: Boolean(input.enabled.reviewer),
                worker: Boolean(input.enabled.worker),
              }
            : { ...currentState.enabled },
          roles: {
            planner: normalizeRef(input.roles.planner),
            reviewer: normalizeRef(input.roles.reviewer),
            worker: normalizeRef(input.roles.worker),
          },
          updatedAt: new Date().toISOString(),
        }
        return applyAndSync(next, input.sessionID)
      },
      applyPreset: async (input: any) => {
        const next = stateFromPreset(input.preset, currentState)
        return applyAndSync(next, input.sessionID)
      },
      setBarVisible: async (input: any) => {
        currentState = writeState(
          {
            ...currentState,
            showBar: input.showBar,
          },
          statePath,
        )
        return currentState
      },
    })
  },
}
