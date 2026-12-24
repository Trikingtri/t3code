import {
  type ComputerUseActInput,
  type ComputerUseActResult,
  type ComputerUseAppInfo,
  ComputerUseError,
  type ComputerUseErrorReason,
  type ComputerUseInputInput,
  type ComputerUseInputResult,
  type ComputerUseLegendEntry,
  type ComputerUseSnapshotInput,
  type ComputerUseSnapshotResult,
  type ComputerUseStatusInput,
  type ComputerUseStatusResult,
  type ComputerUseWindowInfo,
  isComputerUseError,
} from "@t3tools/contracts/computerUse";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { captureMacScreen } from "./macScreenCapture.ts";

type Xa11yModule = typeof import("@crowecawcaw/xa11y");
type Xa11yApp = import("@crowecawcaw/xa11y").App;
type Xa11yElement = import("@crowecawcaw/xa11y").Element;

const DEFAULT_SNAPSHOT_MAX_WIDTH = 1440;
const DEFAULT_TREE_MAX_DEPTH = 4;
const MAX_TREE_CHARS = 16_000;
const DEFAULT_ACT_TIMEOUT_MS = 3_000;
const GUARD_TIMEOUT_MS = 500;
const CAPTURE_TIMEOUT_MS = 15_000;
const MAX_ANNOTATIONS = 100;
/** The Okabe-Ito colours xa11y draws with, one per selector. */
const ANNOTATION_COLORS = [
  "#e69f00",
  "#56b4e9",
  "#009e73",
  "#f0e442",
  "#0072b2",
  "#d55e00",
  "#cc79a7",
] as const;

interface ProtectedAppRule {
  readonly pattern: RegExp;
  readonly reason: string;
}

/** Windows whose pixels are secret, so they stay out of every screenshot. */
const SECRET_APP_RULES: ReadonlyArray<ProtectedAppRule> = [
  {
    pattern:
      /(?:1password|onepassword|bitwarden|keychain\s*access|com\.apple\.keychainaccess|securityagent|keepass|dashlane|lastpass|proton\s*pass|gnome-keyring|kwallet|seahorse)/i,
    reason: "Password managers and system keychains are always protected.",
  },
  {
    pattern:
      /(?:windows\s+security|loginwindow|screensaverengine|lockapp|consent\.exe|credentialuibroker|polkit|pkexec|gcr-prompter|gnome-screensaver)/i,
    reason: "System security prompts and lock screens cannot be controlled by agents.",
  },
];

const PROTECTED_APP_RULES: ReadonlyArray<ProtectedAppRule> = [
  {
    pattern: /(?:com\.t3tools\.t3code|\bt3[\s-]?code\b|\bapp\.t3\.codes\b)/i,
    reason: "T3 Code cannot inspect or control its own window (prevents self-approval loops).",
  },
  ...SECRET_APP_RULES,
];

function matchingRuleReason(
  rules: ReadonlyArray<ProtectedAppRule>,
  appName?: string | null,
  windowTitle?: string | null,
): string | undefined {
  for (const rule of rules) {
    if (
      (appName && rule.pattern.test(appName)) ||
      (windowTitle && rule.pattern.test(windowTitle))
    ) {
      return rule.reason;
    }
  }
  return undefined;
}

export function protectedTargetReason(
  appName?: string | null,
  windowTitle?: string | null,
): string | undefined {
  return matchingRuleReason(PROTECTED_APP_RULES, appName, windowTitle);
}

/**
 * The secret window a capture would include, or undefined. `capture` null is the whole desktop.
 * Stacking order is unknown, so a covered window counts, as does one that reports no bounds.
 */
export function secretWindowInCapture(
  windows: ReadonlyArray<{
    readonly appName: string;
    readonly title: string | null;
    readonly minimized: boolean | null;
    readonly bounds: ScreenRect | null;
  }>,
  capture: ScreenRect | null,
): { readonly appName: string; readonly reason: string } | undefined {
  for (const { appName, title, minimized, bounds } of windows) {
    const reason = matchingRuleReason(SECRET_APP_RULES, appName, title);
    if (reason === undefined || minimized === true) continue;
    if (capture === null || bounds === null || rectsOverlap(bounds, capture)) {
      return { appName, reason };
    }
  }
  return undefined;
}

