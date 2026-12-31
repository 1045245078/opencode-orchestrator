#!/usr/bin/env bun
import { spawnSync } from "node:child_process"
import readline from "node:readline/promises"
import { stdin as input, stdout as output } from "node:process"
import { resolveAgentsDir, syncAgentMarkdownModels } from "../src/agent-files.js"
import { loadUserConfig, resolveUserConfigPath } from "../src/config.js"
import { readState, resolveStatePath, stateFromPreset, writeState } from "../src/store.js"
import {
  type OrchMode,
  type OrchPreset,
  type OrchState,
  detectMatchingPreset,
  formatModelRef,
  parseModelSpec,
} from "../src/types.js"

export interface ParsedCliArgs {
  preset?: string
  planner?: string
  reviewer?: string
  worker?: string
  reviewerEnabled?: boolean
  workerEnabled?: boolean
  writeGuard?: boolean
  mode?: OrchMode
  pick: boolean
  status: boolean
  listPresets: boolean
  dryRun: boolean
  noReload: boolean
  help: boolean
  passThrough: string[]
}

function isOff(value: string): boolean {
  const v = value.trim().toLowerCase()
  return v === "off" || v === "false" || v === "0" || v === "none"
}

function isOn(value: string): boolean {
  const v = value.trim().toLowerCase()
  return v === "on" || v === "true" || v === "1"
}

export function parseCliArgs(argv: readonly string[]): ParsedCliArgs {
  const result: ParsedCliArgs = {
    pick: false,
    status: false,
    listPresets: false,
    dryRun: false,
    noReload: false,
    help: false,
    passThrough: [],
  }

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === "--") {
      result.passThrough.push(...argv.slice(i + 1))
      break
    }
    const nextValue = () => {
      const val = argv[i + 1]
      if (!val || val.startsWith("--")) {
        throw new Error(`Missing value for ${arg}`)
      }
      i += 1
      return val
    }

    switch (arg) {
      case "--preset":
      case "-P":
        result.preset = nextValue()
        break
      case "--plan":
      case "--planner":
        result.planner = nextValue()
        break
      case "--rev":
      case "--reviewer": {
        const val = nextValue()
        if (isOff(val)) {
          result.reviewerEnabled = false
        } else if (isOn(val)) {
          result.reviewerEnabled = true
        } else {
          result.reviewer = val
          result.reviewerEnabled = true
        }
        break
      }
      case "--no-rev":
      case "--no-reviewer":
        result.reviewerEnabled = false
        break
      case "--work":
      case "--worker": {
        const val = nextValue()
        if (isOff(val)) {
          result.workerEnabled = false
        } else if (isOn(val)) {
          result.workerEnabled = true
        } else {
          result.worker = val
          result.workerEnabled = true
        }
        break
      }
      case "--no-work":
      case "--no-worker":
        result.workerEnabled = false
        break
      case "--guard":
        result.writeGuard = true
        break
      case "--no-guard":
        result.writeGuard = false
        break
      case "--mode": {
        const val = nextValue()
        if (val !== "orchestrator" && val !== "sync") {
          throw new Error(`Invalid --mode "${val}". Expected "orchestrator" or "sync".`)
        }
        result.mode = val
        break
      }
      case "--pick":
        result.pick = true
        break
      case "--status":
        result.status = true
        break
      case "--list-presets":
        result.listPresets = true
        break
      case "--dry-run":
        result.dryRun = true
        break
      case "--no-reload":
        result.noReload = true
        break
      case "--help":
      case "-h":
        result.help = true
        break
      default:
        result.passThrough.push(arg)
        break
    }
  }

  return result
}

