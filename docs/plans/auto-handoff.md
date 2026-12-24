# Plan: automatic hand-off between AIs for long away-from-keyboard tasks

Written 2026-12-24 from research and a read of `local/fork-work-2026-12-21` (commit 54f77982). No app code was changed.
For Tri's builder. Do the steps in order. Each step names a test that must fail before the change and pass after it.

## What the fork already has (build on it, don't rebuild it)

- **Limit detection with reset times.** The Claude and Codex adapters mark a failed run `lastErrorClass: "usage_limit"` and store `usageLimitResetAt` (`apps/server/src/orchestration-v2/Adapters/ClaudeAdapter.ts`, `CodexAdapter.ts`, `provider/*UsageLimits.ts`).
- **Wait-and-resume on the same AI.** `usageLimitRecovery.ts` + `UsageLimitRecoveryWorker.ts` re-send "Continue where you left off." once the reset time passes, if `autoResumeLimitedThreads` is on. Its command ids are built from thread + run + reset time, so it can't fire twice for the same limit. Good pattern; reuse it.
- **Live usage per plan.** `packages/shared/src/helperRouting.ts` already knows how much is left per model and skips anything under 10%.
- **A compacting hand-over.** `packages/provider-core/src/server/handoffBudget.ts` replays history up to 16,000 tokens, hiding old passing command output and old plans.

What's missing is the glue: nothing switches AI by itself, the hand-over is a trimmed transcript rather than a state record, and nothing brings the work back to the first AI.

## What professionals do (short version, sources at the end)

1. **Detect real limits, not guesses.** Gateways (LiteLLM, OpenRouter) fail over on rate-limit and quota errors and honour the provider's reset or Retry-After time. Claude Code reports `rate_limit_event` with a reset time; Codex shows 5-hour and weekly windows.
2. **Circuit breaker with cooldown.** A provider that hit its limit is taken out of the rotation until its reset time (LiteLLM "cooldown"), then tried once ("half-open") before being trusted again. No retry loops against a provider that's out.
3. **State lives outside the chat.** Anthropic's long-running harness keeps a progress file, a JSON feature list where each item is only flipped to `passes: true`, and git commits after each finished step. A fresh agent starts by reading the progress file and `git log`, not the old conversation.
4. **Hand over a compact, structured note, not the history.** Keep decisions, open bugs and what's next; drop old tool output (Anthropic, "context engineering"). Re-load details on demand by file path.
5. **Protect the prompt cache.** Cached input costs about a tenth of normal input on Anthropic, and caching cut agent costs 41–80% in a 500-session study. Caches break when the start of the prompt changes or the model changes. So: stable instructions first, changing details last, and switch models as rarely as possible.
6. **Small model for cheap steps** (lookups, mechanical edits), big model for planning and hard fixes.
7. **Stay within terms.** One account per company. Rotating several accounts of the same company to get around limits is the kind of "bypassing our protective measures" consumer terms forbid.

## The ideas, ranked, with rough token savings

Savings assume a long task of about 200k tokens of history and 3 limit hits overnight. They're estimates from the sources' figures, not measurements.

| # | Idea | Rough saving |
|---|---|---|
| 1 | Task-state file + git checkpoint as the hand-over | Hand-over drops from ~16k to ~2–4k tokens per switch (75–85%), and avoids redoing work, which is usually the bigger cost |
| 2 | Automatic switch with a per-company circuit breaker | Saves the hours the task sits stuck; no wasted retries |
| 3 | Go back to the first AI after its reset | Keeps the most work on your preferred AI and its warm cache |
| 4 | Keep the real request pinned; "continue" is a server nudge | Stops the next AI from re-asking or doing the wrong thing |
| 5 | Cache-friendly hand-over layout + no flapping | Up to ~90% off repeated input on cache hits; each avoided switch saves one cold start |
| 6 | Server picks the helper AI, not the model's obedience | Cheap steps reliably go to small models (often 5–10x cheaper per token) |
| 7 | One shared instruction setup for all three AIs | Instructions cached once per AI instead of pasted into each hand-over |

## Build steps

