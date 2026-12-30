import { describe, expect, test } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { applyCliUpdates, parseCliArgs } from "../bin/oc-orch.ts"
import { patchFrontmatterModel, syncAgentMarkdownModels } from "../src/agent-files.js"
import {
  type AgentEditorLike,
  type AgentLike,
  applyAgentTransform,
  mergeLineupInstructions,
} from "../src/agent-transform.js"
import { loadUserConfig } from "../src/config.js"
import { applyEnvOverrides, readState, stateFromPreset, writeState } from "../src/store.js"
import {
  type CatalogAgent,
  type CatalogModel,
  coerceVariantForModel,
  cycleEffortForModel,
  cycleModelForRole,
  cyclePrimaryAgentId,
  getRoleQuickModels,
  resolveActiveAgentId,
} from "../src/tui-helpers.js"
import {
  DEFAULT_MODEL_ALIASES,
  DEFAULT_PRESETS,
  buildOrchestratorInstructions,
  defaultState,
  findPreset,
  formatModelRef,
  formatStatusSummary,
  parseModelSpec,
  shortModelLabel,
  shortProviderLabel,
  tinyModelLabel,
} from "../src/types.js"

describe("types & parsing", () => {
  test("parses aliases with and without effort", () => {
    expect(parseModelSpec("opus#high")).toEqual({
      providerID: "anthropic",
      id: "claude-opus-4-5",
      variant: "high",
    })
    expect(parseModelSpec("gpt5#xhigh")).toEqual({
      providerID: "openai",
      id: "gpt-5",
      variant: "xhigh",
    })
    expect(parseModelSpec("sonnet", "medium")).toEqual({
      providerID: "anthropic",
      id: "claude-sonnet-4-5",
      variant: "medium",
    })
    expect(parseModelSpec("google/gemini-2.5-flash#low")).toEqual({
      providerID: "google",
      id: "gemini-2.5-flash",
      variant: "low",
    })
  })

  test("rejects malformed specs", () => {
    expect(() => parseModelSpec("")).toThrow()
    expect(() => parseModelSpec("unknown-alias")).toThrow()
    expect(() => parseModelSpec("/missing-provider")).toThrow()
  })

  test("finds presets by index or id", () => {
    expect(findPreset("1")?.id).toBe(DEFAULT_PRESETS[0].id)
    expect(findPreset("2")?.id).toBe("gemini-gpt5-flash")
    expect(findPreset("opus-sonnet-dual")?.id).toBe("opus-sonnet-dual")
    expect(findPreset("nope")).toBeUndefined()
  })

  test("formats short and tiny labels cleanly", () => {
    expect(
      shortModelLabel({
        providerID: "anthropic",
        id: "claude-opus-4-5",
        variant: "high",
      }),
    ).toBe("opus-4-5#high")
    expect(
      tinyModelLabel({
        providerID: "openai",
        id: "gpt-5",
        variant: "xhigh",
      }),
    ).toBe("gpt-5#xh")
    expect(
      tinyModelLabel({
        providerID: "google",
        id: "gemini-2.5-flash",
        variant: "medium",
      }),
    ).toBe("flash#m")
    expect(shortProviderLabel("antigravity-acp")).toBe("acp")
  })
})

describe("external user config loading", () => {
  test("loads custom presets, aliases, and paths from orchestrator.json", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "orch-cfg-"))
    const cfgPath = path.join(tmpDir, "orchestrator.json")
    try {
      fs.writeFileSync(
        cfgPath,
        JSON.stringify({
          statePath: path.join(tmpDir, "custom-state.json"),
          aliases: { fast: "acme/fast-model" },
          presets: [
            {
              id: "custom-1",
              label: "Custom Trio",
              shortLabel: "Custom",
              mode: "orchestrator",
              enabled: { reviewer: true, worker: true },
              roles: {
                planner: { providerID: "acme", id: "smart-model", variant: "high" },
                reviewer: { providerID: "acme", id: "critic-model", variant: "high" },
                worker: { providerID: "acme", id: "fast-model", variant: "low" },
              },
            },
          ],
        }),
        "utf8",
      )

      const cfg = loadUserConfig(cfgPath)
      expect(cfg.statePath).toBe(path.join(tmpDir, "custom-state.json"))
      expect(cfg.aliases.fast).toBe("acme/fast-model")
      expect(cfg.presets).toHaveLength(1)
      expect(cfg.presets[0].id).toBe("custom-1")
      expect(parseModelSpec("fast#low", undefined, cfg.aliases)).toEqual({
        providerID: "acme",
        id: "fast-model",
        variant: "low",
      })
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })
})

