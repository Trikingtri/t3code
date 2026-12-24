import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import { describe, expect, it } from "vite-plus/test";

import { continueOnNextProvider } from "./continueOnNextProvider.ts";

const provider = (id: string, overrides: Partial<ServerProvider> = {}): ServerProvider => ({
  instanceId: ProviderInstanceId.make(id),
  driver: ProviderDriverKind.make("codex"),
  enabled: true,
  installed: true,
  version: null,
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-01-01T00:00:00.000Z",
  models: [
    { slug: "big", name: "Big", isCustom: false, isDefault: true, capabilities: null },
    { slug: "small", name: "Small", isCustom: false, capabilities: null },
  ],
  slashCommands: [],
  skills: [],
  ...overrides,
});

const used = (
  usedPercent: number,
  modelIds?: ReadonlyArray<string>,
): ServerProvider["usageLimits"] => ({
  checkedAt: "2026-01-01T00:00:00.000Z",
  windows: [
    {
      id: "weekly",
      kind: "weekly",
      label: "Weekly",
      usedPercent,
      ...(modelIds ? { modelIds: [...modelIds] } : {}),
    },
  ],
});

const claude = { driver: ProviderDriverKind.make("claudeAgent") };

const pick = (
  providers: ReadonlyArray<ServerProvider>,
  order: ReadonlyArray<string> = [],
  limitedDrivers: ReadonlyArray<string> = [],
) =>
  continueOnNextProvider({
    source: {
      providers,
      settings: {
        ...DEFAULT_SERVER_SETTINGS,
        providerInstances: Object.fromEntries(
          providers.map(({ instanceId, driver }) => [instanceId, { driver }]),
        ),
        helperProviderOrder: order.map((id) => ProviderInstanceId.make(id)),
      },
    },
    project: null,
    currentInstanceId: ProviderInstanceId.make("current"),
    limitedDrivers: new Set(limitedDrivers.map((driver) => ProviderDriverKind.make(driver))),
    now: Date.parse("2026-01-01T00:00:00.000Z"),
  });

describe("continueOnNextProvider", () => {
  it("follows the user's order", () => {
    const providers = [provider("a"), provider("b")];
    expect(pick(providers, ["b", "a"])?.modelSelection.instanceId).toBe("b");
    expect(pick(providers)?.modelSelection.instanceId).toBe("a");
  });

  it("skips the current, near-limit and signed-out providers", () => {
    const providers = [
      provider("current", claude),
      provider("low", { usageLimits: used(95) }),
      provider("out", { auth: { status: "unauthenticated" } }),
      provider("ok"),
    ];
    expect(pick(providers)?.modelSelection).toEqual({ instanceId: "ok", model: "big" });
  });

  it("skips other accounts of the company that limited the thread", () => {
    const current = provider("current", claude);
    const second = provider("second", claude);
    expect(pick([current, second])).toBeNull();
    expect(pick([current, second, provider("codex")], ["second", "codex"])?.modelSelection).toEqual(
      { instanceId: "codex", model: "big" },
    );
  });

  it("skips companies known to be limited", () => {
    const providers = [
      provider("current", { driver: ProviderDriverKind.make("antigravity") }),
      provider("a"),
      provider("b", claude),
    ];
    expect(pick(providers, [], ["codex"])?.modelSelection.instanceId).toBe("b");
    expect(pick(providers, [], ["codex", "claudeAgent"])).toBeNull();
  });

  it("never picks a model that is near its limit", () => {
    const providers = [provider("a", { usageLimits: used(95, ["big"]) })];
    expect(pick(providers)?.modelSelection.model).toBe("small");
  });

  it("returns null when nothing fits", () => {
    expect(pick([provider("current")])).toBeNull();
  });
});
