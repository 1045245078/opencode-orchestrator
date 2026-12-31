import { resolveAgentsDir, syncAgentMarkdownModels } from "./agent-files.js"
import {
  type AgentEditorLike,
  applyAgentTransform,
  resolveAgentMapping,
} from "./agent-transform.js"
import { loadUserConfig } from "./config.js"
import { OrchLoopGuard } from "./loop-guard.js"
import { OrchRpc } from "./rpc.js"
import {
  type JobUpdatedInfo,
  ORCH_DIRECTIVE_HEADER,
  ORCH_RUNTIME_MARKER,
  OrchRuntimeManager,
  buildRuntimeDirective,
  encodeOrchDirectiveHeader,
} from "./runtime.js"
import { readState, resolveStatePath, stateFromPreset, writeState } from "./store.js"
import {
  type ModelRef,
  type OrchMode,
  type OrchSessionRuntimeSnapshot,
  type OrchState,
  buildOrchestratorInstructions,
} from "./types.js"

export const DIRECT_EDIT_TOOLS: ReadonlySet<string> = new Set([
  "edit",
  "edit_file",
  "write",
  "write_file",
  "patch",
  "multiedit",
  "apply_patch",
  "replace_file_content",
  "multi_replace_file_content",
  "delete",
  "delete_file",
  "file.edit",
  "file.write",
  "file.delete",
  "file.patch",
  "mcp_agy-fast_fast_apply_edits",
])

function matchesDirectEditName(raw: unknown): boolean {
  if (typeof raw !== "string") return false
  const name = raw.trim().toLowerCase()
  if (!name) return false
  if (DIRECT_EDIT_TOOLS.has(name)) return true
  if (name.includes("apply_edits") || name.includes("fast_apply_edits")) return true
  return false
}

export function isDirectEditTool(toolOrAction: unknown, metadataTool?: unknown): boolean {
  return matchesDirectEditName(toolOrAction) || matchesDirectEditName(metadataTool)
}

export function unpackJobUpdatedEvent(evt: any): JobUpdatedInfo | null {
  if (!evt || typeof evt !== "object") return null
  const rawInfo = evt?.data?.info ?? evt?.info ?? evt?.data
  if (!rawInfo || typeof rawInfo !== "object") return null
  const kind = typeof rawInfo.kind === "string" ? rawInfo.kind : undefined
  const id = typeof rawInfo.id === "string" ? rawInfo.id : undefined
  const sessionID = typeof rawInfo.sessionID === "string" ? rawInfo.sessionID : undefined
  const childSessionID =
    typeof rawInfo.childSessionID === "string" ? rawInfo.childSessionID : undefined
  const callID = typeof rawInfo.callID === "string" ? rawInfo.callID : undefined
  const agent = typeof rawInfo.agent === "string" ? rawInfo.agent : undefined
  const description = typeof rawInfo.description === "string" ? rawInfo.description : undefined
  const status = typeof rawInfo.status === "string" ? rawInfo.status : undefined
  const startedAt =
    typeof rawInfo.time?.started === "number"
      ? rawInfo.time.started
      : typeof rawInfo.startedAt === "number"
        ? rawInfo.startedAt
        : Date.now()
  return {
    kind,
    id,
    sessionID,
    childSessionID,
    callID,
    agent,
    description,
    status,
    startedAt,
    ...(rawInfo.time && typeof rawInfo.time === "object" ? { time: rawInfo.time } : {}),
  }
}

function normalizeRef(ref: ModelRef): ModelRef {
  const variant = ref.variant?.trim()
  return variant
    ? { providerID: ref.providerID.trim(), id: ref.id.trim(), variant }
    : { providerID: ref.providerID.trim(), id: ref.id.trim() }
}

function extractSubagentTarget(args: unknown): string {
  if (!args || typeof args !== "object") return ""
  const obj = args as Record<string, unknown>
  for (const key of ["agent", "subagent", "type", "name"]) {
    const val = obj[key]
    if (typeof val === "string" && val.trim()) return val.trim()
  }
  return ""
}

