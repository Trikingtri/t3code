import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import { CommandId, MessageId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2ProjectedTurnItem,
} from "@t3tools/contracts/orchestrationV2";
import type { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import type { ServerSettings as ServerSettingsValue } from "@t3tools/contracts/settings";
import {
  buildCompactThreadHandoffBrief,
  formatHandoffPromptForFreshTurn,
} from "@t3tools/shared/compactHandoff";
import { continueOnNextProvider } from "@t3tools/shared/continueOnNextProvider";
import * as DueHint from "../scheduling/DueHint.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";
import { routineSpan } from "@t3tools/shared/observability";
import {
  LIMIT_HIT_MAX_AGE_MS,
  limitBlockedRuns,
  limitedUntil,
  limitRecoveryCommand,
  limitSwitchAt,
  limitSwitchCommandId,
  type LimitBlockedRun,
} from "./usageLimitRecovery.ts";

// Events that can make a thread a candidate or change its command; streaming items cannot.
const affectsLimitRecovery = (event: OrchestrationV2DomainEvent) =>
  event.type.startsWith("thread.") ||
  event.type === "run.created" ||
  event.type === "run.updated" ||
  event.type === "runtime-request.updated" ||
  event.type.startsWith("provider-session.") ||
  (event.type === "turn-item.updated" &&
    (event.payload.type === "error" ||
      (event.payload.type === "system_notice" && event.payload.usageLimit !== undefined)));

const makeLimitSwitch = Effect.gen(function* () {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const settings = yield* ServerSettings.ServerSettingsService;
  const providerRegistry = yield* ProviderRegistry.ProviderRegistry;
  // A command answered once decides nothing new; asking again every tick would only spin.
  const asked = new Set<string>();

  // The first messages hold the goal, the last ones the newest request, and the last rows the work.
  const readBrief = Effect.fn("UsageLimitRecoveryWorker.readBrief")(function* ({
    thread,
  }: LimitBlockedRun) {
    const rows = new Map<number, OrchestrationV2ProjectedTurnItem>();
    for (const page of [
      { view: "messages", limit: 100 },
      { view: "messages", limit: 1_000, beforePosition: Number.POSITIVE_INFINITY },
      { view: "activity", limit: 400, beforePosition: Number.POSITIVE_INFINITY },
    ] as const) {
      const { items } = yield* projections.getTimelinePage(thread.id, page);
      for (const row of items) rows.set(row.position, row);
    }
    const items = [...rows.values()].toSorted((a, b) => a.position - b.position);
    const lastRequest = items.findLastIndex(
      ({ item }) => item.type === "user_message" && item.createdBy === "user",
    );
    const changedFiles = new Map(
      items
        .slice(lastRequest + 1)
        .flatMap(({ item }) => (item.type === "checkpoint" ? item.files : []))
        .map((file) => [file.path, file] as const),
    );
    return buildCompactThreadHandoffBrief({
      items,
      threadId: thread.id,
      branch: thread.branch,
      worktreePath: thread.worktreePath,
      changedFiles: [...changedFiles.values()],
    }).markdown;
  });

  return Effect.fn("UsageLimitRecoveryWorker.switchLimitedThreads")(function* (
    preferences: ServerSettingsValue,
    now: DateTime.Utc,
  ) {
    const nowMs = DateTime.toEpochMillis(now);
    const [hits, switched, providers] = yield* Effect.all([
      projections.getUsageLimitHits({
        since: DateTime.subtract(now, { milliseconds: LIMIT_HIT_MAX_AGE_MS }),
      }),
      projections.getLimitSwitchedThreads(DateTime.subtract(now, { days: 35 })),
      providerRegistry.getProviders,
    ]);
    const acted = new Set<ThreadId>();
    const wakes: Array<number> = [];
    const attempt = <A, E, R>(
      threadId: ThreadId,
      commandId: CommandId,
      dispatch: Effect.Effect<A, E, R>,
    ) =>
      Effect.sync(() => {
        asked.add(commandId);
        acted.add(threadId);
      }).pipe(
        Effect.andThen(dispatch),
        Effect.catchCause((cause) =>
          Effect.logWarning("orchestration-v2.limit-switch.dispatch-failed", { threadId, cause }),
        ),
      );

    const untilByDriver = new Map<ProviderDriverKind, number>();
    const driverOf = (instanceId: string) =>
      providers.find((provider) => provider.instanceId === instanceId)?.driver;
    for (const provider of providers) {
      untilByDriver.set(
        provider.driver,
        Math.max(
          limitedUntil(
            hits.filter(
              ({ providerInstanceId }) => driverOf(providerInstanceId) === provider.driver,
            ),
          ),
          ...switched.flatMap(({ thread: { limitSwitch } }) =>
            limitSwitch != null && driverOf(limitSwitch.from.instanceId) === provider.driver
              ? [Date.parse(limitSwitch.backAt)]
              : [],
          ),
        ),
      );
    }
    const limitedDrivers = new Set(
      [...untilByDriver].flatMap(([driver, until]) => (until > nowMs ? [driver] : [])),
    );

    const blockedRuns = limitBlockedRuns(hits);
    for (const blocked of blockedRuns) {
      const { thread, run } = blocked;
      const switchAt = limitSwitchAt(blocked, nowMs);
      const commandId = limitSwitchCommandId(blocked);
      if (switchAt === null || asked.has(commandId)) continue;
      if (switchAt > nowMs) {
        wakes.push(switchAt);
        continue;
      }
      // Without the driver there is no telling whether a candidate is the same company.
      const target =
        driverOf(run.providerInstanceId) === undefined
          ? null
          : continueOnNextProvider({
              source: { settings: preferences, providers, managedPolicy: settings.managedPolicy },
              project: { id: thread.projectId },
              currentInstanceId: run.providerInstanceId,
              limitedDrivers,
              now: nowMs,
            });
      if (target === null) {
        wakes.push(...[...untilByDriver.values()].filter((until) => until > nowMs));
        continue;
      }
      const original = thread.limitSwitch?.from;
      const modelSelection =
        original?.instanceId === target.modelSelection.instanceId
          ? original
          : target.modelSelection;
      const modelName =
        providers
          .find(({ instanceId }) => instanceId === modelSelection.instanceId)
          ?.models.find(({ slug }) => slug === modelSelection.model)?.name ?? modelSelection.model;
      yield* attempt(
        thread.id,
        commandId,
        Effect.gen(function* () {
          const text = formatHandoffPromptForFreshTurn(
            yield* readBrief(blocked),
            "Continue where you left off.",
          );
          yield* threads.dispatch({
            type: "message.dispatch",
            commandId,
            messageId: MessageId.make(commandId),
            threadId: thread.id,
            usageLimitSwitchOfRunId: run.id,
            modelSelection,
            freshContext: true,
            text,
            attachments: [],
            notification: {
              source: { kind: "system" },
              outcome: "updated",
              summary: `Usage limit reached. Continuing on ${target.displayName} (${modelName})`,
              detail: text,
            },
            dispatchMode: { type: "queue_after_active" },
            createdBy: "agent",
            creationSource: "server",
          });
        }),
      );
    }
    for (const { thread, busy, stalled } of switched) {
      if (stalled) {
        // The turn it waited for ended with the server, so nothing else would start it.
        yield* orchestrator.startLimitSwitch(thread.id).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("orchestration-v2.limit-switch.start-failed", {
              threadId: thread.id,
              cause,
            }),
          ),
        );
      }
      // A thread that waits for another limit goes back by switching again.
      if (
        thread.limitSwitch == null ||
        busy ||
        blockedRuns.some((blocked) => blocked.thread.id === thread.id)
      )
        continue;
      const backAt = Date.parse(thread.limitSwitch.backAt);
      const commandId = CommandId.make(`limit-switch-back:${thread.id}:${backAt}`);
      if (backAt > nowMs) wakes.push(backAt);
      else if (!asked.has(commandId)) {
        yield* attempt(
          thread.id,
          commandId,
          orchestrator.returnFromLimitSwitch({ commandId, threadId: thread.id }),
        );
      }
    }

    return { acted, wakes };
  });
});

