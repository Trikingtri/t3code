import { assert, describe, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  MessageId,
  ProjectId,
  ProviderTurnId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { checkpointWorkspace } from "@t3tools/provider-testing/replayWorkspace";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as McpToolkitSupport from "../../testkit/McpToolkitSupport.ts";
import * as OrchestratorMcpService from "../mcp/OrchestratorMcpService.ts";
import type { McpInvocationScope } from "../mcp/McpInvocationContext.ts";
import { descriptorOf } from "../peer/PeerLinks.testkit.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import * as ServerSettings from "../serverSettings.ts";
import { ClaudeProviderCapabilities } from "./Adapters/ClaudeAdapter.ts";
import { CodexProviderCapabilities } from "./Adapters/CodexAdapterSupport.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderRuntimeRecoveryService from "./ProviderRuntimeRecoveryService.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";
import * as UsageLimitRecoveryWorker from "./UsageLimitRecoveryWorker.ts";
import {
  makeRun,
  makeThread,
  runEvent,
  threadCreatedEvent,
  turnItemUpdatedEvent,
} from "../../testkit/PersistenceFixtures.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import { limitRecoveryCommand, limitSwitchAt } from "./usageLimitRecovery.ts";

it.effect("idle sweeps skip SQL until the next wake time or a relevant event", () =>
  Effect.gen(function* () {
    const startMs = Date.parse("2026-07-01T09:00:00.000Z");
    yield* TestClock.setTime(startMs);
    const startAt = DateTime.makeUnsafe(startMs);
    const queries = yield* Queue.unbounded<number>();
    const settings = {
      autoResumeLimitedThreads: true,
      snoozeLimitedThreads: false,
    };

    const databaseLayer = SqlitePersistence.layerMemory;
    const baseRuntime = ProviderReplayHarness.layerWithRegistry(
      { name: "usage-limit-recovery-worker" },
      ProviderAdapterRegistry.layerFromAdapters([]),
      { databaseLayer, runEffectWorker: false, settings },
    );
    const observedProjectionStore = Layer.effect(
      ProjectionStore.ProjectionStoreV2,
      Effect.gen(function* () {
        const store = yield* ProjectionStore.ProjectionStoreV2;
        return ProjectionStore.ProjectionStoreV2.of({
          ...store,
          getLimitRecoveryCandidates: (now) =>
            Clock.currentTimeMillis.pipe(
              Effect.flatMap((nowMs) => Queue.offer(queries, nowMs - startMs)),
              Effect.andThen(store.getLimitRecoveryCandidates(now)),
            ),
        });
      }),
    ).pipe(Layer.provide(baseRuntime));

    const workerDeps = Layer.mergeAll(
      baseRuntime,
      observedProjectionStore,
      Scheduler.layer,
      ServerSettings.layerTest(settings),
      ProviderRegistry.layerEmpty,
    );

    const threadId = ThreadId.make("thread:limit-recovery-idle-sweep");
    const armedRunId = RunId.make("run:limit-recovery-armed");
    const failedRunId = RunId.make("run:limit-recovery-failed");

    yield* Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      // Seed one armed thread whose resetAt is 60s ahead so SQLite reports a 60s wake time.
      const thread = makeThread(threadId, startAt, {
        limitRecovery: {
          runId: armedRunId,
          resetAt: DateTime.formatIso(DateTime.makeUnsafe(startMs + 60_000)),
          autoResume: true,
        },
      });
      yield* sink.write({
        events: [
          threadCreatedEvent("event:limit-sweep:thread", thread, startAt),
          runEvent(
            "event:limit-sweep:armed-run",
            "run.created",
            makeRun(threadId, armedRunId, startAt, {
              status: "completed",
              completedAt: startAt,
            }),
            startAt,
          ),
        ],
      });

      yield* Layer.build(UsageLimitRecoveryWorker.layer);

      assert.equal(yield* Queue.take(queries), 0);
      // Eleven idle ticks before the recorded wake time, then the wake tick itself.
      yield* TestClock.adjust("60 seconds");
      assert.equal(yield* Queue.take(queries), 60_000);

      const streamingEvent: OrchestrationV2DomainEvent = turnItemUpdatedEvent(
        "event:limit-sweep:assistant-delta",
        {
          id: TurnItemId.make("item:limit-sweep:assistant"),
          threadId,
          runId: armedRunId,
          nodeId: null,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 1,
          status: "running",
          title: null,
          startedAt: DateTime.makeUnsafe(startMs + 60_000),
          completedAt: null,
          updatedAt: DateTime.makeUnsafe(startMs + 60_000),
          type: "assistant_message",
          messageId: MessageId.make("message:limit-sweep:assistant"),
          text: "working",
          streaming: true,
        },
        DateTime.makeUnsafe(startMs + 60_000),
      );
      yield* sink.write({ events: [streamingEvent] });
      yield* TestClock.adjust("30 seconds");

      const failedAt = DateTime.makeUnsafe(startMs + 90_000);
      yield* sink.write({
        events: [
          runEvent(
            "event:limit-sweep:failed-run",
            "run.updated",
            makeRun(threadId, failedRunId, failedAt, {
              ordinal: 2,
              status: "failed",
              completedAt: failedAt,
            }),
            failedAt,
          ),
        ],
      });
      yield* TestClock.adjust("5 seconds");
      // A streaming item does not wake the worker; the failed run does on the 95s tick.
      assert.equal(yield* Queue.take(queries), 95_000);
    }).pipe(Effect.provide(workerDeps));
  }),
);