function extractSubagentDescription(args: unknown): string {
  if (!args || typeof args !== "object") return ""
  const obj = args as Record<string, unknown>
  if (typeof obj.description === "string" && obj.description.trim()) {
    return obj.description.trim().slice(0, 120)
  }
  if (typeof obj.prompt === "string" && obj.prompt.trim()) {
    return obj.prompt.trim().slice(0, 120)
  }
  return ""
}

function extractMessageText(message: any): string {
  if (!message || typeof message !== "object") return ""
  if (typeof message.content === "string") return message.content
  if (Array.isArray(message.content)) {
    return message.content
      .map((part: any) =>
        part && typeof part === "object" && typeof part.text === "string" ? part.text : "",
      )
      .filter(Boolean)
      .join("\n")
  }
  if (typeof message.text === "string") return message.text
  return ""
}

export function stripOrchRuntimeMessages(messages: any[]): void {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i]
    if (msg?.role === "system" && extractMessageText(msg).includes(ORCH_RUNTIME_MARKER)) {
      messages.splice(i, 1)
    }
  }
}

export function endsWithDanglingToolCall(messages: readonly any[]): boolean {
  if (!Array.isArray(messages) || messages.length === 0) return false
  const last = messages[messages.length - 1]
  if (!last || last.role !== "assistant") return false
  if (Array.isArray(last.tool_calls) && last.tool_calls.length > 0) return true
  if (Array.isArray(last.content)) {
    return last.content.some(
      (part: any) => part?.type === "tool-call" || part?.type === "tool_use",
    )
  }
  return false
}

export function appendWarningSafely(event: any, warning: string): void {
  const res = event.result
  if (typeof res === "string") {
    event.result = `${res}\n\n${warning}`
    return
  }
  if (!res || typeof res !== "object") {
    event.result = { content: [{ type: "text", text: warning }] }
    return
  }
  // Never mutate readonly Tool.Result fields in place; always replace event.result.
  if (Array.isArray(res.content)) {
    event.result = {
      ...res,
      content: [...res.content, { type: "text", text: warning }],
    }
    return
  }
  if (typeof res.content === "string") {
    event.result = {
      ...res,
      content: `${res.content}\n\n${warning}`,
    }
    return
  }
  if (typeof res.output === "string") {
    event.result = {
      ...res,
      output: `${res.output}\n\n${warning}`,
    }
    return
  }
  if (typeof res.text === "string") {
    event.result = {
      ...res,
      text: `${res.text}\n\n${warning}`,
    }
    return
  }
  // Structured object output (e.g. { output: { matches: ["a"] } }): preserve output & add content array.
  event.result = {
    ...res,
    content: [{ type: "text", text: warning }],
  }
}

function extractSyntheticText(payload: any): string {
  if (!payload || typeof payload !== "object") return ""
  if (typeof payload.text === "string") return payload.text
  if (typeof payload.content === "string") return payload.content
  if (typeof payload.output === "string") return payload.output
  if (Array.isArray(payload.parts)) {
    return payload.parts
      .map((p: any) => (p && typeof p === "object" && typeof p.text === "string" ? p.text : ""))
      .filter(Boolean)
      .join("\n")
  }
  if (payload.message) return extractMessageText(payload.message)
  return ""
}

function sleepWithAbort(ms: number, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(false)
  if (ms <= 0) return Promise.resolve(!signal.aborted)
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer)
      resolve(false)
    }
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort)
      resolve(!signal.aborted)
    }, ms)
    signal.addEventListener("abort", onAbort, { once: true })
  })
}

function collectDisposable(cleanups: Array<() => unknown>, handle: unknown): void {
  if (typeof handle === "function") {
    cleanups.push(handle as () => unknown)
  } else if (handle && typeof handle === "object") {
    const obj = handle as Record<string, unknown>
    if (typeof obj.dispose === "function") {
      cleanups.push(() => (obj.dispose as () => unknown)())
    } else if (typeof obj.unsubscribe === "function") {
      cleanups.push(() => (obj.unsubscribe as () => unknown)())
    }
  }
}

