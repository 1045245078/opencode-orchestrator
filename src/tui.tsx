/** @jsxImportSource @opentui/solid */
import { For, Show, createEffect, createMemo, createSignal, onCleanup, onMount } from "solid-js"
import { TextAttributes } from "@opentui/core"
import { Plugin, usePlugin } from "@opencode/plugin/tui"
import { syncAgentMarkdownModels } from "./agent-files.js"
import { resolveAgentMapping } from "./agent-transform.js"
import { loadUserConfig } from "./config.js"
import { OrchRpc } from "./rpc.js"
import { readState, writeState } from "./store.js"
import {
  type CatalogAgent,
  type CatalogModel,
  acceptRuntimeSnapshot,
  coerceVariantForModel,
  cycleEffortForModel,
  cycleModelForRole,
  cyclePrimaryAgentId,
  getEffortsForModel,
  isChatCatalogModel,
  resolveActiveAgentId,
  unwrapRpcEventEnvelope,
} from "./tui-helpers.js"
import {
  type ModelRef,
  type OrchMode,
  type OrchSessionRuntimeSnapshot,
  type OrchState,
  type RoleEnabled,
  type RoleKey,
  type RoleLineup,
  type ToggleableRoleKey,
  defaultState,
  detectMatchingPreset,
  formatModelKey,
  formatModelRef,
  formatStatusSummary,
  shortProviderLabel,
} from "./types.js"

const ROLES: readonly {
  readonly key: RoleKey
  readonly title: string
  readonly hint: string
  readonly toggleable: boolean
}[] = [
  { key: "planner", title: "Planner", hint: "方案", toggleable: false },
  { key: "reviewer", title: "Reviewer", hint: "审阅", toggleable: true },
  { key: "worker", title: "Worker", hint: "执行", toggleable: true },
]

type FocusSlot =
  | { readonly kind: "toggle"; readonly role: ToggleableRoleKey }
  | { readonly kind: "model"; readonly role: RoleKey }
  | { readonly kind: "effort"; readonly role: RoleKey }
  | { readonly kind: "guard" }
  | { readonly kind: "mode" }
  | { readonly kind: "bar" }

function buildSlots(enabled: RoleEnabled): readonly FocusSlot[] {
  const slots: FocusSlot[] = [
    { kind: "model", role: "planner" },
    { kind: "effort", role: "planner" },
    { kind: "toggle", role: "reviewer" },
  ]
  if (enabled.reviewer) {
    slots.push({ kind: "model", role: "reviewer" }, { kind: "effort", role: "reviewer" })
  }
  slots.push({ kind: "toggle", role: "worker" })
  if (enabled.worker) {
    slots.push({ kind: "model", role: "worker" }, { kind: "effort", role: "worker" })
  }
  slots.push({ kind: "guard" }, { kind: "mode" }, { kind: "bar" })
  return slots
}

const [serverPlannerAgent, setServerPlannerAgent] = createSignal<string | null>(null)

function getPlannerAgentId(): string {
  return serverPlannerAgent() ?? resolveAgentMapping(loadUserConfig().agentMapping).plannerAgent
}

function disposeHandle(handle: unknown): void {
  if (typeof handle === "function") {
    ;(handle as () => void)()
  } else if (handle && typeof handle === "object") {
    const obj = handle as Record<string, unknown>
    if (typeof obj.dispose === "function") {
      ;(obj.dispose as () => void)()
    } else if (typeof obj.unsubscribe === "function") {
      ;(obj.unsubscribe as () => void)()
    }
  }
}

function sameSlot(a: FocusSlot | undefined, b: FocusSlot): boolean {
  if (!a || a.kind !== b.kind) return false
  if ("role" in a && "role" in b) return a.role === b.role
  return true
}

interface OrchRpcClient {
  getState(input: Record<string, never>): Promise<OrchState>
  applyState(input: {
    sessionID?: string
    mode: OrchMode
    showBar?: boolean
    writeGuard?: boolean
    enabled: RoleEnabled
    roles: RoleLineup
  }): Promise<{
    state: OrchState
    switchedModel: boolean
    switchedAgent: string | null
    warning: string | null
  }>
  applyPreset(input: {
    sessionID?: string
    preset: string
  }): Promise<{
    state: OrchState
    switchedModel: boolean
    switchedAgent: string | null
    warning: string | null
  }>
  setBarVisible(input: { showBar: boolean }): Promise<OrchState>
  getRuntime?: (input: { sessionID: string }) => Promise<OrchSessionRuntimeSnapshot>
  resetRuntime?: (input: { sessionID: string }) => Promise<OrchSessionRuntimeSnapshot>
  getMapping?: (input: Record<string, never>) => Promise<{
    plannerAgent: string
    reviewerAgent: string
    workerAgent: string
  }>
  events?: {
    on?: (event: string, cb: (payload: unknown) => void) => unknown
  }
}

