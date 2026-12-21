import * as Schema from "effect/Schema";
import { TrimmedNonEmptyString } from "./baseSchemas.ts";

export const ComputerUseRect = Schema.Struct({
  x: Schema.Finite,
  y: Schema.Finite,
  width: Schema.Finite,
  height: Schema.Finite,
});
export type ComputerUseRect = typeof ComputerUseRect.Type;

export const ComputerUseWindowInfo = Schema.Struct({
  title: Schema.NullOr(Schema.String),
  role: Schema.String,
  active: Schema.Boolean,
  minimized: Schema.NullOr(Schema.Boolean),
  fullscreen: Schema.NullOr(Schema.Boolean),
  bounds: Schema.NullOr(ComputerUseRect),
});
export type ComputerUseWindowInfo = typeof ComputerUseWindowInfo.Type;

export const ComputerUseAppInfo = Schema.Struct({
  name: Schema.String,
  pid: Schema.NullOr(Schema.Int),
  isForeground: Schema.Boolean,
  windows: Schema.optional(Schema.Array(ComputerUseWindowInfo)),
});
export type ComputerUseAppInfo = typeof ComputerUseAppInfo.Type;

export const ComputerUseLegendEntry = Schema.Struct({
  tag: Schema.String,
  selector: Schema.String,
  role: Schema.String,
  name: Schema.optional(Schema.String),
  bounds: ComputerUseRect,
});
export type ComputerUseLegendEntry = typeof ComputerUseLegendEntry.Type;

export const ComputerUseStatusInput = Schema.Struct({
  appName: Schema.optional(
    TrimmedNonEmptyString.annotate({
      description:
        "Filter to applications whose name matches (case-insensitive substring) and include their windows.",
    }),
  ),
  pid: Schema.optional(
    Schema.Int.annotate({
      description: "Filter to one application by PID and include its windows.",
    }),
  ),
  includeWindows: Schema.optional(
    Schema.Boolean.annotate({
      description:
        "Include top-level windows for every returned app. Defaults to true when filtering by appName or pid, or for the foreground app.",
    }),
  ),
});
export type ComputerUseStatusInput = typeof ComputerUseStatusInput.Type;

export const ComputerUseStatusResult = Schema.Struct({
  platform: Schema.String,
  foregroundApp: Schema.NullOr(Schema.String),
  apps: Schema.Array(ComputerUseAppInfo),
});
export type ComputerUseStatusResult = typeof ComputerUseStatusResult.Type;

export const ComputerUseSnapshotInput = Schema.Struct({
  appName: Schema.optional(
    TrimmedNonEmptyString.annotate({
      description:
        "Target application name. When provided, captures that app's active window (or selector match) and/or dumps its accessibility tree.",
    }),
  ),
  pid: Schema.optional(
    Schema.Int.annotate({
      description: "Target application PID (alternative to appName).",
    }),
  ),
  region: Schema.optional(
    ComputerUseRect.annotate({
      description:
        "Explicit capture rectangle `{ x, y, width, height }` in desktop logical coordinates.",
    }),
  ),
  annotate: Schema.optional(
    Schema.Array(TrimmedNonEmptyString).annotate({
      description:
        "Accessibility CSS-like selectors (scoped to the targeted app, e.g. `button`, `text_field`, `link`) to draw labeled bounding boxes on the screenshot.",
    }),
  ),
  includeTree: Schema.optional(
    Schema.Boolean.annotate({
      description:
        "Include an indented accessibility tree dump of the targeted app (or foreground app when no app is named). Defaults to false.",
    }),
  ),
  maxDepth: Schema.optional(
    Schema.Int.check(Schema.isGreaterThanOrEqualTo(0), Schema.isLessThanOrEqualTo(12)).annotate({
      description: "Maximum accessibility tree depth when `includeTree` is true. Defaults to 4.",
    }),
  ),
  maxWidth: Schema.optional(
    Schema.Int.check(Schema.isGreaterThanOrEqualTo(320), Schema.isLessThanOrEqualTo(3840)).annotate(
      {
        description:
          "Resize the returned PNG width down to at most this many pixels while preserving aspect ratio. Defaults to 1440.",
      },
    ),
  ),
});
export type ComputerUseSnapshotInput = typeof ComputerUseSnapshotInput.Type;