### Step 1. Pin the real request; mark "continue" as a nudge
Today the button sends `continue` as a user message (`apps/web/src/components/chat/useComposerResume.ts:204`), which can push the real last request out of the hand-over budget.
- Send it the way the server's own resume does: `createdBy: "agent"`, `creationSource: "server"`, with a `usageLimitContinuationOfRunId`.
- In the hand-over builder, always include (outside the token cap) the thread's first user request and the newest real user message, and skip nudge messages.
- **Test:** build a hand-over for a thread whose last real message is a long request followed by three "continue" nudges and 20k tokens of tool output. Assert the request text is in the hand-over and no "continue" is. Fails today.

### Step 2. Task-state file (the hand-over's backbone)
Add a small JSON record per thread, stored by the server (and mirrored to `.t3/handoff/<thread-id>.json` in the worktree so any agent, including Claude Code, can read it):
```json
{ "goal": "...", "steps": [{"title": "...", "passes": false}],
  "decisions": ["..."], "openProblems": ["..."], "next": "...",
  "filesTouched": ["..."], "lastCommit": "abc123", "updatedAt": "..." }
```
- The agent updates it through a tiny MCP tool (`t3_task_state_update`) at the end of each step; add one line to `orchestrationInstructions.ts` asking for that. Only `passes`, `decisions`, `openProblems`, `next` are writable by the agent; the server fills `filesTouched` and `lastCommit` from git.
- Why the agent writes it *during* the work: when a limit hits, the AI that's out can't be asked for a summary, so the note must already exist.
- **Test:** an agent run that calls the tool twice leaves a record with both updates and the server-filled git fields; a call that tries to delete a step is refused.

### Step 3. Git checkpoint before any switch
Before handing over, the server records `HEAD` and `git diff --stat`, and makes a work-in-progress commit on the thread's own branch or worktree (never on `main`).
- This also fixes the collapse in `handoffBudget.ts:195`, where several edits to one file shrink to the last one: the diff is the truth, so the hand-over lists files and points at the commit instead of replaying edits.
- **Test:** a thread with uncommitted changes to two files, then a limit. After the switch, the branch has a new commit with both files, and the hand-over names that commit. Fails today.

