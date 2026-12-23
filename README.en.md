# Gugo

> Start at [docs/CURRENT_STATE.md](docs/CURRENT_STATE.md) for current engineering status, authoritative contracts, open debt and verification evidence. Dated reports are historical records.

[简体中文](README.md) | **English**

Gugo is a free, open-source, local-first desktop agent for tools, memory, background jobs,
subagents, MCP integrations, and generated artifacts. The Windows Electron application
is the primary product; the browser interface supports the transition and development.
Node.js and SQLite run the local backend. Users choose and configure their model endpoints.

The default `local` mode is single-user and requires no sign-up or login. Bring
your own model endpoint and API key in Settings after startup.

> Gugo is under active development. Back up your data before upgrading, and
> review the trust model before enabling powerful local tools.

The architectural references are Pi's small kernel, Codex's execution loop,
OpenWorker's local state ownership, and DeepSeek Harness's plugin boundaries.
WorkBuddy is a skill/plugin reference only, not the task-completion controller.
See [docs/CURRENT_STATE.md](docs/CURRENT_STATE.md) for current frozen verification
and multi-vendor live evaluation baselines, [docs/DEBT.md](docs/DEBT.md) for open
engineering debt, and the [historical general-agent audit](docs/GENERAL_AGENT_AUDIT_2026-09-07.md)
for background. Application-level offline restrictions are not an OS network
sandbox for arbitrary scripts or trusted third-party processes.

## Highlights

- Server-owned chat turns with streaming, tool calls, approval gates,
  cancellation, checkpoints, recovery, TypeScript/AST/runtime-checked phase dependency
  ports & writable-state surfaces across all 14 loop phases (`runtimePhaseSurface.js`,
  shared dependency bag reduced `243 -> 19`, loop kernel currently spans `83` files / `24,632` non-empty lines; see `docs/STATE_HISTORY.md` for the historical reduction record), per-requirement semantic goal acceptance (`semanticGoalAcceptance.js`),
  scoped cross-turn trusted file links (`trustedSessionFileIndex.js`), and post-write disk/Git verification
- OpenAI-compatible, Anthropic, Gemini, and local model endpoints via Settings,
  hot-reloaded `~/.gugo/settings.yaml`, or the first-party [`magpie-plugin/`](magpie-plugin/README.md)
- Resilient coding tools & OS-contained shell: 3-tool conversational floor (`958 B`),
  14-tool coding floor (`7,881 B`, `-41.8%`), and 7-tool artifact-only floor (`-51.5%` PPT
  wire bytes, on-demand `search_tools` activation), GPT-5/6 & `o1/o3/o4` fixed-temperature
  compatibility, indentation-tolerant `edit_file` + atomic `edits[]`, 4-tier `apply_patch`
  with `@@` anchors and `*** Move to:` rollback, `rewind_files` snapshots, `<5ms` post-write
  AST/JSON/YAML diagnostics, deleted-scratch-aware post-mutation disk verification (zero false
  completions & zero deleted-scratch false negatives), default-on `SHELL_SANDBOX_MODE=auto` OS
  containment (auto-selecting pinned Docker `--network=none` + `:ro` for read-only
  commands, macOS Apple Seatbelt `sandbox-exec`, Linux Bubblewrap `bwrap --unshare-net`,
  or Windows Job Object process/memory/UI containment), parallel read-only `bash_exec`,
  and ANSI-stripped head/tail stream previews with `tool-logs/` readback
- Public benchmark adapters & unified telemetry: first-class adapters for
  [Terminal-Bench 2.0 (Harbor) & 1.x (Tmux)](benchmarks/terminal-bench/README.md)
  (`npm run bench:terminal`), [SWE-bench Verified & 100-instance stratified slice](benchmarks/swe-bench/README.md)
  (`npm run bench:swebench`), and [OfficeBench multi-format OOXML evaluation](benchmarks/office-bench/README.md)
  (`npm run bench:office`), with strict provenance separation from internal `evals/` and
  unified reporting of resolve rate, false completions, tool failures, wire drift, KV cache
  hit rate, and TTFT
- Full 6/6 plugin runtime ecosystem & deep local-first VS Code extension: declarative zero-JS
  runtime activation/reload/rollback for `ppt-theme`, `prompt-template`, `asset-pack`,
  `agent-template`, and `skill-bundle` alongside sandboxed `transformer`, an HTTPS-only,
  DNS-pinned, Ed25519-signed remote plugin registry with SHA-256 bundle verification and
  transactional install, plus a zero-dependency local-first VS Code extension under
  [`extensions/gugo-vscode/`](extensions/gugo-vscode/README.md) (CSP-nonce SSE chat sidebar,
  native `vscode.diff` inline previews, live workspace diagnostics fix, multi-file context
  picker, and interactive in-sidebar approvals)
- Semantic context micro-compaction, lossless-first pruning (`0.75` watermark),
  structured compaction summaries, streaming reasoning-loop early-stop, and
  budgeted wire schema projection
- Persistent agents, skills, workspace-scoped memory with freshness labels,
  trusted `.claude/.gugo/rules/*.md` discovery, Turn-0 `# Project Snapshot`,
  knowledge graph, todos, and sub-millisecond local bigram session search