const HOUR_MS = 60 * 60 * 1000;
const nowMs = Date.parse("2026-10-19T12:00:00.000Z");

const failedThread = (failedAgoMs: number, resetAgoMs: number) => {
  const failedAt = DateTime.makeUnsafe(nowMs - failedAgoMs);
  const candidate: ProjectionStore.ProjectionLimitRecoveryCandidate = {
    id: ThreadId.make("thread:limited"),
    providerInstanceId: ProviderInstanceId.make("claudeAgent"),
    status: "failed",
    lastErrorClass: "usage_limit",
    usageLimitResetAt: DateTime.formatIso(DateTime.makeUnsafe(nowMs - resetAgoMs)),
    latestRunId: RunId.make("run:limited"),
    latestRunCompletedAt: failedAt,
    updatedAt: failedAt,
    archivedAt: null,
    settledOverride: null,
    pendingRuntimeRequest: null,
    limitRecovery: null,
    snoozedUntil: null,
  };
  return candidate;
};

describe("limitRecoveryCommand arming", () => {
  it("does not freshly arm a failure whose reset passed days ago", () => {
    const thread = failedThread(5 * 24 * HOUR_MS, 4 * 24 * HOUR_MS);
    assert.isNull(limitRecoveryCommand(thread, true, nowMs));
    assert.isNull(limitRecoveryCommand(thread, true, nowMs, true));
  });

  it("still arms a failure whose reset only just passed", () => {
    const thread = failedThread(6 * HOUR_MS, HOUR_MS);
    const arm = limitRecoveryCommand(thread, true, nowMs);
    assert.equal(arm?.type, "thread.metadata.update");
  });

  it.effect.each([
    { cancel: "after its limit", cancelStatus: "failed", resumed: false },
    { cancel: "as its limit lands", cancelStatus: "cancel_requested", resumed: false },
    { cancel: "never", cancelStatus: null, resumed: true },
  ] as const)(
    "a delegated child whose task is cancelled $cancel resumes at the reset: $resumed",
    ({ cancel, cancelStatus, resumed }) =>
      Effect.gen(function* () {
        const driver = ProviderDriverKind.make("claudeAgent");
        const instanceId = ProviderInstanceId.make("claudeAgent");
        const modelSelection = { instanceId, model: "claude-test" };
        const cwd = yield* checkpointWorkspace("task-cancel-usage-limit");
        let limitInFlight: Effect.Effect<void> = Effect.void;
        const turns: Array<McpToolkitSupport.ScriptedStartedTurn> = [];
        const adapter = McpToolkitSupport.makeScriptedProviderAdapter({
          instanceId,
          driver,
          model: modelSelection.model,
          cwd,
          capabilities: ClaudeProviderCapabilities,
          turns,
          onInterrupt: () => Effect.suspend(() => limitInFlight),
        });
        const sweeps = new Map<string, Effect.Effect<void>>();
        const base = McpToolkitSupport.makeMcpTestBaseLayer({
          prefix: "t3-task-cancel-usage-limit-",
          name: "task-cancel-usage-limit",
          adapterRegistry: ProviderAdapterRegistry.layerSingle(adapter),
          settings: { autoResumeLimitedThreads: true },
          environmentDescriptor: descriptorOf(
            EnvironmentId.make("environment:task-cancel-limit"),
            "Task Cancel Limit",
          ),
        });
        const layerTest = Layer.merge(
          OrchestratorMcpService.layer,
          UsageLimitRecoveryWorker.layer.pipe(
            Layer.provide(
              Layer.succeed(Scheduler.Scheduler, {
                register: <E, R>(name: string, work: Effect.Effect<void, E, R>) =>
                  Effect.gen(function* () {
                    const context = yield* Effect.context<R>();
                    sweeps.set(name, work.pipe(Effect.provideContext(context), Effect.orDie));
                  }),
              }),
            ),
          ),
        ).pipe(Layer.provideMerge(Layer.merge(base, ProviderRegistry.layerEmpty)));

        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const eventSink = yield* EventSink.EventSinkV2;
          const parentThreadId = ThreadId.make("thread:task-cancel-limit-parent");
          // Read the cursor before forking: `streamDomainEvents` reads it only once the fiber
          // runs, so an event committed in between would be missed and the join would hang.
          const watch = (predicate: (event: OrchestrationV2DomainEvent) => boolean) =>
            eventSink
              .latestSequence()
              .pipe(
                Effect.flatMap((afterSequence) =>
                  orchestrator
                    .streamDomainEventsFrom(afterSequence)
                    .pipe(
                      Stream.filter(predicate),
                      Stream.take(1),
                      Stream.runDrain,
                      Effect.forkScoped,
                    ),
                ),
              );
          const turnRunning = () =>
            watch(
              (event) =>
                event.type === "provider-turn.updated" && event.payload.status === "running",
            );
          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make("create-parent"),
            threadId: parentThreadId,
            projectId: ProjectId.make("project:task-cancel-limit"),
            title: "Parent",
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: cwd,
            createdBy: "user",
            creationSource: "web",
          });
          const parentRunning = yield* turnRunning();
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("start-parent"),
            threadId: parentThreadId,
            messageId: MessageId.make("message:start-parent"),
            text: "Delegate a review",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });
          yield* worker.drain();
          yield* Fiber.join(parentRunning);
          const parentRun = (yield* orchestrator.getThreadProjection(parentThreadId)).runs[0]!;
          const childRunning = yield* turnRunning();
          const delegation = {
            type: "delegated_task.request",
            commandId: CommandId.make("delegate"),
            parentThreadId,
            parentRunId: parentRun.id,
            parentNodeId: parentRun.rootNodeId!,
            task: "Review the change",
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            completionWake: "always",
            createdBy: "agent",
            creationSource: "mcp",
          } as const;
          yield* orchestrator.dispatch(delegation);
          yield* worker.drain();
          yield* Fiber.join(childRunning);
          const task = (yield* orchestrator.getThreadProjection(parentThreadId)).subagents[0]!;
          const childThreadId = task.childThreadId!;
          const child = turns.find((entry) => entry.turn.threadId === childThreadId)!;
          const childTurn = (yield* orchestrator.getThreadProjection(childThreadId))
            .providerTurns[0]!;
          const sweep = Effect.andThen(
            Effect.suspend(() => sweeps.get("usage-limit-recovery")!),
            worker.drain(),
          );
          const scope: McpInvocationScope = {
            environmentId: EnvironmentId.make("environment:task-cancel-limit"),
            requestNamespace: "provider-session:task-cancel-limit",
            thread: {
              threadId: parentThreadId,
              providerSessionId: "provider-session:task-cancel-limit",
              providerInstanceId: instanceId,
            },
            client: undefined,
            capabilities: new Set(["orchestration"]),
            issuedAt: 1,
          };
          const cancelTask = Effect.gen(function* () {
            const result = yield* service.cancelTask(scope, {
              taskId: task.id,
              clientRequestId: "cancel-task",
            });
            yield* worker.drain();
            return result.status;
          });
          const now = yield* DateTime.now;
          const childFailed = yield* watch(
            (event) =>
              event.type === "run.updated" &&
              event.payload.id === child.turn.runId &&
              event.payload.status === "failed",
          );
          const hitLimit = Effect.forEach(
            [
              {
                type: "provider_turn.updated",
                driver,
                providerTurn: { ...childTurn, status: "failed", completedAt: now },
              },
              {
                type: "turn.terminal",
                driver,
                providerThreadId: childTurn.providerThreadId,
                providerTurnId: childTurn.id,
                runOrdinal: child.turn.runOrdinal,
                failureItemOrdinal: 1,
                status: "failed",
                failure: {
                  class: "usage_limit",
                  message: "Claude usage limit reached.",
                  code: null,
                  retryable: null,
                  resetAt: DateTime.formatIso(DateTime.add(now, { minutes: 1 })),
                },
                threadDisposition: "reusable",
              },
            ] satisfies ReadonlyArray<ProviderAdapter.ProviderAdapterEvent>,
            (event) => Queue.offer(child.events, event),
            { discard: true },
          );
          let cancelled: string | null = null;
          if (cancel === "as its limit lands") {
            limitInFlight = hitLimit;
            cancelled = yield* cancelTask;
          } else {
            yield* hitLimit;
          }
          yield* Fiber.join(childFailed);
          yield* worker.drain();
          yield* sweep;
          if (cancel === "after its limit") cancelled = yield* cancelTask;
          if (cancel === "never") {
            const sibling = { ...delegation, commandId: CommandId.make("waiting-sibling") };
            yield* orchestrator.dispatch(sibling);
            const siblings = (yield* orchestrator.getThreadProjection(parentThreadId)).subagents;
            const parked = yield* Deferred.make<void>();
            const start = yield* worker
              .runOnce({
                launchSlot: { capacity: 1, release: Deferred.succeed(parked, undefined) },
              })
              .pipe(Effect.forkScoped);
            yield* Deferred.await(parked);
            yield* TestClock.adjust("59 seconds");
            yield* orchestrator.dispatch(sibling);
            assert.deepEqual(
              (yield* orchestrator.getThreadProjection(parentThreadId)).subagents.map(
                (item) => item.id,
              ),
              siblings.map((item) => item.id),
            );
            assert.lengthOf(turns, 2);
            yield* service.cancelTask(scope, {
              taskId: siblings.find((item) => item.id !== task.id)!.id,
              clientRequestId: "cancel-waiting",
            });
            yield* Fiber.join(start);
            yield* TestClock.adjust("1 second");
            assert.lengthOf(turns, 2);
          }
          assert.equal(cancelled, cancelStatus);
          if (cancel !== "never") yield* TestClock.adjust("1 minute");
          yield* sweep;
          const childAfter = yield* orchestrator.getThreadProjection(childThreadId);
          assert.deepEqual(
            childAfter.messages.flatMap((message) =>
              message.role === "user" ? [message.text] : [],
            ),
            resumed ? ["Review the change", "Continue where you left off."] : ["Review the change"],
          );
        }).pipe(Effect.provide(layerTest));
      }),
  );
});

