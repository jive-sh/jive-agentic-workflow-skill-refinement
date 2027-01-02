/**
 * What the 5-minute turn sends back: which parked items, through which event, how many at most, read against the repository's
 * head; and what it asks for to find them, each search's place and limit.
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import type { Tasks as TasksModule } from "@jive-sh/workflow-platform";
import { Clock, Effect, Layer, Option, Schema } from "effect";
import fs from "node:fs";
import path from "node:path";
import { JUDGE_BASELINES, RefinementMachine } from "./env";
import { FileStore, Tasks } from "./platform";
import { inputsOf, requeueDue, requeueTurn, sharedInputsOf } from "./requeue";
import { RepositorySkillFilesLive } from "./skills/repository-skill-files";
import { SkillFiles } from "./skills/skill-text";
import { refinementTask } from "./task";
import { fakeGitHost, type FakeGitHost } from "./testing/fake-git-host";
import { BARE_MACHINE, machineCache, setUp } from "./testing/harness";

const root = path.join(import.meta.dir, "../.synctest", `requeue-${Date.now().toString(36)}`);
let host: FakeGitHost;
beforeAll(() => {
  host = fakeGitHost(setUp(root, "skills").skillsRoot);
});
afterAll(() => {
  fs.rmSync(root, { recursive: true, force: true });
});
const skillsRoot = path.join(root, "skills/skills");

type FoundTask = TasksModule.FoundTask;
const ITEM = "the item's text";
const parked = (input: { readonly taskId: string; readonly end: string; readonly fields: object }): FoundTask => ({
  taskId: input.taskId,
  workflow: "skillRefinement",
  fields: input.fields,
  files: [{ name: "item.md", ref: "item" }],
  notes: [],
  at: { end: input.end },
});
/** An item that ended before what it runs on changed. */
const changed = (taskId: string, end: string) => parked({ taskId, end, fields: { inputs: "an older version" } });

const machine = { ...BARE_MACHINE, cache: machineCache(skillsRoot), baselines: JUDGE_BASELINES };

/** A turn between two full looks, which takes a first look at each end. */
const FIRST_LOOK_AT = Date.UTC(2027, 0, 2, 10, 32);
/** The turn in the first 5 minutes after 12:00 UTC, which reads each end in full. */
const FULL_LOOK_AT = Date.UTC(2027, 0, 2, 12, 2);

/** The live clock, but for the time of day, which is `now`. */
const clockAt = (now: number) =>
  Effect.clockWith((live) =>
    Effect.succeed<Clock.Clock>({
      currentTimeMillisUnsafe: () => now,
      currentTimeMillis: Effect.succeed(now),
      currentTimeNanosUnsafe: () => BigInt(now) * 1_000_000n,
      currentTimeNanos: Effect.succeed(BigInt(now) * 1_000_000n),
      monotonicTimeNanosUnsafe: () => live.monotonicTimeNanosUnsafe(),
      monotonicTimeNanos: live.monotonicTimeNanos,
      sleep: (duration) => live.sleep(duration),
    }),
  );

/** One turn over `tasks`, started at `at`, with every read of them kept. */
const turn = async (input: { readonly tasks: ReadonlyArray<FoundTask>; readonly at: number }) => {
  const asked: Array<Parameters<TasksModule.ITasks["find"]>[0]> = [];
  const services = Layer.mergeAll(
    Layer.succeed(RefinementMachine, machine),
    host.layer,
    Layer.succeed(Tasks, {
      *find(query) {
        asked.push(query);
        const maybeAt = Option.map(query.maybeAt, (at) => JSON.stringify(at));
        return input.tasks.filter((task) => Option.contains(maybeAt, JSON.stringify(task.at))).slice(0, query.limit);
      },
    }),
    Layer.succeed(FileStore, {
      *read() {
        return new TextEncoder().encode(ITEM);
      },
      *write({ name }) {
        return yield* Effect.die(`the turn writes no file, and wrote ${name}`);
      },
    }),
  );
  const run = Effect.gen(() =>
    requeueDue.run({
      taskId: "turn",
      fields: Schema.decodeUnknownSync(refinementTask.fields)(requeueTurn),
      files: [],
      notes: [],
      lastFingerprint: Option.none(),
      maybeModelChoice: Option.none(),
      resources: {},
      maybeAffinityBranch: Option.none(),
      maybeGitCheckout: Option.none(),
    }),
  );
  const outcome = await Effect.runPromise(
    Effect.gen(function* () {
      const clock = yield* clockAt(input.at);
      return yield* Effect.provideService(Effect.provide(run, services), Clock.Clock, clock);
    }),
  );
  return { asked, outcome };
};
/** What a turn reports: its end, the items it sends back and its note. */
const reported = (outcome: Awaited<ReturnType<typeof turn>>["outcome"]) => ({
  endState: outcome.endState,
  others: outcome.others,
  maybeFields: outcome.maybeFields,
  maybeNote: outcome.maybeNote,
});
/** The query for the tasks parked at `end`. */
const parkedAt = (end: string, limit: number) => ({
  maybeWorkflow: Option.some("skillRefinement"),
  maybeWhere: Option.none(),
  maybeAt: Option.some({ end }),
  limit,
});
const currentInputs = () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const files = yield* SkillFiles;
      return inputsOf(ITEM, sharedInputsOf({ machine, skillsSha: yield* files.textSha() }));
    }).pipe(Effect.provide(RepositorySkillFilesLive), Effect.provide(Layer.merge(host.layer, Layer.succeed(RefinementMachine, machine)))),
  );

