import {
  summarizeContextTokenEfficiency,
  type ContextWindowSnapshot,
} from "@t3tools/client-runtime/state/context-window";
import { useGT } from "gt-react";
import { memo } from "react";

import { useFormattingLocale } from "../../i18n/I18nProvider";
import { formatContextWindowTokens } from "../../lib/contextWindow";
import { cn } from "../../lib/utils";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";

const RING_RADIUS = 5;
const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS;

export const ComposerTokenEfficiencyPill = memo(function ComposerTokenEfficiencyPill(props: {
  readonly contextWindow: ContextWindowSnapshot | null;
}) {
  const gt = useGT();
  const locale = useFormattingLocale();
  const summary = summarizeContextTokenEfficiency(props.contextWindow);
  if (summary === null || summary.usedTokens <= 0) return null;

  const usedFormatted = formatContextWindowTokens(summary.usedTokens, locale);
  const maxFormatted =
    summary.maxTokens !== null ? formatContextWindowTokens(summary.maxTokens, locale) : null;
  const fillFraction = summary.usedPercent !== null ? summary.usedPercent / 100 : 0.25;
  const dashOffset = RING_CIRCUMFERENCE * (1 - fillFraction);

  const label =
    summary.usedPercent !== null
      ? summary.cacheHitPercent !== null
        ? gt`${{ used: summary.usedPercent }}% · ${{ cached: summary.cacheHitPercent }}% cached`
        : gt`${{ used: summary.usedPercent }}%`
      : summary.cacheHitPercent !== null
        ? gt`${{ used: usedFormatted }} · ${{ cached: summary.cacheHitPercent }}% cached`
        : usedFormatted;

  const toneClass =
    summary.tone === "critical"
      ? "text-error-foreground"
      : summary.tone === "warning"
        ? "text-warning-foreground"
        : "text-muted-foreground hover:text-foreground";

  const ringStrokeClass =
    summary.tone === "critical"
      ? "stroke-error"
      : summary.tone === "warning"
        ? "stroke-warning"
        : "stroke-current";

  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <button
            type="button"
            data-slot="composer-token-efficiency"
            aria-label={gt`Context usage and prompt cache efficiency: ${{ label }}`}
            className={cn(
              "inline-flex h-6 shrink-0 items-center gap-1.5 rounded-full px-2 text-2xs font-medium tabular-nums transition-colors outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
              toneClass,
            )}
          />
        }
      >
        <svg aria-hidden="true" viewBox="0 0 14 14" className="size-3.5 shrink-0 -rotate-90">
          <circle
            cx="7"
            cy="7"
            r={RING_RADIUS}
            fill="none"
            stroke="currentColor"
            strokeOpacity="0.2"
            strokeWidth="1.6"
          />
          <circle
            cx="7"
            cy="7"
            r={RING_RADIUS}
            fill="none"
            strokeWidth="1.6"
            strokeLinecap="round"
            strokeDasharray={RING_CIRCUMFERENCE}
            strokeDashoffset={dashOffset}
            className={ringStrokeClass}
          />
        </svg>
        <span className="truncate">{label}</span>
      </TooltipTrigger>
      <TooltipPopup side="top" className="max-w-72">
        <div className="flex flex-col gap-1 text-xs">
          <span className="font-medium text-foreground">
            {maxFormatted !== null && summary.usedPercent !== null
              ? gt`Context: ${{ used: usedFormatted }} / ${{ max: maxFormatted }} (${{ pct: summary.usedPercent }}%)`
              : gt`Context: ${{ used: usedFormatted }} tokens`}
          </span>
          {summary.cacheHitPercent !== null && summary.inputTokens !== null ? (
            <span className="text-muted-foreground">
              {gt`Prompt cache: ${{ pct: summary.cacheHitPercent }}% cached (${{ cached: (summary.cachedInputTokens ?? 0).toLocaleString(locale) }} / ${{ input: summary.inputTokens.toLocaleString(locale) }} input)`}
            </span>
          ) : summary.inputTokens !== null ? (
            <span className="text-muted-foreground">
              {gt`Input: ${{ input: summary.inputTokens.toLocaleString(locale) }} tokens`}
            </span>
          ) : null}
          {summary.outputTokens !== null ? (
            <span className="text-muted-foreground">
              {gt`Output: ${{ output: summary.outputTokens.toLocaleString(locale) }} tokens`}
            </span>
          ) : null}
          {summary.compactionRecommended ? (
            <span className="text-warning-foreground">
              {gt`Context is getting full. Run /compact or start a fresh thread to save tokens.`}
            </span>
          ) : null}
        </div>
      </TooltipPopup>
    </Tooltip>
  );
});
