// Runs the real skills/t3-long-task/long-task.ts, the file a user copies into their workflows
// folder: only the agents are played by the test. Its Git repositories and checks are real.
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import WorkflowsMigration from "../persistence/Migrations/110_Workflows.ts";
import WorkflowSkippedRunsMigration from "../persistence/Migrations/113_WorkflowSkippedRuns.ts";
import WorkflowRunTagsMigration from "../persistence/Migrations/115_WorkflowRunTags.ts";
import WorkflowMailSenderMigration from "../persistence/Migrations/117_WorkflowMailSender.ts";
import WorkflowPoolsMigration from "../persistence/Migrations/118_WorkflowPools.ts";
import WorkflowRunSubjectMigration from "../persistence/Migrations/119_WorkflowRunSubject.ts";
import WorkflowOpenedRunReceiptsMigration from "../persistence/Migrations/122_WorkflowOpenedRunReceipts.ts";
import WorkflowRunTagIndexMigration from "../persistence/Migrations/123_WorkflowRunTagIndex.ts";
import WorkflowRunResultPreviewsMigration from "../persistence/Migrations/131_WorkflowRunResultPreviews.ts";
import WorkflowStepMessageMigration from "../persistence/Migrations/182_WorkflowStepMessage.ts";
import { type AgentResult, WorkflowAgents } from "./WorkflowAgents.ts";
import * as WorkflowEngine from "./WorkflowEngine.ts";
import * as WorkflowForge from "./WorkflowForge.ts";
import { loadDefinitions } from "./WorkflowRuntime.ts";
import * as Workflows from "./Workflows.ts";

type Turn = Parameters<WorkflowAgents["Service"]["start"]>[0];
/** What an agent does in its folder in one turn, and how the turn ends. */
interface Act {
  readonly writes?: Readonly<Record<string, string>>;
  readonly ends?: Partial<AgentResult>;
}

const Report = Schema.Struct({
  message: Schema.String,
  verified: Schema.Boolean,
  steps: Schema.Array(
    Schema.Struct({ outcome: Schema.String, attempts: Schema.Number, summary: Schema.String }),
  ),
  attempts: Schema.Number,
  threads: Schema.Array(Schema.String),
  folder: Schema.NullOr(Schema.String),
  changedFiles: Schema.Array(Schema.String),
  changedCheckFiles: Schema.Array(Schema.String),
  notes: Schema.Array(Schema.String),
});
const readReport = Schema.decodeUnknownEffect(Report);

/** Passes once `work.txt` says ok; until then it fails by printing the file. */
const check = "cat work.txt; grep -qx ok work.txt";
const repeatedLine = (tasks: number) =>
  `This failed in ${tasks} different tasks. Start the suggest-fix workflow to get one suggested fix.`;

