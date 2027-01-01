/** What the 5-minute turn sends back: which parked items, through which event, how many at most, read against the repository's head. */
import { afterAll, beforeAll, expect, test } from "bun:test";
import type { Tasks as TasksModule } from "@jive-sh/workflow-platform";
import { Effect, Layer, Option, Schema } from "effect";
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

/** One turn over `tasks`, with every read of them kept. */
const turn = async (input: { readonly tasks: ReadonlyArray<FoundTask> }) => {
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
          maybeAffinityBranch: Option.none(),
          maybeGitCheckout: Option.none(),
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

test("an item goes back from each parked end once what it ran on changed, and only this workflow's tasks are read", async () => {
  const ends = ["noWinner", "noCandidate", "noLongerApplies", "judgeNotCalibrated", "failed"];
  const { asked, outcome } = await turn({ tasks: [...ends, "installed", "retracted", "checked"].map((end) => changed(`at ${end}`, end)) });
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
  });
  expect(reported(outcome)).toEqual(checked({ others: [], note: "0 parked items sent back" }));
});

test("an item whose inputs stood goes back once a commit changes a skill", async () => {
  const inputs = await currentInputs();
  host.edit("autonomous-skill-refinement/SKILL.md", `${host.held("autonomous-skill-refinement/SKILL.md")}- A rule committed since.\n`);
  const { outcome } = await turn({ tasks: [parked({ taskId: "stood", end: "noWinner", fields: { inputs } })] });
  expect(reported(outcome)).toEqual(checked({ others: [sentBack("stood", WHY)], note: "1 parked items sent back" }));
});

test("one turn sends back at most 50 items, the most the organization accepts", async () => {
  const { asked, outcome } = await turn({ tasks: globalThis.Array.from({ length: 60 }, (_, index) => changed(`item ${index}`, "noCandidate")) });
  expect(outcome.others).toHaveLength(50);
  expect(outcome.maybeNote).toEqual(Option.some("50 parked items sent back"));
  expect(asked).toHaveLength(2);
});

test("an item still at the retired waitingOnService end goes back whatever its inputs", async () => {
  const { outcome } = await turn({ tasks: [parked({ taskId: "waiting", end: "waitingOnService", fields: {} })] });
  expect(reported(outcome)).toEqual(
    checked({
      others: [sentBack("waiting", "sent back to be run again: it waited at waitingOnService, which 0.5.0 retired")],
      note: "1 parked items sent back",
    }),
  );
});
