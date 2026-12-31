# opencode-orchestrator

A lightweight, runtime-enforced **Planner / Reviewer / Worker** Orchestrator plugin for **OpenCode v2** (Server + TUI + CLI launcher) — **built from the ground up with native `opencode-antigravity-acp` compatibility**, cache-safe delta delivery, hard role & edit guards, and a mobile-portrait-friendly `/orch` control bar.

## Why This Exists (and How It Differs)

Most OpenCode multi-agent plugins assume direct HTTP API providers where stuffing prompts into `input.system` or appending synthetic user messages works fine. When you run a flagship Planner through **`opencode-antigravity-acp`** (thin ACP bridge that clears `input.system = []` and routes native tools in `auto` mode), generic orchestrators silently break: the Planner never sees the lineup, prompt caches get busted, or native edit tools bypass host guards.

| Capability | Generic Direct-API Orchestrators | `opencode-orchestrator` |
| --- | --- | --- |
| **Native `antigravity-acp` support** | Blind when ACP clears `input.system = []`, or pollutes ACP continuation/steer history | Structured `x-opencode-orch-directive` header + `pending -> commit` **0-byte unchanged delta** ([protocol spec](./docs/acp-protocol.md)) |
| **Direct Edit Guard in ACP `auto` mode** | Host hooks missed by native `edit_file` / `apply_edits` (or pops interactive prompts) | Frozen per-turn pure-policy deny on both OpenCode host tools and ACP native/wrapped edit tools — **zero unexpected prompts** |
| **Pure ACP safety** | Can deadlock Planner when `subagent` tools are absent | Automatically disables edit guard and switches to a conflict-free direct-work directive |
| **Ordinary `build` sessions** | Often replaces built-in subagents or injects globally | **Zero intrusion**: no status bar, no hooks fired outside `orchestrator`, instant `Shift+Tab` exit |
| **Narrow / mobile terminals (Herd)** | Wide dashboards or multi-line toolbars | Single-line live RPC-pushed status bar (`● Orch P:neon#h R:astra#h W:helium#xh [Work⟳1]`) |

Mix and match **any** OpenCode providers (`antigravity-acp`, `anthropic`, `openai`, `google`, `deepseek`, custom OpenAI-compatible gateways, etc.) across three independent roles:

- **Planner** (`orchestrator` primary agent): explores read-only, designs the plan, sets verification criteria, and re-plans when blocked.
- **Reviewer** (`reviewer` subagent, toggleable ON/OFF): runs in an isolated read-only context to falsify plans and audit diffs (`ORCH_VERDICT: PASS | FAIL | UNKNOWN`).
- **Worker** (`worker` subagent, toggleable ON/OFF): executes scoped multi-file edits, builds, and tests in an isolated context using a fast, cost-effective model.

```text
Orchestrator                           [opus-gpt5-sonnet]

▸ Planner · 方案
  ▸ Model  ‹ claude-opus-4-5 › (anthropic)
    Effort low  medium  [high]  xhigh

  Reviewer · 审阅 [● 开]
    Model  gpt-5 (openai)
    Effort medium  [high]

  Worker · 执行 [● 开]
    Model  claude-sonnet-4-5 (anthropic)
    Effort low  [medium]  high

  编辑保护 ● 开 (Planner禁直改)
  Mode   ● 进入编排主控 (显示顶栏)
  顶栏   编排时显示
```

## Core Features