describe("switching a limited thread to another provider", () => {
  const claude = ProviderInstanceId.make("claudeAgent");
  const claudeWork = ProviderInstanceId.make("claude-work");
  const codex = ProviderInstanceId.make("codex");
  const driverOf = (instanceId: ProviderInstanceId) =>
    ProviderDriverKind.make(instanceId === codex ? "codex" : "claudeAgent");
  const modelOf = (instanceId: ProviderInstanceId) => ({
    instanceId,
    model: instanceId === codex ? "gpt-test" : "claude-test",
  });
  const projectId = ProjectId.make("project:limit-switch");
  const threadId = ThreadId.make("thread:limit-switch");
  const startMs = Date.parse("2026-10-19T12:00:00.000Z");
  const iso = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));
  const inHours = (hours: number) => iso(startMs + hours * HOUR_MS);

  const provider = (instanceId: ProviderInstanceId): ServerProvider => ({
    instanceId,
    driver: driverOf(instanceId),
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: iso(startMs),
    models: [
      {
        slug: modelOf(instanceId).model,
        name: instanceId === codex ? "GPT Test" : "Claude Test",
        isCustom: false,
        isDefault: true,
        capabilities: null,
      },
    ],
    slashCommands: [],
    skills: [],
  });

  /** One server process on `database`; a second call on the same database is a restart. */
  const makeServer = Effect.fnUntraced(function* (options: {
    readonly database: Layer.Layer<SqlClient.SqlClient>;
    readonly cwd: string;
    readonly providers?: ReadonlyArray<ProviderInstanceId>;
    readonly settings?: Parameters<typeof ServerSettings.layerTest>[0];
  }) {
    const instanceIds = options.providers ?? [claude, codex];
    const { cwd } = options;
    const turns: Array<McpToolkitSupport.ScriptedStartedTurn> = [];
    const interrupts: Array<string> = [];
    const hooks: { beforeInterrupted: Effect.Effect<void> } = { beforeInterrupted: Effect.void };
    const settle = Effect.fnUntraced(function* (
      { turn, events }: McpToolkitSupport.ScriptedStartedTurn,
      end:
        | { readonly status: "completed" | "interrupted" }
        | { readonly status: "failed"; readonly resetAt: string | null },
    ) {
      yield* Queue.offer(events, {
        type: "turn.terminal",
        driver: driverOf(turn.modelSelection.instanceId),
        providerThreadId: turn.providerThread.id,
        providerTurnId: ProviderTurnId.make(`provider-turn:${turn.attemptId}`),
        runOrdinal: turn.runOrdinal,
        threadDisposition: "reusable",
        ...(end.status === "failed"
          ? {
              status: end.status,
              failureItemOrdinal: 50,
              failure: {
                class: "usage_limit" as const,
                message: "Usage limit reached.",
                code: null,
                retryable: null,
                resetAt: end.resetAt,
              },
            }
          : { status: end.status, failure: null }),
      });
    });
    const adapters = instanceIds.map((instanceId) =>
      McpToolkitSupport.makeScriptedProviderAdapter({
        instanceId,
        driver: driverOf(instanceId),
        model: modelOf(instanceId).model,
        cwd,
        capabilities: instanceId === codex ? CodexProviderCapabilities : ClaudeProviderCapabilities,
        turns,
        onInterrupt: ({ providerTurnId }) =>
          Effect.suspend(() => {
            interrupts.push(providerTurnId);
            const target = turns.find(
              ({ turn }) => providerTurnId === `provider-turn:${turn.attemptId}`,
            );
            return target === undefined
              ? Effect.void
              : Effect.andThen(hooks.beforeInterrupted, settle(target, { status: "interrupted" }));
          }),
      }),
    );
    let sweepWork: Effect.Effect<void> = Effect.void;
    const context = yield* Layer.build(
      UsageLimitRecoveryWorker.layer.pipe(
        Layer.provide(
          Layer.succeed(Scheduler.Scheduler, {
            register: <E, R>(_name: string, work: Effect.Effect<void, E, R>) =>
              Effect.gen(function* () {
                const services = yield* Effect.context<R>();
                sweepWork = work.pipe(Effect.provideContext(services), Effect.orDie);
              }),
          }),
        ),
        Layer.provideMerge(
          Layer.mergeAll(
            ProviderReplayHarness.layerWithRegistry(
              { name: "limit-switch" },
              ProviderAdapterRegistry.layerFromAdapters(adapters),
              {
                databaseLayer: options.database,
                runEffectWorker: false,
                settings: { autoSwitchOnLimit: true, ...options.settings },
              },
            ),
            ServerSettings.layerTest({ autoSwitchOnLimit: true, ...options.settings }),
            Layer.effect(
              ProviderRegistry.ProviderRegistry,
              Effect.map(ProviderRegistry.ProviderRegistry, (empty) =>
                ProviderRegistry.ProviderRegistry.of({
                  ...empty,
                  getProviders: Effect.succeed(instanceIds.map(provider)),
                }),
              ),
            ).pipe(Layer.provide(ProviderRegistry.layerEmpty)),
          ),
        ),
      ),
    );
    const orchestrator = Context.get(context, Orchestrator.OrchestratorV2);
    const worker = Context.get(context, EffectWorker.OrchestrationEffectWorkerV2);
    const eventSink = Context.get(context, EventSink.EventSinkV2);
    const projection = orchestrator.getThreadProjection(threadId);
    /** Runs `action`, then waits until the server committed an event that matches. */
    const until = <A, E>(
      action: Effect.Effect<A, E>,
      predicate: (event: OrchestrationV2DomainEvent) => boolean,
    ) =>
      Effect.gen(function* () {
        const afterSequence = yield* eventSink.latestSequence();
        yield* action;
        yield* orchestrator
          .streamDomainEventsFrom(afterSequence)
          .pipe(Stream.filter(predicate), Stream.take(1), Stream.runDrain);
      });
    const startsTurn = <A, E>(action: Effect.Effect<A, E>) =>
      until(
        Effect.andThen(action, worker.drain()),
        (event) => event.type === "provider-turn.updated" && event.payload.status === "running",
      );
    const send = (id: string, text: string) =>
      orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(id),
        threadId,
        messageId: MessageId.make(id),
        text,
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "user",
        creationSource: "web",
      });
    return {
      context,
      orchestrator,
      worker,
      turns,
      interrupts,
      hooks,
      projection,
      until,
      startsTurn,
      send,
      waitForFirstRun: Effect.flatMap(projection, ({ runs }) =>
        Context.get(context, ThreadManagementService.ThreadManagementService).waitForThread({
          projectId,
          threadId,
          runId: runs[0]!.id,
          timeoutMs: 24 * HOUR_MS,
        }),
      ),
      sweep: Effect.suspend(() => sweepWork),
      settle: (index: number, end: Parameters<typeof settle>[1]) =>
        until(
          settle(turns[index]!, end),
          (event) => event.type === "run.updated" && event.payload.status === end.status,
        ).pipe(Effect.andThen(worker.drain())),
      createThread: Effect.gen(function* () {
        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make("create"),
          threadId,
          projectId,
          title: "Limited",
          modelSelection: modelOf(claude),
          runtimeMode: "auto-accept-edits",
          interactionMode: "default",
          branch: null,
          worktreePath: cwd,
          createdBy: "user",
          creationSource: "web",
        });
        yield* startsTurn(send("goal", "Fix the flaky login test"));
      }),
      /** Another thread's Codex run fails on a limit that Codex does not report yet. */
      limitElsewhere: Effect.gen(function* () {
        const now = yield* DateTime.now;
        const elsewhere = ThreadId.make("thread:limited-elsewhere");
        const run = makeRun(elsewhere, RunId.make("run:limited-elsewhere"), now, {
          status: "failed",
          providerInstanceId: codex,
          modelSelection: modelOf(codex),
          completedAt: now,
        });
        yield* eventSink.write({
          events: [
            threadCreatedEvent("event:elsewhere", makeThread(elsewhere, now), now),
            runEvent("event:elsewhere:run", "run.created", run, now),
            turnItemUpdatedEvent(
              "event:elsewhere:error",
              {
                id: TurnItemId.make("item:elsewhere:error"),
                threadId: elsewhere,
                runId: run.id,
                nodeId: run.rootNodeId,
                providerThreadId: null,
                providerTurnId: null,
                nativeItemRef: null,
                parentItemId: null,
                ordinal: 1,
                status: "failed",
                title: null,
                startedAt: now,
                completedAt: now,
                updatedAt: now,
                type: "error",
                failure: {
                  class: "usage_limit",
                  message: "Usage limit reached.",
                  code: null,
                  retryable: null,
                  resetAt: inHours(5),
                },
              },
              now,
            ),
          ],
        });
      }).pipe(Effect.orDie),
      /** Reports the limit that holds the turn, or that it cleared again. */
      notice: (usageLimit: { readonly resetAt: string | null } | undefined, ordinal = 2) =>
        Effect.gen(function* () {
          const { turn, events } = turns[0]!;
          const now = yield* DateTime.now;
          const turnItem: OrchestrationV2TurnItem = {
            id: TurnItemId.make(`notice:${ordinal}`),
            threadId,
            runId: turn.runId,
            nodeId: turn.rootNodeId,
            providerThreadId: turn.providerThread.id,
            providerTurnId: ProviderTurnId.make(`provider-turn:${turn.attemptId}`),
            nativeItemRef: null,
            parentItemId: null,
            ordinal,
            status: "completed",
            title: "Usage limit reached",
            startedAt: now,
            completedAt: now,
            updatedAt: now,
            type: "system_notice",
            message: "Usage limit reached",
            ...(usageLimit === undefined ? {} : { usageLimit }),
          };
          yield* until(
            Queue.offer(events, {
              type: "turn_item.updated",
              driver: driverOf(turn.modelSelection.instanceId),
              turnItem,
            }),
            (event) => event.type === "turn-item.updated" && event.payload.id === turnItem.id,
          );
        }),
    };
  });

  /** What a restart keeps. */
  const storage = Effect.gen(function* () {
    const database = yield* Layer.build(
      Layer.fresh(SqlitePersistence.layerMemory).pipe(Layer.provide(NodeServices.layer)),
    );
    const cwd = yield* checkpointWorkspace("limit-switch");
    return { database: Layer.succeedContext(database), cwd };
  });
  const limitedServer = Effect.fnUntraced(function* (
    options: Omit<Parameters<typeof makeServer>[0], "database" | "cwd"> = {},
  ) {
    yield* TestClock.setTime(startMs);
    const server = yield* makeServer({ ...(yield* storage), ...options });
    yield* server.createThread;
    return server;
  });

  it.effect("moves a held turn to the next provider once and answers whoever waits for it", () =>
    Effect.gen(function* () {
      const server = yield* limitedServer();
      const waiting = yield* Effect.forkScoped(server.waitForFirstRun);
      yield* server.notice({ resetAt: inHours(3) });
      yield* server.sweep;
      assert.lengthOf(server.interrupts, 0);

      yield* TestClock.adjust("30 seconds");
      yield* server.startsTurn(server.sweep);
      yield* server.sweep;
      yield* server.worker.drain();
      yield* server.sweep;

      const { runs, turnItems, thread } = yield* server.projection;
      assert.lengthOf(server.interrupts, 1);
      assert.lengthOf(server.turns, 2);
      assert.deepEqual(
        runs.map(({ status, modelSelection }) => [status, modelSelection.instanceId]),
        [
          ["interrupted", claude],
          ["running", codex],
        ],
      );
      assert.equal(runs[1]!.usageLimitSwitchOfRunId, runs[0]!.id);
      assert.include(server.turns[1]!.turn.message.text, "Goal: Fix the flaky login test");
      assert.include(server.turns[1]!.turn.message.text, "Continue where you left off.");
      assert.equal(server.turns[1]!.turn.runtimePolicy.runtimeMode, "auto-accept-edits");
      // The thread shows who carries on, and no message the user did not write.
      assert.deepEqual(
        turnItems.flatMap((item) => (item.type === "user_message" ? [item.text] : [])),
        ["Fix the flaky login test"],
      );
      assert.isTrue(
        turnItems.some(
          (item) =>
            item.type === "notification" &&
            item.summary === "Usage limit reached. Continuing on Codex (GPT Test)",
        ),
      );
      assert.deepEqual(thread.limitSwitch, { from: modelOf(claude), backAt: inHours(3) });

      yield* server.settle(1, { status: "completed" });
      const answer = yield* Fiber.join(waiting);
      assert.equal(answer.run?.id, runs[1]!.id);
      assert.equal(answer.run?.status, "completed");
    }),
  );

  it.effect.each(["while the turn stops", "after the turn stopped"] as const)(
    "a restart %s still carries the thread on",
    (moment) =>
      Effect.gen(function* () {
        yield* TestClock.setTime(startMs);
        const shared = yield* storage;
        const first = yield* Scope.make();
        const before = yield* makeServer(shared).pipe(Scope.provide(first));
        yield* before.createThread;
        yield* before.notice({ resetAt: inHours(3) });
        yield* TestClock.adjust("30 seconds");
        yield* before.sweep;
        if (moment === "after the turn stopped") {
          yield* before.until(
            before.worker.runOnce(),
            (event) => event.type === "run.updated" && event.payload.status === "interrupted",
          );
        }
        assert.lengthOf(before.turns, 1);
        yield* Scope.close(first, Exit.void);

        const after = yield* makeServer({
          ...shared,
          settings: { continueThreadsAfterServerUpdate: moment === "while the turn stops" },
        });
        yield* Context.get(
          after.context,
          ProviderRuntimeRecoveryService.ProviderRuntimeRecoveryService,
        ).recover;
        yield* after.startsTurn(after.sweep);
        yield* after.sweep;
        yield* after.worker.drain();
        assert.deepEqual(
          (yield* after.projection).runs.map(({ status, providerInstanceId, queueHeld }) => [
            status === "running",
            providerInstanceId,
            queueHeld === true,
          ]),
          [
            [false, claude, false],
            [true, codex, false],
          ],
        );
        assert.lengthOf(after.turns, 1);
        assert.include(after.turns[0]!.turn.message.text, "Goal: Fix the flaky login test");
      }),
  );

  it.effect("continues a run that a limit failed, and goes back once the limit has reset", () =>
    Effect.gen(function* () {
      const server = yield* limitedServer();
      const waiting = yield* Effect.forkScoped(server.waitForFirstRun);
      yield* server.settle(0, { status: "failed", resetAt: inHours(3) });
      yield* server.startsTurn(server.sweep);
      yield* server.settle(1, { status: "completed" });
      assert.include((yield* Fiber.join(waiting)).run, { ordinal: 2, status: "completed" });
      yield* server.sweep;
      assert.equal((yield* server.projection).thread.modelSelection.instanceId, codex);

      yield* TestClock.adjust("3 hours");
      yield* server.sweep;
      yield* server.worker.drain();
      const { thread, runs } = yield* server.projection;
      assert.deepEqual(thread.modelSelection, modelOf(claude));
      assert.isNull(thread.limitSwitch);
      assert.lengthOf(runs, 2);
      assert.lengthOf(server.turns, 2);
    }),
  );

  it.effect("stays on the new provider once the user writes to it", () =>
    Effect.gen(function* () {
      const server = yield* limitedServer();
      yield* server.settle(0, { status: "failed", resetAt: inHours(3) });
      yield* server.startsTurn(server.sweep);
      yield* server.settle(1, { status: "completed" });
      yield* server.startsTurn(server.send("follow-up", "Also fix the logout test"));
      yield* server.settle(2, { status: "completed" });
      yield* TestClock.adjust("3 hours");
      yield* server.sweep;
      assert.equal((yield* server.projection).thread.modelSelection.instanceId, codex);
    }),
  );

  it.effect("waits out a limit both providers hit instead of bouncing between them", () =>
    Effect.gen(function* () {
      const server = yield* limitedServer();
      // Neither says when it resets, so each is tried again after half an hour, then an hour.
      yield* server.settle(0, { status: "failed", resetAt: null });
      yield* server.startsTurn(server.sweep);
      yield* server.settle(1, { status: "failed", resetAt: null });
      yield* TestClock.adjust("29 minutes");
      yield* server.sweep;
      yield* server.worker.drain();
      assert.lengthOf(server.turns, 2);
      yield* TestClock.adjust("1 minute");
      yield* server.startsTurn(server.sweep);
      assert.equal(server.turns[2]!.turn.modelSelection.instanceId, claude);
      yield* server.settle(2, { status: "failed", resetAt: null });
      yield* server.startsTurn(server.sweep);
      yield* server.settle(3, { status: "failed", resetAt: null });
      yield* TestClock.adjust("59 minutes");
      yield* server.sweep;
      yield* server.worker.drain();
      assert.lengthOf(server.turns, 4);
    }),
  );

  type Server = Effect.Success<ReturnType<typeof limitedServer>>;
  const hold = (resetAt: string | null) => (server: Server) =>
    server.notice({ resetAt }).pipe(Effect.andThen(TestClock.adjust("30 seconds")), Effect.orDie);
  it.effect.each<{
    readonly name: string;
    readonly options?: Parameters<typeof limitedServer>[0];
    readonly before: (server: Server) => Effect.Effect<unknown>;
  }>([
    {
      name: "the setting is off",
      options: { settings: { autoSwitchOnLimit: false } },
      before: hold(inHours(3)),
    },
    { name: "the limit resets within half an hour", before: hold(iso(startMs + 10 * 60_000)) },
    {
      name: "no other provider is set up",
      options: { providers: [claude] },
      before: hold(inHours(3)),
    },
    {
      name: "the only other provider is a second account of the same company",
      options: { providers: [claude, claudeWork] },
      before: hold(inHours(3)),
    },
    {
      name: "the limit clears within the grace time",
      before: (server) =>
        server
          .notice({ resetAt: inHours(3) })
          .pipe(
            Effect.andThen(server.sweep),
            Effect.andThen(server.notice(undefined)),
            Effect.andThen(TestClock.adjust("30 seconds")),
            Effect.orDie,
          ),
    },
    {
      name: "another thread just hit the other provider's limit",
      before: (server) => server.limitElsewhere.pipe(Effect.andThen(hold(inHours(3))(server))),
    },
    {
      name: "the user queued a message",
      before: (server) =>
        hold(inHours(3))(server).pipe(
          Effect.andThen(server.send("next", "Try the other test")),
          Effect.orDie,
        ),
    },
  ])("leaves a held turn alone when $name", ({ options, before }) =>
    Effect.gen(function* () {
      const server = yield* limitedServer(options);
      yield* before(server);
      yield* server.sweep;
      yield* server.worker.drain();
      assert.lengthOf(server.interrupts, 0);
      assert.lengthOf(server.turns, 1);
      assert.equal((yield* server.projection).runs[0]!.status, "running");
    }),
  );

  it.effect.each([
    { when: "before the switch", stopsMidSwitch: false },
    { when: "while the switch stops the turn", stopsMidSwitch: true },
  ])("a user's Stop $when ends the work", ({ stopsMidSwitch }) =>
    Effect.gen(function* () {
      const server = yield* limitedServer();
      yield* hold(inHours(3))(server);
      const stop = server.orchestrator
        .dispatch({ type: "thread.stop", commandId: CommandId.make("user-stop"), threadId })
        .pipe(Effect.asVoid, Effect.orDie);
      if (stopsMidSwitch) server.hooks.beforeInterrupted = stop;
      else yield* stop;
      yield* server.sweep;
      yield* server.worker.drain();
      yield* TestClock.adjust("1 minute");
      yield* server.sweep;
      yield* server.worker.drain();
      assert.lengthOf(server.turns, 1);
      assert.isFalse((yield* server.projection).runs.some(({ status }) => status === "queued"));
    }),
  );

  it("leaves a delegated task, a snoozed thread and a moving one to whoever holds them", () => {
    const now = DateTime.makeUnsafe(startMs);
    const switchAt = (thread: Parameters<typeof makeThread>[2]) =>
      limitSwitchAt(
        {
          thread: makeThread(threadId, now, thread),
          run: makeRun(threadId, RunId.make("run:limited"), now, { status: "failed" }),
          hits: [{ at: now, resetAt: inHours(3) }],
        },
        startMs,
      );
    const parentThreadId = ThreadId.make("thread:parent");
    assert.equal(switchAt({}), startMs);
    assert.isNull(
      switchAt({
        lineage: { parentThreadId, relationshipToParent: "subagent", rootThreadId: parentThreadId },
      }),
    );
    assert.isNull(switchAt({ snoozedUntil: DateTime.add(now, { hours: 1 }) }));
    assert.isNull(
      switchAt({
        handoff: {
          state: "departing",
          handoffId: "handoff",
          environmentId: EnvironmentId.make("environment:other"),
          label: "Laptop",
        },
      }),
    );
  });

  it.effect("resumes after the reset when no provider has room, without a separate setting", () =>
    Effect.gen(function* () {
      const server = yield* limitedServer({
        providers: [claude],
        settings: { autoResumeLimitedThreads: false },
      });
      const waiting = yield* Effect.forkScoped(server.waitForFirstRun);
      yield* server.settle(0, { status: "failed", resetAt: inHours(3) });
      yield* server.sweep;
      yield* TestClock.adjust("3 hours");
      assert.include((yield* Fiber.join(waiting)).run, { ordinal: 1, status: "failed" });
      yield* server.startsTurn(server.sweep);
      assert.equal(server.turns[1]!.turn.modelSelection.instanceId, claude);
    }),
  );
});