const [sharedState, setSharedState] = createSignal<OrchState>(defaultState())
const [draftAgentBySession, setDraftAgentBySession] = createSignal<Record<string, string | undefined>>({})
const [fallbackAgent, setFallbackAgent] = createSignal<string | undefined>(undefined)

function setSessionDraftAgent(sessionID: string | undefined, agentID: string | undefined) {
  if (agentID) setFallbackAgent(agentID)
  if (!sessionID) return
  setDraftAgentBySession((prev) => {
    if (prev[sessionID] === agentID) return prev
    const next = { ...prev }
    if (agentID === undefined) delete next[sessionID]
    else next[sessionID] = agentID
    return next
  })
}

function getAgentList(context: any): readonly CatalogAgent[] {
  const list = context.data?.location?.agent?.list?.()
  return Array.isArray(list) ? list : []
}

function getActiveAgentId(context: any, sessionID: string | undefined): string | undefined {
  const agents = getAgentList(context)
  const sessionAgent = sessionID ? context.data?.session?.get?.(sessionID)?.agent : undefined
  const draftAgent = sessionID ? draftAgentBySession()[sessionID] : undefined
  return resolveActiveAgentId(agents, {
    draftAgent,
    sessionAgent,
    fallbackAgent: fallbackAgent(),
  })
}

function mirrorAgentCycle(context: any, delta: 1 | -1) {
  const route = context.ui?.router?.current?.()
  const sessionID = route?.type === "session" ? route.sessionID : undefined
  const agents = getAgentList(context)
  const current = getActiveAgentId(context, sessionID)
  const next = cyclePrimaryAgentId(agents, current, delta)
  if (!next) return
  setSessionDraftAgent(sessionID, next)
}

function getRpcClient(context: any): OrchRpcClient | null {
  try {
    if (typeof context?.client?.rpc === "function") {
      return context.client.rpc(OrchRpc) as unknown as OrchRpcClient
    }
  } catch {
    // Fallback to local file below.
  }
  return null
}

async function loadMapping(context: any): Promise<string> {
  const rpc = getRpcClient(context)
  if (typeof rpc?.getMapping === "function") {
    try {
      const mapping = await rpc.getMapping({})
      if (mapping && typeof mapping.plannerAgent === "string" && mapping.plannerAgent.trim()) {
        const planner = mapping.plannerAgent.trim()
        setServerPlannerAgent(planner)
        return planner
      }
      setServerPlannerAgent(null)
    } catch {
      // Clear stale cached mapping so fallback always reflects local config.
      setServerPlannerAgent(null)
    }
  } else {
    setServerPlannerAgent(null)
  }
  return resolveAgentMapping(loadUserConfig().agentMapping).plannerAgent
}

async function loadState(context: any): Promise<OrchState> {
  const rpc = getRpcClient(context)
  if (rpc) {
    try {
      const next = await rpc.getState({})
      setSharedState(next)
      return next
    } catch {
      // Server plugin might not be loaded yet; degrade gracefully.
    }
  }
  const local = readState(undefined, { applyEnv: true })
  setSharedState(local)
  return local
}

async function applyRoleState(
  context: any,
  draft: {
    mode: OrchMode
    showBar: boolean
    writeGuard: boolean
    enabled: RoleEnabled
    roles: RoleLineup
  },
  sessionID?: string,
): Promise<{ state: OrchState; warning: string | null }> {
  const plannerAgent = getPlannerAgentId()
  const rpc = getRpcClient(context)
  if (rpc) {
    try {
      const res = await rpc.applyState({
        ...(sessionID ? { sessionID } : {}),
        mode: draft.mode,
        showBar: draft.showBar,
        writeGuard: draft.writeGuard,
        enabled: draft.enabled,
        roles: draft.roles,
      })
      setSharedState(res.state)
      if (sessionID && res.switchedAgent) {
        setSessionDraftAgent(sessionID, res.switchedAgent)
      }
      context.data.location.agent.invalidate()
      return { state: res.state, warning: res.warning }
    } catch (err) {
      const saved = writeState({
        version: 1,
        mode: draft.mode,
        showBar: draft.showBar,
        writeGuard: draft.writeGuard,
        activePreset: detectMatchingPreset(draft.roles, draft.mode, draft.enabled),
        enabled: draft.enabled,
        roles: draft.roles,
        updatedAt: new Date().toISOString(),
      })
      syncAgentMarkdownModels(saved)
      setSharedState(saved)
      if (sessionID) {
        const targetAgent = draft.mode === "orchestrator" ? plannerAgent : "build"
        setSessionDraftAgent(sessionID, targetAgent)
        if (context.client?.session?.switchAgent) {
          try {
            await context.client.session.switchAgent({ sessionID, agent: targetAgent })
          } catch {
            // Best-effort fallback.
          }
        }
        if (context.client?.session?.switchModel) {
          try {
            await context.client.session.switchModel({ sessionID, model: draft.roles.planner })
          } catch {
            // Best-effort fallback.
          }
        }
      }
      return {
        state: saved,
        warning: `已落盘但服务端 RPC 不可用（请重启/重载 OpenCode 服务）：${String(err)}`,
      }
    }
  }
  const saved = writeState({
    version: 1,
    mode: draft.mode,
    showBar: draft.showBar,
    writeGuard: draft.writeGuard,
    activePreset: detectMatchingPreset(draft.roles, draft.mode, draft.enabled),
    enabled: draft.enabled,
    roles: draft.roles,
    updatedAt: new Date().toISOString(),
  })
  syncAgentMarkdownModels(saved)
  setSharedState(saved)
  return { state: saved, warning: "已保存到本地，重启/reload OpenCode 服务端后生效" }
}

