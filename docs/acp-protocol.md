# ACP Orchestrator Directive Protocol (`x-opencode-orch-directive` v1)

This document specifies the lightweight, cache-safe request-header protocol used between **`opencode-orchestrator`** and **`opencode-antigravity-acp`** (or any OpenCode v2 ACP bridge that clears outer `input.system` prompts).

## Why a Request-Header Protocol?

Thin ACP bridges like `opencode-antigravity-acp` intentionally strip OpenCode's outer `input.system` (`input.system = []`) to keep native agent harnesses clean and avoid leaking outer tool schemas. As a result, ordinary orchestrator plugins that only inject system prompts or trailing user messages suffer from three issues on ACP models:

1. **Blind planner**: the ACP model never receives the active orchestrator lineup or runtime state.
2. **Cache & turn pollution**: injecting synthetic user messages breaks incremental continuation counters, triggers false user-steer detection, or invalidates prompt caches.
3. **Unenforced edit boundaries**: in ACP `auto` approval mode, native file-editing tools bypass OpenCode's host-side tool hooks unless the bridge itself enforces the active guard without triggering interactive approval prompts.

`x-opencode-orch-directive` solves all three cleanly.

---

## Transport & Scope

- **Hook**: OpenCode v2 `session.hook("model.request")`
- **Header Name**: `x-opencode-orch-directive` (matched case-insensitively on the receiver)
- **Strict Provider Scope**: emitted **only** when `input.kind === "primary"` and `input.model.providerID === "antigravity-acp"`. It is **never** sent to external HTTP providers (OpenAI, Anthropic, Google, DeepSeek, etc.).
- **Encoding**: UTF-8 JSON encoded as unpadded `base64url`.
- **Hard Size Limits**:
  - Sender guarantees encoded header length `<= 12,000` bytes (UTF-8).
  - Receiver rejects headers `> 16,384` bytes or invalid UTF-8 / JSON / version, safely ignoring them (`null`) without throwing.

## Payload Schema (`v: 1`)

```ts
export interface OrchDirectivePayload {
  readonly v: 1
  readonly active: boolean         // true when request agent === plannerAgent; false when exited
  readonly plannerAgent: string    // UTF-16 length <= 128
  readonly lineup: string          // UTF-16 length <= 3000 (code-point safe truncation)
  readonly runtime: string         // UTF-16 length <= 2000 (independent budget preserved)
  readonly writeGuardActive: boolean // true when active && enabled.worker && writeGuard
}
```

### Truncation Invariants
- All string truncations MUST be UTF-16 surrogate-pair safe (never split emoji/astral characters) while strictly respecting UTF-16 `.length` caps (`plannerAgent <= 128`, `lineup <= 3000`, `runtime <= 2000`).
- When total encoded size approaches the 12,000-byte cap, senders MUST trim `lineup` first and reserve an independent budget (at least 600 chars) for non-empty `runtime` directives (e.g., `replanning` alerts).

---

## Receiver Semantics (ACP Bridge)

### 1. Zero-Byte Delta Delivery (`pending -> commit`)
- **Do NOT append `lineup` or `runtime` into `systemPromptAppend`**: keep `systemPromptAppend` constant so toggling `/orch` roles never creates conflicting system-vs-user instructions or forces session respawns.
- Track `(lastDeliveredOrchDirective, lastDeliveredOrchAcpSessionId)` per OpenCode session; clear them on `resetSession`, `softResetForHandoff`, process exit, or any fresh ACP session ID.
- On each turn:
  - Compute canonical directive text:
    - `active === false` -> `""`
    - `active === true && codeModeEnabled === true` -> trimmed `lineup` + `runtime`
    - `active === true && codeModeEnabled === false` (**Pure ACP**) -> override directive stating OpenCode subagent tools are unavailable and Direct Edit Guard is disabled (never send conflicting "delegate to worker" rules in Pure ACP).
  - Compare against previous delivered text for the **same** `acpSessionId`:
    - **Identical**: inject **0 bytes**.
    - **Changed (non-empty)**: prepend `<orchestrator_context>...</orchestrator_context>` to the current turn's prompt blocks.
    - **Exited (non-empty -> empty on same ACP session)**: prepend a short exit notice once.
- **Commit point**: only commit `lastDeliveredOrchDirective` after the ACP session produces valid non-error output, a valid relayed tool call, or clean prompt completion — and strictly verify the source ACP session ID matches the active turn. Aborted, failed, or quota-errored turns do not commit, so the next turn automatically re-delivers.

### 2. Zero-Prompt Direct Edit Guard (Frozen per `ActiveTurn`)
- Freeze `frozenWriteGuardActive = Boolean(payload?.active && payload.writeGuardActive && codeModeEnabled)` on `ActiveTurn` at turn start (never read mutable session snapshots during delayed permission callbacks).
- In `handlePermissionRequest`, evaluate **before** `s.mode === "auto"` (and **never** call `ctx.permission.assert` in `auto` mode, preventing surprise approval dialogs):
  - If `frozenWriteGuardActive` is true and the tool matches the Direct Edit Tool set (`edit`, `edit_file`, `write`, `write_file`, `patch`, `apply_patch`, `multiedit`, `replace_file_content`, `multi_replace_file_content`, `delete`, `delete_file`, `file.edit`, `file.write`, `file.delete`, `file.patch`, `*apply_edits*`, including wrapped non-`oc` `call_mcp_tool` invocations), return `deny` directly.
  - While `frozenWriteGuardActive` is true, prefer `allow_once` over `allow_always` for non-edit native tools to avoid sticky cross-call approvals.
  - Reject stale permission requests carrying a non-empty `sessionId` that does not match the active ACP session.
- **Pure ACP**: `frozenWriteGuardActive` is always forced to `false` so Planner can never be deadlocked when `subagent` tools are unavailable.

---

## Reference Implementation

- **Sender**: [`src/runtime.ts`](../src/runtime.ts) (`encodeOrchDirectiveHeader`) + [`src/server.ts`](../src/server.ts) (`model.request` hook)
- **Receiver**: [`1045245078/opencode-antigravity-acp` (`feat/orchestrator-directive`)](https://github.com/1045245078/opencode-antigravity-acp/tree/feat/orchestrator-directive)
