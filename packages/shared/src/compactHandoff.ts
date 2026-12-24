import {
  type OrchestrationV2ProjectedTurnItem,
  type OrchestrationV2TurnItem,
  parseGoalCommand,
} from "@t3tools/contracts/orchestrationV2";

export interface CompactThreadHandoffInput {
  /** The whole thread, not only what follows the last fresh start: the goal can predate it. */
  readonly items: ReadonlyArray<Pick<OrchestrationV2ProjectedTurnItem, "item">>;
  readonly threadId: string;
  readonly branch?: string | null;
  readonly worktreePath?: string | null;
  readonly focus?: string;
  /** What git reports. Commands change files too, and the chat only shows the edit tools. */
  readonly changedFiles?: ReadonlyArray<{
    readonly path: string;
    readonly additions?: number;
    readonly deletions?: number;
  }>;
  readonly lastCheck?: {
    readonly command: string;
    readonly passed: boolean;
    readonly outputTail: string;
  };
}

export interface CompactThreadHandoffBrief {
  readonly markdown: string;
  readonly estimatedTokens: number;
  readonly filesCount: number;
  readonly messageCount: number;
}

/** About 4,000 tokens. The goal, newest request and interrupted commands together stay under it. */
const MAX_CHARS = 16_000;
const GOAL_MAX_CHARS = 1_500;
const NEWEST_REQUEST_MAX_CHARS = 4_000;
const USER_MESSAGES_MAX_CHARS = 3_500;
const MAX_INTERRUPTED_COMMANDS = 8;
const HANDOFF_BLOCK_PATTERN = /^\s*<handoff_context>[\s\S]*?<\/handoff_context>\s*/i;

/** Removes a leading `<handoff_context>` block so chaining `/handoff new` never nests old briefs. */
export function stripLeadingHandoffContext(text: string): string {
  let current = text;
  while (HANDOFF_BLOCK_PATTERN.test(current)) {
    current = current.replace(HANDOFF_BLOCK_PATTERN, "");
  }
  return current.trim();
}

export function formatHandoffPromptForFreshTurn(brief: string, nextPrompt: string): string {
  const cleanedPrompt = nextPrompt.trim() || "Continue from the handoff context above.";
  // A brief that quotes the tag would end the block early and leave its rest in the prompt.
  const body = brief.trim().replace(/<(\/?)handoff_context>/gi, "<$1handoff-context>");
  return `<handoff_context>\n${body}\n</handoff_context>\n\n${cleanedPrompt}`;
}

