import type { OrchestrationV2ProjectedTurnItem } from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

export interface CompactThreadHandoffInput {
  readonly items: ReadonlyArray<OrchestrationV2ProjectedTurnItem>;
  readonly threadId: string;
  readonly branch?: string | null;
  readonly worktreePath?: string | null;
  readonly focus?: string;
  readonly maxChars?: number;
}

export interface CompactThreadHandoffBrief {
  readonly markdown: string;
  readonly estimatedTokens: number;
  readonly filesCount: number;
  readonly messageCount: number;
}

const DEFAULT_MAX_CHARS = 2600;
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
  return `<handoff_context>\n${brief.trim()}\n</handoff_context>\n\n${cleanedPrompt}`;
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

function estimateTokens(text: string): number {
  return Math.max(1, Math.ceil(text.length / 4));
}

function selectActiveSessionItems(
  items: ReadonlyArray<OrchestrationV2ProjectedTurnItem>,
): ReadonlyArray<OrchestrationV2ProjectedTurnItem> {
  let lastFreshIdx = -1;
  for (let idx = items.length - 1; idx >= 0; idx -= 1) {
    const item = items[idx]?.item;
    if (item?.type === "user_message" && item.freshContext === true) {
      lastFreshIdx = idx;
      break;
    }
  }
  if (lastFreshIdx <= 0) return items;
  const scoped = items.slice(lastFreshIdx);
  const hasConversation = scoped.some(
    (entry) => entry.item.type === "user_message" || entry.item.type === "assistant_message",
  );
  return hasConversation ? scoped : items;
}

/**
 * Deterministically builds a token-efficient handoff brief from loaded thread items with zero
 * extra LLM tokens spent.
 */
export function buildCompactThreadHandoffBrief(
  input: CompactThreadHandoffInput,
): CompactThreadHandoffBrief {
  const maxChars = Math.max(600, input.maxChars ?? DEFAULT_MAX_CHARS);
  const scoped = selectActiveSessionItems(input.items);

  const conversation: Array<{ readonly role: "user" | "assistant"; readonly text: string }> = [];
  const fileStats = new Map<string, { additions: number; deletions: number }>();
  const commands: Array<{
    readonly input: string;
    readonly failed: boolean;
    readonly exitCode: number | undefined;
    readonly outputTail: string;
  }> = [];
  let latestTodos: ReadonlyArray<{ readonly text: string; readonly status: string }> = [];

  for (const projected of scoped) {
    const { item } = projected;
    if (item.type === "user_message") {
      const cleaned = stripLeadingHandoffContext(item.text);
      if (cleaned.length > 0 && !/^\/(?:clear|compact|handoff)\b/i.test(cleaned)) {
        conversation.push({ role: "user", text: cleaned });
      }
      continue;
    }
    if (item.type === "assistant_message") {
      const cleaned = collapseWhitespace(item.text);
      if (cleaned.length > 0) {
        conversation.push({ role: "assistant", text: cleaned });
      }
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
      const failed =
        item.outputIndicatesFailure === true ||
        (item.exitCode !== undefined && item.exitCode !== 0);
      commands.push({
        input: clipText(item.input.replace(/\s+/g, " "), 110),
        failed,
        exitCode: item.exitCode,
        outputTail: failed && item.output ? clipTail(item.output, 200) : "",
      });
      continue;
    }
    if (item.type === "todo_list" && item.steps.length > 0) {
      latestTodos = item.steps;
    }
  }

  const sections: string[] = [];
  const firstUser = conversation.find((entry) => entry.role === "user");
  if (firstUser) {
    sections.push(`Goal: ${clipText(firstUser.text, 260)}`);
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

  // Sections run from most to least important, because a brief over budget loses its end.
  // The first user message is skipped when Goal already shows it.
  const recentMessages = conversation.slice(-4);
  if (recentMessages.length > 0) {
    const latestAssistantIdx = recentMessages.reduce(
      (last, entry, idx) => (entry.role === "assistant" ? idx : last),
      -1,
    );
    const turnLines: string[] = [];
    for (let idx = 0; idx < recentMessages.length; idx += 1) {
      const entry = recentMessages[idx]!;
      if (
        idx === 0 &&
        firstUser &&
        conversation.length <= recentMessages.length &&
        entry.role === "user" &&
        entry.text === firstUser.text
      ) {
        continue;
      }
      const limit = idx === latestAssistantIdx ? 680 : 200;
      const label = entry.role === "user" ? "User" : "Assistant";
      turnLines.push(`- ${label}: ${clipText(entry.text, limit)}`);
    }
    if (turnLines.length > 0) {
      sections.push(`Recent progress:\n${turnLines.join("\n")}`);
    }
  }

  if (latestTodos.length > 0) {
    const todoLines = latestTodos
      .slice(0, 6)
      .map((step) => `- [${step.status}] ${clipText(step.text, 120)}`);
    sections.push(`Checklist:\n${todoLines.join("\n")}`);
  }

  if (commands.length > 0) {
    const recentCommands = commands.slice(-3).map((cmd) => {
      if (!cmd.failed) return `- PASS: \`${cmd.input}\``;
      const code = cmd.exitCode === undefined ? "" : ` (exit ${cmd.exitCode})`;
      const tail = cmd.outputTail ? `\n  ${cmd.outputTail.replace(/\n/g, "\n  ")}` : "";
      return `- FAIL${code}: \`${cmd.input}\`${tail}`;
    });
    sections.push(`Recent commands:\n${recentCommands.join("\n")}`);
  }

  const touchedFiles = Array.from(fileStats.entries());
  if (touchedFiles.length > 0) {
    const shownFiles = touchedFiles.slice(-14).map(([fileName, stats]) => {
      const delta =
        stats.additions > 0 || stats.deletions > 0
          ? ` (+${stats.additions}/-${stats.deletions})`
          : "";
      return `- ${fileName}${delta}`;
    });
    const omitted = touchedFiles.length - shownFiles.length;
    sections.push(
      `Files touched (${touchedFiles.length}${omitted > 0 ? `, showing latest ${shownFiles.length}` : ""}):\n${shownFiles.join("\n")}`,
    );
  }

  const pointer = `Recover older details only if needed: t3_thread_read({ threadId: "${input.threadId}", view: "activity" })`;
  const header = "Compact handoff from earlier in this thread (fresh context started):";
  const bodyBudget = Math.max(300, maxChars - header.length - pointer.length - 8);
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
    filesCount: touchedFiles.length,
    messageCount: conversation.length,
  };
}

