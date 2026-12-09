<p align="center">
  <img src="assets/mars-logo.svg" width="380" alt="Mars">
</p>

<p align="center"><strong>A coding agent with the IDE wired in.</strong></p>

<p align="center">
  <a href="https://github.com/MarsAI-org/mars-agent/releases"><img src="https://img.shields.io/github/v/release/MarsAI-org/mars-agent?style=flat&colorA=222222&colorB=E05735" alt="GitHub release"></a>
  <a href="https://github.com/MarsAI-org/mars-agent/blob/main/packages/coding-agent/CHANGELOG.md"><img src="https://img.shields.io/badge/changelog-keep-E05735?style=flat&colorA=222222" alt="Changelog"></a>
  <a href="https://github.com/MarsAI-org/mars-agent/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/MarsAI-org/mars-agent/ci.yml?style=flat&colorA=222222&colorB=3FB950" alt="CI"></a>
  <a href="https://github.com/MarsAI-org/mars-agent/blob/main/LICENSE"><img src="https://img.shields.io/github/license/MarsAI-org/mars-agent?style=flat&colorA=222222&colorB=58A6FF" alt="License"></a>
  <a href="https://www.typescriptlang.org"><img src="https://img.shields.io/badge/TypeScript-3178C6?style=flat&colorA=222222&logo=typescript&logoColor=white" alt="TypeScript"></a>
  <a href="https://www.rust-lang.org"><img src="https://img.shields.io/badge/Rust-DEA584?style=flat&colorA=222222&logo=rust&logoColor=white" alt="Rust"></a>
  <a href="https://bun.sh"><img src="https://img.shields.io/badge/runtime-Bun-f472b6?style=flat&colorA=222222" alt="Bun"></a>
</p>

<p align="center">
  <sub>Terminal-first · editor-drivable · native where it counts</sub>
</p>

<p align="center">
  <strong>84</strong> providers &nbsp;·&nbsp; <strong>33</strong> built-in tools &nbsp;·&nbsp; <strong>9</strong> model roles &nbsp;·&nbsp; one native binary
</p>

<p align="center">
  A fork of <a href="https://github.com/can1357/oh-my-pi">oh-my-pi</a> by can1357,
  itself a fork of <a href="https://github.com/badlogic/pi-mono">Pi</a> by Mario Zechner.
</p>

Mars is a coding agent for the terminal and the editor: a full TUI, a one-shot CLI, a
JSON-RPC server, an ACP endpoint, and an embeddable TypeScript SDK — one session engine
underneath, tuned for real repositories.

> Continuously tuned by real-world use — complete out of the box, open all the way down.

