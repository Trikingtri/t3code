import { CommandId, MessageId } from "@t3tools/contracts/baseSchemas";
import {
  isDelegatedAppThread,
  type OrchestrationV2Command,
  type OrchestrationV2LimitSwitch,
} from "@t3tools/contracts/orchestrationV2";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import type * as ProjectionStore from "./ProjectionStore.ts";

const MINUTE_MS = 60 * 1000;
const DAY_MS = 24 * 60 * MINUTE_MS;
export const MAX_OVERDUE_ARM_MS = DAY_MS;
/** Claude can clear a limit again within seconds, for example when extra usage takes over. */
const HELD_GRACE_MS = 30 * 1000;
/** Holding the turn or resuming it keeps its context, so a short wait beats a switch. */
const WORTH_WAITING_MS = 30 * MINUTE_MS;
/** How long a switched thread stays before it may go back. */
const MIN_SWITCH_STAY_MS = 20 * MINUTE_MS;
/** Enough ticks for the sweep to move a run that just failed; whoever awaits that run waits as long. */
export const LIMIT_SWITCH_DECISION_MS = 20 * 1000;
/** Longer than a weekly limit, the longest window that names its reset. */
export const LIMIT_HIT_MAX_AGE_MS = 8 * DAY_MS;

type LimitTime = Pick<ProjectionStore.ProjectionUsageLimitHit, "at" | "resetAt">;

function resetMsOf({ at, resetAt }: LimitTime): number | null {
  const resetMs = Date.parse(resetAt ?? "");
  return resetMs > DateTime.toEpochMillis(at) ? resetMs : null;
}

/**
 * When a provider is worth another try after `hits`, oldest first. A limit that names no reset
 * waits 30 minutes, doubling up to 5 hours while the next try hits it again.
 */
export function limitedUntil(hits: ReadonlyArray<LimitTime>): number {
  let until = 0;
  let cooldown = 0;
  for (const hit of hits) {
    const at = DateTime.toEpochMillis(hit.at);
    const resetMs = resetMsOf(hit);
    if (resetMs !== null) until = Math.max(until, resetMs);
    else if (at >= until) {
      cooldown =
        cooldown === 0 || at > until + DAY_MS
          ? 30 * MINUTE_MS
          : Math.min(2 * cooldown, 5 * 60 * MINUTE_MS);
      until = at + cooldown;
    }
  }
  return until;
}

export interface LimitBlockedRun extends NonNullable<
  ProjectionStore.ProjectionUsageLimitHit["blocked"]
> {
  /** Every limit in the way, oldest first. */
  readonly hits: ReadonlyArray<LimitTime>;
}

/** The runs that wait for nothing but a usage limit. A held turn can wait for several. */
export function limitBlockedRuns(
  hits: ReadonlyArray<ProjectionStore.ProjectionUsageLimitHit>,
): ReadonlyArray<LimitBlockedRun> {
  const runs = new Map<string, LimitBlockedRun>();
  for (const hit of hits) {
    if (hit.blocked === null) continue;
    const { id } = hit.blocked.run;
    runs.set(id, { ...hit.blocked, hits: [...(runs.get(id)?.hits ?? []), hit] });
  }
  return [...runs.values()];
}

/** When every limit in the way has reset, or null when one names no reset. */
function lastResetMs({ hits }: LimitBlockedRun): number | null {
  let last = 0;
  for (const hit of hits) {
    const resetMs = resetMsOf(hit);
    if (resetMs === null) return null;
    last = Math.max(last, resetMs);
  }
  return last;
}

/** Epoch ms from which the thread may move to another provider, or null when it should wait. */
export function limitSwitchAt(blocked: LimitBlockedRun, nowMs: number): number | null {
  const { thread, run, hits } = blocked;
  const limitedMs = Math.max(...hits.map(({ at }) => DateTime.toEpochMillis(at)));
  const resetMs = lastResetMs(blocked);
  const held = run.status === "running";
  if (
    // Whoever delegated the task gets its failure and decides who carries on.
    isDelegatedAppThread(thread) ||
    (thread.handoff != null && thread.handoff.state !== "failed") ||
    // Limit recovery's own snooze ends with the switch; one the user set stands.
    (thread.snoozedUntil != null &&
      DateTime.toEpochMillis(thread.snoozedUntil) > nowMs &&
      !(thread.limitRecovery?.snooze === true && thread.limitRecovery.runId === run.id)) ||
    (!held && nowMs - limitedMs > DAY_MS) ||
    (resetMs !== null && resetMs - nowMs <= WORTH_WAITING_MS)
  )
    return null;
  return held ? limitedMs + HELD_GRACE_MS : limitedMs;
}