export const ComputerUseScreenshotPayload = Schema.Struct({
  data: Schema.String,
  mimeType: Schema.Literal("image/png"),
  width: Schema.Int,
  height: Schema.Int,
});
export type ComputerUseScreenshotPayload = typeof ComputerUseScreenshotPayload.Type;

export const ComputerUseSnapshotResult = Schema.Struct({
  screenshot: ComputerUseScreenshotPayload,
  scale: Schema.Finite,
  originX: Schema.Finite,
  originY: Schema.Finite,
  logicalWidth: Schema.Finite,
  logicalHeight: Schema.Finite,
  appName: Schema.optional(Schema.String),
  pid: Schema.optional(Schema.NullOr(Schema.Int)),
  legend: Schema.optional(Schema.Array(ComputerUseLegendEntry)),
  tree: Schema.optional(Schema.String),
  treeTruncated: Schema.optional(Schema.Boolean),
});
export type ComputerUseSnapshotResult = typeof ComputerUseSnapshotResult.Type;

export const ComputerUseActAction = Schema.Literals([
  "launch_app",
  "activate_window",
  "minimize_window",
  "restore_window",
  "close_window",
  "press",
  "focus",
  "toggle",
  "expand",
  "collapse",
  "select",
  "show_menu",
  "set_value",
  "type_text",
]);
export type ComputerUseActAction = typeof ComputerUseActAction.Type;

export const ComputerUseActInput = Schema.Struct({
  action: ComputerUseActAction.annotate({
    description:
      "Semantic accessibility or window action. Prefer `computer_act` over raw coordinates when a target element is in the accessibility tree.",
  }),
  appName: Schema.optional(
    TrimmedNonEmptyString.annotate({
      description: "Target application name (e.g. `Safari`, `Finder`, `System Settings`).",
    }),
  ),
  pid: Schema.optional(
    Schema.Int.annotate({
      description: "Target application PID (alternative to appName).",
    }),
  ),
  selector: Schema.optional(
    TrimmedNonEmptyString.annotate({
      description:
        "xa11y CSS-like selector inside the app (e.g. `button[name='OK']`, `text_field`). Required for element actions; optional for window actions (defaults to the app's first window).",
    }),
  ),
  nth: Schema.optional(
    Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)).annotate({
      description: "1-based match index when selector matches multiple elements.",
    }),
  ),
  value: Schema.optional(
    Schema.String.annotate({
      description: "Text payload for `set_value` or `type_text`.",
    }),
  ),
  timeoutMs: Schema.optional(
    Schema.Int.check(Schema.isGreaterThanOrEqualTo(0), Schema.isLessThanOrEqualTo(30_000)).annotate(
      {
        description: "How long to wait for the app/element to appear, in ms. Defaults to 3000.",
      },
    ),
  ),
});
export type ComputerUseActInput = typeof ComputerUseActInput.Type;

export const ComputerUseActResult = Schema.Struct({
  ok: Schema.Literal(true),
  action: ComputerUseActAction,
  appName: Schema.optional(Schema.String),
  pid: Schema.optional(Schema.NullOr(Schema.Int)),
  selector: Schema.optional(Schema.String),
});
export type ComputerUseActResult = typeof ComputerUseActResult.Type;

export const ComputerUseInputAction = Schema.Literals([
  "click",
  "double_click",
  "right_click",
  "move",
  "drag",
  "scroll",
  "press_key",
  "chord",
  "type_text",
]);
export type ComputerUseInputAction = typeof ComputerUseInputAction.Type;

export const ComputerUseMouseButton = Schema.Literals(["left", "right", "middle"]);
export type ComputerUseMouseButton = typeof ComputerUseMouseButton.Type;

export const ComputerUseModifierKey = Schema.Literals(["Shift", "Ctrl", "Alt", "Meta"]);
export type ComputerUseModifierKey = typeof ComputerUseModifierKey.Type;

