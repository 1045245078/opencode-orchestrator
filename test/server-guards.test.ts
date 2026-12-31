import { describe, expect, test } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { ORCH_DIRECTIVE_HEADER, ORCH_RUNTIME_MARKER } from "../src/runtime.js"
import serverPlugin, {
  appendWarningSafely,
  isDirectEditTool,
  unpackJobUpdatedEvent,
} from "../src/server.js"
import { writeState } from "../src/store.js"
import { DEFAULT_PRESETS, type OrchSessionRuntimeSnapshot, defaultState } from "../src/types.js"

const BASE64URL_RE = /^[A-Za-z0-9\-_]+={0,2}$/

function parseDirectiveFixture(headers: Record<string, string>) {
  const raw = headers[ORCH_DIRECTIVE_HEADER]
  if (!raw || !BASE64URL_RE.test(raw)) return null
  const json = Buffer.from(raw, "base64url").toString("utf8")
  return JSON.parse(json) as {
    v: 1
    active: boolean
    plannerAgent: string
    lineup: string
    runtime: string
    writeGuardActive: boolean
  }
}

function makeMockHost(tmpDir: string, options?: { emitReject?: boolean }) {
  const sessionHooks = new Map<string, (input: any) => any>()
  const toolHooks = new Map<string, (input: any) => any>()
  const permHooks = new Map<string, (input: any) => any>()
  const emitted: Array<{ name: string; data: OrchSessionRuntimeSnapshot }> = []
  let handlers: Record<string, (input?: any) => Promise<any>> = {}
  let subscribedAbort: AbortSignal | undefined
  let pushEvent: ((evt: any) => void) | undefined
  let disposedRpc = false
  let disposeAwaited = false
  let reloadHook: (() => Promise<void>) | undefined
  const switchAgentCalls: Array<{ sessionID: string; agent: string }> = []
  const switchModelCalls: Array<{ sessionID: string; model: any }> = []
  let failOnHook: string | undefined

  const statePath = path.join(tmpDir, "state.json")
  const agentsDir = path.join(tmpDir, "agents")
  fs.mkdirSync(agentsDir, { recursive: true })
  for (const name of ["orchestrator", "reviewer", "worker"]) {
    fs.writeFileSync(
      path.join(agentsDir, `${name}.md`),
      `---\ndescription: ${name}\nmodel: anthropic/claude-opus-4-5#high\n---\n\nbody\n`,
      "utf8",
    )
  }

  const ctx = {
    options: { statePath, agentsDir, plannerAgent: "orchestrator" },
    agent: {
      transform: async () => ({
        dispose: async () => {
          disposeAwaited = true
        },
      }),
      reload: async () => {
        if (reloadHook) await reloadHook()
      },
    },
    session: {
      hook: async (name: string, fn: (input: any) => any) => {
        if (failOnHook === name) throw new Error(`boom on ${name}`)
        sessionHooks.set(name, fn)
        return { dispose: async () => {} }
      },
      switchAgent: async (input: { sessionID: string; agent: string }) => {
        switchAgentCalls.push(input)
      },
      switchModel: async (input: { sessionID: string; model: any }) => {
        switchModelCalls.push(input)
      },
    },
    tool: {
      hook: async (name: string, fn: (input: any) => any) => {
        toolHooks.set(name, fn)
        return { dispose: async () => {} }
      },
    },
    permission: {
      hook: async (name: string, fn: (input: any) => any) => {
        permHooks.set(name, fn)
        return { dispose: async () => {} }
      },
    },
    event: {
      subscribe: ({ signal }: { types: string[]; signal?: AbortSignal }) => {
        subscribedAbort = signal
        const queue: any[] = []
        let wake: (() => void) | undefined
        pushEvent = (evt: any) => {
          queue.push(evt)
          wake?.()
        }
        return {
          [Symbol.asyncIterator]() {
            return {
              async next() {
                while (queue.length === 0) {
                  if (signal?.aborted) return { value: undefined, done: true }
                  await new Promise<void>((resolve) => {
                    wake = resolve
                    signal?.addEventListener("abort", () => resolve(), { once: true })
                  })
                }
                return { value: queue.shift(), done: false }
              },
            }
          },
        }
      },
    },
    rpc: {
      register: async (_def: any, impl: Record<string, (input?: any) => Promise<any>>) => {
        handlers = impl
        return {
          // Real OpenCode 2.5.1 RpcRegistration shape: { dispose, events: { emit } }.
          events: {
            emit: async (name: string, data: OrchSessionRuntimeSnapshot) => {
              emitted.push({ name, data })
              if (options?.emitReject) throw new Error("emit rejected")
            },
          },
          dispose: async () => {
            await new Promise((r) => setTimeout(r, 5))
            disposedRpc = true
          },
        }
      },
    },
  }

  return {
    ctx,
    statePath,
    sessionHooks,
    toolHooks,
    permHooks,
    emitted,
    switchAgentCalls,
    switchModelCalls,
    getHandlers: () => handlers,
    getAbortSignal: () => subscribedAbort,
    isRpcDisposed: () => disposedRpc,
    wasDisposeAwaited: () => disposeAwaited,
    setFailOnHook: (name: string | undefined) => {
      failOnHook = name
    },
    setReloadHook: (fn: (() => Promise<void>) | undefined) => {
      reloadHook = fn
    },
    pushEvent: async (evt: any) => {
      pushEvent?.(evt)
      await new Promise((r) => setTimeout(r, 15))
    },
  }
}