### Step 4. Build the hand-over from state, not history
New hand-over order (cache-friendly: things that don't change first):
1. Fixed instruction block (same text every time).
2. The pinned original request and newest real request (Step 1).
3. The task-state record (Step 2).
4. Last commit + changed files (Step 3).
5. Only the last 1–2 turns, with any tool call that was cut off marked `interrupted`. Add: "Don't re-run commands that completed; check before re-running interrupted ones."
6. A line: "Earlier history is available with `t3_thread_read`."
Keep the current 16k replay as a fallback when a thread has no state record.
- **Test:** for a recorded 200k-token thread, the new hand-over is under 4k tokens and still contains the goal, next step, last commit and the interrupted command. Compare against the current builder in the same test to show the drop.

### Step 5. Per-company circuit breaker
A small module (e.g. `packages/shared/src/providerBreaker.ts`) keyed by company (`driver`), not by account:
- `closed` (fine) → on `usage_limit`, `open` until `usageLimitResetAt` (if missing, 30 minutes, doubling each time to a max of 5 hours) → after the reset, `half-open`: one try; success closes it, another limit re-opens it.
- `continueOnNextProvider` and `resolveHelperRouting` skip open companies.
- **Test (fake clock):** Gemini limit at 01:00 with reset 06:00 → breaker open; at 03:00 Gemini is skipped; at 06:01 it's half-open and allowed once; a second limit re-opens it until the new reset.

### Step 6. Switch automatically
New setting `autoSwitchOnLimit` (see Decision A). When a run fails with `usage_limit` and the setting is on, the server (not the browser, so it works with the laptop lid closed) picks the next closed company in `helperProviderOrder`, builds the Step 4 hand-over and starts the run, using the same deduplicated command-id pattern as `usageLimitRecovery.ts` so a restart can't start it twice.
- If every company is open, park the thread with "waiting until <earliest reset>" and let the existing resume worker pick it up then. No loop.
- Notify on each switch and when all are out (one notification each, not per retry).
- **Test:** with the setting on and Gemini limited, a new run starts on Codex with no user action, exactly once even if the worker ticks twice. With all three limited, no run starts and one "waiting" notice appears.

### Step 7. Go back to the first AI after its reset
When the first company in the order is closed again (its breaker reset) and the thread is on a later one, switch back **at the next finished step** (end of a turn, nothing running), using the same compact hand-over. Require at least 20 minutes on the current AI before any switch, to avoid flip-flopping (each switch means a cold cache).
- **Test:** thread moved Gemini→Codex at 01:00; Gemini resets 06:00; a Codex turn ends at 06:10 → next turn runs on Gemini. A turn in progress at 06:00 is not interrupted.

### Step 8. One account per company
`continueOnNextProvider.ts:21-34` walks provider *instances*, so two accounts of the same company count as two steps. Skip any instance whose `driver` matches the one that just hit its limit, and show a warning in settings if two instances share a driver in the order list.
- **Test:** order [Claude account A, Claude account B, Codex], A limited → next is Codex, not B.

### Step 9. Server-enforced helper routing
`helperRouting.ts:15` and `orchestrationInstructions.ts:41` ask the AI to follow the order. Instead, when `delegate_task` arrives without a provider, the server fills it from `resolveHelperRouting` (and picks the smallest model for tasks the caller marks `kind: "lookup" | "mechanical"`). Keep the instruction text short, since the server now does the work.
- **Test:** a `delegate_task` call with no provider lands on the first open company's smallest model, even when the calling AI's instructions say nothing about the order.

## Carrying your Claude Code setup to every AI

Good news first: the Claude adapter already loads your own Claude Code settings (`settingSources: ["user","project","local"]` in `ClaudeAdapter.ts`), so Claude inside T3 Code already sees your global CLAUDE.md, skills and hooks. Codex and Gemini run through their own CLIs, which read their own files. So most of this is setting up files on your Mac once, plus small app help. These steps change files on your computer, so they're for you or your builder to run there.

How professionals do it: one source file for shared instructions, with links or imports from each tool's own file name; skills in the shared SKILL.md format; MCP servers from one list copied into each tool's config. Keep the shared file short (guides suggest under ~150 lines): it's sent every turn, but it stays the same, so it's cached cheaply.

| Piece | Claude Code | Codex | Gemini CLI | Carries over? |
|---|---|---|---|---|
| Global instructions | `~/.claude/CLAUDE.md` (supports `@file` imports) | `~/.codex/AGENTS.md` | `~/.gemini/GEMINI.md`, or `context.fileName` in settings | Yes, via one shared file |
| Project instructions | `CLAUDE.md` (falls back to `AGENTS.md`) | `AGENTS.md` | `GEMINI.md` or `context.fileName` | Yes |
| Skills (SKILL.md) | `~/.claude/skills` | `~/.agents/skills` | check your version supports Agent Skills | Mostly; Claude-only fields are ignored |
| Slash commands | `.claude/commands` / skills | skills (custom prompts are older) | `~/.gemini/commands/*.toml` | Partly; rewrite the few you use |
| Hooks | `settings.json` hooks | own hook system, different events | own hook system, different events | Only by hand, one by one |
| MCP servers | `.mcp.json` / `~/.claude.json` | `config.toml [mcp_servers]` | `settings.json mcpServers` | Yes, from one list |
| Subagents, plan mode, output styles | Claude only | no | no | No |

### Setup steps
- **S1. One shared instruction file.** Move tool-neutral rules into `~/.agents/AGENTS.md`. Make `~/.claude/CLAUDE.md` start with `@~/.agents/AGENTS.md` and keep only Claude-only lines below it. Link `~/.codex/AGENTS.md` and `~/.gemini/GEMINI.md` to the shared file. In repos, make `AGENTS.md` the source and put `@AGENTS.md` in `CLAUDE.md`. **Check:** ask each AI in T3 Code "what's the first rule in your instructions?" and get the same answer.
- **S2. Skills.** Link `~/.agents/skills` to `~/.claude/skills` so Codex sees the same skills. Skills cost about 100 tokens each until used, so they're the cheap way to share know-how. **Check:** Codex lists your skills by name.
- **S3. MCP servers from one list.** Keep one `~/.agents/mcp.json` and a small script that writes it into the three configs. **Check:** each AI lists the same servers.
- **S4. Hooks.** List your hooks; port only the ones that protect you (blocking risky commands, running a formatter). Anything that can't port, T3 Code can enforce itself with its approval modes.
- **S5. In the app: a "Setup check" panel** in settings showing, per AI, which instruction file, how many skills and which MCP servers it loaded. **Test:** with the shared file linked, all three rows show it; with Codex's link removed, the Codex row shows a warning.
- **S6. Same hand-off files as Claude Code.** Let the Step 2 state file also be written as a markdown note in the folder your Claude Code setup uses for hand-offs (a setting, default `~/.claude/handoffs/`), in the same format. Then a task started in T3 Code can be picked up in Claude Code and the other way round. **Test:** finishing a step in T3 Code writes the note; starting a T3 thread with an existing note pre-fills the state record.

Don't paste the whole setup into each hand-over. Each AI already loads its own instructions; the hand-over just says "Follow your AGENTS.md; task state is at <path>."

## Decisions for Tri (my pick in bold)

- **A. Switch automatically when a limit hits?** Off / **on, with a notification on each switch** / ask each time. Asking each time defeats away-from-keyboard work.
- **B. Go back to the first AI after its reset?** **Yes, at the next finished step** / no, stay where it is.
- **C. One account per company only?** **Yes.** Rotating accounts of the same company is a terms risk and can get accounts suspended.
- **D. Hand-over style:** full replay / **state record + last two turns, full replay only as fallback.**
- **E. Automatic work-in-progress commit before a switch?** **Yes, on the thread's own branch only.**
- **F. Instruction setup:** link your whole CLAUDE.md to the others (fast) / **split into a shared file plus Claude-only extras** (cleaner, because Claude-specific tool names confuse the other AIs).
- **G. Check how T3 Code signs in to Claude.** In February 2026 Anthropic said Pro/Max sign-ins are only for Claude Code and claude.ai, and named third-party tools and the Agent SDK as excluded. T3 Code drives Claude through the Agent SDK, so worth checking whether your setup uses your subscription sign-in there; an API key is the clearly allowed route. I haven't verified how your install signs in.

## Sources
- LiteLLM reliability (fallbacks, cooldowns, Retry-After): https://docs.litellm.ai/docs/router/learn/reliability
- OpenRouter model fallbacks: https://openrouter.ai/docs/guides/routing/model-fallbacks
- Anthropic, Effective harnesses for long-running agents: https://anthropic.com/engineering/effective-harnesses-for-long-running-agents
- Anthropic, Effective context engineering for AI agents: https://anthropic.com/engineering/effective-context-engineering-for-ai-agents
- Claude Code team, prompt caching lessons: https://claude.com/blog/lessons-from-building-claude-code-prompt-caching-is-everything
- Prompt caching docs: https://docs.claude.com/en/docs/build-with-claude/prompt-caching
- "Don't Break the Cache" study (41–80% savings): https://arxiv.org/pdf/2601.06007
- Codex usage limits and resets: https://help.openai.com/en/articles/20001498-how-resets-work-in-codex
- Anthropic consumer terms: https://www.anthropic.com/legal/consumer-terms
- The Register on subscription sign-ins in other tools (Feb 2026): https://www.theregister.com/2026/02/20/anthropic_clarifies_ban_third_party_claude_access
- One instruction file across tools: https://codex.danielvaughan.com/2026/05/27/agent-instruction-files-agents-md-claude-md-cross-tool-portability-codex-cli/
- Portable SKILL.md skills: https://codex.danielvaughan.com/2026/05/05/agent-skills-open-standard-portable-skills-codex-cli-cross-agent/
- Codex skills: https://developers.openai.com/codex/skills
- Gemini CLI context files: https://google-gemini.github.io/gemini-cli/docs/cli/gemini-md.html