- **Native `antigravity-acp` Bridge Protocol (`x-opencode-orch-directive` v1)**:
  - Sends compact, base64url-encoded lineup + runtime state exclusively to `antigravity-acp` primary turns (never leaked to external HTTP providers).
  - Delivers **0 extra bytes** when unchanged across turns, commits delivery only on valid ACP response/tool output, and sends a clean exit notice when leaving `orchestrator`.
  - Pair with our compatible fork branch: [`1045245078/opencode-antigravity-acp` (`feat/orchestrator-directive`)](https://github.com/1045245078/opencode-antigravity-acp/tree/feat/orchestrator-directive). See [docs/acp-protocol.md](./docs/acp-protocol.md) for the open spec.
- **Real Runtime Enforcement (Not Just Prompt Wishes)**:
  - **Hard role-toggle enforcement**: turning `Reviewer` or `Worker` OFF actually blocks `subagent` calls to disabled roles in `execute.before`.
  - **Direct Edit Guard (`writeGuard`, toggleable via `g` or `--no-guard`)**: when `Worker` is ON and Edit Guard is enabled, blocks direct file edits by Planner (`edit`, `write`, `patch`, `delete`, `edit_file`, `write_file`, `file.*`, `*apply_edits*`) on both OpenCode host tools and ACP native tools, while keeping read-only exploration and verification commands (`read`, `grep`, `glob`, `shell`) open.
  - **Structured Job State Machine & Auto Re-plan**: tracks OpenCode v2 `execute.before/after`, `experimental.job.updated`, `session.synthetic` (`ORCH_VERDICT: PASS | FAIL | UNKNOWN`), and `experimental.idle` reconciliation. Derives live phases (`Plan` / `Rev⟳N` / `Work⟳N` / `⚠ Re-plan`), latches reviewer `FAIL` and `worker` consecutive failures (`>= 2`), and pushes live updates to the TUI over native RPC events (`runtimeChanged`).
  - **Tool Loop Guard**: warns on the 3rd consecutive identical tool call + result and blocks read-only infinite loops on the 5th request; resets automatically on new user prompts, successful edits, or argument changes.
  - **Cache-Safe Injection for Direct-API Providers**: static instructions stay untouched in system prompts; volatile runtime alerts append only as request-only tail system messages (never between dangling tool calls).
- **Per-Role ON/OFF Toggles** (`Space` in `/orch` or `--no-rev` / `--no-work` in `oc-orch`):
  - 3-role full loop: `Planner -> Reviewer -> Worker`
  - 2-role fast loop: `Planner -> Worker` (Reviewer OFF)
  - 2-brain design loop: `Planner -> Reviewer` (Worker OFF — Edit Guard auto-disables so Planner edits directly)
  - Solo Planner: both OFF
- **Zero Intrusion & Mobile Portrait Friendly**: normal `opencode` sessions stay on `build` with no status bar; the live bar appears only in `orchestrator` sessions and collapses cleanly to single-line on narrow terminals (`< 68` cols).
- **External User Presets & Zero Runtime Dependencies**: keep private providers/aliases/presets in `~/.config/opencode/orchestrator.json`; loads directly into OpenCode v2's Bun runtime with no `node_modules`.

## Installation

1. Clone this repository:

```bash
git clone https://github.com/1045245078/opencode-orchestrator.git ~/.local/share/opencode-orchestrator
```

2. Copy the starter agent templates into `~/.config/opencode/agents/` (skip any you already have):

```bash
mkdir -p ~/.config/opencode/agents
cp -n ~/.local/share/opencode-orchestrator/templates/*.md ~/.config/opencode/agents/
```

3. Register the **server** plugin in `~/.config/opencode/opencode.json`:

```json
{
  "plugins": [
    "/absolute/path/to/opencode-orchestrator"
  ]
}
```

   *(Optional — for `antigravity-acp` Planner support)* Use the compatible ACP bridge branch in `opencode.json`:

```bash
git clone -b feat/orchestrator-directive https://github.com/1045245078/opencode-antigravity-acp.git ~/.local/share/opencode-antigravity-acp
```

   and list `/absolute/path/to/opencode-antigravity-acp` in `plugins`.

4. Register the **TUI** plugin in `~/.config/opencode/cli.json`:

```json
{
  "plugins": [
    "file:///absolute/path/to/opencode-orchestrator"
  ]
}
```

5. *(Optional)* Customize your own presets and short aliases in `~/.config/opencode/orchestrator.json` (see [examples/orchestrator.json](./examples/orchestrator.json)).

6. *(Optional)* Install the `oc-orch` startup launcher on your `PATH`:

```bash
ln -sf /absolute/path/to/opencode-orchestrator/bin/oc-orch.ts ~/.local/bin/oc-orch
chmod +x /absolute/path/to/opencode-orchestrator/bin/oc-orch.ts
```

7. Restart or reload OpenCode (`opencode service restart`).

## Usage

### In-session TUI (`/orch`)

- `/orch` (aliases: `/orchestrator`, `/orchester`) — open the interactive configuration dialog:
  - `↑ / ↓` or `j / k` or `Tab`: move focus vertically
  - `← / →` or `h / l`: cycle quick models, effort levels, or toggle options
  - `Space` (or click a role header): toggle `Reviewer` / `Worker` ON or OFF
  - `/` or `s` (or click a model name): fuzzy-search across all chat models configured in OpenCode
  - `1 / 2 / 3`: apply presets
  - `g`: toggle Direct Edit Guard (active when `Worker` is ON)
  - `b`: toggle the composer status bar
  - `Enter`: save, sync agent models & lineup instructions, and apply to the active session
- `/orch 1` / `/orch <preset-id>`: apply a preset directly without opening the dialog
- `/orch-bar`: toggle status bar visibility
- `Shift+Tab`: cycle primary agents (`build` / `plan` / `orchestrator`); the status bar tracks the switch immediately

### CLI Launcher (`oc-orch`)

```bash
oc-orch --pick                                           # Interactive startup picker
oc-orch --preset 1 -- .                                  # Launch with preset 1 in current dir
oc-orch --plan opus#high --no-rev --work sonnet#medium   # 2-role Planner + Worker
oc-orch --plan opus#high --rev gpt5#high --no-work       # 2-brain Planner + Reviewer
oc-orch --plan opus#high --work sonnet#medium --no-guard # Allow direct Planner edits
oc-orch --status                                         # Print active lineup
oc-orch --list-presets                                   # List presets from orchestrator.json
```

## Configuration (`~/.config/opencode/orchestrator.json`)

All fields are optional. Environment overrides:
- `OPENCODE_ORCH_CONFIG_PATH` — path to `orchestrator.json`
- `OPENCODE_ORCH_STATE_PATH` — path to persisted `state.json` (default: `$XDG_STATE_HOME/opencode-orchestrator/state.json` or `~/.local/state/opencode-orchestrator/state.json`)
- `OPENCODE_ORCH_AGENTS_DIR` — path to OpenCode agents directory (default: `~/.config/opencode/agents`)
- `OPENCODE_ORCH_WRITE_GUARD` — override Direct Edit Guard (`0|false|off|1|true|on`)

## Development

```bash
bun test
```

## License

[MIT](./LICENSE)