describe("isDirectEditTool, unpackJobUpdatedEvent & appendWarningSafely", () => {
  test("classifies unified DIRECT_EDIT_TOOLS accurately", () => {
    for (const name of [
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
    ]) {
      expect(isDirectEditTool(name)).toBe(true)
    }
    expect(isDirectEditTool("call_mcp_tool", "mcp_agy-fast_fast_apply_edits")).toBe(true)
    for (const name of [
      "read",
      "read_file",
      "grep",
      "glob",
      "list",
      "shell",
      "bash",
      "subagent",
      "mcp_oc_shell",
    ]) {
      expect(isDirectEditTool(name)).toBe(false)
    }
  })

  test("unpacks real OpenCode experimental.job.updated evt.data.info shape", () => {
    const unpacked = unpackJobUpdatedEvent({
      type: "experimental.job.updated",
      data: {
        info: {
          kind: "subagent",
          id: "job_42",
          sessionID: "ses_parent",
          childSessionID: "ses_child",
          agent: "worker",
          description: "run tests",
          status: "running",
          time: { started: 1735555555 },
        },
      },
    })
    expect(unpacked).toMatchObject({
      kind: "subagent",
      id: "job_42",
      sessionID: "ses_parent",
      childSessionID: "ses_child",
      agent: "worker",
      description: "run tests",
      status: "running",
      startedAt: 1735555555,
    })
  })

  test("appendWarningSafely replaces event.result without mutating readonly structured Tool.Result", () => {
    const original = Object.freeze({ output: { matches: ["a"] } })
    const event: any = { status: "completed", result: original }
    appendWarningSafely(event, "[ORCH LOOP GUARD] warn")
    expect(event.result).not.toBe(original)
    expect(event.result.output).toEqual({ matches: ["a"] })
    expect(event.result.content).toEqual([{ type: "text", text: "[ORCH LOOP GUARD] warn" }])

    const frozenWithContent = Object.freeze({
      output: { matches: ["b"] },
      content: Object.freeze([{ type: "text", text: "found" }]),
    })
    const event2: any = { status: "completed", result: frozenWithContent }
    appendWarningSafely(event2, "[ORCH LOOP GUARD] warn2")
    expect(event2.result.output).toEqual({ matches: ["b"] })
    expect(event2.result.content).toHaveLength(2)
  })
})