const setup = Effect.fnUntraced(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const home = yield* fileSystem.realPath(
    yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-long-task-" }),
  );
  // Reached through a link, as a Mac's /tmp and /var are, while Git reports the real folder.
  yield* fileSystem.makeDirectory(path.join(home, "real"));
  yield* fileSystem.symlink(path.join(home, "real"), path.join(home, "link"));
  const project = path.join(home, "link", "app");
  const git = (...args: ReadonlyArray<string>) =>
    spawner
      .string(
        ChildProcess.make(
          "git",
          ["-c", "user.name=t", "-c", "user.email=t@example.com", "-C", project, ...args],
          {},
        ),
      )
      .pipe(Effect.orDie);
  yield* fileSystem.makeDirectory(project);
  yield* git("init", "--quiet", "--initial-branch=main");
  yield* fileSystem.writeFileString(path.join(project, "README.md"), "app\n");
  yield* git("add", ".");
  yield* git("commit", "--quiet", "--message=start");

  const workflowsFolder = path.join(home, "workflows");
  yield* fileSystem.makeDirectory(workflowsFolder);
  const file = path.join(workflowsFolder, "long-task.ts");
  yield* fileSystem.copyFile(
    path.resolve(import.meta.dirname, "../../../../skills/t3-long-task/long-task.ts"),
    file,
  );
  const definitions = yield* loadDefinitions(file);

  const database = NodeSqliteClient.layer({ filename: path.join(home, "state.sqlite") });
  yield* Effect.provide(
    Effect.andThen(WorkflowsMigration, WorkflowSkippedRunsMigration).pipe(
      Effect.andThen(WorkflowRunTagsMigration),
      Effect.andThen(WorkflowMailSenderMigration),
      Effect.andThen(WorkflowPoolsMigration),
      Effect.andThen(WorkflowRunSubjectMigration),
      Effect.andThen(WorkflowOpenedRunReceiptsMigration),
      Effect.andThen(WorkflowRunTagIndexMigration),
      Effect.andThen(WorkflowRunResultPreviewsMigration),
      Effect.andThen(WorkflowStepMessageMigration),
    ),
    database,
  );

  const turns: Array<Turn> = [];
  const folders = new Map<string, string>();
  const branches = new Set<string>();
  const ends = new Map<string, AgentResult>();
  let act: (turn: Turn, nth: number) => Act = () => ({});
  const agents = WorkflowAgents.of({
    start: (turn) =>
      Effect.gen(function* () {
        turns.push(turn);
        const threadId = turn.thread ?? `thread-${turns.length}`;
        const workspace = turn.launch?.workspace;
        let ending: Partial<AgentResult> | undefined;
        if (workspace?.type === "worktree" && branches.has(workspace.branch!)) {
          // As the server does when it retries a first turn that died: the copy is there already.
          ending = { ending: "failed", detail: "failed: git branch failed" };
        } else {
          if (workspace?.type === "worktree") {
            const folder = path.join(home, "link", workspace.branch!);
            yield* git("worktree", "add", "-q", "-b", workspace.branch!, folder, workspace.baseRef);
            branches.add(workspace.branch!);
            folders.set(threadId, folder);
          } else if (turn.thread === undefined) {
            folders.set(
              threadId,
              workspace?.type === "existing_worktree" ? workspace.worktreePath : project,
            );
          }
          const { writes, ends } = act(turn, turns.length);
          ending = ends;
          for (const [name, text] of Object.entries(writes ?? {})) {
            yield* fileSystem.writeFileString(path.join(folders.get(threadId)!, name), text);
          }
        }
        ends.set(turn.key, {
          ending: "completed",
          detail: "",
          reply: "",
          output: { summary: `did turn ${turns.length}`, decisions: [], openProblems: [] },
          ...ending,
        });
        return { threadId, turnId: turn.key };
      }).pipe(Effect.orDie),
    result: (turn) => Effect.succeed(ends.get(turn.turnId)!),
    interrupt: () => Effect.succeed("ended" as const),
  });

  const engine = WorkflowEngine.layer(definitions).pipe(
    Layer.provide(Layer.succeed(WorkflowAgents, agents)),
    Layer.provide(Layer.succeed(WorkflowForge.WorkflowForge, WorkflowForge.unavailable)),
    Layer.provide(database),
    Layer.provide(NodeCrypto.layer),
  );
  const boot = <A, E>(use: Effect.Effect<A, E, Workflows.Workflows>) =>
    // Each boot is a server start, so it needs an instant of its own.
    TestClock.adjust("1 second").pipe(
      Effect.andThen(
        Effect.scoped(Effect.provide(use, engine)).pipe(
          Effect.raceFirst(Effect.forever(TestClock.adjust("1 second"))),
        ),
      ),
    );
  const ended = (runId: string) =>
    Effect.flatMap(Workflows.Workflows, (workflows) =>
      workflows.waitFor(runId, (run) => ["completed", "stopped", "paused"].includes(run.status)),
    );
  let started = 0;
  const start = (name: string, input: object) =>
    Effect.flatMap(Workflows.Workflows, (workflows) =>
      workflows.start(name, { project, ...input } as never, { idempotencyKey: `${++started}` }),
    );
  return {
    project,
    git,
    turns,
    ended,
    start,
    boot,
    database,
    /** Runs a long task with agents that act as `play` says, and returns how it ended. */
    task: (input: object, play: typeof act) =>
      Effect.gen(function* () {
        turns.length = 0;
        act = play;
        const { runId } = yield* start("long-task", {
          goal: "Ship it",
          steps: ["Do it"],
          ...input,
        });
        return yield* ended(runId);
      }),
    play: (next: typeof act) => {
      turns.length = 0;
      act = next;
    },
  };
});

