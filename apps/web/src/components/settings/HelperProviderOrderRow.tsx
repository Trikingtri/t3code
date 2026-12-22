import {
  PROVIDER_DISPLAY_NAMES,
  type ProviderInstanceId,
  type ServerProvider,
} from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { ArrowDownIcon, ArrowUpIcon } from "lucide-react";

import { Button } from "../ui/button";
import { Switch } from "../ui/switch";
import { SettingsRow } from "./settingsLayout";

export function HelperProviderOrderRow(props: {
  readonly title: string;
  readonly id?: string | undefined;
  readonly order: ReadonlyArray<ProviderInstanceId>;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly onChange: (order: ReadonlyArray<ProviderInstanceId>) => void;
}) {
  const gt = useGT();
  const usable = props.providers.filter((provider) => provider.enabled && provider.installed);
  const chosen = props.order.flatMap((id) => usable.filter(({ instanceId }) => instanceId === id));
  const rows = [...chosen, ...usable.filter(({ instanceId }) => !props.order.includes(instanceId))];
  const chosenIds = chosen.map(({ instanceId }) => instanceId);
  const swap = (index: number, by: -1 | 1) => {
    const next = [...chosenIds];
    [next[index], next[index + by]] = [next[index + by]!, next[index]!];
    props.onChange(next);
  };

  return (
    <SettingsRow
      serverScoped
      title={props.title}
      {...(props.id === undefined ? {} : { id: props.id })}
      settingKeys={["helperProviderOrder"]}
      description={gt`Agents hand subtasks to the first provider that is on and has at least 10% of its limit left. With all off, each agent chooses for itself.`}
    >
      <ol className="mt-2 flex flex-col">
        {rows.map((provider, index) => {
          const name =
            provider.displayName ?? PROVIDER_DISPLAY_NAMES[provider.driver] ?? provider.instanceId;
          const on = index < chosen.length;
          return (
            <li key={provider.instanceId} className="flex items-center gap-2 py-1.5">
              <span className="w-4 text-xs tabular-nums text-muted-foreground">
                {on ? index + 1 : null}
              </span>
              <span className="min-w-0 flex-1 text-sm break-words">{name}</span>
              {on ? (
                <>
                  <Button
                    type="button"
                    size="icon-xs"
                    variant="ghost-muted"
                    disabled={index === 0}
                    aria-label={gt`Move ${{ name }} up`}
                    onClick={() => swap(index, -1)}
                  >
                    <ArrowUpIcon />
                  </Button>
                  <Button
                    type="button"
                    size="icon-xs"
                    variant="ghost-muted"
                    disabled={index === chosen.length - 1}
                    aria-label={gt`Move ${{ name }} down`}
                    onClick={() => swap(index, 1)}
                  >
                    <ArrowDownIcon />
                  </Button>
                </>
              ) : null}
              <Switch
                checked={on}
                aria-label={gt`Use ${{ name }} for subtasks`}
                onCheckedChange={(checked) =>
                  props.onChange(
                    checked
                      ? [...chosenIds, provider.instanceId]
                      : chosenIds.filter((id) => id !== provider.instanceId),
                  )
                }
              />
            </li>
          );
        })}
      </ol>
      {rows.length === 0 ? (
        <p className="text-xs text-muted-foreground">
          <T>No providers are set up yet.</T>
        </p>
      ) : null}
    </SettingsRow>
  );
}
