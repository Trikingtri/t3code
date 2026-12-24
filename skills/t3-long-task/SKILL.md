---
name: t3-long-task
description: Run a long coding task unattended in T3 Code, step by step, with a check command proving each step. Use when asked to "run this overnight", keep working while the user is away, continue a stopped long task, or suggest a fix for checks that keep failing.
---

# Long tasks in T3 Code

`long-task` is a T3 Code workflow. It gives each step to an agent in a new thread, runs a check command itself, sends failures back to be fixed, and stops when it is stuck. You set it up with the user, start it, and report how it went. Do not do the steps yourself.

## Install once

1. Copy `long-task.ts` from this folder to `~/.t3/workflows/`. Do not edit the copy.
2. Run `t3 workflow list`. If it says workflows are off, ask the user to turn on **Settings → Labs → Workflows**. Never change their settings yourself.

## Agree on the plan with the user

- **Check command:** Look for the project's own test, type-check or lint script, propose one, and ask the user to confirm it. It must exit 0 when the work is right, end by itself, and be able to pass after every step. If there is none, say that the result will be "not verified" and pass `null`. It runs with `/bin/sh` and the server's `PATH`, so aliases and variables set in `.zshrc` are missing. Never put a password or key in it.
- **Steps:** Split the work into 2 to 8 steps that each leave the project working and stand on their own. A step's agent sees only the goal, the list of steps, its own step and the last step's summary, so put every requirement in the step's text. Limits: 30 steps of 3,500 characters, and a goal of 3,000.
- **Where:** By default the work happens in a separate copy (a Git worktree) on a new branch, starting from what the user has checked out. Uncommitted changes and ignored files such as `.env` are not in it. If the project has no worktree setup script, make "install the dependencies" part of step 1. Use `"workspace": "root"` only if the user asks to work in their own checkout.
- **Approvals:** If the project's agents ask before they act, nobody will be there to answer. Ask the user whether to pass a `runtimeMode`; do not choose a freer one for them.

Show the user the steps and the check, and start only once they agree.

## Start

Write the input to a file, so quotes in it cannot break the command:

```sh
t3 workflow start long-task --key <short-unique-name> --input "$(cat input.json)"
```

```json
{
  "project": "/Users/me/app",
  "goal": "Add password reset by email.",
  "steps": ["Add the reset token table and …", "Add the request form and …"],
  "check": "npm test"
}
```

| Optional              | Meaning                                                                         |
| --------------------- | ------------------------------------------------------------------------------- |
| `checkCwd`            | Folder inside the project to run the check in, such as `"apps/web"`             |
| `workspace`           | `"root"`, or the folder of an earlier task's copy to go on in                   |
| `baseRef`             | Branch to start the copy from, such as `"origin/main"`                          |
| `maxAttempts`         | Attempts per step, 1 to 10. Default 5                                           |
| `model`               | `{ "instanceId", "model" }`. The project's default otherwise                    |
| `runtimeMode`         | `"full-access"`, `"auto"`, `"auto-accept-edits"` or `"approval-required"`       |
| `stepTimeoutMinutes`  | Time for one agent turn. Default 360, so it can sit out a five-hour usage limit |
| `checkTimeoutMinutes` | Time for one check. Default 20                                                  |

`project` is the folder registered in T3 Code (`t3_project_list`), not an id. Do not run two tasks with `"root"` in one project at a time.

Tell the user that T3 Code must keep running and the computer must not sleep. **Keep awake while agents work** covers agent turns but not checks or waits for a usage limit, so ask them to turn off automatic sleep too (on a Mac laptop: charger in, lid open). Also say that there is no token budget: workflows cannot see token use, so attempts and time are the limits.

## Follow and report

Do not poll. When asked, run `t3 workflow show <run> --json`:

- **completed:** Say whether `verified` is true. If it is false, say "not verified", never "done and working". Name the branch and folder, the `openProblems` of any step, and every file in `changedCheckFiles`: those are tests or check settings that changed, and the user should look at them.
- **stopped:** The reason says what went wrong and what to do next. To go on, start again with only the steps that are left and `"workspace"` set to the folder it names.
- **paused:** Read the failed step's error, fix the cause, then `t3 workflow resume <run>`.

Merging or pushing the branch is the user's decision.

## The failure log and `suggest-fix`

Failed checks are counted by plain code, with no AI. To read the log:

```sh
t3 workflow store list long-task/failures/
```

`sample` is the failure, and `tasks` the different runs it happened in. When a result says a failure happened in three or more tasks, tell the user. Start `suggest-fix` **only when the user asks for it**, since it uses AI:

```sh
t3 workflow start suggest-fix --key <short-unique-name> --input '{"project":"/Users/me/app"}'
```

Add `"model"` for a small, cheap one. It asks the user to accept one suggestion. Let the user answer. Accepting changes no file: show the user `where` and `change`, and apply them only if they say so. Accepted rules are under `long-task/accepted/`, 10 at most per project.