export const ComputerUseInputInput = Schema.Struct({
  action: ComputerUseInputAction.annotate({
    description:
      "OS-level mouse or keyboard event. Coordinates `(x, y)` are in desktop logical points (same space as `Element.bounds` and `computer_snapshot` logical dimensions).",
  }),
  x: Schema.optional(
    Schema.Finite.annotate({
      description: "Desktop logical X coordinate for pointer actions.",
    }),
  ),
  y: Schema.optional(
    Schema.Finite.annotate({
      description: "Desktop logical Y coordinate for pointer actions.",
    }),
  ),
  endX: Schema.optional(
    Schema.Finite.annotate({
      description: "Destination desktop logical X coordinate for `drag`.",
    }),
  ),
  endY: Schema.optional(
    Schema.Finite.annotate({
      description: "Destination desktop logical Y coordinate for `drag`.",
    }),
  ),
  dx: Schema.optional(
    Schema.Finite.annotate({
      description: "Horizontal scroll delta for `scroll` (positive scrolls right).",
    }),
  ),
  dy: Schema.optional(
    Schema.Finite.annotate({
      description: "Vertical scroll delta for `scroll` (positive scrolls down).",
    }),
  ),
  button: Schema.optional(
    ComputerUseMouseButton.annotate({
      description: "Mouse button for `click` or `drag`. Defaults to `left`.",
    }),
  ),
  count: Schema.optional(
    Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(3)).annotate({
      description: "Click count for `click`. Defaults to 1.",
    }),
  ),
  durationMs: Schema.optional(
    Schema.Int.check(Schema.isGreaterThanOrEqualTo(10), Schema.isLessThanOrEqualTo(5000)).annotate({
      description: "Drag duration in milliseconds for `drag`. Defaults to 150.",
    }),
  ),
  key: Schema.optional(
    TrimmedNonEmptyString.annotate({
      description:
        "Key for `press_key` or `chord` (e.g. `Enter`, `Escape`, `Tab`, `ArrowDown`, `a`, `c`, `v`).",
    }),
  ),
  modifiers: Schema.optional(
    Schema.Array(ComputerUseModifierKey).annotate({
      description:
        "Modifier keys held during `chord`, `click`, or `drag`: `Shift`, `Ctrl`, `Alt`, `Meta` (Command on macOS).",
    }),
  ),
  text: Schema.optional(
    Schema.String.annotate({
      description: "Literal text typed into the focused control for `type_text`.",
    }),
  ),
});
export type ComputerUseInputInput = typeof ComputerUseInputInput.Type;

export const ComputerUseInputResult = Schema.Struct({
  ok: Schema.Literal(true),
  action: ComputerUseInputAction,
});
export type ComputerUseInputResult = typeof ComputerUseInputResult.Type;

export const ComputerUseErrorReason = Schema.Literals([
  "disabled",
  "permission_denied",
  "not_found",
  "invalid_input",
  "unsupported",
  "operation_failed",
]);
export type ComputerUseErrorReason = typeof ComputerUseErrorReason.Type;

export class ComputerUseError extends Schema.TaggedError<ComputerUseError>()("ComputerUseError", {
  reason: ComputerUseErrorReason,
  operation: Schema.String,
  detail: Schema.optional(Schema.String),
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    if (this.detail) return this.detail;
    switch (this.reason) {
      case "disabled":
        return "Agent computer use is disabled. Enable Settings → Browser → Agent computer use and start a new session.";
      case "permission_denied":
        return "Desktop automation permission was denied. Grant Accessibility and Screen Recording access to T3 Code in System Settings → Privacy & Security.";
      case "not_found":
        return `Computer use target was not found during ${this.operation}.`;
      case "invalid_input":
        return `Invalid input for computer use ${this.operation}.`;
      case "unsupported":
        return `Computer use ${this.operation} is not supported on this host.`;
      case "operation_failed":
        return `Computer use ${this.operation} failed.`;
    }
  }
}
export const isComputerUseError = Schema.is(ComputerUseError);
