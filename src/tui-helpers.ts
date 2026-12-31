import {
  DEFAULT_CURATED_MODELS_BY_ROLE,
  FALLBACK_EFFORTS,
  type ModelRef,
  type OrchSessionRuntimeSnapshot,
  type RoleKey,
  formatModelKey,
} from "./types.js"

export interface CatalogModel {
  readonly providerID: string
  readonly id: string
  readonly name: string
  readonly type?: string
  readonly enabled?: boolean
  readonly variants?: readonly { readonly id: string }[]
}

export function isChatCatalogModel(model: CatalogModel): boolean {
  if (model.enabled === false) return false
  if (model.type && model.type !== "chat") return false
  return Boolean(model.providerID && model.id)
}

export function getEffortsForModel(
  catalog: readonly CatalogModel[],
  ref: Pick<ModelRef, "providerID" | "id">,
): readonly (string | undefined)[] {
  const hit = catalog.find((m) => m.providerID === ref.providerID && m.id === ref.id)
  if (!hit) return FALLBACK_EFFORTS
  const ids = (hit.variants ?? []).map((v) => v.id).filter(Boolean)
  if (ids.length === 0) return [undefined]
  return [undefined, ...ids]
}

export function coerceVariantForModel(
  catalog: readonly CatalogModel[],
  ref: ModelRef,
): ModelRef {
  const efforts = getEffortsForModel(catalog, ref)
  if (ref.variant && efforts.includes(ref.variant)) {
    return ref
  }
  if (efforts.includes("high")) {
    return { providerID: ref.providerID, id: ref.id, variant: "high" }
  }
  const firstDefined = efforts.find((v) => v !== undefined)
  return firstDefined
    ? { providerID: ref.providerID, id: ref.id, variant: firstDefined }
    : { providerID: ref.providerID, id: ref.id }
}

export function getRoleQuickModels(
  catalog: readonly CatalogModel[],
  role: RoleKey,
  current: ModelRef,
  curatedModels: Readonly<Record<RoleKey, readonly string[]>> = DEFAULT_CURATED_MODELS_BY_ROLE,
): readonly CatalogModel[] {
  const chatModels = catalog.filter(isChatCatalogModel)
  const byKey = new Map<string, CatalogModel>()
  for (const m of chatModels) {
    byKey.set(formatModelKey(m), m)
  }

  const ordered: CatalogModel[] = []
  const seen = new Set<string>()
  const pushKey = (key: string) => {
    if (seen.has(key)) return
    const found = byKey.get(key)
    if (found) {
      seen.add(key)
      ordered.push(found)
    }
  }

  for (const key of curatedModels[role]) {
    pushKey(key)
  }
  const currentKey = formatModelKey(current)
  if (!seen.has(currentKey)) {
    const found = byKey.get(currentKey)
    if (found) {
      seen.add(currentKey)
      ordered.unshift(found)
    } else {
      seen.add(currentKey)
      ordered.unshift({
        providerID: current.providerID,
        id: current.id,
        name: current.id,
        variants: current.variant ? [{ id: current.variant }] : [],
      })
    }
  }

  if (ordered.length < 4) {
    for (const m of chatModels) {
      pushKey(formatModelKey(m))
      if (ordered.length >= 12) break
    }
  }

  return ordered
}

export function cycleModelForRole(
  catalog: readonly CatalogModel[],
  role: RoleKey,
  current: ModelRef,
  delta: 1 | -1,
  curatedModels?: Readonly<Record<RoleKey, readonly string[]>>,
): ModelRef {
  const list = getRoleQuickModels(catalog, role, current, curatedModels)
  if (list.length === 0) return current
  const currentKey = formatModelKey(current)
  const idx = list.findIndex((m) => formatModelKey(m) === currentKey)
  const nextIdx = idx < 0 ? 0 : (idx + delta + list.length) % list.length
  const picked = list[nextIdx]
  return coerceVariantForModel(catalog, {
    providerID: picked.providerID,
    id: picked.id,
    variant: current.variant,
  })
}

export interface CatalogAgent {
  readonly id: string
  readonly mode?: string
  readonly hidden?: boolean
}

