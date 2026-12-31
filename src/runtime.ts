import {
  DEFAULT_AGENT_MAPPING,
  type OrchActiveJobSummary,
  type OrchPhase,
  type OrchSessionRuntimeSnapshot,
  type OrchState,
  type ReviewVerdict,
  type RoleAgentMapping,
} from "./types.js"

export const ORCH_RUNTIME_MARKER = "<!-- OPENCODE-ORCHESTRATOR:RUNTIME -->"
export const ORCH_DIRECTIVE_HEADER = "x-opencode-orch-directive"
export const ORCH_DIRECTIVE_MAX_LINEUP_CHARS = 3_000
export const ORCH_DIRECTIVE_MAX_RUNTIME_CHARS = 2_000
export const ORCH_DIRECTIVE_MAX_PLANNER_AGENT_CHARS = 128
export const ORCH_DIRECTIVE_MIN_RUNTIME_CHARS = 600
export const ORCH_DIRECTIVE_MAX_HEADER_BYTES = 12_000
export const MAX_RUNTIME_DIRECTIVE_CHARS = 1_500
export const MAX_RUNTIME_SESSIONS = 256
export const MAX_SETTLED_CHILD_IDS = 512
export const MAX_JOB_META_IDS = 512
export const MAX_PENDING_SETTLEMENT_PER_CHILD = 16
export const MAX_DELETED_SESSIONS = 512
export const MAX_REPLAN_REASONS = 16

export type OrchRoleKind = "reviewer" | "worker" | "other"

export interface OrchDirectivePayload {
  readonly v: 1
  readonly active: boolean
  readonly plannerAgent: string
  readonly lineup: string
  readonly runtime: string
  readonly writeGuardActive: boolean
}

export interface JobUpdatedInfo {
  readonly kind?: string
  readonly sessionID?: string
  readonly childSessionID?: string
  readonly callID?: string
  readonly id?: string
  readonly agent?: string
  readonly description?: string
  readonly status?: "running" | "completed" | "error" | "cancelled" | string
  readonly startedAt?: number
  readonly time?: {
    readonly started?: number
    readonly completed?: number
  }
}

export interface BackgroundJobRef {
  readonly kind?: string
  readonly sessionID?: string
  readonly childSessionID?: string
  readonly id?: string
}

export interface SyntheticResultMetadata {
  readonly kind?: unknown
  readonly sessionID?: unknown
  readonly childSessionID?: unknown
  readonly childID?: unknown
  readonly jobID?: unknown
  readonly callID?: unknown
  readonly agent?: unknown
  readonly role?: unknown
  readonly state?: unknown
  readonly status?: unknown
  readonly [key: string]: unknown
}

interface JobMeta {
  readonly seq: number
  readonly gen: number
  readonly role: OrchRoleKind
  readonly agent: string
  readonly jobID?: string
  readonly childSessionID?: string
}

interface InternalJob {
  readonly id: string // instance key: jobID ?? childSessionID ?? callID
  readonly jobID?: string
  readonly callID?: string
  readonly childSessionID?: string
  readonly role: OrchRoleKind
  readonly agent: string
  readonly description: string
  readonly startedAt: number
  readonly seq: number
  readonly gen: number
}

interface PendingDispatch {
  readonly callID: string
  readonly role: OrchRoleKind
  readonly agent: string
  readonly description: string
  readonly startedAt: number
  readonly seq: number
  readonly gen: number
}

interface SessionRuntimeState {
  readonly sessionID: string
  readonly epoch: string
  revision: number
  generation: number
  dispatchSeq: number
  latestReviewVerdictSeq: number
  enteredOrch: boolean
  activeJobs: Map<string, InternalJob>
  pendingDispatches: Map<string, PendingDispatch>
  retiredPendingGenByCallId: Map<string, number>
  latestJobIdByChild: Map<string, string>
  pendingSettlementByChild: Map<string, string[]>
  jobMetaById: Map<string, JobMeta>
  workerFailStreak: number
  lastWorkerOutcome: "ok" | "fail" | null
  lastReviewVerdict: ReviewVerdict | null
  replanReasons: string[]
  terminalChildIds: Set<string>
  settledChildIds: Set<string>
  blockedCount: number
  lastBlockedReason: string | null
  updatedAt: number
}