/** One per limit, so a second sweep or a restart cannot switch twice. */
export const limitSwitchCommandId = (blocked: LimitBlockedRun) =>
  CommandId.make(
    `limit-switch:${blocked.thread.id}:${blocked.run.id}:${blocked.run.status}:${lastResetMs(blocked) ?? "unknown"}`,
  );

/** What the thread remembers so it can go back once its first provider has room again. */
export function limitSwitchOf(
  { thread, hits }: LimitBlockedRun,
  target: ProviderInstanceId,
  nowMs: number,
): OrchestrationV2LimitSwitch | null {
  const from = thread.limitSwitch?.from ?? thread.modelSelection;
  if (from.instanceId === target) return null;
  const roomMs =
    thread.limitSwitch == null ? limitedUntil(hits) : Date.parse(thread.limitSwitch.backAt);
  return {
    from,
    backAt: DateTime.formatIso(DateTime.makeUnsafe(Math.max(roomMs, nowMs + MIN_SWITCH_STAY_MS))),
  };
}

export function limitRecoveryCommand(
  thread: ProjectionStore.ProjectionLimitRecoveryCandidate,
  autoResume: boolean,
  nowMs: number,
  snooze = false,
): OrchestrationV2Command | null {
  if (
    thread.status !== "failed" ||
    thread.lastErrorClass !== "usage_limit" ||
    !thread.latestRunId ||
    !thread.usageLimitResetAt ||
    thread.archivedAt !== null ||
    thread.settledOverride === "settled" ||
    thread.pendingRuntimeRequest !== null
  )
    return null;
  const resetMs = Date.parse(thread.usageLimitResetAt);
  // An already-expired window reported with a fresh failure cannot start a retry loop.
  if (
    !Number.isFinite(resetMs) ||
    resetMs <=
      DateTime.toEpochMillis(
        thread.latestRunCompletedAt ?? thread.latestRunRequestedAt ?? thread.updatedAt,
      )
  )
    return null;
  const identity = `${thread.id}:${thread.latestRunId}:${resetMs}`;
  const recovery = thread.limitRecovery;
  if (recovery?.runId !== thread.latestRunId || recovery.resetAt !== thread.usageLimitResetAt) {
    if (nowMs - resetMs > MAX_OVERDUE_ARM_MS) return null;
    // A per-thread resume of the run a refused continuation retries still applies.
    const resumes =
      autoResume ||
      (recovery?.autoResume === true && recovery.runId === thread.refusedContinuationOfRunId);
    if (!resumes && (!snooze || resetMs <= nowMs)) return null;
    return {
      type: "thread.metadata.update",
      commandId: CommandId.make(`limit-arm:${identity}`),
      threadId: thread.id,
      limitRecovery: {
        runId: thread.latestRunId,
        resetAt: thread.usageLimitResetAt,
        autoResume: resumes,
        snooze: snooze && resetMs > nowMs,
      },
    };
  }
  if (
    !recovery.autoResume ||
    resetMs > nowMs ||
    (thread.snoozedUntil != null && DateTime.toEpochMillis(thread.snoozedUntil) > nowMs)
  )
    return null;
  const deliveryIdentity = `${identity}:${recovery.requestId ?? "legacy"}`;
  return {
    type: "message.dispatch",
    commandId: CommandId.make(`limit-resume:${deliveryIdentity}`),
    messageId: MessageId.make(`limit-resume:${deliveryIdentity}`),
    threadId: thread.id,
    usageLimitContinuationOfRunId: thread.latestRunId,
    ...(recovery.requestId === undefined
      ? {}
      : { usageLimitRecoveryRequestId: recovery.requestId }),
    text: "Continue where you left off.",
    attachments: [],
    dispatchMode: { type: "start_immediately" },
    createdBy: "agent",
    creationSource: "server",
  };
}