function getCatalog(context: any): readonly CatalogModel[] {
  const list = context.data?.location?.model?.list?.()
  if (!Array.isArray(list)) return []
  return list.filter(isChatCatalogModel)
}

function getTerminalWidth(context: any): number {
  const w = context?.renderer?.width ?? context?.renderer?.terminalWidth ?? process.stdout?.columns
  return typeof w === "number" && w > 0 ? w : 80
}

function truncateText(text: string, maxLen: number): string {
  if (text.length <= maxLen) return text
  return maxLen <= 1 ? text.slice(0, maxLen) : `${text.slice(0, maxLen - 1)}…`
}

function OrchDialog(props: {
  initial: OrchState
  sessionID?: string
  onClose: () => void
  onPickFullModel: (role: RoleKey, current: ModelRef, draft: OrchState) => void
}) {
  const context = usePlugin()
  const theme = () => context.theme
  const compact = () => getTerminalWidth(context) < 62
  const userConfig = loadUserConfig()
  const presets = userConfig.presets

  const [roles, setRoles] = createSignal<RoleLineup>({
    planner: { ...props.initial.roles.planner },
    reviewer: { ...props.initial.roles.reviewer },
    worker: { ...props.initial.roles.worker },
  })
  const [enabled, setEnabled] = createSignal<RoleEnabled>({ ...props.initial.enabled })
  const [mode, setMode] = createSignal<OrchMode>(props.initial.mode)
  const [showBar, setShowBar] = createSignal<boolean>(props.initial.showBar)
  const [writeGuard, setWriteGuard] = createSignal<boolean>(props.initial.writeGuard)
  const [slotIdx, setSlotIdx] = createSignal<number>(0)
  const [saving, setSaving] = createSignal<boolean>(false)

  const catalog = createMemo(() => getCatalog(context))
  const slots = createMemo(() => buildSlots(enabled()))
  const activeSlot = createMemo(() => {
    const list = slots()
    return list[Math.min(slotIdx(), list.length - 1)]
  })
  const matchedPreset = createMemo(() => detectMatchingPreset(roles(), mode(), enabled(), presets))

  const isFocused = (target: FocusSlot) => sameSlot(activeSlot(), target)

  const focusSlot = (target: FocusSlot) => {
    const idx = slots().findIndex((s) => sameSlot(s, target))
    if (idx >= 0) setSlotIdx(idx)
  }

  const updateRole = (key: RoleKey, next: ModelRef) => {
    setRoles((prev) => ({ ...prev, [key]: next }))
  }

  const toggleRole = (key: ToggleableRoleKey) => {
    setEnabled((prev) => {
      const next = { ...prev, [key]: !prev[key] }
      const nextSlots = buildSlots(next)
      const toggleIndex = nextSlots.findIndex((s) => sameSlot(s, { kind: "toggle", role: key }))
      if (toggleIndex >= 0) setSlotIdx(toggleIndex)
      return next
    })
  }

  const moveSlot = (delta: 1 | -1) => {
    const len = slots().length
    setSlotIdx((i) => (i + delta + len) % len)
  }

  const stepActive = (delta: 1 | -1) => {
    const slot = activeSlot()
    if (!slot) return
    if (slot.kind === "toggle") {
      toggleRole(slot.role)
    } else if (slot.kind === "model") {
      updateRole(
        slot.role,
        cycleModelForRole(catalog(), slot.role, roles()[slot.role], delta, userConfig.curatedModels),
      )
    } else if (slot.kind === "effort") {
      updateRole(slot.role, cycleEffortForModel(catalog(), roles()[slot.role], delta))
    } else if (slot.kind === "guard") {
      if (enabled().worker) setWriteGuard((v) => !v)
    } else if (slot.kind === "mode") {
      setMode((m) => (m === "orchestrator" ? "sync" : "orchestrator"))
    } else {
      setShowBar((v) => !v)
    }
  }

  const toggleActiveRoleOrOption = () => {
    const slot = activeSlot()
    if (!slot) return
    if (slot.kind === "toggle") {
      toggleRole(slot.role)
    } else if ((slot.kind === "model" || slot.kind === "effort") && slot.role !== "planner") {
      toggleRole(slot.role)
    } else if (slot.kind === "guard") {
      if (enabled().worker) setWriteGuard((v) => !v)
    } else if (slot.kind === "mode") {
      setMode((m) => (m === "orchestrator" ? "sync" : "orchestrator"))
    } else if (slot.kind === "bar") {
      setShowBar((v) => !v)
    }
  }

  const selectPresetByIndex = (index: number) => {
    const preset = presets[index]
    if (!preset) return
    setEnabled({ ...preset.enabled })
    setRoles({
      planner: { ...preset.roles.planner },
      reviewer: { ...preset.roles.reviewer },
      worker: { ...preset.roles.worker },
    })
    setMode(preset.mode)
  }

  const snapshotDraft = (): OrchState => ({
    version: 1,
    mode: mode(),
    showBar: showBar(),
    writeGuard: writeGuard(),
    activePreset: matchedPreset(),
    enabled: enabled(),
    roles: roles(),
    updatedAt: new Date().toISOString(),
  })

  const openSearchForActive = () => {
    const slot = activeSlot()
    const role: RoleKey =
      slot && "role" in slot
        ? slot.role
        : "planner"
    if (role !== "planner" && !enabled()[role]) {
      setEnabled((prev) => ({ ...prev, [role]: true }))
    }
    props.onPickFullModel(role, roles()[role], snapshotDraft())
  }

  const commit = async () => {
    if (saving()) return
    setSaving(true)
    try {
      const result = await applyRoleState(
        context,
        {
          mode: mode(),
          showBar: showBar(),
          writeGuard: writeGuard(),
          enabled: enabled(),
          roles: roles(),
        },
        props.sessionID,
      )
      props.onClose()
      const summary = formatStatusSummary(result.state, true)
      if (result.warning) {
        context.ui.toast.show({
          title: "Orchestrator 已保存（有提示）",
          message: `${summary}\n${result.warning}`,
          variant: "warning",
          duration: 5000,
        })
      } else {
        context.ui.toast.show({
          title:
            result.state.mode === "orchestrator"
              ? "Orchestrator 编排已开启"
              : "已退出编排（回到 build）",
          message: summary,
          variant: "success",
        })
      }
    } finally {
      setSaving(false)
    }
  }

  context.keymap.layer(() => ({
    mode: "global",
    priority: 120,
    commands: [
      { id: "orch.close.esc", bind: "escape", run: () => props.onClose() },
      { id: "orch.close.q", bind: "q", run: () => props.onClose() },
      { id: "orch.up", bind: "up,k", run: () => moveSlot(-1) },
      { id: "orch.down", bind: "down,j", run: () => moveSlot(1) },
      { id: "orch.tab", bind: "tab", run: () => moveSlot(1) },
      { id: "orch.prev", bind: "left,h", run: () => stepActive(-1) },
      { id: "orch.next", bind: "right,l", run: () => stepActive(1) },
      { id: "orch.toggle", bind: "space", run: () => toggleActiveRoleOrOption() },
      { id: "orch.search", bind: "s,/", run: () => openSearchForActive() },
      { id: "orch.preset.1", bind: "1", run: () => selectPresetByIndex(0) },
      { id: "orch.preset.2", bind: "2", run: () => selectPresetByIndex(1) },
      { id: "orch.preset.3", bind: "3", run: () => selectPresetByIndex(2) },
      { id: "orch.guard", bind: "g", run: () => { if (enabled().worker) setWriteGuard((v) => !v) } },
      { id: "orch.bar", bind: "b", run: () => setShowBar((v) => !v) },
      { id: "orch.apply", bind: "enter", run: () => void commit() },
    ],
  }))

  const effortLabel = (v: string | undefined) => v ?? "default"

  return (
    <box flexDirection="column" paddingLeft={2} paddingRight={2} paddingTop={1} paddingBottom={1}>
      <box flexDirection="row" justifyContent="space-between" paddingBottom={1}>
        <text fg={theme().text.base} attributes={TextAttributes.BOLD}>
          Orchestrator
        </text>
        <text fg={theme().text.muted}>
          {matchedPreset() ? `[${matchedPreset()}]` : "[自定义]"}
        </text>
      </box>

      <For each={ROLES}>
        {(role) => {
          const isOn = () => (role.key === "planner" ? true : enabled()[role.key])
          const toggleFocused = () =>
            role.key !== "planner" && isFocused({ kind: "toggle", role: role.key })
          const modelFocused = () => isFocused({ kind: "model", role: role.key })
          const effortFocused = () => isFocused({ kind: "effort", role: role.key })
          const roleFocused = () => toggleFocused() || modelFocused() || effortFocused()
          const ref = () => roles()[role.key]
          const efforts = createMemo(() => getEffortsForModel(catalog(), ref()))
          const maxModelChars = () => (compact() ? 22 : 34)

          return (
            <box flexDirection="column" paddingBottom={1}>
              <box
                flexDirection="row"
                onMouseUp={() => {
                  if (role.key !== "planner") {
                    toggleRole(role.key)
                  }
                }}
              >
                <text
                  flexShrink={0}
                  fg={
                    roleFocused()
                      ? theme().hue.accent[200]
                      : isOn()
                        ? theme().text.base
                        : theme().text.muted
                  }
                  attributes={roleFocused() ? TextAttributes.BOLD : undefined}
                >
                  {`${toggleFocused() || (!role.toggleable && roleFocused()) ? "▸" : " "} ${role.title} · ${role.hint} `}
                </text>
                <Show when={role.toggleable}>
                  <text
                    flexShrink={0}
                    fg={
                      isOn()
                        ? theme().text.feedback.success.base
                        : theme().text.muted
                    }
                    attributes={toggleFocused() ? TextAttributes.BOLD : undefined}
                  >
                    {toggleFocused()
                      ? isOn()
                        ? "‹ ● 开 ›"
                        : "‹ ○ 关 ›"
                      : isOn()
                        ? "[● 开]"
                        : "[○ 关]"}
                  </text>
                </Show>
              </box>

              <Show when={isOn()}>
                <box
                  flexDirection="row"
                  onMouseUp={() => {
                    focusSlot({ kind: "model", role: role.key })
                    props.onPickFullModel(role.key, ref(), snapshotDraft())
                  }}
                >
                  <text
                    flexShrink={0}
                    fg={modelFocused() ? theme().hue.accent[200] : theme().text.muted}
                  >
                    {modelFocused() ? "  ▸ Model  " : "    Model  "}
                  </text>
                  <text
                    flexShrink={0}
                    fg={modelFocused() ? theme().hue.accent[200] : theme().text.base}
                    attributes={modelFocused() ? TextAttributes.BOLD : undefined}
                  >
                    {modelFocused()
                      ? `‹ ${truncateText(ref().id, maxModelChars())} ›`
                      : truncateText(ref().id, maxModelChars())}
                  </text>
                  <text flexShrink={0} fg={theme().text.muted}>
                    {` (${shortProviderLabel(ref().providerID)})`}
                  </text>
                </box>

                <box
                  flexDirection="row"
                  onMouseUp={() => {
                    focusSlot({ kind: "effort", role: role.key })
                    updateRole(role.key, cycleEffortForModel(catalog(), ref(), 1))
                  }}
                >
                  <text
                    flexShrink={0}
                    fg={effortFocused() ? theme().hue.accent[200] : theme().text.muted}
                  >
                    {effortFocused() ? "  ▸ Effort " : "    Effort "}
                  </text>
                  <Show
                    when={!compact() && efforts().length <= 6}
                    fallback={
                      <text
                        flexShrink={0}
                        fg={effortFocused() ? theme().hue.accent[200] : theme().text.base}
                        attributes={effortFocused() ? TextAttributes.BOLD : undefined}
                      >
                        {effortFocused()
                          ? `‹ ${effortLabel(ref().variant)} ›`
                          : effortLabel(ref().variant)}
                      </text>
                    }
                  >
                    <box flexDirection="row" gap={1}>
                      <For each={efforts()}>
                        {(eff) => {
                          const active = () => (eff ?? "") === (ref().variant ?? "")
                          return (
                            <text
                              fg={
                                active()
                                  ? effortFocused()
                                    ? theme().hue.accent[200]
                                    : theme().text.base
                                  : theme().text.muted
                              }
                              attributes={active() ? TextAttributes.BOLD : undefined}
                              onMouseUp={() => {
                                focusSlot({ kind: "effort", role: role.key })
                                updateRole(
                                  role.key,
                                  eff
                                    ? { providerID: ref().providerID, id: ref().id, variant: eff }
                                    : { providerID: ref().providerID, id: ref().id },
                                )
                              }}
                            >
                              {active() ? `[${effortLabel(eff)}]` : effortLabel(eff)}
                            </text>
                          )
                        }}
                      </For>
                    </box>
                  </Show>
                </box>
              </Show>
            </box>
          )
        }}
      </For>

      <box flexDirection="column" paddingBottom={1}>
        <box
          flexDirection="row"
          onMouseUp={() => {
            focusSlot({ kind: "guard" })
            if (enabled().worker) setWriteGuard((v) => !v)
          }}
        >
          <text
            flexShrink={0}
            fg={isFocused({ kind: "guard" }) ? theme().hue.accent[200] : theme().text.muted}
          >
            {isFocused({ kind: "guard" }) ? "▸ 编辑保护 " : "  编辑保护 "}
          </text>
          <Show
            when={enabled().worker}
            fallback={
              <text flexShrink={0} fg={theme().text.muted}>
                自动停用 (Worker已关)
              </text>
            }
          >
            <text
              flexShrink={0}
              fg={
                writeGuard()
                  ? theme().text.feedback.success.base
                  : theme().text.muted
              }
              attributes={isFocused({ kind: "guard" }) ? TextAttributes.BOLD : undefined}
            >
              {isFocused({ kind: "guard" })
                ? writeGuard()
                  ? "‹ ● 开 ›"
                  : "‹ ○ 关 ›"
                : writeGuard()
                  ? "[● 开]"
                  : "[○ 关]"}
            </text>
          </Show>
        </box>

        <box
          flexDirection="row"
          onMouseUp={() => {
            focusSlot({ kind: "mode" })
            setMode((m) => (m === "orchestrator" ? "sync" : "orchestrator"))
          }}
        >
          <text
            flexShrink={0}
            fg={isFocused({ kind: "mode" }) ? theme().hue.accent[200] : theme().text.muted}
          >
            {isFocused({ kind: "mode" }) ? "▸ Mode   " : "  Mode   "}
          </text>
          <text
            flexShrink={0}
            fg={
              mode() === "orchestrator"
                ? theme().text.feedback.success.base
                : theme().text.feedback.warning.base
            }
            attributes={isFocused({ kind: "mode" }) ? TextAttributes.BOLD : undefined}
          >
            {mode() === "orchestrator"
              ? isFocused({ kind: "mode" })
                ? "‹ ● 进入编排主控 ›"
                : "● 进入编排主控 (显示顶栏)"
              : isFocused({ kind: "mode" })
                ? "‹ ○ 退出编排 ›"
                : "○ 退出编排 (回 build，隐藏顶栏)"}
          </text>
        </box>

        <box
          flexDirection="row"
          onMouseUp={() => {
            focusSlot({ kind: "bar" })
            setShowBar((v) => !v)
          }}
        >
          <text
            flexShrink={0}
            fg={isFocused({ kind: "bar" }) ? theme().hue.accent[200] : theme().text.muted}
          >
            {isFocused({ kind: "bar" }) ? "▸ 顶栏   " : "  顶栏   "}
          </text>
          <text
            flexShrink={0}
            fg={isFocused({ kind: "bar" }) ? theme().hue.accent[200] : theme().text.base}
            attributes={isFocused({ kind: "bar" }) ? TextAttributes.BOLD : undefined}
          >
            {isFocused({ kind: "bar" })
              ? showBar()
                ? "‹ 编排时显示 ›"
                : "‹ 始终隐藏 ›"
              : showBar()
                ? "编排时显示"
                : "始终隐藏"}
          </text>
        </box>
      </box>

      <box flexDirection="column" paddingBottom={1}>
        <text fg={theme().text.muted}>预设（按 1 / 2 / 3 快切）</text>
        <For each={presets}>
          {(preset, idx) => (
            <text
              fg={matchedPreset() === preset.id ? theme().hue.accent[200] : theme().text.muted}
              attributes={matchedPreset() === preset.id ? TextAttributes.BOLD : undefined}
              onMouseUp={() => selectPresetByIndex(idx())}
            >
              {`  [${idx() + 1}] ${preset.shortLabel}`}
            </text>
          )}
        </For>
      </box>

      <box flexDirection="column">
        <text fg={theme().hue.accent[200]} onMouseUp={() => void commit()}>
          {saving() ? "正在应用…" : "Enter 应用 · Space/g 开关 · / 搜全量 · Esc 取消"}
        </text>
        <text fg={theme().text.muted}>↑↓/Tab 移动 · ←→ 切换开关/模型/effort</text>
      </box>
    </box>
  )
}

