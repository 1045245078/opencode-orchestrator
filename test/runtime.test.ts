import { describe, expect, test } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { applyCliUpdates, parseCliArgs } from "../bin/oc-orch.ts"
import {
  MAX_RUNTIME_DIRECTIVE_CHARS,
  ORCH_DIRECTIVE_HEADER,
  ORCH_DIRECTIVE_MAX_HEADER_BYTES,
  ORCH_DIRECTIVE_MAX_LINEUP_CHARS,
  ORCH_DIRECTIVE_MAX_PLANNER_AGENT_CHARS,
  ORCH_DIRECTIVE_MAX_RUNTIME_CHARS,
  ORCH_DIRECTIVE_MIN_RUNTIME_CHARS,
  OrchRuntimeManager,
  buildRuntimeDirective,
  encodeOrchDirectiveHeader,
  parseOrchVerdict,
  truncateUtf16Safe,
} from "../src/runtime.js"
import {
  applyEnvOverrides,
  normalizeState,
  readState,
  stateFromPreset,
  writeState,
} from "../src/store.js"
import {
  acceptRuntimeSnapshot,
  shouldAcceptRuntimeSnapshot,
  unwrapRpcEventEnvelope,
} from "../src/tui-helpers.js"
import {
  DEFAULT_MODEL_ALIASES,
  DEFAULT_PRESETS,
  type OrchSessionRuntimeSnapshot,
  buildOrchestratorInstructions,
  defaultState,
  formatStatusSummary,
} from "../src/types.js"

const BASE64URL_RE = /^[A-Za-z0-9\-_]+={0,2}$/

// Independent in-repo wire-protocol validator (no cross-repo dependency).
function decodeDirectiveFixture(headers: Record<string, string>) {
  const raw = headers[ORCH_DIRECTIVE_HEADER]
  if (!raw || !BASE64URL_RE.test(raw)) return null
  if (Buffer.byteLength(raw, "utf8") > 16_384) return null
  const decoded = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.from(raw, "base64url"))
  const obj = JSON.parse(decoded) as Record<string, unknown>
  if (obj.v !== 1) return null
  if (typeof obj.active !== "boolean") return null
  if (typeof obj.plannerAgent !== "string") return null
  if (typeof obj.writeGuardActive !== "boolean") return null
  if (typeof obj.lineup !== "string" || obj.lineup.length > ORCH_DIRECTIVE_MAX_LINEUP_CHARS) {
    return null
  }
  if (typeof obj.runtime !== "string" || obj.runtime.length > ORCH_DIRECTIVE_MAX_RUNTIME_CHARS) {
    return null
  }
  return obj as {
    v: 1
    active: boolean
    plannerAgent: string
    lineup: string
    runtime: string
    writeGuardActive: boolean
  }
}

function hasLoneSurrogate(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i)
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(i + 1)
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true
      i += 1
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true
    }
  }
  return false
}

describe("writeGuard backward compatibility & persistence", () => {
  test("legacy state.json missing writeGuard defaults to true", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "orch-legacy-"))
    const statePath = path.join(tmpDir, "state.json")
    try {
      const legacy = {
        version: 1,
        mode: "orchestrator",
        showBar: true,
        activePreset: "opus-gpt5-sonnet",
        enabled: { reviewer: true, worker: true },
        roles: DEFAULT_PRESETS[0].roles,
        updatedAt: new Date(0).toISOString(),
      }
      fs.writeFileSync(statePath, JSON.stringify(legacy), "utf8")
      expect(readState(statePath, { presets: DEFAULT_PRESETS }).writeGuard).toBe(true)
      expect(normalizeState(legacy, DEFAULT_PRESETS).writeGuard).toBe(true)
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  test("explicit writeGuard=false survives normalize, write, read, preset, env, and CLI updates", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "orch-guard-"))
    const statePath = path.join(tmpDir, "state.json")
    try {
      const off = { ...defaultState(DEFAULT_PRESETS), writeGuard: false }
      expect(normalizeState(off, DEFAULT_PRESETS).writeGuard).toBe(false)

      const written = writeState(off, statePath, DEFAULT_PRESETS)
      expect(written.writeGuard).toBe(false)
      expect(readState(statePath, { presets: DEFAULT_PRESETS }).writeGuard).toBe(false)

      const afterPreset = stateFromPreset("2", written, DEFAULT_PRESETS)
      expect(afterPreset.writeGuard).toBe(false)
      expect(afterPreset.activePreset).toBe("gemini-gpt5-flash")

      const afterEnvPreset = applyEnvOverrides(
        written,
        { OPENCODE_ORCH_PRESET: "1" },
        { presets: DEFAULT_PRESETS, aliases: DEFAULT_MODEL_ALIASES },
      )
      expect(afterEnvPreset.writeGuard).toBe(false)

      for (const token of ["0", "false", "off"]) {
        const res = applyEnvOverrides(
          defaultState(DEFAULT_PRESETS),
          { OPENCODE_ORCH_WRITE_GUARD: token },
          { presets: DEFAULT_PRESETS, aliases: DEFAULT_MODEL_ALIASES },
        )
        expect(res.writeGuard).toBe(false)
      }
      for (const token of ["1", "true", "on"]) {
        const res = applyEnvOverrides(
          written,
          { OPENCODE_ORCH_WRITE_GUARD: token },
          { presets: DEFAULT_PRESETS, aliases: DEFAULT_MODEL_ALIASES },
        )
        expect(res.writeGuard).toBe(true)
      }

      const cliOff = applyCliUpdates(
        defaultState(DEFAULT_PRESETS),
        parseCliArgs(["--preset", "2", "--no-guard"]),
        { presets: DEFAULT_PRESETS, aliases: DEFAULT_MODEL_ALIASES },
      )
      expect(cliOff.writeGuard).toBe(false)

      const cliKeepOff = applyCliUpdates(cliOff, parseCliArgs(["--preset", "1"]), {
        presets: DEFAULT_PRESETS,
        aliases: DEFAULT_MODEL_ALIASES,
      })
      expect(cliKeepOff.writeGuard).toBe(false)

      const cliOn = applyCliUpdates(cliKeepOff, parseCliArgs(["--guard"]), {
        presets: DEFAULT_PRESETS,
        aliases: DEFAULT_MODEL_ALIASES,
      })
      expect(cliOn.writeGuard).toBe(true)
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  test("buildOrchestratorInstructions matches hard-guard semantics", () => {
    const base = {
      ...stateFromPreset("1", undefined, DEFAULT_PRESETS),
      mode: "orchestrator" as const,
      enabled: { reviewer: false, worker: true },
      writeGuard: true,
    }
    const textOn = buildOrchestratorInstructions(base)
    expect(textOn).toContain(
      "Reviewer is OFF and blocked by runtime guard; do NOT call `reviewer` until re-enabled in /orch.",
    )
    expect(textOn).toContain(
      "Direct Edit Guard is ON: Planner direct file edits are blocked; delegate code/file edits to subagent `worker` (read-only exploration and verification commands remain allowed).",
    )

    const textOff = buildOrchestratorInstructions({ ...base, writeGuard: false })
    expect(textOff).toContain(
      "Direct Edit Guard is OFF: prefer delegating multi-file edits to `worker`, though direct edits are permitted.",
    )
  })
})

