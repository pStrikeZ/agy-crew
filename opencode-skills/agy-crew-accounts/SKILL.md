---
name: agy-crew-accounts
description: Manage the agy account pool - list accounts, read quota and cooldown state, set per-account concurrency, import, enable, disable, remove, and guide interactive sign-in. Use when the user asks "which agy accounts are available", "add an agy account", "agy quota", "why is the agy account cooling down", or "remove/disable an agy account". This is an operations skill for the pool; the persona skills select accounts automatically.
---

<!-- Generated from skills/accounts/SKILL.md; run npm run generate:opencode. Do not edit here. -->

# agy accounts

Inspect and manage the pool of agy accounts that background jobs run on. Pool state is global per user (`~/.agy-crew/pool.json`, overridable with `AGY_CREW_HOME`), not per repository.

This file lives at `<plugin-root>/opencode-skills/agy-crew-accounts/SKILL.md`:

```bash
node "<skill-dir>/../../companion/agy-companion.mjs" accounts <subcommand> [args]
```

> [!IMPORTANT]
> Run this command **unsandboxed**, like every companion command. Details: `../agy-crew-jobs/references/troubleshooting.md`.

## Live and pool accounts

- **live** is the user's own agy login. It is never part of the pool: `auto` never picks it, it never lends credentials and never borrows. It runs only when explicitly requested (`--account live`) or when the pool has no enabled account, so an empty pool behaves exactly as before.
- **Pool accounts** are named, private agy logins stored under `~/.agy-crew/accounts/<name>/home`. Runs pick one automatically; the user does not need to name it.

## Commands

