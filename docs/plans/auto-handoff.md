# Plan: long tasks that keep going by themselves, on few tokens

Rewritten 2026-12-24 after checking the first version against the code at 54f77982. No app code has been changed or run; items marked **unverified** need a check on the Mac.
For Tri's builder. Do the steps in order. Each one is useful alone, so stop after any of them.

## Goals

| #   | Goal                           | Done when                                                                                                                    | How it is measured                                          |
| --- | ------------------------------ | ---------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------- |
| 1   | Spend few tokens               | Each step of a long task starts in a new thread with a brief of at most 4,000 tokens, and no AI runs just to manage the work | Token totals in Usage for the same task with and without it |
| 2   | Keep working without Tri       | A blocked thread moves to an AI with room within a minute, exactly once, or resumes after the reset                          | Server tests, then one real overnight run                   |
| 3   | Stop only when proven done     | "Done" needs the check command to exit 0. The task stops after 3 identical failures or at its attempt limit                  | Tests of the long-task workflow                             |
| 4   | Repeat fewer mistakes for free | Logging and counting use 0 AI tokens. A suggestion runs only when Tri starts it                                              | Code review: no AI call on that path                        |
| 5   | Feel like Claude Code          | With the new setting off, nothing changes                                                                                    | Existing tests still pass                                   |

**Not goals:** getting around a provider's limits with extra accounts, letting an AI edit its own rules, or silently dropping to a weaker model.

## What changed from the first version

| First version                              | Now                                        | Why                                                                                                           |
| ------------------------------------------ | ------------------------------------------ | ------------------------------------------------------------------------------------------------------------- |
| Switch when a run fails with `usage_limit` | Switch on the limit notice                 | `docs/user/providers-claude.md` says Claude _holds_ the turn until the reset, so the run may never fail       |
| Limits tracked per company                 | Per company and model                      | An Opus weekly limit should not block Sonnet                                                                  |
| New AI-written state record and MCP tool   | Reuse `buildCompactThreadHandoffBrief`     | It already builds a brief of about 2,500 tokens with no AI call                                               |
| Automatic work-in-progress commit          | Dropped                                    | T3 Code already snapshots files when a run completes, fails or is interrupted (`CheckpointCaptureService.ts`) |
| AI marks its own steps as passed           | The server runs a check command            | An AI can say "done" when it isn't                                                                            |
| Always switch                              | Wait if the reset is close                 | A switch starts with a cold cache                                                                             |
| Gemini CLI file paths                      | Antigravity paths                          | The fork runs Gemini through Antigravity                                                                      |
| No learning                                | A free log, with AI review only when asked | See Step 5                                                                                                    |
| New app code for the task loop             | A Workflow (Labs)                          | It already survives restarts, starts new threads and stores data                                              |

## Where the tokens go

Rough estimates, counting cached input at a tenth of the normal price:

| Cost                                              | Size                     |
| ------------------------------------------------- | ------------------------ |
| One agent step in a 300k-token chat, fully cached | about 30k                |
| The same step in a 100k-token chat                | about 10k                |
| Three hand-offs a night at 16k instead of 2.5k    | about 40k extra in total |

A night can have hundreds of agent steps, so **chat size matters far more than hand-off size**. That is why Step 1 comes first.

## What the fork already has (reuse it)

- **Limit notices.** `ClaudeAdapter.ts` handles `rate_limit_event`: it knows the limit type and reset time, and emits a `usage-limit:` notice once per limit. Antigravity and Codex report `usage_limit`, with a reset time when they know one.
- **Resume after a reset.** `usageLimitRecovery.ts` and `UsageLimitRecoveryWorker.ts`, behind `autoResumeLimitedThreads` (off by default). They only pick up _failed_ runs. Command ids are built from thread, run and reset time, so nothing fires twice.
- **Next AI with room.** `continueOnNextProvider.ts` and `helperRouting.ts` already skip models with under 10% left.
- **Fresh start on any AI.** `message.dispatch` accepts both `modelSelection` and `freshContext`.
- **Goals.** `/goal <criteria>` keeps Codex, Claude and OpenCode working across turns. Antigravity supports it on some versions.
- **Workflows (Labs).** Multi-stage runs that survive restarts.

## Build steps

### Step 1. Keep chats small

**Today, no code:** in the Claude provider settings, set **Auto-compact after** to `180000`. Claude compacts 33,000 tokens before the number you enter, so that means about 147k. It applies to every Claude model, including Haiku, which would otherwise compact at 120k.