export function applyCliUpdates(
  base: OrchState,
  parsed: ParsedCliArgs,
  configOverride?: {
    readonly presets?: readonly OrchPreset[]
    readonly aliases?: Readonly<Record<string, string>>
  },
): OrchState {
  const needLoad = !configOverride?.presets || !configOverride?.aliases
  const cfg = needLoad ? loadUserConfig() : null
  const presets = configOverride?.presets ?? cfg!.presets
  const aliases = configOverride?.aliases ?? cfg!.aliases
  const state = parsed.preset ? stateFromPreset(parsed.preset, base, presets) : { ...base }
  const roles = { ...state.roles }
  const enabled = { ...state.enabled }

  if (parsed.planner) roles.planner = parseModelSpec(parsed.planner, "high", aliases)
  if (parsed.reviewer) roles.reviewer = parseModelSpec(parsed.reviewer, "high", aliases)
  if (parsed.worker) roles.worker = parseModelSpec(parsed.worker, "high", aliases)
  if (parsed.reviewerEnabled !== undefined) enabled.reviewer = parsed.reviewerEnabled
  if (parsed.workerEnabled !== undefined) enabled.worker = parsed.workerEnabled

  const mode: OrchMode = parsed.mode ?? state.mode
  const writeGuard = parsed.writeGuard ?? state.writeGuard
  return {
    ...state,
    mode,
    writeGuard,
    enabled,
    roles,
    activePreset: detectMatchingPreset(roles, mode, enabled, presets),
  }
}

function printHelp(aliases: Readonly<Record<string, string>>): void {
  console.log(`oc-orch — OpenCode 3-role Orchestrator launcher

Usage:
  oc-orch [options] [-- <opencode args>]

Options:
  --pick                      Interactive startup picker (preset / toggles / models / effort)
  --preset, -P <1..N|id>      Apply a preset (see --list-presets)
  --plan, --planner <spec>    Planner model, e.g. opus#high or provider/model#effort
  --rev, --reviewer <spec>    Reviewer model, or "off" / "on"
  --no-rev, --no-reviewer     Disable Reviewer role (2-role Planner + Worker)
  --work, --worker <spec>     Worker model, or "off" / "on"
  --no-work, --no-worker      Disable Worker role (2-role Planner + Reviewer)
  --guard                     Enable Direct Edit Guard when Worker is ON
  --no-guard                  Disable Direct Edit Guard (allow Planner direct edits)
  --mode <orchestrator|sync>  Launch in orchestrator mode or sync-only mode
  --status                    Show current orchestrator lineup and exit
  --list-presets              List available presets and aliases
  --dry-run                   Update state and print without launching opencode
  --no-reload                 Skip calling \`opencode reload\`

Config file:
  ${resolveUserConfigPath()}

Active aliases:
  ${Object.entries(aliases)
    .map(([k, v]) => `${k} -> ${v}`)
    .join("\n  ")}

Examples:
  oc-orch --pick
  oc-orch --preset 1
  oc-orch --plan opus#high --no-rev --work sonnet#medium -- .
`)
}

function printState(state: OrchState, statePath: string): void {
  console.log(`状态文件: ${statePath}`)
  console.log(`模式    : ${state.mode}${state.activePreset ? ` (预设: ${state.activePreset})` : ""}`)
  console.log(`Planner : [开] ${formatModelRef(state.roles.planner)}`)
  console.log(
    `Reviewer: [${state.enabled.reviewer ? "开" : "关"}] ${formatModelRef(state.roles.reviewer)}`,
  )
  console.log(
    `Worker  : [${state.enabled.worker ? "开" : "关"}] ${formatModelRef(state.roles.worker)}`,
  )
  console.log(
    `编辑保护: ${state.enabled.worker ? (state.writeGuard ? "开" : "关") : "自动停用 (Worker已关)"}`,
  )
}

