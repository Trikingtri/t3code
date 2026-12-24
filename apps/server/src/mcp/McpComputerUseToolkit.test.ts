import { expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  EventId,
  MessageId,
  ProjectId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import {
  type ComputerUseActInput,
  ComputerUseError,
  type ComputerUseInputInput,
} from "@t3tools/contracts/computerUse";
import type { OrchestrationV2LinkOrigin } from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ProviderInteractionMode, RuntimeMode } from "@t3tools/contracts/providerPolicy";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as McpSchema from "effect/ai/McpSchema";
import * as McpServer from "effect/ai/McpServer";

import * as McpToolkitSupport from "../../testkit/McpToolkitSupport.ts";
import * as ComputerUseService from "../computerUse/ComputerUseService.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import { descriptorOf } from "../peer/PeerLinks.testkit.ts";
import * as McpHttpServer from "./McpHttpServer.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";
import * as McpToolAccessTestkit from "./McpToolAccess.testkit.ts";

const ONE_BY_ONE_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8/5+hHgAHggJ/PchI7wAAAABJRU5ErkJggg==";

const EPOCH = DateTime.makeUnsafe("2026-01-01T00:00:00.000Z");
const environmentId = EnvironmentId.make("environment-computer-use-test");
const projectId = ProjectId.make("project:computer-use-test");
const threadId = ThreadId.make("thread-computer-use-test");
const codexInstanceId = ProviderInstanceId.make("codex");

const invocation = (
  capabilities: ReadonlyArray<McpInvocationContext.McpCapability>,
  options?: { readonly runtimeModeCeiling?: RuntimeMode },
): McpInvocationContext.McpInvocationScope => ({
  environmentId,
  requestNamespace: "provider-session-computer-use-test",
  thread: {
    threadId,
    providerSessionId: "provider-session-computer-use-test",
    providerInstanceId: codexInstanceId,
  },
  client: undefined,
  capabilities: new Set(capabilities),
  issuedAt: 1,
  ...(options?.runtimeModeCeiling !== undefined
    ? { runtimeModeCeiling: options.runtimeModeCeiling }
    : {}),
});

const client = McpSchema.McpServerClient.of({
  clientId: 1,
  protocolVersion: "2025-06-18",
  clientCapabilities: {},
  clientInfo: { name: "mcp-test", version: "1.0.0" },
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "mcp-test", version: "1.0.0" },
  },
  getClient: Effect.die("unused"),
});

const makeHarness = (options?: {
  readonly onAct?: (input: ComputerUseActInput) => void;
  readonly onInput?: (input: ComputerUseInputInput) => void;
  readonly runtimeMode?: RuntimeMode;
  readonly interactionMode?: ProviderInteractionMode;
  readonly linkOrigin?: OrchestrationV2LinkOrigin;
}) => {
  const layerSupport = McpToolkitSupport.makeMcpTestBaseLayer({
    prefix: "t3-mcp-computer-use-toolkit-test-",
    name: "mcp-computer-use-toolkit",
    environmentDescriptor: descriptorOf(environmentId, "Computer Use Test"),
  });
  const serviceLayer = Layer.succeed(
    ComputerUseService.ComputerUseService,
    ComputerUseService.ComputerUseService.of({
      status: () =>
        Effect.succeed({
          platform: "darwin",
          foregroundApp: "Safari",
          apps: [
            {
              name: "Safari",
              pid: 4242,
              isForeground: true,
              windows: [
                {
                  title: "Example",
                  role: "window",
                  active: true,
                  minimized: false,
                  fullscreen: false,
                  bounds: { x: 0, y: 25, width: 1200, height: 800 },
                },
              ],
            },
          ],
        }),
      snapshot: () =>
        Effect.succeed({
          screenshot: {
            data: ONE_BY_ONE_PNG_BASE64,
            mimeType: "image/png",
            width: 1,
            height: 1,
          },
          scale: 2,
          originX: 0,
          originY: 0,
          logicalWidth: 1200,
          logicalHeight: 800,
          appName: "Safari",
          pid: 4242,
          tree: 'window "Example"',
          treeTruncated: false,
        }),
      act: (input) => {
        options?.onAct?.(input);
        return Effect.succeed({
          ok: true,
          action: input.action,
          ...(input.appName ? { appName: input.appName } : {}),
          ...(input.selector ? { selector: input.selector } : {}),
        });
      },
      input: (input) => {
        options?.onInput?.(input);
        return Effect.succeed({ ok: true, action: input.action });
      },
    }),
  );

  const layerSeed = Layer.effectDiscard(
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const runId = RunId.make(`run:${threadId}`);
      yield* projections.apply({
        id: EventId.make(`thread:${threadId}`),
        type: "thread.created",
        threadId,
        occurredAt: EPOCH,
        payload: McpToolAccessTestkit.idleThreadProjection({
          ...McpToolAccessTestkit.liveThreadShell(threadId, {
            runtimeMode: options?.runtimeMode ?? "full-access",
            interactionMode: options?.interactionMode ?? "default",
          }),
          ...(options?.linkOrigin ? { linkOrigin: options.linkOrigin } : {}),
          projectId,
          title: "Computer Use Test",
        }).thread,
      });
      yield* projections.apply({
        id: EventId.make(`run-running:${threadId}`),
        type: "run.updated",
        threadId,
        runId,
        occurredAt: EPOCH,
        payload: {
          id: runId,
          threadId,
          ordinal: 1,
          providerInstanceId: codexInstanceId,
          modelSelection: { instanceId: codexInstanceId, model: "gpt-5" },
          providerThreadId: null,
          userMessageId: MessageId.make(`msg:${threadId}`),
          rootNodeId: null,
          activeAttemptId: null,
          status: "running",
          requestedAt: EPOCH,
          startedAt: EPOCH,
          completedAt: null,
          checkpointId: null,
          contextHandoffId: null,
        },
      });
    }),
  );

  return McpHttpServer.layerComputerUseToolkit.pipe(
    Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
    Layer.provideMerge(layerSeed),
    Layer.provideMerge(serviceLayer),
    Layer.provideMerge(layerSupport),
  );
};