export function validateLaunchAppName(appName: string): string | undefined {
  const trimmed = appName.trim();
  if (trimmed.length === 0) return "launch_app requires a non-empty appName.";
  if (
    trimmed.startsWith("-") ||
    trimmed.includes("/") ||
    trimmed.includes("\\") ||
    trimmed.includes("\0") ||
    /\.(?:app|exe|sh|command|bat|cmd|ps1)$/i.test(trimmed)
  ) {
    return "launch_app only accepts an installed application name, not a file path or flag.";
  }
  return protectedTargetReason(trimmed);
}

function assertNotProtectedTarget(
  operation: string,
  appName?: string | null,
  windowTitle?: string | null,
): Effect.Effect<void, ComputerUseError> {
  const reason = protectedTargetReason(appName, windowTitle);
  if (reason !== undefined) {
    return Effect.fail(
      new ComputerUseError({
        reason: "permission_denied",
        operation,
        detail: reason,
      }),
    );
  }
  return Effect.void;
}

interface ScreenRect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

function rectsOverlap(a: ScreenRect, b: ScreenRect): boolean {
  return a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;
}

function roundOut(rect: ScreenRect): ScreenRect {
  const x = Math.floor(rect.x);
  const y = Math.floor(rect.y);
  return {
    x,
    y,
    width: Math.ceil(rect.x + rect.width) - x,
    height: Math.ceil(rect.y + rect.height) - y,
  };
}

function pointInBounds(x: number, y: number, bounds: ScreenRect): boolean {
  return (
    x >= bounds.x && x <= bounds.x + bounds.width && y >= bounds.y && y <= bounds.y + bounds.height
  );
}

export class ComputerUseService extends Context.Service<
  ComputerUseService,
  {
    readonly status: (
      input?: ComputerUseStatusInput,
    ) => Effect.Effect<ComputerUseStatusResult, ComputerUseError>;
    readonly snapshot: (
      input?: ComputerUseSnapshotInput,
    ) => Effect.Effect<ComputerUseSnapshotResult, ComputerUseError>;
    readonly act: (
      input: ComputerUseActInput,
    ) => Effect.Effect<ComputerUseActResult, ComputerUseError>;
    readonly input: (
      input: ComputerUseInputInput,
    ) => Effect.Effect<ComputerUseInputResult, ComputerUseError>;
  }
>()("t3/computerUse/ComputerUseService") {}

function classifyXa11yError(cause: unknown): ComputerUseErrorReason {
  const name = cause instanceof Error ? cause.name : "";
  if (name === "PermissionDeniedError" || name === "AccessibilityNotEnabledError") {
    return "permission_denied";
  }
  if (name === "SelectorNotMatchedError" || name === "TimeoutError") {
    return "not_found";
  }
  if (name === "InvalidSelectorError" || name === "InvalidActionDataError") {
    return "invalid_input";
  }
  if (name === "ActionNotSupportedError" || name === "PlatformError") {
    return "unsupported";
  }
  return "operation_failed";
}

function mapXa11yError(operation: string, cause: unknown): ComputerUseError {
  if (isComputerUseError(cause)) return cause;
  return new ComputerUseError({
    reason: classifyXa11yError(cause),
    operation,
    cause,
  });
}

function loadXa11y(operation: string): Effect.Effect<Xa11yModule, ComputerUseError> {
  return Effect.tryPromise({
    try: async () => {
      const imported = await import("@crowecawcaw/xa11y");
      const resolved = (imported as unknown as { readonly default?: Xa11yModule }).default;
      return resolved ?? imported;
    },
    catch: (cause) =>
      new ComputerUseError({
        reason: "unsupported",
        operation,
        cause,
      }),
  });
}

function toWindowInfo(win: Xa11yElement): ComputerUseWindowInfo {
  const bounds = win.bounds;
  return {
    title: win.name,
    role: win.role,
    active: win.active,
    minimized: win.minimized,
    fullscreen: win.fullscreen,
    bounds: bounds
      ? {
          x: bounds.x,
          y: bounds.y,
          width: bounds.width,
          height: bounds.height,
        }
      : null,
  };
}

async function resolveTargetApp(
  xa11y: Xa11yModule,
  target: { readonly appName?: string | undefined; readonly pid?: number | undefined },
  timeoutMs: number,
): Promise<Xa11yApp> {
  if (target.pid !== undefined) {
    return xa11y.App.byPid(target.pid, { timeout: timeoutMs });
  }
  if (target.appName !== undefined) {
    try {
      return await xa11y.App.byName(target.appName, { timeout: timeoutMs });
    } catch {
      const lower = target.appName.toLowerCase();
      const apps = await xa11y.App.list();
      const match =
        apps.find((app) => app.name.toLowerCase() === lower) ??
        apps.find((app) => app.name.toLowerCase().includes(lower));
      if (match) return match;
      throw new ComputerUseError({
        reason: "not_found",
        operation: "resolve_app",
        detail: `Application "${target.appName}" was not found among running desktop apps.`,
      });
    }
  }
  return xa11y.App.foreground({ timeout: timeoutMs });
}