| Command | Purpose |
| --- | --- |
| `accounts list [--json]` | Aligned tables: each account with email, state and last use (plus a line for live), then a quota table (per account: last use, and the remaining percent and time to reset of the 5h and weekly windows for `gemini` and `claude`; a failed account shows its last data with its age in `LAST`), then `COOLDOWNS` when any are active. Start here. |
| `refresh [<name>...] [--all] [--json]` | Run `agy -p /usage` one account at a time and print the `QUOTA` table and `COOLDOWNS` section. By default only refreshes accounts used since their last refresh or not refreshed within 7 days; `--all` forces all accounts; naming accounts refreshes those. The only command that uses the network. |
| `accounts import <name> --home <dir>` | Copy the token (and `settings.json`) from an existing HOME-shaped directory, for example an agy-cli-manager account. |
| `accounts enable <name>` / `accounts disable <name>` | Put an account into or out of automatic selection. |
| `accounts start-home [shared\|real]` | Which HOME `start` uses by default (unset means `shared`). `real` puts the account's credential into the user's `~/.gemini` for the session and restores what was there. Change it only when the user asks. |
| `accounts parallel <name> [<n>]` | How many agent-dispatched runs may hold one account at once. Without `<n>` it prints the current limit; with it, sets 1–64. Unset or removed means 1. `start` and `agy-crew omp` still hold an account exclusively, and a credential on loan ignores the limit. |
| `accounts cooldown clear <name> [--family <f>]` | Drop a recorded quota cooldown. Use it only when the user says the quota is back. |
| `accounts remove <name> [--yes]` | Delete an account. Without `--yes` it only prints what would be deleted. |
| `accounts login <name>` | Interactive sign-in. **Do not run this yourself**, see below. |
| `start [<name>] [--model <id>] [--real-home\|--shared-home] [-- <agy args>...]` | Interactive agy in the current directory, in the shared home whose conversations survive account switches (or the user's real HOME with `--real-home`, so plugins installed there apply), holding the lending account until agy exits: `<name>`, or without one an idle account with quota for `--model`. One credential at a time: a second `start` joins the running session. Needs the user's terminal: **do not run this yourself**; tell the user to run `agy-crew start` (or `agy-crew start <name>`). |

Add `--json` when you need to parse the output; otherwise read the table.

## Adding an account

`accounts login <name>` opens a browser sign-in and waits for the user to exit agy. It cannot work from a background or sandboxed command. Tell the user to run this in their own terminal:

```bash
agy-crew accounts login <name>
```

If the `agy-crew` command is not on their PATH, give them the full `node "<skill-dir>/../../companion/agy-companion.mjs" accounts login <name>` line instead. Then run `accounts list` to confirm the account shows as ready. Names are lowercase letters, digits, `.`, `_` and `-`; `live` and `auto` are reserved. The same Google account cannot be added twice. To refresh an expired sign-in, the user runs the same login command for the existing name.

If the user already has accounts elsewhere, offer `accounts import` instead of a new sign-in; it copies files and needs no browser.

## Reading the state

| State in `list` | Meaning | Action |
| --- | --- | --- |
| `ready` | Idle and usable | None. |
| `busy n` | `n` runs hold it; the `PARALLEL` column gives its concurrent-run limit | Normal. A new `auto` run prefers an account with a free slot. |
| `held` | Another process outside agy-crew is using its credential | Runs skip it; a conversation bound to it borrows another account's credential. Leave it alone; the hold ends when that process releases it or exits. |
| `cooling` | A quota pool hit its quota; the other pool still works. The `COOLDOWNS` section lists each pool with `until <time> (in <duration>)` | Wait until then, use a model from the other pool, or another account. Do not clear the cooldown on your own. |
| `needs login` | agy rejected the credential | Tell the user to run `agy-crew accounts login <name>`. Never retry. |
| `disabled` | Excluded from selection | `enable` only if the user asks. |

Cooldowns are per account and per quota pool: `gemini` for every Gemini model, `other` for everything else. The quota table shows, per account, the remaining percent and time to reset of the 5h and 7d windows for `gemini` and `claude` (the `other` pool); a full window is a dim green line, a missing one a dim `-`. An account whose last refresh failed, or that a stopped refresh did not reach, shows its last data with its age (`3h ago`), and each failure has a line saying why (`expired · run accounts login <name>`, `timeout 20s`). Two failures in a row that are not an account's own (timeouts, agy not starting) stop the run; a `refresh` within 3 minutes of such a run asks only the accounts still owed. The numbers are cached, but they also move on their own: a quota failure marks the window it hit as empty, every pooled run that goes through refreshes the account whose credential it used, and a `start` session stores the quota agy shows on its status line, so `refresh` is only needed for accounts nothing has run on lately (and skips accounts refreshed within 7 days that have not been used since, unless `--all` or account names are given); use `--json` when reading them programmatically. Refresh only when the user asks about current quota or a run failed with a quota error, not for routine checks.

## Choosing an account for a run

Run commands accept `--account auto|live|<name>` (default `auto`, or the `AGY_CREW_ACCOUNT` environment variable):

- `auto` picks an account with a free slot, then the one with the most known quota left. With no enabled pool account it uses live.
- `<name>` forces that account; it fails when the account is unknown, disabled, cooling, needs login, or has no free slot.
- `live` forces the user's own login.

Each account accepts one agent-dispatched run by default; `accounts parallel <name> <n>` raises that for one account. The `PARALLEL` column in `accounts list` (and `parallel` in `--json`) is the maximum the caller may use, so size a batch to the free slots. A credential on loan is exclusive: while an account lends or borrows a token, neither side takes another run and the limit does not apply. When every usable account is full, the run fails with `busy` and the remedy. Raise a limit only when the user asks for more concurrency on that account.

A conversation stays bound to the account that created it; continuing it with a different explicit `--account` is refused. Quota handling during runs is described in `../agy-crew-jobs/SKILL.md`.

## Rules

- `remove` is destructive: it deletes the account's stored login, its conversations become unusable, and re-adding needs a new sign-in. Run it without `--yes` first, show the user what would be deleted, ask with `AskUserQuestion`, and add `--yes` only after an explicit yes. `remove`, `login` and re-login refuse while the account is in use.
- Never read or print token files under `~/.agy-crew/accounts/`.
- Do not create, import or remove accounts unprompted. Report the pool state and let the user decide.
- Quote companion errors exactly and add a concise diagnosis. Exit 0 is success, 1 is an error.

## Host compatibility

When this skill or its referenced instructions require a tool that the current environment does not provide, use available capabilities to achieve an equivalent result. Adapt only the tool-specific execution method; preserve the task goal, authorization requirements, explicit confirmation steps, result delivery, and stopping conditions.

If an equivalent result cannot be achieved, or you cannot establish that an alternative is equivalent, explain the missing capability and its impact, and ask the user for help. Do not silently skip requirements or bypass the environment's restrictions.