describe("formatStatusSummary & TUI snapshot helpers", () => {
  const baseSnap: OrchSessionRuntimeSnapshot = {
    epoch: "ep1",
    sessionID: "ses_1",
    revision: 1,
    phase: "planning",
    activeJobs: [],
    workerFailStreak: 0,
    lastWorkerOutcome: null,
    lastReviewVerdict: null,
    replanReasons: [],
    blockedCount: 0,
    lastBlockedReason: null,
    updatedAt: 100,
  }

  test("keeps 2-arg output untouched and formats 3-arg badges cleanly", () => {
    const state = {
      ...stateFromPreset("2", undefined, DEFAULT_PRESETS),
      mode: "orchestrator" as const,
      writeGuard: true,
    }
    expect(formatStatusSummary(state, true)).toBe("P:pro#h R:gpt-5#h W:flash#h")
    expect(formatStatusSummary(state, false)).toContain(
      "Plan:gem-pro#high · Rev:gpt-5#high · Work:gem-flash#high",
    )
    expect(formatStatusSummary(state, false)).not.toContain("[护]")

    expect(formatStatusSummary(state, false, baseSnap)).toContain("[Plan] [护]")
    expect(formatStatusSummary(state, true, baseSnap)).toContain("[Plan]")
    expect(formatStatusSummary(state, true, baseSnap)).not.toContain("[护]")

    expect(
      formatStatusSummary(state, false, {
        ...baseSnap,
        phase: "replanning",
        lastReviewVerdict: "FAIL",
      }),
    ).toContain("[⚠ Re-plan] R:FAIL [护]")
    expect(
      formatStatusSummary(state, true, {
        ...baseSnap,
        phase: "replanning",
        lastReviewVerdict: "FAIL",
      }),
    ).toContain("[⚠Replan] R:FAIL")

    expect(
      formatStatusSummary({ ...state, writeGuard: false }, false, {
        ...baseSnap,
        phase: "reviewing",
        lastReviewVerdict: "PASS",
        activeJobs: [
          { id: "r1", role: "reviewer", agent: "reviewer", description: "r1", startedAt: 1 },
          { id: "r2", role: "reviewer", agent: "reviewer", description: "r2", startedAt: 2 },
        ],
      }),
    ).toContain("[Rev⟳2]")

    expect(
      formatStatusSummary(state, true, {
        ...baseSnap,
        phase: "working",
        lastReviewVerdict: "PASS",
        activeJobs: [
          { id: "w1", role: "worker", agent: "worker", description: "w1", startedAt: 1 },
        ],
      }),
    ).toContain("[Work⟳1] R:PASS")
  })

  test("unwraps RPC event envelope, accepts new epoch, and blocks retired epochs from rolling back", () => {
    const unwrapped = unwrapRpcEventEnvelope<OrchSessionRuntimeSnapshot>({
      type: "rpc.opencode-orchestrator.runtimeChanged",
      data: { ...baseSnap, revision: 5 },
    })
    expect(unwrapped?.revision).toBe(5)

    const retired = new Set<string>()
    const prev: OrchSessionRuntimeSnapshot = { ...baseSnap, epoch: "ep1", revision: 10 }
    // Same epoch with lower revision -> rejected (out-of-order packet)
    expect(shouldAcceptRuntimeSnapshot(prev, { ...prev, revision: 9 }, "ses_1", retired)).toBe(false)
    // Same epoch with equal/higher revision -> accepted
    expect(shouldAcceptRuntimeSnapshot(prev, { ...prev, revision: 10 }, "ses_1", retired)).toBe(true)
    expect(shouldAcceptRuntimeSnapshot(prev, { ...prev, revision: 11 }, "ses_1", retired)).toBe(true)
    // Different epoch (server reload/restart/eviction) with lower revision -> accepted & retires ep1!
    const ep2Snap: OrchSessionRuntimeSnapshot = { ...prev, epoch: "ep2", revision: 1 }
    expect(acceptRuntimeSnapshot(prev, ep2Snap, "ses_1", retired)).toEqual({
      accepted: true,
      changedEpoch: true,
    })
    expect(retired.has("ep1")).toBe(true)
    // Late packet from retired ep1 (even with huge revision!) MUST be rejected forever.
    expect(
      acceptRuntimeSnapshot(ep2Snap, { ...prev, epoch: "ep1", revision: 999 }, "ses_1", retired),
    ).toEqual({ accepted: false, changedEpoch: false })
    // Wrong session -> rejected
    expect(
      shouldAcceptRuntimeSnapshot(
        ep2Snap,
        { ...prev, sessionID: "ses_other", epoch: "ep3", revision: 99 },
        "ses_1",
        retired,
      ),
    ).toBe(false)

    // P1-10: First push (prev === null) with E2 invalidates an in-flight E1 fetch, then E2 reconcile still accepts.
    const retired2 = new Set<string>()
    let state: OrchSessionRuntimeSnapshot | null = null
    let fetchGen = 0
    const apply = (next: OrchSessionRuntimeSnapshot, fromPush: boolean) => {
      const dec = acceptRuntimeSnapshot(state, next, "ses_1", retired2)
      if (dec.accepted) {
        state = next
        if (fromPush) fetchGen += 1
      }
    }
    const inFlightFetchGen = ++fetchGen // old E1 fetch started
    const e2Push: OrchSessionRuntimeSnapshot = { ...baseSnap, epoch: "E2", revision: 1 }
    apply(e2Push, true) // prev === null -> accepted & bumps fetchGen!
    expect(fetchGen).toBe(inFlightFetchGen + 1)
    // Old E1 fetch arrives -> dropped by fetchGen mismatch!
    const e1Fetch: OrchSessionRuntimeSnapshot = { ...baseSnap, epoch: "E1", revision: 99 }
    if (inFlightFetchGen === fetchGen) apply(e1Fetch, false)
    expect(state?.epoch).toBe("E2")
    // Subsequent E2 reconcile with newer revision -> accepted!
    const reconGen = ++fetchGen
    const e2Recon: OrchSessionRuntimeSnapshot = { ...baseSnap, epoch: "E2", revision: 2 }
    if (reconGen === fetchGen) apply(e2Recon, false)
    expect(state?.epoch).toBe("E2")
    expect(state?.revision).toBe(2)
  })
})

