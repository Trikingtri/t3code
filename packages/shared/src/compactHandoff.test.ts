import type { OrchestrationV2ProjectedTurnItem } from "@t3tools/contracts/orchestrationV2";
import { describe, expect, it } from "vite-plus/test";

import {
  buildCompactThreadHandoffBrief,
  formatHandoffPromptForFreshTurn,
  stripLeadingHandoffContext,
} from "./compactHandoff.ts";

function makeProjected(
  position: number,
  item: Record<string, unknown>,
): OrchestrationV2ProjectedTurnItem {
  return {
    position,
    visibility: "local",
    sourceThreadId: "thread-1",
    sourceItemId: `item-${position}`,
    item: {
      id: `item-${position}`,
      threadId: "thread-1",
      runId: "run-1",
      status: "completed",
      startedAt: null,
      completedAt: null,
      updatedAt: "2026-12-21T00:00:00.000Z",
      ...item,
    },
  } as unknown as OrchestrationV2ProjectedTurnItem;
}

describe("compactHandoff", () => {
  it("strips nested handoff blocks cleanly", () => {
    const wrapped = formatHandoffPromptForFreshTurn("Goal: ship feature", "Now fix tests");
    expect(stripLeadingHandoffContext(wrapped)).toBe("Now fix tests");
    const doubleWrapped = formatHandoffPromptForFreshTurn("Goal: second", wrapped);
    expect(stripLeadingHandoffContext(doubleWrapped)).toBe("Now fix tests");
  });

  it("scopes to the latest freshContext boundary and masks passing command output", () => {
    const items: OrchestrationV2ProjectedTurnItem[] = [
      makeProjected(0, {
        type: "user_message",
        messageId: "m0",
        text: "Old task before clear",
        attachments: [],
      }),
      makeProjected(1, {
        type: "user_message",
        messageId: "m1",
        freshContext: true,
        text: formatHandoffPromptForFreshTurn("Goal: old", "Add /handoff new command"),
        attachments: [],
      }),
      makeProjected(2, {
        type: "file_change",
        fileName: "packages/shared/src/composerTrigger.ts",
        additions: 24,
        deletions: 2,
      }),
      makeProjected(3, {
        type: "command_execution",
        input: "vp test run composerTrigger.test.ts",
        exitCode: 0,
        output: "PASS ".repeat(200),
      }),
      makeProjected(4, {
        type: "command_execution",
        input: "vp run check",
        exitCode: 1,
        outputIndicatesFailure: true,
        output: "Error: type mismatch on line 42",
      }),
      makeProjected(5, {
        type: "assistant_message",
        messageId: "m2",
        text: "Implemented parser and hit a type mismatch on line 42.",
        streaming: false,
      }),
    ];

    const brief = buildCompactThreadHandoffBrief({
      items,
      threadId: "thread-1",
      branch: "feat/handoff",
      focus: "fix type mismatch",
    });

    expect(brief.markdown).toContain("Goal: Add /handoff new command");
    expect(brief.markdown).not.toContain("Old task before clear");
    expect(brief.markdown).toContain("Focus: fix type mismatch");
    expect(brief.markdown).toContain("branch=feat/handoff");
    expect(brief.markdown).toContain("packages/shared/src/composerTrigger.ts (+24/-2)");
    expect(brief.markdown).toContain("PASS: `vp test run composerTrigger.test.ts`");
    expect(brief.markdown).not.toContain("PASS PASS PASS");
    expect(brief.markdown).toContain("FAIL (exit 1): `vp run check`");
    expect(brief.markdown).toContain("Error: type mismatch on line 42");
    expect(brief.markdown).toContain('t3_thread_read({ threadId: "thread-1", view: "activity" })');
    expect(brief.filesCount).toBe(1);
    expect(brief.messageCount).toBe(2);
    expect(brief.estimatedTokens).toBeGreaterThan(20);
    expect(brief.estimatedTokens).toBeLessThan(700);
  });

  it("keeps the user's decisions and open failures when a busy thread goes over the size limit", () => {
    const run = (input: string, exitCode: number) => ({
      type: "command_execution",
      input,
      exitCode,
      output: "AssertionError: expected 3 rows ".repeat(30),
    });
    const items = [
      { type: "user_message", text: "Build the import screen. ".repeat(60) },
      { type: "user_message", text: "Never touch the parser." },
      ...Array.from({ length: 60 }, (_, index) => ({
        type: "file_change",
        fileName: `apps/web/src/components/settings/${"nested/".repeat(20)}Part${index}.tsx`,
      })),
      ...Array.from({ length: 12 }, () => ({
        type: "assistant_message",
        text: "Trying another way. ".repeat(40),
      })),
      run("vp run check", 1),
      run("vp test run Import.test.tsx", 1),
      run("vp run check", 0),
      { type: "user_message", text: "Use the header row." },
      { type: "assistant_message", text: `The header row is the cause. ${"Detail. ".repeat(400)}` },
    ].map((item, index) => makeProjected(index, item));

    const { markdown } = buildCompactThreadHandoffBrief({ items, threadId: "thread-1" });

    expect(markdown.length).toBeLessThanOrEqual(16_000);
    expect(markdown).toContain("newest request:\nUse the header row.");
    expect(markdown).toContain("- Never touch the parser.");
    expect(markdown).toContain("The header row is the cause.");
    expect(markdown).toContain("FAIL (exit 1): `vp test run Import.test.tsx`");
    expect(markdown).not.toContain("FAIL (exit 1): `vp run check`");
    expect(markdown).toContain("t3_thread_read");
  });

  it("drops the oldest user messages first and says how many", () => {
    const items = Array.from({ length: 30 }, (_, index) =>
      makeProjected(index, { type: "user_message", text: `Note ${index}: ${"x".repeat(300)}` }),
    );
    const { markdown } = buildCompactThreadHandoffBrief({ items, threadId: "thread-1" });
    expect(markdown).toContain("Note 29:");
    expect(markdown).not.toContain("Note 1:");
    expect(markdown).toContain("(17 earlier left out)");
  });

  /** What the server sends when it moves a thread to another AI by itself. */
  const serverHandoff = (items: ReadonlyArray<OrchestrationV2ProjectedTurnItem>) => ({
    type: "user_message",
    createdBy: "agent",
    creationSource: "server",
    freshContext: true,
    text: formatHandoffPromptForFreshTurn(
      buildCompactThreadHandoffBrief({ items, threadId: "thread-1" }).markdown,
      "Continue where you left off.",
    ),
  });
  const user = (text: string, extra: Record<string, unknown> = {}) => ({
    type: "user_message",
    createdBy: "user",
    creationSource: "web",
    text,
    ...extra,
  });
  const thread = (entries: ReadonlyArray<Record<string, unknown>>) =>
    entries.map((item, index) => makeProjected(index, item));

  it("keeps a long last request whole and names cut-off commands, whatever else is dropped", () => {
    const request = `Move the import to the worker. ${"Keep each row. ".repeat(250)}Then run it once.`;
    const command = (input: string, status: string) => ({
      type: "command_execution",
      input,
      status,
    });
    const { markdown } = buildCompactThreadHandoffBrief({
      items: thread([
        user(`Build the import screen. ${"Detail. ".repeat(400)}`),
        ...Array.from({ length: 20 }, (_, index) => user(`Note ${index}: ${"x".repeat(600)}`)),
        { type: "assistant_message", text: "Moving it now. ".repeat(400) },
        command("vp run migrate", "interrupted"),
        command("vp run migrate", "completed"),
        user(request),
        user("continue"),
        command("vp run import --all", "interrupted"),
        command("vp run seed", "running"),
        { ...user("Continue where you left off."), createdBy: "agent", creationSource: "server" },
        user("OK, keep going please!"),
        user("go ahead"),
      ]),
      threadId: "thread-1",
      changedFiles: Array.from({ length: 60 }, (_, index) => ({
        path: `src/${"nested/".repeat(20)}file${index}.ts`,
      })),
      lastCheck: { command: "vp test", passed: false, outputTail: "expected 3 rows ".repeat(200) },
    });

    expect(markdown.length).toBeLessThanOrEqual(16_000);
    expect(markdown).toContain(`User's newest request:\n${request}\n`);
    expect(markdown).toContain("Goal: Build the import screen.");
    expect(markdown).toContain(
      "Check the result before running this again.\n- INTERRUPTED: `vp run import --all`\n- INTERRUPTED: `vp run seed`\n",
    );
    expect(markdown).not.toContain("INTERRUPTED: `vp run migrate`");
    expect(markdown).toContain("Check command: FAIL: `vp test`");
    expect(markdown).not.toMatch(/keep going|continue where/i);
    expect(markdown).toContain("Follow your own AGENTS.md or CLAUDE.md.");
  });

  it("reports the last real reply, not the one Claude writes about its limit", () => {
    const limited = [
      user("Build the import screen."),
      { type: "assistant_message", text: "The parser is done. Next is the table." },
      { type: "system_notice", usageLimit: { resetAt: "2026-12-21T05:00:00.000Z" } },
      { type: "assistant_message", text: "You've hit your 5-hour limit" },
    ];
    const brief = (entries: ReadonlyArray<Record<string, unknown>>) =>
      buildCompactThreadHandoffBrief({ items: thread(entries), threadId: "thread-1" }).markdown;

    const failed = brief([...limited, { type: "error", failure: { class: "usage_limit" } }]);
    expect(failed).toContain("Where it stands (last reply):\nThe parser is done.");
    expect(failed).not.toContain("5-hour limit");

    // A turn that carried on after its limit cleared ends with a reply worth keeping.
    expect(brief([...limited, { type: "assistant_message", text: "The table works." }])).toContain(
      "Where it stands (last reply):\nThe table works.",
    );
  });

  it("carries the goal and newest request through two server hand-offs", () => {
    const first = thread([
      user("Old task"),
      user("Build the import screen.", { freshContext: true }),
      user("Use the header row."),
      { type: "command_execution", input: "vp run import", status: "interrupted" },
    ]);
    const second = [
      ...first,
      ...thread([
        serverHandoff(first),
        { type: "assistant_message", text: "The import had finished." },
      ]),
    ];
    const third = [
      ...second,
      ...thread([serverHandoff(second), { type: "assistant_message", text: "Writing the tests." }]),
    ];
    const { markdown } = buildCompactThreadHandoffBrief({ items: third, threadId: "thread-1" });

    expect(markdown).toContain("Goal: Build the import screen.");
    expect(markdown).toContain("newest request:\nUse the header row.");
    expect(markdown).toContain("Where it stands (last reply):\nWriting the tests.");
    expect(markdown).toContain("INTERRUPTED: `vp run import`");
    expect(markdown).not.toContain("Old task");
    expect(markdown).not.toContain("<handoff_context>");
    expect(markdown.match(/Goal:/g)).toHaveLength(1);

    const brief = (entries: ReadonlyArray<Record<string, unknown>>) =>
      buildCompactThreadHandoffBrief({
        items: [...third, ...thread(entries)],
        threadId: "thread-1",
      }).markdown;
    // The user's own brief with nothing new to do carries on; their /clear does not.
    const resumed = formatHandoffPromptForFreshTurn(markdown, "");
    expect(brief([user(resumed, { freshContext: true })])).toContain("Goal: Build the import");
    expect(brief([user("Fix the logo.", { freshContext: true })])).toContain("Goal: Fix the logo.");
    expect(brief([user("continue", { freshContext: true })])).not.toContain("Build the import");
  });
});
