# agy-crew — Full reference

Back to the [README](../README.md). See the [Chinese reference](REFERENCE.zh-CN.md).

## Modes and defaults

| Persona (skill) | Companion mode | What it is | Default model | Profile | Execution |
|---|---|---|---|---|---|
| `ask` | `ask` | Cheap zero-tool one-shot Q&A (~3s); doubles as the post-install smoke test | `gemini-4-hydrogen-low` | restricted (prompt-only) | synchronous — the answer comes back in the same call |
| `staffer` | `staffer` | General-purpose delegation without a specialist role or fixed output format; shared operational guardrails still apply | `gemini-4-hydrogen-medium` | unrestricted | background job — returns a job id |
| `researcher` | `research` | Deep survey with cited sources and explicit unverified-claims marking | `gemini-4-hydrogen-high` | unrestricted | background job — returns a job id |
| `reviewer` | `review` | Second-opinion verifier, two flavors routed by subject: code review (severity-ranked findings with `file:line` refs) and general review (multi-angle challenge of a plan, design, or decision) | `gemini-4-hydrogen-medium` | unrestricted | background job — returns a job id |
| `implementer` | `implement` | Well-scoped coding task; agy edits the working tree and can perform explicitly requested Git delivery | `gemini-4-hydrogen-high` | unrestricted | background job — returns a job id |

`lead` provides task orchestration guidance for the current agent, reusing the existing companion modes without adding a mode of its own; invoke `/agy-crew:lead` in Claude Code, `$agy-crew:lead` in Codex, `/skill:agy-crew-lead` in Pi, or `/agy-crew-lead` in OpenCode.

Execution style is fixed per mode and cannot be overridden by a flag. `continue` inherits the resolved mode's style (continuing an `ask` stays synchronous; continuing the others returns a job id).

Claude Code, Codex, Pi, and OpenCode surface the same personas, backed by one companion script (`companion/agy-companion.mjs`, Node stdlib only) and shared prompt templates (`templates/`). Invocation tokens: `/agy-crew-<persona>` on every harness once installed with `agy-crew install` (Codex lists these as `$agy-crew-<persona>`); through the plugin routes, `/agy-crew:<persona>` on Claude Code, `$agy-crew:<persona>` on Codex, `/skill:agy-crew-<persona>` on Pi, and `/agy-crew-<persona>` on OpenCode. Pi's manifest exposes only `pi-skills/`, generated mechanically from canonical `skills/` via `npm run generate:pi`. Generated skills use `agy-crew-` prefixes, rewrite sibling references, and append `templates/harness-compatibility.md` (directing the host to adapt missing tools to equivalent methods without dropping requirements, or ask for help). Job management (`wait`/`status`/`result`/`cancel`/`continue`/`setup`) lives in `jobs` (`agy-crew-jobs` on Pi and OpenCode) plus the companion CLI — ask for it in natural language ("is the agy job done?").

## The two-profile permission model

Every mode runs under exactly one of two profiles. **Every tool-using mode defaults to `unrestricted`**, so the plugin works out of the box with no allowlist and no setup; `--restricted` is the opt-in hardening flag. `--restricted`/`--unrestricted` override per call (`ask` is tool-free and forced restricted — it ignores both, and passing `--unrestricted` to it prints a note and proceeds restricted).