it.effect("registers computer_* tools and enforces computer-use capability gating", () =>
  Effect.gen(function* () {
    const acts: Array<ComputerUseActInput> = [];
    const inputs: Array<ComputerUseInputInput> = [];

    yield* Effect.gen(function* () {
      const server = yield* McpServer.McpServer;

      const disabledStatus = yield* server
        .callTool({ name: "computer_status", arguments: {} })
        .pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, invocation([])),
          Effect.provideService(McpSchema.McpServerClient, client),
          Effect.exit,
        );
      expect(Exit.isFailure(disabledStatus)).toBe(true);

      const enabledStatus = yield* server
        .callTool({ name: "computer_status", arguments: {} })
        .pipe(
          Effect.provideService(
            McpInvocationContext.McpInvocationContext,
            invocation(["computer-use"]),
          ),
          Effect.provideService(McpSchema.McpServerClient, client),
        );
      expect(enabledStatus.isError).toBe(false);

      const snapshot = yield* server
        .callTool({
          name: "computer_snapshot",
          arguments: { appName: "Safari", includeTree: true },
        })
        .pipe(
          Effect.provideService(
            McpInvocationContext.McpInvocationContext,
            invocation(["computer-use"]),
          ),
          Effect.provideService(McpSchema.McpServerClient, client),
        );
      expect(snapshot.isError).toBe(false);
      expect(snapshot.content.some((block) => block.type === "image")).toBe(true);

      const act = yield* server
        .callTool({
          name: "computer_act",
          arguments: { action: "press", appName: "Safari", selector: "button[name='Reload']" },
        })
        .pipe(
          Effect.provideService(
            McpInvocationContext.McpInvocationContext,
            invocation(["computer-use"]),
          ),
          Effect.provideService(McpSchema.McpServerClient, client),
        );
      expect(act.isError).toBe(false);
      expect(acts).toHaveLength(1);

      const input = yield* server
        .callTool({
          name: "computer_input",
          arguments: { action: "chord", key: "r", modifiers: ["Meta"] },
        })
        .pipe(
          Effect.provideService(
            McpInvocationContext.McpInvocationContext,
            invocation(["computer-use"]),
          ),
          Effect.provideService(McpSchema.McpServerClient, client),
        );
      expect(input.isError).toBe(false);
      expect(inputs).toHaveLength(1);
    }).pipe(
      Effect.provide(
        makeHarness({
          onAct: (item) => acts.push(item),
          onInput: (item) => inputs.push(item),
        }),
      ),
    );
  }),
);

it("formats disabled ComputerUseError with Settings guidance", () => {
  const err = new ComputerUseError({ reason: "disabled", operation: "access" });
  expect(err.message).toContain("Agent computer use is disabled");
});

