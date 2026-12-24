import { ComputerUseError, ComputerUseRect } from "@t3tools/contracts/computerUse";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

const CaptureRequest = Schema.Struct({
  /** In whole points: screencapture rounds outwards, past the area the caller checked. */
  capture: Schema.NullOr(ComputerUseRect),
  boxes: Schema.Array(
    Schema.Struct({ tag: Schema.String, bounds: ComputerUseRect, color: Schema.String }),
  ),
  maxWidth: Schema.Int,
});
type CaptureRequest = typeof CaptureRequest.Type;

const encodeRenderRequest = Schema.encodeEffect(
  Schema.fromJsonString(
    Schema.Struct({ ...CaptureRequest.fields, source: Schema.String, target: Schema.String }),
  ),
);
const decodeRenderResult = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      width: Schema.Int,
      height: Schema.Int,
      scale: Schema.Finite,
      area: ComputerUseRect,
      drawnTags: Schema.Array(Schema.String),
    }),
  ),
);

/** Scales the capture, draws the boxes, and reports which part of the desktop it shows. */
const RENDER_SCRIPT = `
ObjC.import("AppKit");
function run(argv) {
  const { source, target, capture, boxes, maxWidth } = JSON.parse(argv[0]);
  const clip = (a, b) => {
    const x = Math.max(a.x, b.x);
    const y = Math.max(a.y, b.y);
    const width = Math.min(a.x + a.width, b.x + b.width) - x;
    const height = Math.min(a.y + a.height, b.y + b.height) - y;
    return width > 0 && height > 0 ? { x, y, width, height } : null;
  };

  // AppKit measures y upwards from the bottom of the first screen; captures measure it downwards.
  const screens = $.NSScreen.screens;
  const displays = [];
  for (let i = 0; i < screens.count; i++) {
    const { origin, size } = screens.objectAtIndex(i).frame;
    const top = screens.objectAtIndex(0).frame.size.height - origin.y - size.height;
    displays.push({ x: origin.x, y: top, width: size.width, height: size.height });
  }
  // screencapture leaves out whatever part of the rectangle is on no display.
  const visible = capture ? displays.map((d) => clip(capture, d)).filter(Boolean) : [displays[0]];
  const x = Math.min(...visible.map((r) => r.x));
  const y = Math.min(...visible.map((r) => r.y));
  const area = {
    x,
    y,
    width: Math.max(...visible.map((r) => r.x + r.width)) - x,
    height: Math.max(...visible.map((r) => r.y + r.height)) - y,
  };

  const image = $.NSBitmapImageRep.imageRepWithContentsOfFile(source);
  const width = Math.min(maxWidth, image.pixelsWide);
  const height = Math.max(1, Math.round((image.pixelsHigh * width) / image.pixelsWide));
  const canvas = $.NSBitmapImageRep.alloc
    .initWithBitmapDataPlanesPixelsWidePixelsHighBitsPerSampleSamplesPerPixelHasAlphaIsPlanarColorSpaceNameBytesPerRowBitsPerPixel(
      null, width, height, 8, 4, true, false, $.NSDeviceRGBColorSpace, 0, 0);
  const context = $.NSGraphicsContext.graphicsContextWithBitmapImageRep(canvas);
  $.NSGraphicsContext.setCurrentContext(context);
  context.imageInterpolation = $.NSImageInterpolationHigh;
  image.drawInRect($.NSMakeRect(0, 0, width, height));

  const toX = width / area.width;
  const toY = height / area.height;
  const unit = Math.max(1, toX);
  const frame = { x: 0, y: 0, width, height };
  const flipped = (r) => $.NSMakeRect(r.x, height - r.y - r.height, r.width, r.height);
  const drawn = boxes
    .filter((box) => clip(box.bounds, area))
    .sort((a, b) => b.bounds.width * b.bounds.height - a.bounds.width * a.bounds.height);
  const badges = [];
  for (const { tag, bounds, color } of drawn) {
    const box = {
      x: (bounds.x - area.x) * toX,
      y: (bounds.y - area.y) * toY,
      width: bounds.width * toX,
      height: bounds.height * toY,
    };
    const [red, green, blue] = [1, 3, 5].map((i) => parseInt(color.slice(i, i + 2), 16) / 255);
    const fill = $.NSColor.colorWithDeviceRedGreenBlueAlpha(red, green, blue, 1);
    const isLight = 0.299 * red + 0.587 * green + 0.114 * blue > 0.5;
    fill.set;
    const line = 1.5 * unit;
    const path = $.NSBezierPath.bezierPathWithRect($.NSInsetRect(flipped(box), line / 2, line / 2));
    path.lineWidth = line;
    path.stroke;

    const attributes = $.NSMutableDictionary.alloc.init;
    attributes.setObjectForKey($.NSFont.boldSystemFontOfSize(11 * unit), $.NSFontAttributeName);
    attributes.setObjectForKey(
      isLight ? $.NSColor.blackColor : $.NSColor.whiteColor, $.NSForegroundColorAttributeName);
    const text = $(tag);
    const size = text.sizeWithAttributes(attributes);
    const badge = { width: size.width + 4 * unit, height: size.height };
    const spots = [
      [box.x, box.y - badge.height],
      [box.x + box.width, box.y],
      [box.x, box.y + box.height],
      [box.x - badge.width, box.y],
      [box.x, box.y],
    ].map(([x, y]) => ({ ...badge, x, y }));
    const inFrame = spots.filter(
      (s) => s.x >= 0 && s.y >= 0 && s.x + s.width <= width && s.y + s.height <= height);
    const spot = inFrame.find((s) => !badges.some((other) => clip(s, other))) || inFrame[0] || {
      ...badge,
      x: Math.min(Math.max(box.x, 0), Math.max(0, width - badge.width)),
      y: Math.min(Math.max(box.y, 0), Math.max(0, height - badge.height)),
    };
    badges.push(spot);
    $.NSBezierPath.fillRect(flipped(spot));
    text.drawAtPointWithAttributes(
      $.NSMakePoint(spot.x + 2 * unit, height - spot.y - spot.height), attributes);
  }

  context.flushGraphics;
  const png = canvas.representationUsingTypeProperties($.NSBitmapImageFileTypePNG, $());
  if (!png.writeToFileAtomically(target, true)) throw new Error("Could not write the screenshot.");
  return JSON.stringify({
    width,
    height,
    scale: image.pixelsWide / area.width,
    area,
    drawnTags: drawn.map((box) => box.tag),
  });
}
`;