const STRICT_VERDICT_LINE_RE = /^[ \t]*ORCH_VERDICT:[ \t]*(PASS|FAIL|UNKNOWN)[ \t]*$/i
const FENCE_OPEN_RE = /^[ \t]*(`{3,}|~{3,})/
const BLOCKQUOTE_RE = /^[ \t]*>/
const BLOCKERS_HEADING_RE = /^[ \t]*(?:#{1,6}[ \t]*)?(?:\*\*)?BLOCKERS(?:\*\*)?[ \t]*:?[ \t]*(.*)$/i
const NEXT_SECTION_RE = /^[ \t]*#{1,6}[ \t]+\S/
const NON_BLOCKER_LABEL_RE =
  /^[ \t]*(?:\*\*)?(?:NITS|UNVERIFIED|未验证项|未验证|SUMMARY|NOTES|VERDICT)(?:\*\*)?[ \t]*:?/i
const EXPLICIT_FAIL_RE = /\bFAIL\b/i
const NEGATED_FAIL_RE =
  /\b(?:no|zero|0)[ \t]+fail(?:ures?|s)?\b|\bfail[ \t]*[:=][ \t]*(?:none|0|no|n\/a|无)\b/i
const BACKGROUND_RESULT_RE = /^\s*<background-result\b([^>]*)>([\s\S]*?)<\/background-result>/i
const ATTR_RE = /([a-zA-Z0-9_-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g
const CHILD_ID_RE = /\bchildSessionID\s*[:=]\s*["']?([A-Za-z0-9_-]+)["']?/i
const SESSION_ID_RE = /\b(?:sessionID|session_id)\s*[:=]\s*["']?(ses_[A-Za-z0-9_-]+)["']?/i

const REVIEWER_REASON_PREFIX = "reviewer:"
const WORKER_REASON_PREFIX = "worker:"

function safeString(value: unknown): string {
  return typeof value === "string" ? value.trim() : ""
}

function djb2Digest(text: string): string {
  let hash = 5381
  for (let i = 0; i < text.length; i += 1) {
    hash = ((hash << 5) + hash + text.charCodeAt(i)) >>> 0
  }
  return `${hash.toString(16)}:${text.length}`
}

export function truncateUtf16Safe(text: string, maxUtf16Units: number): string {
  if (maxUtf16Units <= 0 || !text) return ""
  if (text.length <= maxUtf16Units) return text
  let out = ""
  for (const ch of text) {
    if (out.length + ch.length > maxUtf16Units) break
    out += ch
  }
  return out
}

function clip(text: string, maxUtf16Units: number): string {
  if (text.length <= maxUtf16Units) return text
  if (maxUtf16Units <= 1) return truncateUtf16Safe(text, maxUtf16Units)
  return `${truncateUtf16Safe(text, maxUtf16Units - 1)}…`
}

function addBounded(set: Set<string>, value: string, maxSize: number): void {
  if (set.has(value)) {
    set.delete(value)
  }
  set.add(value)
  while (set.size > maxSize) {
    const oldest = set.values().next().value
    if (oldest === undefined) break
    set.delete(oldest)
  }
}

function setBoundedMap<V>(map: Map<string, V>, key: string, value: V, maxSize: number): void {
  if (map.has(key)) {
    map.delete(key)
  }
  map.set(key, value)
  while (map.size > maxSize) {
    const oldest = map.keys().next().value
    if (oldest === undefined) break
    map.delete(oldest)
  }
}

function parseXmlAttrs(raw: string): Record<string, string> {
  const attrs: Record<string, string> = {}
  ATTR_RE.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = ATTR_RE.exec(raw)) !== null) {
    const key = match[1].toLowerCase()
    attrs[key] = match[2] ?? match[3] ?? ""
  }
  return attrs
}

function extractTextFromResult(result: unknown): string {
  if (typeof result === "string") return result
  if (!result || typeof result !== "object") return ""
  const obj = result as Record<string, unknown>
  if (typeof obj.output === "string") return obj.output
  if (typeof obj.text === "string") return obj.text
  if (typeof obj.content === "string") return obj.content
  if (Array.isArray(obj.content)) {
    return obj.content
      .map((part) => {
        if (typeof part === "string") return part
        if (part && typeof part === "object" && typeof (part as any).text === "string") {
          return (part as any).text as string
        }
        return ""
      })
      .filter(Boolean)
      .join("\n")
  }
  return ""
}

export function extractChildSessionID(result: unknown, parentSessionID?: string): string | undefined {
  if (result && typeof result === "object") {
    const obj = result as Record<string, unknown>
    const nestedMeta =
      obj.metadata && typeof obj.metadata === "object"
        ? (obj.metadata as Record<string, unknown>)
        : undefined
    const nestedData =
      obj.data && typeof obj.data === "object"
        ? (obj.data as Record<string, unknown>)
        : undefined

    const explicitChild = [
      obj.childSessionID,
      nestedMeta?.childSessionID,
      nestedData?.childSessionID,
    ]
    for (const candidate of explicitChild) {
      const cleaned = safeString(candidate)
      if (cleaned) return cleaned
    }

    const sessionCandidates = [obj.sessionID, nestedMeta?.sessionID, nestedData?.sessionID]
    for (const candidate of sessionCandidates) {
      const cleaned = safeString(candidate)
      if (cleaned && cleaned !== parentSessionID) return cleaned
    }
  }

  const text = extractTextFromResult(result)
  if (!text) return undefined

  const childMatch = text.match(CHILD_ID_RE)
  if (childMatch?.[1] && childMatch[1] !== parentSessionID) {
    return childMatch[1]
  }
  const sesMatch = text.match(SESSION_ID_RE)
  if (sesMatch?.[1] && sesMatch[1] !== parentSessionID) {
    return sesMatch[1]
  }
  return undefined
}

function updateFenceState(
  line: string,
  state: { char: string | null; len: number },
): boolean {
  if (state.char !== null) {
    const closeRe = new RegExp(`^[ \\t]*${state.char}{${state.len},}[ \\t]*$`)
    if (closeRe.test(line)) {
      state.char = null
      state.len = 0
    }
    return true // Entire line (including closing fence) is part of the fenced block.
  }
  const open = line.match(FENCE_OPEN_RE)
  if (open?.[1]) {
    state.char = open[1][0]
    state.len = open[1].length
    return true
  }
  return false
}

export function parseExplicitOrchVerdict(text: string): ReviewVerdict | null {
  if (!text) return null
  const lines = text.split(/\r?\n/)
  const fence = { char: null as string | null, len: 0 }
  let lastVerdict: ReviewVerdict | null = null

  for (const line of lines) {
    if (updateFenceState(line, fence)) continue
    if (BLOCKQUOTE_RE.test(line)) continue
    const match = line.match(STRICT_VERDICT_LINE_RE)
    if (match?.[1]) {
      const token = match[1].toUpperCase()
      if (token === "PASS" || token === "FAIL" || token === "UNKNOWN") {
        lastVerdict = token
      }
    }
  }

  return lastVerdict
}

export function parseOrchVerdict(text: string, role?: OrchRoleKind): ReviewVerdict {
  if (!text) return "UNKNOWN"

  const explicit = parseExplicitOrchVerdict(text)
  if (explicit) return explicit

  // Fallback for reviewer: ONLY scan inside BLOCKERS section (matching fence char/length & skipping quotes).
  if (role === "reviewer") {
    const lines = text.split(/\r?\n/)
    const fence = { char: null as string | null, len: 0 }
    let inBlockers = false

    for (const line of lines) {
      if (updateFenceState(line, fence)) continue
      if (BLOCKQUOTE_RE.test(line)) continue

      if (!inBlockers) {
        const heading = line.match(BLOCKERS_HEADING_RE)
        if (heading) {
          inBlockers = true
          const inline = heading[1]?.trim() ?? ""
          if (inline && EXPLICIT_FAIL_RE.test(inline) && !NEGATED_FAIL_RE.test(inline)) {
            return "FAIL"
          }
        }
        continue
      }

      if (NEXT_SECTION_RE.test(line) || NON_BLOCKER_LABEL_RE.test(line)) {
        inBlockers = false
        continue
      }
      if (EXPLICIT_FAIL_RE.test(line) && !NEGATED_FAIL_RE.test(line)) {
        return "FAIL"
      }
    }
  }

  return "UNKNOWN"
}

export function derivePhase(session: {
  readonly replanReasons: readonly string[]
  readonly activeJobs:
    | ReadonlyMap<string, { readonly role: OrchRoleKind }>
    | readonly OrchActiveJobSummary[]
  readonly enteredOrch: boolean
}): OrchPhase {
  if (session.replanReasons.length > 0) return "replanning"
  const jobs =
    session.activeJobs instanceof Map
      ? Array.from(session.activeJobs.values())
      : session.activeJobs
  if (jobs.some((j) => j.role === "reviewer")) return "reviewing"
  if (jobs.some((j) => j.role === "worker")) return "working"
  return session.enteredOrch ? "planning" : "idle"
}

function setPrefixedReason(reasons: string[], prefix: string, text: string | null): void {
  const next = reasons.filter((r) => !r.startsWith(prefix))
  if (text) {
    next.push(`${prefix} ${text}`)
    while (next.length > MAX_REPLAN_REASONS) {
      next.shift()
    }
  }
  reasons.length = 0
  reasons.push(...next)
}

function generateEpoch(): string {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
}

export class OrchRuntimeManager {
  private readonly managerEpoch: string
  private sessionIncarnation = 0
  private readonly mapping: RoleAgentMapping
  private readonly maxSessions: number
  private readonly now: () => number
  private readonly sessions = new Map<string, SessionRuntimeState>()
  private readonly deletedSessions = new Set<string>()

  constructor(
    mapping: RoleAgentMapping = DEFAULT_AGENT_MAPPING,
    options: { readonly maxSessions?: number; readonly now?: () => number; readonly epoch?: string } = {},
  ) {
    this.mapping = mapping
    this.maxSessions = options.maxSessions ?? MAX_RUNTIME_SESSIONS
    this.now = options.now ?? (() => Date.now())
    this.managerEpoch = options.epoch ?? generateEpoch()
  }

  getEpoch(): string {
    return this.managerEpoch
  }

  private resolveRole(agent: string | undefined): OrchRoleKind {
    if (!agent) return "other"
    if (agent === this.mapping.reviewerAgent) return "reviewer"
    if (agent === this.mapping.workerAgent) return "worker"
    return "other"
  }

  private findEvictableIdleSession(): string | null {
    let candidateKey: string | null = null
    let candidateUpdatedAt = Infinity

    for (const [sid, session] of this.sessions) {
      // Never evict sessions with active jobs, in-flight pending dispatches, or latched replan reasons.
      if (
        session.activeJobs.size > 0 ||
        session.pendingDispatches.size > 0 ||
        session.replanReasons.length > 0
      ) {
        continue
      }
      if (session.updatedAt < candidateUpdatedAt) {
        candidateUpdatedAt = session.updatedAt
        candidateKey = sid
      }
    }

    return candidateKey
  }

  private evictIfNeeded(): void {
    while (this.sessions.size >= this.maxSessions) {
      const candidate = this.findEvictableIdleSession()
      if (candidate === null) break
      this.sessions.delete(candidate)
    }
  }

  private evictExcessIdleSessions(): void {
    while (this.sessions.size > this.maxSessions) {
      const candidate = this.findEvictableIdleSession()
      if (candidate === null) break
      this.sessions.delete(candidate)
    }
  }

  private getOrCreate(sessionID: string): SessionRuntimeState {
    const existing = this.sessions.get(sessionID)
    if (existing) return existing

    this.evictIfNeeded()
    const created: SessionRuntimeState = {
      sessionID,
      epoch: `${this.managerEpoch}:${++this.sessionIncarnation}`,
      revision: 0,
      generation: 0,
      dispatchSeq: 0,
      latestReviewVerdictSeq: 0,
      enteredOrch: false,
      activeJobs: new Map(),
      pendingDispatches: new Map(),
      retiredPendingGenByCallId: new Map(),
      latestJobIdByChild: new Map(),
      pendingSettlementByChild: new Map(),
      jobMetaById: new Map(),
      workerFailStreak: 0,
      lastWorkerOutcome: null,
      lastReviewVerdict: null,
      replanReasons: [],
      terminalChildIds: new Set(),
      settledChildIds: new Set(),
      blockedCount: 0,
      lastBlockedReason: null,
      updatedAt: this.now(),
    }
    this.sessions.set(sessionID, created)
    return created
  }

  private touch(session: SessionRuntimeState): OrchSessionRuntimeSnapshot {
    session.revision += 1
    session.updatedAt = this.now()
    return this.toSnapshot(session)
  }

  private toSnapshot(session: SessionRuntimeState): OrchSessionRuntimeSnapshot {
    const activeJobs: OrchActiveJobSummary[] = Array.from(session.activeJobs.values())
      .sort((a, b) => a.startedAt - b.startedAt)
      .map((j) => ({
        id: j.id,
        role: j.role,
        agent: j.agent,
        description: j.description,
        startedAt: j.startedAt,
      }))
    return {
      epoch: session.epoch,
      sessionID: session.sessionID,
      revision: session.revision,
      phase: derivePhase({
        replanReasons: session.replanReasons,
        activeJobs: session.activeJobs,
        enteredOrch: session.enteredOrch,
      }),
      activeJobs,
      workerFailStreak: session.workerFailStreak,
      lastWorkerOutcome: session.lastWorkerOutcome,
      lastReviewVerdict: session.lastReviewVerdict,
      replanReasons: [...session.replanReasons],
      blockedCount: session.blockedCount,
      lastBlockedReason: session.lastBlockedReason,
      updatedAt: session.updatedAt,
    }
  }

  private isClosed(session: SessionRuntimeState, id: string | undefined): boolean {
    if (!id) return false
    return session.terminalChildIds.has(id) || session.settledChildIds.has(id)
  }

  private recordJobMeta(
    session: SessionRuntimeState,
    keys: readonly (string | undefined)[],
    meta: JobMeta,
  ): void {
    for (const key of keys) {
      if (key) {
        setBoundedMap(session.jobMetaById, key, meta, MAX_JOB_META_IDS)
      }
    }
  }

  private lookupJobMeta(
    session: SessionRuntimeState,
    keys: readonly (string | undefined)[],
  ): JobMeta | undefined {
    for (const key of keys) {
      if (!key) continue
      const hit = session.jobMetaById.get(key)
      if (hit) return hit
    }
    return undefined
  }

  private enqueuePendingSettlement(
    session: SessionRuntimeState,
    childSessionID: string | undefined,
    jobID: string | undefined,
  ): void {
    if (!childSessionID || !jobID || session.settledChildIds.has(jobID)) return
    const queue = session.pendingSettlementByChild.get(childSessionID) ?? []
    if (!queue.includes(jobID)) {
      queue.push(jobID)
      while (queue.length > MAX_PENDING_SETTLEMENT_PER_CHILD) {
        queue.shift()
      }
      session.pendingSettlementByChild.set(childSessionID, queue)
    }
  }

  private dequeuePendingSettlement(
    session: SessionRuntimeState,
    childSessionID: string | undefined,
  ): string | undefined {
    if (!childSessionID) return undefined
    const queue = session.pendingSettlementByChild.get(childSessionID)
    if (!queue || queue.length === 0) return undefined
    while (queue.length > 0) {
      const candidate = queue.shift()!
      if (!session.settledChildIds.has(candidate)) {
        if (queue.length === 0) session.pendingSettlementByChild.delete(childSessionID)
        return candidate
      }
    }
    session.pendingSettlementByChild.delete(childSessionID)
    return undefined
  }

  private removeFromPendingSettlement(
    session: SessionRuntimeState,
    childSessionID: string | undefined,
    jobID: string | undefined,
  ): boolean {
    if (!childSessionID || !jobID) return false
    const queue = session.pendingSettlementByChild.get(childSessionID)
    if (!queue) return false
    const idx = queue.indexOf(jobID)
    if (idx < 0) return false
    queue.splice(idx, 1)
    if (queue.length === 0) session.pendingSettlementByChild.delete(childSessionID)
    return true
  }

  private recordWorkerFailure(session: SessionRuntimeState): void {
    session.workerFailStreak += 1
    session.lastWorkerOutcome = "fail"
    if (session.workerFailStreak >= 2) {
      setPrefixedReason(
        session.replanReasons,
        WORKER_REASON_PREFIX,
        `${session.workerFailStreak} consecutive failures`,
      )
    }
  }

  private recordWorkerSuccess(session: SessionRuntimeState): void {
    session.workerFailStreak = 0
    session.lastWorkerOutcome = "ok"
    // Preserve any unresolved reviewer FAIL latch.
    setPrefixedReason(session.replanReasons, WORKER_REASON_PREFIX, null)
  }

  private removeJobsByMatch(
    session: SessionRuntimeState,
    keys: {
      readonly jobKey?: string
      readonly jobID?: string
      readonly childSessionID?: string
      readonly callID?: string
    },
  ): InternalJob | undefined {
    let removed: InternalJob | undefined
    if (keys.callID) {
      session.pendingDispatches.delete(keys.callID)
    }
    for (const [id, job] of Array.from(session.activeJobs.entries())) {
      const matchByJobID =
        keys.jobID && (id === keys.jobID || job.jobID === keys.jobID)
      const matchByKey =
        keys.jobKey && (id === keys.jobKey || job.jobID === keys.jobKey)
      const matchByCallID =
        keys.callID && (id === keys.callID || job.callID === keys.callID)
      // If a specific jobID is provided, only match childSessionID if the job doesn't belong to a DIFFERENT jobID.
      const matchByChild =
        keys.childSessionID &&
        (id === keys.childSessionID || job.childSessionID === keys.childSessionID) &&
        (!keys.jobID || !job.jobID || job.jobID === keys.jobID)

      if (matchByJobID || matchByKey || matchByCallID || matchByChild) {
        removed = job
        session.activeJobs.delete(id)
      }
    }
    return removed
  }

  private isChildOwnedByOtherSession(sessionID: string, childSessionID: string): boolean {
    for (const [sid, session] of this.sessions) {
      if (sid === sessionID) continue
      if (session.activeJobs.has(childSessionID)) return true
      if (session.jobMetaById.has(childSessionID)) return true
      if (session.latestJobIdByChild.has(childSessionID)) return true
      for (const job of session.activeJobs.values()) {
        if (job.childSessionID === childSessionID) return true
      }
    }
    return false
  }

  getSnapshot(sessionID: string): OrchSessionRuntimeSnapshot {
    const existing = this.sessions.get(sessionID)
    if (existing) return this.toSnapshot(existing)
    return {
      epoch: `${this.managerEpoch}:0`,
      sessionID,
      revision: 0,
      phase: "idle",
      activeJobs: [],
      workerFailStreak: 0,
      lastWorkerOutcome: null,
      lastReviewVerdict: null,
      replanReasons: [],
      blockedCount: 0,
      lastBlockedReason: null,
      updatedAt: 0,
    }
  }

  getSessionCount(): number {
    return this.sessions.size
  }

  hasSession(sessionID: string): boolean {
    return this.sessions.has(sessionID)
  }

  markEnteredOrch(sessionID: string): OrchSessionRuntimeSnapshot | null {
    if (!sessionID || this.deletedSessions.has(sessionID)) return null
    const session = this.getOrCreate(sessionID)
    if (!session.enteredOrch) {
      session.enteredOrch = true
      return this.touch(session)
    }
    return this.toSnapshot(session)
  }

  onDispatchBefore(
    sessionID: string,
    callID: string,
    agent: string,
    description = "",
  ): OrchSessionRuntimeSnapshot | null {
    if (!sessionID || !callID || this.deletedSessions.has(sessionID)) return null
    const session = this.getOrCreate(sessionID)
    session.enteredOrch = true
    const role = this.resolveRole(agent)
    const seq = ++session.dispatchSeq
    const gen = session.generation
    session.pendingDispatches.set(callID, {
      callID,
      role,
      agent,
      description: clip(description.trim(), 120),
      startedAt: this.now(),
      seq,
      gen,
    })
    this.recordJobMeta(session, [callID], { seq, gen, role, agent })
    return this.touch(session)
  }

  onDispatchAfter(
    sessionID: string,
    callID: string,
    status: string,
    result?: unknown,
  ): OrchSessionRuntimeSnapshot | null {
    if (!sessionID || this.deletedSessions.has(sessionID)) return null
    const session = this.getOrCreate(sessionID)
    const pending = callID ? session.pendingDispatches.get(callID) : undefined
    if (callID) session.pendingDispatches.delete(callID)

    const normStatus = safeString(status).toLowerCase()
    const failed = normStatus === "error" || normStatus === "failed" || normStatus === "cancelled"
    const childSessionID = extractChildSessionID(result, sessionID)

    // P1-3: If resetRuntime retired this pending dispatch, demote ALL linked indexes to oldGen and drop active/pending settlement entries.
    if (!pending && callID && session.retiredPendingGenByCallId.has(callID)) {
      const oldGen = session.retiredPendingGenByCallId.get(callID)!
      let changed = false
      const keysToDemote = new Set<string>([callID])

      if (childSessionID) {
        keysToDemote.add(childSessionID)
        const latestId = session.latestJobIdByChild.get(childSessionID)
        if (latestId) keysToDemote.add(latestId)

        for (const [activeId, job] of Array.from(session.activeJobs.entries())) {
          if (
            activeId === childSessionID ||
            job.childSessionID === childSessionID ||
            (latestId && (activeId === latestId || job.jobID === latestId))
          ) {
            keysToDemote.add(activeId)
            if (job.jobID) keysToDemote.add(job.jobID)
            if (job.callID) keysToDemote.add(job.callID)
            if (job.gen > oldGen) {
              session.activeJobs.delete(activeId)
              changed = true
            }
          }
        }

        const queuedIds = session.pendingSettlementByChild.get(childSessionID)
        if (queuedIds && queuedIds.length > 0) {
          for (const qid of queuedIds) {
            keysToDemote.add(qid)
          }
          session.pendingSettlementByChild.delete(childSessionID)
          changed = true
        }
      }

      for (const key of keysToDemote) {
        const existingMeta = session.jobMetaById.get(key)
        this.recordJobMeta(session, [key], {
          seq: existingMeta?.seq ?? 0,
          gen: existingMeta ? Math.min(existingMeta.gen, oldGen) : oldGen,
          role: existingMeta?.role ?? "other",
          agent: existingMeta?.agent ?? "",
          jobID: existingMeta?.jobID,
          childSessionID: childSessionID ?? existingMeta?.childSessionID,
        })
      }

      const snap = changed ? this.touch(session) : this.toSnapshot(session)
      this.evictExcessIdleSessions()
      return snap
    }

    if (failed) {
      if (pending) {
        const snap = this.touch(session)
        this.evictExcessIdleSessions()
        return snap
      }
      return this.toSnapshot(session)
    }

    if (!pending) {
      return this.toSnapshot(session)
    }

    // Resolve instance key: if running already created a jobID for this childSessionID, reuse that jobID.
    const latestJobID = childSessionID ? session.latestJobIdByChild.get(childSessionID) : undefined
    const instanceKey = latestJobID ?? childSessionID ?? callID

    // P1-2: Backfill original pending.seq onto jobMeta/activeJob even if running/completed raced ahead.
    const existingMeta = this.lookupJobMeta(session, [latestJobID, childSessionID, callID])
    const resolvedRole = pending.role !== "other" ? pending.role : existingMeta?.role ?? "other"
    const resolvedAgent = pending.agent || existingMeta?.agent || ""
    const backfilledMeta: JobMeta = {
      seq: pending.seq,
      gen: pending.gen,
      role: resolvedRole,
      agent: resolvedAgent,
      jobID: latestJobID ?? existingMeta?.jobID,
      childSessionID: childSessionID ?? existingMeta?.childSessionID,
    }
    this.recordJobMeta(session, [instanceKey, latestJobID, childSessionID, callID], backfilledMeta)

    if (this.isClosed(session, instanceKey) || this.isClosed(session, latestJobID) || (!latestJobID && this.isClosed(session, childSessionID)) || this.isClosed(session, callID)) {
      const removed = this.removeJobsByMatch(session, {
        jobID: latestJobID,
        childSessionID,
        callID,
      })
      const snap = removed || pending ? this.touch(session) : this.toSnapshot(session)
      this.evictExcessIdleSessions()
      return snap
    }

    const existing =
      session.activeJobs.get(instanceKey) ??
      (childSessionID ? session.activeJobs.get(childSessionID) : undefined) ??
      (callID ? session.activeJobs.get(callID) : undefined)

    if (callID && callID !== instanceKey) {
      session.activeJobs.delete(callID)
    }
    if (childSessionID && childSessionID !== instanceKey) {
      session.activeJobs.delete(childSessionID)
    }

    session.activeJobs.set(instanceKey, {
      id: instanceKey,
      jobID: latestJobID ?? existing?.jobID,
      callID: callID || existing?.callID,
      childSessionID: childSessionID ?? existing?.childSessionID,
      role: existing?.role && existing.role !== "other" ? existing.role : resolvedRole,
      agent: existing?.agent || resolvedAgent,
      description: existing?.description || pending.description,
      startedAt: existing?.startedAt ?? pending.startedAt,
      seq: pending.seq,
      gen: pending.gen,
    })
    return this.touch(session)
  }

  onJobUpdated(info: JobUpdatedInfo): OrchSessionRuntimeSnapshot | null {
    if (!info || info.kind !== "subagent") return null
    const sessionID = safeString(info.sessionID)
    if (!sessionID || this.deletedSessions.has(sessionID)) return null

    const childSessionID = safeString(info.childSessionID) || undefined
    const callID = safeString(info.callID) || undefined
    const jobID = safeString(info.id) || undefined
    // P1-1: Prefer explicit jobID as per-execution instance key so reused childSessionID runs stay distinct.
    const instanceKey = jobID ?? childSessionID ?? callID
    if (!instanceKey) return null

    const session = this.getOrCreate(sessionID)
    const status = safeString(info.status).toLowerCase()
    const startedAt =
      typeof info.time?.started === "number"
        ? info.time.started
        : typeof info.startedAt === "number"
          ? info.startedAt
          : this.now()

    if (status === "running") {
      // Only check closed against this job instance (not an older job that reused childSessionID!).
      if (this.isClosed(session, instanceKey) || (callID ? this.isClosed(session, callID) : false)) {
        return this.toSnapshot(session)
      }

      if (childSessionID && jobID) {
        setBoundedMap(session.latestJobIdByChild, childSessionID, jobID, MAX_JOB_META_IDS)
      }

      // P1-1 / P1-2: Migrate any temporary childSessionID-keyed entry created by onDispatchAfter atomically onto jobID.
      const tempChildJob =
        childSessionID && childSessionID !== instanceKey
          ? session.activeJobs.get(childSessionID)
          : undefined
      const prev =
        session.activeJobs.get(instanceKey) ??
        tempChildJob ??
        (callID ? session.activeJobs.get(callID) : undefined)

      const childMeta = childSessionID ? session.jobMetaById.get(childSessionID) : undefined
      const isRetiredOldGenChild =
        childMeta !== undefined &&
        childMeta.jobID === undefined &&
        childMeta.gen < session.generation
      const canInheritChildMeta =
        childMeta !== undefined &&
        (isRetiredOldGenChild ||
          childMeta.jobID === undefined ||
          childMeta.jobID === jobID ||
          tempChildJob !== undefined)

      const knownMeta = isRetiredOldGenChild
        ? childMeta
        : jobID
          ? this.lookupJobMeta(session, [jobID, callID]) ?? (canInheritChildMeta ? childMeta : undefined)
          : this.lookupJobMeta(session, [childSessionID, callID])

      const seq = prev?.seq ?? knownMeta?.seq ?? ++session.dispatchSeq
      const gen = prev?.gen ?? knownMeta?.gen ?? session.generation
      if (gen < session.generation) {
        return this.toSnapshot(session)
      }

      const infoAgent = safeString(info.agent)
      const prevAgent = prev?.agent || knownMeta?.agent || ""
      const agent = prevAgent || infoAgent || "subagent"
      const prevRole =
        prev?.role && prev.role !== "other"
          ? prev.role
          : knownMeta?.role && knownMeta.role !== "other"
            ? knownMeta.role
            : "other"
      const infoRole = this.resolveRole(infoAgent)
      const role: OrchRoleKind = prevRole !== "other" ? prevRole : infoRole

      if (tempChildJob && childSessionID && childSessionID !== instanceKey) {
        session.activeJobs.delete(childSessionID)
      }
      const resolvedCallID = callID ?? prev?.callID
      if (resolvedCallID && resolvedCallID !== instanceKey) {
        session.pendingDispatches.delete(resolvedCallID)
        session.activeJobs.delete(resolvedCallID)
      }

      const meta: JobMeta = { seq, gen, role, agent, jobID, childSessionID }
      // Store meta under jobID, childSessionID, and callID so completed -> synthetic recovers role/agent/seq reliably.
      this.recordJobMeta(session, [instanceKey, jobID, childSessionID, resolvedCallID], meta)
      session.activeJobs.set(instanceKey, {
        id: instanceKey,
        jobID,
        callID: resolvedCallID,
        childSessionID: childSessionID ?? prev?.childSessionID,
        role,
        agent,
        description: clip(safeString(info.description) || prev?.description || "", 120),
        startedAt: prev?.startedAt ?? startedAt,
        seq,
        gen,
      })
      return this.touch(session)
    }

    if (status === "completed" || status === "error" || status === "cancelled") {
      const removed = this.removeJobsByMatch(session, {
        jobKey: instanceKey,
        jobID,
        childSessionID,
        callID,
      })
      const meta = jobID
        ? this.lookupJobMeta(session, [jobID, callID, childSessionID])
        : this.lookupJobMeta(session, [childSessionID, callID])
      const gen = removed?.gen ?? meta?.gen ?? session.generation
      const seq = removed?.seq ?? meta?.seq ?? ++session.dispatchSeq
      const infoAgent = safeString(info.agent)
      const agent = infoAgent || removed?.agent || meta?.agent || ""
      const infoRole = this.resolveRole(infoAgent)
      const role: OrchRoleKind =
        removed?.role && removed.role !== "other"
          ? removed.role
          : meta?.role && meta.role !== "other"
            ? meta.role
            : infoRole

      if (childSessionID && jobID) {
        setBoundedMap(session.latestJobIdByChild, childSessionID, jobID, MAX_JOB_META_IDS)
      }
      // P0-4: Keep rich JobMeta (role, agent, seq, gen) after removing from activeJobs!
      this.recordJobMeta(session, [instanceKey, jobID, childSessionID, callID], {
        seq,
        gen,
        role,
        agent,
        jobID: jobID ?? removed?.jobID ?? meta?.jobID,
        childSessionID: childSessionID ?? removed?.childSessionID ?? meta?.childSessionID,
      })

      addBounded(session.terminalChildIds, instanceKey, MAX_SETTLED_CHILD_IDS)

      if (status === "cancelled") {
        addBounded(session.settledChildIds, instanceKey, MAX_SETTLED_CHILD_IDS)
        const snap = this.touch(session)
        this.evictExcessIdleSessions()
        return snap
      }

      if (status === "error") {
        if (!session.settledChildIds.has(instanceKey)) {
          this.enqueuePendingSettlement(session, childSessionID, jobID)
          addBounded(session.settledChildIds, instanceKey, MAX_SETTLED_CHILD_IDS)
          this.removeFromPendingSettlement(session, childSessionID, jobID)
          if (gen >= session.generation && role === "worker") {
            this.recordWorkerFailure(session)
          }
        }
        const snap = this.touch(session)
        this.evictExcessIdleSessions()
        return snap
      }

      // status === "completed": enqueue FIFO pending settlement so a reused child's newer running job is never clobbered.
      if (!session.settledChildIds.has(instanceKey)) {
        this.enqueuePendingSettlement(session, childSessionID, jobID)
      }
      const snap = this.touch(session)
      this.evictExcessIdleSessions()
      return snap
    }

    return null
  }

  onSyntheticResult(
    parentSessionID: string,
    text: string,
    metadata?: SyntheticResultMetadata,
  ): OrchSessionRuntimeSnapshot | null {
    if (!parentSessionID || this.deletedSessions.has(parentSessionID)) return null
    if (typeof text !== "string" || !text.trim()) return null

    // Only parse a top-level leading <background-result ...> block.
    const match = text.match(BACKGROUND_RESULT_RE)
    if (!match) return null

    const attrs = parseXmlAttrs(match[1])
    const body = match[2] ?? ""
    if (attrs.kind !== "subagent") return null

    const attrParentID = safeString(attrs.parentsessionid)
    if (attrParentID && attrParentID !== parentSessionID) return null

    const attrExplicitChild =
      safeString(attrs.childsessionid) || safeString(attrs.child_session_id)
    const attrSessionID = safeString(attrs.sessionid) || safeString(attrs.session_id)
    if (attrExplicitChild && attrSessionID && attrSessionID !== parentSessionID) return null

    const metaChildID =
      safeString(metadata?.childSessionID) || safeString(metadata?.childID)
    const attrId = safeString(attrs.id)
    const attrJobID = safeString(attrs.jobid) || safeString(metadata?.jobID)

    let childSessionID = attrExplicitChild
    if (!childSessionID && attrSessionID && attrSessionID !== parentSessionID) {
      // Real OpenCode format: outer evt.data.sessionID is parent; inner sessionID is child.
      childSessionID = attrSessionID
    }
    if (!childSessionID) {
      childSessionID = metaChildID || attrId
    }
    if (attrExplicitChild && metaChildID && attrExplicitChild !== metaChildID) return null

    if (childSessionID && this.isChildOwnedByOtherSession(parentSessionID, childSessionID)) {
      return null
    }

    const session = this.getOrCreate(parentSessionID)
    const callID = safeString(metadata?.callID) || safeString(attrs.callid) || undefined
    let jobID = attrJobID
    if (jobID && childSessionID) {
      this.removeFromPendingSettlement(session, childSessionID, jobID)
    } else if (!jobID && childSessionID) {
      // P1-1: Pop oldest completed-but-unsettled jobID for this child before falling back to active/latest job.
      jobID =
        this.dequeuePendingSettlement(session, childSessionID) ||
        session.latestJobIdByChild.get(childSessionID)
    }

    // P1-1: Use jobID when known; otherwise childSessionID / callID; otherwise content-digest for keyless dedup.
    const settleKey =
      jobID || childSessionID || callID || `anon:${djb2Digest(text)}`

    const removed = this.removeJobsByMatch(session, {
      jobID,
      childSessionID: childSessionID || undefined,
      callID,
    })

    if (session.settledChildIds.has(settleKey)) {
      const snap = removed ? this.touch(session) : this.toSnapshot(session)
      this.evictExcessIdleSessions()
      return snap
    }

    // P0-4: Recover trusted role/agent/seq/gen from removed active job or preserved jobMetaById.
    const meta = this.lookupJobMeta(session, [jobID, childSessionID, callID])
    const jobGen = removed?.gen ?? meta?.gen ?? session.generation
    const jobSeq = removed?.seq ?? meta?.seq ?? ++session.dispatchSeq

    addBounded(session.terminalChildIds, settleKey, MAX_SETTLED_CHILD_IDS)
    addBounded(session.settledChildIds, settleKey, MAX_SETTLED_CHILD_IDS)

    if (jobGen < session.generation) {
      const snap = removed ? this.touch(session) : this.toSnapshot(session)
      this.evictExcessIdleSessions()
      return snap
    }

    const rawRole = (safeString(attrs.role) || safeString(metadata?.role)).toLowerCase()
    const explicitRole: OrchRoleKind =
      rawRole === "reviewer" || rawRole === "worker" ? rawRole : "other"
    const agent =
      removed?.agent ||
      meta?.agent ||
      safeString(attrs.agent) ||
      safeString(metadata?.agent) ||
      ""
    const role: OrchRoleKind =
      removed?.role && removed.role !== "other"
        ? removed.role
        : meta?.role && meta.role !== "other"
          ? meta.role
          : explicitRole !== "other"
            ? explicitRole
            : this.resolveRole(agent)

    const status = (
      safeString(attrs.state) ||
      safeString(attrs.status) ||
      safeString(metadata?.state) ||
      safeString(metadata?.status)
    ).toLowerCase()

    if (status === "cancelled" || status === "canceled" || status === "aborted") {
      const snap = this.touch(session)
      this.evictExcessIdleSessions()
      return snap
    }

    const explicitVerdict = parseExplicitOrchVerdict(body)
    const verdict = explicitVerdict ?? parseOrchVerdict(body, role)

    if (role === "reviewer") {
      // P1-2: Unified latestReviewVerdictSeq rejects ANY older reviewer verdict (old PASS or old FAIL).
      if (jobSeq < session.latestReviewVerdictSeq) {
        const snap = this.touch(session)
        this.evictExcessIdleSessions()
        return snap
      }
      if (verdict === "FAIL") {
        session.latestReviewVerdictSeq = jobSeq
        session.lastReviewVerdict = "FAIL"
        setPrefixedReason(
          session.replanReasons,
          REVIEWER_REASON_PREFIX,
          "review returned FAIL",
        )
      } else if (verdict === "PASS") {
        session.latestReviewVerdictSeq = jobSeq
        session.lastReviewVerdict = "PASS"
        setPrefixedReason(session.replanReasons, REVIEWER_REASON_PREFIX, null)
      } else {
        session.lastReviewVerdict = "UNKNOWN"
      }
      const snap = this.touch(session)
      this.evictExcessIdleSessions()
      return snap
    }

    if (role === "worker") {
      if (status === "error" || status === "failed" || verdict === "FAIL") {
        this.recordWorkerFailure(session)
      } else if (explicitVerdict === "UNKNOWN") {
        // Explicit ORCH_VERDICT: UNKNOWN must NOT reset workerFailStreak.
      } else if (
        explicitVerdict === "PASS" ||
        status === "completed" ||
        status === "ok" ||
        status === "success"
      ) {
        this.recordWorkerSuccess(session)
      }
      const snap = this.touch(session)
      this.evictExcessIdleSessions()
      return snap
    }

    const snap = this.touch(session)
    this.evictExcessIdleSessions()
    return snap
  }

  reconcileIdle(
    sessionID: string,
    background: readonly BackgroundJobRef[] = [],
  ): OrchSessionRuntimeSnapshot | null {
    if (!sessionID || this.deletedSessions.has(sessionID)) return null
    const session = this.sessions.get(sessionID)
    if (!session) return null

    const liveIds = new Set<string>()
    for (const item of background) {
      if (!item || item.kind !== "subagent" || item.sessionID !== sessionID) continue
      const childID = safeString(item.childSessionID)
      const id = safeString(item.id)
      if (childID) liveIds.add(childID)
      if (id) liveIds.add(id)
    }

    let changed = false
    for (const [id, job] of Array.from(session.activeJobs.entries())) {
      const stillLive =
        liveIds.has(id) ||
        (job.jobID ? liveIds.has(job.jobID) : false) ||
        (job.childSessionID ? liveIds.has(job.childSessionID) : false)
      if (!stillLive) {
        session.activeJobs.delete(id)
        addBounded(session.terminalChildIds, id, MAX_SETTLED_CHILD_IDS)
        changed = true
      }
    }
    if (session.pendingDispatches.size > 0) {
      session.pendingDispatches.clear()
      changed = true
    }

    const snap = changed ? this.touch(session) : this.toSnapshot(session)
    this.evictExcessIdleSessions()
    return snap
  }

  onSessionInterrupted(sessionID: string): OrchSessionRuntimeSnapshot | null {
    if (!sessionID || this.deletedSessions.has(sessionID)) return null
    const session = this.sessions.get(sessionID)
    if (!session) return null
    if (session.activeJobs.size === 0 && session.pendingDispatches.size === 0) {
      return this.toSnapshot(session)
    }
    for (const id of session.activeJobs.keys()) {
      addBounded(session.terminalChildIds, id, MAX_SETTLED_CHILD_IDS)
    }
    session.activeJobs.clear()
    session.pendingDispatches.clear()
    const snap = this.touch(session)
    this.evictExcessIdleSessions()
    return snap
  }

  onSessionDeleted(sessionID: string): void {
    if (!sessionID) return
    this.sessions.delete(sessionID)
    addBounded(this.deletedSessions, sessionID, MAX_DELETED_SESSIONS)
    this.evictExcessIdleSessions()
  }

  resetRuntime(sessionID: string): OrchSessionRuntimeSnapshot {
    // Only explicit resetRuntime is permitted to recreate a deleted session.
    this.deletedSessions.delete(sessionID)
    const session = this.getOrCreate(sessionID)
    // P1-3: Preserve callID -> gen for cleared pending dispatches so late onDispatchAfter isolates them.
    for (const [callID, pending] of session.pendingDispatches.entries()) {
      setBoundedMap(session.retiredPendingGenByCallId, callID, pending.gen, MAX_JOB_META_IDS)
    }
    session.generation += 1
    session.latestReviewVerdictSeq = 0
    session.activeJobs.clear()
    session.pendingDispatches.clear()
    session.latestJobIdByChild.clear()
    session.pendingSettlementByChild.clear()
    session.workerFailStreak = 0
    session.lastWorkerOutcome = null
    session.lastReviewVerdict = null
    session.replanReasons = []
    session.terminalChildIds.clear()
    session.settledChildIds.clear()
    session.blockedCount = 0
    session.lastBlockedReason = null
    const snap = this.touch(session)
    this.evictExcessIdleSessions()
    return snap
  }

  recordBlocked(sessionID: string, reason: string): OrchSessionRuntimeSnapshot | null {
    if (!sessionID || this.deletedSessions.has(sessionID)) return null
    const session = this.getOrCreate(sessionID)
    session.blockedCount += 1
    session.lastBlockedReason = clip(reason.trim(), 240)
    return this.touch(session)
  }
}

export function buildRuntimeDirective(
  _state: OrchState,
  snapshot: OrchSessionRuntimeSnapshot | null | undefined,
): string {
  if (!snapshot) return ""

  const lines: string[] = []
  if (snapshot.replanReasons.length > 0) {
    lines.push(
      `- Re-plan required: ${snapshot.replanReasons.join("; ")}. Stop retrying and revise the plan before proceeding.`,
    )
  }
  if (snapshot.activeJobs.length > 0) {
    const summary = snapshot.activeJobs
      .slice(0, 8)
      .map((j) => `${j.agent}(${j.id})`)
      .join(", ")
    lines.push(
      `- Active subagents (${snapshot.activeJobs.length}): ${summary}. Wait for completion instead of duplicating work.`,
    )
  }
  if (snapshot.workerFailStreak > 0) {
    lines.push(`- Worker consecutive failures: ${snapshot.workerFailStreak}.`)
  }
  if (snapshot.lastReviewVerdict === "FAIL") {
    lines.push("- Last reviewer verdict: FAIL. Address BLOCKERS before finalizing.")
  }
  if (snapshot.blockedCount > 0 && snapshot.lastBlockedReason) {
    lines.push(`- Guard blocked (${snapshot.blockedCount}x): ${snapshot.lastBlockedReason}`)
  }

  if (lines.length === 0) return ""
  const full = [`## Runtime State (phase=${snapshot.phase})`, ...lines].join("\n")
  return clip(full, MAX_RUNTIME_DIRECTIVE_CHARS)
}

