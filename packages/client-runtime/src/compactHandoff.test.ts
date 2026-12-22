import type { OrchestrationV2ProjectedTurnItem } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  buildCompactThreadHandoffBrief,
  createThreadHandoffStore,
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

    expect(markdown.length).toBeLessThanOrEqual(10_000);
    expect(markdown).toContain("- Never touch the parser.\n- Use the header row.");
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
    expect(markdown).toContain("(18 earlier left out)");
  });

  it("reads saved handoffs back after a restart", async () => {
    let contents: string | undefined;
    const file = {
      read: () => Promise.resolve(contents),
      write: (next: string) => {
        contents = next;
        return Promise.resolve();
      },
    };
    const brief = (text: string) => ({
      items: [makeProjected(0, { type: "user_message", text })],
      threadId: "thread-1",
    });
    const beforeRestart = createThreadHandoffStore(file);
    beforeRestart.save("env:one", brief("First task"), 1);
    await beforeRestart.flush();

    const afterRestart = createThreadHandoffStore(file);
    // Saved before the file is read, so the write must not drop the other thread's brief.
    afterRestart.save("env:two", brief("Second task"), 2);
    await afterRestart.flush();
    expect(afterRestart.read("env:one")?.markdown).toContain("First task");

    contents = "not json";
    const afterDamage = createThreadHandoffStore(file);
    await afterDamage.load();
    expect(afterDamage.read("env:one")).toBeNull();
  });
});