const WHY = "sent back to be run again: what it ran on changed: its text, a skill, Draft, the judge or Jev's model";
const sentBack = (taskId: string, note: string) => ({
  taskId,
  note,
  maybeWorkflow: Option.some("skillRefinement"),
  maybeFields: Option.none(),
  files: [],
  maybeRequeue: Option.some({ event: "request" }),
});
const checked = (input: { readonly others: ReadonlyArray<ReturnType<typeof sentBack>>; readonly note: string }) => ({
  endState: "checked" as const,
  others: input.others,
  maybeFields: Option.none(),
  maybeNote: Option.some(input.note),
});

/** The ends an item is sent back from, in the order a turn reads them. */
const ENDS = ["noWinner", "noCandidate", "noLongerApplies", "judgeNotCalibrated", "failed"];
/** What a turn asks for when the item longest at each end that recorded its inputs is the first item there and current. */
const firstLooks = (sent: number) => [...ENDS.map((end) => parkedAt(end, 1)), parkedAt("waitingOnService", 50 - sent)];
/** What a full look asks for when no end has 50 items to send back. */
const fullLooks = (sent: number) => [...ENDS.map((end) => parkedAt(end, 200)), parkedAt("waitingOnService", 50 - sent)];

/** An item whose recorded inputs are `inputs`. */
const ranOn = (inputs: string) => (taskId: string, end: string) => parked({ taskId, end, fields: { inputs } });
/** An item parked before inputs were recorded. */
const unrecorded = (taskId: string, end: string) => parked({ taskId, end, fields: {} });
const many = (count: number, make: (index: number) => FoundTask) => globalThis.Array.from({ length: count }, (_, index) => make(index));

const SKILL = "autonomous-skill-refinement/SKILL.md";
/** Commits a rule to a skill, as another machine's install would. */
const commitRule = (rule: string) => host.edit(SKILL, `${host.held(SKILL)}- ${rule}\n`);

test("a turn with nothing parked asks for one item at each end", async () => {
  const { asked, outcome } = await turn({ tasks: [], at: FIRST_LOOK_AT });
  expect(reported(outcome)).toEqual(checked({ others: [], note: "0 parked items sent back" }));
  expect(asked).toEqual(firstLooks(0));
});

test("with hundreds parked and nothing changed, a turn reads one item at each end, and the next full look reads each end in full", async () => {
  const current = ranOn(await currentInputs());
  const tasks = [
    ...ENDS.flatMap((end) => many(100, (index) => current(`${end} ${index}`, end))),
    ...many(200, (index) => current(`more ${index}`, "noWinner")),
  ];
  const first = await turn({ tasks, at: FIRST_LOOK_AT });
  expect(reported(first.outcome)).toEqual(checked({ others: [], note: "0 parked items sent back" }));
  expect(first.asked).toEqual(firstLooks(0));
  const full = await turn({ tasks, at: FULL_LOOK_AT });
  expect(reported(full.outcome)).toEqual(checked({ others: [], note: "0 parked items sent back" }));
  expect(full.asked).toEqual(fullLooks(0));
});

test("an item goes back from each parked end once what it ran on changed, and only this workflow's tasks are read", async () => {
  const { asked, outcome } = await turn({ tasks: [...ENDS, "installed", "retracted", "checked"].map((end) => changed(`at ${end}`, end)), at: FIRST_LOOK_AT });
  expect(reported(outcome)).toEqual(checked({ others: ENDS.map((end) => sentBack(`at ${end}`, WHY)), note: "5 parked items sent back" }));
  expect(asked).toEqual([...ENDS.flatMap((end) => [parkedAt(end, 1), parkedAt(end, 200)]), parkedAt("waitingOnService", 45)]);
});

test("an item whose inputs stand, or that never recorded any, stays parked", async () => {
  const { asked, outcome } = await turn({
    tasks: [
      parked({ taskId: "unchanged", end: "failed", fields: { inputs: await currentInputs() } }),
      parked({ taskId: "none yet", end: "failed", fields: JSON.parse('{"inputs":null}') }),
      parked({ taskId: "from before inputs were kept", end: "failed", fields: {} }),
    ],
    at: FIRST_LOOK_AT,
  });
  expect(reported(outcome)).toEqual(checked({ others: [], note: "0 parked items sent back" }));
  expect(asked).toEqual(firstLooks(0));
});