it.effect("steps build on one another in a separate copy, each in a new thread with a brief", () =>
  Effect.gen(function* () {
    const { boot, task, turns, git, project } = yield* setup();
    const done = yield* boot(
      task({ check, steps: ["Write it", "Test it"] }, (_, nth) =>
        nth === 1
          ? { writes: { "work.txt": "ok" } }
          : { writes: { "login.test.ts": "test", "src.ts": "code" } },
      ),
    );
    assert.equal(done.status, "completed", String(done.detail));
    const report = yield* readReport(done.result);
    assert.isTrue(report.verified);
    assert.deepStrictEqual(
      report.steps.map((step) => [step.outcome, step.attempts]),
      [
        ["done", 1],
        ["done", 1],
      ],
    );
    assert.deepStrictEqual(report.threads, ["thread-1", "thread-2"]);
    assert.deepStrictEqual(report.changedFiles, ["login.test.ts", "src.ts", "work.txt"]);
    // `work.txt` decides the check too, since the command names it.
    assert.deepStrictEqual(report.changedCheckFiles, ["login.test.ts", "work.txt"]);

    assert.equal(turns[0]?.launch?.workspace?.type, "worktree");
    assert.deepStrictEqual(turns[1]?.launch?.workspace, {
      type: "existing_worktree",
      worktreePath: report.folder!,
    });
    assert.isUndefined(turns[1]?.thread);
    assert.include(turns[1]?.prompt ?? "", "did turn 1");
    assert.include(turns[1]?.prompt ?? "", "1. [done] Write it\n2. [now] Test it");
    // The user's own checkout is as it was.
    assert.notEqual(report.folder, project);
    assert.equal(yield* git("status", "--porcelain"), "");
    assert.equal((yield* git("branch", "--show-current")).trim(), "main");
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("a failed check goes back to the same thread, short and without its secrets", () =>
  Effect.gen(function* () {
    const { boot, task, turns, database } = yield* setup();
    const secrets = [
      "ghp_abcdefghijklmnopqrstuvwxyz0123456789",
      "hunter2hunter2",
      "dXNlcjpwYXNzd29yZA",
      "s3cr3tvalue",
    ];
    const noisy = [
      "x".repeat(20_000),
      "Error: login failed",
      `token ${secrets[0]}`,
      `fetch https://me:${secrets[1]}@example.com/repo`,
      `Authorization: Basic ${secrets[2]}`,
      `API_KEY="${secrets[3]}"`,
    ].join("\n");
    const done = yield* boot(
      task({ check: `${check} # --token=${secrets[3]}` }, (_, nth) => ({
        writes: { "work.txt": nth === 1 ? noisy : "ok" },
      })),
    );
    const report = yield* readReport(done.result);
    assert.isTrue(report.verified);
    assert.equal(report.attempts, 2);
    assert.equal(turns[1]?.thread, "thread-1");
    const fix = turns[1]?.prompt ?? "";
    assert.include(fix, "Error: login failed");
    assert.isBelow(fix.length, 5_000);
    const stored = yield* Effect.provide(
      Effect.flatMap(
        SqlClient.SqlClient,
        (sql) => sql<{ value: string }>`SELECT value_json AS value FROM workflow_store`,
      ),
      database,
    );
    assert.equal(stored.length, 1);
    const sentOrKept = `${fix.slice(fix.indexOf("The end of its output"))}${stored[0]!.value}`;
    for (const secret of secrets) assert.notInclude(sentOrKept, secret);
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("the same failure three times stops a task, and different ones stop at the limit", () =>
  Effect.gen(function* () {
    const { boot, task, turns } = yield* setup();
    const same = yield* boot(
      task({ check, steps: ["Do it", "Then this"] }, (_, nth) => ({
        writes: {
          // One failure, told with another time, duration, place and passing count.
          "work.txt": `2026-01-0${nth}T10:00:0${nth}Z Error: total is wrong at sum.ts:${nth}:7 (${nth}2ms)\n${nth} passed`,
        },
      })),
    );
    assert.equal(same.status, "stopped");
    assert.equal(turns.length, 3);
    assert.include(same.detail ?? "", "Stopped at step 1 of 2 (Do it)");
    assert.include(same.detail ?? "", "failed the same way 3 times in a row");
    // It can go on in its copy, named by any path that leads there.
    const copy = /"workspace": "(.+?)"/.exec(same.detail ?? "")?.[1] ?? "";
    const more = yield* boot(
      task({ check, workspace: copy.replace("/real/", "/link/") }, () => ({
        writes: { "work.txt": "ok" },
      })),
    );
    assert.equal((yield* readReport(more.result)).folder, copy);

    const different = yield* boot(
      task({ check, maxAttempts: 4 }, (_, nth) => ({
        writes: { "work.txt": `Error: ${"abcd"[nth - 1]} is wrong` },
      })),
    );
    assert.equal(different.status, "stopped");
    assert.include(different.detail ?? "", "still failed after 4 attempts");
    // The fourth starts over in a new thread, in the same folder, knowing the last failure.
    assert.deepStrictEqual(
      turns.map((turn) => turn.thread),
      [undefined, "thread-1", "thread-1", undefined],
    );
    assert.equal(turns[3]?.launch?.workspace?.type, "existing_worktree");
    assert.include(turns[3]?.prompt ?? "", "Error: c is wrong");
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("without a check the work is never called verified", () =>
  Effect.gen(function* () {
    const { boot, task } = yield* setup();
    const done = yield* boot(task({ check: null, workspace: "root" }, () => ({})));
    const report = yield* readReport(done.result);
    assert.isFalse(report.verified);
    assert.include(report.message, "not verified");
    assert.deepStrictEqual(
      report.steps.map((step) => step.outcome),
      ["not verified"],
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("a usage limit is waited out across a restart without using up an attempt", () =>
  Effect.gen(function* () {
    const { boot, start, ended, play, turns } = yield* setup();
    const long = { summary: "s".repeat(9_000), decisions: ["d".repeat(9_000)], openProblems: [] };
    play((_, nth) =>
      nth <= 4
        ? { ends: { ending: "failed", detail: "failed: You've hit your limit · resets 3pm" } }
        : { writes: { "work.txt": "ok" }, ends: { output: long } },
    );
    const runId = yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const { runId } = yield* start("long-task", {
          check: `${check} # ${"c".repeat(450)}`,
          maxAttempts: 1,
          goal: "g".repeat(3_000),
          steps: Array.from({ length: 30 }, () => "t".repeat(3_500)),
        });
        yield* workflows.waitFor(runId, (run) => run.detail?.includes("usage limit 1") === true);
        return runId;
      }),
    );
    // The first turn made the copy and died of the limit, its retry could not make it again, and
    // the turn sent into the copy died of the limit twice.
    assert.equal(turns.length, 4);
    const done = yield* boot(ended(runId));
    assert.equal(done.status, "completed", String(done.detail));
    const report = yield* readReport(done.result);
    assert.isTrue(report.verified);
    assert.equal(report.attempts, 30);
    assert.equal(turns.length, 34);
    // The largest task allowed fits the brief's cap with nothing the agent must follow cut off.
    for (const turn of turns) assert.isAtMost(turn.prompt.length, 16_000);
    assert.include(turns.at(-1)?.prompt ?? "", "t".repeat(3_500));
    assert.include(turns.at(-1)?.prompt ?? "", "Never make the check pass by");
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("a failure seen in three tasks gets one suggestion, only when it is asked for", () =>
  Effect.gen(function* () {
    const { boot, task, turns, start, ended, play } = yield* setup();
    const failing = () =>
      task({ check, maxAttempts: 1 }, () => ({ writes: { "work.txt": "Error: no database" } }));
    const suggest = Effect.gen(function* () {
      play(() => ({
        ends: {
          output: {
            failure: 1,
            problem: "The tests need a database.",
            kind: "rule",
            where: "AGENTS.md",
            change: "Start the database\nbefore the tests.",
            why: "Every task hits it.",
          },
        },
      }));
      return yield* start("suggest-fix", {});
    });
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        yield* failing();
        const second = yield* failing();
        assert.notInclude(second.detail ?? "", "different tasks");
        const early = yield* ended((yield* suggest).runId);
        assert.equal(early.status, "stopped");
        assert.include(early.detail ?? "", "no AI was used");
        assert.equal(turns.length, 0);

        const third = yield* failing();
        assert.include(third.detail ?? "", repeatedLine(3));
        const { runId } = yield* suggest;
        yield* workflows.waitFor(runId, (run) => run.detail === "accept");
        assert.equal(turns.length, 1);
        assert.include(turns[0]?.prompt ?? "", "Error: no database");
        yield* workflows.signal({ runId, wait: "accept" }, { choice: "Accept" }, { id: "yes" });
        const accepted = yield* ended(runId);
        assert.equal(accepted.status, "completed", String(accepted.detail));
        assert.deepInclude(accepted.result, {
          kind: "rule",
          where: "AGENTS.md",
          change: "Start the database before the tests.",
        });

        // It counts from zero again: as many failures as before, but in one task.
        const after = yield* task({ check }, () => ({
          writes: { "work.txt": "Error: no database" },
        }));
        assert.include(after.detail ?? "", "3 times in a row");
        assert.notInclude(after.detail ?? "", "different tasks");
      }),
    );
    yield* TestClock.adjust("15 days");
    yield* boot(
      Effect.gen(function* () {
        const later = yield* ended((yield* suggest).runId);
        assert.equal(turns.length, 0);
        assert.include(later.detail ?? "", "has not made its failure rarer after two weeks");
      }),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);