function pickPrimaryWindow(windows: ReadonlyArray<Xa11yElement>): Xa11yElement | undefined {
  return windows.find((win) => win.active) ?? windows[0];
}

function truncateTreeDump(dump: string): { readonly tree: string; readonly truncated: boolean } {
  if (dump.length <= MAX_TREE_CHARS) {
    return { tree: dump, truncated: false };
  }
  return {
    tree: `${dump.slice(0, MAX_TREE_CHARS)}\n... [truncated after ${MAX_TREE_CHARS} characters]`,
    truncated: true,
  };
}

function requirePoint(
  operation: string,
  x: number | undefined,
  y: number | undefined,
): Effect.Effect<readonly [number, number], ComputerUseError> {
  if (x === undefined || y === undefined) {
    return Effect.fail(
      new ComputerUseError({
        reason: "invalid_input",
        operation,
        detail: `${operation} requires both x and y desktop coordinates.`,
      }),
    );
  }
  return Effect.succeed([x, y] as const);
}

/** Tags and selectors match xa11y's own legend: `A1`, `A2` for the first selector, then `B1`. */
async function resolveAnnotations(app: Xa11yApp, selectors: ReadonlyArray<string>) {
  const annotations: Array<ComputerUseLegendEntry & { readonly color: string }> = [];
  for (const [group, selector] of selectors.entries()) {
    if (selector.replace(/"[^"]*"|'[^']*'/g, "").includes(",")) {
      throw new ComputerUseError({
        reason: "invalid_input",
        operation: "snapshot.annotate",
        detail: `Pass each annotate selector as its own list entry instead of "${selector}".`,
      });
    }
    const isSingle = /:nth\(\s*(\d+)\s*\)$/.exec(selector);
    const letter = String.fromCharCode(65 + (group % 26)).repeat(Math.floor(group / 26) + 1);
    const elements = await app.locator(selector).elements();
    for (const [index, element] of elements.entries()) {
      if (annotations.length >= MAX_ANNOTATIONS) return annotations;
      const { bounds, name, role } = element;
      if (!bounds || bounds.width <= 0 || bounds.height <= 0) continue;
      annotations.push({
        tag: `${letter}${isSingle?.[1] ?? index + 1}`,
        selector: isSingle ? selector : `${selector}:nth(${index + 1})`,
        role,
        ...(name ? { name } : {}),
        bounds: { x: bounds.x, y: bounds.y, width: bounds.width, height: bounds.height },
        color: ANNOTATION_COLORS[group % ANNOTATION_COLORS.length]!,
      });
    }
  }
  return annotations;
}