| Start | Deep dive | Reference |
| --- | --- | --- |
| [Quickstart](#quickstart) | [Model Combos](#model-combos) | [Models & providers](#models--providers) |
| [Why Mars](#why-mars) | [Live Swarm](#live-swarm) | [Entry points](#entry-points) |
| [Toolbelt](#the-toolbelt) | [Declarative Swarm](#declarative-swarm) | [Architecture](#architecture) |
| [Development](#development) | [Trust](#trust--philosophy) | [License](#license) |

## Quickstart

| Platform | Install |
| --- | --- |
| macOS / Linux | `curl -fsSL https://getmars.eu.cc/install \| sh` |
| Windows | `irm https://getmars.eu.cc/install.ps1 \| iex` |
| Nix | `nix run github:MarsAI-org/mars-agent` |
| mise | `mise use -g github:MarsAI-org/mars-agent` |
| Source | `curl -fsSL https://getmars.eu.cc/install \| sh -s -- --source` |

```sh
cd your-repo
mars                            # interactive TUI
mars -p "map the request path"  # one-shot, then exit
```

First run picks a provider and model. `mars setup` reopens the picker, and `mars models`
shows what is available.

Both installers download the matching standalone binary from
[GitHub Releases](https://github.com/MarsAI-org/mars-agent/releases), verify it fail-closed
against `SHA256SUMS.txt`, run a `--version` smoke check, and install to `~/.local/bin`
(POSIX) or `%LOCALAPPDATA%\mars` (Windows).

- `MARS_INSTALL_DIR` overrides the install directory (`PI_INSTALL_DIR` remains a legacy fallback).
- `MARS_ALLOW_UNVERIFIED=1` is the explicit opt-out when checksums cannot be fetched. A checksum mismatch always aborts.

Manual binaries cover Linux (x64/arm64, glibc/musl), macOS (x64/arm64), and Windows
(x64/arm64). Mirror scripts: `scripts/install.sh` and `scripts/install.ps1`.

> **Alpine / musl:** the musl binary links `libstdc++` and `libgcc` dynamically. Install
> them first: `apk add libstdc++ libgcc`.

For Nix, `nix profile install github:MarsAI-org/mars-agent` installs into the active profile.
Flake outputs: `packages.<system>.mars`, `overlays.default`, `nixosModules.default`, and
`homeManagerModules.default`; Home Manager can own `programs.mars.settings`.

Source builds need `git`, Rust, and Bun ≥ 1.3.14. The installer clones to `~/.mars/src`
(override with `MARS_SOURCE_DIR`), runs `bun run setup`, and accepts `--ref <tag|branch|commit>`.
PowerShell: `& ([scriptblock]::Create((irm https://getmars.eu.cc/install.ps1))) -Source`.

### Shell completions

Generated from live command metadata, so flags, model names, and `--resume` sessions stay current.

```sh
eval "$(mars completions zsh)"    # ~/.zshrc
eval "$(mars completions bash)"   # ~/.bashrc
mars completions fish > ~/.config/fish/completions/mars.fish
```

## Why Mars

| Lever | What it changes |
| --- | --- |
| **Model Combos** | One named profile for model roles, thinking level, fallback chains, and retry ceiling. [Details](#model-combos) |
| **Live Swarm** | A read-only coordinator spawns persistent workers on a shared board. [Details](#live-swarm) |
| **Declarative Swarm** | YAML or JSON specs become a DAG with leases, verification, and resume. [Details](#declarative-swarm) |
| **IDE wired in** | LSP runs through every write; DAP drives lldb, dlv, and debugpy. [LSP](docs/lsp-config.md) · [Debug](docs/tools/debug.md) |
| **Resilient routing** | Fallback chains, path-scoped model sets, and round-robin credentials. [Providers](docs/providers.md) |
| **Real browser, real desktop** | Chromium or Electron tabs via `eval`, plus native windows, input, and the AX tree. [Computer use](docs/computer-use.md) · [Browser](docs/tools/browser.md) |
| **Subagents and Agent Hub** | `task` fans out into optionally isolated worktrees and returns typed results; Alt+A steers, revives, or kills. [Agent Hub](docs/agent-hub.md) |
| **Memory and skills** | Retains facts, recalls them, and promotes lessons into managed skills. Backends: local, Hindsight, Mnemopi, or Sharpshooter. [Memory](docs/memory.md) · [Skills](docs/skills.md) |

### In the terminal

|  |  |
| --- | --- |
| <img src="assets/lspv.webp" width="430" alt="Mars TUI with TypeScript and Biome language servers active"> | <img src="assets/task.webp" width="430" alt="Mars task tool spawning two subagents with status cards"> |
| LSP wired into every write | Parallel subagents, typed results |
| <img src="assets/review.webp" width="430" alt="Mars code review card with ranked issues and a verdict"> | <img src="assets/ask.webp" width="430" alt="Mars structured multi-select question in the TUI"> |
| Ranked review, clear verdict | The agent asks when it should |

## Model Combos

A combo is a named profile: role-to-model assignments, an optional thinking level,
fallback chains, and a retry ceiling. Activate one and the whole session changes shape.

```sh
/combo                                      # launcher
/combo create daily anthropic/claude-sonnet-4-5 openai/gpt-5.1
/combo use daily                            # session-scoped
/combo retries daily 2
```

- `default`, `smol`, `slow`, `plan`, `commit`, `vision`, `task`, `advisor`, `tiny` — set once, reused everywhere.
- Activation is session-scoped: `use` applies the profile in memory, and leaving it restores your configured defaults.
- Manage profiles with `/combo create|edit|save|delete|rename|retries|test`; saved combos also appear in `/model` and Alt+P.
- Outside the TUI, `mars combo list|show|validate|use` inspects profiles. CLI `use` is a preview only; activate live with `/combo use <name>`.

## Live Swarm

`/swarm <prompt>` turns the session into a live coordinator. It reads the repository and
delegates; workers are persistent sessions with their own tool surface and, optionally,
their own worktree.

```sh
/swarm add rate limiting to the HTTP layer, then tests for it
/swarm board        # or Alt+S
```

- The coordinator runs read-only with four swarm tools; `swarm` adds workers, shows worktree diffs, lands branches, revives stalled workers, and manages tasks.
- The shared board carries tasks, `@name` and `@all` mentions, usage rollup, and `revive` for stalled workers.
- Board keys: `Ctrl+X` stops everything (land pending work first), `k`/`K` kills a worker, `l` lands a worktree branch, `m` posts.
- Manage the session with `/swarm on|off|status|mode|workers|board|runs|run|resume`.

## Declarative Swarm

For work worth repeating, write the graph down. `mars swarm` runs the same engine without
an interactive session.

```yaml
name: auth-refactor
goal: Extract token verification and add tests
mode: dag
maxConcurrency: 4
verificationChecks:
  - bun run check
workers:
  - id: backend
    agent: task
    model: "@default"
    tools: [read, edit, write, grep, glob]
    isolated: true
tasks:
  - id: extract
    title: Extract token verification
    description: Move verification into src/auth/verify.ts
    targetFiles: [src/auth/middleware.ts, src/auth/verify.ts]
    worker: backend
```

```sh
mars swarm validate ./swarm.yaml
mars swarm run ./swarm.yaml --dry-run
mars swarm run ./swarm.yaml --workers 4 --mode parallel
mars swarm list
mars swarm status <planId>
mars swarm resume <planId>
```

- DAG or pipeline mode. Tasks start when dependencies finish and their file leases are free.
- Verification checks run against each isolated branch before integration; failures retry with the check output attached.
- Completed branches merge in topological order. With `orchestrator.conflictResolution: "integrator-agent"`, a bundled subagent resolves conflicts.
- Token, request, and wall-clock budgets are enforced. Every run persists under `~/.mars/agent/swarms/<planId>/` with per-task logs.

## The toolbelt

Thirty-three built-ins — thirty addressable names plus three internal tools — live in one
namespace. Pin the active set with `--tools read,edit,bash`; the rest stay reachable through
`xd://` (`read xd://` lists, `write xd://<tool>` runs one when `tools.xdev` is enabled).

| Group | Tools |
| --- | --- |
| Files & search | `read` · `write` · `edit` · `ast_edit` · `ast_grep` · `grep` · `glob` · `find` |
| Runtime | `bash` · `eval` |
| Code intelligence | `lsp` · `debug` · `security_scan` |
| Coordination | `task` · `orchestrate` · `wait` · `todo` · `ask` |
| Desktop & web | `web_search` · `github` |
| Context & memory | `retain` · `recall` · `reflect` · `memory_edit` · `learn` · `manage_skill` · `checkpoint` · `rewind` · `context_notes` · `new_context` |

`browser` and `computer` are surfaces of `eval`, and `generate_image` / `tts` mount as
tool commands when enabled. Off by default: `github`, `security_scan`, `checkpoint`,
`rewind`, `ast_grep`, `context_notes`, `new_context`, `learn`, `manage_skill`, and the
memory tools. `find` appears when a judge model is available; `orchestrate` appears when
orchestrator mode is on.

The same path parser resolves internal schemes — `pr://`, `issue://`, `agent://`, `skill://`,
`ssh://`, `conflict://` — so `read pr://1428` looks like `read src/foo.ts`, and
`agent://<id>/findings.0.path` pulls a field out of a subagent's result.

`mars commit` reads the working tree and splits unrelated changes into atomic commits,
ordered by dependency; cycles are rejected before anything is written.

[Full tool reference →](docs/tools)

### Session controls

| Command | What it does |
| --- | --- |
| `/review` | Dedicated reviewer subagents rank findings P0–P3 with confidence, then give a verdict. |
| `/annotate code-review` | Pin notes to diff lines before reviewers run. [Rules](docs/slash-command-internals.md#12-bundled-command-note-annotate) |
| `/collab` | Put the live session on a relay and hand back a link and QR. [Collab](docs/collab.md) |
| `/vibe` | Direct persistent `fast`/`good` workers from a minimal director toolset. [Vibe mode](docs/vibe-mode.md) |
| `/fresh` | Reset provider stream state without changing the transcript. [Session operations](docs/session-operations-export-share-fork-resume.md#fresh) |

Six prose words retune a turn: `ultrathink`, `chillax`, `orchestrate`, `swarm`,
`workflowz`, and `jevify`. [Exact matching rules](docs/magic-keywords.md).

### Web search

`web_search` walks a long backend chain or pins one by name (`perplexity`, `exa`, `tavily`,
`brave`, `kagi`, `firecrawl`, `searxng`, and more). Site-aware extraction returns structured
markdown for GitHub, package registries, arXiv, Stack Overflow, docs pages, and CVE data
instead of stripped HTML. [Reference](docs/tools/web_search.md)

## Models & providers

**84 bundled providers. 6,000+ model entries. One `/model` away.** Direct APIs and
gateways, coding plans, and local engines: Anthropic, OpenAI, Gemini, xAI, DeepSeek,
Mistral, Groq, OpenRouter, Bedrock, Vertex, Azure, Cursor, Copilot, Kimi Code, Z.AI,
Qwen, Ollama, LM Studio, llama.cpp, vLLM, and dozens more. [Full list](docs/providers.md).

Nine primary roles route work by intent:

| Role | Use | Role | Use | Role | Use |
| --- | --- | --- | --- | --- | --- |
| `default` | normal turns | `smol` | cheap fan-out | `slow` | deep reasoning |
| `plan` | plan mode | `commit` | changelogs | `vision` | images |
| `task` | subagents | `advisor` | second model | `tiny` | tiny inference |

`--smol`, `--slow`, and `--plan` override at launch. `Ctrl+P` cycles configured models for
the active role; `/model` swaps the active model mid-session.

### Custom OpenAI-compatible providers

Declare anything that speaks `openai-completions` in `~/.mars/agent/models.yml`:

```yaml
providers:
  spark:
    baseUrl: http://192.168.10.223:8000/v1
    api: openai-completions
    apiKey: dummy
    models:
      - id: minimax-m3
        name: MiniMax M3
        contextWindow: 100000
        maxTokens: 32000
```

Run `mars models spark` to verify discovery, then choose it in `mars setup` or assign it
with `/model`. To skip the picker, set `modelRoles.default: spark/minimax-m3` in
`~/.mars/agent/config.yml`.

- **Fallback chains** — per-role or per-model chains under `retry.fallbackChains`; the next entry takes the rest of the turn and the primary restores on cooldown.
- **Path-scoped models** — prefix `enabledModels` and `disabledProviders` entries with `path:` to pin a model set to one repo tree.
- **Round-robin credentials** — stack API keys per provider; the runtime rotates with session affinity and per-credential backoff.
- **Custom protocols** — beyond `openai-completions`, the runtime also accepts `openai-responses`, `anthropic-messages`, `bedrock-converse-stream`, `google-generative-ai`, `google-vertex`, and the other wire formats listed in the provider reference.

## Architecture

```text
TUI · one-shot · RPC · ACP · SDK
              |
              v
agent runtime (TypeScript)
tools · routing · sessions · subagents
              |
              v
Rust core (in-process, N-API)
grep · shell · AST · edit · VCS · ...
```

Roughly 650,000 lines of Rust (non-blank, non-comment, `src/` only) across twelve
first-party crates — including in-process ports of bash, coreutils, sed and jq —
plus ~40,000 more in `crates/vendor`, link into one platform-tagged N-API addon. Search, shell, AST, highlighting, PTY, desktop control,
image decode, BPE counting, prediction, VCS, and voice all run in-process on the libuv
pool — no fork/exec on the hot path.

Contributor map: [docs/native-crates.md](docs/native-crates.md).

## Entry points

| Surface | Start it | Use it for |
| --- | --- | --- |
| Interactive | `mars` | Tool cards, previews, pickers, the full session. |
| One-shot | `mars -p "..."` | Scripted answers and CI checks. |
| RPC | `mars --mode rpc` | Non-Node hosts, process isolation. |
| ACP | `mars acp` | Zed and other Agent Client Protocol editors. |
| SDK | `@marsai-org/coding-agent` | Embedding the session in Node or TypeScript. |

The interactive TUI renders tool calls as cards, previews edits before they land, and
routes ambiguity through `ask`. The same picker surfaces over ACP. Alt+A opens
[Agent Hub](docs/agent-hub.md) to watch or steer the roster.

```sh
mars -p "list .ts files"
mars -p "summarize the staged diff" --approval-mode always-ask
```

```ts
import {
  ModelRegistry,
  SessionManager,
  createAgentSession,
  discoverAuthStorage,
} from "@marsai-org/coding-agent";

const auth = await discoverAuthStorage();
const models = new ModelRegistry(auth);
await models.refresh();

const { session } = await createAgentSession({
  sessionManager: SessionManager.inMemory(),
  authStorage: auth,
  modelRegistry: models,
});
await session.prompt("list .ts files");
```

```sh
$ mars --mode rpc --no-session
> {"id":"r1","type":"prompt","message":"list .ts files"}
< {"id":"r1","type":"response","command":"prompt","success":true}
> {"id":"r2","type":"set_model","provider":"anthropic","modelId":"claude-sonnet-4-5"}
> {"id":"r3","type":"abort"}
```

`mars --mode rpc-ui` adds tool cards, selectors, and dialogs as `extension_ui_request`
frames; `--no-ui` keeps extension dialogs off the wire. ACP routes tool I/O through the editor:

| Mars tool | ACP route |
| --- | --- |
| `bash` | `terminal/create` + `terminal/output`; `session/request_permission` when the policy prompts |
| `read` | `fs/read_text_file` |
| `write` | `fs/write_text_file` |

Full references: [docs/sdk.md](docs/sdk.md) and [docs/rpc.md](docs/rpc.md).

## Trust & philosophy

- Keep interactive, terminal-first UX for real coding work.
- Include practical built-ins: tools, sessions, branching, subagents, extensibility.
- Make advanced behavior configurable rather than hidden.

Opening a repository loads its project inputs by design: settings, extensions, hooks,
tools, commands, skills, rules, and project MCP configuration. Narrow that surface
without changing the trust model:

| Flag | Effect |
| --- | --- |
| `--config <file>` | YAML overlay; turn project MCP off with a nested key. |
| `--no-extensions` | Skip ambient extension discovery. |
| `--trusted-extension <path>` | Allowlist one exact extension file. |
| `--no-tools` | Disable built-in tools; project tool modules remain a separate surface. |

A flat `mcp.enableProjectConfig: false` line is ignored. Use the nested form:

```yaml
mcp:
  enableProjectConfig: false
```

Approvals are tiered (`read`, `write`, `exec`) and configurable with `tools.approvalMode`:
`always-ask`, `always-ask-cached`, `write`, or `yolo`. `tools.restrictedFolders` keeps
listed paths prompting even under `yolo`. [Approval reference](docs/approval-mode.md)

Everything is an extension: same tool API, command registry, hotkeys, and TUI primitives as the built-ins. On first run Mars inherits rules, skills, and MCP servers from `.claude`, `.cursor`, `.windsurf`, `.gemini`, `.codex`, `.cline`, `.github/copilot`, and `.vscode`. Ask for the missing piece, then `/reload-plugins`.
[Extensions](docs/extensions.md) · [Hooks](docs/hooks.md) · [Marketplace](docs/marketplace.md)

## Development

Fresh clones need workspace dependencies and the native addon before the source CLI starts.

```sh
bun run setup
bun run dev
```

`bun run build:native` after changing Rust crates or `packages/natives`. Nix users get the
pinned Bun and Rust toolchains:

```sh
nix develop
bun run setup
bun run dev
```

| Check | Command |
| --- | --- |
| TypeScript + Rust typecheck | `bun check` |
| TypeScript tests | `bun test` |
| Rust tests | `bun run test:rs` |
| Python tests | `bun run test:py` |
| Non-interactive smoke | `bun run dev -- --version` |

`nix build .#mars` builds the distributable package. Wayland screencast support is off by default; enable it with `mars.override { withWaylandScreencast = true; }`. Regenerate `nix/bun.nix` with `bun run gen:nix` after dependency changes — never edit it manually.

`/debug` opens tools for debugging, reporting, and profiling. Architecture and contribution
guidelines: [packages/coding-agent/DEVELOPMENT.md](packages/coding-agent/DEVELOPMENT.md).

## Packages

| Layer | Packages |
| --- | --- |
| Surfaces | [`coding-agent`](packages/coding-agent) · [`tui`](packages/tui) · [`stats`](packages/stats) |
| Runtime | [`agent`](packages/agent) · [`ai`](packages/ai) · [`catalog`](packages/catalog) |
| Native | [`natives`](packages/natives) |
| Sharing | [`wire`](packages/wire) · [`collab-web`](packages/collab-web) · [`browser-relay`](packages/browser-relay) |
| Memory & evaluation | [`mnemopi`](packages/mnemopi) · [`snapcompact`](packages/snapcompact) · [`metaharness`](packages/metaharness) · [`typescript-edit-benchmark`](packages/typescript-edit-benchmark) |
| Foundations | [`omptype`](packages/omptype) · [`utils`](packages/utils) |

### Rust crates

Twelve first-party crates, all behind `@marsai-org/natives`.

| Crate | Role | Crate | Role |
| --- | --- | --- | --- |
| **[pi-natives](crates/pi-natives)** | N-API `cdylib` | **[pi-shell](crates/pi-shell)** | embedded bash, PTY |
| **[pi-ast](crates/pi-ast)** | tree-sitter, ast-grep | **[pi-edit](crates/pi-edit)** | hashline edit engine |
| **[pi-walker](crates/pi-walker)** | parallel walker, scan cache | **[pi-vcs](crates/pi-vcs)** | Git and Jujutsu |
| **[pi-diff](crates/pi-diff)** | jsdiff-compatible diff | **[pi-vfs](crates/pi-vfs)** | injectable filesystem |
| **[pi-iso](crates/pi-iso)** | APFS, btrfs, ZFS, overlayfs | **[pi-voice](crates/pi-voice)** | audio, Opus, WebRTC |
| **[pi-predict](crates/pi-predict)** | word completion | **[pi-builtins](crates/pi-builtins)** | coreutils, sed, jq, grep |

## Contributing

Issues and pull requests are open to everyone. Open PRs are currently a **trial** — the previous vouch requirement is lifted while we evaluate open contributions, and it may return. See **[CONTRIBUTING.md](CONTRIBUTING.md)**.

## License

Mars is licensed under the [MIT License](LICENSE).

Third-party and vendored code remains under its respective upstream license. See [CREDITS.md](CREDITS.md), [packages/coding-agent/THIRD-PARTY-NOTICES.txt](packages/coding-agent/THIRD-PARTY-NOTICES.txt), [packages/natives/THIRD-PARTY-NOTICES.txt](packages/natives/THIRD-PARTY-NOTICES.txt), and component-local notices such as [crates/pi-builtins/LICENSE](crates/pi-builtins/LICENSE).

© 2025 Mario Zechner · © 2025-2026 Can Bölük · © 2026 Stencil Labs, Inc. · © 2026 MarsAI-org

_made for terminals that stay open_

- [Website](https://getmars.eu.cc)
- [GitHub](https://github.com/MarsAI-org/mars-agent)
- [Changelog](https://github.com/MarsAI-org/mars-agent/blob/main/packages/coding-agent/CHANGELOG.md)
- [Releases](https://github.com/MarsAI-org/mars-agent/releases)

## Credits

Mars is a fork of oh-my-pi by can1357, which is a fork of Pi by Mario Zechner. Both are
MIT licensed.

- [oh-my-pi](https://github.com/can1357/oh-my-pi) by [can1357](https://github.com/can1357)
- [Pi](https://github.com/badlogic/pi-mono) by [Mario Zechner](https://github.com/mariozechner)

Full attribution, including vendored and third-party notices, lives in
[CREDITS.md](CREDITS.md).
