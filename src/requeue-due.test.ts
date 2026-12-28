/** What the 5-minute turn sends back: which parked items, through which event, how many at most, and only from up-to-date skills. */
import { afterAll, beforeAll, expect, test } from "bun:test";
import type { Tasks as TasksModule } from "@jive-sh/workflow-platform";
import { Effect, Layer, Option, Schema } from "effect";
import fs from "node:fs";
import path from "node:path";
import { JUDGE_BASELINES, RefinementMachine } from "./env";
import { FileStore, Tasks } from "./platform";
import { inputsOf, requeueDue, requeueTurn, sharedInputsOf } from "./requeue";
import { SkillFiles, type SyncedSkills } from "./skills/skill-text";
import { refinementTask } from "./task";
import { BARE_MACHINE, machineCache, setUp } from "./testing/harness";
import { SkillFilesLive } from "./testing/skill-folder";

const root = path.join(import.meta.dir, "../.synctest", `requeue-${Date.now().toString(36)}`);
beforeAll(() => {
  setUp(root, "skills");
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

const NOTHING_SYNCED: SyncedSkills = async () => [];

const machine = { ...BARE_MACHINE, cache: machineCache(skillsRoot), baselines: JUDGE_BASELINES };
const filesLayer = (syncedSkills: SyncedSkills) => SkillFilesLive({ root: skillsRoot, syncedSkills });

/** One turn over `tasks`, with every read of them kept. */
const turn = async (input: { readonly tasks: ReadonlyArray<FoundTask>; readonly syncedSkills: SyncedSkills }) => {
  const asked: Array<Parameters<TasksModule.ITasks["find"]>[0]> = [];
  const services = Layer.mergeAll(
    Layer.succeed(RefinementMachine, machine),
    filesLayer(input.syncedSkills),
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
  const outcome = await Effect.runPromise(
    Effect.provide(
      Effect.gen(() =>
        requeueDue.run({
          taskId: "turn",
          fields: Schema.decodeUnknownSync(refinementTask.fields)(requeueTurn),
          files: [],
          notes: [],
          lastFingerprint: Option.none(),
          maybeModelChoice: Option.none(),
          resources: {},
        }),
      ),
      services,
    ),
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
    Effect.provide(
      Effect.gen(function* () {
        const files = yield* SkillFiles;
        return inputsOf(ITEM, sharedInputsOf({ machine, skillsSha: yield* files.textSha() }));
      }),
      filesLayer(NOTHING_SYNCED),
    ),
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

test("an item goes back from each parked end once what it ran on changed, and only this workflow's tasks are read", async () => {
  const ends = ["noWinner", "noCandidate", "noLongerApplies", "judgeNotCalibrated", "failed"];
  const { asked, outcome } = await turn({
    tasks: [...ends, "installed", "retracted", "checked"].map((end) => changed(`at ${end}`, end)),
    syncedSkills: NOTHING_SYNCED,
  });
  expect(reported(outcome)).toEqual(checked({ others: ends.map((end) => sentBack(`at ${end}`, WHY)), note: "5 parked items sent back" }));
  expect(asked).toEqual([...ends.map((end) => parkedAt(end, 200)), parkedAt("waitingOnService", 45)]);
});

test("an item whose inputs stand, or that never recorded any, stays parked", async () => {
  const { outcome } = await turn({
    tasks: [
      parked({ taskId: "unchanged", end: "failed", fields: { inputs: await currentInputs() } }),
      parked({ taskId: "none yet", end: "failed", fields: JSON.parse('{"inputs":null}') }),
      parked({ taskId: "from before inputs were kept", end: "failed", fields: {} }),
    ],
    syncedSkills: NOTHING_SYNCED,
  });
  expect(reported(outcome)).toEqual(checked({ others: [], note: "0 parked items sent back" }));
});

test("one turn sends back at most 50 items, the most the organization accepts", async () => {
  const { asked, outcome } = await turn({
    tasks: globalThis.Array.from({ length: 60 }, (_, index) => changed(`item ${index}`, "noCandidate")),
    syncedSkills: NOTHING_SYNCED,
  });
  expect(outcome.others).toHaveLength(50);
  expect(outcome.maybeNote).toEqual(Option.some("50 parked items sent back"));
  expect(asked).toHaveLength(2);
});

test("an item still at the retired waitingOnService end goes back whatever its inputs", async () => {
  const { outcome } = await turn({ tasks: [parked({ taskId: "waiting", end: "waitingOnService", fields: {} })], syncedSkills: NOTHING_SYNCED });
  expect(reported(outcome)).toEqual(
    checked({
      others: [sentBack("waiting", "sent back to be run again: it waited at waitingOnService, which 0.5.0 retired")],
      note: "1 parked items sent back",
    }),
  );
});

test("a machine whose skills are behind the synced list compares nothing", async () => {
  const { asked, outcome } = await turn({
    tasks: [changed("changed", "failed")],
    syncedSkills: async () => [{ name: "not-pulled-yet", files: 1, maybeEdit: Option.some({ at: 1, by: "another" }) }],
  });
  expect(reported(outcome)).toEqual(checked({ others: [], note: "this machine's skills aren't up to date with the synced list; nothing is compared" }));
  expect(asked).toEqual([]);
});