**Then build:** for unattended threads, start fresh between steps. When a turn ends, nothing is running, a check has passed (Step 3) and the chat is over 100k tokens, the server sends the next step with `freshContext: true` and the compact brief.

- Move `compactHandoff.ts` to `packages/shared` so the server can use it. Keep one builder, not two.
- Don't start fresh after every small step. Each fresh start pays for a new cache and for re-reading files.
- **Proof:** run the same task twice, with and without this, and compare total tokens and whether the check passes. Keep it only if tokens drop and the result is as good.

### Step 2. Switch AI when a limit really blocks the work

New setting `autoSwitchOnLimit`, off by default like the other automation settings.

When a limit notice arrives and extra usage isn't covering it:

1. **Another model from the same company has room** (for example only Opus is out): use it if Tri allowed a smaller model for this thread. Otherwise continue below.
2. **Reset within 30 minutes:** wait. Claude holds its own turn, which costs nothing.
3. **Another company has room:** send `run.interrupt` with a reason, wait for the run to settle and its snapshot to be saved, then send `message.dispatch` with the new `modelSelection`, `freshContext: true` and the brief.
4. **Everyone is out:** do **not** interrupt. The resume worker ignores interrupted runs, so let the turn hold or fail, and let the worker resume it after the earliest reset. Send one notice.

Rules:

- Track each limit by company and model until its reset. With no reset time, wait 30 minutes, doubling up to 5 hours. After the reset allow one try, and block again if it fails.
- Never use a second account of the same company to get around a limit. `continueOnNextProvider.ts` compares instances, not companies, so it needs this check. Moving to a different _model_ on the same account is fine.
- Never override Tri pressing Stop. Only the server's own interrupt may lead to a switch.
- Build command ids from thread, run and reset time, as `usageLimitRecovery.ts` does, so a restart can't switch twice.
- Send the switch as `createdBy: "agent"`, `creationSource: "server"`. The current button sends `continue` as if Tri typed it (`useComposerResume.ts`); fix that too, so it can't push out the real request.
- **Going back:** return to the first AI only at the end of a turn, after its reset, and after at least 20 minutes on the current one. If its old chat is large and its cache has expired (about an hour on a subscription), go back with a fresh start and the brief instead of reloading the old chat.

**Check first (unverified):** hit a real Claude limit and record whether the turn holds, fails or both, and how long it takes. Build the trigger on what you see.

