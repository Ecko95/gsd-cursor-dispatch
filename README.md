# gsd-cursor-dispatch

A fork of [GSD 2](https://github.com/gsd-build/gsd-2) that routes subagent execution through [Cursor CLI](https://cursor.com/docs/cli) agents.

**Pi orchestrates. Cursor executes.**

## What This Is

GSD 2 is a standalone CLI built on the Pi SDK that manages autonomous software development through a state machine: research, plan, execute, verify, advance. It handles context engineering, crash recovery, cost tracking, stuck detection, and adaptive replanning.

This fork adds a **routing layer** to GSD's subagent system. When GSD dispatches a subagent (worker, scout, researcher), the fork checks a config file and can send the work to **Cursor's CLI agent** instead of spawning a pi process. The Cursor agent then has access to Cursor's full tool suite:

- **SemanticSearch** -- find code by meaning, not just text
- **ReadLints** -- catch errors immediately after edits
- **StrReplace** -- precise file edits without sed/awk
- **Browser DevTools MCP** -- test web UIs in a real browser
- **All configured MCP servers** -- Trello, GitHub, Supabase, etc.
- **Task subagents** -- Cursor's own subagent system for parallel work

GSD's orchestration logic is completely unchanged. The fork only modifies the subagent dispatch path (~12 files, surgical changes).

## Requirements

- **[GSD 2](https://github.com/gsd-build/gsd-2)** (gsd-pi) -- the upstream CLI
- **[Cursor CLI](https://cursor.com/docs/cli/installation)** -- `curl https://cursor.com/install -fsS | bash`
- **Node.js** >= 20.6.0
- **A Cursor subscription** -- the CLI authenticates through your Cursor account (no API key needed on local machines)

## Installation

Runs side-by-side with upstream `gsd-pi` -- no conflicts.

```bash
git clone git@github.com:Ecko95/gsd-cursor-dispatch.git ~/dev/gsd-cursor-dispatch
cd ~/dev/gsd-cursor-dispatch
npm install
npm run build
npm link
```

Verify:

```bash
gsd-cursor --version   # 2.28.0-cursor.1
gsd --version          # upstream, unchanged
agent --version        # Cursor CLI
```

## How It Works

```
gsd-cursor CLI (pi terminal)
  ├── State machine reads .gsd/ or .planning/ (unchanged)
  ├── Determines next unit of work (unchanged)
  └── subagent tool dispatches work
        │
        ├── resolveBackend(agentName)     ← reads ~/.gsd-cursor/agent/routing.json
        │
        ├── if cursor-cli:
        │     ├── Injects GSD context (STATE.md, PROJECT.md, ROADMAP.md, task plans)
        │     ├── Writes prompt to temp file
        │     ├── Spawns: agent -p --force --output-format stream-json < prompt.txt
        │     ├── Parses NDJSON stream for progress, usage, stall detection
        │     └── Returns result to pi's state machine
        │
        └── if pi:
              └── Spawns pi subprocess (unchanged from upstream)
```

### Context Injection

When dispatching to Cursor CLI, the fork automatically injects GSD project context into the prompt:

- **STATE.md** -- current phase, blockers, decisions
- **PROJECT.md** -- project goals and constraints
- **ROADMAP.md** -- phase breakdown, dependencies, progress
- **Task plans** -- if the task references a PLAN.md file, it's inlined automatically

This means Cursor agents start with full project awareness without spending tool calls reading state files. The context is wrapped in `<gsd_context>` XML blocks that the LLM can reference throughout execution.

### Authentication

Cursor CLI authenticates through your existing Cursor IDE session. No `CURSOR_API_KEY` is needed when running on the same machine where Cursor is installed. For headless/CI environments, set `CURSOR_API_KEY` in your environment.

## Routing Config

Edit `~/.gsd-cursor/agent/routing.json` to control which agents go where:

```json
{
  "defaultBackend": "pi",
  "cursorCliPath": "agent",
  "cursorDefaultFlags": ["--force", "--output-format", "stream-json", "--trust", "--approve-mcps"],
  "rules": [
    { "agent": "cursor-worker", "backend": "cursor-cli" },
    { "agent": "cursor-scout", "backend": "cursor-cli", "cursorMode": "ask" },
    { "agent": "cursor-researcher", "backend": "cursor-cli", "cursorMode": "ask" }
  ]
}
```

### Config Fields

| Field | Type | Description |
|-------|------|-------------|
| `defaultBackend` | `"pi"` or `"cursor-cli"` | Fallback when no rule matches |
| `cursorCliPath` | string | Path to Cursor CLI binary (default: `"agent"`) |
| `cursorDefaultFlags` | string[] | Default flags for all Cursor CLI invocations |
| `rules` | array | Ordered list of routing rules (first match wins) |

### Rule Fields

| Field | Type | Description |
|-------|------|-------------|
| `agent` | string | Agent name to match, or `"*"` for catch-all |
| `backend` | `"pi"` or `"cursor-cli"` | Where to dispatch |
| `cursorFlags` | string[] | Override default flags for this agent |
| `cursorModel` | string | Override model for Cursor CLI |
| `cursorMode` | `"agent"` / `"plan"` / `"ask"` | Cursor mode (default: `"agent"`) |

### Routing Examples

**Route everything through Cursor:**

```json
{
  "defaultBackend": "cursor-cli",
  "cursorCliPath": "agent",
  "cursorDefaultFlags": ["--force", "--output-format", "stream-json", "--trust", "--approve-mcps"],
  "rules": []
}
```

**Route scouts to Cursor (read-only), keep workers on pi:**

```json
{
  "defaultBackend": "pi",
  "rules": [
    { "agent": "cursor-scout", "backend": "cursor-cli", "cursorMode": "ask" },
    { "agent": "scout", "backend": "cursor-cli", "cursorMode": "ask" }
  ]
}
```

**Hybrid -- cursor agents for complex work, pi for quick tasks:**

```json
{
  "defaultBackend": "pi",
  "rules": [
    { "agent": "cursor-worker", "backend": "cursor-cli" },
    { "agent": "cursor-scout", "backend": "cursor-cli", "cursorMode": "ask" },
    { "agent": "cursor-researcher", "backend": "cursor-cli", "cursorMode": "ask" }
  ]
}
```

## Agents

### Cursor-Native Agents

These agents are designed for Cursor's tool set and are routed to Cursor CLI by default:

| Agent | Mode | Tools Used | Purpose |
|-------|------|------------|---------|
| `cursor-worker` | agent (read/write) | Read, Write, StrReplace, Shell, Grep, Glob, SemanticSearch, ReadLints | Code implementation, refactoring, bug fixes |
| `cursor-scout` | ask (read-only) | SemanticSearch, Grep, Glob, Read | Fast codebase recon and analysis |
| `cursor-researcher` | ask (read-only) | WebSearch, WebFetch, Read | Web research with cited sources |

### Pi Agents (Unchanged)

These agents run as pi subprocesses, same as upstream GSD:

| Agent | Tools | Purpose |
|-------|-------|---------|
| `worker` | read, write, edit, bash | Standard GSD worker |
| `scout` | read, grep, find, ls, bash | Standard GSD scout |
| `researcher` | web_search, bash | Standard GSD researcher |
| `typescript-pro` | full set | TypeScript specialist |
| `javascript-pro` | full set | JavaScript specialist |

### Custom Agents

Add `.md` files to `~/.gsd-cursor/agent/agents/` with YAML frontmatter:

```markdown
---
name: my-agent
description: What it does
model: claude-4.6-opus
---

System prompt goes here.
```

Then add a routing rule:

```json
{ "agent": "my-agent", "backend": "cursor-cli" }
```

## Dispatch Modes

All three GSD subagent modes work with Cursor CLI dispatch:

### Single

```bash
gsd-cursor -p --no-session \
  'Use the subagent tool with agent "cursor-worker" and task "Fix the login bug in auth.service.ts"'
```

### Parallel

Multiple agents run concurrently:

```bash
gsd-cursor -p --no-session \
  'Use the subagent tool in parallel mode with tasks: [
    {"agent": "cursor-scout", "task": "Analyze the data flow in src/app/views/"},
    {"agent": "cursor-researcher", "task": "Research Angular 14 OnPush best practices"}
  ]'
```

### Chain

Sequential execution with `{previous}` output piped between steps:

```bash
gsd-cursor -p --no-session \
  'Use the subagent tool in chain mode with chain: [
    {"agent": "cursor-scout", "task": "Find all MSEK calculation references"},
    {"agent": "cursor-worker", "task": "Simplify these calculations: {previous}"}
  ]'
```

## Auto Mode

GSD's auto mode works with Cursor dispatch. The state machine is unchanged -- it reads `.gsd/` (or `.planning/`) state files, determines the next unit, dispatches it, reads the result, and advances.

### Running Auto Mode

**From pi terminal (recommended):**

```bash
cd ~/your-project
gsd-cursor
/gsd auto
```

Pi's state machine drives the loop. Each unit dispatches to Cursor CLI based on routing rules. You see progress in the pi TUI while Cursor agents do the work.

**Step mode:**

```bash
gsd-cursor
/gsd next
```

Same state machine, but pauses between units for review.

### Two Terminals

The real workflow: auto mode in one terminal, steer from another.

```
Terminal 1 (pi):     gsd-cursor → /gsd auto
Terminal 2 (Cursor): Interactive work, code review, manual fixes
```

Both read/write the same `.gsd/` state files. Your decisions in Terminal 2 are picked up at the next phase boundary.

## Cursor MCP Integration

To use gsd-cursor-dispatch as an MCP server inside Cursor, add to `~/.cursor/mcp.json`:

```json
{
  "mcpServers": {
    "gsd": {
      "command": "/path/to/gsd-cursor",
      "args": ["--mode", "mcp"]
    }
  }
}
```

This exposes all GSD tools (subagent, planning, GitHub, LSP, etc.) to Cursor's agent chat. When Cursor calls the `subagent` tool, routing rules determine whether the work goes to Cursor CLI or pi.

## Directory Layout

| Path | Purpose |
|------|---------|
| `~/.gsd-cursor/` | Fork config root (isolated from `~/.gsd/`) |
| `~/.gsd-cursor/agent/routing.json` | Routing config |
| `~/.gsd-cursor/agent/agents/` | Agent definitions (cursor-* and standard) |
| `~/.gsd-cursor/agent/extensions/` | Extensions (modified subagent with routing) |
| `~/.gsd-cursor/agent/settings.json` | Model/provider settings |

## Development

### Build and Resync

After editing source files:

```bash
cd ~/dev/gsd-cursor-dispatch
npm run dev
```

This builds the project and deletes `managed-resources.json` to force extension re-sync on the next `gsd-cursor` launch.

### Manual Build

```bash
npm run build
rm ~/.gsd-cursor/agent/managed-resources.json
```

### Updating From Upstream

```bash
cd ~/dev/gsd-cursor-dispatch
git fetch upstream
git rebase upstream/main
npm install
npm run dev
```

The fork's changes are in ~12 files with surgical modifications, so merge conflicts should be rare.

### Modified Files (From Upstream)

| File | Change |
|------|--------|
| `package.json` | Name, bin, configDir, dev script |
| `pkg/package.json` | Matching piConfig for .gsd-cursor |
| `src/app-paths.ts` | `~/.gsd` -> `~/.gsd-cursor` |
| `src/loader.ts` | process.title -> gsd-cursor |
| `src/resource-loader.ts` | Copy routing.json template on first init |
| `src/resources/extensions/subagent/index.ts` | resolveBackend() before spawn, CursorResult mapping |
| `src/resources/extensions/subagent/routing.ts` | **New** -- config loader, rule matching, cache |
| `src/resources/extensions/subagent/cursor-runner.ts` | **New** -- Cursor CLI spawn, NDJSON parser, context injection |
| `src/resources/agents/cursor-worker.md` | **New** -- Cursor-native worker |
| `src/resources/agents/cursor-scout.md` | **New** -- Cursor-native scout |
| `src/resources/agents/cursor-researcher.md` | **New** -- Cursor-native researcher |
| `src/resources/agents/routing.json` | **New** -- default routing config template |

## Testing

### Quick Smoke Test

```bash
cd ~/your-project
gsd-cursor -p --no-session \
  'Use the subagent tool with agent "cursor-scout" and task "What is this project about?"'
```

If routing works, this dispatches to Cursor CLI (you'll see Cursor's tools being used in the output).

### Verify Pi Fallback

```bash
gsd-cursor -p --no-session \
  'Use the subagent tool with agent "worker" and task "echo hello from pi"'
```

This should spawn a pi process since `worker` has no cursor-cli routing rule.

### From Cursor MCP

In Cursor's agent chat:

```
Use CallMcpTool to call the subagent tool on user-gsd:
server: "user-gsd", toolName: "subagent",
arguments: { "agent": "cursor-scout", "task": "List the main modules in this project" }
```

## License

MIT (same as [upstream GSD 2](https://github.com/gsd-build/gsd-2))
