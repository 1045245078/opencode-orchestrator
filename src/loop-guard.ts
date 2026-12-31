export const LOOP_EXEMPT_TOOLS: ReadonlySet<string> = new Set([
  "subagent",
  "task",
  "question",
  "task_cancel",
])

export const LOOP_READ_ONLY_TOOLS: ReadonlySet<string> = new Set([
  "read",
  "grep",
  "glob",
  "read_file",
  "list",
])

export const LOOP_MUTATING_TOOLS: ReadonlySet<string> = new Set([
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
  "shell",
  "bash",
])

const MAX_LOOP_ENTRIES = 512

interface LoopEntry {
  tool: string
  argsSig: string
  resultDigest: string
  count: number
}

function sortValue(value: unknown, seen: WeakSet<object>): unknown {
  if (value === null || typeof value !== "object") return value
  if (seen.has(value)) return "[Circular]"
  seen.add(value)
  if (Array.isArray(value)) {
    return value.map((item) => sortValue(item, seen))
  }
  const obj = value as Record<string, unknown>
  const sorted: Record<string, unknown> = {}
  for (const key of Object.keys(obj).sort()) {
    const val = obj[key]
    if (val !== undefined) {
      sorted[key] = sortValue(val, seen)
    }
  }
  return sorted
}

export function canonicalizeArgs(args: unknown): string {
  try {
    return JSON.stringify(sortValue(args ?? {}, new WeakSet()))
  } catch {
    return String(args)
  }
}

function stringifyRawResult(result: unknown): string {
  if (typeof result === "string") return result
  if (result === undefined || result === null) return ""
  try {
    return JSON.stringify(result)
  } catch {
    return String(result)
  }
}

export function computeResultDigest(result: unknown): string {
  const raw = stringifyRawResult(result)
  let hash = 5381
  for (let i = 0; i < raw.length; i += 1) {
    hash = ((hash << 5) + hash + raw.charCodeAt(i)) >>> 0
  }
  return `${hash.toString(16)}:${raw.length}`
}

export class OrchLoopGuard {
  private readonly entries = new Map<string, LoopEntry>()

  private key(sessionID: string, agent: string): string {
    return `${sessionID}:${agent}`
  }

  private setEntry(mapKey: string, entry: LoopEntry): void {
    if (this.entries.has(mapKey)) {
      this.entries.delete(mapKey)
    }
    this.entries.set(mapKey, entry)
    while (this.entries.size > MAX_LOOP_ENTRIES) {
      const oldest = this.entries.keys().next().value
      if (oldest === undefined) break
      this.entries.delete(oldest)
    }
  }

  resetSession(sessionID: string): void {
    const prefix = `${sessionID}:`
    for (const k of Array.from(this.entries.keys())) {
      if (k.startsWith(prefix)) {
        this.entries.delete(k)
      }
    }
  }

  resetAll(): void {
    this.entries.clear()
  }

  onBefore(sessionID: string, agent: string, tool: string, args: unknown): string | null {
    const normTool = tool.trim().toLowerCase()
    if (!sessionID || LOOP_EXEMPT_TOOLS.has(normTool)) return null
    if (!LOOP_READ_ONLY_TOOLS.has(normTool)) return null

    const entry = this.entries.get(this.key(sessionID, agent))
    if (!entry) return null

    const argsSig = canonicalizeArgs(args)
    if (entry.tool !== normTool || entry.argsSig !== argsSig) {
      // Parameters or tool changed: clear stale streak.
      this.entries.delete(this.key(sessionID, agent))
      return null
    }

    if (entry.count >= 4) {
      return `[ORCH LOOP GUARD] Blocked repeated read-only call "${tool}" with identical arguments and unchanged output (5th attempt). Change arguments, make progress via edits/delegation, or re-plan.`
    }
    return null
  }

  onAfter(
    sessionID: string,
    agent: string,
    tool: string,
    args: unknown,
    rawResult: unknown,
    status = "completed",
  ): string | null {
    const normTool = tool.trim().toLowerCase()
    if (!sessionID || status !== "completed") return null
    if (LOOP_EXEMPT_TOOLS.has(normTool)) return null

    // Successful mutating/command tool resets consecutive read-only counts for this session.
    if (LOOP_MUTATING_TOOLS.has(normTool)) {
      this.resetSession(sessionID)
      return null
    }

    if (!LOOP_READ_ONLY_TOOLS.has(normTool)) return null

    const mapKey = this.key(sessionID, agent)
    const argsSig = canonicalizeArgs(args)
    // Digest MUST be computed on the raw result before appending any warning text.
    const resultDigest = computeResultDigest(rawResult)
    const prev = this.entries.get(mapKey)

    if (prev && prev.tool === normTool && prev.argsSig === argsSig && prev.resultDigest === resultDigest) {
      const nextCount = prev.count + 1
      this.setEntry(mapKey, { tool: normTool, argsSig, resultDigest, count: nextCount })
      if (nextCount === 3) {
        return `[ORCH LOOP GUARD] "${tool}" has been called 3 consecutive times with identical arguments and identical output. Do not repeat it; change arguments, delegate, edit, or re-plan.`
      }
      return null
    }

    this.setEntry(mapKey, { tool: normTool, argsSig, resultDigest, count: 1 })
    return null
  }
}