The profile for a run is resolved in this order: CLI flag > recorded conversation profile (when continuing) > per-repo policy ([`setup --restrict`](#per-repo-policy-setup---restrict)) > built-in default.

| | **unrestricted** (default: staffer, research, review, implement) | **restricted** (opt-in hardening; forced for ask) |
|---|---|---|
| agy invocation | `--dangerously-skip-permissions` | no permission skipping — fail-closed, every unlisted tool call is auto-denied |
| What agy can do | anything, including editing files and running commands | workspace file reads plus `git gh cat head ls grep find rg wc`, with five targeted git/gh deny prefixes (AGY permission rules) |
| Safety net | prompt-level guardrails (default-deny on irreversible/costly actions) + the tiered git guards below | agy stays inside agy's own permission enforcement |
| Typical use | the normal path: Q&A, surveys, reviews, coding tasks | hardened runs: untrusted input, or machines where skipping agy's permission prompts is unacceptable |

`--restricted` and `--unrestricted` are mutually exclusive; passing both is an error. Two things to know before hardening: `--restricted` is only useful once setup's allowlist is installed (otherwise agy denies its own evidence gathering and the run comes back empty), and some native tools ignore allow-rules in headless mode entirely — a restricted run can be thinner than an unrestricted one.

### Tiered git guards

The guards apply to **unrestricted runs only** and differ by mode:

| Mode | Inside a git repo | Not a git repo |
|---|---|---|
| `implement` | dirty workspaces are allowed. If the repo already has changes, the companion adds a short pre-run status summary to agy's prompt so it knows which paths were already touched and must treat them as user-owned work. The summary is capped; agy should run `git status --porcelain` and inspect diffs when ownership is unclear. Afterward the companion reports whether the workspace is clean, changed, or still dirty | warns that agy's edits cannot be reviewed or rolled back via git, then proceeds |
| `research`, `review` | never blocked, no clean-tree check. The worker snapshots `git status --porcelain` before the run and compares afterwards; if agy introduced changes, the result carries a warning listing the delta plus a rollback hint | nothing to compare — silent |
| `staffer` | same snapshot/report as research/review, but neutrally worded: a general task may legitimately edit files, so the delta is information for the caller ("verify the task asked for it"), not an accusation | nothing to compare — silent |

Silence is the normal case for `research`/`review`: the delta warning shows up only when agy touched the working tree, which the templates tell it not to do.

### Prompt-level guardrails: default-deny, prompt-opens

The `staffer`, `research`, `review` and `implement` templates deny irreversible or costly side effects **by default**:

- no commits, pushes, PR writes or history rewrites unless the task explicitly asks for that exact Git delivery;
- no deleting files outside the workspace;
- no side-effectful network calls;
- no commands that burn paid API quota or tokens (e.g. an e2e suite that bills a live API).

Scratch scripts go in a temp dir, and everything the run does inside the workspace stays git-revertible.

**The default is closed, not locked.** If your request explicitly authorizes one of those operations ("commit this", "open a draft PR", "run the e2e tests", "call the staging API"), agy does exactly what was authorized and reports what it ran — so pass such authorizations through verbatim when you delegate. `review` in particular may run read-only commands, scratch scripts and tests to verify a finding; what it must not do is modify tracked files, commit or push.

### Reviewing untrusted content

Under `unrestricted`, prompt injection is code execution. If you point `review` or `research` at content written by someone you do not trust — a PR from a stranger, a vendored dependency, an issue body full of instructions — text inside that content can tell agy to run arbitrary commands, and an unrestricted agy will run them.

Two mitigations, neither of them the default:

- **`--restricted`** — agy's own permission enforcement applies, so unlisted tools are auto-denied. Caveats as above: it needs setup's allowlist to be useful, the allowlist is prefix-matched rather than read-only, and native tools that ignore allow-rules may fail-close and thin out the review. It shrinks the blast radius; it is not a sandbox.
- **An isolated checkout** — review it in a throwaway clone, container or VM with no credentials worth stealing.

The default optimizes for the common case: your own code on your own machine. Untrusted input is the case where you should reach for one of the two.

### Optional hardening (setup)

`setup` is an optional companion management command handled by the `jobs` skill. Ask your host agent to configure agy's restricted mode when you need it. The command checks the `agy` binary and previews **evidence-gathering allow/deny rules** for `~/.gemini/antigravity-cli/settings.json`. Only after explicit confirmation does it back up the file and append the configuration. Default unrestricted tasks and tool-free ask do not depend on setup.

Two properties of these rules you should know before applying them:

- **It allows broad commands with a small deny list.** Setup keeps `command(git)` / `command(gh)` and adds deny prefixes for `git push`, `git reset --hard`, `git clean`, `gh pr merge` and `gh release delete`. [AGY evaluates deny before ask before allow](https://www.antigravity.google/docs/cli/permissions/); the companion only installs configuration, with no command parser or per-task allowlist. Existing allow/deny/ask rules are preserved. Applying setup to an earlier narrow configuration adds the broad grants shown in its dry run. These prefixes prevent common mistakes, not all irreversible actions: other argument arrangements, aliases, scripts, APIs and other allowed commands are not comprehensively covered. The setup is not a read-only boundary. A denied operation stays denied even if requested in the task; change the settings explicitly when needed.
- **It is global.** The file is `~/.gemini/antigravity-cli/settings.json`, so the rules apply to every `agy` run on the machine, not only to agy-crew jobs. That is the intended product path ("set up once, use everywhere").

Web search is not in the allowlist and does not need to be: on the tested agy (v1.1.13) `search_web` runs headless without an allow rule.

### Per-repo policy (`setup --restrict`)

If you want some modes to run restricted every time *in a particular repository* — say, a repo where you routinely review strangers' PRs — you can declare that once instead of remembering the flag:

```bash
setup --restrict review,research   # these modes default to restricted in this repo
setup --restrict none              # back to the built-in defaults
```

The policy is written to `<repo>/.agy-crew/config.json` and applied automatically (the run prints a note that the profile came from the project policy). Three properties:

- **Precedence.** Explicit `--restricted`/`--unrestricted` flags override the policy. Continuations without an explicit override inherit their recorded profile; new tasks use the repository policy or built-in defaults. `ask` is tool-free and always restricted.
- **Scope.** `.agy-crew/` is normally git-ignored, so the policy is a personal, per-machine preference — it is not shared with your team through the repo.
- **What it is not.** This is a run policy for consistency and accident prevention, not a security boundary: it feeds the same `--restricted` machinery, with the same caveats (needs the global allowlist, prefix-matched, some tools ignore allow-rules headless). For genuinely untrusted input, use an isolated checkout.

Note the two files are different things: the **allow/deny rules** (what a restricted agy may execute) is global by agy's design; the **policy** (which modes default to restricted) is per-repo by ours.

### Advanced: project-scoped permissions

If a machine-wide allowlist is too broad for you, agy also supports project-scoped permission rules (it treats them as highest priority) tied to its `--project` system. That would let you grant the evidence rules only inside the repos where you delegate.

Caveat, stated plainly: **the exact project-settings file path is undocumented and unverified against the current agy release**, so agy-crew does not write it and this document does not guess it. If you want project scoping, check `agy` interactively for where it reads project-level rules from, and configure it yourself. Until then, either accept the global scope or skip setup entirely — the default unrestricted profile bypasses agy's permission system rather than depending on it, and `ask` needs no allowlist at all; skipping setup only costs you the ability to harden a run with `--restricted`.

## Help and version

`agy-crew help` (also `--help`, `-h`) prints an overview of every command on stdout and exits 0; `agy-crew` with no arguments prints the same text on stderr and exits 1. `agy-crew version` (also `--version`, `-v`) prints `agy-crew <version>` and `agy <version>` (`agy not found` when agy cannot be run).

## Flags (uniform across modes)

| Flag | Meaning |
|---|---|
| `--job <id>` | (`continue` only) resume a specific recorded job's conversation with its original persona, model, and permission profile (works for background jobs and synchronous `ask-...` jobs) |
| `--model <id>` | explicit agy model (see `agy models`). Ids are effort-suffixed (`gemini-4-hydrogen-low`); the companion normalizes bare families (`gemini-4-hydrogen` + `--effort`) and the aliases `hydrogen`/`neon`/`carbon`, and rejects unknown ids pre-flight. Hydrogen is on every plan; Neon and Carbon only on some, and auto account selection moves a run off an account whose plan lacks the model |
| `--effort low\|medium\|high\|xhigh` | shorthand for `gemini-4-hydrogen-<effort>` |
| `--restricted` / `--unrestricted` | permission profile override (ignored by `ask`). `unrestricted` is the default for `staffer`/`research`/`review`/`implement`, so `--restricted` is the flag you actually reach for |
| `--restrict <modes\|none>` | (setup) per-repo policy: the listed modes default to restricted in this repository; `none` clears it. See [Per-repo policy](#per-repo-policy-setup---restrict) |
| `--json` | (review) schema-enforced JSON findings; default is free-form markdown. Meant for the code-review flavor |
| `--account auto|live|<name>` | which agy account runs the task (default `$AGY_CREW_ACCOUNT`, else `auto`). Accepted by `ask`, `staffer`, `research`, `review`, `implement`, `continue` and `restart`. See [Accounts](#accounts) |
| `--timeout <dur>` | Background worker hard limit (default 60m, maximum 120m). AGY receives the selected response timeout. For synchronous ask: AGY response timeout, default 2m |
| `--prompt <text>` | the task text as one argument. Quote it; whatever is inside is opaque |
| `--prompt-file <path>` | read the task text from a file — for long prompts, instead of shell quoting |
| `--stdin` | read the task text from stdin. Exactly one task source per call: `--prompt`, `--prompt-file`, or `--stdin` |

That table is the whole public surface. Continuation should use `continue --job <id>`; the legacy selectors (bare `continue`, `<mode> --continue`, and `--conversation <id>`) are deprecated, emit a stderr warning naming the `continue --job <id>` replacement, and will be removed in a later release. There is no flag for execution style — see the modes table above.

## Task text

This section is about the **companion CLI**, not about how you invoke a persona. You type your task as plain text after the slash command (`/agy-crew:reviewer Review PR #730`); the skill reads it and composes the `--prompt` call below. You never type `--prompt` yourself.

Every run command (`staffer`, `research`, `review`, `implement`, `ask`, `continue`) takes its task from **exactly one** of three sources:

```
ask       --prompt "what does git diff --check verify?"
research  --prompt-file /tmp/task.md
review    --stdin < /tmp/task.md
```

Giving two at once is an error (`task text given more than one way (…) — use exactly one`), and giving none is an error too.

**The opacity guarantee.** The companion parses the shell's argv once, exactly as the shell delivered it: it re-splits no argument, interprets no quotes, and inspects no byte of a task value. Your task reaches agy byte for byte — whitespace, quotes and newlines included — and flag-like text inside it (`--check`, `--json`, `--timeout`, an unknown `--whatever`) is prompt content, never a companion option. The same holds for `--prompt-file` and `--stdin` contents.

`--prompt` accepts a value that starts with `--` when it is a real sentence, meaning one that contains whitespace: `ask --prompt "--check means what?"` works. A flag-shaped value with no whitespace reads as a forgotten value and is rejected. `--` itself carries no special meaning; it parses as an unknown flag.

Value flags (`--job`, `--model`, `--effort`, `--timeout`, `--restrict`, `--account`, `--prompt`, `--prompt-file`, and deprecated `--conversation`) require a value. A missing one, an empty one, and — apart from the `--prompt` sentences above — a flag-shaped one are all errors, so `--model ""` is an error.

Each flag is its own argument. Flags packed into a single quoted string (`review "--restricted Review PR #730"`) are an error that names the fix rather than a guess at where the flags end and the task begins.

## Review is prompt-based

`review` takes a subject description and gathers the evidence itself with the tools it has (`gh pr view`/`gh pr diff` for PRs, `git diff`/`git log` for refs and the working tree, reading files for patches). There is no flag that hands it a diff; describe the subject in the prompt instead:

```
review --prompt "Review PR #730"
review --prompt "Review the current working tree"
review --prompt "Review changes against master"
review --prompt "Review the patch at /tmp/change.patch"
```

An empty task string is an error — `review` needs a subject. If the subject is ambiguous, agy is instructed to report the ambiguity rather than guess at what you meant.

The review template itself is a neutral skeleton (reviewer stance, evidence discipline, guardrails). Everything flavor-specific — the evidence-gathering menu, review axes, severity ranking, and output format for code reviews; the multi-angle challenge framing for plan/decision reviews — travels in the task string, composed by the `reviewer` skill from `skills/reviewer/references/{code-review,general-review}.md`.

## State and background jobs

**Output split.** stdout carries the result and any guard warning about the working tree; the `[agy-crew]` telemetry line (mode, profile, model, duration, tokens, conversation id, account) goes to stderr, and for background jobs into `jobs/<id>.log`. Telemetry is metadata for the calling agent — it is not part of the deliverable and is not stored in `jobs/<id>.result.md`.

`staffer`, `research`, `review` and `implement` return stable job handles promptly. Default flow: prepare the prompt, dispatch, wait for the final result, then validate as needed. While running, do not proactively observe, read logs or inspect intermediate artifacts, including for routine updates. Observe progress only when the user explicitly asks; diagnose after a failure or a result requiring intervention. Each detached worker continuously drains AGY `stream-json`, even with no observers. There is no additional daemon or scheduler.

- `wait [id] [--timeout <dur>]` waits for completion or its wait timeout. Completion delivers the existing result; soft expiry returns a JSON observation snapshot directly and leaves execution running. Ordinary tool activity does not end the wait early. Bare wait defaults to 100s; skills recommend an explicit 10m wait. On exit 2, wait again for the same job without extra progress checks; the returned snapshot does not require intervention.
- `observe [id]` always returns bounded JSON (at most 8 KiB): current progress while running; terminal status, result path/availability and collection instructions when finished. Error/canceled/crashed states include bounded diagnostic and recovery metadata, never the full report. It reads job state independently of any wait, without resetting deadlines or consuming another observer’s history.
- `inspect [id]` is the human-facing live viewer: a resident, tmux-style full-screen window (needs a terminal). Tab 0 is the **Jobs** page, which lists recent jobs, running first, and says `No tasks currently running.` when there are none. Every running job gets its own tab automatically, including jobs started after the window opened; the tabs tail the job's raw event stream, laid out like a coding harness: each tool call is a `● Bash(git status)` header (`Read(path:1-40)`, `Update(path)`, paths relative to the job's cwd) with its result under `⎿` (output cut to three lines and a `… +N lines` count, the duration at the end, an edit's `+a −b lines` and a small red/green diff, a command's non-zero `exit N` in red and counted as an error, a plan update as `Plan(2/8)` listing its steps the first time and afterwards only those whose status changed; agy's event stream carries only the path of an edit or write, so those read `edited` / `written` without the content), and the model's reply text as `●` blocks with its Markdown rendered when there is colour (headings, bold/italic/strike, inline code, links (only the label shows and the terminal makes it clickable through OSC 8; inside tmux set `terminal-features 'xterm*:hyperlinks'`; `AGY_CREW_LINKS=text` spells the address out instead; only http(s) and mailto addresses are linked; any other link, such as the `file://` paths reports are full of, shows just its label), lists, quotes, rules, table rows, and fenced code behind a `▏` gutter; the source is left as is with `--no-color` or off a terminal), with a status line (an icon and a few characters per field: state, job id, model `◆`, account `@`, last tool `›`, tokens `↓↑`, tool calls `▶`, errors `✘`, elapsed; it always fits the window, shortening the id and then dropping the least useful fields). Status is coloured throughout (Jobs page, tab marks, status line); the bar and the selected row get a background chosen for the terminal's colour depth. The window never exits on its own: finished jobs stay as tabs, and an idle window waits for the next job. Keys: `Tab`/`←→` switch, `0`–`9` jump, `↑↓` `PgUp` `PgDn` `g` `End` scroll (or move the selection on the Jobs page), `Enter` opens the selected job from the Jobs page (also finished ones), `x` closes a tab, `q`/Ctrl-C quits. The mouse works too: the wheel scrolls a job's output (or moves the selection on the Jobs page), and a click switches to a tab or opens a job from the Jobs page. While mouse reporting is on the terminal's own text selection is off; hold Shift while dragging to select and copy as usual, or press `m` (or start with `--no-mouse`) to turn mouse reporting off. Reporting is always switched off again on exit. `inspect <id>` starts on that job's tab. It merges the jobs of every git worktree of the repository (each worktree keeps its own `.agy-crew/`, so an agent working in an auto-created worktree leaves its jobs there): jobs from another worktree are marked `⎇ worktree-name` in the Jobs page and status line, a bare `inspect` picks the newest job of any worktree, and `--here` restricts the view to the current worktree. A corrupt `state.json` in one worktree is skipped with a warning. It is read-only: it never writes state, does not affect `wait`, and quitting never cancels or signals a job. A job that finished warning-free has no raw stream left (see below); its tab says so and points to `result`. `--plain` (also implied by `--no-follow` or by a non-terminal stdout) is the scriptable form: it prints one job's log, following it until the job ends, and exits with the job's code (0/3/4/5); `--no-follow` prints what exists and exits, `--no-color` disables colour. Agents should keep using `wait`/`observe`; `inspect` is for people.
- `status [id]` lists jobs (including synchronous `ask-...` jobs) or shows state and a bounded diagnostic log tail. `result [id]` reprints stored output; with no ID, `wait`, `result`, `observe`, and `inspect` skip synchronous `ask` jobs in favor of the latest background job unless only `ask` jobs exist.
- `cancel <id>` requests cancellation and returns success after the worker stores its report and publishes `canceled`. It preserves crash diagnostics and never signals an unverified stored PID. Legacy jobs without a cancellation channel fail explicitly. A cancellation error requires checking the job and logs; it does not establish that execution stopped. Interrupting a wait does not cancel the worker.
- `continue --job <id> --prompt "..."` resumes the recorded job's conversation with its original mode/model/profile and creates a linked new job (continuing an `ask-...` job stays synchronous in the foreground and records a new `ask-...` job ID). Legacy selectors (`continue --conversation <id>`, bare `continue`, `<mode> --continue`, `<mode> --conversation <id>`) are deprecated and print a stderr warning naming the `continue --job <id>` replacement.
- `restart <id>` explicitly relaunches the original task/configuration without a conversation, linked to the original job. Inspect partial workspace changes with `git status` and `git diff` before either recovery action. New runs regenerate workspace context. Legacy specifications label historical snapshots and append current context.

Continuation/restart can be invoked from any directory within the same worktree and execute in the original cwd. `continue` rejects unknown job IDs or unrecorded conversation IDs without launching AGY or searching other worktrees. Continuing a conversation whose job is still running is refused with exit 1 and the job ID and status; the follow-up is not queued, and the caller waits or cancels first. For continuation, explicit model/profile flags override the recorded values; otherwise those values are inherited. A new recovery budget defaults to 60m unless overridden.

Exit codes for wait/observe/status-with-id: **0** done, **2** running, **3** error/crashed, **4** canceled, **5** attention (resumable timeout), **1** command error. `result` also exits 5 for attention; its legacy exit behavior for other states is unchanged. Observe exit 0 means the job is finished, not that its report was delivered. Collect an already pending wait session; otherwise call result. Wait/result keep their existing full-result contract. A `done` status means invocation and response delivery ended, not that the task was accepted. Successful calls with warnings include an 8 KiB log tail on stderr and the full-log path; native status and exit code are recorded in that log. The orchestrator assesses completion and inspects further only when needed. Intermediate tool errors are retained internally and are not automatically promoted to warnings in successful delivery. A running snapshot contains timestamps, elapsed time, the latest five tool activities with input/output excerpts and the latest response text merged by step. Unknown states, incomplete text and truncation are labeled; a tool finishing is not proof of useful progress. UTF-8 JSON budgets are 1 KiB per activity, 2 KiB for text and 8 KiB total. For a user-requested progress answer or diagnosis after failure/required intervention, read bounded `details` excerpts only if the returned information is insufficient.

The worker passes the selected timeout to AGY and independently enforces an overall limit including initialization: default 60m, configurable up to 120m with launch `--timeout`. If response text arrived before hard-expiry cleanup, it is delivered with a warning; an empty or absent response needs attention when a conversation is known, otherwise it remains a failure. Wait/observe cannot renew it. Without a response, hard expiry produces `reason=hard_timeout`; native `finished_reason=print_timeout`, or in legacy output an explicit TIMEOUT status or AGY's exact `ERROR` plus `timeout waiting for response`, produces `reason=response_timeout`. A known conversation yields `status=attention` and exit 5; without one the status is `error`. Reports retain the last snapshot, logs, original configuration and pre-run/current workspace status (porcelain cannot detect content changes to an already dirty file; inspect diffs). Recovery metadata includes `requires_user_confirmation`, `suggested_timeout` (double the previous timeout, capped at 120m for background jobs) and an exact continuation command. At the ceiling, narrow the task. Calling agents must ask whether to continue or stop and inspect, and recover only after explicit user confirmation. Explicit recovery creates a linked new job with a fresh budget, preserving the old terminal record; the companion never retries automatically.

Wait is silent until completion or soft expiry. Only an explicit user progress question warrants observation while running; keep the pending wait open and do not turn the question into recurring checks. Host session collection (such as Codex `write_stdin`) retrieves the pending command’s output, which may include a soft-expiry snapshot; it does not independently read AGY progress. Prefer background completion delivery or a long supported blocking wait. Avoid short empty polls, sleep/observe loops and progress queries for routine updates.

Use one independent background wait per job where the harness supports it, never serialize multiple jobs in one shell. Otherwise use the longest practical wait within the host's tool-call limit. Completion ends an outstanding wait, but the outer harness controls when the model receives it. Bash + skills cannot universally wake an idle model; a timer instruction alone does not schedule another invocation.

Per-repository state lives in `<repo>/.agy-crew/`. `state.json` stores conversations, configuration history indexed by conversation ID (including foreground ask), and lifecycle records, protected by short write transactions; observation reads remain read-only. `config.json` holds optional permission policy. Each job has a spec, diagnostic log, result, final status sidecar, raw stdout (`.events.jsonl`) and atomically published bounded snapshot (`.progress.json`). Raw records may include unknown/malformed events. Missing activity files on legacy jobs yield a status-only snapshot.

After warning-free success, results and metadata become durable before the raw stream/snapshot are deleted. Failures, cancellation, hard timeout and warning results retain intermediates. Results, diagnostic logs, conversation metadata and AGY's own conversation storage are retained. Readers racing with cleanup recheck terminal state: observe returns terminal metadata; wait returns the result. Observe never reads result-file contents, even after successful intermediates have been deleted. Crash-without-result reports include dispatch/worker-start evidence, process IDs, log existence/size and next-inspection/recovery commands without copying prompts or environment values.

### Native result diagnostics

New runs keep agy's own outcome under `agy` (`exit_code`, `status`, `finished_reason` from agy 1.4.11+, up to three bounded `AGY_ERROR` records from agy 1.2.6+ with `status`, `error_code`, `code_kind`, `retryable`, `error_id`, and `denied_actions`, the tool calls agy denied on its own in headless mode) in job state, terminal status sidecars, failure diagnostic packets and terminal `observe` JSON (within the 8 KiB observe budget; `short_error` stays in the raw log). When native warnings or errors occur, foreground calls and `wait`/`result` also print `[agy-crew] native_result: <JSON>` on stderr; normal warning-free runs stay quiet. A nonempty response with a `finished_reason` (`print_timeout`, `interrupted`, `error`) follows the `done_with_warnings` contract and keeps intermediates; without response text, an explicit `print_timeout` takes the `response_timeout`/`attention` path, while other explicit reasons and structured API errors (such as `DEADLINE_EXCEEDED`) outrank legacy timeout or flag-compatibility text. agy can auto-deny a tool call and still report `SUCCESS` with exit 0: a nonempty answer then gets a warning that it may be incomplete, and an empty one fails naming the denied tools. `retryable` is evidence for the host only and never triggers a retry. If `agy` is missing, or rejects an option or output format without a structured API error, the companion asks `agy --version` once and says how to install or update agy (`agy update`, or your package manager if agy came from a package); updating agy-crew does not update agy.

### Keeping `.agy-crew/` out of git

Automatic since 0.4: when the companion creates `.agy-crew/` for the first time in a repo, it appends `.agy-crew/` to `.git/info/exclude` (repo-local, untracked) unless the path is already ignored. It never touches the tracked `.gitignore` — the state directory is local scratch, and adding it to a shared, committed file would change the repo for everyone else.

## Accounts

The account pool lets concurrent jobs run on different agy accounts and tracks quota per account and per quota pool. It is global to the user, not per repository.

**Two kinds of account.**

- **live** is the user's own agy login (`os.homedir()`, whose credential may sit in the OS credential store). It is never part of the pool: `auto` never picks it, it never lends a credential and never borrows one. It is used only when requested with `--account live`, or when the pool has no enabled account. An empty pool therefore behaves exactly as 0.8.0 did.
- **Pool accounts** are named, private HOME directories at `~/.agy-crew/accounts/<name>/home/`, each holding a file-backed agy token at `home/.gemini/antigravity-cli/antigravity-oauth-token` (or `antigravity-oauth-token-unified`). Names match `^[a-z0-9][a-z0-9._-]{0,31}$`; `live` and `auto` are reserved. An account's email is read from the token's `id_token`, and the same email cannot be added twice.

Every agy process for a pool account runs with its own HOME (and `USERPROFILE` on Windows) plus SSH-style environment markers (`SSH_CONNECTION`, `SSH_CLIENT`, `SSH_TTY`) that make agy store its token in a file instead of the OS keyring. Live runs use the unchanged environment.

### Commands

| Command | Effect |
|---|---|
| `accounts list [--json]` | Aligned plain-text tables. First, name, email, state (`ready`, `busy n`, `held`, `cooling`, `needs login`, `disabled`) and last use as a relative time (`9m ago`, `never`), plus a `PARALLEL` column with the account's concurrent agent-run limit, plus, only when the pool is empty, a `live` row (`your own agy login, never pooled`) as a reminder that runs then use your own agy login. Then a quota table, one row per account: `LAST` (last use: `now`, `12m`, `3h`, `2d`, `-`), the account name right against its quota, then `GEMINI 5H`, `7D`, `CLAUDE 5H`, `7D`. Each window is a 13-column cell: a 5-character line (heavy `━` for what is left, a half stroke `╸` per 10%, light `─` for what is used; never full below 99.5%), the remaining percent and the time to reset without decimals (`━━━╸─ 71%  2h`; minutes, hours or days); a full window, or one whose reset time has passed, is only the full line `━━━━━`, a missing one a dim `-`. `claude` is the `other` pool of `pool.json`. A terminal narrower than 80 columns, or a name so long that a row would not fit strictly under the width (non-terminal output counts as 80 columns), gets the account name over one row per pool instead. An account whose last refresh failed, or that a stopped refresh did not reach, shows its last data with that data's age in `LAST` (`3h ago`) and, in `refresh`, sinks below the others, in their own order (`refresh` otherwise puts accounts with gemini 5H and claude numbers first (paid), then those without claude (gemini only), then those without gemini 5H (free: gemini 7D only); within each group the most gemini left comes first, by the tighter of its two windows, then the most claude; `accounts list` keeps the account order); an account whose credential is on loan shows `in use`; an account an interactive `start` is holding is marked `*` and is never moved down. Each failure adds a line under the table (`! a  expired · run accounts login a`, `! b  timeout 20s`). The first table is coloured too: names bold, state by colour (`ready` green, `busy`/`cooling` yellow, `shared`/`held` cyan, `needs login` red), email, last use and parallel dim, and a disabled account greyed out whole; the COOLDOWNS section has a bold header, dim family and yellow time. Quota colour (off with `NO_COLOR` or off a terminal): 50% and up green, 25-49% plain, 10-24% yellow, under 10% red, full windows dim green, secondary text dim. In `accounts list`, when the oldest healthy snapshot is more than ten minutes old, a line `cached 3h ago · run agy-crew refresh` is added; accounts without a snapshot show `not refreshed`. Finally a `COOLDOWNS` section listing each active cooldown's family and `until <time> (in <duration>)`, omitted when there are none. `--json` adds each account's `parallel` limit |
| `accounts login <name>` | Interactive sign-in for a new account, or a re-login of an existing one. See [Login](#login) |
| `accounts import <name> --home <dir>` | Copy the token (and `settings.json` when present) from an existing HOME-shaped directory, such as an agy-cli-manager account directory (`~/.agy-cli-manager/accounts/<name>`). Same email and duplicate checks as login. Refuses the live home |
| `refresh [<name>...] [--all] [--json]` | Refresh quota snapshots via `agy -p /usage` and print the quota table and `COOLDOWNS` section. By default only refreshes accounts used since their last refresh or not refreshed within 7 days; `--all` forces all accounts; naming accounts refreshes those. See [Quota snapshots](#quota-snapshots) |
| `accounts enable <name>` / `accounts disable <name>` | Include or exclude an account from selection. Disabled accounts also never lend |
| `accounts start-home [shared\|real]` | Which HOME `start` runs agy in. Without an argument, print the current one; unset means `shared`. `--real-home` / `--shared-home` on `start` override it for one session |
| `accounts parallel <name> [<n>]` | How many agent-dispatched runs may hold one account at once. Without `<n>`, print the current limit. With `<n>`, set it (1–64); unset means 1. It does not require an idle account and does not touch its token. Interactive `start`/`omp` still hold the account exclusively, and a credential on loan ignores the limit |
| `accounts cooldown clear <name> [--family <f>]` | Drop the recorded cooldown for an account, for one quota pool (named by any family in it) or for all |
| `accounts cooldown record <name> --family <f> --retry-at <time>` | Record a quota cooldown observed outside agy-crew, until the given ISO 8601 time. A time already past, or earlier than a cooldown in force, changes nothing. `--json` prints `{ "cooldown": ... }` with the cooldown now in force |
| `accounts hold acquire <name> --pid <pid> [--family <f> [--borrow]] [--json]` / `accounts hold release <id> [--json]` | Keep agy-crew off an account while another process uses its credential. See [External holds](#external-holds) |
| `start [<name>] [--model <id>] [--real-home\|--shared-home] [-- <agy args>...]` | Run agy interactively in this terminal, in the current directory, in the shared home (or your real HOME, see [Interactive sessions](#interactive-sessions)) with the credential of `<name>` or, without one, of an idle account with quota. See [Interactive sessions](#interactive-sessions) |
| `omp --use-at-my-own-risk [<name>] [--family <f>] [-- <omp args>...]` | Run omp on one held pool account. The flag is required: the bundled omp extension is written to `~/.omp/agent/extensions/agy-crew-omp.ts` for this run and removed when omp exits. `install` neither writes it nor overwrites a file the user placed there |
| `accounts rename <old> <new>` | Rename an idle account: its directory, cooldowns, quota snapshot and conversation bindings move with it. Refused while the account is in a lease or loan, lends the shared session, or the new name is taken or invalid |
| `accounts refresh-email [<name>...] [--json]` | Re-read each account's email from its token file (offline; run `agy-crew refresh` first to have agy renew the token) and update the pool record. Reports `updated`, `unchanged`, a missing token, a token without an email, or an email another account already carries (the record is then left alone) |
| `accounts remove <name> [--yes]` | Without `--yes`, print what would be deleted and exit 0. With `--yes`, delete the account directory, its cooldowns, quota snapshot and conversation bindings, and report how many conversations became unusable. Refused while the account is in a lease or loan |

`--json` prints machine-readable output. These commands exit 0 on success and 1 on error. They never create per-repository state, so they work from any directory.

### Login

`accounts login <name>` is **interactive**: agy opens a browser sign-in. Run it in your own terminal, not through an agent. A new account is enrolled in a staging directory (`~/.agy-crew/enroll/<random>/home`) and moved into place only after it passes the checks below; a re-login works inside the existing account directory after backing up its token (and is refused while the account is in a lease or loan).

1. The companion prints instructions, then runs `agy --log-file <dir>/agy-crew-login.log` with the terminal attached. Exit agy once its prompt appears.
2. The log must contain `Using file-based token storage`, and the token file must exist. Otherwise the login fails (a new account's staging directory is deleted; a re-login restores the backup).
3. A duplicate email of another account fails. A re-login must yield the same email as before, or it fails and restores the backup.
4. A new account's `settings.json` permissions are seeded from the live settings file when it exists. A successful login clears the account's `needs login` marker.

### Choosing an account for a run

`staffer`, `research`, `review`, `implement`, `ask`, `continue` and `restart` accept `--account auto|live|<name>`. The default is the `AGY_CREW_ACCOUNT` environment variable, then `auto`.

| Request | Behaviour |
|---|---|
| `live` | The user's own login |
| `<name>` | That account. Fails if it is unknown, disabled or needs login. If it is cooling for the model's quota pool, fails with its `retry_at` and a suggestion to use `--account auto` or a model from the other pool |
| `auto` | With no enabled pool account, live. Otherwise the best candidate below |

**Selection ranking for `auto`.** A candidate is an enabled account that is not part of a credential loan, with a token file, no authentication error, no active cooldown for the model family, no cached Cloud Code snapshot reporting zero remaining quota for the family's quota pool with a reset time in the future, and fewer active leases than its parallel limit (`accounts parallel`, default 1). Candidates are ranked by:

1. fewest active leases (an idle account beats a busy one);
2. highest known remaining quota fraction (the lower of the short and weekly windows, compared in 5% steps so that accounts that are about equally full rotate by least recent use; unknown ranks after any known value above zero);
3. oldest `last_used_at`;
4. insertion order.

If there is no candidate, the run fails with reason `quota_exhausted` (or `upstream_unavailable` when every account is cooling only because of 503s), listing each account's earliest `retry_at` and suggesting `--account live` or another model. When every usable account is instead busy, it fails with reason `busy` and lists the slots in use. Concurrent agent-dispatched runs share one account only after `accounts parallel <name> <n>` raises that account's limit above 1; an explicit `--account <name>` at its limit is refused the same way. A credential on loan is always exclusive: both lender and borrower are skipped and the limit admits nothing until the loan ends. Interactive `start`, `agy-crew omp`, external holds and credential loans require a completely idle account.

Selection and the lease that marks the account busy are taken in one locked update, and released when the agy process ends. A lease whose process died is dropped automatically.

**Conversations stay bound to their account.** The first time a conversation id appears, it is recorded against the account. `continue --job`, `--continue` and `--conversation` use the bound account; naming a different one is an error (`conversation <id> belongs to account <x>`). Conversations created before the pool existed are treated as live. `restart` creates a fresh conversation, so it selects an account again.

### Model families, quota pools and cooldowns

A **model family** is the model id without its trailing effort suffix (`minimal`, `low`, `medium`, `high`, `xhigh`, `max`): `gemini-4-hydrogen-low` belongs to `gemini-4-hydrogen`. Cloud Code reports quota in two **quota pools**: `gemini` (families starting with `gemini`) and `other`.

When a run fails with agy's quota error (`RESOURCE_EXHAUSTED` together with `Individual quota reached` or `Weekly quota reached`), the companion records a **cooldown keyed by account and quota pool** (`<name>|gemini` or `<name>|other`, so every Gemini family shares one). `retry_at` is the current time plus the parsed `Resets in` text (a sequence of `<n>d`, `h`, `m`, `s` tokens such as `2h3m`, `1d 4h` or `45s`), or plus **60 minutes** when the text cannot be parsed. Cooldowns expire on their own and can be cleared with `accounts cooldown clear`. The other quota pool on the same account stays usable. Cooldowns an older version recorded per model family move to their pool the next time the pool state is updated, keeping the one that ends last. `--family <f>` on the `cooldown` and `hold` commands takes any family or pool name; it is mapped to its pool.

The run then recovers, with at most three extra attempts:

- **No conversation id yet and the account was chosen by `auto`**: the lease is released, another account is chosen and the same prompt is retried (failover).
- **A conversation id is known and the conversation is bound to a pool account**: a credential loan is attempted (below). If a lender exists, the run continues with the prompt "Your previous turn stopped because the account hit a quota limit. Continue the same task from where you stopped; do not repeat finished steps."
- **Otherwise the run fails** with reason `quota_exhausted`. A background job gets status `attention` when a conversation id exists and `error` when none does; its result includes `retry_at` and recovery text (`continue --job <id> after <retry_at>`; a credential loan is used automatically once another pool account is idle). A foreground run dies with the same information, exit 5 when a conversation id exists, otherwise 1. Further continuation is the caller's decision; the companion does not loop.

**Upstream 503 (`upstream_unavailable`).** When agy gives up with `UNAVAILABLE (code 503)` or `No capacity available for model ...` (it has already retried about eight times, roughly two minutes), the companion records a short cooldown for that account and family, **3 minutes** and with reason `upstream_unavailable`, so the next selection, in this run or a separate one, picks another account. A 503 cooldown never shortens a quota cooldown that is still running. Recovery makes at most two extra attempts:

- **No conversation id yet, or the task began as a new conversation and the workspace is unchanged** (always true for `ask`; otherwise `git status` shows nothing new) and the account was chosen by `auto`: the original prompt runs again in a new conversation on another account. It is a rewrite, never a continuation.
- **Workspace already changed, with a conversation bound to a pool account**: the same credential-loan continuation as for quota.
- **Otherwise the run fails** with reason `upstream_unavailable`, exit 5 or status `attention` when a conversation id exists, otherwise 1. The recovery text tells the caller to start the task again (`restart <job>`) when agy had not done anything yet, and to use `continue` only when the workspace was already changed. An explicit `--account` is never moved to another account.

An **authentication failure** on a pool account (`401`, `403` or `unauthenticated` together with auth, credential, login or token wording) sets the account's auth error. Selection skips it, `list` shows `needs login`, and `accounts login <name>` clears it. Authentication failures are never retried.

### Credential loans

A conversation's history lives in its account's HOME, but the credential that makes the request can come from another account. When a conversation is bound to pool account B and B is cooling for the model family, either at continuation start or after a quota failure mid-run, the companion borrows an idle account L's credential:

1. L is chosen like an `auto` candidate but must also hold no lease and not be in a loan. Live never lends.
2. The loan starts only while B holds no other run lease. B's HOME then carries L's token, so the lent credential supports exactly one run: neither B nor L takes another run, whatever their `accounts parallel` limits, until the loan is restored.
3. In one locked update the loan is recorded, with a lender lease on L and a run lease on B.
4. In B's token directory, B's token is renamed to `.antigravity-oauth-token.agy-crew.loan-backup` (only when it exists; a pre-existing backup aborts the loan), and L's token is copied to B's token path.
5. agy runs with B's HOME, so it sees B's conversation while L's credential makes the request. A quota cooldown during a loan is recorded against L.
6. Afterwards, in a `finally`, B's current token (agy may have refreshed it) is copied back to L's token path, B's token is deleted, and the backup is renamed back. Then the loan and its leases are dropped.

**Crash recovery.** Every locked update first reaps dead processes: leases whose pid is gone are dropped, and a loan whose pid is gone is restored by the same steps (so the lender's token gets the refreshed content and the borrower's original token returns). `accounts remove` and `accounts login` refuse while the account is in a lease or loan.

### External holds

A process outside agy-crew that runs agy with a pool account's credential, a copy of it or the account's own HOME, can hold the account for as long as it uses it. A held account is never picked by `auto` and never lends; an explicit `--account <name>` for it fails before launch; a conversation bound to it continues on a borrowed credential, as when its account is cooling. `list` shows the account as `held`, and `remove` and `login` refuse it.

`accounts hold acquire <name> --pid <pid>` records the hold as a lease with `role: "hold"` owned by `<pid>`, in the same locked update as the checks below. The hold ends with `accounts hold release <id>`, or on the next locked update after `<pid>` exits. Acquiring again with the same pid returns the existing hold.

Whether the account is disabled or needs login does not refuse a hold; a holder that runs agy in the account's HOME checks `list` first. The hold is refused when agy-crew has no such account (`unknown`), when the account has any other lease or loan, including a hold by another pid (`busy`), or, when `--family <f>` is given, when it has a cooldown or an empty quota snapshot for that family (the cooldown's reason, usually `quota_exhausted`, with `retry_at`). A refusal exits 1 with the message on stderr; with `--json` it also prints `{ "refused": { "reason", "message", "retry_at"? } }` on stdout. A granted hold prints `{ "hold": { "id", "account", "role", "pid", "started_at", ... } }`.

**Borrowing.** A holder that continues a conversation kept in the account's HOME can add `--borrow` (which needs `--family`). When the hold would be refused for quota, and the account has no lease, loan or hold at all, it then takes a credential loan exactly as a run does: an idle account with quota for the family lends its token into the account's HOME (see [Credential loans](#credential-loans)). The hold is granted with `role: "loan"` and the lender's name in `lender`; the holder records any quota failure of this run against the lender. The loan supports this one run, so further acquires of the account are `busy` until it ends. `accounts hold release <id>` ends the loan and gives both tokens back; if the holder exits first, the next locked update does. With no lender available the original refusal stands.

### Interactive sessions

`start [<name>] [--model <id>] [-- <agy args>...]` runs agy with the terminal attached, in the current directory, so you can use the pool by hand without signing in to agy yourself. Everything after `--` is passed to agy unchanged. `--model <id>` is passed on to agy as well (give it once, before or after `--`); its family decides which accounts have quota. Without one, the family of the default model (`gemini-4-hydrogen`) is used. `start --help` prints the usage and the accounts with their email and state.

agy always runs in the **shared home** (`~/.agy-crew/shared/home`), a HOME that belongs to no account. Every pool account keeps its conversations in its own HOME, so a conversation started under one account cannot be resumed under another. The shared home's conversations stay put whichever account lends the credential, so `/resume` and `agy --continue` find them in every session. The accounts' own HOMEs are left to background runs, which need them to keep concurrent jobs apart.

**Real home.** The shared home is invisible to anything installed in your own HOME: plugins and hooks that agy loads from `~/.gemini` (third-party plugins that install themselves there, such as session-history tools) do not apply in it. For those, run agy in your real HOME: `start --real-home` for one session, or `accounts start-home real` to make it the default (`--shared-home` overrides back, `accounts start-home shared` resets). The pool credential and project id are then put into `~/.gemini/antigravity-cli`, and any token or project id already there is moved aside (`*.agy-crew.shared-backup`) and restored when the last session exits, or on the next locked update if the companion was killed. Your `settings.json` is not touched, and the live permissions are not copied. The choice is made when the first session starts; a `start` that joins a running session uses its HOME. Conversations then live in the real HOME, not in the pool.

**The lender.** With a name, that account lends its credential. It must be known, enabled and signed in, with no lease or loan (`in use`). An active cooldown for the model's family does not refuse it, since an interactive session can switch models; it is printed as a note on stderr. Only `--model` may follow the name before `--`. Without a name, the companion picks an idle account with quota for the family the same way it picks a lender for a run (enabled, signed in, no lease, loan or hold, no cooldown and no empty quota snapshot for the family; fullest first, then least recently used). When no account can lend, `start` is refused before launching agy and lists each account's state. The lender's credential and its Cloud Code project id are copied into the shared home. When agy exits, the credential, which agy may have refreshed, goes back to the account, unless it now belongs to another email, for example after a sign-in inside agy. The shared home then holds no credential until the next session.

**One credential at a time.** A `start` while a shared session runs joins it on the same credential, since one HOME holds one credential; the credential goes back when the last of them exits. The join is refused before launching agy when it cannot work: `start <name>` naming another account, or `start` without a name when the running account has no quota for the requested family. The message gives the pids of the running sessions; exit every shared agy, then start again. `start <name>` naming the running account joins even when that account is cooling, with the note. A quota error inside an interactive session is not recorded as a cooldown; run `agy-crew refresh` before starting again if the next pick might choose the same account.

**Status line and quota.** agy sends its status line the signed-in account's quota on every redraw, and `start` collects it. agy is launched with `--settings`, which agy layers over `settings.json` for this session only, so that its `statusLine` is `companion/statusline.mjs`; no settings file is written. The status line the session would otherwise have (from a `--settings` given after `--`, else the session HOME's `settings.json`) keeps working behind it, whatever tool it is: each redraw hands it the same payload, and its output and exit code are the status line. With none, agy's built-in line stays, stacked under a tap that prints nothing. Each payload's quota (`gemini-5h`, `gemini-weekly`, `3p-5h`, `3p-weekly`) becomes the lent account's snapshot with `source: "statusline"`, unless the payload's `email` is another account's, the account's token is on loan, a `/usage` reading is under a minute old, or nothing changed within the last minute. agy's numbers can lag a turn behind, so such a reading never clears a cooldown and never refills a window a quota failure emptied before its reset. A redraw waits at most 300 ms for the pool lock and otherwise skips storing. A status line that is not a command, or an unreadable `--settings`, is left alone; `AGY_CREW_STATUSLINE=0` turns this off. Permission rules from the live `settings.json` are copied into the shared home once, as for a new account, and `setup --apply` includes it once it exists.

The lender is held exactly as by `accounts hold acquire` with the companion's own pid, for as long as agy runs: background runs stay off it, it never lends to a run, and its token is never swapped by a loan. `accounts list` shows it as `shared`. The hold ends when agy exits. If the companion is killed, it ends on the next locked update, which also gives the credential back. The companion exits with agy's exit code. Conversations started this way are not recorded in the pool, so `continue` does not know about them.

### Quota snapshots

`accounts list` shows cached quota snapshots and active cooldowns. `agy-crew refresh` asks agy itself, one account at a time (never in parallel, so several Google accounts are not queried from one machine at once). By default it only queries accounts used since their last successful refresh or not refreshed within 7 days; `--all` forces every account, and naming accounts queries exactly those. The pool never talks to Google directly:

1. Read the token; an account with no access token is reported as an error without running agy.
2. Run `agy -p /usage --output-format json --log-file <account dir>/usage.log` with the account's environment and its home as the working directory (20 s timeout). agy renews an expiring token and queries the provider itself. The report is accepted only if the log shows `Using file-based token storage`; otherwise agy may have read the shared OS keyring, which could belong to another account.
3. Parse `command.data.groups` into the `gemini` and `other` pools (by bucket id prefix `gemini-` / `3p-`, then by group name), each with a short (5h) and a weekly window: remaining fraction and reset time. The plan type is no longer recorded.
4. If agy reports that authentication is required (a signed-out account waits for a browser login until the timeout kills it), the error is recorded and the account is marked `needs login`.

A failed snapshot records `error_kind` (`auth`, `no_token`, `timeout`, `launch`, `storage` or `bad_report`). It keeps no pools, so dispatch never sees stale numbers, but carries `last_good`, the last snapshot that had data, which the table shows with its age. The `AGY_CREW_USAGE_TIMEOUT_MS` environment variable overrides the 20 s timeout.

Progress goes to stderr and only on a terminal: one line that rewrites itself, `⠋ 4/9  ksu · 2.4s` (`retry` and `!n`, the failures so far, are appended). The clock restarts for each account and turns yellow at half the timeout and red at 80% of it. The line is erased when the run ends. Off a terminal nothing is printed there, and failures show in the table.

A failure of the account itself (`auth`, `no_token`) does not stop the run. Two failures in a row of any other kind (timeouts, agy not starting, unreadable reports) end it with `✗ 2 timeouts in a row · stopped at 5/9 · 4 left on cache`, since the rest would only wait out the same fault; accounts not reached keep their snapshots. Ctrl+C ends it the same way and the command exits 130. Accounts that failed or were not reached are recorded in `pool.json` as `quota_run.pending`. A `refresh` without account names or `--all`, started within 3 minutes of such a run, asks only those accounts; after a complete run or a longer gap it asks only accounts used since their last refresh or not refreshed within 7 days (`--all` forces everyone). Naming accounts always asks exactly those and leaves what is still owed.

A refreshed snapshot with remaining quota above zero for a pool clears that account's cooldowns for the families in that pool. Tokens are never printed. Only one `agy -p /usage` runs on the machine at a time, whoever starts it: each takes `quota-usage.lock` in the pool directory for one account at a time and waits while another holds it. The lock of a dead owner, or one older than five minutes (far past any `/usage`), is taken over.

**Quota the pool learns on its own.** Two things besides `agy-crew refresh` update snapshots:

- A quota failure records what it says, whether a run hit it or `accounts cooldown record` reported it. `Individual quota reached` names neither window, so the reset decides: within five hours it is the 5-hour window, further away the weekly one. That window becomes `{ remaining: 0, reset_at, observed_at, source: "quota_exhausted" }` in the snapshot of the account whose credential failed (and in its `last_good`, if its last refresh failed); the other window keeps its last reading and `refreshed_at` is unchanged. A failure without a `Resets in` only records the cooldown.
- A pooled run that goes through starts one `agy -p /usage`, in a detached process, for the account whose credential made the request: on a borrowed credential that is the lender, since the borrower already ran out. The run does not wait for it. It is skipped when that account is disabled or needs login, or a refresh since the run ended already has data. `/usage` starts no agent turn and spends no quota.
- A hold of a process outside agy-crew (`accounts hold`) refreshes the same way when it ends, by `release` or because its process died and the next locked update reaps it: a borrowing hold refreshes its lender, a plain hold the held account. Not when a quota cooldown was recorded for that account during the hold, since `/usage` could then clear a cooldown for a limit it does not show; the cooldown and its empty window stand. Holds of `start` sessions and leases of jobs are not refreshed this way.

`AGY_CREW_QUOTA_AFTER_USE=0` turns off the refresh after runs and holds.

An account whose credential is on loan to a running job is skipped (the table shows `~ <name>  in use`) and keeps its last snapshot: its token file then holds the lender's credential, so a query would record the lender's quota under the borrower's name.

### Environment variables

| Variable | Effect |
|---|---|
| `AGY_CREW_ACCOUNT` | Default for `--account` (`auto`, `live` or an account name) |
| `AGY_CREW_HOME` | Moves the global directory `~/.agy-crew/`, including the pool and its accounts. Every agy a pool account runs (jobs, `start`, quota refreshes) gets it set to the directory in use, since its HOME is the account's or the shared one: an agy-crew that agy runs in turn, such as a skill inside a `start` session, finds the same pool |
| `AGY_CREW_USAGE_TIMEOUT_MS` | Milliseconds `refresh` waits for each `agy -p /usage` (default 20000) |
| `AGY_CREW_STATUSLINE` | `0` launches `start` sessions without the status-line tap, so their quota is not collected |
| `AGY_CREW_QUOTA_AFTER_USE` | `0` stops a finished pooled run, or an ended hold, from refreshing the quota of the account it used |
| `AGY_CREW_NO_UPDATE_CHECK` | `1` disables the daily npm update check on interactive `start` / full-screen `inspect` |
| `AGY_CREW_COLOR_DEPTH` | `16`, `256` or `truecolor`: colours for the full-screen `inspect`. Guessed from `COLORTERM` / `TERM` otherwise; set it when a terminal supports more than it reports (Windows Terminal under tmux) |
| `AGY_CREW_LINKS` | `text` shows a link's address after its label in `inspect` instead of making the label clickable (for terminals without OSC 8 support) |

### State layout

```
~/.agy-crew/
  pool.json                      global pool state (schema 1)
  pool.json.lock                 lock for pool.json updates
  accounts/<name>/home/          the account's private HOME
    .gemini/antigravity-cli/antigravity-oauth-token[-unified]   file-backed token (never printed)
    .gemini/antigravity-cli/settings.json             permissions for this account
  enroll/<random>/home/          staging directory during a first login
  update-check.json              daily npm update-check cache (latest, checked_at, notified_version)
```

`pool.json` holds `accounts` (insertion order is the final tie-break; each account's optional `parallel` limits concurrent runs, default 1), `cooldowns` (keyed `<name>|<quota pool>`), `quota_run` (when the last `refresh` ended and which accounts it still owes), `leases`, `conversations` (conversation id to account), `loans` and `quota` snapshots. Writes are atomic and locked. A missing file is an empty pool; a corrupt file is an error and is never reset; a file with a newer `schema` is refused (`pool.json was written by a newer agy-crew`).

### Settings and `setup --apply`

`setup --apply` writes the usual permission rules to the live `~/.gemini/antigravity-cli/settings.json` and then applies the same merge to every pool account's `home/.gemini/antigravity-cli/settings.json`, reporting each path. The dry run lists those files too. New accounts seed their permissions from the live settings file on login.

### Failure reasons and exit codes

| Situation | Reason / output | Exit |
|---|---|---|
| No `auto` candidate, or quota hit mid-run with no lender | `quota_exhausted`, with `retry_at` (per account when no candidate) | 5 when a conversation id exists, otherwise 1; a background job ends `attention` or `error` accordingly |
| Every usable account busy (parallel limit or credential loan), or a named one at its limit | `busy`, naming the slots in use or the loan, and `accounts parallel` | 1 |
| 503 / no capacity from the model, no account or lender could continue | `upstream_unavailable`, with `retry_at` (3 minutes after the last 503) | 5 when a conversation id exists, otherwise 1; a background job ends `attention` or `error` accordingly |
| Authentication failure on a pool account | account marked `needs login`; never retried | follows the normal error path |
| Explicit `--account <name>` that is unknown, disabled, held, cooling or needs login | error before launch naming the reason | 1 |
| `--account` conflicting with a bound conversation | `conversation <id> belongs to account <x>` | 1 |
| `accounts` subcommand failure | error on stderr | 1 |
| `pool.json` corrupt or from a newer agy-crew | refuses to run | 1 |

## Troubleshooting

- **"agy reported an error (status ERROR)"** — the companion relays agy's own error verbatim, and appends a cause hint only when the error text actually matches one (invalid model id → run `agy models`; expired auth → run `agy` interactively once to re-login; exhausted quota). If agy reported an error but still returned response text, the companion delivers the response anyway — exit 0, response on stdout, warning on stderr (`done_with_warnings`); a deadline with no response but a known conversation instead signals attention (exit 5).
- **Quota error or `needs login` on a pool account** — see [Accounts](#accounts). A quota failure records a cooldown and is recovered inside the run when another account or an idle lender exists; otherwise the job ends with `quota_exhausted` and a `retry_at`. A 503 (`upstream_unavailable`) parks the account for 3 minutes and reruns an untouched task on another account; if the job still ends with `upstream_unavailable` and agy had not done anything, start it again with `restart <job>` or a rewritten prompt rather than `continue`. An authentication failure is never retried: run `agy-crew accounts login <name>` in your own terminal.
- **`operation not permitted` on `~/.gemini/...` / `bind: operation not permitted` / sudden "authentication failed" while `agy` works in your terminal** — check whether a harness command sandbox is blocking access. AGY needs its OAuth credentials and a localhost port for its internal language server; allowing workspace writes alone may not provide that access. Where those restrictions apply, use the host's authorization mechanism to run the companion in a context that supports AGY. Use the same permission context to start and manage a job.
- **False crash report on `wait`/`status` ("finished with status crashed and no stored result")** — the background job was started in one permission or sandbox context (e.g. unsandboxed) and collected from another (e.g. inside a command sandbox). The collector cannot see the worker PID across the sandbox boundary and misclassifies the running job as crashed. Run management commands (`wait`, `status`, `result`) in the same unsandboxed permission context as the job start; rerunning from the unsandboxed context resumes waiting or reporting normal status.
- **Empty response, "status SUCCESS"** — a restricted run may report success even when its tool calls were denied. Check whether the profile came from a flag, repository policy or an earlier conversation. Use `setup` to configure allowed commands, or pass `--unrestricted` explicitly if authorized; dropping `--restricted` alone does not override an inherited profile. Some native tools remain unavailable in restricted headless runs even with allow-rules. An empty response from unrestricted mode or tool-free ask needs a separate diagnosis; retain the diagnostics and report it.
- **"unknown flag --X: the whole string … arrived as a single argument"** — several flags, and usually the task, are quoted into one argument. Each flag is its own argument; the task belongs in `--prompt`. See [Task text](#task-text).
- **"task text exceeds the 200KB inline limit"** — the companion ultimately passes the complete prompt to AGY as one command-line argument. `--prompt-file` and `--stdin` simplify input but do not remove that limit. Shorten the task text by referring to a PR, branch or file, and let AGY read the material itself.
- **Workspace attachment** — foreground and background calls pass `--add-dir <repoRoot>` (the launch directory outside Git), including continuation and restart. Without explicit attachment, tested AGY print-mode sessions can start in `~/.gemini/antigravity-cli/scratch` even without `--sandbox`; inherited shell cwd or trusted-workspace settings alone do not attach the repo. The companion does not pass `--sandbox`. Workspace attachment grants scoped file reads; restricted commands still need their allow-rules.
- **Dirty workspace on implement** — `implement` can start even when the repo already has changes. The companion adds a capped status summary to agy's prompt so it knows those paths are pre-existing user work. If the task does not clearly include them, agy should ask before overwriting, cleaning, stashing, resetting, deleting, committing, pushing, or opening a PR with those changes.
- **"agy modified the working tree during this review"** — an unrestricted `research`/`review` run changed files it was asked to preserve. Inspect the listed paths to identify changes from this run before deciding what to revert, preserving pre-existing user work.
- **Project-scoped agy permissions** — agy has project-level rules ("highest priority") tied to its `--project` system; the settings-file path for those is undocumented and unverified, so setup only edits the global file. If a rule seems ignored, check agy interactively. See [Advanced: project-scoped permissions](#advanced-project-scoped-permissions).
- **Rules context** — agy auto-loads `AGENTS.md`/`GEMINI.md`/`.agents/rules/*.md` from the workspace; keep those files sane in repos where you delegate.

The migration sections below are inherited agy-staff history. The `/agy:` names in them belong to the upstream plugin; in agy-crew the same personas are invoked as shown in [Modes and defaults](#modes-and-defaults).

## Migration from 0.1

0.2 renamed the permission profiles, changed which profile the modes default to, and dropped the flags that 0.1 used to steer review and execution.

| 0.1 | 0.2 | Notes |
|---|---|---|
| `research`/`review` default to the strict (restricted) profile | `research`/`review`/`implement` default to `unrestricted` | 0.1 fail-closed research and review unless you ran setup first. 0.2 works out of the box and makes `--restricted` the opt-in hardening flag; `ask` still runs restricted (tool-free). |
| `--strict` | `--restricted` | Old name accepted as a deprecated compatibility alias; it warns on stderr. Same semantics. |
| `--loose` | `--unrestricted` | Old name accepted as a deprecated compatibility alias; it warns on stderr. Same semantics. |
| profile names "strict"/"loose" in output | "restricted"/"unrestricted" | Cosmetic rename; the telemetry line (stderr) now prints `profile=restricted` / `profile=unrestricted`. |
| `--diff-file <path>` | *(removed)* | Review is prompt-based: `review --prompt "Review the patch at /tmp/change.patch"`. |
| `--pr <num>` | *(removed)* | `review --prompt "Review PR #730"`. |
| `--target <ref>` | *(removed)* | `review --prompt "Review changes against master"`. |
| `--background` / `--wait` | *(removed)* | Execution style is fixed per mode: `ask` is synchronous, `research`/`review`/`implement` return a job id. Manage them with `status`/`result`/`cancel`. |

Removed flags fail fast with a message naming the replacement. The deprecated profile aliases remain accepted for compatibility; use `--restricted` and `--unrestricted` in new commands and scripts.

## Migration from 0.3

0.4 consolidated the two invocation layers (commands + skills) into a single skills layer with persona names, added the `staffer` mode, and made `.agy-crew/` hygiene automatic.

| 0.3 | 0.4 | Notes |
|---|---|---|
| `/agy:research` (command) + `/agy:agy-research` (skill) | `/agy:researcher` | one skill per persona; the command layer is gone |
| `/agy:review` + `/agy:agy-review` | `/agy:reviewer` | now routes two flavors: code review and general (plan/decision) review |
| `/agy:implement` + `/agy:agy-implement` | `/agy:implementer` | |
| `/agy:ask` + `/agy:agy-ask` | `/agy:ask` | unchanged name, single entry |
| *(none)* | `/agy:staffer` | new general-purpose mode with a minimal prompt |
| `/agy:status`, `/agy:wait`, `/agy:result`, `/agy:cancel`, `/agy:continue`, `/agy:setup` | the `jobs` skill (model-facing) | ask in natural language ("is the agy job done?"); the companion subcommands are unchanged |
| manual `.git/info/exclude` step | automatic on first run | |

## Migration from 0.4.4 (breaking)

0.4.5 removes positional task text. The companion parses the shell's argv once and never re-splits an argument, which is what makes flag-like text inside a task safe (see [Task text](#task-text)). The price is that the task must arrive through an explicit source.

| 0.4.4 | 0.4.5 | Notes |
|---|---|---|
| `ask "question"`, `review "Review PR #730"` (positional task text) | `ask --prompt "question"`, `review --prompt "Review PR #730"` | Positional text is removed, not deprecated: a positional argument on a run command is an error naming the three sources. `--prompt-file` and `--stdin` are unchanged. |
| one big string, e.g. `review "--restricted Review PR #730"` | `review --restricted --prompt "Review PR #730"` | The companion no longer splits an argument into flags. A flag name that still contains whitespace gets an error naming this fix. |

Management commands (`status`, `wait`, `result`, `cancel`, `setup`) are untouched: their positional arguments are ids and values, and `wait <id> --timeout 30s` works exactly as before.

## Gemini 4 defaults

Google retired Gemini 3.x Flash and 3.1 Pro. Every persona now defaults to Gemini 4 Hydrogen, which every plan includes, at the same effort tiers as before (`ask`: low; `staffer` & `reviewer`: medium; `researcher` & `implementer`: high). `--effort` also takes `xhigh`, and `--model` takes the aliases `hydrogen`, `neon` and `carbon`; the `flash` and `pro` aliases are gone.

When agy rejects a model as not in the account's plan, an auto-selected pool account is skipped for that model family for a day (`model_misses` in `pool.json`) and the run moves to the next account; it costs no quota, since agy refuses before sending anything. A named account, a conversation bound to its account, or a run with no pool account left reports agy's error, the models that account does offer (`agy models` run with the account's own environment) and the closest one, same effort first. The companion never switches models on its own.

## Migration from 0.4.5

0.5.0 updates all persona defaults and the `flash` alias/`--effort` shorthand from Gemini 3.7 Flash to Gemini 3.8 Flash while preserving each persona effort tier (`ask`: low; `staffer` & `reviewer`: medium; `researcher` & `implementer`: high).


## Windows support

Windows is supported on a best-effort basis and exercised by the `Tests (Windows)` CI job; it has not yet been validated against a real Windows `agy` installation. Subprocesses are spawned with `windowsHide: true` so no console windows appear during background execution. Job cancellation and process cleanup discover descendant processes via PowerShell (`Get-CimInstance Win32_Process`, with `CreationDate` in round-trip precision) and terminate each identified member individually; the leader falls to `taskkill /PID <pid> /F`, never `/T`. A parent link is only followed when the child was created after its parent: Windows keeps a dead parent's PID in `ParentProcessId`, so once that PID is reused an unrelated orphan (typically another job's detached worker) would otherwise look like a descendant and be killed. State locking retries transient Windows errors (`EPERM`/`EBUSY`/`EACCES`) when renaming or unlinking lock directories and marker files.

## OpenCode

The dependency-free `opencode.mjs` entrypoint implements the OpenCode V1 plugin config hook (verified with 1.18.34). Install the full package with `opencode plugin 'agy-crew@git+https://github.com/pStrikeZ/agy-crew.git' --global`, then restart OpenCode and run `/agy-crew-ask reply with OK`. The companion requires Node.js and an authenticated `agy` on PATH. OpenCode V2 is not covered.

The native installer adds a package entry to the `plugin` array in the OpenCode config. The equivalent configuration is:

```json
{
  "plugin": ["agy-crew@git+https://github.com/pStrikeZ/agy-crew.git"]
}
```

The plugin appends its absolute bundled `opencode-skills/` directory to `skills.paths`, preserving existing paths and avoiding duplicate registrations. OpenCode discovers eight branded skills and exposes them as same-named slash commands: `/agy-crew-ask`, `/agy-crew-staffer`, `/agy-crew-researcher`, `/agy-crew-reviewer`, `/agy-crew-implementer`, `/agy-crew-jobs`, `/agy-crew-accounts`, and `/agy-crew-lead`. No command wrappers are installed. Existing OpenCode skill permissions still apply.

`npm run generate:opencode` generates these entrypoints from canonical `skills/`, copying all assets, rewriting invocation syntax and sibling paths, and appending the same host compatibility context as Pi. The companion and prompt templates remain shared. Install the whole package; copying only the plugin file would lose its relative resources.

For local development, run `opencode plugin /absolute/path/to/checkout --global`, generate skills with `npm run generate:skills`, and restart OpenCode. This reads the checkout directly. For Git installs, OpenCode 1.18.34 caches by the full package spec; restart or `--force` alone does not refresh an unchanged spec. Upgrade by choosing a newer tag or commit and running `opencode plugin 'agy-crew@git+https://github.com/pStrikeZ/agy-crew.git#<tag-or-commit>' --global --force`, then restart. The selected ref must contain this adapter. `--force` replaces the configured plugin entry; changing the ref gives the new install a distinct cache key.

## Install command

`agy-crew install` is the terminal route to installing the skills. It renders them once into a shared bundle and links that bundle into every harness it finds, instead of each harness keeping its own plugin cache. Requirements: Node.js 20+ and a working `agy` on PATH (`agy --version`).

```bash
npm install -g agy-crew
agy-crew install
```

From a checkout: `git clone https://github.com/pStrikeZ/agy-crew && cd agy-crew && npm link`, then `agy-crew install`. The skills then run straight from the checkout, so a `git pull` is live immediately; re-run `agy-crew install` after pulling so the bundle is refreshed.

### Commands and flags

| Command | Effect |
|---|---|
| `agy-crew install` | Detect the harnesses present (by their config directories) and install into each |
| `agy-crew install --hosts claude,codex,omp,opencode,dsh` | Install into an explicit list instead of auto-detecting |
| `agy-crew install --all` | Install into every supported host |
| `agy-crew install --no-completion` | Skip the shell-completion setup below |
| `agy-crew install --dry-run` | Print the plan; write nothing |
| `agy-crew install --status` | Show per-host link state and bundles |
| `agy-crew install --json` | Machine-readable output (combine with any of the above) |
| `agy-crew uninstall [--hosts …\|--all]` | Remove only the links the installer created |
| `agy-crew completion <bash\|zsh\|fish\|powershell>` | Print a tab-completion script (`source <(agy-crew completion bash)`, or the zsh/fish equivalent; PowerShell: `agy-crew completion powershell \| Out-String \| Invoke-Expression`). It completes commands, flags, flag values (models, efforts, hosts), account names and job ids; the shell calls the hidden `agy-crew __complete <words…>` |

`install` no longer writes the omp extension loader. `agy-crew omp --use-at-my-own-risk` writes `~/.omp/agent/extensions/agy-crew-omp.ts` for one run and removes it when omp exits. A non-managed file at that path is never overwritten: the command refuses to start until it is moved. `install` and `uninstall` remove a managed loader left by 0.9.14 or earlier.

### Hosts

| Host (`--hosts` id) | Skills directory |
|---|---|
| Claude Code (`claude`) | `~/.claude/skills` |
| Codex (`codex`) | `~/.agents/skills` |
| Oh My Pi (`omp`) | `~/.omp/agent/skills` |
| OpenCode (`opencode`) | `~/.config/opencode/skills` |
| DeepSeek Harness (`dsh`) | `~/.dsh/skills` |
| agy's shared home (`shared`) | `~/.agy-crew/shared/home/.agents/skills` |

`shared` is the HOME that `start` and pooled runs give agy. A default `install` always includes it (it needs no detection); `--hosts shared` selects it alone.

Pi is not covered by `install`; use the Pi package route (`pi install git:github.com/pStrikeZ/agy-crew`).

### Shell completion

`install` also sets up tab completion (skip it with `--no-completion`). The scripts are written to `~/.agy-crew/completions/` and refreshed on every install. For bash (`~/.bashrc`) and zsh (`$ZDOTDIR/.zshrc` or `~/.zshrc`) it appends one block between `# >>> agy-crew completion >>>` and `# <<< agy-crew completion <<<` that sources the script; the rest of the rc file is never touched, and a repeat install replaces the block instead of adding another. For fish it writes `~/.config/fish/completions/agy-crew.fish` (marked as managed; a file you wrote yourself there is left alone and reported as a conflict). A shell is set up when its rc file (fish: its config directory) exists or it is your login shell (`$SHELL`). zsh runs `compinit` itself if the rc file has not yet. `uninstall` removes the blocks and files together with the last skill link. Open a new shell afterwards.

PowerShell gets the same marked block in its current-user profile (`$PROFILE`), which dot-sources `~/.agy-crew/completions/agy-crew.ps1`; the script registers a native argument completer. On Windows both PowerShell 7 (`pwsh`) and Windows PowerShell 5.1 (`powershell`) are set up when present, and each is asked for its own profile path, so a redirected Documents folder works. Elsewhere `pwsh` is set up when `~/.config/powershell` exists or it is your login shell. Two cases are reported instead of changed: an execution policy of `Restricted` or `AllSigned` (the profile would fail to load at every start; run `Set-ExecutionPolicy -Scope CurrentUser RemoteSigned` and install again), and an existing profile that is not UTF-8 (add the `Invoke-Expression` line above to it yourself). `cmd.exe` has no programmable completion, so it is not supported.

### Mechanics

The skills are rendered once into `~/.agy-crew/bundles/<version>-<digest>/` with absolute companion paths. Each harness gets one directory link per persona (`agy-crew-<persona>`, for example `agy-crew-staffer`) pointing into that bundle; on Windows the link is a junction, which needs no elevation. The global directory `~/.agy-crew/` can be moved with the `AGY_CREW_HOME` environment variable.

User-level skills are invoked as `/agy-crew-staffer` on every harness (Codex lists them as `$agy-crew-staffer`). Restart the harness or open a new session afterwards; smoke test with `/agy-crew-ask reply with OK`. The `ask` persona runs no tools and needs no permission setup.

### Conflict policy

Anything in a skills directory that the installer did not create is user content and is never overwritten. Any conflict aborts the whole run before anything is written (all-or-nothing) and prints the offending paths together with a remedy. `uninstall` likewise removes only links it created.

### Mutual exclusion with agy-staff

agy-crew and the upstream [agy-staff](https://github.com/keli-wen/agy-staff) must not be installed on the same machine: the skills would appear twice to the agent, and both companions would write the same per-repository state. `agy-crew install` refuses to run when it finds agy-staff and says how to remove it:

- **Claude Code** — `claude plugin uninstall agy@agy-staff`
- **Codex** — remove the agy-staff plugin, then restart Codex
- **OpenCode** — remove the `agy-staff@…` entry from the `plugin` array in `opencode.json`
- **Pi** — uninstall the agy-staff package
- **Any harness** — remove upstream flat skills (`agy-ask`, `agy-jobs`, …) from the skills directory

To get upstream back later, run `agy-crew uninstall --all` first.

### Permission setup

`setup` still edits the global `~/.gemini/antigravity-cli/settings.json`; since 0.9.0, `setup --apply` also applies the same permission merge to every pool account's own `settings.json` (see [Settings and `setup --apply`](#settings-and-setup---apply)). The per-repository policy file is `.agy-crew/config.json`.

## Upgrading

Claude Code and Codex cache the plugin under a per-**version** directory (e.g. `cache/agy-crew/agy-crew/0.9.15`) and key "is it current?" on that version string, not on the commit. Bump their manifests and `package.json` together when preparing a release. Pi's Git source instead follows the configured ref; local sources read the checkout directly.

- **Terminal command (`agy-crew install`)** — for an npm install, run `npm install -g agy-crew@latest`, then `agy-crew install` to render a fresh bundle and re-link; restart the harness. For a checkout, `git pull` is live at once for the source, and `agy-crew install` refreshes the bundle. See [Install command](#install-command).
- **Claude Code** — `claude plugin marketplace update agy-crew` refreshes the marketplace clone, then `claude plugin update agy-crew@agy-crew` re-copies it into the cache. `install` is **not** the upgrade command: on an already-installed plugin it answers "already installed" and does nothing, whatever the version. And `update` only moves if the version string changed — on an unchanged version it answers "already at the latest version" and leaves the old commit in place. Force the current commit in with `claude plugin uninstall agy-crew@agy-crew && claude plugin install agy-crew@agy-crew`. Restart Claude Code afterwards either way — skills are registered at session start.
- **Codex** — bump the version, run `codex plugin marketplace upgrade` (or remove and re-add the marketplace entry), then restart the app.
- **OpenCode** — use a newer Git tag/commit in the native plugin installer with `--force`, then restart; see [OpenCode](#opencode).
- **Pi** — for an unpinned Git install, run `pi update --extension git:github.com/pStrikeZ/agy-crew`, then `/reload`. For local development, regenerate Pi skills (`npm run generate:pi`) and run `/reload`; no push is needed.

Interactive `agy-crew start`, the full-screen `agy-crew inspect`, `agy-crew refresh`, and the human-facing `accounts list` table check the npm registry at most once per 24 hours and print a one-line notice when `agy-crew` has a newer release. A candidate needs both stdin and stdout on a TTY and must not carry a known coding-harness environment marker; skill-driven commands are therefore skipped entirely. See `AGY_CREW_NO_UPDATE_CHECK` above.

You can check which commit is actually installed: the `gitCommitSha` in `~/.claude/plugins/installed_plugins.json`, versus `git -C ~/.claude/plugins/marketplaces/agy-crew log -1` for what the marketplace clone has fetched.

## Repository layout

```
companion/agy-companion.mjs    command entrypoint, modes, job management and setup
companion/identity.mjs         product identity constants (names, prefixes, state directories, AGY_CREW_HOME)
companion/install.mjs          cross-harness installer behind `agy-crew install` / `uninstall`
companion/accounts.mjs         `accounts` subcommands
companion/pool/                account pool: state, selection, loans, quota, classifiers, isolated environment
companion/stream-worker.mjs    streaming execution, process cleanup and deadlines
companion/observation.mjs      event parsing, progress snapshots and output budgets
companion/state-lock.mjs       state-write locking and stale-lock recovery
companion/update-check.mjs     daily npm update check for interactive `start` / `inspect`
templates/                    shared prompt templates (staffer/ask/research/review/implement) and harness-compatibility.md
.claude-plugin/               Claude Code plugin + self-hosting marketplace manifests
.codex-plugin/plugin.json     Codex plugin manifest
.agents/plugins/              Codex marketplace manifest
pi-skills/                    generated agy-* entrypoints/resources for Pi; do not hand-edit
opencode-skills/              generated agy-* entrypoints/resources for OpenCode; do not hand-edit
opencode.mjs                  OpenCode V1 package plugin; registers bundled skills
scripts/generate-skills.mjs   generates Pi/OpenCode skills and checks for drift
package.json                  Pi manifest, OpenCode entrypoint, npm file allowlist, and verification commands
skills/                       canonical personas + jobs (Claude/Codex entrypoints;
                              reviewer/ and jobs/ carry references/ for on-demand detail)
assets/                       design diagram + logo + badges
tests/                        offline regression tests and opt-in integration suites
docs/                         references, installation guide and release notes
```
