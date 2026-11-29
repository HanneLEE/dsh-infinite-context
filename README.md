# dsh-infinite-context

A context-pressure sentinel for [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness).

Long sessions degrade before the host compacts them. This plugin reads the session's context pressure
(the model cannot see that number), nudges a handoff while quality is still good, and can carry an
**opt-in, auditable baton** into the next scheduled session.

The name is a goal, not a claim: **it does not enlarge the context window.** It moves work across
sessions so a long task can keep going without losing the plot.

## What it does

1. **Sentinel** — every model step, compare context pressure with two thresholds (37% soft, 40% hard).
   At the soft line it suggests writing down the current state; at the hard line it suggests a handoff.
   Neither message stops the current turn.
2. **Baton** — before opening the next session, store a small file (chain, who left it, when, and —
   only if you enabled it — the permission preset). The next session created by a schedule delivery
   adopts the chain, becomes its owner, and consumes the baton exactly once.
3. **Onboarding brief** — the adopted session receives a short checklist (read the handoff document,
   reconcile the task with the project documents, state scope before editing). You can replace the
   built-in brief with your own file.

It never writes the handoff document, never compacts, never changes the model, and never grants a
permission preset unless you explicitly turn that on with an allowlist.

## How it fits together

Long work has two different shapes, and they are easy to confuse:

- a **chain** — sessions handing work to each other as context fills;
- a **tree** — one supervisor session dispatching independent worker sessions.

This plugin owns the **chain handoff**. It does not create worker sessions, and it does not write
the handoff document — the agent writes that. The picture below shows where it sits.

The **task board** is not a separate subsystem: it is this chain itself. The task brief is its root,
and every handoff document is the chain's current state, carried forward by the next session. The
plugin stores the registry and the baton, not the board.

```text
0. TASK BRIEF
   goals · acceptance criteria · constraints
        │
        ▼
1. SUPERVISOR SESSION A (visible)
   handoff_register(chain)             ← plugin: registry + sentinel
   works; at 37% / 40% gets nudged     ← plugin: context pressure
   writes the handoff document         (the model writes it; plugin never does)
   handoff_stage(chain)                ← plugin: writes the baton
        │
        ├──────────────► 2. WORKER TREE (optional, headless)
        │                   independent sessions dispatched by the supervisor;
        │                   they are not children of A, so a handoff does not
        │                   kill them — the next supervisor can keep using them.
        │
        ▼
3. SUPERVISOR SESSION B (visible)      ← created by schedule(new_once)
   adopts chain + baton                ← plugin: register + consume + brief
   inherits the permission preset      ← plugin: only with inheritPreset + allowlist
   continues the same chain …          (repeat until the task is done)
```

| Layer | What it is | Who owns it | Plugin's role |
|---|---|---|---|
| 0 Task brief | The durable definition of the work: goal, acceptance, constraints; the root of the task board | You / the agent | None; the brief is referenced by the handoff document |
| 1 Supervisor | A visible session that owns one chain | You / the model | Watches pressure, nudges, keeps the registry |
| 2 Handoff document | State, lessons, task-to-spec mapping; written by the agent, not the plugin | The agent (model) | Never written by the plugin |
| 3 Baton | `{chain, owner, time, optional preset}` | Plugin | Writes it, consumes it exactly once |
| 4 Successor | The next visible session, created by a schedule delivery | Host `schedule` | Adopts, registers, injects the onboarding brief |
| 5 Worker tree | Independent headless sessions for parallel work | You / the model | None — this is outside the plugin |

**Why the chain and the tree are separate.** A handoff replaces the session that owns the chain; it
must not also destroy the workers. Worker sessions are therefore started independently (headless),
not as subagents of the supervisor: a subagent tree dies with its root session, while an independent
worker survives the handoff and can be picked up by the next supervisor.

### Pros

- **Continuity without compaction loss.** The next session starts clean and reads a human-sized
  handoff document, instead of inheriting a compressed transcript.
- **Auditable.** Every adoption writes one line to `relay.log`; the baton is consumed once and kept
  as `next.json.used-<session>`.
- **Least privilege by default.** Permission inheritance is off; enabling it requires an explicit
  allowlist, and a preset outside it refuses adoption.
- **Workers survive handoffs.** The tree is independent of the chain, so replacing the supervisor does
  not interrupt dispatched work.
- **Small and quiet.** No dependencies, no build step, no network access, no UI.

### Cons

- **It does not enlarge the context window.** The name is a goal, not a claim. The agent still has to
  write the handoff document, and that document is what carries continuity forward.
- **Continuity depends on what the agent writes.** The plugin can require a handoff, but it cannot make
  the agent record the right state, lessons, or task-to-spec mapping; a thin handoff is inherited as-is.
- **It does not create sessions or workers.** You (or the model) call `schedule_create` for the next
  supervisor and dispatch headless workers yourself; the plugin only manages the baton.
- **Adoption is narrow.** Only the first step of a session created by a schedule delivery can adopt;
  manually opened sessions and resumed sessions never do.
- **One owner per chain.** There is no automatic takeover; the current owner must hand off.
- **Inheritance is a security tradeoff.** Turning it on lets a successor session receive a preset;
  a misconfigured allowlist can over-grant.
- **No compaction, worker supervision, or UI.** The task board is not a missing feature: it is the
  chain of task briefs and handoff documents itself, kept as files rather than as a panel.

## Requirements

- DeepSeek Harness **≥ 0.2.2-rc.2** (declared in `dsh.engines.dsh`)
- Node.js ≥ 20 (the host runtime already satisfies this)

## Install

### A. From the plugin market index (recommended; one-click updates)