describe("store persistence & env overrides", () => {
  test("reads default when file missing and round-trips atomic writes", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "orch-test-"))
    const statePath = path.join(tmpDir, "nested", "state.json")
    try {
      expect(readState(statePath, { presets: DEFAULT_PRESETS }).activePreset).toBe(
        DEFAULT_PRESETS[0].id,
      )

      const preset2 = stateFromPreset("2", undefined, DEFAULT_PRESETS)
      const written = writeState(preset2, statePath, DEFAULT_PRESETS)
      expect(written.roles.worker.id).toBe("gemini-2.5-flash")
      expect(fs.existsSync(statePath)).toBe(true)

      const reloaded = readState(statePath, { presets: DEFAULT_PRESETS })
      expect(reloaded.activePreset).toBe("gemini-gpt5-flash")
      expect(formatModelRef(reloaded.roles.worker)).toBe("google/gemini-2.5-flash#high")
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  test("applies env overrides cleanly", () => {
    const base = defaultState(DEFAULT_PRESETS)
    const overridden = applyEnvOverrides(
      base,
      {
        OPENCODE_ORCH_WORKER: "gemini-flash#medium",
        OPENCODE_ORCH_REVIEWER: "off",
        OPENCODE_ORCH_MODE: "sync",
      },
      { presets: DEFAULT_PRESETS, aliases: DEFAULT_MODEL_ALIASES },
    )
    expect(overridden.mode).toBe("sync")
    expect(overridden.enabled).toEqual({ reviewer: false, worker: true })
    expect(formatModelRef(overridden.roles.worker)).toBe("google/gemini-2.5-flash#medium")
  })
})

describe("server agent transform", () => {
  function makeMockEditor() {
    const agents = new Map<string, AgentLike>([
      ["orchestrator", { instructions: "Base prompt." }],
      ["reviewer", {}],
      ["worker", {}],
    ])
    let defaultAgent: string | undefined
    const editor: AgentEditorLike = {
      get: (id) => agents.get(id),
      default: (id) => {
        defaultAgent = id
      },
      update: (id, fn) => {
        const found = agents.get(id)
        if (found) fn(found)
      },
    }
    return { agents, editor, getDefault: () => defaultAgent }
  }

  test("updates all 3 agents; only overrides default when explicitly opted in", () => {
    const { agents, editor, getDefault } = makeMockEditor()
    const state = stateFromPreset("gemini-gpt5-flash", undefined, DEFAULT_PRESETS)
    applyAgentTransform(editor, state)

    expect(getDefault()).toBeUndefined()
    expect(agents.get("orchestrator")?.model).toEqual(state.roles.planner)
    expect(agents.get("reviewer")?.model).toEqual(state.roles.reviewer)
    expect(agents.get("worker")?.model).toEqual(state.roles.worker)
    expect(String(agents.get("orchestrator")?.instructions)).toContain(
      "google/gemini-2.5-flash#high",
    )

    applyAgentTransform(editor, state, undefined, { overrideDefault: true })
    expect(getDefault()).toBe("orchestrator")
  })

  test("does not override default agent when mode=sync and deduplicates instruction block", () => {
    const { agents, editor, getDefault } = makeMockEditor()
    const state = { ...stateFromPreset("1", undefined, DEFAULT_PRESETS), mode: "sync" as const }
    applyAgentTransform(editor, state)
    applyAgentTransform(editor, state)

    expect(getDefault()).toBeUndefined()
    const text = String(agents.get("orchestrator")?.instructions)
    const occurrences = text.split("OPENCODE-ORCHESTRATOR:LINEUP").length - 1
    expect(occurrences).toBe(2)
  })

  test("preserves structured selected/unselected instructions", () => {
    const merged = mergeLineupInstructions(
      { selected: "Sel", unselected: "Unsel" },
      "Lineup here",
    )
    expect(typeof merged).toBe("object")
    if (typeof merged === "object") {
      expect(merged.selected).toContain("Sel")
      expect(merged.selected).toContain("Lineup here")
      expect(merged.unselected).toBe("Unsel")
    }
  })
})