async function runInteractivePick(
  current: OrchState,
  presets: readonly OrchPreset[],
  aliases: Readonly<Record<string, string>>,
): Promise<OrchState> {
  const rl = readline.createInterface({ input, output })
  try {
    console.log("\n=== OpenCode Orchestrator Startup Picker ===")
    presets.forEach((p, idx) => {
      const mark = current.activePreset === p.id ? "*" : " "
      console.log(
        `  [${idx + 1}]${mark} ${p.label}  (Plan=${formatModelRef(p.roles.planner)}, Rev=${p.enabled.reviewer ? formatModelRef(p.roles.reviewer) : "OFF"}, Work=${p.enabled.worker ? formatModelRef(p.roles.worker) : "OFF"})`,
      )
    })
    console.log(
      `  [0]  Keep current (Plan=${formatModelRef(current.roles.planner)}, Rev=${current.enabled.reviewer ? formatModelRef(current.roles.reviewer) : "OFF"}, Work=${current.enabled.worker ? formatModelRef(current.roles.worker) : "OFF"})`,
    )
    console.log("  [c]  Custom roles, models, and effort (enter 'off' to disable a role)")

    const choice = (await rl.question(`\nSelect [0-${presets.length} / c, default 0]: `))
      .trim()
      .toLowerCase()
    if (!choice || choice === "0") return { ...current, mode: "orchestrator" }
    if (choice === "c") {
      const pRaw = (
        await rl.question(`Planner  [${formatModelRef(current.roles.planner)}]: `)
      ).trim()
      const rRaw = (
        await rl.question(
          `Reviewer (${current.enabled.reviewer ? "ON" : "OFF"}, type off to disable) [${formatModelRef(current.roles.reviewer)}]: `,
        )
      ).trim()
      const wRaw = (
        await rl.question(
          `Worker   (${current.enabled.worker ? "ON" : "OFF"}, type off to disable) [${formatModelRef(current.roles.worker)}]: `,
        )
      ).trim()

      const enabled = { ...current.enabled }
      const roles = { ...current.roles }
      if (pRaw) roles.planner = parseModelSpec(pRaw, "high", aliases)
      if (rRaw) {
        if (isOff(rRaw)) enabled.reviewer = false
        else if (isOn(rRaw)) enabled.reviewer = true
        else {
          enabled.reviewer = true
          roles.reviewer = parseModelSpec(rRaw, "high", aliases)
        }
      }
      if (wRaw) {
        if (isOff(wRaw)) enabled.worker = false
        else if (isOn(wRaw)) enabled.worker = true
        else {
          enabled.worker = true
          roles.worker = parseModelSpec(wRaw, "high", aliases)
        }
      }
      return {
        ...current,
        mode: "orchestrator",
        enabled,
        roles,
        activePreset: detectMatchingPreset(roles, "orchestrator", enabled, presets),
      }
    }
    return stateFromPreset(choice, current, presets)
  } finally {
    rl.close()
  }
}

async function main(): Promise<void> {
  const parsed = parseCliArgs(process.argv.slice(2))
  const cfg = loadUserConfig()
  const statePath = resolveStatePath()

  if (parsed.help) {
    printHelp(cfg.aliases)
    return
  }

  if (parsed.listPresets) {
    console.log("Presets:")
    cfg.presets.forEach((p, idx) => {
      console.log(`  [${idx + 1}] ${p.id} — ${p.label}`)
      console.log(
        `      Plan: ${formatModelRef(p.roles.planner)} | Rev: ${p.enabled.reviewer ? formatModelRef(p.roles.reviewer) : "OFF"} | Work: ${p.enabled.worker ? formatModelRef(p.roles.worker) : "OFF"}`,
      )
    })
    return
  }

  let state = readState(statePath, { applyEnv: true, presets: cfg.presets })
  if (parsed.status) {
    printState(state, statePath)
    return
  }

  const hasExplicitChanges = Boolean(
    parsed.preset ||
      parsed.planner ||
      parsed.reviewer ||
      parsed.worker ||
      parsed.reviewerEnabled !== undefined ||
      parsed.workerEnabled !== undefined ||
      parsed.writeGuard !== undefined ||
      parsed.mode,
  )
  if (hasExplicitChanges) {
    state = applyCliUpdates(state, parsed, { presets: cfg.presets, aliases: cfg.aliases })
  }
  if (parsed.pick) {
    state = await runInteractivePick(state, cfg.presets, cfg.aliases)
  }

  if (hasExplicitChanges || parsed.pick) {
    state = writeState(state, statePath, cfg.presets)
    syncAgentMarkdownModels(state, resolveAgentsDir(), cfg.agentMapping)
    if (!parsed.noReload) {
      spawnSync("opencode", ["reload"], { stdio: "ignore", timeout: 5000 })
    }
  }

  if (parsed.dryRun) {
    printState(state, statePath)
    return
  }

  const child = spawnSync("opencode", parsed.passThrough, {
    stdio: "inherit",
    env: {
      ...process.env,
      OPENCODE_ORCH_STATE_PATH: statePath,
      OPENCODE_ORCH_START_ORCH: state.mode === "orchestrator" ? "1" : "0",
      OPENCODE_ORCH_DEFAULT_AGENT: state.mode === "orchestrator" ? "1" : "0",
    },
  })
  process.exit(child.status ?? 0)
}

if (import.meta.main) {
  main().catch((err) => {
    console.error(`[oc-orch] ${err instanceof Error ? err.message : String(err)}`)
    process.exit(1)
  })
}