- Background jobs and subagent runs (`explore` / `plan` / `general`) with
  read-only Git inspection, automatic shared-workspace write serialization, and
  `max_turns` + detached Git worktree isolation (`isolation: 'worktree'`)
- PowerPoint, Word, spreadsheet, React, and HTML artifact previews with file diff view
- MCP client, optional Windows Desktop MCP preset (explicit install confirmation,
  telemetry off, non-sandbox), and authenticated Streamable HTTP MCP server
- Native Notion, GitHub, Slack, and Google Drive connectors, plus browser shortcuts
- SQLite WAL storage, optional multi-user ownership checks, encrypted connector
  secrets, and DNS-pinned outbound HTTP guard
- Windows installer and automatic updates through [GitHub Releases](https://github.com/lichangjiang932-ship-it/Gugo/releases)
- No built-in payment, recharge, credit, or usage-billing system

The browser application catalog contains website shortcuts. Only connectors
explicitly documented as native integrations expose structured API tools.

## Requirements

- **Node.js 22 LTS recommended** (`.nvmrc = 22`, CI primary lane; compatible with `^20.19.0`, `^22.13.0`, or `>=24.0.0`)
- npm
- A model endpoint and API key, or a compatible local model server
- Edge or Chrome and Node.js 22+ for browser automation

## Quick start

```bash
git clone https://github.com/lichangjiang932-ship-it/Gugo.git
cd Gugo
npm ci
cp .env.example .env
```

Start the development server:

```bash
npm run dev
```

Open `http://127.0.0.1:5175`. The default `AUTH_MODE=local` signs in a local
owner automatically, so no account setup is required. Open **Settings → Models**
and add your own OpenAI-compatible, Anthropic, Gemini, Ollama, or LM Studio
provider. Gugo ships with no usable model API key.

You may instead configure a server-wide default model in `.env`:

```dotenv
MODEL_BASE_URL=https://api.example.com/v1
MODEL_NAME=your-model
MODEL_API_KEY=your-api-key
```

For a production-style local run:

```bash
npm run local
```

## Docker

Create `.env`, then run:

```bash
docker compose up --build -d
docker compose logs -f app
```

Application data is stored in the `app-data` volume. Back up both the SQLite
data and the credential-encryption key before upgrades.

Compose publishes the port on host `127.0.0.1` by default. Before exposing it
to a LAN or the public internet, set `AUTH_MODE=multi_user`, configure SMTP, and
explicitly set `DOCKER_BIND_ADDRESS=0.0.0.0`. Public deployments also require
HTTPS, firewall rules, and a trusted reverse proxy.

## Configuration

- [Configuration reference](docs/CONFIGURATION.md)
- [Operation guide](docs/OPERATION_GUIDE.md) (Chinese)
- [Quick start](docs/QUICK_START.md)
- [Scheduling](docs/SCHEDULING.md)
- [Turn recovery](docs/TURN_RECOVERY.md)

Gugo does not meter or charge credits. Any model or connector cost is billed
directly by the provider whose credentials you configure.

## Trust and security

Workspace reads, writes, shell commands, Git mutations, hooks, MCP stdio, and
browser automation have different risk levels. Defaults are conservative.

Shell execution is not a sandbox. Only enable it for trusted users and trusted
workspaces. For public deployments, use HTTPS, a fixed `APP_PUBLIC_URL`, strict
reverse-proxy header handling, rate limits, and operating-system isolation.

`AUTH_MODE=local` has no network access control and must remain bound to a
loopback address. Any LAN or public deployment must use `AUTH_MODE=multi_user`.

See [SECURITY.md](SECURITY.md) for private vulnerability reporting.

## Development

```bash
npm run lint
npm run typecheck
npm run audit:functions -- --check
npm run debt:check
npm run eval:offline
npm run eval:docs
npm run benchmark:search
npm test
npm run test:coverage
npm run build
docker compose config --quiet
```

The CI matrix covers Node.js 22 LTS (primary) plus 20.19.x / 24.x compatibility
and Windows/Linux behavior. It also performs dependency auditing, secret
scanning, coverage checks, Docker Compose validation, and an image build.

## Project structure

```text
src/                 React application and local bigram session search
server/              HTTP routes, loop/verification/compaction/subagent services, adapters, and tools
desktop/             Windows Electron desktop host
shared/              Shared turn-event contracts
sdk/                 Zero-internal-dependency JavaScript / Python HTTP SDK
magpie-plugin/       First-party Magpie local gateway agent plugin
extensions/          Zero-dependency local-first VS Code extension (SSE sidebar + editor commands)
evals/               v1/v2 dual-metric, approval-mode, and hard multi-file engineering suites
tests/               Node test suite (1,226 files / 10,251 tests, back-to-back frozen green)
docs/                Current state, open debt, configuration, operations, and frozen evidence
skill-packs/         Distributable skills
seed/                Built-in skill assets
```

## Contributing

Read [CONTRIBUTING.md](CONTRIBUTING.md) and the
[Code of Conduct](CODE_OF_CONDUCT.md) before opening a pull request.

See [CHANGELOG.md](CHANGELOG.md) for release history and
[THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) for vendored assets and
production dependency license provenance.

## License

Gugo is released under the [MIT License](LICENSE). Third-party components
remain subject to their respective licenses and copyright notices.
