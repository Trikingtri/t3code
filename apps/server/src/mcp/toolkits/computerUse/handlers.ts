import { ComputerUseError, isComputerUseError } from "@t3tools/contracts/computerUse";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as ComputerUseService from "../../../computerUse/ComputerUseService.ts";
import { callerLinkOrigin } from "../../linkOrigin.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { assertFullAccess, assertLiveCaller, loadCaller } from "../../threadAccess.ts";
import {
  ComputerUseSnapshotToolkit,
  ComputerUseStandardToolkit,
  ComputerUseToolkit,
} from "./tools.ts";

const isOrchestratorMcpFailure = Schema.is(OrchestratorMcpFailure);

const requireComputerUseAccess = McpInvocationContext.requireThreadMcpCapability(
  "computer-use",
).pipe(
  Effect.mapError(
    (cause) =>
      new ComputerUseError({
        reason: "disabled",
        operation: "access",
        cause,
      }),
  ),
);

const requireComputerUseCaller = Effect.fn("ComputerUseHandlers.requireCaller")(function* (
  mode: "read" | "act",
) {
  yield* requireComputerUseAccess;
  const caller = yield* loadCaller();
  yield* assertLiveCaller(caller);
  const linkOrigin = callerLinkOrigin(caller);
  if (linkOrigin !== undefined) {
    return yield* new OrchestratorMcpFailure({
      code: "capability_denied",
      message: `Computer use is restricted to local threads; work started from ${linkOrigin.label} through a linked environment cannot inspect or control this machine's desktop.`,
    });
  }
  if (mode === "act") {
    const ceiling = caller.scope.runtimeModeCeiling;
    if (ceiling !== undefined && ceiling !== "full-access") {
      return yield* new OrchestratorMcpFailure({
        code: "capability_denied",
        message: `Desktop input and UI actions require full-access mode, which is disallowed by this machine's managed runtime-mode ceiling (${ceiling}).`,
      });
    }
    yield* assertFullAccess(
      caller,
      `Desktop input and UI actions require a live full-access/default thread. This thread runs in ${caller.limits.runtimeMode}/${caller.limits.interactionMode}.`,
    );
  }
});

const mapToolError = (error: unknown): ComputerUseError | OrchestratorMcpFailure =>
  isComputerUseError(error) || isOrchestratorMcpFailure(error)
    ? error
    : new OrchestratorMcpFailure({
        code: "orchestration_error",
        message: error instanceof Error ? error.message : "Computer use operation failed.",
      });

const handlers = {
  computer_status: McpToolAccess.readsAsCaller((input) =>
    Effect.gen(function* () {
      yield* requireComputerUseCaller("read");
      const service = yield* ComputerUseService.ComputerUseService;
      return yield* service.status(input);
    }).pipe(Effect.mapError(mapToolError)),
  ),
  computer_snapshot: McpToolAccess.readsAsCaller((input) =>
    Effect.gen(function* () {
      yield* requireComputerUseCaller("read");
      const service = yield* ComputerUseService.ComputerUseService;
      return yield* service.snapshot(input);
    }).pipe(Effect.mapError(mapToolError)),
  ),
  computer_act: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      yield* requireComputerUseCaller("act");
      const service = yield* ComputerUseService.ComputerUseService;
      return yield* service.act(input);
    }).pipe(Effect.mapError(mapToolError)),
  ),
  computer_input: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      yield* requireComputerUseCaller("act");
      const service = yield* ComputerUseService.ComputerUseService;
      return yield* service.input(input);
    }).pipe(Effect.mapError(mapToolError)),
  ),
} satisfies McpToolAccess.Handlers<typeof ComputerUseToolkit.tools>;

const { computer_snapshot, ...standardHandlers } = handlers;

export const layerStandard = McpToolAccess.toLayer(ComputerUseStandardToolkit, standardHandlers);

export const layerSnapshot = McpToolAccess.toLayer(ComputerUseSnapshotToolkit, {
  computer_snapshot,
});