function openOrchFlow(context: any, overrideDraft?: OrchState) {
  const route = context.ui.router.current()
  const sessionID = route?.type === "session" ? route.sessionID : undefined

  const launchDialog = (initial: OrchState) => {
    const narrow = getTerminalWidth(context) < 62
    context.ui.dialog.set({ size: narrow ? "medium" : "large", centered: true })
    context.ui.dialog.show(() => (
      <OrchDialog
        initial={initial}
        sessionID={sessionID}
        onClose={() => context.ui.dialog.clear()}
        onPickFullModel={async (role, current, draft) => {
          context.ui.dialog.clear()
          const catalog = getCatalog(context)
          const options = catalog.map((m) => ({
            title: `${m.providerID}/${m.id}`,
            description: m.name !== m.id ? m.name : undefined,
            category: m.providerID,
            footer:
              m.variants && m.variants.length > 0
                ? m.variants.map((v) => v.id).join(" · ")
                : "default",
            value: `${m.providerID}/${m.id}`,
          }))
          const pickedKey = await context.ui.dialog.select<string>({
            title: `选择 ${role} 模型（${options.length}）`,
            placeholder: "输入 provider 或模型关键词筛选 …",
            current: formatModelKey(current),
            options,
          })
          if (pickedKey) {
            const slash = pickedKey.indexOf("/")
            const nextRef = coerceVariantForModel(catalog, {
              providerID: pickedKey.slice(0, slash),
              id: pickedKey.slice(slash + 1),
              variant: current.variant,
            })
            const nextRoles: RoleLineup = {
              ...draft.roles,
              [role]: nextRef,
            }
            const nextEnabled: RoleEnabled =
              role === "planner" ? draft.enabled : { ...draft.enabled, [role]: true }
            launchDialog({
              ...draft,
              enabled: nextEnabled,
              roles: nextRoles,
              activePreset: detectMatchingPreset(nextRoles, draft.mode, nextEnabled),
            })
          } else {
            launchDialog(draft)
          }
        }}
      />
    ))
  }

  if (overrideDraft) {
    launchDialog(overrideDraft)
    return
  }

  void loadState(context).then((st) => {
    launchDialog({
      ...st,
      mode: "orchestrator",
    })
  })
}

