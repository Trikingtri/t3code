import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  deriveLatestContextWindowSnapshot,
  keptProviderTurns,
  latestProviderTurnTokenUsage,
  summarizeContextTokenEfficiency,
} from "@t3tools/client-runtime/state/context-window";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { formatModelSlugName } from "@t3tools/shared/model";
import {
  collectLimitAccounts,
  collectLimitPools,
  usageLimitDisplayPercent,
} from "@t3tools/shared/usageLimits";
import { formatResetsIn } from "@t3tools/shared/usageLimitsCopy";
import { Link } from "@tanstack/react-router";
import * as Schema from "effect/Schema";
import { T, useGT, useMessages } from "gt-react";
import { ChevronDownIcon, FolderGit2Icon, GitBranchIcon } from "lucide-react";
import { memo } from "react";

import { useLocalStorage } from "../../hooks/useLocalStorage";
import { useNowMinute } from "../../hooks/useNowMinute";
import { useClientSettings } from "../../hooks/useSettings";
import { useFormattingLocale } from "../../i18n/I18nProvider";
import { formatContextWindowTokens } from "../../lib/contextWindow";
import { cn } from "../../lib/utils";
import { useQuietThreadProjection } from "../../state/entities";
import { environmentPresentations } from "../../state/presentation";
import {
  resolveModelLimitGroups,
  summaryWindowsForModel,
  windowRemainingPercent,
  windowRepresentative,
} from "../chat/ComposerModelLimitsCircle";
import { ProviderInstanceIcon } from "../chat/ProviderInstanceIcon";

const COLLAPSED_STORAGE_KEY = "t3code:sidebar-session-status-collapsed:v1";

export interface SidebarSessionStatusProps {
  readonly activeThread: EnvironmentThreadShell | null;
  readonly workingCount: number;
  readonly needsAttentionCount: number;
}

/**
 * Compact April-2026 Claude Code–inspired session & mission-control panel anchored above
 * the sidebar footer: live context window meter, prompt-cache hit rate, active model &
 * branch/worktree, active model's 5h/weekly limit strip, and parallel-agent status counts.
 */
