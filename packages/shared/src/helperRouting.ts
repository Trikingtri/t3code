import { PROVIDER_DISPLAY_NAMES } from "@t3tools/contracts/model";
import type { OrchestratorMcpHelperRouting } from "@t3tools/contracts/orchestratorMcp";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProviderUsageWindow } from "@t3tools/contracts/providerUsageLimits";
import type { ServerProvider } from "@t3tools/contracts/server";

import { planUsageWindows, remainingPercent, windowLimitsModel } from "./usageLimits.ts";

/** A plan with less left than this is kept for the user's own chats. */
const HELPER_MIN_REMAINING_PERCENT = 10;

const HELPER_ROUTING_INSTRUCTIONS =
  "The user set this order to save tokens. No model named by the user: `delegate_task` to the first in `order` that suits the task. Native subagents only when that is your own provider. Lookups and mechanical edits: its smallest model. Hits a limit: move to the next. Omit `runtimeMode`, even for read-only work: a stricter one leaves the helper waiting for approvals. A few tool calls: do it yourself. Give each helper the exact files and ask for a short result.";

const isCurrent = (window: ServerProviderUsageWindow, now: number) => {
  const resetsAt = Date.parse(window.resetsAt ?? "");
  return !Number.isFinite(resetsAt) || resetsAt > now;
};

/** What the tightest limit on `model` leaves, or undefined when the plan reports none. */
function modelRemainingPercent(
  provider: Pick<ServerProvider, "driver" | "usageLimits">,
  model: string,
  now: number,
): number | undefined {
  const windows = planUsageWindows(provider.driver, provider.usageLimits?.windows ?? []);
  // Claude's monthly spend cap covers extra usage when the account has plan windows.
  const hasClaudePlanWindows =
    provider.driver === "claudeAgent" &&
    windows.some(({ id }) => id === "five_hour" || id === "seven_day");
  const left = windows.flatMap((window) =>
    (hasClaudePlanWindows && window.id === "monthly_spend") ||
    !windowLimitsModel(window, model) ||
    window.modelIds?.includes(model) === false ||
    window.providerIds?.includes(model.split("/")[0] ?? "") === false
      ? []
      : [isCurrent(window, now) ? remainingPercent(window) : 100],
  );
  return left.length === 0 ? undefined : Math.min(...left);
}

/** Which providers an agent should hand work to, or undefined when the user set no order. */
export function resolveHelperRouting(input: {
  readonly order: ReadonlyArray<ProviderInstanceId>;
  /** Only providers this caller can delegate to. */
  readonly providers: ReadonlyArray<
    Pick<ServerProvider, "instanceId" | "driver" | "usageLimits" | "models">
  >;
  readonly now: number;
}): OrchestratorMcpHelperRouting | undefined {
  const order: Array<OrchestratorMcpHelperRouting["order"][number]> = [];
  const nearLimit: Array<ProviderInstanceId> = [];
  for (const instanceId of input.order) {
    const provider = input.providers.find((candidate) => candidate.instanceId === instanceId);
    if (provider === undefined) continue;
    const models = provider.models.map(({ slug }) => ({
      slug,
      left: modelRemainingPercent(provider, slug, input.now),
    }));
    const isLow = ({ left }: { readonly left: number | undefined }) =>
      left !== undefined && left < HELPER_MIN_REMAINING_PERCENT;
    if (models.length > 0 && models.every(isLow)) {
      nearLimit.push(instanceId);
      continue;
    }
    const known = models.flatMap(({ left }) => (left === undefined ? [] : [left]));
    const avoidModels = models.filter(isLow).map(({ slug }) => slug);
    order.push({
      providerInstanceId: instanceId,
      ...(known.length === 0 ? {} : { remainingPercent: Math.max(...known) }),
      ...(avoidModels.length === 0 ? {} : { avoidModels }),
    });
  }
  if (order.length === 0) return undefined;
  return {
    order,
    ...(nearLimit.length === 0 ? {} : { nearLimit }),
    instructions: HELPER_ROUTING_INSTRUCTIONS,
  };
}

/** The settings list: chosen providers in order, then the other usable ones, each with its edits. */
export function helperOrderRows(
  order: ReadonlyArray<ProviderInstanceId>,
  providers: ReadonlyArray<
    Pick<ServerProvider, "instanceId" | "driver" | "displayName" | "enabled" | "installed">
  >,
) {
  const usable = providers.filter((provider) => provider.enabled && provider.installed);
  const chosen = order.filter((id) => usable.some(({ instanceId }) => instanceId === id));
  const swap = (index: number, by: -1 | 1) => {
    const next = [...chosen];
    [next[index], next[index + by]] = [next[index + by]!, next[index]!];
    return next;
  };
  const others = usable.flatMap(({ instanceId }) =>
    chosen.includes(instanceId) ? [] : [instanceId],
  );
  return [...chosen, ...others].map((id, index) => {
    const provider = usable.find(({ instanceId }) => instanceId === id)!;
    const on = index < chosen.length;
    return {
      id,
      name: provider.displayName ?? PROVIDER_DISPLAY_NAMES[provider.driver] ?? id,
      position: on ? index + 1 : null,
      toggled: on ? chosen.filter((other) => other !== id) : [...chosen, id],
      movedUp: on && index > 0 ? swap(index, -1) : null,
      movedDown: on && index < chosen.length - 1 ? swap(index, 1) : null,
    };
  });
}
