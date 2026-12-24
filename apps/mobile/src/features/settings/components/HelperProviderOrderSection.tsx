import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { helperOrderRows } from "@t3tools/shared/helperRouting";
import { T, useGT } from "gt-react-native";
import { View } from "react-native";

import { AppText as Text } from "../../../components/ui/AppText";
import { IconButton } from "../../../components/ui/IconButton";
import { ThemedSwitch } from "../../../components/ui/ThemedSwitch";
import { serverEnvironment } from "../../../state/server";
import { SettingsSection } from "./SettingsSection";

export function HelperProviderOrderSection(props: {
  readonly order: ReadonlyArray<ProviderInstanceId>;
  readonly environmentId: EnvironmentId;
  /** Each environment has its own providers, so several can't share one list. */
  readonly severalSelected: boolean;
  readonly disabled: boolean;
  readonly onChange: (order: ReadonlyArray<ProviderInstanceId>) => void;
}) {
  const gt = useGT();
  const { disabled, onChange } = props;
  const providers = useAtomValue(serverEnvironment.providersValueAtom(props.environmentId)) ?? [];
  const rows = props.severalSelected ? [] : helperOrderRows(props.order, providers);
  return (
    <SettingsSection title={gt`Subtask provider order`}>
      <Text className="px-4 py-3 text-sm text-foreground-muted">
        {props.severalSelected ? (
          <T>Select one environment to set its order.</T>
        ) : rows.length === 0 ? (
          <T>No providers are set up yet.</T>
        ) : (
          <T>
            Agents hand subtasks to the first provider that is on and has at least 10% of its limit
            left. With all off, each agent chooses for itself.
          </T>
        )}
      </Text>
      {rows.map(({ id, name, position, toggled, movedUp, movedDown }) => (
        <View key={id} className="min-h-14 flex-row items-center gap-3 px-4 py-2">
          <Text className="w-4 text-sm text-foreground-muted">{position}</Text>
          <Text className="flex-1 text-base text-foreground">{name}</Text>
          {position === null ? null : (
            <>
              <IconButton
                icon="arrow.up"
                accessibilityLabel={gt`Move ${{ name }} up`}
                disabled={disabled || movedUp === null}
                onPress={() => movedUp && onChange(movedUp)}
              />
              <IconButton
                icon="arrow.down"
                accessibilityLabel={gt`Move ${{ name }} down`}
                disabled={disabled || movedDown === null}
                onPress={() => movedDown && onChange(movedDown)}
              />
            </>
          )}
          <ThemedSwitch
            accessibilityLabel={gt`Use ${{ name }} for subtasks`}
            disabled={disabled}
            onValueChange={() => onChange(toggled)}
            value={position !== null}
          />
        </View>
      ))}
    </SettingsSection>
  );
}
