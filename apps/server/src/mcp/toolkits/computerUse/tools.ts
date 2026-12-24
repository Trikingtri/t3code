import {
  ComputerUseActInput,
  ComputerUseActResult,
  ComputerUseError,
  ComputerUseInputInput,
  ComputerUseInputResult,
  ComputerUseSnapshotInput,
  ComputerUseSnapshotResult,
  ComputerUseStatusInput,
  ComputerUseStatusResult,
} from "@t3tools/contracts/computerUse";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Schema from "effect/Schema";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";

import * as ComputerUseService from "../../../computerUse/ComputerUseService.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const dependencies = [
  McpInvocationContext.McpInvocationContext,
  ThreadManagementService.ThreadManagementService,
  ComputerUseService.ComputerUseService,
];

const ComputerUseToolFailure = Schema.Union([ComputerUseError, OrchestratorMcpFailure]);

const ComputerUseStatusTool = Tool.make("computer_status", {
  description:
    "List running desktop apps, which app is in the foreground, and window titles/bounds on this host. Call before `computer_snapshot` or `computer_act` to discover app names and PIDs.",
  parameters: ComputerUseStatusInput,
  success: ComputerUseStatusResult,
  failure: ComputerUseToolFailure,
  dependencies,
})
  .annotate(Tool.Title, "List desktop apps")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenWithoutComputerUse);

export const ComputerUseSnapshotTool = Tool.make("computer_snapshot", {
  description:
    "Capture a PNG screenshot of the desktop, a specific app window, or a logical coordinate region. Optionally draw numbered accessibility boxes (`annotate`) or dump the app's accessibility tree (`includeTree=true`).",
  parameters: ComputerUseSnapshotInput,
  success: ComputerUseSnapshotResult,
  failure: ComputerUseToolFailure,
  dependencies,
})
  .annotate(Tool.Title, "Screenshot desktop")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenWithoutComputerUse);

const ComputerUseActTool = Tool.make("computer_act", {
  description:
    "Act on desktop apps and UI elements semantically via accessibility locators (press, focus, toggle, select, set_value, type_text, window activate/minimize/restore/close, or launch_app). Prefer this over raw coordinates when an element is in the accessibility tree.",
  parameters: ComputerUseActInput,
  success: ComputerUseActResult,
  failure: ComputerUseToolFailure,
  dependencies,
})
  .annotate(Tool.Title, "Act on desktop UI")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenWithoutComputerUse);

const ComputerUseInputTool = Tool.make("computer_input", {
  description:
    "Send OS-level mouse and keyboard input (click, double_click, right_click, move, drag, scroll, press_key, chord, type_text) using desktop logical coordinates.",
  parameters: ComputerUseInputInput,
  success: ComputerUseInputResult,
  failure: ComputerUseToolFailure,
  dependencies,
})
  .annotate(Tool.Title, "Send desktop input")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenWithoutComputerUse);

export const ComputerUseStandardToolkit = Toolkit.make(
  ComputerUseStatusTool,
  ComputerUseActTool,
  ComputerUseInputTool,
);

export const ComputerUseSnapshotToolkit = Toolkit.make(ComputerUseSnapshotTool);

export const ComputerUseToolkit = Toolkit.make(
  ComputerUseStatusTool,
  ComputerUseSnapshotTool,
  ComputerUseActTool,
  ComputerUseInputTool,
);
