import { useAtomValue } from "@effect/atom-react";
import type { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import type { ServerProviderUsageWindow } from "@t3tools/contracts/providerUsageLimits";
import { formatModelSlugName } from "@t3tools/shared/model";
import {
  collectLimitAccounts,
  collectLimitPools,
  displayLimitWindows,
  paceOf,
  paceRemainingPercent,
  usageLimitDisplayPercent,
  windowLimitsModel,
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

export interface ModelLimitGroup {
  readonly key: string;
  readonly driver: ProviderDriverKind;
  readonly label: string;
  readonly isActive: boolean;
  readonly windows: ReadonlyArray<LimitPoolWindow>;
  readonly matchingWindows: ReadonlyArray<LimitPoolWindow>;
  readonly lowestRemaining: number;
}

export function windowRemainingPercent(window: LimitPoolWindow): number {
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

export function windowRepresentative(window: LimitPoolWindow): ServerProviderUsageWindow | null {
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

function windowAppliesToModel(
  driver: ProviderDriverKind,
  window: LimitPoolWindow,
  model: string,
): boolean {
  const rep = windowRepresentative(window);
  if (rep?.modelIds !== undefined && rep.modelIds.length > 0) {
    return rep.modelIds.includes(model);
  }
  if (driver === "claudeAgent") {
    return windowLimitsModel({ id: window.id }, model);
  }
  if (driver === "antigravity") {
    // Gemini models and Claude/GPT ("3p-") models draw on separate allowances.
    const pool = window.id.match(/^(gemini|3p)-/)?.[1];
    const family = model.match(/^(gemini|claude|gpt)-/)?.[1];
    return !pool || !family || (pool === "gemini") === (family === "gemini");
  }
  return true;
}

function tightestWindow(windows: ReadonlyArray<LimitPoolWindow>): LimitPoolWindow | null {
  return windows.reduce<LimitPoolWindow | null>(
    (tightest, candidate) =>
      tightest === null || windowRemainingPercent(candidate) < windowRemainingPercent(tightest)
        ? candidate
        : tightest,
    null,
  );
}

/**
 * The two limits worth showing at a glance: the one that runs out first, then the tightest of the
 * other kind (weekly beside session, session beside weekly).
 */
export function summaryWindowsForModel(windows: ReadonlyArray<LimitPoolWindow>): {
  readonly primary: LimitPoolWindow | null;
  readonly secondary: LimitPoolWindow | null;
} {
  const plan = windows.filter((window) => window.kind === "session" || window.kind === "weekly");
  // A monthly spend cap covers use beyond the plan, so it matters only without plan windows.
  const primary = tightestWindow(plan.length > 0 ? plan : windows);
  return { primary, secondary: tightestWindow(plan.filter(({ kind }) => kind !== primary?.kind)) };
}

function toneForRemaining(remaining: number, ahead: boolean): "critical" | "warning" | "normal" {
  if (remaining <= 10) return "critical";
  if (remaining <= 25 || ahead) return "warning";
  return "normal";
}

export function resolveModelLimitGroups(
  pools: ReadonlyArray<LimitPool>,
  activeDriver: ProviderDriverKind,
  activeModel: string,
): ReadonlyArray<ModelLimitGroup> {
  const groups: Array<ModelLimitGroup> = [];
  for (const pool of pools) {
    const windows = displayLimitWindows(pool);
    if (windows.length === 0) continue;
    const isActive = pool.driver === activeDriver;
    const matchingWindows = isActive
      ? windows.filter((window) => windowAppliesToModel(pool.driver, window, activeModel))
      : windows;
    const driverLabel = providerClients.get(pool.driver)?.label ?? String(pool.driver);
    const accountName = pool.accounts.length === 1 ? pool.accounts[0]?.displayName?.trim() : "";
    const label =
      accountName && accountName.toLowerCase() !== driverLabel.toLowerCase()
        ? `${driverLabel} · ${accountName}`
        : driverLabel;
    const relevantWindows = matchingWindows.length > 0 ? matchingWindows : windows;
    const lowestRemaining = relevantWindows.reduce(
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
      matchingWindows: relevantWindows,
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
 * Circular usage ring rendered next to the model selector on the right of the composer,
 * tracking whichever of the selected model's session and weekly limits runs out first. Clicking opens
 * both the current model's breakdown and all connected models' 5h session & weekly limits.
 */
export const ComposerModelLimitsCircle = memo(function ComposerModelLimitsCircle(props: {
  readonly selectedProvider: ProviderDriverKind;
  readonly selectedModel: string;
  readonly selectedModelLabel?: string | undefined;
  readonly compact?: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const presentations = useAtomValue(environmentPresentations.presentationsWithProvidersAtom);
  const showUsed = useClientSettings((settings) => settings.usageLimitsShowUsed);
  const updateSettings = useUpdatePrimarySettings();
  const nowMinute = useNowMinute();
  const now = Date.parse(`${nowMinute}:00Z`);
  const composerFloatingLayerProps = useComposerMenuProps();

  const accounts = collectLimitAccounts(presentations);
  const pools = collectLimitPools(accounts, now);
  const groups = resolveModelLimitGroups(pools, props.selectedProvider, props.selectedModel);

  if (groups.length === 0) return null;

  const modelName = props.selectedModelLabel?.trim() || formatModelSlugName(props.selectedModel);
  const activeGroup = groups.find((group) => group.isActive) ?? null;
  const activeWindows = activeGroup?.matchingWindows ?? [];
  const { primary: primaryWindow, secondary: secondaryWindow } =
    summaryWindowsForModel(activeWindows);

  const primaryRemaining = primaryWindow ? windowRemainingPercent(primaryWindow) : null;
  const primaryDisplayed =
    primaryRemaining !== null ? usageLimitDisplayPercent(primaryRemaining, showUsed) : null;
  const primaryRep = primaryWindow ? windowRepresentative(primaryWindow) : null;
  const primaryPace = primaryRep ? paceOf(primaryRep, now) : (primaryWindow?.pace ?? null);
  const primaryTimeLeft = primaryRep
    ? paceRemainingPercent(primaryRep, now)
    : (primaryWindow?.paceRemainingPercent ?? null);
  const primaryAhead =
    primaryRemaining !== null &&
    primaryPace === "ahead" &&
    primaryRemaining > 0 &&
    primaryTimeLeft !== null &&
    primaryRemaining < primaryTimeLeft;
  const ringTone =
    primaryRemaining !== null ? toneForRemaining(primaryRemaining, primaryAhead) : "normal";

  const ringFraction =
    primaryRemaining === null
      ? 0
      : showUsed
        ? Math.max(0, Math.min(1, (100 - primaryRemaining) / 100))
        : Math.max(0, Math.min(1, primaryRemaining / 100));
  const dashOffset = RING_CIRCUMFERENCE * (1 - ringFraction);

  const ringStrokeClass =
    ringTone === "critical"
      ? "stroke-error"
      : ringTone === "warning"
        ? "stroke-warning"
        : "stroke-primary";

  const primaryResetsIn = primaryRep ? formatResetsIn(primaryRep, now, m) : null;
  const secondaryRemaining = secondaryWindow ? windowRemainingPercent(secondaryWindow) : null;
  const secondaryDisplayed =
    secondaryRemaining !== null ? usageLimitDisplayPercent(secondaryRemaining, showUsed) : null;

  const otherGroups = groups.filter((group) => group !== activeGroup);

  const ariaLabel =
    primaryWindow && primaryRemaining !== null && primaryDisplayed !== null
      ? showUsed
        ? gt`${{ model: modelName }}: ${{ window: primaryWindow.label }} ${{ pct: primaryDisplayed }}% used. Open model usage limits.`
        : gt`${{ model: modelName }}: ${{ window: primaryWindow.label }} ${{ pct: primaryRemaining }}% left. Open model usage limits.`
      : gt`${{ model: modelName }}: Open all model usage limits.`;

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
                  aria-label={ariaLabel}
                  className={cn(
                    "inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-full text-muted-foreground transition-colors outline-none hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring data-popup-open:bg-accent data-popup-open:text-foreground",
                    props.compact ? "size-6 justify-center" : "h-7 px-1.5",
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
            {primaryRemaining !== null ? (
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
            ) : null}
          </svg>
          {!props.compact && primaryDisplayed !== null ? (
            <span
              className={cn(
                "text-2xs font-medium tabular-nums",
                ringTone === "critical"
                  ? "text-error-foreground"
                  : ringTone === "warning"
                    ? "text-warning-foreground"
                    : "text-muted-foreground",
              )}
            >
              {primaryDisplayed}%
            </span>
          ) : null}
        </TooltipTrigger>
        <TooltipPopup side="top" className="max-w-72">
          <div className="flex flex-col gap-0.5 text-xs">
            <span className="font-medium text-foreground">{modelName}</span>
            {primaryWindow && primaryRemaining !== null && primaryDisplayed !== null ? (
              <span className="text-muted-foreground tabular-nums">
                {showUsed
                  ? primaryResetsIn
                    ? gt`${{ window: primaryWindow.label }}: ${{ pct: primaryDisplayed }}% used (${{ resets: primaryResetsIn }})`
                    : gt`${{ window: primaryWindow.label }}: ${{ pct: primaryDisplayed }}% used`
                  : primaryResetsIn
                    ? gt`${{ window: primaryWindow.label }}: ${{ pct: primaryRemaining }}% left (${{ resets: primaryResetsIn }})`
                    : gt`${{ window: primaryWindow.label }}: ${{ pct: primaryRemaining }}% left`}
              </span>
            ) : (
              <span className="text-muted-foreground">
                <T>No plan limits reported for this model</T>
              </span>
            )}
            {secondaryWindow && secondaryRemaining !== null && secondaryDisplayed !== null ? (
              <span className="text-muted-foreground tabular-nums">
                {showUsed
                  ? gt`${{ window: secondaryWindow.label }}: ${{ pct: secondaryDisplayed }}% used`
                  : gt`${{ window: secondaryWindow.label }}: ${{ pct: secondaryRemaining }}% left`}
              </span>
            ) : null}
            <span className="text-2xs text-muted-foreground">
              <T>Click to see all models and reset times</T>
            </span>
          </div>
        </TooltipPopup>
      </Tooltip>
      <PopoverPopup
        align="end"
        side="top"
        sideOffset={8}
        className="w-84 max-w-[calc(100vw-2rem)]"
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
          <div className="flex max-h-84 flex-col gap-3 overflow-y-auto">
            <div className="flex flex-col gap-2 rounded-lg border border-border/80 bg-muted/40 p-2.5">
              <div className="flex items-center gap-1.5 text-xs font-medium text-foreground">
                <ProviderInstanceIcon
                  driverKind={props.selectedProvider}
                  displayName={modelName}
                  iconClassName="size-3.5"
                />
                <span className="truncate">{modelName}</span>
                <span className="ms-auto rounded-full bg-accent px-1.5 py-0.5 text-3xs font-medium text-accent-foreground">
                  <T>Current</T>
                </span>
              </div>
              {activeGroup !== null && activeWindows.length > 0 ? (
                <div className="flex flex-col gap-2">
                  {activeWindows.map((window) => (
                    <LimitWindowRow
                      key={window.id}
                      driver={activeGroup.driver}
                      window={window}
                      now={now}
                      showUsed={showUsed}
                    />
                  ))}
                </div>
              ) : (
                <p className="text-2xs text-muted-foreground">
                  <T>No 5h or weekly plan limits reported for this model.</T>
                </p>
              )}
            </div>

            {otherGroups.length > 0 ? (
              <div className="flex flex-col gap-2.5">
                <span className="text-3xs font-medium uppercase tracking-wide text-muted-foreground">
                  <T>Other models</T>
                </span>
                {otherGroups.map((group) => (
                  <div key={group.key} className="flex flex-col gap-2">
                    <div className="flex items-center gap-1.5 text-xs font-medium text-foreground">
                      <ProviderInstanceIcon
                        driverKind={group.driver}
                        displayName={group.label}
                        iconClassName="size-3.5"
                      />
                      <span className="truncate">{group.label}</span>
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
            ) : null}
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
