import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { assert, describe, it } from "@effect/vitest";

import { helperOrderRows, resolveHelperRouting } from "./helperRouting.ts";

const NOW = Date.parse("2026-12-22T12:00:00.000Z");
const LATER = "2026-12-22T15:00:00.000Z";
const EARLIER = "2026-12-22T09:00:00.000Z";

type Window = NonNullable<ServerProvider["usageLimits"]>["windows"][number];
const provider = (
  id: string,
  driver: string,
  models: ReadonlyArray<string>,
  windows: ReadonlyArray<Pick<Window, "id" | "usedPercent"> & Partial<Window>>,
) => ({
  instanceId: ProviderInstanceId.make(id),
  driver: ProviderDriverKind.make(driver),
  models: models.map((slug) => ({ slug, name: slug, isCustom: false, capabilities: null })),
  usageLimits: {
    checkedAt: EARLIER,
    windows: windows.map((window) => ({ label: window.id, resetsAt: LATER, ...window })),
  } as ServerProvider["usageLimits"],
});
const antigravity = ProviderInstanceId.make("antigravity");
const codex = ProviderInstanceId.make("codex");
const claude = ProviderInstanceId.make("claudeAgent");
const order = [antigravity, codex, claude];
const route = (providers: Parameters<typeof resolveHelperRouting>[0]["providers"]) => {
  const routing = resolveHelperRouting({ order, providers, now: NOW });
  return (
    routing && {
      order: routing.order,
      nearLimit: routing.nearLimit ?? [],
    }
  );
};

describe("resolveHelperRouting", () => {
  it("keeps the user's order and drops plans close to their tightest limit", () => {
    const routing = route([
      provider(
        "claudeAgent",
        "claudeAgent",
        ["claude-haiku-5-5"],
        [
          { id: "five_hour", usedPercent: 20 },
          { id: "seven_day", usedPercent: 60 },
          { id: "monthly_spend", usedPercent: 100 },
        ],
      ),
      provider(
        "codex",
        "codex",
        ["gpt-6-luna"],
        [
          { id: "primary", usedPercent: 5 },
          { id: "secondary", usedPercent: 95 },
        ],
      ),
      provider(
        "antigravity",
        "antigravity",
        ["gemini-a", "gemini-b"],
        [
          { id: "a", usedPercent: 100, modelIds: ["gemini-a"] },
          { id: "b", usedPercent: 30, modelIds: ["gemini-b"] },
        ],
      ),
    ]);
    assert.deepEqual(routing, {
      order: [
        { providerInstanceId: antigravity, remainingPercent: 70, avoidModels: ["gemini-a"] },
        { providerInstanceId: claude, remainingPercent: 40 },
      ],
      nearLimit: [codex],
    });
  });

  it("counts a limit whose reset time has passed as full again", () => {
    const routing = route([
      provider(
        "codex",
        "codex",
        ["gpt-6-luna"],
        [{ id: "primary", usedPercent: 100, resetsAt: EARLIER }],
      ),
    ]);
    assert.deepEqual(routing?.order, [{ providerInstanceId: codex, remainingPercent: 100 }]);
  });

  it("gives no routing without an order, or when every plan is close to its limit", () => {
    const spent = provider("codex", "codex", ["gpt-6-luna"], [{ id: "primary", usedPercent: 99 }]);
    assert.isUndefined(route([spent]));
    assert.isUndefined(resolveHelperRouting({ order: [], providers: [spent], now: NOW }));
  });
});

describe("helperOrderRows", () => {
  const usable = (id: ProviderInstanceId, installed = true) => ({
    instanceId: id,
    driver: ProviderDriverKind.make(id),
    enabled: true,
    installed,
  });

  it("lists chosen providers first and leaves out ones that are not installed", () => {
    const rows = helperOrderRows(
      [codex, antigravity],
      [usable(claude), usable(antigravity, false), usable(codex)],
    );
    assert.deepEqual(
      rows.map(({ id, position, toggled }) => ({ id, position, toggled })),
      [
        { id: codex, position: 1, toggled: [] },
        { id: claude, position: null, toggled: [codex, claude] },
      ],
    );
  });

  it("moves a provider only where there is room", () => {
    const [first, last] = helperOrderRows([codex, claude], [usable(claude), usable(codex)]);
    assert.isNull(first!.movedUp);
    assert.deepEqual(first!.movedDown, [claude, codex]);
    assert.deepEqual(last!.movedUp, [claude, codex]);
    assert.isNull(last!.movedDown);
  });
});