The index is a JSON file in this repository, served by jsDelivr:

```
https://cdn.jsdelivr.net/gh/HanneLEE/dsh-infinite-context@main/market/index.json
```

If jsDelivr is blocked for you, use the raw GitHub URL instead:

```
https://raw.githubusercontent.com/HanneLEE/dsh-infinite-context/main/market/index.json
```

jsDelivr caches `@main` for a while; if a new release does not appear immediately, wait or use
**refresh** in Discover.

1. Open **Plugins** in the DSH sidebar.
2. Under **Experimental plugins**, switch on **Custom plugin indexes**.
3. Open the **Discover** tab, add the index URL above.
4. Search for **Infinite context** and install it.
5. Reload the profile (or restart) and open a new session.

A version installed from this index keeps the `Update` button: publishing a new commit and updating
`market/index.json` is enough for users to upgrade.

### B. Directly from Git

```console
dsh plugin --profile web add github:HanneLEE/dsh-infinite-context#<40-character-commit>
```

Pin a full commit (not a branch or tag) if you want a reproducible install; that form is also the only
one the host can update later.

### C. From a release tarball

Download `dsh-infinite-context-<version>.tgz` from the repository's Releases page and install it:

```console
dsh plugin --profile web add https://github.com/HanneLEE/dsh-infinite-context/releases/download/v<version>/dsh-infinite-context-<version>.tgz
```

## Quick start

1. In the session that should own the work, call **`handoff_register`** (optionally with a chain name;
   the default is `default`). From now on this session receives the nudges.
2. When the hard nudge arrives, write your handoff document, then call **`handoff_stage`**.
3. Create the next session with a schedule delivery targeted at `new_once` (or `new`). The first step
   of that session adopts the chain, consumes the baton, and receives the onboarding brief.
4. The old session can stop; the new one is the owner.

Only sessions you registered are affected. Sessions started by a person, resumed sessions, and
subagent/worker sessions never adopt.

## Configuration

Defaults are applied automatically. To change them, add an override for the `infinite-context` row in
the profile's `cordis.patch.yml`:

```yaml
- id: infinite-context
  config:
    softRatio: 0.33
    hardRatio: 0.38
    inheritPreset: true
    allowedPresets: ['workspace-write']
```

| Key | Default | Meaning |
|---|---|---|
| `enabled` | `true` | Turn the plugin off without uninstalling it. |
| `stateDir` | `~/.dsh/handoff` | Where chains, batons, logs, and `PAUSE` live; one subdirectory per workspace. |
| `softRatio` | `0.37` | Soft nudge threshold. |
| `hardRatio` | `0.40` | Hard threshold; also auto-stores a baton when enabled. |
| `maxPerSession` | `4` | Maximum injected messages per session. |
| `autoStageBaton` | `true` | Store a baton at the hard line even if the model forgets `handoff_stage`. |
| `adoptTtlHours` | `12` | Batons older than this are ignored. |
| `inheritPreset` | `false` | **Off by default.** Allow an adopted session to receive a preset. |
| `allowedPresets` | `[]` | Required when `inheritPreset` is on; the adopted preset must be listed. |
| `obligationsFile` | `''` | Optional brief, relative to the workspace or absolute; empty uses the built-in brief. |
| `briefMaxChars` | `1600` | Maximum brief length. |
| `dryRun` | `false` | Read everything and log, but inject nothing and change no permission or baton. |

### State files

For each workspace, under `stateDir`:

| File | Purpose |
|---|---|
| `registry.json` | Chain name → owner session, when registered |
| `next.json` | The baton (renamed to `next.json.used-<session>` after adoption) |
| `relay.log` | Evidence for every adoption, baton, and dry run |
| `dryrun.log` | Threshold hits observed in `dryRun` |
| `PAUSE` | Create it to stop reminders, adoption, and both tools; delete it to resume |

## Safety

- **No permission escalation by default.** With `inheritPreset: false` the adopted session keeps the
  host's default permissions. Turning it on requires an explicit `allowedPresets` allowlist; a preset
  outside the list refuses adoption and is logged.
- **No hand-built messages.** Injected messages are built with the host's official
  `createUserMessage`; if that is unavailable the plugin disables itself rather than guessing the shape.
- **Adoption is narrow.** Only the first step of a session created by a schedule delivery can adopt,
  only with a fresh baton left by the current owner, only once, and never in a subagent/worker session.
- **One bad input never crashes a session.** Malformed registries, batons, and briefs are treated as
  absent; repeated exceptions disable the plugin until the host restarts.
- **No network access.** The plugin reads context pressure and local files only.

## Limitations

- It does not write, summarize, or compact the conversation; writing the handoff document is the
  model's job.
- It does not create sessions; the model (or you) calls `schedule_create` with `new_once`/`new`.
- It does not rename sessions or maintain handoff counters.
- Adoption requires the `schedule` delivery to be the session's first step; manually opened sessions
  never adopt.
- Preset inheritance needs the permission-preset service; profiles without it simply never inherit.

## Development

```console
node test/context.test.mjs          # 16 groups, no host required
```

Shape probe (run with the host's Electron Node, because it reads `app.asar`):

```powershell
$env:ELECTRON_RUN_AS_NODE='1'
& '<DSH install>\DeepSeek Harness.exe' test/shape-probe.mjs
```

Validate the market index:

```powershell
$env:DSH_INSTALL_DIR='<DSH install>\resources\app.asar\dsh\node_modules\@deepseek-ai\dsh'
$env:ELECTRON_RUN_AS_NODE='1'
& '<DSH install>\DeepSeek Harness.exe' scripts/validate-market.mjs market/index.json
```

## License

MIT
