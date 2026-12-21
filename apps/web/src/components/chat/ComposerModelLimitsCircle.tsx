import { useAtomValue } from "@effect/atom-react";
import type { ProviderDriverKind, ServerProviderUsageWindow } from "@t3tools/contracts";
import {
  collectLimitAccounts,
  collectLimitPools,
  displayLimitWindows,
  paceOf,
  paceRemainingPercent,
  usageLimitDisplayPercent,
  type LimitPool,
  type LimitPoolWindow,
} from "@t3tools/shared/usageLimits";
import { formatResetsIn } from "@t3tools/shared/usageLimitsCopy";
import { Link } from "@tanstack/react-router";
import { T, useGT, useMessages } from "gt-react";
import { memo } from "react";

import { useNowMinute } from "../../hooks/useNowMinute";
import {
  useClientSettings,
  usePrimarySettings,
  useUpdatePrimarySettings,
} from "../../hooks/useSettings";
import { cn } from "../../lib/utils";
import { environmentPresentations } from "../../state/presentation";
import { formatUpcomingTimestamp } from "../../timestampFormat";
import { providerClients } from "../settings/providerDriverMeta";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { barColor } from "../usage/UsageLimits";
import { useComposerMenuProps } from "./composerEventScope";
import { ProviderInstanceIcon } from "./ProviderInstanceIcon";

const RING_RADIUS = 6;
const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS;

interface ModelLimitGroup {
  readonly key: string;
  readonly driver: ProviderDriverKind;
  readonly label: string;
  readonly isActive: boolean;
  readonly windows: ReadonlyArray<LimitPoolWindow>;
  readonly lowestRemaining: number;
}

function windowRemainingPercent(window: LimitPoolWindow): number {
  if (window.kind === "weekly" && window.columns.length > 1) {
    const reported = window.columns.filter((column) => column.window !== null);
    if (reported.length > 0) {
      const avgUsed =
        reported.reduce((sum, member) => sum + member.window.usedPercent, 0) / reported.length;
      return Math.round(Math.max(0, Math.min(100, 100 - avgUsed)));
    }
  }
  return Math.round(Math.max(0, Math.min(100, window.remainingPercent)));
}

function windowRepresentative(window: LimitPoolWindow): ServerProviderUsageWindow | null {
  return (
    window.members[0]?.window ??
    window.columns.find((column) => column.window !== null)?.window ??
    null
  );
}

function windowNextResetIso(window: LimitPoolWindow, now: number): string | null {
  const upcoming = window.resets.find((reset) => reset.at > now);
  if (upcoming) return new Date(upcoming.at).toISOString();
  const rep = windowRepresentative(window);
  return rep?.resetsAt ?? null;
}

function toneForRemaining(remaining: number, ahead: boolean): "critical" | "warning" | "normal" {
  if (remaining <= 10) return "critical";
  if (remaining <= 25 || ahead) return "warning";
  return "normal";
}

function resolveGroups(
  pools: ReadonlyArray<LimitPool>,
  activeDriver: ProviderDriverKind,
): ReadonlyArray<ModelLimitGroup> {
  const groups: Array<ModelLimitGroup> = [];
  for (const pool of pools) {
    const windows = displayLimitWindows(pool);
    if (windows.length === 0) continue;
    const isActive = pool.driver === activeDriver;
    const driverLabel = providerClients.get(pool.driver)?.label ?? String(pool.driver);
    const accountName = pool.accounts.length === 1 ? pool.accounts[0]?.displayName?.trim() : "";
    const label =
      accountName && accountName.toLowerCase() !== driverLabel.toLowerCase()
        ? `${driverLabel} · ${accountName}`
        : driverLabel;
    const lowestRemaining = windows.reduce(
      (min, window) => Math.min(min, windowRemainingPercent(window)),
      100,
    );
    const poolKey = `${pool.driver}:${pool.accounts.map((account) => account.key).join(",")}`;
    groups.push({
      key: poolKey,
      driver: pool.driver,
      label,
      isActive,
      windows,
      lowestRemaining,
    });
  }
  return groups.toSorted((left, right) => {
    if (left.isActive !== right.isActive) return left.isActive ? -1 : 1;
    return left.label.localeCompare(right.label);
  });
}