describe("parseOrchVerdict (strict full-line + fence/quote skipping)", () => {
  test("prefers last standalone strict line, ignores code fences, blockquotes, and trailing text", () => {
    const text = [
      "ORCH_VERDICT: FAIL",
      "```markdown",
      "ORCH_VERDICT: FAIL",
      "```",
      "> ORCH_VERDICT: FAIL",
      "ORCH_VERDICT: PASS with trailing text",
      "  orch_verdict: pass  ",
      "~~~",
      "ORCH_VERDICT: FAIL",
      "~~~",
    ].join("\n")
    expect(parseOrchVerdict(text, "reviewer")).toBe("PASS")

    const onlyFenced = ["```", "ORCH_VERDICT: FAIL", "```", "> ORCH_VERDICT: PASS"].join("\n")
    expect(parseOrchVerdict(onlyFenced, "reviewer")).toBe("UNKNOWN")
    expect(parseOrchVerdict("ORCH_VERDICT: PASS — note", "reviewer")).toBe("UNKNOWN")

    // NIT-1: Fence char & length matching (```` does not close on ```).
    const nestedFence = [
      "````markdown",
      "```",
      "ORCH_VERDICT: FAIL",
      "```",
      "````",
      "ORCH_VERDICT: PASS",
    ].join("\n")
    expect(parseOrchVerdict(nestedFence, "reviewer")).toBe("PASS")

    const unclosedNestedFence = [
      "````",
      "```",
      "ORCH_VERDICT: FAIL",
    ].join("\n")
    expect(parseOrchVerdict(unclosedNestedFence, "reviewer")).toBe("UNKNOWN")
  })

  test("reviewer fallback scans ONLY BLOCKERS section and ignores NITS / 未验证项 / fences", () => {
    const clean = [
      "## BLOCKERS",
      "- None",
      "```",
      "- FAIL: example only",
      "```",
      "> - FAIL: quoted",
      "## NITS",
      "- FAIL: missing trailing newline",
      "## 未验证项",
      "- FAIL: e2e test skipped",
    ].join("\n")
    expect(parseOrchVerdict(clean, "reviewer")).toBe("UNKNOWN")

    expect(parseOrchVerdict("BLOCKERS:\n- No FAIL items found.", "reviewer")).toBe("UNKNOWN")
    expect(parseOrchVerdict("## BLOCKERS\n- FAIL: bug\n## NITS\n- ok", "reviewer")).toBe("FAIL")
    expect(parseOrchVerdict("BLOCKERS: FAIL", "reviewer")).toBe("FAIL")
    expect(parseOrchVerdict("## BLOCKERS\n- FAIL in worker", "worker")).toBe("UNKNOWN")
  })
})

