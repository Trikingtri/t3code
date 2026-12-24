import type { OrchestrationV2ProjectedTurnItem } from "@t3tools/contracts/orchestrationV2";
import { describe, expect, it } from "vite-plus/test";

import { createThreadHandoffStore } from "./threadHandoffStore.ts";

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

describe("threadHandoffStore", () => {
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