function isSessionInOrch(context: any, sessionID: string): boolean {
  return getActiveAgentId(context, sessionID) === getPlannerAgentId()
}

function OrchStatusBar(props: { sessionID: string }) {
  const context = usePlugin()
  const theme = () => context.theme
  const state = () => sharedState()
  const narrow = () => getTerminalWidth(context) < 68
  const active = createMemo(() => isSessionInOrch(context, props.sessionID))
  const [runtime, setRuntime] = createSignal<OrchSessionRuntimeSnapshot | null>(null)

  onMount(() => {
    void loadMapping(context)
    void loadState(context)
  })

  createEffect(() => {
    const isActive = active()
    const sid = props.sessionID
    if (!isActive || !sid) return

    setRuntime((prev) => (prev && prev.sessionID === sid ? prev : null))

    const rpc = getRpcClient(context)
    const retiredEpochs = new Set<string>()
    let alive = true
    let fetchGen = 0
    let pollTimer: ReturnType<typeof setInterval> | null = null
    let unsubHandle: unknown = null
    let subscribed = false

    const applyRuntime = (
      next: OrchSessionRuntimeSnapshot | null | undefined,
      fromPush: boolean,
    ) => {
      let accepted = false
      setRuntime((prev) => {
        const decision = acceptRuntimeSnapshot(prev, next, sid, retiredEpochs)
        if (!decision.accepted) return prev
        accepted = true
        return next!
      })
      // Invalidate any in-flight getRuntime whenever a push is accepted (including initial prev === null).
      if (fromPush && accepted) {
        fetchGen += 1
      }
    }

    const fetchRuntime = async () => {
      if (!rpc?.getRuntime) return
      const gen = ++fetchGen
      try {
        const snap = await rpc.getRuntime({ sessionID: sid })
        if (!alive || gen !== fetchGen || !active() || props.sessionID !== sid) return
        applyRuntime(snap, false)
      } catch {
        // Ignore transient RPC errors.
      }
    }

    void fetchRuntime()

    if (typeof rpc?.events?.on === "function") {
      try {
        unsubHandle = rpc.events.on("runtimeChanged", (envelope) => {
          if (!alive || props.sessionID !== sid) return
          const snap = unwrapRpcEventEnvelope<OrchSessionRuntimeSnapshot>(envelope)
          applyRuntime(snap, true)
        })
        subscribed = true
      } catch {
        unsubHandle = null
        subscribed = false
      }
    }

    // Even when events.on succeeds, keep a low-frequency 30s reconciliation timer in case the stream drops silently.
    if (typeof rpc?.getRuntime === "function") {
      const intervalMs = subscribed ? 30_000 : 3_000
      pollTimer = setInterval(() => {
        if (alive) void fetchRuntime()
      }, intervalMs)
    }

    onCleanup(() => {
      alive = false
      if (pollTimer !== null) clearInterval(pollTimer)
      disposeHandle(unsubHandle)
    })
  })

  const currentRuntime = createMemo(() => {
    const r = runtime()
    return r && r.sessionID === props.sessionID ? r : null
  })

  const dotColor = createMemo(() => {
    const phase = currentRuntime()?.phase
    if (phase === "replanning") {
      return theme().text.feedback.error?.base ?? theme().text.feedback.warning.base
    }
    if (phase === "reviewing") return theme().hue.accent[200]
    if (phase === "working") return theme().text.feedback.warning.base
    return theme().text.feedback.success.base
  })

  const lineText = createMemo(() => formatStatusSummary(state(), narrow(), currentRuntime()))

  return (
    <Show when={state().showBar && active()}>
      <box
        flexDirection="row"
        paddingLeft={1}
        paddingRight={1}
        onMouseUp={() => openOrchFlow(context)}
      >
        <text flexShrink={0} fg={dotColor()}>
          {"● Orch "}
        </text>
        <text flexShrink={0} fg={theme().text.muted}>{lineText()}</text>
      </box>
    </Show>
  )
}