export function getVisiblePrimaryAgents(agents: readonly CatalogAgent[]): readonly CatalogAgent[] {
  return agents.filter((a) => a.mode !== "subagent" && !a.hidden)
}

export function resolveActiveAgentId(
  agents: readonly CatalogAgent[],
  input: {
    readonly draftAgent?: string
    readonly sessionAgent?: string
    readonly fallbackAgent?: string
  },
): string | undefined {
  const nonSubagents = agents.filter((a) => a.mode !== "subagent")
  const visible = nonSubagents.filter((a) => !a.hidden)
  const wanted = input.draftAgent ?? input.sessionAgent ?? input.fallbackAgent
  const hit = wanted ? nonSubagents.find((a) => a.id === wanted) : undefined
  return hit?.id ?? visible[0]?.id
}

export function cyclePrimaryAgentId(
  agents: readonly CatalogAgent[],
  currentId: string | undefined,
  delta: 1 | -1,
): string | undefined {
  const visible = getVisiblePrimaryAgents(agents)
  if (visible.length === 0) return currentId
  const idx = currentId ? visible.findIndex((a) => a.id === currentId) : -1
  if (idx < 0) return visible[0].id
  const nextIdx = (idx + delta + visible.length) % visible.length
  return visible[nextIdx].id
}

export function cycleEffortForModel(
  catalog: readonly CatalogModel[],
  current: ModelRef,
  delta: 1 | -1,
): ModelRef {
  const efforts = getEffortsForModel(catalog, current)
  if (efforts.length <= 1) return current
  const idx = efforts.findIndex((v) => (v ?? "") === (current.variant ?? ""))
  const nextIdx = idx < 0 ? 0 : (idx + delta + efforts.length) % efforts.length
  const variant = efforts[nextIdx]
  return variant
    ? { providerID: current.providerID, id: current.id, variant }
    : { providerID: current.providerID, id: current.id }
}

export function unwrapRpcEventEnvelope<T>(payload: unknown): T | null {
  if (!payload || typeof payload !== "object") return null
  if ("data" in payload) {
    const data = (payload as { data?: unknown }).data
    return data && typeof data === "object" ? (data as T) : null
  }
  return payload as T
}

export const MAX_RETIRED_EPOCHS = 64

function recordRetiredEpoch(retiredEpochs: Set<string>, epoch: string): void {
  if (!epoch) return
  if (retiredEpochs.has(epoch)) retiredEpochs.delete(epoch)
  retiredEpochs.add(epoch)
  while (retiredEpochs.size > MAX_RETIRED_EPOCHS) {
    const oldest = retiredEpochs.values().next().value
    if (oldest === undefined) break
    retiredEpochs.delete(oldest)
  }
}

export function acceptRuntimeSnapshot(
  prev: OrchSessionRuntimeSnapshot | null | undefined,
  next: OrchSessionRuntimeSnapshot | null | undefined,
  expectedSessionID: string,
  retiredEpochs?: Set<string>,
): { readonly accepted: boolean; readonly changedEpoch: boolean } {
  if (!next || next.sessionID !== expectedSessionID) {
    return { accepted: false, changedEpoch: false }
  }
  if (retiredEpochs?.has(next.epoch)) {
    return { accepted: false, changedEpoch: false }
  }
  if (!prev || prev.sessionID !== next.sessionID) {
    return { accepted: true, changedEpoch: false }
  }
  if (prev.epoch !== next.epoch) {
    if (retiredEpochs) recordRetiredEpoch(retiredEpochs, prev.epoch)
    return { accepted: true, changedEpoch: true }
  }
  return { accepted: next.revision >= prev.revision, changedEpoch: false }
}

export function shouldAcceptRuntimeSnapshot(
  prev: OrchSessionRuntimeSnapshot | null | undefined,
  next: OrchSessionRuntimeSnapshot | null | undefined,
  expectedSessionID: string,
  retiredEpochs?: Set<string>,
): boolean {
  return acceptRuntimeSnapshot(prev, next, expectedSessionID, retiredEpochs).accepted
}
