# Local extensions

Everything under `agent/extensions/`. pi loads local extensions before npm
packages, in byte-sorted order (which is why `00-env.ts` has its prefix).
Packages are listed in [SETUP.md](../../SETUP.md) step 6.

| Extension | One line |
|---|---|
| [`00-env.ts`](#00-envts) | loads `pi.env` and `.env` before everything else |
| [`pi-book/`](#pi-book) | long-term memory as Markdown notes — [full doc](../memory.md) |
| [`microcall.ts`](#microcallts) | one-shot model calls as minimal isolated pi sessions — [full doc](microcall.md) |
| [`model-router/`](#model-router) | opt-in virtual model `router/auto` that picks a Go / GOAT model from a markdown policy — [full doc](model-router.md) |
| [`statusline.ts`](#statuslinets) | two-line footer with the real starship prompt |
| [`neat-render.ts`](#neat-renderts) | compact, Claude-Code-shaped transcript rows |
| [`local-llama-autodetect.ts`](#local-llama-autodetectts) | registers a running llama-server with its real limits |
| [`litellm-auto.ts`](#litellm-autots) | registers every model of a LiteLLM gateway — [recipe](litellm-auto.md) |
| [`eval/`](#eval) | persistent Python / JavaScript kernels as a tool |
| [`skill-manage.ts`](#skill-managets) | the model writes and improves skills; `/learn`, `/skill-review` |
| [`sudo-session.ts`](#sudo-sessionts) | `/sudo` for the bash tool |
| [`tmux-stream.ts`](#tmux-streamts) | live view of `pi -p` runs in tmux |
| [`read-guard/`](#read-guard) | trims a `read` only when it would overflow the context |
| [`compaction-continue/`](#compaction-continue) | opt-in watchdog for unstable endpoints |
| `t3-goal-activity/` | read-only T3 delegate status for `pi-better-goal` (local, not shared) |
| [`sudo-session/`](#sudo-sessionts) | sudo wrapper tests |
| [`strip-append-system.ts`](#strip-append-systemts) | keeps package-written guides out of the system prompt |
| [`base16-theme.ts`](#base16-themets) | base16/base24 YAML schemes as pi themes |
| [`herdr-agent-state.ts`](#herdr-agent-statets) | agent state for the herdr desktop integration |
| [`rewind-to.ts`](#rewind-tots) | `/rewind-to [n]`: back to just before an earlier prompt, in place |

## 00-env.ts

pi reads no env file, so switches that extensions read from `process.env` would
otherwise live in each machine's shell profile. Loads, later winning:

- `agent/pi.env` — shared, tracked, non-secret switches only
- `agent/.env` — this machine only, never tracked; secrets go here

A variable already in the environment wins — unless a parent pi exported it
(listed in `PI_ENV_FROM_FILES`), in which case it is reloaded from the files.
`KEY=value` lines, `#` comments, optional `export`, single or double quotes, no
interpolation. `/env` lists names and sources, never values.

## pi-book/

Recall at session start, capture after each run, a journal of recent sessions,
and search over pi's past sessions. Tool `memory`; commands `/remember`,
`/memory`. Everything is in [memory.md](../memory.md).

## model-router/

Registers `router/auto`, an opt-in virtual model that routes each request to
an OpenCode Go or Command Code model from `router.md`. Select it with
`/model`; it is not the default. The decider is `routerModel` in `router.json`
(default Command Code Jev). `/router status|explain|pin|model`. `/build-router`
drafts the policy as a regular turn. Details: [model-router.md](model-router.md).

## microcall.ts

`globalThis[Symbol.for("pi.microcall")]({ system, prompt, … })` runs one
isolated pi session: no extensions, skills, AGENTS.md or tools, in memory,
thinking off. Being a real pi session, its requests carry pi's own provider
headers — so it works with OpenCode Go, which rejects raw SDK traffic. Model
chain from `model-state.json` `"micro"`. `/microcall`, `/microcall test`.
Details and API: [microcall.md](microcall.md).

## statusline.ts

A two-line footer. Line 1: model · provider · thinking level (· session name)
and the other extensions' statuses. Line 2: the real `starship prompt` for the
cwd (minus its prompt character), then context in real token counts, tokens
in/out, prompt-cache hit rate, cost and the last reply's tokens/s.

- Context warns at a percentage *or* an absolute token count, whichever comes
  first — on a 1M window a percentage alone stays quiet far too long.
- starship never runs while drawing: it refreshes in the background.
- Narrow terminals drop whole segments, lowest priority first.

`settings.json` (all optional):

```json
"statusline": {
  "hide": [],
  "contextThresholds": { "warning": [70, 150000], "error": [90, 500000] },
  "separator": " · ",
  "starship": true
}
```

`/statusline` toggles it for a session. It replaced `pi-zentui`, whose footer
needed a local patch inside `node_modules`.

## neat-render.ts

Compact transcript chrome without wrapping any tool: it patches the render
methods of pi's tool, user-message and batch components, so it works for every
tool, including those of other extensions.

- startup dashboard with the current folder, Git status and tool and skill counts. Ctrl+O expands the lists. `/appearance zen` hides the dashboard.
- user messages as a `>` quote over a full-width fill strip (Claude-Code style)
- tool rows as call + outcome; running commands wrapped as `└ $ …`
- inline edit diffs; a pulsing bullet while a tool runs
- a bash command's leading `# comment` lines shown dimmed above the call
- thinking blocks as one opencode-style line: `● Thinking: <title>` while it
  streams, `▸ Thought: <title> · ~340 tokens` when collapsed, `▾ Thought: …` with
  the reasoning indented when open. Ctrl+T and clicks still toggle them; the
  title is a bold opening line or the first sentence
- Ctrl+O: an omp-style frame — syntax-highlighted command, `Output` divider,
  status in the bottom border

Env switches (all default on unless noted): `NEAT_RENDER=0` (off),
`NEAT_RENDER_CARD`, `NEAT_RENDER_ROWS`, `NEAT_RENDER_SPLIT`,
`NEAT_RENDER_BATCH=1` / `NEAT_RENDER_RULES=1` (restore batch headers / rules),
`NEAT_RENDER_PULSE`, `NEAT_RENDER_COMMENTS`, `NEAT_RENDER_HIGHLIGHT`,
`NEAT_RENDER_FRAME`, `NEAT_RENDER_FOLD_THINKING`, `NEAT_RENDER_THINKING`,
`NEAT_RENDER_INSET=n`.
Do not combine with other extensions that patch the same components
(`pi-tool-call-markers`, `pi-content-layout`, `pi-cc-extensions`).

## local-llama-autodetect.ts

Finds a running llama.cpp `llama-server` (`$LOCAL_LLAMA_URL`, else the
`local-model` baseUrl in `models.json`, else `localhost:8081`, then `8080`),
reads `/props` and `/v1/models`, and registers the `local-model` provider with
the server's real model id, context window, output limit, thinking levels and
image support. `/local-model` re-detects after you restart the server with
another model. Registers nothing when no server answers.

## litellm-auto.ts

Registers every chat model of a self-hosted LiteLLM-compatible gateway
(`/v1/model/info`) with its real context window, cached on disk and refreshed
in the background. The gateway URL comes from `~/.pi/secrets/litellm.url` (or
`LITELLM_BASE_URL`) and the key from `auth.json`; with neither, it does
nothing — safe on every machine. Recipe: [litellm-auto.md](litellm-auto.md).

## eval/

The `eval` tool: Python (`runner.py`, plain CPython — `python3` on PATH or
`EVAL_PYTHON`) and JavaScript (`kernel.cjs`, Node REPL semantics) in one
persistent kernel per language per session, so imports, data and functions
survive between calls. Trailing-expression values, top-level await, `!cmd` and
`%pip` in Python. A timeout or Esc interrupts the cell; a kernel that will not
stop is restarted and the result says its state is gone. `EVAL_TIMEOUT` (default
120 s). Modelled on oh-my-pi's `eval`.

## skill-manage.ts

A port of Hermes' skill machinery. The `skill_manage` tool lets the model
create, patch, edit and delete skills and their files; `/learn <topic>`
gathers sources and writes one skill; `/skill-review` codifies what the current
conversation taught (never automatic); `/skills-show`. Skills go to
`~/.pi/agent/skills/`, which is never tracked. Includes a deterministic
efficiency check for SKILL.md size and structure.

## sudo-session.ts

`/sudo` asks for the password once and wraps only the `bash` tool (read, write
and edit are untouched), keeping sudo valid with a periodic `sudo -v` until
`/sudo-off` or the session ends. Tools `request_sudo` / `revoke_sudo`; the
password stays in memory and is wiped on revoke or shutdown. Commands use the
cached sudo timestamp with closed stdin. A one-shot grant exists independently
of the optional saved password, so cached credentials work too. It is consumed
before execution, and its cached timestamp is invalidated afterward. An unused
grant expires when the agent finishes the prompt, on revocation, or at shutdown.

## tmux-stream.ts

In `pi -p` (no TUI) reasoning and tool calls are invisible until the run ends.
This mirrors them live into a tmux session — `tmux attach -r -t pi-stream` —
and logs them to `~/.pi/agent/stream/` (never tracked; logs hold session
content). `PI_TMUX_STREAM=0/1` forces it off/on, `PI_TMUX_SESSION` renames the
session, `PI_TMUX_MAX_RESULT` caps each tool result (default 4000 bytes).

## read-guard/

From little-coder (Apache-2.0, see its NOTICE). Trims a `read` result only when
keeping it whole would push the context past the window: the model gets the
first 30 lines plus a directive to use grep or a narrower range. Replaced
`pi-mono-context-guard`, which capped every read at 120 lines regardless.

## compaction-continue/

`@badliveware/pi-compaction-continue` is vendored because upstream is unmaintained.
Automatic watchdog turns **default off**. Set `"watchdog": true` in
`agent/settings.json` to enable them. Shared settings default to `false` for T3,
where its orchestrator and `pi-better-goal` own continuation. Enable it only where
unstable endpoints need this recovery.

Use `/watchdog on|off` or `/compaction-continue on|off`
to change the persisted preference. Disabling also clears pending nudges.
Run `/reload` after a preference change to apply startup behavior.
`compaction_continue_state` reads tracking events; its separate tracking file
does not control automatic recovery turns.

Generic prose-driven stall recovery is independent. Set `PI_CONTINUE_ASSISTANT_STALL=1` to opt in.
Pi 0.84.4 fixed the original compaction bug; generic repetition can need a bounded watchdog
on unstable endpoints.

`t3-goal-activity/` is machine-local because it implements a private integration
contract. It observes only T3 delegate IDs and status metadata. It does not start
or control a worker or a model turn. Its polling deadlines and notifications
follow `pi-better-goal` activity v1. Automatic goal continuation stays off until
the owner enables it explicitly.

## strip-append-system.ts

Some packages (kendex-built ones, such as `@vanillagreen/pi-background-tasks`)
use a postinstall script to write a usage guide into
`~/.pi/agent/APPEND_SYSTEM.md`, which pi appends to every system prompt. The
background-tasks guide is ~860 tokens that mostly repeat its tool
descriptions, and every `pi update` writes it back. This removes those marked
blocks from the prompt on each agent start. Your own text in the file is kept,
and the prompt is identical on every turn, so caching is unaffected.

## base16-theme.ts

Put a tinted-theming or stylix scheme in `~/.pi/agent/themes/<name>.yaml` and
select `"theme": "<name>"`; this writes the pi JSON theme next to it at load
time (so it works on first launch; `/reload` regenerates). base24 schemes use
their extra colours; the accent defaults to base09 and can be set with a
top-level `accent:` line. It never overwrites a hand-written or symlinked theme.

## herdr-agent-state.ts

Installed and overwritten by herdr's integration: reports the agent's state to
the herdr desktop app over its socket when `HERDR_ENV=1`. Do not edit it; put
custom hooks beside it.

## rewind-to.ts

`/rewind-to` goes back to just before an earlier prompt of this session, in
place — what `/tree` does when you pick a user message, without the tree. The
prompt comes back in the editor to change and send again; what followed stays
in the session as a side branch, so `/tree` can still reach it. `/rewind-to <n>`
skips the list and goes to the nth prompt of the current branch (1 is the
first). Files are not touched.

Agent Web UI's Edit and Retry use it over RPC (pi's RPC has `fork`, which starts
a new session, but no in-place move), and load their own copy with `-e`; when
both copies load, the second does nothing. It imports nothing, so the same file
works in oh-my-pi.
