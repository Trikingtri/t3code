import { mSource, msg } from "gt-react";
import { EraserIcon, GaugeIcon } from "lucide-react";

import type { MessageResolver } from "../../i18n/messages";
import { InlineButton } from "../ui/button";

import type { ComposerBannerStackItem } from "./ComposerBannerStack";

/** Offers `/handoff new` before the chat compacts: the brief is built here, without the model. */
export function longChatBannerItem(
  input: {
    readonly tokens: string;
    readonly onStartFresh: () => void;
    readonly onDismiss: () => void;
  },
  resolve: MessageResolver = mSource,
): ComposerBannerStackItem {
  return {
    id: "long-chat",
    variant: "info",
    icon: <GaugeIcon />,
    title: resolve(msg`This chat is long (~${{ tokens: input.tokens }} tokens)`),
    description: resolve(msg("Starting fresh costs less per message.")),
    actions: (
      <span className="px-1">
        <InlineButton touchTarget="padded" onClick={input.onStartFresh}>
          {resolve(msg("Start fresh with handoff"))}
        </InlineButton>
      </span>
    ),
    dismissLabel: resolve(msg("Keep the current session")),
    onDismiss: input.onDismiss,
  };
}

/** Shown while `/clear` or `/handoff new` is armed; dismissing it keeps the current conversation. */
export function freshSessionBannerItem(
  onUndo: () => void,
  resolve: MessageResolver = mSource,
  handoffTokens?: number | null,
): ComposerBannerStackItem {
  const hasHandoff = typeof handoffTokens === "number" && handoffTokens > 0;
  return {
    id: "fresh-session",
    variant: "info",
    icon: <EraserIcon />,
    title: hasHandoff
      ? resolve(
          msg`Your next message starts fresh with your handoff (~${{ tokens: handoffTokens }} tokens)`,
        )
      : resolve(msg("Your next message starts a fresh session")),
    description: hasHandoff
      ? resolve(msg("Earlier messages stay hidden while your compact handoff carries over."))
      : resolve(msg("The agent won't see earlier messages in this thread.")),
    dismissLabel: resolve(msg("Keep the current session")),
    onDismiss: onUndo,
  };
}