describe("tui helpers", () => {
  const catalog: CatalogModel[] = [
    {
      providerID: "anthropic",
      id: "claude-opus-4-5",
      name: "Claude Opus",
      variants: [{ id: "low" }, { id: "medium" }, { id: "high" }, { id: "xhigh" }],
    },
    {
      providerID: "anthropic",
      id: "claude-sonnet-4-5",
      name: "Claude Sonnet",
      variants: [{ id: "low" }, { id: "medium" }, { id: "high" }],
    },
    {
      providerID: "google",
      id: "gemini-2.5-flash",
      name: "Gemini Flash",
      variants: [{ id: "low" }, { id: "high" }],
    },
    {
      providerID: "openai",
      id: "gpt-5",
      name: "GPT-5",
      variants: [{ id: "medium" }, { id: "high" }],
    },
  ]

  test("cycles quick models and coerces unsupported efforts", () => {
    const quick = getRoleQuickModels(catalog, "worker", {
      providerID: "anthropic",
      id: "claude-sonnet-4-5",
      variant: "medium",
    })
    expect(quick[0].id).toBe("claude-sonnet-4-5")
    expect(quick[1].id).toBe("gemini-2.5-flash")

    const next = cycleModelForRole(
      catalog,
      "worker",
      { providerID: "anthropic", id: "claude-sonnet-4-5", variant: "medium" },
      1,
    )
    expect(next).toEqual({
      providerID: "google",
      id: "gemini-2.5-flash",
      variant: "high",
    })
  })

  test("cycles effort variants including default", () => {
    const start = { providerID: "google", id: "gemini-2.5-flash", variant: "low" }
    expect(cycleEffortForModel(catalog, start, 1).variant).toBe("high")
    expect(cycleEffortForModel(catalog, start, -1).variant).toBeUndefined()
    expect(
      coerceVariantForModel(catalog, {
        providerID: "openai",
        id: "gpt-5",
        variant: "xhigh",
      }).variant,
    ).toBe("high")
  })

  test("mirrors Shift+Tab primary-agent cycling accurately", () => {
    const agents: CatalogAgent[] = [
      { id: "build", mode: "primary", hidden: false },
      { id: "plan", mode: "primary", hidden: false },
      { id: "orchestrator", mode: "primary", hidden: false },
      { id: "reviewer", mode: "subagent", hidden: false },
      { id: "title", mode: "primary", hidden: true },
    ]
    const initial = resolveActiveAgentId(agents, { sessionAgent: "orchestrator" })
    expect(initial).toBe("orchestrator")

    const afterShiftTab = cyclePrimaryAgentId(agents, initial, 1)
    expect(afterShiftTab).toBe("build")
    expect(
      resolveActiveAgentId(agents, { draftAgent: afterShiftTab, sessionAgent: "orchestrator" }),
    ).toBe("build")

    const afterSecond = cyclePrimaryAgentId(agents, afterShiftTab, 1)
    expect(afterSecond).toBe("plan")
    const afterThird = cyclePrimaryAgentId(agents, afterSecond, 1)
    expect(afterThird).toBe("orchestrator")
    const afterReverse = cyclePrimaryAgentId(agents, afterThird, -1)
    expect(afterReverse).toBe("plan")
  })
})

describe("oc-orch CLI parsing", () => {
  test("parses flags and passthrough args", () => {
    const parsed = parseCliArgs([
      "--preset",
      "2",
      "--work",
      "sonnet#medium",
      "--mode",
      "sync",
      "--",
      "-c",
      "/tmp/demo",
    ])
    expect(parsed.preset).toBe("2")
    expect(parsed.worker).toBe("sonnet#medium")
    expect(parsed.mode).toBe("sync")
    expect(parsed.passThrough).toEqual(["-c", "/tmp/demo"])

    const next = applyCliUpdates(defaultState(DEFAULT_PRESETS), parsed, {
      presets: DEFAULT_PRESETS,
      aliases: DEFAULT_MODEL_ALIASES,
    })
    expect(formatModelRef(next.roles.planner)).toBe("google/gemini-2.5-pro#high")
    expect(formatModelRef(next.roles.worker)).toBe("anthropic/claude-sonnet-4-5#medium")
    expect(next.mode).toBe("sync")
  })
})