function LimitWindowRow({
  driver,
  window,
  now,
  showUsed,
}: {
  readonly driver: ProviderDriverKind;
  readonly window: LimitPoolWindow;
  readonly now: number;
  readonly showUsed: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const timestampFormat = usePrimarySettings((settings) => settings.timestampFormat);
  const remaining = windowRemainingPercent(window);
  const displayed = usageLimitDisplayPercent(remaining, showUsed);
  const rep = windowRepresentative(window);
  const pace = rep ? paceOf(rep, now) : window.pace;
  const timeLeft = rep ? paceRemainingPercent(rep, now) : window.paceRemainingPercent;
  const ahead = pace === "ahead" && remaining > 0 && timeLeft !== null && remaining < timeLeft;
  const tone = toneForRemaining(remaining, ahead);
  const resetsAtIso = windowNextResetIso(window, now);
  const resetsIn = rep ? formatResetsIn(rep, now, m) : null;
  const resetsAtLabel = resetsAtIso
    ? formatUpcomingTimestamp(resetsAtIso, timestampFormat, now, undefined, m)
    : null;
  const fillPercent = Math.max(0, Math.min(100, displayed));
  const paceTickPercent =
    timeLeft !== null
      ? Math.max(2, Math.min(98, usageLimitDisplayPercent(timeLeft, showUsed)))
      : null;
  const fillColor =
    tone === "critical" ? "var(--error)" : tone === "warning" ? "var(--warning)" : barColor(driver);

  return (
    <div className="flex flex-col gap-1">
      <div className="flex items-baseline justify-between gap-2 text-xs">
        <span className="truncate font-medium text-foreground">{window.label}</span>
        <span
          className={cn(
            "shrink-0 tabular-nums",
            tone === "critical"
              ? "font-medium text-error-foreground"
              : tone === "warning"
                ? "font-medium text-warning-foreground"
                : "text-foreground",
          )}
        >
          {showUsed ? gt`${{ pct: displayed }}% used` : gt`${{ pct: remaining }}% left`}
        </span>
      </div>
      <div className="relative h-2 w-full overflow-hidden rounded-full bg-muted">
        {fillPercent > 0 ? (
          <div
            className="h-full rounded-full transition-[width]"
            style={{ width: `${fillPercent}%`, backgroundColor: fillColor }}
          />
        ) : null}
        {paceTickPercent !== null ? (
          <span
            aria-hidden="true"
            className="absolute inset-y-0 w-0.5 -translate-x-1/2 bg-foreground/65"
            style={{ left: `${paceTickPercent}%` }}
          />
        ) : null}
      </div>
      {resetsIn || resetsAtLabel ? (
        <div className="flex items-center justify-between gap-2 text-2xs text-muted-foreground tabular-nums">
          <span>{resetsIn ?? ""}</span>
          <span>{resetsAtLabel ? gt`Resets ${{ time: resetsAtLabel }}` : ""}</span>
        </div>
      ) : null}
    </div>
  );
}

/**
 * Compact circular usage ring rendered next to the model selector on the right of the composer,
 * inspired by Claude Code's classic circle gauge. Clicking opens every connected model's 5h
 * session limits, weekly limits, and exact reset times.
 */
export const ComposerModelLimitsCircle = memo(function ComposerModelLimitsCircle(props: {
  readonly selectedProvider: ProviderDriverKind;
  readonly compact?: boolean;
}) {
  const gt = useGT();
  const presentations = useAtomValue(environmentPresentations.presentationsWithProvidersAtom);
  const showUsed = useClientSettings((settings) => settings.usageLimitsShowUsed);
  const updateSettings = useUpdatePrimarySettings();
  const nowMinute = useNowMinute();
  const now = Date.parse(`${nowMinute}:00Z`);
  const composerFloatingLayerProps = useComposerMenuProps();

  const accounts = collectLimitAccounts(presentations);
  const pools = collectLimitPools(accounts, now);
  const groups = resolveGroups(pools, props.selectedProvider);

  if (groups.length === 0) return null;

  const primaryGroup = groups[0]!;
  // Prefer the 5h/session window for the ring when present; otherwise the tightest window.
  const primaryWindow =
    primaryGroup.windows.find((window) => window.kind === "session") ??
    primaryGroup.windows.reduce((tightest, candidate) =>
      windowRemainingPercent(candidate) < windowRemainingPercent(tightest) ? candidate : tightest,
    );
  const primaryRemaining = windowRemainingPercent(primaryWindow);
  const primaryDisplayed = usageLimitDisplayPercent(primaryRemaining, showUsed);
  const primaryRep = windowRepresentative(primaryWindow);
  const primaryPace = primaryRep ? paceOf(primaryRep, now) : primaryWindow.pace;
  const primaryTimeLeft = primaryRep
    ? paceRemainingPercent(primaryRep, now)
    : primaryWindow.paceRemainingPercent;
  const primaryAhead =
    primaryPace === "ahead" &&
    primaryRemaining > 0 &&
    primaryTimeLeft !== null &&
    primaryRemaining < primaryTimeLeft;
  const ringTone = toneForRemaining(primaryRemaining, primaryAhead);
  const usedFraction = Math.max(0, Math.min(1, (100 - primaryRemaining) / 100));
  const ringFraction = showUsed ? usedFraction : Math.max(0, Math.min(1, primaryRemaining / 100));
  const dashOffset = RING_CIRCUMFERENCE * (1 - ringFraction);

  const ringStrokeClass =
    ringTone === "critical"
      ? "stroke-error"
      : ringTone === "warning"
        ? "stroke-warning"
        : "stroke-primary";

  const tooltipLabel = showUsed
    ? gt`${{ provider: primaryGroup.label }} · ${{ window: primaryWindow.label }}: ${{ pct: primaryDisplayed }}% used. Click for all model limits.`
    : gt`${{ provider: primaryGroup.label }} · ${{ window: primaryWindow.label }}: ${{ pct: primaryRemaining }}% left. Click for all model limits.`;

  return (
    <Popover>
      <Tooltip>
        <TooltipTrigger
          render={
            <PopoverTrigger
              render={
                <button
                  type="button"
                  data-slot="composer-model-limits-circle"
                  aria-label={tooltipLabel}
                  className={cn(
                    "inline-flex shrink-0 cursor-pointer items-center justify-center rounded-full text-muted-foreground transition-colors outline-none hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring data-popup-open:bg-accent data-popup-open:text-foreground",
                    props.compact ? "size-6" : "size-7",
                  )}
                />
              }
            />
          }
        >
          <svg aria-hidden="true" viewBox="0 0 16 16" className="size-4 shrink-0 -rotate-90">
            <circle
              cx="8"
              cy="8"
              r={RING_RADIUS}
              fill="none"
              stroke="currentColor"
              strokeOpacity="0.22"
              strokeWidth="1.8"
            />
            <circle
              cx="8"
              cy="8"
              r={RING_RADIUS}
              fill="none"
              strokeWidth="1.8"
              strokeLinecap="round"
              strokeDasharray={RING_CIRCUMFERENCE}
              strokeDashoffset={dashOffset}
              className={ringStrokeClass}
            />
          </svg>
        </TooltipTrigger>
        <TooltipPopup side="top">{tooltipLabel}</TooltipPopup>
      </Tooltip>
      <PopoverPopup
        align="end"
        side="top"
        sideOffset={8}
        className="w-80 max-w-[calc(100vw-2rem)]"
        {...composerFloatingLayerProps}
      >
        <div className="flex flex-col gap-2.5">
          <div className="flex items-center justify-between gap-2 border-b border-border pb-2">
            <span className="text-xs font-semibold text-foreground">
              <T>Model usage limits</T>
            </span>
            <button
              type="button"
              onClick={() => updateSettings({ usageLimitsShowUsed: !showUsed })}
              className="cursor-pointer rounded-md px-1.5 py-0.5 text-2xs font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
            >
              {showUsed ? gt`Showing used` : gt`Showing left`}
            </button>
          </div>
          <div className="flex max-h-80 flex-col gap-3 overflow-y-auto">
            {groups.map((group) => (
              <div key={group.key} className="flex flex-col gap-2">
                <div className="flex items-center gap-1.5 text-xs font-medium text-foreground">
                  <ProviderInstanceIcon
                    driverKind={group.driver}
                    displayName={group.label}
                    iconClassName="size-3.5"
                  />
                  <span className="truncate">{group.label}</span>
                  {group.isActive ? (
                    <span className="ms-auto rounded-full bg-accent px-1.5 py-0.5 text-3xs font-medium text-accent-foreground">
                      <T>Active</T>
                    </span>
                  ) : null}
                </div>
                <div className="flex flex-col gap-2 ps-0.5">
                  {group.windows.map((window) => (
                    <LimitWindowRow
                      key={window.id}
                      driver={group.driver}
                      window={window}
                      now={now}
                      showUsed={showUsed}
                    />
                  ))}
                </div>
              </div>
            ))}
          </div>
          <div className="flex items-center justify-between border-t border-border pt-2 text-2xs text-muted-foreground">
            <span>
              <T>5h session &amp; weekly windows</T>
            </span>
            <Link
              to="/usage"
              className="font-medium text-foreground underline-offset-2 hover:underline"
            >
              <T>Full usage</T>
            </Link>
          </div>
        </div>
      </PopoverPopup>
    </Popover>
  );
});