function collapseWhitespace(text: string): string {
  return text
    .replace(/\r\n?/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function clipText(text: string, maxChars: number): string {
  const normalized = collapseWhitespace(text);
  if (normalized.length <= maxChars) return normalized;
  return `${normalized.slice(0, Math.max(0, maxChars - 1)).trimEnd()}…`;
}

function clipTail(text: string, maxChars: number): string {
  const normalized = collapseWhitespace(text);
  if (normalized.length <= maxChars) return normalized;
  return `…${normalized.slice(normalized.length - Math.max(0, maxChars - 1)).trimStart()}`;
}

/** The newest entries that fit, in their original order. */
function keepNewest(lines: ReadonlyArray<string>, maxChars: number): ReadonlyArray<string> {
  let used = 0;
  let start = lines.length;
  while (start > 0 && used + lines[start - 1]!.length + 1 <= maxChars) {
    start -= 1;
    used += lines[start]!.length + 1;
  }
  return lines.slice(start);
}

function estimateTokens(text: string): number {
  return Math.max(1, Math.ceil(text.length / 4));
}

const NUDGE_PATTERN =
  /^(?:(?:ok|okay|yes|please|pls|just|now) )*(?:continue|keep going|carry on|go on|resume|retry|try again)(?: (?:please|pls|now|again|working|from here|(?:from )?where (?:you|we) (?:left off|stopped)|from the handoff context above))*$/;
const SHORT_REPLY_PATTERN =
  /^(?:(?:yes|yep|yeah|ok|okay|sure|please|pls|thanks|thank you|go ahead|go for it|proceed|do it|sounds good|looks good|lgtm|great|perfect)(?: |$))+$/;

/** Whether `text` only tells the agent to carry on, or only agrees with it. */
function bareMessageKind(text: string): "nudge" | "reply" | undefined {
  if (text.length > 100) return undefined;
  const words = text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, "")
    .replace(/\s+/g, " ")
    .trim();
  if (NUDGE_PATTERN.test(words)) return "nudge";
  return SHORT_REPLY_PATTERN.test(words) ? "reply" : undefined;
}

type UserMessage = Extract<OrchestrationV2TurnItem, { readonly type: "user_message" }>;

/** T3 Code's own messages: resuming after a limit or restart, an automatic switch, a wake. */
const isServerMessage = (item: UserMessage) =>
  item.createdBy === "agent" &&
  item.creationSource === "server" &&
  item.scheduledTaskId === undefined;

/**
 * What the user asked for in `item`, or undefined when it asks for nothing new. An old brief at
 * its start is left out, so briefs never nest.
 */
function userRequestText(item: UserMessage): string | undefined {
  if (isServerMessage(item)) return undefined;
  const text = stripLeadingHandoffContext(item.text);
  if (text.length === 0 || /^\/(?:clear|compact|handoff)\b/i.test(text)) return undefined;
  const goal = parseGoalCommand({ text });
  if (goal !== null && goal.type !== "set") return undefined;
  return bareMessageKind(text) === "nudge" ? undefined : text;
}

const asksForSomething = (request: string | undefined) =>
  request !== undefined && bareMessageKind(request) === undefined;

/**
 * Everything since the user last cleared the thread. A fresh start that only carries the work on
 * (T3 Code's own hand-off, or a user's brief sent with nothing new) is not a clear, so the goal
 * lives through any number of them.
 */
function itemsSinceUserClear(
  items: CompactThreadHandoffInput["items"],
): CompactThreadHandoffInput["items"] {
  const start = items.findLastIndex(
    ({ item }) =>
      item.type === "user_message" &&
      item.freshContext === true &&
      !isServerMessage(item) &&
      (!HANDOFF_BLOCK_PATTERN.test(item.text) || asksForSomething(userRequestText(item))),
  );
  return start === -1 ? items : items.slice(start);
}

/**
 * Claude reports a limit as a reply of its own ("You've hit your 5-hour limit"), between the limit
 * notice and the error that ends the run. It says nothing about where the work stands.
 */
function limitReplies(items: CompactThreadHandoffInput["items"]): ReadonlySet<string> {
  const replies = new Set<string>();
  let limitedRunId: string | null = null;
  let latest: string | undefined;
  for (const { item } of items) {
    if (item.type === "system_notice" && item.usageLimit !== undefined) {
      limitedRunId = item.runId;
      latest = undefined;
    } else if (item.runId === null || item.runId !== limitedRunId) {
      continue;
    } else if (item.type === "assistant_message") {
      latest = item.id;
    } else if (item.type === "error" && item.failure.class === "usage_limit") {
      if (latest !== undefined) replies.add(latest);
      limitedRunId = null;
    }
  }
  return replies;
}

/** Commands cut off mid-way settle as interrupted or cancelled, or never settle at all. */
function commandOutcome(
  item: Extract<OrchestrationV2TurnItem, { readonly type: "command_execution" }>,
): "passed" | "failed" | "interrupted" {
  if (item.status !== "completed" && item.status !== "failed") return "interrupted";
  return item.status === "failed" ||
    item.outputIndicatesFailure === true ||
    (item.exitCode !== undefined && item.exitCode !== 0)
    ? "failed"
    : "passed";
}

function fileLines(
  files: ReadonlyArray<{
    readonly path: string;
    readonly additions?: number;
    readonly deletions?: number;
  }>,
  title: string,
  maxShown: number,
): string {
  const shown = files.slice(-maxShown).map(({ path, additions = 0, deletions = 0 }) => {
    const delta = additions > 0 || deletions > 0 ? ` (+${additions}/-${deletions})` : "";
    return `- ${path}${delta}`;
  });
  const omitted = files.length - shown.length;
  return `${title} (${files.length}${omitted > 0 ? `, showing ${shown.length}` : ""}):\n${shown.join("\n")}`;
}

/**
 * Deterministically builds a token-efficient handoff brief from loaded thread items with zero
 * extra LLM tokens spent.
 */
export function buildCompactThreadHandoffBrief(
  input: CompactThreadHandoffInput,
): CompactThreadHandoffBrief {
  const requests: Array<string> = [];
  const assistantTexts: Array<string> = [];
  const fileStats = new Map<string, { additions: number; deletions: number }>();
  /** The last run of each command, oldest first. */
  const commands = new Map<
    string,
    {
      readonly outcome: ReturnType<typeof commandOutcome>;
      readonly exitCode: number | undefined;
      readonly outputTail: string;
    }
  >();
  let latestTodos: ReadonlyArray<{ readonly text: string; readonly status: string }> = [];

  const items = itemsSinceUserClear(input.items);
  const skippedReplies = limitReplies(items);
  for (const { item } of items) {
    if (item.type === "user_message") {
      const request = userRequestText(item);
      if (request !== undefined) requests.push(request);
      continue;
    }
    if (item.type === "assistant_message") {
      if (skippedReplies.has(item.id)) continue;
      const cleaned = collapseWhitespace(item.text);
      if (cleaned.length > 0) assistantTexts.push(cleaned);
      continue;
    }
    if (item.type === "file_change") {
      const existing = fileStats.get(item.fileName) ?? { additions: 0, deletions: 0 };
      fileStats.set(item.fileName, {
        additions: existing.additions + (item.additions ?? 0),
        deletions: existing.deletions + (item.deletions ?? 0),
      });
      continue;
    }
    if (item.type === "command_execution") {
      const command = item.input.replace(/\s+/g, " ").trim();
      const outcome = commandOutcome(item);
      commands.delete(command);
      commands.set(command, {
        outcome,
        exitCode: item.exitCode,
        outputTail: outcome === "failed" && item.output ? clipTail(item.output, 400) : "",
      });
      continue;
    }
    if (item.type === "todo_list" && item.steps.length > 0) {
      latestTodos = item.steps;
    }
  }

  // Sections run from most to least important, because a brief over budget loses its end.
  const sections: string[] = [];
  const goalIndex = requests.findIndex(asksForSomething);
  const newestIndex = requests.findLastIndex(asksForSomething);
  const goal = requests[goalIndex];
  const newest = requests[newestIndex];
  if (goal !== undefined && newest !== undefined) {
    if (goal === newest) {
      sections.push(`Goal: ${clipText(goal, NEWEST_REQUEST_MAX_CHARS)}`);
    } else {
      sections.push(
        `Goal: ${clipText(goal, GOAL_MAX_CHARS)}`,
        `User's newest request:\n${clipText(newest, NEWEST_REQUEST_MAX_CHARS)}`,
      );
    }
  }
  const lastRuns = [...commands].map(([command, run]) => ({ command, ...run }));
  const interrupted = lastRuns.filter(({ outcome }) => outcome === "interrupted");
  if (interrupted.length > 0) {
    const shown = interrupted.slice(-MAX_INTERRUPTED_COMMANDS);
    const omitted = interrupted.length - shown.length;
    const lines = shown.map(({ command }) => `- INTERRUPTED: \`${clipText(command, 300)}\``);
    sections.push(
      `Commands still running or cut off${omitted > 0 ? ` (${omitted} earlier left out)` : ""}. Check the result before running this again.\n${lines.join("\n")}`,
    );
  }
  const focus = input.focus?.trim();
  if (focus) {
    sections.push(`Focus: ${clipText(focus, 200)}`);
  }

  const workspaceParts: string[] = [];
  if (input.branch?.trim()) workspaceParts.push(`branch=${input.branch.trim()}`);
  if (input.worktreePath?.trim()) workspaceParts.push(`worktree=${input.worktreePath.trim()}`);
  if (workspaceParts.length > 0) {
    sections.push(`Workspace: ${workspaceParts.join(" · ")}`);
  }

  if (input.lastCheck !== undefined) {
    const { command, passed, outputTail } = input.lastCheck;
    const tail = passed ? "" : clipTail(outputTail, 1_500);
    sections.push(
      `Check command: ${passed ? "PASS" : "FAIL"}: \`${clipText(command, 300)}\`${tail ? `\n${tail}` : ""}`,
    );
  }

  const latestReply = assistantTexts.at(-1);
  if (latestReply !== undefined) {
    sections.push(`Where it stands (last reply):\n${clipText(latestReply, 2_000)}`);
  }

  // The user's own words hold the decisions and limits a summary tends to drop.
  const otherUserLines = requests.flatMap((text, index) =>
    index === goalIndex || index === newestIndex ? [] : [`- ${clipText(text, 500)}`],
  );
  const userLines = keepNewest(otherUserLines, USER_MESSAGES_MAX_CHARS);
  if (userLines.length > 0) {
    const omitted = otherUserLines.length - userLines.length;
    sections.push(
      `User's other messages, oldest first${omitted > 0 ? ` (${omitted} earlier left out)` : ""}:\n${userLines.join("\n")}`,
    );
  }

  if (latestTodos.length > 0) {
    const todoLines = latestTodos
      .slice(0, 12)
      .map((step) => `- [${step.status}] ${clipText(step.text, 120)}`);
    sections.push(`Checklist:\n${todoLines.join("\n")}`);
  }

  const failing = lastRuns.filter(({ outcome }) => outcome === "failed").slice(-4);
  if (failing.length > 0) {
    const lines = failing.map(({ command, exitCode, outputTail }) => {
      const code = exitCode === undefined ? "" : ` (exit ${exitCode})`;
      const tail = outputTail ? `\n  ${outputTail.replace(/\n/g, "\n  ")}` : "";
      return `- FAIL${code}: \`${clipText(command, 160)}\`${tail}`;
    });
    sections.push(`Failed and not passed since:\n${lines.join("\n")}`);
  }

  // Git leaves out what was already committed, so edits it does not list are still worth naming.
  const changedFiles = input.changedFiles ?? [];
  const editedFiles = Array.from(fileStats, ([path, stats]) => ({ path, ...stats }));
  const otherEditedFiles = editedFiles.filter(
    ({ path }) =>
      !changedFiles.some((changed) => path === changed.path || path.endsWith(`/${changed.path}`)),
  );
  if (changedFiles.length > 0) {
    sections.push(fileLines(changedFiles, "Changed files from git", 30));
  }
  if (otherEditedFiles.length > 0) {
    sections.push(fileLines(otherEditedFiles, "Files touched", 20));
  }

  const passing = lastRuns.filter(({ outcome }) => outcome === "passed").slice(-4);
  if (passing.length > 0) {
    const lines = passing.map(({ command }) => `- PASS: \`${clipText(command, 160)}\``);
    sections.push(`Recent commands:\n${lines.join("\n")}`);
  }

  const earlierReplies = assistantTexts.slice(-4, -1);
  if (earlierReplies.length > 0) {
    const lines = earlierReplies.map((text) => `- ${clipText(text, 300)}`);
    sections.push(`Earlier replies:\n${lines.join("\n")}`);
  }

  const pointer = `Follow your own AGENTS.md or CLAUDE.md. Check the repo before relying on this. Recover older details only if needed: t3_thread_read({ threadId: "${input.threadId}", view: "activity" })`;
  const header = "Compact handoff from earlier in this thread (fresh context started):";
  const bodyBudget = MAX_CHARS - header.length - pointer.length - 8;
  let body = sections.join("\n\n");
  if (body.length > bodyBudget) {
    const clipped = body.slice(0, bodyBudget - 2);
    const lastLine = clipped.lastIndexOf("\n");
    body = `${(lastLine > 0 ? clipped.slice(0, lastLine) : clipped).trimEnd()}\n…`;
  }
  const markdown = body ? `${header}\n\n${body}\n\n${pointer}` : `${header}\n\n${pointer}`;

  return {
    markdown,
    estimatedTokens: estimateTokens(markdown),
    filesCount: changedFiles.length + otherEditedFiles.length,
    messageCount: requests.length + assistantTexts.length,
  };
}