export const SidebarSessionStatusCard = memo(function SidebarSessionStatusCard(
  props: SidebarSessionStatusProps,
) {
  const gt = useGT();
  const m = useMessages();
  const locale = useFormattingLocale();
  const [collapsed, setCollapsed] = useLocalStorage(COLLAPSED_STORAGE_KEY, false, Schema.Boolean);
  const showUsed = useClientSettings((settings) => settings.usageLimitsShowUsed);
  const nowMinute = useNowMinute();
  const now = Date.parse(`${nowMinute}:00Z`);
  const presentations = useAtomValue(environmentPresentations.presentationsWithProvidersAtom);

  const thread = props.activeThread;
  const threadRef = thread ? scopeThreadRef(thread.environmentId, thread.id) : null;
  const projectionResult = useQuietThreadProjection(threadRef);
  const projection = projectionResult?.projection ?? null;

  const activeProviderThread =
    projection?.providerThreads.find(
      (candidate) => candidate.id === projection.thread.activeProviderThreadId,
    ) ?? null;
  const liveTokenUsage = projection
    ? latestProviderTurnTokenUsage(keptProviderTurns(projection), projection, activeProviderThread)
    : null;
  const contextWindow = deriveLatestContextWindowSnapshot([], liveTokenUsage, activeProviderThread);
  const efficiency = summarizeContextTokenEfficiency(contextWindow);

  const activeInstanceId = thread?.modelSelection.instanceId ?? null;
  const envProviders = thread
    ? (presentations.get(thread.environmentId)?.serverConfig?.providers ?? [])
    : [];
  const activeServerProvider = activeInstanceId
    ? (envProviders.find((entry) => entry.instanceId === activeInstanceId) ?? null)
    : null;
  const activeProvider = activeProviderThread?.driver ?? activeServerProvider?.driver ?? null;
  const activeModel = thread?.modelSelection.model ?? null;
  const modelLabel = activeModel
    ? (activeServerProvider?.models.find((entry) => entry.slug === activeModel)?.name ??
      formatModelSlugName(activeModel))
    : null;

  const accounts = collectLimitAccounts(presentations);
  const pools = collectLimitPools(accounts, now);
  const groups =
    activeProvider && activeModel
      ? resolveModelLimitGroups(pools, activeProvider, activeModel)
      : [];
  const activeGroup = groups.find((group) => group.isActive) ?? null;
  const activeWindows = activeGroup?.matchingWindows ?? [];
  const { primary, secondary } = summaryWindowsForModel(activeWindows);
  const limitWindows = [primary, secondary].filter((window) => window !== null);

  const hasContext = efficiency !== null && efficiency.usedTokens > 0;
  const hasLimits = limitWindows.length > 0;
  const hasParallelStatus = props.workingCount > 0 || props.needsAttentionCount > 0;

  if (!thread && !hasParallelStatus) return null;

  const usedFormatted = efficiency
    ? formatContextWindowTokens(efficiency.usedTokens, locale)
    : null;
  const maxFormatted =
    efficiency?.maxTokens != null ? formatContextWindowTokens(efficiency.maxTokens, locale) : null;
  const contextFill = efficiency?.usedPercent ?? 0;
  const autoCompactTick =
    efficiency?.maxTokens &&
    efficiency.autoCompactThreshold &&
    efficiency.autoCompactThreshold > 0 &&
    efficiency.autoCompactThreshold < efficiency.maxTokens
      ? (efficiency.autoCompactThreshold / efficiency.maxTokens) * 100
      : null;

  const barToneClass =
    efficiency?.tone === "critical"
      ? "bg-error"
      : efficiency?.tone === "warning"
        ? "bg-warning"
        : "bg-primary";

  return (
    <div
      data-slot="sidebar-session-status"
      className="rounded-lg border border-sidebar-border/80 bg-card/60 text-sidebar-foreground"
    >
      <button
        type="button"
        onClick={() => setCollapsed((current) => !current)}
        aria-expanded={!collapsed}
        aria-label={gt`Session status`}
        className="flex w-full cursor-pointer items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-left text-2xs font-medium text-sidebar-foreground/90 transition-colors outline-none hover:bg-accent/60 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
      >
        {activeProvider && modelLabel ? (
          <ProviderInstanceIcon
            driverKind={activeProvider}
            displayName={modelLabel}
            iconClassName="size-3.5 shrink-0"
          />
        ) : null}
        <span className="min-w-0 flex-1 truncate">{modelLabel ?? <T>Session status</T>}</span>
        {collapsed && hasContext ? (
          <span className="shrink-0 text-3xs text-muted-foreground tabular-nums">
            {efficiency.usedPercent !== null ? `${efficiency.usedPercent}%` : usedFormatted}
            {efficiency.cacheHitPercent !== null ? ` · ${efficiency.cacheHitPercent}%` : ""}
          </span>
        ) : null}
        <ChevronDownIcon
          aria-hidden="true"
          className={cn(
            "size-3.5 shrink-0 text-muted-foreground transition-transform",
            collapsed && "-rotate-90",
          )}
        />
      </button>

      {!collapsed ? (
        <div className="flex flex-col gap-2 border-t border-sidebar-border/60 px-2.5 py-2">
          {hasContext && efficiency ? (
            <div className="flex flex-col gap-1">
              <div className="flex items-baseline justify-between gap-2 text-2xs">
                <span className="text-muted-foreground">
                  <T>Context</T>
                </span>
                <span
                  className={cn(
                    "tabular-nums",
                    efficiency.tone === "critical"
                      ? "font-medium text-error-foreground"
                      : efficiency.tone === "warning"
                        ? "font-medium text-warning-foreground"
                        : "text-sidebar-foreground",
                  )}
                >
                  {maxFormatted !== null && efficiency.usedPercent !== null
                    ? `${usedFormatted} / ${maxFormatted} (${efficiency.usedPercent}%)`
                    : usedFormatted}
                </span>
              </div>
              <div className="relative h-1.5 w-full overflow-hidden rounded-full bg-muted">
                <div
                  className={cn("h-full rounded-full transition-[width]", barToneClass)}
                  style={{ width: `${Math.max(2, Math.min(100, contextFill))}%` }}
                />
                {autoCompactTick !== null ? (
                  <span
                    aria-hidden="true"
                    className="absolute inset-y-0 w-0.5 -translate-x-1/2 bg-foreground/60"
                    style={{ left: `${autoCompactTick}%` }}
                  />
                ) : null}
              </div>
              <div className="flex items-center justify-between gap-2 text-3xs text-muted-foreground tabular-nums">
                <span>
                  {efficiency.cacheHitPercent !== null
                    ? gt`${{ pct: efficiency.cacheHitPercent }}% cached`
                    : gt`No cache data yet`}
                </span>
                {efficiency.outputTokens !== null ? (
                  <span>
                    {gt`${{ tokens: formatContextWindowTokens(efficiency.outputTokens, locale) }} out`}
                  </span>
                ) : null}
              </div>
            </div>
          ) : null}

          {thread?.branch ? (
            <div className="flex items-center gap-1.5 text-2xs text-muted-foreground">
              {thread.worktreePath ? (
                <FolderGit2Icon aria-hidden="true" className="size-3 shrink-0" />
              ) : (
                <GitBranchIcon aria-hidden="true" className="size-3 shrink-0" />
              )}
              <span className="min-w-0 flex-1 truncate">{thread.branch}</span>
              {thread.worktreePath ? (
                <span className="shrink-0 rounded bg-muted px-1 py-0.5 text-3xs">
                  <T>Worktree</T>
                </span>
              ) : null}
            </div>
          ) : null}

          {hasLimits ? (
            <Link
              to="/usage"
              className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1 rounded-md bg-background/50 px-2 py-1 text-3xs text-muted-foreground tabular-nums transition-colors hover:bg-background/80 hover:text-foreground"
            >
              {limitWindows.map((window, index) => {
                const remaining = windowRemainingPercent(window);
                const representative = index === 0 ? windowRepresentative(window) : null;
                const resetsIn = representative ? formatResetsIn(representative, now, m) : null;
                return (
                  <span key={window.id}>
                    {showUsed
                      ? gt`${{ window: window.label }}: ${{ pct: usageLimitDisplayPercent(remaining, true) }}% used`
                      : gt`${{ window: window.label }}: ${{ pct: remaining }}% left`}
                    {resetsIn ? ` · ${resetsIn}` : ""}
                  </span>
                );
              })}
            </Link>
          ) : null}

          {hasParallelStatus ? (
            <div className="flex items-center gap-2 text-3xs text-muted-foreground tabular-nums">
              {props.workingCount > 0 ? (
                <span className="inline-flex items-center gap-1 text-sidebar-foreground">
                  <span aria-hidden="true" className="size-1.5 rounded-full bg-primary" />
                  {gt`${{ count: props.workingCount }} working`}
                </span>
              ) : null}
              {props.needsAttentionCount > 0 ? (
                <span className="inline-flex items-center gap-1 text-warning-foreground">
                  <span aria-hidden="true" className="size-1.5 rounded-full bg-warning" />
                  {gt`${{ count: props.needsAttentionCount }} waiting`}
                </span>
              ) : null}
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
});