test("an item whose inputs stood goes back once a commit changes a skill", async () => {
  const inputs = await currentInputs();
  commitRule("A rule committed since.");
  const { outcome } = await turn({ tasks: [parked({ taskId: "stood", end: "noWinner", fields: { inputs } })], at: FIRST_LOOK_AT });
  expect(reported(outcome)).toEqual(checked({ others: [sentBack("stood", WHY)], note: "1 parked items sent back" }));
});

test("once a commit changes a skill under 120 parked items, a turn sends back the 50 parked longest, the most the organization accepts", async () => {
  const before = ranOn(await currentInputs());
  commitRule("A rule that puts every parked item out of date.");
  const { asked, outcome } = await turn({ tasks: many(120, (index) => before(`item ${index}`, "noCandidate")), at: FIRST_LOOK_AT });
  expect(reported(outcome)).toEqual(
    checked({
      others: many(50, (index) => before(`item ${index}`, "noCandidate")).map(({ taskId }) => sentBack(taskId, WHY)),
      note: "50 parked items sent back",
    }),
  );
  expect(asked).toEqual([parkedAt("noWinner", 1), parkedAt("noCandidate", 1), parkedAt("noCandidate", 200)]);
});

/** 20 items that never recorded inputs at the front of `failed`, what is behind them, and what a first look asks for and sends back. */
const UNRECORDED_IN_FRONT: Array<{
  readonly name: string;
  readonly behind: (inputs: string) => ReadonlyArray<FoundTask>;
  readonly limits: ReadonlyArray<number>;
  readonly sent: ReadonlyArray<string>;
}> = [
  { name: "an out-of-date item behind them goes back", behind: () => [changed("behind them", "failed")], limits: [1, 4, 16, 64, 200], sent: ["behind them"] },
  { name: "a current item behind them keeps the end quiet", behind: (inputs) => [ranOn(inputs)("behind them", "failed")], limits: [1, 4, 16, 64], sent: [] },
  {
    name: "with none behind them in the first 200, the end is read no further",
    behind: () => many(230, (index) => unrecorded(`more ${index}`, "failed")),
    limits: [1, 4, 16, 64, 200],
    sent: [],
  },
];

test.each(UNRECORDED_IN_FRONT)("items that never recorded inputs hide none behind them: $name", async ({ behind, limits, sent }) => {
  const front = many(20, (index) => unrecorded(`unrecorded ${index}`, "failed"));
  const { asked, outcome } = await turn({ tasks: [...front, ...behind(await currentInputs())], at: FIRST_LOOK_AT });
  expect(reported(outcome)).toEqual(checked({ others: sent.map((taskId) => sentBack(taskId, WHY)), note: `${sent.length} parked items sent back` }));
  expect(asked).toEqual([
    ...ENDS.slice(0, -1).map((end) => parkedAt(end, 1)),
    ...limits.map((limit) => parkedAt("failed", limit)),
    parkedAt("waitingOnService", 50 - sent.length),
  ]);
});

/** A current item in front of an out-of-date one: the first look leaves both, and the next full look sends back the second. */
const waitsForTheFullLook = async (tasks: ReadonlyArray<FoundTask>, outOfDate: string) => {
  const first = await turn({ tasks, at: FIRST_LOOK_AT });
  expect(reported(first.outcome)).toEqual(checked({ others: [], note: "0 parked items sent back" }));
  expect(first.asked).toEqual(firstLooks(0));
  const full = await turn({ tasks, at: FULL_LOOK_AT });
  expect(reported(full.outcome)).toEqual(checked({ others: [sentBack(outOfDate, WHY)], note: "1 parked items sent back" }));
  expect(full.asked).toEqual(fullLooks(1));
};

test("an item that ran on a skill changed and then changed back goes back at the next full look", async () => {
  const skill = host.held(SKILL);
  const inputs = await currentInputs();
  commitRule("A rule committed and then taken out.");
  const onTheChange = await currentInputs();
  host.edit(SKILL, skill);
  expect(await currentInputs()).toBe(inputs);
  await waitsForTheFullLook([ranOn(inputs)("ran before the change", "noWinner"), ranOn(onTheChange)("ran on the change", "noWinner")], "ran on the change");
});

test("an item that ran before a change and parked behind items that ran after it goes back at the next full look", async () => {
  const before = ranOn(await currentInputs());
  commitRule("A rule committed while an item ran.");
  const after = ranOn(await currentInputs());
  await waitsForTheFullLook(
    [after("ran after the change", "noCandidate"), before("ran before it, parked later", "noCandidate")],
    "ran before it, parked later",
  );
});

test("an item still at the retired waitingOnService end goes back whatever its inputs", async () => {
  const { outcome } = await turn({ tasks: [parked({ taskId: "waiting", end: "waitingOnService", fields: {} })], at: FIRST_LOOK_AT });
  expect(reported(outcome)).toEqual(
    checked({
      others: [sentBack("waiting", "sent back to be run again: it waited at waitingOnService, which 0.5.0 retired")],
      note: "1 parked items sent back",
    }),
  );
});