**Tests** (stuck or lost runs clear the repo's bar for permanent tests):

- Claude notice, reset in 3 hours, Codex free: exactly one interrupt and one new run on Codex, even if the server restarts in between.
- Reset in 10 minutes: no switch.
- Only Opus out: Sonnet is still offered.
- Everyone out: no interrupt, one notice, and the thread resumes after the earliest reset.
- Tri presses Stop during a limit: nothing starts.

### Step 3. Prove the work is done

Let a project name one check command, such as its test script. After the AI says it is finished, the server runs it.

- **Passes:** mark the step done.
- **Fails:** send back only the last part of the output, about 1,000 tokens at most, and let the AI fix it.
- **Same failure three times in a row:** stop and notify Tri. More tries mostly burn tokens.
- Give each unattended task a token budget and a maximum number of turns. Stop and notify at either one.
- No check command: say "not verified" instead of "done".

Use `/goal` for the "keep going" part and add only the check and the stop rules. Try it as a Workflow first, since that may need no app changes.

- A check command from a repo's `t3.json` runs code on the Mac, so follow the approval rules project actions already have.
- **Tests:** a failing check never shows as done; three equal failures stop the task; a task over budget stops.

### Step 4. Make the hand-off brief complete

The existing brief has the goal, last reply, later messages, checklist, failed commands and files. Add what a new AI needs after a cut-off:

- The newest real request, kept in full up to 4,000 characters. Today later messages are cut at 500.
- Any command that was cut off, marked `interrupted`, with: "Check the result before running this again."
- Changed files from git, not only from the chat, because commands also change files.
- The check command and its last result.
- "Follow your own AGENTS.md or CLAUDE.md." Don't paste the instructions.

Keep the 16,000-token replay for switches Tri makes by hand. **Test:** extend `compactHandoff.test.ts` with a long last request followed by nudges and a cut-off command.

### Step 5. Learn from mistakes without a token bill

Tri's concern is right: a scheduled AI review would mostly spend tokens finding nothing. So nothing here runs AI on its own.

| Part                                                                       | When                     | AI tokens           |
| -------------------------------------------------------------------------- | ------------------------ | ------------------- |
| Log failed checks, repeated command failures, switches and tokens per task | Always, by the server    | 0                   |
| Group identical failures and count them                                    | Always, by plain code    | 0                   |
| Show "this failed in 3 different tasks" with a **Suggest a fix** button    | At 3 tasks               | 0                   |
| Small model reads the grouped summary and suggests **one** fix             | Only when Tri presses it | about 3k (estimate) |

- **Prefer a real fix over a rule.** A corrected script, test or doc costs nothing later. A rule is sent with every step.
- Tri approves every change. The AI never edits its own instructions.
- At most 10 learned rules, one line each. Adding an eleventh means removing one.
- If a rule hasn't reduced its failure after two weeks, offer to remove it.
- **Build this last, and only if the log shows repeats.** If it doesn't, skip the rest of this step.

### Step 6. Pick helper AIs on the server

When `delegate_task` arrives without a provider, fill it in from `resolveHelperRouting`. This makes Tri's order reliable and lets the instruction text get shorter. **Test:** a call with no provider lands on the first company with room.

## One setup for all three AIs

These change files on the Mac, so run them there. Back up each file first, and don't replace one that already has content without merging it.

| Piece               | Claude Code           | Codex                | Antigravity (Gemini)                                                                    |
| ------------------- | --------------------- | -------------------- | --------------------------------------------------------------------------------------- |
| Global instructions | `~/.claude/CLAUDE.md` | `~/.codex/AGENTS.md` | `~/.gemini/AGENTS.md` or `~/.gemini/GEMINI.md`                                          |
| Skills              | `~/.claude/skills`    | `~/.agents/skills`   | `~/.gemini/config/skills`, or list `~/.agents/skills` in `~/.gemini/config/skills.json` |
| MCP servers         | T3 Code's own list    | T3 Code's own list   | T3 Code's own list                                                                      |

1. **Instructions.** Put shared rules in `~/.agents/AGENTS.md`, under about 150 lines. Start `~/.claude/CLAUDE.md` with `@~/.agents/AGENTS.md` and keep Claude-only lines below it. Link the other two files to the shared one.
2. **Skills.** Link `~/.agents/skills` to `~/.claude/skills`, and list it for Antigravity.
3. **MCP servers.** Add them once in T3 Code's Tools settings, which gives them to every agent. No sync script needed.
4. **Hooks.** These don't carry over. Port only the ones that block dangerous commands.
5. **Check:** ask each AI for its first rule, its skills and its MCP servers, and compare.

## Decisions for Tri (my pick in bold)

- **A. Smaller model when only the big one is out?** **Ask once per task** / always / never.
- **B. How long to wait before switching?** **30 minutes** / always switch / always wait.
- **C. Token budget for an unattended task?** **Set one after a week of the Step 5 log**, so it's based on real use.
- **D. Learning loop?** **Free log now, AI only on a button press** / no learning at all.

## Claude sign-in: fine today

The first version warned that subscription sign-in might not be allowed here. Anthropic's help page has a June 15, 2026 notice saying the Agent SDK, `claude -p` and third-party apps "still draw from your subscription limits", with a planned change paused. An October 7, 2026 notice repeats this for the Agent SDK and `claude -p`. Recheck it now and then, because the paused change could return: https://support.claude.com/en/articles/15036540-use-the-claude-agent-sdk-with-your-plan

## Before merging any of this

- `AGENTS.md` wants features on web, desktop and both mobile apps in the same change, with translations.
- Steps that change text the AIs read (4 and 6) need the evals named in `evals/README.md`.
- `AGENTS.md` also says not to commit plans, so keep this file on the review branch and out of `main`.

## Sources

- Anthropic, Effective harnesses for long-running agents: https://anthropic.com/engineering/effective-harnesses-for-long-running-agents
- Anthropic, Effective context engineering for AI agents: https://anthropic.com/engineering/effective-context-engineering-for-ai-agents
- Prompt caching docs: https://docs.claude.com/en/docs/build-with-claude/prompt-caching
- LiteLLM reliability (cooldowns): https://docs.litellm.ai/docs/router/learn/reliability
- In this repo: `docs/user/providers-claude.md`, `providers-antigravity.md`, `composer.md` (goals), `workflows.md`, `tools.md`

These external sources, except the Claude help page, were carried over from the first version and not re-read.