describe("OrchRuntimeManager lifecycle & P0/P1 invariants", () => {
  test("supports real OpenCode synthetic XML format (outer parent, inner sessionID=child, state attr)", () => {
    const mgr = new OrchRuntimeManager(undefined, { epoch: "ep-xml" })
    mgr.onJobUpdated({
      kind: "subagent",
      id: "job_1",
      sessionID: "ses_parent",
      childSessionID: "ses_child_1",
      agent: "worker",
      description: "edit",
      status: "running",
      time: { started: 1234 },
    })
    expect(mgr.getSnapshot("ses_parent").phase).toBe("working")
    expect(mgr.getSnapshot("ses_parent").activeJobs[0].startedAt).toBe(1234)
    expect(mgr.getSnapshot("ses_parent").epoch).toBe("ep-xml:1")

    const afterSyn = mgr.onSyntheticResult(
      "ses_parent",
      `<background-result kind="subagent" sessionID="ses_child_1" state="completed" description="edit">ORCH_VERDICT: FAIL</background-result>`,
      // Dirty non-string metadata must never crash!
      { role: 123, status: {}, agent: null, childSessionID: 99 },
    )
    expect(afterSyn?.workerFailStreak).toBe(1)
    expect(afterSyn?.activeJobs).toHaveLength(0)

    // Worker explicit ORCH_VERDICT: UNKNOWN must NOT reset workerFailStreak!
    const afterUnknown = mgr.onSyntheticResult(
      "ses_parent",
      `<background-result kind="subagent" sessionID="ses_child_2" state="completed" agent="worker">ORCH_VERDICT: UNKNOWN</background-result>`,
    )
    expect(afterUnknown?.workerFailStreak).toBe(1)

    // Normal state="completed" with no explicit UNKNOWN/FAIL verdict resets streak.
    const afterOk = mgr.onSyntheticResult(
      "ses_parent",
      `<background-result kind="subagent" sessionID="ses_child_3" state="completed" agent="worker">All done</background-result>`,
    )
    expect(afterOk?.workerFailStreak).toBe(0)
    expect(afterOk?.lastWorkerOutcome).toBe("ok")
  })

  test("late running / onDispatchAfter never revive terminal or settled jobs; reviewer error settles", () => {
    const mgr = new OrchRuntimeManager()
    mgr.onDispatchBefore("ses_1", "call_1", "worker", "task")
    mgr.onJobUpdated({
      kind: "subagent",
      id: "job_1",
      sessionID: "ses_1",
      childSessionID: "ses_w1",
      agent: "worker",
      status: "completed",
      time: { started: 10 },
    })
    // Late running for terminal job must NOT revive it.
    mgr.onJobUpdated({
      kind: "subagent",
      id: "job_1",
      sessionID: "ses_1",
      childSessionID: "ses_w1",
      agent: "worker",
      status: "running",
      time: { started: 10 },
    })
    expect(mgr.getSnapshot("ses_1").activeJobs).toHaveLength(0)

    // Late execute.after for terminal job must NOT revive it.
    mgr.onDispatchAfter("ses_1", "call_1", "completed", { childSessionID: "ses_w1" })
    expect(mgr.getSnapshot("ses_1").activeJobs).toHaveLength(0)

    // Reviewer error enters settledChildIds so late synthetic FAIL does not overwrite it.
    mgr.onJobUpdated({
      kind: "subagent",
      id: "job_r",
      sessionID: "ses_1",
      childSessionID: "ses_r_err",
      agent: "reviewer",
      status: "error",
      time: { started: 20 },
    })
    const revBefore = mgr.getSnapshot("ses_1").revision
    mgr.onSyntheticResult(
      "ses_1",
      `<background-result kind="subagent" sessionID="ses_r_err" state="completed" agent="reviewer">ORCH_VERDICT: FAIL</background-result>`,
    )
    expect(mgr.getSnapshot("ses_1").lastReviewVerdict).toBeNull()
    expect(mgr.getSnapshot("ses_1").revision).toBe(revBefore)
  })

  test("old reviewer late PASS does NOT clear newer reviewer FAIL latch", () => {
    const mgr = new OrchRuntimeManager()
    mgr.onDispatchBefore("ses_1", "call_r1", "reviewer", "old review")
    mgr.onDispatchAfter("ses_1", "call_r1", "completed", { childSessionID: "ses_r1" })

    mgr.onDispatchBefore("ses_1", "call_r2", "reviewer", "new review")
    mgr.onDispatchAfter("ses_1", "call_r2", "completed", { childSessionID: "ses_r2" })

    // Newer reviewer (seq 2) fails first.
    const afterFail = mgr.onSyntheticResult(
      "ses_1",
      `<background-result kind="subagent" sessionID="ses_r2" state="completed" agent="reviewer">ORCH_VERDICT: FAIL</background-result>`,
    )
    expect(afterFail?.phase).toBe("replanning")
    expect(afterFail?.lastReviewVerdict).toBe("FAIL")

    // Older reviewer (seq 1) returns late PASS -> MUST NOT clear newer FAIL!
    const afterOldPass = mgr.onSyntheticResult(
      "ses_1",
      `<background-result kind="subagent" sessionID="ses_r1" state="completed" agent="reviewer">ORCH_VERDICT: PASS</background-result>`,
    )
    expect(afterOldPass?.phase).toBe("replanning")
    expect(afterOldPass?.lastReviewVerdict).toBe("FAIL")
    expect(afterOldPass?.replanReasons.some((r) => r.startsWith("reviewer:"))).toBe(true)

    // Even newer reviewer (seq 3) returning PASS clears latch.
    mgr.onDispatchBefore("ses_1", "call_r3", "reviewer", "re-review")
    mgr.onDispatchAfter("ses_1", "call_r3", "completed", { childSessionID: "ses_r3" })
    const afterNewPass = mgr.onSyntheticResult(
      "ses_1",
      `<background-result kind="subagent" sessionID="ses_r3" state="completed" agent="reviewer">ORCH_VERDICT: PASS</background-result>`,
    )
    expect(afterNewPass?.phase).toBe("planning")
    expect(afterNewPass?.lastReviewVerdict).toBe("PASS")
  })

  test("deleted session tombstone resists all events except resetRuntime; generation isolates late results", () => {
    const mgr = new OrchRuntimeManager()
    mgr.onDispatchBefore("ses_del", "c1", "worker", "run")
    mgr.onSessionDeleted("ses_del")

    expect(mgr.markEnteredOrch("ses_del")).toBeNull()
    expect(mgr.onDispatchBefore("ses_del", "c2", "worker", "run")).toBeNull()
    expect(mgr.recordBlocked("ses_del", "nope")).toBeNull()
    expect(
      mgr.onJobUpdated({
        kind: "subagent",
        id: "j1",
        sessionID: "ses_del",
        childSessionID: "ch1",
        agent: "worker",
        status: "running",
      }),
    ).toBeNull()
    expect(
      mgr.onSyntheticResult(
        "ses_del",
        `<background-result kind="subagent" sessionID="ch1" state="completed" agent="worker">ORCH_VERDICT: FAIL</background-result>`,
      ),
    ).toBeNull()
    expect(mgr.hasSession("ses_del")).toBe(false)

    // Only explicit resetRuntime recreates a deleted session.
    const recreated = mgr.resetRuntime("ses_del")
    expect(recreated.sessionID).toBe("ses_del")
    expect(mgr.hasSession("ses_del")).toBe(true)

    // Generation isolation: job from gen 0 cannot settle after resetRuntime bumps gen to 1.
    mgr.onDispatchBefore("ses_gen", "c_old", "worker", "old")
    mgr.onDispatchAfter("ses_gen", "c_old", "completed", { childSessionID: "ses_old_child" })
    mgr.resetRuntime("ses_gen")
    const afterLateOld = mgr.onSyntheticResult(
      "ses_gen",
      `<background-result kind="subagent" sessionID="ses_old_child" state="completed" agent="worker">ORCH_VERDICT: FAIL</background-result>`,
    )
    expect(afterLateOld?.workerFailStreak).toBe(0)
    // resetRuntime preserves enteredOrch, so phase stays "planning" (never "replanning" from old gen).
    expect(afterLateOld?.phase).toBe("planning")

    // Old-gen running event cannot revive either.
    mgr.onJobUpdated({
      kind: "subagent",
      id: "j_old",
      sessionID: "ses_gen",
      childSessionID: "ses_old_child",
      agent: "worker",
      status: "running",
    })
    expect(mgr.getSnapshot("ses_gen").activeJobs).toHaveLength(0)
  })

  test("rejects quoted background-result, mismatched parentSessionID, and cross-session child ownership", () => {
    const mgr = new OrchRuntimeManager()
    mgr.onJobUpdated({
      kind: "subagent",
      id: "job_a",
      sessionID: "ses_a",
      childSessionID: "child_a",
      agent: "reviewer",
      status: "running",
      time: { started: 1 },
    })

    // Quoted in prose -> ignored
    expect(
      mgr.onSyntheticResult(
        "ses_a",
        `Example:\n<background-result kind="subagent" sessionID="child_a" state="completed" agent="reviewer">ORCH_VERDICT: FAIL</background-result>`,
      ),
    ).toBeNull()

    // Explicit childSessionID + mismatched outer sessionID -> rejected
    expect(
      mgr.onSyntheticResult(
        "ses_b",
        `<background-result kind="subagent" sessionID="ses_a" childSessionID="child_a" state="completed" agent="reviewer">ORCH_VERDICT: FAIL</background-result>`,
      ),
    ).toBeNull()

    // Real OpenCode format where child_a is owned by ses_a -> rejected when delivered to ses_b
    expect(
      mgr.onSyntheticResult(
        "ses_b",
        `<background-result kind="subagent" sessionID="child_a" state="completed" agent="reviewer">ORCH_VERDICT: FAIL</background-result>`,
      ),
    ).toBeNull()
  })

  test("converges temporarily >256 busy sessions back to <=256 after settlement/reconcileIdle", () => {
    let clock = 0
    const mgr = new OrchRuntimeManager(undefined, { maxSessions: 256, now: () => ++clock })
    for (let i = 0; i < 260; i += 1) {
      mgr.onJobUpdated({
        kind: "subagent",
        id: `job_${i}`,
        sessionID: `busy_${i}`,
        childSessionID: `child_${i}`,
        agent: "worker",
        status: "running",
        time: { started: i },
      })
    }
    expect(mgr.getSessionCount()).toBe(260)

    // Finishing busy sessions converges count back down to 256!
    for (let i = 0; i < 6; i += 1) {
      mgr.onSyntheticResult(
        `busy_${i}`,
        `<background-result kind="subagent" sessionID="child_${i}" state="completed" agent="worker">ok</background-result>`,
      )
    }
    expect(mgr.getSessionCount()).toBe(256)
  })

  test("P0-4: preserves role/agent across running -> completed -> synthetic without agent attr", () => {
    const mgr = new OrchRuntimeManager()

    // Reviewer FAIL
    mgr.onJobUpdated({
      kind: "subagent",
      id: "job_rev_1",
      sessionID: "ses_p",
      childSessionID: "ses_rev_a",
      agent: "reviewer",
      status: "running",
      time: { started: 1 },
    })
    mgr.onJobUpdated({
      kind: "subagent",
      id: "job_rev_1",
      sessionID: "ses_p",
      childSessionID: "ses_rev_a",
      agent: "reviewer",
      status: "completed",
      time: { started: 1 },
    })
    const revFail = mgr.onSyntheticResult(
      "ses_p",
      `<background-result kind="subagent" sessionID="ses_rev_a" state="completed">ORCH_VERDICT: FAIL</background-result>`,
    )
    expect(revFail?.lastReviewVerdict).toBe("FAIL")
    expect(revFail?.phase).toBe("replanning")

    // Worker FAIL (no agent attr in synthetic!)
    mgr.onJobUpdated({
      kind: "subagent",
      id: "job_w_1",
      sessionID: "ses_p",
      childSessionID: "ses_w_a",
      agent: "worker",
      status: "running",
      time: { started: 2 },
    })
    mgr.onJobUpdated({
      kind: "subagent",
      id: "job_w_1",
      sessionID: "ses_p",
      childSessionID: "ses_w_a",
      agent: "worker",
      status: "completed",
      time: { started: 2 },
    })
    const wFail = mgr.onSyntheticResult(
      "ses_p",
      `<background-result kind="subagent" sessionID="ses_w_a" state="completed">ORCH_VERDICT: FAIL</background-result>`,
    )
    expect(wFail?.workerFailStreak).toBe(1)
    expect(wFail?.lastWorkerOutcome).toBe("fail")

    // Worker PASS on reused childSessionID with new job_w_2 (P1-1 + P0-4!)
    mgr.onJobUpdated({
      kind: "subagent",
      id: "job_w_2",
      sessionID: "ses_p",
      childSessionID: "ses_w_a",
      agent: "worker",
      status: "running",
      time: { started: 3 },
    })
    expect(mgr.getSnapshot("ses_p").activeJobs).toHaveLength(1)
    expect(mgr.getSnapshot("ses_p").activeJobs[0].id).toBe("job_w_2")

    mgr.onJobUpdated({
      kind: "subagent",
      id: "job_w_2",
      sessionID: "ses_p",
      childSessionID: "ses_w_a",
      agent: "worker",
      status: "completed",
      time: { started: 3 },
    })
    const wPass = mgr.onSyntheticResult(
      "ses_p",
      `<background-result kind="subagent" sessionID="ses_w_a" state="completed">ORCH_VERDICT: PASS</background-result>`,
    )
    expect(wPass?.workerFailStreak).toBe(0)
    expect(wPass?.lastWorkerOutcome).toBe("ok")

    // Keyless synthetic deduplication prevents duplicate Worker FAIL counting.
    mgr.onSyntheticResult(
      "ses_keyless",
      `<background-result kind="subagent" state="error" agent="worker">crash</background-result>`,
    )
    const afterDup = mgr.onSyntheticResult(
      "ses_keyless",
      `<background-result kind="subagent" state="error" agent="worker">crash</background-result>`,
    )
    expect(afterDup?.workerFailStreak).toBe(1)
  })

  test("P1-2 & P1-3: backfills pending.seq, enforces unified reviewer watermark, isolates retired pending, and protects pending on eviction", () => {
    const mgr = new OrchRuntimeManager()
    // Dispatch r1 (seq 1) and r2 (seq 2).
    mgr.onDispatchBefore("ses_seq", "c_r1", "reviewer", "old")
    mgr.onDispatchBefore("ses_seq", "c_r2", "reviewer", "new")

    // Out-of-order running events race ahead (r2 first, r1 second) -> temp seqs would be reversed!
    mgr.onJobUpdated({
      kind: "subagent",
      id: "j_r2",
      sessionID: "ses_seq",
      childSessionID: "ch_r2",
      agent: "reviewer",
      status: "running",
    })
    mgr.onJobUpdated({
      kind: "subagent",
      id: "j_r1",
      sessionID: "ses_seq",
      childSessionID: "ch_r1",
      agent: "reviewer",
      status: "running",
    })

    // onDispatchAfter backfills original pending.seq (c_r1=1, c_r2=2)!
    mgr.onDispatchAfter("ses_seq", "c_r1", "completed", { childSessionID: "ch_r1" })
    mgr.onDispatchAfter("ses_seq", "c_r2", "completed", { childSessionID: "ch_r2" })

    // Newer reviewer r2 returns PASS (advances unified latestReviewVerdictSeq=2).
    mgr.onSyntheticResult(
      "ses_seq",
      `<background-result kind="subagent" sessionID="ch_r2" state="completed">ORCH_VERDICT: PASS</background-result>`,
    )
    expect(mgr.getSnapshot("ses_seq").lastReviewVerdict).toBe("PASS")

    // Older reviewer r1 returns late FAIL (seq 1 < 2) -> MUST NOT override newer PASS!
    mgr.onSyntheticResult(
      "ses_seq",
      `<background-result kind="subagent" sessionID="ch_r1" state="completed">ORCH_VERDICT: FAIL</background-result>`,
    )
    expect(mgr.getSnapshot("ses_seq").lastReviewVerdict).toBe("PASS")
    expect(mgr.getSnapshot("ses_seq").phase).toBe("planning")

    // P1-3: resetRuntime retires pending callID -> late onDispatchAfter records child -> oldGen.
    mgr.onDispatchBefore("ses_ret", "c_pending", "worker", "inflight")
    mgr.resetRuntime("ses_ret")
    mgr.onDispatchAfter("ses_ret", "c_pending", "completed", { childSessionID: "ch_old" })
    expect(mgr.getSnapshot("ses_ret").activeJobs).toHaveLength(0)

    // Subsequent late running / synthetic for ch_old are both isolated from gen 1!
    mgr.onJobUpdated({
      kind: "subagent",
      id: "j_old_race",
      sessionID: "ses_ret",
      childSessionID: "ch_old",
      agent: "worker",
      status: "running",
    })
    expect(mgr.getSnapshot("ses_ret").activeJobs).toHaveLength(0)
    mgr.onSyntheticResult(
      "ses_ret",
      `<background-result kind="subagent" sessionID="ch_old" state="completed" agent="worker">ORCH_VERDICT: FAIL</background-result>`,
    )
    expect(mgr.getSnapshot("ses_ret").workerFailStreak).toBe(0)

    // Eviction protects pendingDispatches.size > 0 and bumps sessionEpoch when recreated.
    let clock = 0
    const evMgr = new OrchRuntimeManager(undefined, { maxSessions: 2, epoch: "mgr", now: () => ++clock })
    evMgr.onDispatchBefore("ses_pending", "cp1", "worker", "pending")
    evMgr.markEnteredOrch("ses_idle_1")
    const oldEpoch = evMgr.getSnapshot("ses_idle_1").epoch
    evMgr.markEnteredOrch("ses_new")
    expect(evMgr.hasSession("ses_pending")).toBe(true)
    expect(evMgr.hasSession("ses_idle_1")).toBe(false)
    // Recreating evicted session produces a strictly new sessionEpoch!
    evMgr.markEnteredOrch("ses_idle_1")
    expect(evMgr.getSnapshot("ses_idle_1").epoch).not.toBe(oldEpoch)
  })

  test("final edge cases: after->running atomic migration, FIFO pendingSettlementByChild, and reset->running->old after", () => {
    const mgr = new OrchRuntimeManager()

    // 1. before(A) -> after(A, C) -> running(J, C) migrates atomically (1 active job, original seq preserved).
    mgr.onDispatchBefore("ses_mig", "call_A", "reviewer", "old review")
    mgr.onDispatchAfter("ses_mig", "call_A", "completed", { childSessionID: "C_single" })
    mgr.onJobUpdated({
      kind: "subagent",
      id: "J_single",
      sessionID: "ses_mig",
      childSessionID: "C_single",
      agent: "reviewer",
      status: "running",
    })
    const migSnap = mgr.getSnapshot("ses_mig")
    expect(migSnap.activeJobs).toHaveLength(1)
    expect(migSnap.activeJobs[0].id).toBe("J_single")

    // Two reviewers: before(A) -> before(B) -> after(A, C1) -> after(B, C2) -> running(J2, C2) -> running(J1, C1) -> B FAIL -> A PASS.
    mgr.onDispatchBefore("ses_2rev", "A", "reviewer", "rev A")
    mgr.onDispatchBefore("ses_2rev", "B", "reviewer", "rev B")
    mgr.onDispatchAfter("ses_2rev", "A", "completed", { childSessionID: "C1" })
    mgr.onDispatchAfter("ses_2rev", "B", "completed", { childSessionID: "C2" })
    mgr.onJobUpdated({
      kind: "subagent",
      id: "J2",
      sessionID: "ses_2rev",
      childSessionID: "C2",
      agent: "reviewer",
      status: "running",
    })
    mgr.onJobUpdated({
      kind: "subagent",
      id: "J1",
      sessionID: "ses_2rev",
      childSessionID: "C1",
      agent: "reviewer",
      status: "running",
    })
    expect(mgr.getSnapshot("ses_2rev").activeJobs).toHaveLength(2)
    mgr.onSyntheticResult(
      "ses_2rev",
      `<background-result kind="subagent" sessionID="C2" state="completed">ORCH_VERDICT: FAIL</background-result>`,
    )
    expect(mgr.getSnapshot("ses_2rev").lastReviewVerdict).toBe("FAIL")
    expect(mgr.getSnapshot("ses_2rev").phase).toBe("replanning")
    mgr.onSyntheticResult(
      "ses_2rev",
      `<background-result kind="subagent" sessionID="C1" state="completed">ORCH_VERDICT: PASS</background-result>`,
    )
    expect(mgr.getSnapshot("ses_2rev").lastReviewVerdict).toBe("FAIL")
    expect(mgr.getSnapshot("ses_2rev").phase).toBe("replanning")

    // 2. Interleaved reused child: J1(C) running -> J1 completed -> J2(C) running -> J1 synthetic FAIL -> J2 still active -> J2 PASS.
    mgr.onJobUpdated({
      kind: "subagent",
      id: "J1",
      sessionID: "ses_fifo",
      childSessionID: "C_reuse",
      agent: "worker",
      status: "running",
    })
    mgr.onJobUpdated({
      kind: "subagent",
      id: "J1",
      sessionID: "ses_fifo",
      childSessionID: "C_reuse",
      agent: "worker",
      status: "completed",
    })
    mgr.onJobUpdated({
      kind: "subagent",
      id: "J2",
      sessionID: "ses_fifo",
      childSessionID: "C_reuse",
      agent: "worker",
      status: "running",
    })
    const afterJ1Syn = mgr.onSyntheticResult(
      "ses_fifo",
      `<background-result kind="subagent" sessionID="C_reuse" state="completed">ORCH_VERDICT: FAIL</background-result>`,
    )
    expect(afterJ1Syn?.workerFailStreak).toBe(1)
    expect(afterJ1Syn?.activeJobs.map((j) => j.id)).toEqual(["J2"])

    mgr.onJobUpdated({
      kind: "subagent",
      id: "J2",
      sessionID: "ses_fifo",
      childSessionID: "C_reuse",
      agent: "worker",
      status: "completed",
    })
    const afterJ2Syn = mgr.onSyntheticResult(
      "ses_fifo",
      `<background-result kind="subagent" sessionID="C_reuse" state="completed">ORCH_VERDICT: PASS</background-result>`,
    )
    expect(afterJ2Syn?.workerFailStreak).toBe(0)
    expect(afterJ2Syn?.lastWorkerOutcome).toBe("ok")
    expect(afterJ2Syn?.activeJobs).toHaveLength(0)

    // 3. before(call_old) -> resetRuntime() -> running(J, C) -> after(call_old, C) -> synthetic(C, Worker FAIL).
    mgr.onDispatchBefore("ses_rst", "call_old", "worker", "old task")
    mgr.resetRuntime("ses_rst")
    mgr.onJobUpdated({
      kind: "subagent",
      id: "J_old",
      sessionID: "ses_rst",
      childSessionID: "C_old",
      agent: "worker",
      status: "running",
    })
    mgr.onDispatchAfter("ses_rst", "call_old", "completed", { childSessionID: "C_old" })
    expect(mgr.getSnapshot("ses_rst").activeJobs).toHaveLength(0)
    const afterOldFail = mgr.onSyntheticResult(
      "ses_rst",
      `<background-result kind="subagent" sessionID="C_old" state="completed" agent="worker">ORCH_VERDICT: FAIL</background-result>`,
    )
    expect(afterOldFail?.workerFailStreak).toBe(0)
    expect(afterOldFail?.activeJobs).toHaveLength(0)
  })

  test("encodeOrchDirectiveHeader enforces UTF-16 limits for emoji, protects runtime budget, and avoids lone surrogates", () => {
    expect(truncateUtf16Safe("🚀".repeat(1501), 3000).length).toBe(3000)
    expect(hasLoneSurrogate(truncateUtf16Safe("a" + "🚀".repeat(1500), 3000))).toBe(false)

    const emojiEncoded = encodeOrchDirectiveHeader({
      v: 1,
      active: true,
      plannerAgent: "🚀".repeat(100),
      lineup: "🚀".repeat(1501),
      runtime: "🚀".repeat(1001),
      writeGuardActive: true,
    })
    expect(Buffer.byteLength(emojiEncoded, "utf8")).toBeLessThanOrEqual(
      ORCH_DIRECTIVE_MAX_HEADER_BYTES,
    )
    const emojiParsed = decodeDirectiveFixture({ [ORCH_DIRECTIVE_HEADER]: emojiEncoded })
    expect(emojiParsed).not.toBeNull()
    expect(emojiParsed!.plannerAgent.length).toBeLessThanOrEqual(
      ORCH_DIRECTIVE_MAX_PLANNER_AGENT_CHARS,
    )
    expect(emojiParsed!.lineup.length).toBeLessThanOrEqual(ORCH_DIRECTIVE_MAX_LINEUP_CHARS)
    expect(emojiParsed!.runtime.length).toBeLessThanOrEqual(ORCH_DIRECTIVE_MAX_RUNTIME_CHARS)
    expect(hasLoneSurrogate(emojiParsed!.plannerAgent)).toBe(false)
    expect(hasLoneSurrogate(emojiParsed!.lineup)).toBe(false)
    expect(hasLoneSurrogate(emojiParsed!.runtime)).toBe(false)

    const hugePlanner = "🚀".repeat(500)
    const hugeLineup = "中文编排🎉".repeat(1200)
    const criticalRuntime = `## Runtime State\n${"⚠阻断".repeat(250)}`
    const encoded = encodeOrchDirectiveHeader({
      v: 1,
      active: true,
      plannerAgent: hugePlanner,
      lineup: hugeLineup,
      runtime: criticalRuntime,
      writeGuardActive: true,
    })
    expect(Buffer.byteLength(encoded, "utf8")).toBeLessThanOrEqual(ORCH_DIRECTIVE_MAX_HEADER_BYTES)

    const parsed = decodeDirectiveFixture({ [ORCH_DIRECTIVE_HEADER]: encoded })
    expect(parsed).not.toBeNull()
    expect(parsed!.plannerAgent.length).toBeLessThanOrEqual(ORCH_DIRECTIVE_MAX_PLANNER_AGENT_CHARS)
    expect(parsed!.runtime.length).toBeGreaterThanOrEqual(
      Math.min(criticalRuntime.length, ORCH_DIRECTIVE_MIN_RUNTIME_CHARS),
    )
    expect(hasLoneSurrogate(parsed!.plannerAgent)).toBe(false)
    expect(hasLoneSurrogate(parsed!.lineup)).toBe(false)
    expect(hasLoneSurrogate(parsed!.runtime)).toBe(false)
  })

  test("buildRuntimeDirective stays empty when idle and caps at 1500 chars", () => {
    const state = { ...defaultState(DEFAULT_PRESETS), mode: "orchestrator" as const }
    const mgr = new OrchRuntimeManager()
    mgr.markEnteredOrch("ses_clean")
    expect(buildRuntimeDirective(state, mgr.getSnapshot("ses_clean"))).toBe("")

    const huge: OrchSessionRuntimeSnapshot = {
      epoch: "ep",
      sessionID: "ses_huge",
      revision: 3,
      phase: "replanning",
      activeJobs: Array.from({ length: 10 }, (_, i) => ({
        id: `child_${i}`,
        role: "worker" as const,
        agent: "worker",
        description: "x".repeat(200),
        startedAt: i,
      })),
      workerFailStreak: 3,
      lastWorkerOutcome: "fail",
      lastReviewVerdict: "FAIL",
      replanReasons: ["r".repeat(1200)],
      blockedCount: 4,
      lastBlockedReason: "b".repeat(800),
      updatedAt: 99,
    }
    const directive = buildRuntimeDirective(state, huge)
    expect(directive.length).toBeGreaterThan(0)
    expect(directive.length).toBeLessThanOrEqual(MAX_RUNTIME_DIRECTIVE_CHARS)
  })
})