export default {
  id: "opencode-orchestrator",
  async setup(ctx: any) {
    const cleanups: Array<() => unknown> = []
    const abortController = new AbortController()
    let cleanedUp = false

    const cleanup = async (): Promise<void> => {
      if (cleanedUp) return
      cleanedUp = true
      abortController.abort()
      const tasks = cleanups.splice(0, cleanups.length)
      await Promise.allSettled(
        tasks.map((fn) =>
          Promise.resolve().then(() => fn()),
        ),
      )
    }

    try {
      const statePath = resolveStatePath(
        typeof ctx.options?.statePath === "string" ? ctx.options.statePath : undefined,
      )
      const agentsDir = resolveAgentsDir(
        typeof ctx.options?.agentsDir === "string" ? ctx.options.agentsDir : undefined,
      )
      const cfg = loadUserConfig()
      const mapping = resolveAgentMapping({ ...cfg.agentMapping, ...(ctx.options ?? {}) })
      const runtime = new OrchRuntimeManager(mapping)
      const loopGuard = new OrchLoopGuard()

      let currentState: OrchState = readState(statePath, { applyEnv: true })
      syncAgentMarkdownModels(currentState, agentsDir, mapping)

      let rpcReg: any = null
      const emitRuntimeChanged = (snapshot: OrchSessionRuntimeSnapshot | null | undefined): void => {
        if (!snapshot) return
        try {
          const maybePromise = rpcReg?.events?.emit?.("runtimeChanged", snapshot)
          if (maybePromise && typeof maybePromise.catch === "function") {
            maybePromise.catch(() => {})
          }
        } catch {
          // Ignore host RPC emit errors.
        }
      }

      let applyChain: Promise<unknown> = Promise.resolve()
      const withApplyLock = <T>(fn: () => Promise<T>): Promise<T> => {
        const run = applyChain.then(fn, fn)
        applyChain = run.then(
          () => undefined,
          () => undefined,
        )
        return run
      }

      const transformHandle = await ctx.agent.transform((editor: any) => {
        currentState = readState(statePath, { applyEnv: true })
        const overrideDefault = process.env.OPENCODE_ORCH_DEFAULT_AGENT === "1"
        applyAgentTransform(editor as unknown as AgentEditorLike, currentState, mapping, {
          overrideDefault,
        })
      })
      collectDisposable(cleanups, transformHandle)

      const applyAndSyncLocked = async (
        nextState: OrchState,
        sessionID?: string,
      ): Promise<{
        state: OrchState
        switchedModel: boolean
        switchedAgent: string | null
        warning: string | null
      }> => {
        const savedState = writeState(nextState, statePath)
        currentState = savedState
        const warnings: string[] = []

        try {
          syncAgentMarkdownModels(savedState, agentsDir, mapping)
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
            savedState.mode === "orchestrator" ? mapping.plannerAgent : "build"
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
              model: normalizeRef(savedState.roles.planner),
            })
            switchedModel = true
          } catch (err) {
            warnings.push(`switchModel failed: ${String(err)}`)
          }
        }

        return {
          state: savedState,
          switchedModel,
          switchedAgent,
          warning: warnings.length > 0 ? warnings.join("; ") : null,
        }
      }

      if (typeof ctx.session?.hook === "function") {
        const promptHandle = await ctx.session.hook("prompt", (input: any) => {
          const sessionID = typeof input?.sessionID === "string" ? input.sessionID : ""
          if (sessionID) {
            loopGuard.resetSession(sessionID)
          }
        })
        collectDisposable(cleanups, promptHandle)

        const modelRequestHandle = await ctx.session.hook("model.request", (input: any) => {
          if (input?.kind !== "primary") return
          if (input?.model?.providerID !== "antigravity-acp") return
          if (!input.headers || typeof input.headers !== "object") {
            input.headers = {}
          }
          const isPlanner = input.agent === mapping.plannerAgent
          const sessionID = typeof input.sessionID === "string" ? input.sessionID : ""
          if (isPlanner && sessionID) {
            runtime.markEnteredOrch(sessionID)
          }
          const lineup = isPlanner ? buildOrchestratorInstructions(currentState, mapping) : ""
          const runtimeText =
            isPlanner && sessionID
              ? buildRuntimeDirective(currentState, runtime.getSnapshot(sessionID))
              : ""
          input.headers[ORCH_DIRECTIVE_HEADER] = encodeOrchDirectiveHeader({
            v: 1,
            active: isPlanner,
            plannerAgent: mapping.plannerAgent,
            lineup,
            runtime: runtimeText,
            writeGuardActive: isPlanner && currentState.enabled.worker && currentState.writeGuard,
          })
        })
        collectDisposable(cleanups, modelRequestHandle)

        const contextHandle = await ctx.session.hook("context", (input: any) => {
          const isPlanner = input?.agent === mapping.plannerAgent
          const sessionID = typeof input?.sessionID === "string" ? input.sessionID : ""
          if (isPlanner && sessionID) {
            runtime.markEnteredOrch(sessionID)
          }
          if (input?.model?.providerID === "antigravity-acp") return
          if (!Array.isArray(input?.messages)) return

          stripOrchRuntimeMessages(input.messages)
          if (!isPlanner || !sessionID) return

          const runtimeText = buildRuntimeDirective(currentState, runtime.getSnapshot(sessionID))
          if (!runtimeText) return
          if (endsWithDanglingToolCall(input.messages)) return

          input.messages.push({
            role: "system",
            content: [
              {
                type: "text",
                text: `${ORCH_RUNTIME_MARKER}\n${runtimeText}\n${ORCH_RUNTIME_MARKER}`,
              },
            ],
          })
        })
        collectDisposable(cleanups, contextHandle)

        const idleHandle = await ctx.session.hook("experimental.idle", (event: any) => {
          const sessionID = typeof event?.sessionID === "string" ? event.sessionID : ""
          if (!sessionID) return
          const background = Array.isArray(event?.background)
            ? event.background
            : Array.isArray(event?.jobs)
              ? event.jobs
              : []
          const snap = runtime.reconcileIdle(sessionID, background)
          emitRuntimeChanged(snap)
        })
        collectDisposable(cleanups, idleHandle)
      }

      if (typeof ctx.tool?.hook === "function") {
        const beforeHandle = await ctx.tool.hook("execute.before", (event: any) => {
          if (event?.agent !== mapping.plannerAgent) return
          const sessionID = typeof event?.sessionID === "string" ? event.sessionID : ""
          const tool = typeof event?.tool === "string" ? event.tool : ""
          // OpenCode 2.5.1 ToolHooks fields: { id, input } (no callID / args).
          const callID = typeof event?.id === "string" ? event.id : ""
          const args = event?.input

          // 1. Role toggle hard intercept.
          if (tool === "subagent") {
            const targetAgent = extractSubagentTarget(args)
            if (targetAgent === mapping.reviewerAgent && !currentState.enabled.reviewer) {
              const reason = `Reviewer (${mapping.reviewerAgent}) is OFF and blocked by runtime guard. Re-enable it in /orch before calling.`
              if (sessionID) emitRuntimeChanged(runtime.recordBlocked(sessionID, reason))
              throw new Error(reason)
            }
            if (targetAgent === mapping.workerAgent && !currentState.enabled.worker) {
              const reason = `Worker (${mapping.workerAgent}) is OFF and blocked by runtime guard. Re-enable it in /orch or edit directly.`
              if (sessionID) emitRuntimeChanged(runtime.recordBlocked(sessionID, reason))
              throw new Error(reason)
            }
          }

          // 2. Direct Edit Guard.
          if (currentState.enabled.worker && currentState.writeGuard && isDirectEditTool(tool)) {
            const reason = `Direct Edit Guard blocked "${tool}" on ${mapping.plannerAgent}. Delegate file edits to subagent "${mapping.workerAgent}" or disable guard in /orch.`
            if (sessionID) emitRuntimeChanged(runtime.recordBlocked(sessionID, reason))
            throw new Error(reason)
          }

          // 3. Loop Guard.
          if (sessionID) {
            const loopBlock = loopGuard.onBefore(sessionID, event.agent, tool, args)
            if (loopBlock) {
              emitRuntimeChanged(runtime.recordBlocked(sessionID, loopBlock))
              throw new Error(loopBlock)
            }
          }

          // 4. Allowed subagent dispatch.
          if (tool === "subagent" && sessionID && callID) {
            const targetAgent = extractSubagentTarget(args)
            const desc = extractSubagentDescription(args)
            emitRuntimeChanged(runtime.onDispatchBefore(sessionID, callID, targetAgent, desc))
          }
        })
        collectDisposable(cleanups, beforeHandle)

        const afterHandle = await ctx.tool.hook("execute.after", (event: any) => {
          const sessionID = typeof event?.sessionID === "string" ? event.sessionID : ""
          const tool = typeof event?.tool === "string" ? event.tool : ""
          const callID = typeof event?.id === "string" ? event.id : ""
          const args = event?.input
          const status = typeof event?.status === "string" ? event.status : "completed"

          if (tool === "subagent" && sessionID && callID) {
            emitRuntimeChanged(runtime.onDispatchAfter(sessionID, callID, status, event?.result))
          }

          if (event?.agent === mapping.plannerAgent && status === "completed" && sessionID) {
            const warning = loopGuard.onAfter(
              sessionID,
              event.agent,
              tool,
              args,
              event?.result,
              status,
            )
            if (warning) {
              appendWarningSafely(event, warning)
            }
          }
        })
        collectDisposable(cleanups, afterHandle)
      }

      if (typeof ctx.permission?.hook === "function") {
        const permHandle = await ctx.permission.hook("evaluate", (input: any) => {
          if (
            input?.agent === mapping.plannerAgent &&
            currentState.enabled.worker &&
            currentState.writeGuard &&
            isDirectEditTool(input?.action, input?.metadata?.tool)
          ) {
            const name = input?.metadata?.tool ?? input?.action
            input.effect = "deny"
            input.message = `Direct Edit Guard blocked "${String(name)}" on ${mapping.plannerAgent}. Delegate file edits to subagent "${mapping.workerAgent}" or disable guard in /orch.`
          }
        })
        collectDisposable(cleanups, permHandle)
      }

      const handleEvent = (evt: any): void => {
        if (!evt || typeof evt !== "object") return
        const type = evt.type
        const data = evt.data && typeof evt.data === "object" ? evt.data : evt
        const sessionID = typeof data?.sessionID === "string" ? data.sessionID : ""

        switch (type) {
          case "experimental.job.updated": {
            const info = unpackJobUpdatedEvent(evt)
            if (info) {
              emitRuntimeChanged(runtime.onJobUpdated(info))
            }
            break
          }
          case "session.synthetic": {
            if (!sessionID) break
            const text = extractSyntheticText(data)
            const metadata =
              data?.metadata && typeof data.metadata === "object" ? data.metadata : data
            const snap = runtime.onSyntheticResult(sessionID, text, metadata)
            if (snap?.phase === "replanning") {
              loopGuard.resetSession(sessionID)
            }
            emitRuntimeChanged(snap)
            break
          }
          case "session.deleted": {
            if (!sessionID) break
            runtime.onSessionDeleted(sessionID)
            loopGuard.resetSession(sessionID)
            break
          }
          case "session.execution.interrupted":
          case "session.execution.failed": {
            if (!sessionID) break
            emitRuntimeChanged(runtime.onSessionInterrupted(sessionID))
            loopGuard.resetSession(sessionID)
            break
          }
          default:
            break
        }
      }

      if (typeof ctx.event?.subscribe === "function") {
        const types = [
          "experimental.job.updated",
          "session.synthetic",
          "session.deleted",
          "session.execution.interrupted",
          "session.execution.failed",
        ]
        const retryDelaysMs: readonly number[] = Array.isArray(ctx.options?.eventRetryDelaysMs)
          ? ctx.options.eventRetryDelaysMs.filter(
              (n: unknown): n is number => typeof n === "number" && n >= 0,
            )
          : [1000, 2000, 4000]
        const minStableMs: number =
          typeof ctx.options?.eventRetryStableMs === "number" && ctx.options.eventRetryStableMs >= 0
            ? ctx.options.eventRetryStableMs
            : 60_000

        const runEventLoop = async (): Promise<void> => {
          let attempt = 0
          while (!abortController.signal.aborted) {
            let receivedAny = false
            let sub: any
            try {
              sub = ctx.event.subscribe({ types, signal: abortController.signal })
            } catch (err) {
              if (abortController.signal.aborted) break
              if (attempt >= retryDelaysMs.length) {
                console.warn(
                  `[opencode-orchestrator] event.subscribe failed after ${attempt} retries: ${String(err)}`,
                )
                break
              }
              const delay = retryDelaysMs[attempt++]
              console.warn(
                `[opencode-orchestrator] event.subscribe failed; retrying in ${delay}ms (${attempt}/${retryDelaysMs.length}): ${String(err)}`,
              )
              if (!(await sleepWithAbort(delay, abortController.signal))) break
              continue
            }

            if (!sub || typeof sub[Symbol.asyncIterator] !== "function") {
              collectDisposable(cleanups, sub)
              return
            }

            const streamStartedAt = Date.now()
            let streamError: unknown = null
            try {
              for await (const evt of sub) {
                if (abortController.signal.aborted) break
                receivedAny = true
                try {
                  handleEvent(evt)
                } catch {
                  // Never allow a single malformed event to terminate the subscription loop.
                }
              }
            } catch (err) {
              streamError = err
            }

            if (abortController.signal.aborted) break
            // Only reset retry budget after a stream stayed healthy >= minStableMs and delivered events.
            if (receivedAny && Date.now() - streamStartedAt >= minStableMs) {
              attempt = 0
            }
            if (attempt >= retryDelaysMs.length) {
              console.warn(
                `[opencode-orchestrator] event stream ended unexpectedly after ${attempt} retries${
                  streamError ? `: ${String(streamError)}` : ""
                }`,
              )
              break
            }
            const delay = retryDelaysMs[attempt++]
            console.warn(
              `[opencode-orchestrator] event stream ended unexpectedly; retrying in ${delay}ms (${attempt}/${retryDelaysMs.length})${
                streamError ? `: ${String(streamError)}` : ""
              }`,
            )
            if (!(await sleepWithAbort(delay, abortController.signal))) break
          }
        }

        void runEventLoop()
      }

      rpcReg = await ctx.rpc.register(OrchRpc, {
        getState: async () => {
          currentState = readState(statePath, { applyEnv: true })
          return currentState
        },
        applyState: (input: any) =>
          withApplyLock(async () => {
            const next: OrchState = {
              version: 1,
              mode: input.mode as OrchMode,
              showBar: input.showBar ?? currentState.showBar,
              writeGuard:
                typeof input.writeGuard === "boolean"
                  ? input.writeGuard
                  : currentState.writeGuard,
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
            return applyAndSyncLocked(next, input.sessionID)
          }),
        applyPreset: (input: any) =>
          withApplyLock(async () => {
            const next = stateFromPreset(input.preset, currentState)
            return applyAndSyncLocked(next, input.sessionID)
          }),
        setBarVisible: (input: any) =>
          withApplyLock(async () => {
            currentState = writeState(
              {
                ...currentState,
                showBar: input.showBar,
              },
              statePath,
            )
            return currentState
          }),
        getRuntime: async (input: any) => {
          const sessionID = typeof input?.sessionID === "string" ? input.sessionID : ""
          return runtime.getSnapshot(sessionID)
        },
        resetRuntime: async (input: any) => {
          const sessionID = typeof input?.sessionID === "string" ? input.sessionID : ""
          loopGuard.resetSession(sessionID)
          const snap = runtime.resetRuntime(sessionID)
          emitRuntimeChanged(snap)
          return snap
        },
        getMapping: async () => ({ ...mapping }),
      })
      collectDisposable(cleanups, rpcReg)

      return cleanup
    } catch (err) {
      await cleanup()
      throw err
    }
  },
}
