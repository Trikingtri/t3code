import { PROVIDER_DISPLAY_NAMES } from "@t3tools/contracts/model";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { resolveHelperRouting } from "./helperRouting.ts";
import { scheduledTaskDefaultModel, type ScheduledTaskModelSource } from "./scheduledTaskModel.ts";

/**
 * The next provider with room to carry on a thread that hit a usage limit. A second account of the
 * company that limited it is never one.
 */
export function continueOnNextProvider(input: {
  readonly source: ScheduledTaskModelSource | null;
  readonly project: Parameters<typeof scheduledTaskDefaultModel>[1];
  readonly currentInstanceId: ProviderInstanceId;
  /** Companies known to be limited, which their usage snapshot can miss. */
  readonly limitedDrivers?: ReadonlySet<ProviderDriverKind>;
  readonly now: number;
}): { readonly modelSelection: ModelSelection; readonly displayName: string } | null {
  const { source, project, currentInstanceId, limitedDrivers, now } = input;
  if (!source) return null;
  const { settings, providers } = source;
  const currentDriver = providers.find(
    ({ instanceId }) => instanceId === currentInstanceId,
  )?.driver;
  const order =
    settings.helperProviderOrder.length > 0
      ? settings.helperProviderOrder
      : providers.map((provider) => provider.instanceId);
  const routing = resolveHelperRouting({ order, providers, now });
  for (const { providerInstanceId, avoidModels = [] } of routing?.order ?? []) {
    const provider = providers.find((candidate) => candidate.instanceId === providerInstanceId);
    if (
      !provider ||
      providerInstanceId === currentInstanceId ||
      provider.driver === currentDriver ||
      limitedDrivers?.has(provider.driver) ||
      provider.status === "error" ||
      provider.status === "disabled"
    )
      continue;
    const usable: ServerProvider = {
      ...provider,
      models: provider.models.filter((model) => !avoidModels.includes(model.slug)),
    };
    const only = { ...source, providers: [usable] };
    const preferred = scheduledTaskDefaultModel(only, project);
    // A saved default can name a model that is near its limit; take the picker's default instead.
    const isAvoided = provider.models.some(
      (model) =>
        avoidModels.includes(model.slug) &&
        (model.slug === preferred?.model || model.aliases?.includes(preferred?.model ?? "")),
    );
    const modelSelection = isAvoided
      ? scheduledTaskDefaultModel(
          { ...only, settings: { ...settings, defaultModelSelection: null } },
          null,
        )
      : preferred;
    if (!modelSelection) continue;
    return {
      modelSelection,
      displayName:
        provider.displayName ?? PROVIDER_DISPLAY_NAMES[provider.driver] ?? provider.driver,
    };
  }
  return null;
}