it.effect("blocks computer_act and computer_input below full-access or in plan mode", () =>
  Effect.gen(function* () {
    const acts: Array<ComputerUseActInput> = [];
    const inputs: Array<ComputerUseInputInput> = [];

    const checkDenied = (
      harnessOptions: Parameters<typeof makeHarness>[0],
      scopeOptions?: Parameters<typeof invocation>[1],
    ) =>
      Effect.gen(function* () {
        const server = yield* McpServer.McpServer;
        const scope = invocation(["computer-use"], scopeOptions);

        const act = yield* server
          .callTool({
            name: "computer_act",
            arguments: { action: "press", appName: "Safari", selector: "button[name='Reload']" },
          })
          .pipe(
            Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
            Effect.provideService(McpSchema.McpServerClient, client),
          );
        expect(act.isError).toBe(true);

        const input = yield* server
          .callTool({
            name: "computer_input",
            arguments: { action: "press_key", key: "Enter" },
          })
          .pipe(
            Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
            Effect.provideService(McpSchema.McpServerClient, client),
          );
        expect(input.isError).toBe(true);
      }).pipe(
        Effect.provide(
          makeHarness({
            ...harnessOptions,
            onAct: (item) => acts.push(item),
            onInput: (item) => inputs.push(item),
          }),
        ),
      );

    yield* checkDenied({ runtimeMode: "approval-required", interactionMode: "default" });
    yield* checkDenied({ runtimeMode: "auto", interactionMode: "default" });
    yield* checkDenied({ runtimeMode: "full-access", interactionMode: "plan" });
    yield* checkDenied(
      { runtimeMode: "full-access", interactionMode: "default" },
      { runtimeModeCeiling: "auto" },
    );

    expect(acts).toHaveLength(0);
    expect(inputs).toHaveLength(0);
  }),
);

it.effect("blocks peer-linked threads from all computer_* tools", () =>
  Effect.gen(function* () {
    const acts: Array<ComputerUseActInput> = [];
    yield* Effect.gen(function* () {
      const server = yield* McpServer.McpServer;
      const scope = invocation(["computer-use"]);

      for (const call of [
        { name: "computer_status", arguments: {} },
        { name: "computer_snapshot", arguments: { appName: "Safari" } },
        {
          name: "computer_act",
          arguments: { action: "press", appName: "Safari", selector: "button" },
        },
        { name: "computer_input", arguments: { action: "press_key", key: "Enter" } },
      ]) {
        const res = yield* server
          .callTool(call)
          .pipe(
            Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
            Effect.provideService(McpSchema.McpServerClient, client),
          );
        expect(res.isError).toBe(true);
      }
    }).pipe(
      Effect.provide(
        makeHarness({
          runtimeMode: "full-access",
          interactionMode: "default",
          linkOrigin: { sessionId: "peer-1", label: "Remote Mac", access: "full-access" },
          onAct: (item) => acts.push(item),
        }),
      ),
    );
    expect(acts).toHaveLength(0);
  }),
);

it("blocks protected apps and unsafe launch_app paths", () => {
  expect(ComputerUseService.protectedTargetReason("T3 Code")).toBeDefined();
  expect(ComputerUseService.protectedTargetReason("Safari", "app.t3.codes")).toBeDefined();
  expect(ComputerUseService.protectedTargetReason("1Password")).toBeDefined();
  expect(ComputerUseService.protectedTargetReason("Keychain Access")).toBeDefined();
  expect(ComputerUseService.protectedTargetReason("SecurityAgent")).toBeDefined();
  expect(ComputerUseService.protectedTargetReason("Safari", "Example")).toBeUndefined();

  expect(ComputerUseService.validateLaunchAppName("Safari")).toBeUndefined();
  expect(ComputerUseService.validateLaunchAppName("Calculator")).toBeUndefined();
  expect(ComputerUseService.validateLaunchAppName("/tmp/evil.app")).toBeDefined();
  expect(ComputerUseService.validateLaunchAppName("../evil")).toBeDefined();
  expect(ComputerUseService.validateLaunchAppName("-a")).toBeDefined();
  expect(ComputerUseService.validateLaunchAppName("T3 Code")).toBeDefined();
  expect(ComputerUseService.validateLaunchAppName("1Password")).toBeDefined();
});

it("keeps password managers out of screenshots that only name another app or area", () => {
  const vault = {
    appName: "1Password",
    title: "Personal",
    minimized: false,
    bounds: { x: 500, y: 100, width: 400, height: 300 },
  };
  const t3Code = { ...vault, appName: "T3 Code", title: "T3 Code" };
  const browserVault = { ...vault, appName: "Safari", title: "Bitwarden Web Vault" };
  const overlapping = { x: 0, y: 0, width: 600, height: 600 };
  const beside = { x: 0, y: 0, width: 500, height: 600 };
  const inCapture = ComputerUseService.secretWindowInCapture;

  expect(inCapture([vault], null)?.appName).toBe("1Password");
  expect(inCapture([vault], overlapping)).toBeDefined();
  expect(inCapture([browserVault], overlapping)).toBeDefined();
  expect(inCapture([{ ...vault, bounds: null, minimized: null }], beside)).toBeDefined();
  expect(inCapture([vault], beside)).toBeUndefined();
  expect(inCapture([{ ...vault, minimized: true }], null)).toBeUndefined();
  // Seeing T3 Code is safe; only acting on it is not. It is nearly always open.
  expect(inCapture([t3Code], null)).toBeUndefined();
});
