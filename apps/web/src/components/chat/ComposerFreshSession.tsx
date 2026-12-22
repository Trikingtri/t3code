import { mSource, msg } from "gt-react";
import { EraserIcon } from "lucide-react";

import type { MessageResolver } from "../../i18n/messages";

import type { ComposerBannerStackItem } from "./ComposerBannerStack";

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