describe("agent markdown frontmatter sync", () => {
  test("patches only model line while preserving body and permissions", () => {
    const sample = [
      "---",
      "description: reviewer",
      "mode: subagent",
      "model: google/gemini-2.5-pro#high",
      "steps: 20",
      "---",
      "",
      "Keep body intact.",
    ].join("\n")

    const updated = patchFrontmatterModel(sample, {
      providerID: "openai",
      id: "gpt-5",
      variant: "xhigh",
    })
    expect(updated).toContain("model: openai/gpt-5#xhigh")
    expect(updated).toContain("steps: 20")
    expect(updated).toContain("Keep body intact.")
    expect(updated).not.toContain("gemini-2.5-pro")
  })

  test("syncs orchestrator, reviewer, and worker markdown files idempotently", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "orch-agents-"))
    try {
      for (const name of ["orchestrator", "reviewer", "worker"]) {
        fs.writeFileSync(
          path.join(tmpDir, `${name}.md`),
          `---\ndescription: ${name}\nmodel: old/model#low\n---\n\nbody-${name}\n`,
          "utf8",
        )
      }
      const state = stateFromPreset("2", undefined, DEFAULT_PRESETS)
      const changed1 = syncAgentMarkdownModels(state, tmpDir)
      expect(changed1).toEqual(["orchestrator", "reviewer", "worker"])
      const changed2 = syncAgentMarkdownModels(state, tmpDir)
      expect(changed2).toEqual([])
      expect(fs.readFileSync(path.join(tmpDir, "worker.md"), "utf8")).toContain(
        "model: google/gemini-2.5-flash#high",
      )
      expect(fs.readFileSync(path.join(tmpDir, "reviewer.md"), "utf8")).toContain(
        "model: openai/gpt-5#high",
      )
      expect(fs.readFileSync(path.join(tmpDir, "orchestrator.md"), "utf8")).toContain(
        "Active Orchestrator Lineup",
      )
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  test("skips disabled subagents and updates orchestrator lineup instructions accordingly", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "orch-toggle-"))
    try {
      for (const name of ["orchestrator", "reviewer", "worker"]) {
        fs.writeFileSync(
          path.join(tmpDir, `${name}.md`),
          `---\ndescription: ${name}\nmodel: old/model#low\n---\n\nbody-${name}\n`,
          "utf8",
        )
      }
      const parsed = parseCliArgs(["--preset", "2", "--no-rev"])
      const state = applyCliUpdates(defaultState(DEFAULT_PRESETS), parsed, {
        presets: DEFAULT_PRESETS,
        aliases: DEFAULT_MODEL_ALIASES,
      })
      expect(state.enabled).toEqual({ reviewer: false, worker: true })

      const changed = syncAgentMarkdownModels(state, tmpDir)
      expect(changed).toEqual(["orchestrator", "worker"])
      expect(fs.readFileSync(path.join(tmpDir, "reviewer.md"), "utf8")).toContain("old/model#low")
      const orchText = fs.readFileSync(path.join(tmpDir, "orchestrator.md"), "utf8")
      expect(orchText).toContain("Reviewer is OFF")
      expect(orchText).toContain("google/gemini-2.5-flash#high [ON]")

      expect(formatStatusSummary(state, true)).toBe("P:pro#h W:flash#h")
      expect(formatStatusSummary(state, false)).toContain("Plan:gem-pro#high · Work:gem-flash#high")
      expect(formatStatusSummary(state, false)).not.toContain("Rev:")

      const solo = applyCliUpdates(state, parseCliArgs(["--work", "off"]), {
        presets: DEFAULT_PRESETS,
        aliases: DEFAULT_MODEL_ALIASES,
      })
      expect(formatStatusSummary(solo, true)).toBe("P:pro#h (solo)")
      expect(buildOrchestratorInstructions(solo)).toContain("Worker is OFF")
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })
})
