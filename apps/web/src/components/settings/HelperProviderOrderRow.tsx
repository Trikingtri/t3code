import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { helperOrderRows } from "@t3tools/shared/helperRouting";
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
  const rows = helperOrderRows(props.order, props.providers);

  return (
    <SettingsRow
      serverScoped
      title={props.title}
      {...(props.id === undefined ? {} : { id: props.id })}
      settingKeys={["helperProviderOrder"]}
      description={gt`Agents hand subtasks to the first provider that is on and has at least 10% of its limit left. With all off, each agent chooses for itself.`}
    >
      <ol className="mt-2 flex flex-col">
        {rows.map(({ id, name, position, toggled, movedUp, movedDown }) => (
          <li key={id} className="flex items-center gap-2 py-1.5">
            <span className="w-4 text-xs tabular-nums text-muted-foreground">{position}</span>
            <span className="min-w-0 flex-1 text-sm break-words">{name}</span>
            {position === null ? null : (
              <>
                <Button
                  type="button"
                  size="icon-xs"
                  variant="ghost-muted"
                  disabled={movedUp === null}
                  aria-label={gt`Move ${{ name }} up`}
                  onClick={() => movedUp && props.onChange(movedUp)}
                >
                  <ArrowUpIcon />
                </Button>
                <Button
                  type="button"
                  size="icon-xs"
                  variant="ghost-muted"
                  disabled={movedDown === null}
                  aria-label={gt`Move ${{ name }} down`}
                  onClick={() => movedDown && props.onChange(movedDown)}
                >
                  <ArrowDownIcon />
                </Button>
              </>
            )}
            <Switch
              checked={position !== null}
              aria-label={gt`Use ${{ name }} for subtasks`}
              onCheckedChange={() => props.onChange(toggled)}
            />
          </li>
        ))}
      </ol>
      {rows.length === 0 ? (
        <p className="text-xs text-muted-foreground">
          <T>No providers are set up yet.</T>
        </p>
      ) : null}
    </SettingsRow>
  );
}