const make = Effect.gen(function* () {
  const platform = yield* HostProcess.Platform;
  const captureContext = yield* Effect.context<
    ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem | Path.Path
  >();
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;

  const launchApp = Effect.fn("ComputerUseService.launchApp")(function* (
    appName: string,
  ): Effect.fn.Return<void, ComputerUseError> {
    const invalidReason = validateLaunchAppName(appName);
    if (invalidReason !== undefined) {
      return yield* new ComputerUseError({
        reason:
          protectedTargetReason(appName) !== undefined ? "permission_denied" : "invalid_input",
        operation: "launch_app",
        detail: invalidReason,
      });
    }
    if (platform === "darwin") {
      const exitCode = yield* spawner.exitCode(ChildProcess.make("open", ["-a", appName])).pipe(
        Effect.mapError(
          (cause) =>
            new ComputerUseError({
              reason: "operation_failed",
              operation: "launch_app",
              cause,
            }),
        ),
      );
      if (exitCode !== 0) {
        return yield* new ComputerUseError({
          reason: "not_found",
          operation: "launch_app",
          detail: `Could not launch application "${appName}".`,
        });
      }
      return;
    }
    return yield* new ComputerUseError({
      reason: "unsupported",
      operation: "launch_app",
      detail: `Launching desktop apps by name is not supported on ${platform}.`,
    });
  });

  const status = Effect.fn("ComputerUseService.status")(function* (
    input: ComputerUseStatusInput = {},
  ): Effect.fn.Return<ComputerUseStatusResult, ComputerUseError> {
    const xa11y = yield* loadXa11y("status");
    const apps = yield* Effect.tryPromise({
      try: () => xa11y.App.list(),
      catch: (cause) => mapXa11yError("status", cause),
    });

    const lowerQuery = input.appName?.toLowerCase();
    const filtered = apps.filter((app) => {
      if (input.pid !== undefined && app.pid !== input.pid) return false;
      if (lowerQuery !== undefined && !app.name.toLowerCase().includes(lowerQuery)) return false;
      return true;
    });

    const isFiltered = input.appName !== undefined || input.pid !== undefined;
    const foreground = apps.find((app) => app.isForeground)?.name ?? null;

    const results: Array<ComputerUseAppInfo> = [];
    for (const app of filtered) {
      const isProtected = protectedTargetReason(app.name) !== undefined;
      const shouldIncludeWindows =
        !isProtected &&
        (input.includeWindows === true ||
          (input.includeWindows === undefined && (isFiltered || app.isForeground)));
      if (!shouldIncludeWindows) {
        results.push({
          name: app.name,
          pid: app.pid,
          isForeground: app.isForeground,
        });
        continue;
      }
      const windows = yield* Effect.tryPromise({
        try: () => app.windows(),
        catch: (cause) => mapXa11yError("status.windows", cause),
      }).pipe(Effect.orElseSucceed((): ReadonlyArray<Xa11yElement> => []));
      results.push({
        name: app.name,
        pid: app.pid,
        isForeground: app.isForeground,
        windows: windows
          .filter((win) => protectedTargetReason(undefined, win.name) === undefined)
          .map(toWindowInfo),
      });
    }

    return {
      platform,
      foregroundApp: foreground,
      apps: results,
    };
  });

  /** Fails when a password manager or security prompt is in view, or when that is unknown. */
  const assertNoSecretWindowInCapture = Effect.fn(
    "ComputerUseService.assertNoSecretWindowInCapture",
  )(function* (
    xa11y: Xa11yModule,
    capture: ScreenRect | null,
  ): Effect.fn.Return<void, ComputerUseError> {
    const apps = yield* Effect.tryPromise({
      try: () => xa11y.App.list(),
      catch: (cause) => mapXa11yError("snapshot.apps", cause),
    });
    const windows = yield* Effect.forEach(
      apps,
      (app) =>
        Effect.tryPromise({
          try: () => app.windows(),
          catch: (cause) => mapXa11yError("snapshot.windows", cause),
        }).pipe(
          Effect.map((elements) =>
            elements.map((win) => ({
              appName: app.name,
              title: win.name,
              minimized: win.minimized,
              bounds: win.bounds,
            })),
          ),
          // An unreadable app still counts as one window, which only a secret app's name blocks.
          Effect.orElseSucceed(() => [
            { appName: app.name, title: null, minimized: null, bounds: null },
          ]),
        ),
      { concurrency: "unbounded" },
    );
    const secret = secretWindowInCapture(windows.flat(), capture);
    if (secret !== undefined) {
      return yield* new ComputerUseError({
        reason: "permission_denied",
        operation: "snapshot",
        detail: `${secret.reason} The captured area includes a window from ${secret.appName}; ask the user to close or minimize it.`,
      });
    }
  });

  interface CaptureInput {
    readonly xa11y: Xa11yModule;
    readonly input: ComputerUseSnapshotInput;
    readonly targetApp: Xa11yApp | undefined;
    readonly captureElement: Xa11yElement | undefined;
    /** Null is the whole desktop. */
    readonly capture: ScreenRect | null;
  }

  // A capture can hang without an error, which would leave the agent waiting forever.
  const failSlowCapture = Effect.timeoutOrElse({
    duration: CAPTURE_TIMEOUT_MS,
    orElse: () =>
      Effect.fail(
        new ComputerUseError({
          reason: "operation_failed",
          operation: "snapshot.capture",
          detail:
            "The screen capture did not finish. Try once more, then ask the user to check that T3 Code has Screen Recording permission or to restart the computer.",
        }),
      ),
  });

  const captureMac = Effect.fn("ComputerUseService.captureMac")(function* ({
    xa11y,
    input,
    targetApp,
    captureElement,
    capture: requested,
  }: CaptureInput) {
    const capture = requested && roundOut(requested);
    if (captureElement && !capture) {
      return yield* new ComputerUseError({
        reason: "not_found",
        operation: "snapshot.capture",
        detail: "The app's window does not report where it is on screen.",
      });
    }
    const annotations =
      targetApp && input.annotate
        ? yield* Effect.tryPromise({
            try: () => resolveAnnotations(targetApp, input.annotate ?? []),
            catch: (cause) => mapXa11yError("snapshot.annotate", cause),
          })
        : [];
    yield* assertNoSecretWindowInCapture(xa11y, capture);
    const shot = yield* captureMacScreen({
      capture,
      boxes: annotations.map(({ tag, bounds, color }) => ({ tag, bounds, color })),
      maxWidth: input.maxWidth ?? DEFAULT_SNAPSHOT_MAX_WIDTH,
    }).pipe(
      Effect.provideContext(captureContext),
      Effect.mapError((cause) =>
        isComputerUseError(cause)
          ? cause
          : new ComputerUseError({
              reason: "operation_failed",
              operation: "snapshot.capture",
              cause,
            }),
      ),
      failSlowCapture,
    );
    return {
      ...shot,
      legend: annotations
        .filter(({ tag }) => shot.drawnTags.includes(tag))
        .map(({ color: _, ...entry }): ComputerUseLegendEntry => entry),
    };
  });

  const captureXa11y = Effect.fn("ComputerUseService.captureXa11y")(function* ({
    xa11y,
    input,
    targetApp,
    captureElement,
    capture,
  }: CaptureInput) {
    yield* assertNoSecretWindowInCapture(xa11y, capture);

    const annotateLocators =
      targetApp && input.annotate && input.annotate.length > 0
        ? input.annotate.map((selector) => targetApp.locator(selector))
        : undefined;

    const rawShot = yield* Effect.tryPromise({
      try: () =>
        xa11y.screenshot({
          ...(input.region
            ? { region: input.region }
            : captureElement
              ? { element: captureElement }
              : {}),
          ...(annotateLocators ? { annotate: annotateLocators } : {}),
        }),
      catch: (cause) => mapXa11yError("snapshot.capture", cause),
    }).pipe(failSlowCapture);

    const maxWidth = input.maxWidth ?? DEFAULT_SNAPSHOT_MAX_WIDTH;
    const scale = rawShot.scale > 0 ? rawShot.scale : 1;
    const finalShot =
      rawShot.width > maxWidth
        ? rawShot.resize(
            maxWidth,
            Math.max(1, Math.round((rawShot.height * maxWidth) / rawShot.width)),
          )
        : rawShot;

    const png = yield* Effect.try({
      try: () => finalShot.toPng(),
      catch: (cause) => mapXa11yError("snapshot.encode", cause),
    });

    return {
      png,
      width: finalShot.width,
      height: finalShot.height,
      scale,
      originX: capture?.x ?? 0,
      originY: capture?.y ?? 0,
      logicalWidth: capture?.width ?? Math.round(rawShot.width / scale),
      logicalHeight: capture?.height ?? Math.round(rawShot.height / scale),
      legend: rawShot.legend.map(
        ({
          tag,
          selector,
          role,
          name,
          bounds: { x, y, width, height },
        }): ComputerUseLegendEntry => ({
          tag,
          selector,
          role,
          ...(name !== undefined ? { name } : {}),
          bounds: { x, y, width, height },
        }),
      ),
    };
  });

  const snapshot = Effect.fn("ComputerUseService.snapshot")(function* (
    input: ComputerUseSnapshotInput = {},
  ): Effect.fn.Return<ComputerUseSnapshotResult, ComputerUseError> {
    if (input.appName !== undefined) {
      yield* assertNotProtectedTarget("snapshot", input.appName);
    }
    const xa11y = yield* loadXa11y("snapshot");
    const hasAppTarget = input.appName !== undefined || input.pid !== undefined;
    const needsApp =
      hasAppTarget ||
      input.includeTree === true ||
      (input.annotate !== undefined && input.annotate.length > 0);

    const targetApp = needsApp
      ? yield* Effect.tryPromise({
          try: () => resolveTargetApp(xa11y, input, 1_500),
          catch: (cause) => mapXa11yError("snapshot", cause),
        })
      : undefined;

    if (targetApp) {
      yield* assertNotProtectedTarget("snapshot", targetApp.name);
    }

    let captureElement: Xa11yElement | undefined;
    if (hasAppTarget && targetApp && !input.region) {
      const windows = yield* Effect.tryPromise({
        try: () => targetApp.windows(),
        catch: (cause) => mapXa11yError("snapshot.windows", cause),
      }).pipe(Effect.orElseSucceed((): ReadonlyArray<Xa11yElement> => []));
      captureElement = pickPrimaryWindow(windows);
      yield* assertNotProtectedTarget("snapshot", targetApp.name, captureElement?.name);
    }

    // A region, or an app without a window, captures whatever is on screen there.
    if (!captureElement) {
      const foreground = yield* Effect.tryPromise({
        try: () => xa11y.App.foreground({ timeout: GUARD_TIMEOUT_MS }),
        catch: (cause) => mapXa11yError("snapshot.foreground", cause),
      }).pipe(Effect.orElseSucceed(() => undefined));
      if (foreground) {
        const fgWindows = yield* Effect.tryPromise({
          try: () => foreground.windows(),
          catch: (cause) => mapXa11yError("snapshot.foreground_windows", cause),
        }).pipe(Effect.orElseSucceed((): ReadonlyArray<Xa11yElement> => []));
        yield* assertNotProtectedTarget(
          "snapshot",
          foreground.name,
          pickPrimaryWindow(fgWindows)?.name,
        );
      }
    }

    const capture = input.region ?? captureElement?.bounds ?? null;
    const captureInput = { xa11y, input, targetApp, captureElement, capture };
    const shot = yield* platform === "darwin"
      ? captureMac(captureInput)
      : captureXa11y(captureInput);

    let tree: string | undefined;
    let treeTruncated: boolean | undefined;
    if (input.includeTree === true && targetApp) {
      const dump = yield* Effect.tryPromise({
        try: () => targetApp.dump(input.maxDepth ?? DEFAULT_TREE_MAX_DEPTH),
        catch: (cause) => mapXa11yError("snapshot.tree", cause),
      });
      const bounded = truncateTreeDump(dump);
      tree = bounded.tree;
      treeTruncated = bounded.truncated;
    }

    return {
      screenshot: {
        data: shot.png.toString("base64"),
        mimeType: "image/png",
        width: shot.width,
        height: shot.height,
      },
      scale: shot.scale,
      originX: shot.originX,
      originY: shot.originY,
      logicalWidth: shot.logicalWidth,
      logicalHeight: shot.logicalHeight,
      ...(targetApp ? { appName: targetApp.name, pid: targetApp.pid } : {}),
      ...(shot.legend.length > 0 ? { legend: shot.legend } : {}),
      ...(tree !== undefined ? { tree, treeTruncated } : {}),
    };
  });

  const act = Effect.fn("ComputerUseService.act")(function* (
    input: ComputerUseActInput,
  ): Effect.fn.Return<ComputerUseActResult, ComputerUseError> {
    if (input.action === "launch_app") {
      if (!input.appName) {
        return yield* new ComputerUseError({
          reason: "invalid_input",
          operation: "launch_app",
          detail: "launch_app requires appName.",
        });
      }
      yield* launchApp(input.appName);
      return { ok: true, action: input.action, appName: input.appName };
    }

    if (input.appName !== undefined) {
      yield* assertNotProtectedTarget(`act.${input.action}`, input.appName);
    }

    const xa11y = yield* loadXa11y(`act.${input.action}`);
    const timeoutMs = input.timeoutMs ?? DEFAULT_ACT_TIMEOUT_MS;
    const app = yield* Effect.tryPromise({
      try: () => resolveTargetApp(xa11y, input, timeoutMs),
      catch: (cause) => mapXa11yError(`act.${input.action}`, cause),
    });
    yield* assertNotProtectedTarget(`act.${input.action}`, app.name);
    const activeWindows = yield* Effect.tryPromise({
      try: () => app.windows(),
      catch: (cause) => mapXa11yError(`act.${input.action}`, cause),
    }).pipe(Effect.orElseSucceed((): ReadonlyArray<Xa11yElement> => []));
    yield* assertNotProtectedTarget(
      `act.${input.action}`,
      app.name,
      pickPrimaryWindow(activeWindows)?.name,
    );

    const isWindowAction =
      input.action === "activate_window" ||
      input.action === "minimize_window" ||
      input.action === "restore_window" ||
      input.action === "close_window";

    if (isWindowAction && !input.selector) {
      const windows = yield* Effect.tryPromise({
        try: () => app.windows(),
        catch: (cause) => mapXa11yError(`act.${input.action}`, cause),
      });
      const win = pickPrimaryWindow(windows);
      if (!win) {
        return yield* new ComputerUseError({
          reason: "not_found",
          operation: `act.${input.action}`,
          detail: `Application "${app.name}" has no accessible windows.`,
        });
      }
      yield* assertNotProtectedTarget(`act.${input.action}`, app.name, win.name);
      yield* Effect.tryPromise({
        try: async () => {
          switch (input.action) {
            case "activate_window":
              await win.activate();
              break;
            case "minimize_window":
              await win.minimize();
              break;
            case "restore_window":
              await win.restore();
              break;
            case "close_window":
              await win.close();
              break;
          }
        },
        catch: (cause) => mapXa11yError(`act.${input.action}`, cause),
      });
      return {
        ok: true,
        action: input.action,
        appName: app.name,
        pid: app.pid,
      };
    }

    if (!input.selector) {
      return yield* new ComputerUseError({
        reason: "invalid_input",
        operation: `act.${input.action}`,
        detail: `${input.action} requires a selector.`,
      });
    }

    if (
      (input.action === "set_value" || input.action === "type_text") &&
      input.value === undefined
    ) {
      return yield* new ComputerUseError({
        reason: "invalid_input",
        operation: `act.${input.action}`,
        detail: `${input.action} requires value.`,
      });
    }

    const baseLocator = app.locator(input.selector);
    const targetLocator = input.nth !== undefined ? baseLocator.nth(input.nth) : baseLocator;
    const textValue = input.value ?? "";

    yield* Effect.tryPromise({
      try: async () => {
        switch (input.action) {
          case "activate_window":
            await targetLocator.activate();
            break;
          case "minimize_window":
            await targetLocator.minimize();
            break;
          case "restore_window":
            await targetLocator.restore();
            break;
          case "close_window":
            await targetLocator.close();
            break;
          case "press":
            await targetLocator.press();
            break;
          case "focus":
            await targetLocator.focus();
            break;
          case "toggle":
            await targetLocator.toggle();
            break;
          case "expand":
            await targetLocator.expand();
            break;
          case "collapse":
            await targetLocator.collapse();
            break;
          case "select":
            await targetLocator.select();
            break;
          case "show_menu":
            await targetLocator.showMenu();
            break;
          case "set_value":
            await targetLocator.setValue(textValue);
            break;
          case "type_text":
            await targetLocator.typeText(textValue);
            break;
        }
      },
      catch: (cause) => mapXa11yError(`act.${input.action}`, cause),
    });

    return {
      ok: true,
      action: input.action,
      appName: app.name,
      pid: app.pid,
      selector: input.selector,
    };
  });

  const guardInputTarget = Effect.fn("ComputerUseService.guardInputTarget")(function* (
    xa11y: Xa11yModule,
    params: ComputerUseInputInput,
  ): Effect.fn.Return<void, ComputerUseError> {
    const operation = `input.${params.action}`;
    const isKeyboard =
      params.action === "press_key" || params.action === "chord" || params.action === "type_text";

    if (isKeyboard) {
      const foreground = yield* Effect.tryPromise({
        try: () => xa11y.App.foreground({ timeout: GUARD_TIMEOUT_MS }),
        catch: (cause) => mapXa11yError(operation, cause),
      }).pipe(Effect.orElseSucceed(() => undefined));
      if (foreground) {
        const fgWindows = yield* Effect.tryPromise({
          try: () => foreground.windows(),
          catch: (cause) => mapXa11yError(operation, cause),
        }).pipe(Effect.orElseSucceed((): ReadonlyArray<Xa11yElement> => []));
        yield* assertNotProtectedTarget(
          operation,
          foreground.name,
          pickPrimaryWindow(fgWindows)?.name,
        );
      }
      return;
    }

    const points: Array<readonly [number, number]> = [];
    if (params.x !== undefined && params.y !== undefined) {
      points.push([params.x, params.y]);
    }
    if (params.endX !== undefined && params.endY !== undefined) {
      points.push([params.endX, params.endY]);
    }
    if (points.length === 0) return;

    const apps = yield* Effect.tryPromise({
      try: () => xa11y.App.list(),
      catch: (cause) => mapXa11yError(operation, cause),
    }).pipe(Effect.orElseSucceed((): ReadonlyArray<Xa11yApp> => []));

    for (const app of apps) {
      const appProtected = protectedTargetReason(app.name);
      if (!appProtected && !app.isForeground) continue;
      const windows = yield* Effect.tryPromise({
        try: () => app.windows(),
        catch: (cause) => mapXa11yError(operation, cause),
      }).pipe(Effect.orElseSucceed((): ReadonlyArray<Xa11yElement> => []));
      if (appProtected !== undefined && app.isForeground && windows.length === 0) {
        return yield* new ComputerUseError({
          reason: "permission_denied",
          operation,
          detail: appProtected,
        });
      }
      for (const win of windows) {
        if (win.minimized || !win.bounds) continue;
        const reason = appProtected ?? protectedTargetReason(undefined, win.name);
        if (reason === undefined) continue;
        if (points.some(([px, py]) => pointInBounds(px, py, win.bounds!))) {
          return yield* new ComputerUseError({
            reason: "permission_denied",
            operation,
            detail: reason,
          });
        }
      }
    }
  });

  const input = Effect.fn("ComputerUseService.input")(function* (
    params: ComputerUseInputInput,
  ): Effect.fn.Return<ComputerUseInputResult, ComputerUseError> {
    const xa11y = yield* loadXa11y(`input.${params.action}`);
    yield* guardInputTarget(xa11y, params);
    const sim = yield* Effect.try({
      try: () => xa11y.inputSim(),
      catch: (cause) => mapXa11yError(`input.${params.action}`, cause),
    });

    switch (params.action) {
      case "click": {
        const [x, y] = yield* requirePoint("click", params.x, params.y);
        yield* Effect.tryPromise({
          try: () =>
            sim.click([x, y], {
              ...(params.button ? { button: params.button } : {}),
              ...(params.count ? { count: params.count } : {}),
              ...(params.modifiers ? { held: [...params.modifiers] } : {}),
            }),
          catch: (cause) => mapXa11yError("input.click", cause),
        });
        break;
      }
      case "double_click": {
        const [x, y] = yield* requirePoint("double_click", params.x, params.y);
        yield* Effect.tryPromise({
          try: () => sim.doubleClick([x, y]),
          catch: (cause) => mapXa11yError("input.double_click", cause),
        });
        break;
      }
      case "right_click": {
        const [x, y] = yield* requirePoint("right_click", params.x, params.y);
        yield* Effect.tryPromise({
          try: () => sim.rightClick([x, y]),
          catch: (cause) => mapXa11yError("input.right_click", cause),
        });
        break;
      }
      case "move": {
        const [x, y] = yield* requirePoint("move", params.x, params.y);
        yield* Effect.tryPromise({
          try: () => sim.moveTo([x, y]),
          catch: (cause) => mapXa11yError("input.move", cause),
        });
        break;
      }
      case "drag": {
        const [x, y] = yield* requirePoint("drag", params.x, params.y);
        const [endX, endY] = yield* requirePoint("drag destination", params.endX, params.endY);
        yield* Effect.tryPromise({
          try: () =>
            sim.drag([x, y], [endX, endY], {
              ...(params.button ? { button: params.button } : {}),
              ...(params.modifiers ? { held: [...params.modifiers] } : {}),
              ...(params.durationMs ? { duration: params.durationMs } : {}),
            }),
          catch: (cause) => mapXa11yError("input.drag", cause),
        });
        break;
      }
      case "scroll": {
        const [x, y] = yield* requirePoint("scroll", params.x, params.y);
        yield* Effect.tryPromise({
          try: () => sim.scroll([x, y], params.dx ?? 0, params.dy ?? 0),
          catch: (cause) => mapXa11yError("input.scroll", cause),
        });
        break;
      }
      case "press_key": {
        if (!params.key) {
          return yield* new ComputerUseError({
            reason: "invalid_input",
            operation: "press_key",
            detail: "press_key requires key.",
          });
        }
        const key = params.key;
        yield* Effect.tryPromise({
          try: () => sim.press(key),
          catch: (cause) => mapXa11yError("input.press_key", cause),
        });
        break;
      }
      case "chord": {
        if (!params.key) {
          return yield* new ComputerUseError({
            reason: "invalid_input",
            operation: "chord",
            detail: "chord requires key.",
          });
        }
        const key = params.key;
        yield* Effect.tryPromise({
          try: () => sim.chord(key, params.modifiers ? [...params.modifiers] : []),
          catch: (cause) => mapXa11yError("input.chord", cause),
        });
        break;
      }
      case "type_text": {
        if (params.text === undefined) {
          return yield* new ComputerUseError({
            reason: "invalid_input",
            operation: "type_text",
            detail: "type_text requires text.",
          });
        }
        const text = params.text;
        yield* Effect.tryPromise({
          try: () => sim.typeText(text),
          catch: (cause) => mapXa11yError("input.type_text", cause),
        });
        break;
      }
    }

    return { ok: true, action: params.action };
  });

  return ComputerUseService.of({ status, snapshot, act, input });
});

export const layer = Layer.effect(ComputerUseService, make);