export default Plugin.define({
  id: "local.opencode-orchestrator",
  setup(context) {
    const mappingReady = loadMapping(context)
    void loadState(context)

    // Keep client-local draft agent in sync with server session events.
    const cleanups: Array<() => void> = []
    if (typeof context.data?.on === "function") {
      const unsubSelected = context.data.on("session.agent.selected", (event: any) => {
        const sid = event?.data?.sessionID
        const agent = event?.data?.agent
        if (typeof sid === "string" && typeof agent === "string") {
          setFallbackAgent(agent)
          setSessionDraftAgent(sid, undefined)
        }
      })
      const unsubDeleted = context.data.on("session.deleted", (event: any) => {
        const sid = event?.data?.sessionID
        if (typeof sid === "string") setSessionDraftAgent(sid, undefined)
      })
      if (typeof unsubSelected === "function") cleanups.push(unsubSelected)
      if (typeof unsubDeleted === "function") cleanups.push(unsubDeleted)
    }

    // Pass-through observer for Shift+Tab (`agent.cycle`).
    // OpenCode's Shift+Tab only updates client-local draftBySession until the next send,
    // so we mirror the exact primary-agent cycle and return false to let host run normally.
    context.keymap.layer(() => ({
      priority: 50,
      commands: [
        {
          id: "orchestrator.observe-agent-cycle",
          bind: "shift+tab",
          run: () => {
            mirrorAgentCycle(context, 1)
            return false
          },
        },
      ],
    }))

    let pendingAutoEnter = process.env.OPENCODE_ORCH_START_ORCH === "1"
    createEffect(() => {
      if (!pendingAutoEnter) return
      const route = context.ui.router.current()
      if (route?.type !== "session") return
      const session = context.data?.session?.get?.(route.sessionID)
      if (!session) return
      pendingAutoEnter = false
      void Promise.all([mappingReady, loadState(context)]).then(([plannerAgent, st]) => {
        if (session.agent === plannerAgent) return
        return applyRoleState(
          context,
          {
            mode: "orchestrator",
            showBar: st.showBar,
            writeGuard: st.writeGuard,
            enabled: st.enabled,
            roles: st.roles,
          },
          route.sessionID,
        )
      })
    })

    context.ui.slot({
      prepend: "session.composer.top",
      render: (input) => <OrchStatusBar sessionID={input.sessionID} />,
    })

    context.keymap.layer(() => ({
      mode: "global",
      commands: [
        {
          id: "orchestrator.open",
          title: "Orchestrator: 配置角色开关、模型与 effort (/orch)",
          group: "Orchestrator",
          palette: true,
          slash: {
            name: "orch",
            aliases: ["orchestrator", "orchester"],
            arguments: true,
          },
          run: async (input?: string) => {
            const arg = (input ?? "").trim()
            if (arg) {
              const route = context.ui.router.current()
              const sessionID = route?.type === "session" ? route.sessionID : undefined
              const rpc = getRpcClient(context)
              if (rpc) {
                try {
                  const res = await rpc.applyPreset({
                    ...(sessionID ? { sessionID } : {}),
                    preset: arg,
                  })
                  setSharedState(res.state)
                  context.data.location.agent.invalidate()
                  context.ui.toast.show({
                    title: `已切预设: ${res.state.activePreset ?? arg}`,
                    message: `${formatModelRef(res.state.roles.planner)} | ${formatModelRef(res.state.roles.reviewer)} | ${formatModelRef(res.state.roles.worker)}`,
                    variant: "success",
                  })
                  return
                } catch {
                  // Open dialog if preset name did not match.
                }
              }
            }
            openOrchFlow(context)
          },
        },
        {
          id: "orchestrator.toggle-bar",
          title: "Orchestrator: 切换编排状态条 (/orch-bar)",
          group: "Orchestrator",
          palette: true,
          slash: { name: "orch-bar" },
          run: async () => {
            const nextVisible = !sharedState().showBar
            const rpc = getRpcClient(context)
            if (rpc) {
              try {
                const updated = await rpc.setBarVisible({ showBar: nextVisible })
                setSharedState(updated)
                return
              } catch {
                // Fallback to local state file.
              }
            }
            const saved = writeState({ ...sharedState(), showBar: nextVisible })
            setSharedState(saved)
          },
        },
      ],
    }))

    return () => {
      for (const fn of cleanups) fn()
    }
  },
})