describe("server plugin real OpenCode 2.5.1 SDK contracts", () => {
  test("uses event.id/event.input, rpcReg.events.emit, prompt reset, dirty event resilience & async cleanup", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "orch-srv-"))
    try {
      const host = makeMockHost(tmpDir, { emitReject: true })
      writeState(
        {
          ...defaultState(DEFAULT_PRESETS),
          mode: "orchestrator",
          enabled: { reviewer: false, worker: true },
          writeGuard: true,
        },
        host.statePath,
        DEFAULT_PRESETS,
      )
      const cleanup = await serverPlugin.setup(host.ctx)
      const before = host.toolHooks.get("execute.before")!
      const after = host.toolHooks.get("execute.after")!
      const onPrompt = host.sessionHooks.get("prompt")!
      const evalPerm = host.permHooks.get("evaluate")!

      // NIT-4: getMapping RPC returns merged mapping
      expect(await host.getHandlers().getMapping({})).toEqual({
        plannerAgent: "orchestrator",
        reviewerAgent: "reviewer",
        workerAgent: "worker",
      })

      // Role toggle & direct edit guard using real ToolHooks fields (id, input)
      expect(() =>
        before({
          id: "call_rev",
          tool: "subagent",
          input: { agent: "reviewer", prompt: "check" },
          agent: "orchestrator",
          sessionID: "ses_1",
          messageID: "msg_1",
          codemode: false,
        }),
      ).toThrow(/Reviewer.*OFF/)

      expect(() =>
        before({
          id: "call_del",
          tool: "delete",
          input: { path: "a.ts" },
          agent: "orchestrator",
          sessionID: "ses_1",
          messageID: "msg_1",
          codemode: false,
        }),
      ).toThrow(/Direct Edit Guard/)

      // Real rpcReg.events.emit invoked and rejected Promise swallowed safely
      expect(host.emitted.length).toBeGreaterThanOrEqual(2)
      expect(host.emitted[0].name).toBe("runtimeChanged")
      expect(host.emitted[0].data.epoch).toBeTruthy()

      // Permission evaluate fallback denies planner direct edit
      const permInput: any = { agent: "orchestrator", action: "delete", effect: "allow" }
      evalPerm(permInput)
      expect(permInput.effect).toBe("deny")

      // Loop guard with real id/input & structured Tool.Result (replaced, never mutated)
      for (let i = 1; i <= 4; i += 1) {
        const evBefore = {
          id: `r${i}`,
          tool: "read_file",
          input: { path: "/tmp/same.ts" },
          agent: "orchestrator",
          sessionID: "ses_loop",
          messageID: "msg_1",
          codemode: false,
        }
        before(evBefore)
        const rawResult = Object.freeze({ output: { lines: ["same"] } })
        const evAfter: any = { ...evBefore, status: "completed", result: rawResult }
        after(evAfter)
        if (i === 3) {
          expect(evAfter.result).not.toBe(rawResult)
          expect(evAfter.result.output).toEqual({ lines: ["same"] })
          expect(evAfter.result.content[0].text).toContain("[ORCH LOOP GUARD]")
        }
      }
      expect(() =>
        before({
          id: "r5",
          tool: "read_file",
          input: { path: "/tmp/same.ts" },
          agent: "orchestrator",
          sessionID: "ses_loop",
          messageID: "msg_1",
          codemode: false,
        }),
      ).toThrow(/ORCH LOOP GUARD/)

      // New user prompt hook clears Loop Guard!
      onPrompt({ sessionID: "ses_loop", messageID: "msg_2" })
      expect(() =>
        before({
          id: "r_after_prompt",
          tool: "read_file",
          input: { path: "/tmp/same.ts" },
          agent: "orchestrator",
          sessionID: "ses_loop",
          messageID: "msg_2",
          codemode: false,
        }),
      ).not.toThrow()

      // Real experimental.job.updated evt.data.info shape
      await host.pushEvent({
        type: "experimental.job.updated",
        data: {
          info: {
            kind: "subagent",
            id: "job_w1",
            sessionID: "ses_loop",
            childSessionID: "ses_w1",
            agent: "worker",
            description: "fix bug",
            status: "running",
            time: { started: 9999 },
          },
        },
      })
      const workingSnap = await host.getHandlers().getRuntime({ sessionID: "ses_loop" })
      expect(workingSnap.phase).toBe("working")
      expect(workingSnap.activeJobs[0].startedAt).toBe(9999)

      // Dirty malformed event with non-string metadata must NOT break the subscription loop!
      await host.pushEvent({
        type: "session.synthetic",
        data: {
          sessionID: "ses_loop",
          text: `<background-result kind="subagent" sessionID="ses_dirty" state="completed" agent="worker">ok</background-result>`,
          metadata: { role: 123, status: {}, agent: null, childSessionID: 99 },
        },
      })

      // Subsequent real synthetic event still arrives and transitions state cleanly!
      await host.pushEvent({
        type: "session.synthetic",
        data: {
          sessionID: "ses_loop",
          text: `<background-result kind="subagent" sessionID="ses_w1" state="completed" description="fix bug">ORCH_VERDICT: PASS</background-result>`,
        },
      })
      const doneSnap = await host.getHandlers().getRuntime({ sessionID: "ses_loop" })
      expect(doneSnap.activeJobs).toHaveLength(0)
      expect(doneSnap.lastWorkerOutcome).toBe("ok")
      expect(doneSnap.phase).toBe("idle")

      // async cleanup aborts subscription and awaits RPC dispose()
      await cleanup()
      expect(host.getAbortSignal()?.aborted).toBe(true)
      expect(host.isRpcDisposed()).toBe(true)
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  test("setup() rolls back registered disposables when setup throws midway", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "orch-rb-"))
    try {
      const host = makeMockHost(tmpDir)
      host.setFailOnHook("context")
      await expect(serverPlugin.setup(host.ctx)).rejects.toThrow(/boom on context/)
      expect(host.wasDisposeAwaited()).toBe(true)
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  test("NIT-6: event.subscribe warns and stops after 1 initial + 3 retries even when flaky stream yields 1 event", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "orch-retry-"))
    const origWarn = console.warn
    const warnings: string[] = []
    console.warn = (...args: unknown[]) => {
      warnings.push(args.map(String).join(" "))
    }
    try {
      let subscribeCount = 0
      const host = makeMockHost(tmpDir)
      ;(host.ctx.options as any).eventRetryDelaysMs = [5, 5, 5]
      ;(host.ctx.options as any).eventRetryStableMs = 60_000
      host.ctx.event.subscribe = ({ signal }: { types: string[]; signal?: AbortSignal }) => {
        subscribeCount += 1
        const attempt = subscribeCount
        return {
          [Symbol.asyncIterator]() {
            let yielded = false
            return {
              async next() {
                if (signal?.aborted) return { value: undefined, done: true }
                // Every attempt yields 1 event and closes immediately -> must NOT reset retry budget!
                if (!yielded) {
                  yielded = true
                  return {
                    value: {
                      type: "session.synthetic",
                      data: {
                        sessionID: "ses_retry",
                        text: `<background-result kind="subagent" sessionID="r_${attempt}" state="completed" agent="reviewer">ORCH_VERDICT: FAIL</background-result>`,
                      },
                    },
                    done: false,
                  }
                }
                return { value: undefined, done: true }
              },
            }
          },
        }
      }

      const cleanup = await serverPlugin.setup(host.ctx)
      await new Promise((r) => setTimeout(r, 80))

      // Strictly 1 initial + 3 retries = 4 subscriptions, then stopped.
      expect(subscribeCount).toBe(4)
      expect(warnings.some((w) => w.includes("retrying"))).toBe(true)
      expect(warnings.some((w) => w.includes("after 3 retries"))).toBe(true)
      const snap = await host.getHandlers().getRuntime({ sessionID: "ses_retry" })
      expect(snap.lastReviewVerdict).toBe("FAIL")
      expect(snap.phase).toBe("replanning")

      await cleanup()
    } finally {
      console.warn = origWarn
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  test("model.request header scoping, non-ACP context injection & dangling tool-call safety", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "orch-hdr-"))
    try {
      const host = makeMockHost(tmpDir)
      writeState(
        {
          ...defaultState(DEFAULT_PRESETS),
          mode: "orchestrator",
          enabled: { reviewer: true, worker: true },
          writeGuard: true,
        },
        host.statePath,
        DEFAULT_PRESETS,
      )
      const cleanup = await serverPlugin.setup(host.ctx)
      const onModelReq = host.sessionHooks.get("model.request")!
      const onContext = host.sessionHooks.get("context")!

      const nonAcpHeaders: Record<string, string> = {}
      onModelReq({
        kind: "primary",
        sessionID: "ses_1",
        agent: "orchestrator",
        model: { providerID: "anthropic", id: "claude-opus-4-5" },
        headers: nonAcpHeaders,
      })
      expect(nonAcpHeaders[ORCH_DIRECTIVE_HEADER]).toBeUndefined()

      const acpPlannerHeaders: Record<string, string> = {}
      onModelReq({
        kind: "primary",
        sessionID: "ses_1",
        agent: "orchestrator",
        model: { providerID: "antigravity-acp", id: "gemini" },
        headers: acpPlannerHeaders,
      })
      const parsedActive = parseDirectiveFixture(acpPlannerHeaders)
      expect(parsedActive?.active).toBe(true)
      expect(parsedActive?.writeGuardActive).toBe(true)

      await host.pushEvent({
        type: "session.synthetic",
        data: {
          sessionID: "ses_ctx",
          text: `<background-result kind="subagent" sessionID="r1" state="completed" agent="reviewer">ORCH_VERDICT: FAIL</background-result>`,
        },
      })

      const ctxInput: any = {
        sessionID: "ses_ctx",
        agent: "orchestrator",
        model: { providerID: "anthropic", id: "claude-opus-4-5" },
        system: ["original-system"],
        messages: [
          { role: "user", content: [{ type: "text", text: "hi" }] },
          {
            role: "system",
            content: [{ type: "text", text: `${ORCH_RUNTIME_MARKER}\nold\n${ORCH_RUNTIME_MARKER}` }],
          },
        ],
      }
      onContext(ctxInput)
      expect(ctxInput.system).toEqual(["original-system"])
      expect(ctxInput.messages).toHaveLength(2)
      expect(ctxInput.messages[1].content[0].text).toContain("Re-plan required")

      const danglingInput: any = {
        sessionID: "ses_ctx",
        agent: "orchestrator",
        model: { providerID: "anthropic", id: "claude-opus-4-5" },
        system: ["s"],
        messages: [{ role: "assistant", content: [{ type: "tool-call", toolCallId: "t1" }] }],
      }
      onContext(danglingInput)
      expect(danglingInput.messages).toHaveLength(1)

      await cleanup()
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  test("applyState and applyPreset are mutex-serialized and use immutable savedState snapshot", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "orch-mtx-"))
    const prevConfigPath = process.env.OPENCODE_ORCH_CONFIG_PATH
    process.env.OPENCODE_ORCH_CONFIG_PATH = path.join(tmpDir, "missing-orchestrator.json")
    try {
      const host = makeMockHost(tmpDir)
      const cleanup = await serverPlugin.setup(host.ctx)
      const handlers = host.getHandlers()

      let releaseFirst!: () => void
      const firstStarted = new Promise<void>((resolve) => {
        host.setReloadHook(async () => {
          host.setReloadHook(undefined)
          resolve()
          await new Promise<void>((r) => {
            releaseFirst = r
          })
        })
      })

      const p1 = handlers.applyState({
        sessionID: "ses_m",
        mode: "orchestrator",
        writeGuard: false,
        enabled: { reviewer: true, worker: true },
        roles: DEFAULT_PRESETS[0].roles,
      })
      await firstStarted

      const p2 = handlers.applyPreset({
        sessionID: "ses_m",
        preset: "2",
      })
      releaseFirst()

      const [r1, r2] = await Promise.all([p1, p2])
      expect(r1.state.writeGuard).toBe(false)
      expect(r1.state.roles.planner.id).toBe(DEFAULT_PRESETS[0].roles.planner.id)
      expect(r2.state.writeGuard).toBe(false)
      expect(r2.state.roles.planner.id).toBe(DEFAULT_PRESETS[1].roles.planner.id)
      expect(host.switchModelCalls.map((c) => c.model.id)).toEqual([
        DEFAULT_PRESETS[0].roles.planner.id,
        DEFAULT_PRESETS[1].roles.planner.id,
      ])

      const r3 = await handlers.applyState({
        mode: "orchestrator",
        enabled: { reviewer: true, worker: true },
        roles: DEFAULT_PRESETS[0].roles,
      })
      expect(r3.state.writeGuard).toBe(false)

      await cleanup()
    } finally {
      if (prevConfigPath === undefined) delete process.env.OPENCODE_ORCH_CONFIG_PATH
      else process.env.OPENCODE_ORCH_CONFIG_PATH = prevConfigPath
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })
})