const PNG_END = [0, 0, 0, 0, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82];
const isCompletePng = (bytes: Uint8Array) =>
  PNG_END.every((byte, index) => bytes[bytes.length - PNG_END.length + index] === byte);

const succeedOnCleanExit = Effect.fn("succeedOnCleanExit")(function* (
  child: ChildProcessSpawner.ChildProcessHandle,
) {
  const [stderr, exitCode] = yield* Effect.all(
    [Stream.mkString(Stream.decodeText(child.stderr)), child.exitCode],
    { concurrency: 2 },
  );
  if (exitCode !== 0) {
    return yield* new ComputerUseError({
      reason: "operation_failed",
      operation: "snapshot.capture",
      detail: `The screen capture failed: ${stderr.trim() || `exit code ${exitCode}`}`,
    });
  }
});

/**
 * Captures part of the desktop, or the main display when `capture` is null.
 *
 * ScreenCaptureKit's `captureImageWithFilter`, which xa11y uses, opens an audio clock, so it hangs
 * forever while `coreaudiod` is stuck. In this process that would also hold a libuv thread and
 * block shutdown. `screencapture` needs no audio, and a child process can be stopped.
 */
export const captureMacScreen = Effect.fn("captureMacScreen")(function* (input: CaptureRequest) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-computer-use-" });
  const source = path.join(directory, "capture.png");
  const target = path.join(directory, "screenshot.png");

  const { capture } = input;
  const area = capture ? `-R${capture.x},${capture.y},${capture.width},${capture.height}` : "-m";
  const screencapture = yield* spawner.spawn(
    ChildProcess.make("/usr/sbin/screencapture", ["-x", area, "-t", "png", source], {
      stdin: "ignore",
      stdout: "ignore",
      forceKillAfter: "1 second",
    }),
  );
  // The image is ready at once, but screencapture then tags it for Spotlight, which can take 10 s.
  const written = Effect.gen(function* () {
    const read = fs.readFile(source).pipe(Effect.orElseSucceed(() => new Uint8Array()));
    while (!isCompletePng(yield* read)) yield* Effect.sleep("25 millis");
  });
  yield* Effect.raceFirst(written, succeedOnCleanExit(screencapture));

  const request = yield* encodeRenderRequest({ ...input, source, target });
  const render = yield* spawner.spawn(
    ChildProcess.make("/usr/bin/osascript", ["-l", "JavaScript", "-e", RENDER_SCRIPT, request], {
      stdin: "ignore",
      forceKillAfter: "1 second",
    }),
  );
  const [output] = yield* Effect.all(
    [Stream.mkString(Stream.decodeText(render.stdout)), succeedOnCleanExit(render)],
    { concurrency: 2 },
  );
  const { area: shown, ...rendered } = yield* decodeRenderResult(output);
  return {
    ...rendered,
    originX: shown.x,
    originY: shown.y,
    logicalWidth: shown.width,
    logicalHeight: shown.height,
    png: Buffer.from(yield* fs.readFile(target)),
  };
}, Effect.scoped);