const makeSweep = Effect.gen(function* () {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const settings = yield* ServerSettings.ServerSettingsService;
  const switchLimitedThreads = yield* makeLimitSwitch;
  const due = DueHint.make();
  yield* forkParked(
    Stream.runForEach(orchestrator.streamReactorEvents("withTurnItems"), (event) =>
      affectsLimitRecovery(event) ? due.invalidate : Effect.void,
    ),
  );
  yield* forkParked(Stream.runForEach(settings.streamChanges, () => due.invalidate));
  return Effect.fn("UsageLimitRecoveryWorker.sweep", { attributes: routineSpan })(function* () {
    const now = yield* DateTime.now;
    const nowMs = DateTime.toEpochMillis(now);
    if (yield* due.isIdle(nowMs)) return;
    const readVersion = yield* due.version;
    const preferences = yield* settings.getSettings;
    const { acted, wakes } = preferences.autoSwitchOnLimit
      ? yield* switchLimitedThreads(preferences, now)
      : { acted: new Set<ThreadId>(), wakes: [] };
    const candidates = yield* projections.getLimitRecoveryCandidates({
      now,
      autoResume: preferences.autoResumeLimitedThreads || preferences.autoSwitchOnLimit,
      snooze: preferences.snoozeLimitedThreads,
    });
    for (const thread of candidates) {
      if (acted.has(thread.id)) continue;
      const command = limitRecoveryCommand(
        thread,
        preferences.autoResumeLimitedThreads ||
          // A thread no other provider could take still has to carry on after its reset.
          (preferences.autoSwitchOnLimit && !thread.delegated),
        nowMs,
        preferences.snoozeLimitedThreads,
      );
      if (command === null) continue;
      acted.add(thread.id);
      yield* Effect.gen(function* () {
        if (command.type === "thread.metadata.update" && command.limitRecovery != null) {
          yield* orchestrator.autoArmLimitRecovery({
            commandId: command.commandId,
            threadId: command.threadId,
            limitRecovery: command.limitRecovery,
          });
        } else {
          yield* threads.dispatch(command);
        }
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("orchestration-v2.limit-recovery.dispatch-failed", {
            threadId: thread.id,
            cause,
          }),
        ),
      );
    }
    // A sweep that acted, or failed to, re-checks on the next tick.
    if (acted.size > 0) return;
    const wakeAt = yield* projections.getLimitRecoveryWakeAt(now);
    yield* due.record(readVersion, Math.min(wakeAt ?? Infinity, ...wakes), nowMs);
  });
});

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const sweep = yield* makeSweep;
    const scheduler = yield* Scheduler.Scheduler;
    yield* scheduler.register("usage-limit-recovery", sweep());
  }),
);