export function encodeOrchDirectiveHeader(payload: OrchDirectivePayload): string {
  let plannerAgent = truncateUtf16Safe(payload.plannerAgent, ORCH_DIRECTIVE_MAX_PLANNER_AGENT_CHARS)
  let lineup = truncateUtf16Safe(payload.lineup, ORCH_DIRECTIVE_MAX_LINEUP_CHARS)
  let runtime = truncateUtf16Safe(payload.runtime, ORCH_DIRECTIVE_MAX_RUNTIME_CHARS)

  const encode = (p: string, l: string, r: string) =>
    Buffer.from(
      JSON.stringify({
        v: 1,
        active: payload.active,
        plannerAgent: p,
        lineup: l,
        runtime: r,
        writeGuardActive: payload.writeGuardActive,
      } satisfies OrchDirectivePayload),
      "utf8",
    ).toString("base64url")

  // Protect an independent budget for non-empty runtime (UTF-16 units) so huge lineup cannot starve it.
  const minRuntimeUnits = Math.min(runtime.length, ORCH_DIRECTIVE_MIN_RUNTIME_CHARS)

  let encoded = encode(plannerAgent, lineup, runtime)
  while (Buffer.byteLength(encoded, "utf8") > ORCH_DIRECTIVE_MAX_HEADER_BYTES) {
    if (lineup.length > 0) {
      const nextLen = lineup.length <= 32 ? 0 : Math.floor(lineup.length * 0.7)
      lineup = truncateUtf16Safe(lineup, nextLen)
    } else if (runtime.length > minRuntimeUnits) {
      const nextLen = Math.max(minRuntimeUnits, Math.floor(runtime.length * 0.7))
      runtime = truncateUtf16Safe(runtime, nextLen)
    } else if (runtime.length > 0) {
      const nextLen = runtime.length <= 32 ? 0 : Math.floor(runtime.length * 0.7)
      runtime = truncateUtf16Safe(runtime, nextLen)
    } else if (plannerAgent.length > 0) {
      const nextLen = plannerAgent.length <= 8 ? 0 : Math.floor(plannerAgent.length * 0.7)
      plannerAgent = truncateUtf16Safe(plannerAgent, nextLen)
    } else {
      break
    }
    encoded = encode(plannerAgent, lineup, runtime)
  }
  return encoded
}
