import { describe, expect, test } from "bun:test"
import { LOOP_MUTATING_TOOLS, OrchLoopGuard, canonicalizeArgs, computeResultDigest } from "../src/loop-guard.js"
import { DIRECT_EDIT_TOOLS } from "../src/server.js"

describe("OrchLoopGuard", () => {
  test("warns on 3rd identical read, keeps count on 4th, blocks on 5th", () => {
    const guard = new OrchLoopGuard()
    const args1 = { path: "/tmp/a.ts", endLine: 20, startLine: 1 }
    const args2 = { startLine: 1, path: "/tmp/a.ts", endLine: 20 }
    expect(canonicalizeArgs(args1)).toBe(canonicalizeArgs(args2))

    // Call 1
    expect(guard.onBefore("ses_1", "orchestrator", "read_file", args1)).toBeNull()
    expect(guard.onAfter("ses_1", "orchestrator", "read_file", args1, "file content")).toBeNull()

    // Call 2 (different key order, same canonical args)
    expect(guard.onBefore("ses_1", "orchestrator", "read_file", args2)).toBeNull()
    expect(guard.onAfter("ses_1", "orchestrator", "read_file", args2, "file content")).toBeNull()

    // Call 3 -> warning emitted, computed from raw result before warning is appended
    expect(guard.onBefore("ses_1", "orchestrator", "read_file", args1)).toBeNull()
    const warn = guard.onAfter("ses_1", "orchestrator", "read_file", args1, "file content")
    expect(warn).toContain("[ORCH LOOP GUARD]")

    // Call 4 -> allowed, count advances 3 -> 4 (no second warning)
    expect(guard.onBefore("ses_1", "orchestrator", "read_file", args1)).toBeNull()
    expect(guard.onAfter("ses_1", "orchestrator", "read_file", args1, "file content")).toBeNull()

    // Call 5 -> blocked in onBefore
    const block = guard.onBefore("ses_1", "orchestrator", "read_file", args1)
    expect(block).toContain("[ORCH LOOP GUARD]")
    expect(block).toContain("Blocked")
  })

  test("digest changes when output changes and differs for raw vs warned output", () => {
    expect(computeResultDigest("abc")).not.toBe(computeResultDigest("abc\n[ORCH LOOP GUARD]"))

    const guard = new OrchLoopGuard()
    for (let i = 0; i < 2; i += 1) {
      guard.onAfter("ses_1", "orchestrator", "read", { file: "x" }, "v1")
    }
    // Output changed on 3rd call -> resets streak to 1, no warning
    expect(guard.onAfter("ses_1", "orchestrator", "read", { file: "x" }, "v2")).toBeNull()
    expect(guard.onAfter("ses_1", "orchestrator", "read", { file: "x" }, "v2")).toBeNull()
    expect(guard.onAfter("ses_1", "orchestrator", "read", { file: "x" }, "v2")).toContain(
      "[ORCH LOOP GUARD]",
    )
  })

  test("exempt tools never trigger warnings or blocks", () => {
    const guard = new OrchLoopGuard()
    for (const tool of ["subagent", "task", "question", "task_cancel"]) {
      for (let i = 0; i < 6; i += 1) {
        expect(guard.onBefore("ses_1", "orchestrator", tool, { a: 1 })).toBeNull()
        expect(guard.onAfter("ses_1", "orchestrator", tool, { a: 1 }, "same")).toBeNull()
      }
    }
  })

  test("changing args, mutating tool success, and resetSession clear streaks", () => {
    const guard = new OrchLoopGuard()
    for (let i = 0; i < 4; i += 1) {
      guard.onAfter("ses_1", "orchestrator", "grep", { pattern: "foo" }, "hit")
    }
    // Different agent or session is isolated
    expect(guard.onBefore("ses_1", "worker", "grep", { pattern: "foo" })).toBeNull()
    expect(guard.onBefore("ses_2", "orchestrator", "grep", { pattern: "foo" })).toBeNull()

    // Failed mutating tool does NOT clear streak
    guard.onAfter("ses_1", "orchestrator", "edit", {}, "err", "error")
    expect(guard.onBefore("ses_1", "orchestrator", "grep", { pattern: "foo" })).toContain("Blocked")

    // Successful shell/write resets session streak
    guard.onAfter("ses_1", "orchestrator", "shell", { cmd: "ls" }, "ok", "completed")
    expect(guard.onBefore("ses_1", "orchestrator", "grep", { pattern: "foo" })).toBeNull()

    // Changed args clears streak
    for (let i = 0; i < 4; i += 1) {
      guard.onAfter("ses_1", "orchestrator", "glob", { pattern: "*.ts" }, "a.ts")
    }
    expect(guard.onBefore("ses_1", "orchestrator", "glob", { pattern: "*.js" })).toBeNull()

    // resetSession clears streak
    for (let i = 0; i < 4; i += 1) {
      guard.onAfter("ses_1", "orchestrator", "list", { dir: "." }, "a")
    }
    guard.resetSession("ses_1")
    expect(guard.onBefore("ses_1", "orchestrator", "list", { dir: "." })).toBeNull()
  })

  test("LOOP_MUTATING_TOOLS covers every tool in DIRECT_EDIT_TOOLS", () => {
    for (const tool of DIRECT_EDIT_TOOLS) {
      expect(LOOP_MUTATING_TOOLS.has(tool)).toBe(true)
    }

    const guard = new OrchLoopGuard()
    for (let i = 0; i < 4; i += 1) {
      guard.onAfter("ses_edit", "orchestrator", "read", { p: "x" }, "same")
    }
    expect(guard.onBefore("ses_edit", "orchestrator", "read", { p: "x" })).toContain("Blocked")
    guard.onAfter("ses_edit", "orchestrator", "file.edit", { p: "x" }, "ok", "completed")
    expect(guard.onBefore("ses_edit", "orchestrator", "read", { p: "x" })).toBeNull()
  })
})
