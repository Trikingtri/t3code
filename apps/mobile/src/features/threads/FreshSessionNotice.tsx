import { useGT } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";

import { Notice } from "../../components/ui/Notice";
import { setFreshSessionPending, useComposerDraftSettings } from "../../state/use-composer-drafts";

/** Offers a fresh start on a long chat, then shows that one is armed; dismissing keeps the session. */
export function FreshSessionNotice(props: {
  readonly threadKey: string;
  readonly longChatTokens: number | null;
  readonly onStartFresh: () => void;
}) {
  const gt = useGT();
  const [dismissedKeys, setDismissedKeys] = useState<ReadonlySet<string>>(() => new Set());
  if (useComposerDraftSettings(props.threadKey).freshContext !== true) {
    if (props.longChatTokens === null || dismissedKeys.has(props.threadKey)) return null;
    const tokens = `${Math.round(props.longChatTokens / 1_000)}k`;
    return (
      <View className="px-4 pb-3">
        <Notice
          message={gt`This chat is long (~${{ tokens }} tokens). Starting fresh costs less per message.`}
          icon="arrow.clockwise"
          floating
          action={{ label: gt`Start fresh with handoff`, onPress: props.onStartFresh }}
          onDismiss={() => setDismissedKeys((current) => new Set(current).add(props.threadKey))}
          dismissLabel={gt`Keep the current session`}
        />
      </View>
    );
  }
  return (
    <View className="px-4 pb-3">
      <Notice
        message={gt`Your next message starts a fresh session. The agent won't see earlier messages in this thread.`}
        icon="arrow.clockwise"
        floating
        onDismiss={() => setFreshSessionPending(props.threadKey, false)}
        dismissLabel={gt`Keep the current session`}
      />
    </View>
  );
}