export interface SavedThreadHandoff {
  readonly markdown: string;
  readonly estimatedTokens: number;
  readonly savedAt: number;
}

const MAX_SAVED_HANDOFFS = 50;

const SavedThreadHandoffsJson = Schema.fromJsonString(
  Schema.Record(
    Schema.String,
    Schema.Struct({
      markdown: Schema.String,
      estimatedTokens: Schema.Number,
      savedAt: Schema.Number,
    }),
  ),
);
const decodeSavedHandoffs = Schema.decodeUnknownOption(SavedThreadHandoffsJson);
const encodeSavedHandoffs = Schema.encodeSync(SavedThreadHandoffsJson);

/**
 * The mobile clients' saved briefs, kept in one file so `/handoff resume` works after a restart.
 * Attaching a brief to the next fresh message is not saved: a pending `/clear` ends with the app.
 */
export function createThreadHandoffStore(file: {
  readonly read: () => Promise<string | undefined>;
  readonly write: (contents: string) => Promise<void>;
}) {
  let saved: Readonly<Record<string, SavedThreadHandoff>> = {};
  const attached = new Set<string>();
  let loading: Promise<void> | undefined;
  let writes: Promise<void> = Promise.resolve();

  const load = (): Promise<void> => {
    loading ??= file
      .read()
      .catch(() => undefined)
      .then((raw) => {
        const stored =
          raw === undefined ? {} : Option.getOrElse(decodeSavedHandoffs(raw), () => ({}));
        // Briefs saved before the file was read are newer than what it holds.
        saved = { ...stored, ...saved };
      });
    return loading;
  };

  const read = (threadKey: string): SavedThreadHandoff | null => saved[threadKey] ?? null;

  const setAttached = (threadKey: string, attach: boolean): void => {
    if (attach) attached.add(threadKey);
    else attached.delete(threadKey);
  };

  return {
    load,
    read,
    setAttached,
    /** The brief the next fresh message carries, when `/handoff new` armed one. */
    readAttached: (threadKey: string): SavedThreadHandoff | null =>
      attached.has(threadKey) ? read(threadKey) : null,
    /** Saves a new brief, or keeps the saved one when the thread has no messages loaded. */
    save: (
      threadKey: string,
      input: CompactThreadHandoffInput,
      now: number,
    ): SavedThreadHandoff => {
      const built = buildCompactThreadHandoffBrief(input);
      const existing = read(threadKey);
      if (built.messageCount === 0 && existing !== null) return existing;
      const entry = {
        markdown: built.markdown,
        estimatedTokens: built.estimatedTokens,
        savedAt: now,
      };
      saved = { ...saved, [threadKey]: entry };
      writes = writes
        .then(load)
        .then(() => {
          saved = Object.fromEntries(
            Object.entries(saved)
              .sort(([, left], [, right]) => right.savedAt - left.savedAt)
              .slice(0, MAX_SAVED_HANDOFFS),
          );
          return file.write(encodeSavedHandoffs(saved));
        })
        // The brief stays in memory; the next save writes again.
        .catch(() => undefined);
      return entry;
    },
    flush: (): Promise<void> => writes,
  };
}
