/**
 * What the workflow platform does with this workflow's items when Calibrate fails, run in the platform's own component:
 * a run Claude or Jev could not do is no try and keeps the item's place in the queue; a failure of the item's own is a
 * try, and its second in a row parks the item at `failed` (`RETRIES`).
 */
import { afterEach, expect, setSystemTime, test } from "bun:test";
import { convexTest } from "convex-test";
import { api } from "@jive-sh/workflow-platform/component/_generated/api.js";
import type { Id } from "@jive-sh/workflow-platform/component/_generated/dataModel.js";
import schema from "@jive-sh/workflow-platform/component/schema.ts";
import { Option } from "effect";
import { skillRefinement } from "./generated/skillRefinement";
import { modelGroups } from "./refinement";
import { RETRIES } from "./steps-shared";
import { componentModules } from "./testing/platform-component";

const workflow = skillRefinement.name;
const START = Date.parse("2026-12-14T09:00:00Z");
let now = START;
/** Moves the clock `ms` on: the platform reads it as `Date.now()`. */
const wait = (ms: number) => {
  now += ms;
  setSystemTime(new Date(now));
};
/**
 * Moves the clock to `at`. convex-test runs each transaction at least a millisecond after the last commit when the
 * clock stands still, so the platform's own times can be ahead of `now`: a retry wait counts from the failure time it recorded.
 */
const waitUntil = (at: number) => {
  now = at;
  setSystemTime(new Date(now));
};

afterEach(() => {
  now = START;
  setSystemTime();
});

/** The failure of an outside service that says when it takes work again. */
const limitedUntil = (retryAt: number) => Option.some({ service: "claude", reason: "You've hit your weekly limit · resets 6am (UTC)", retryAt });

async function platform() {
  setSystemTime(new Date(now));
  const backend = convexTest(schema, componentModules);
  await backend.mutation(api.workflows.register, { graph: skillRefinement.graph });
  await backend.mutation(api.workflows.setBudgets, { workflow, budgets: { agents: 1, cpu: 1 } });
  const maybeTake = async (): Promise<Option.Option<{ readonly run: Id<"stepRuns">; readonly task: Id<"tasks"> }>> => {
    const maybeTaken = Option.fromNullOr(
      await backend.mutation(api.worker.take, {
        worker: "testbox",
        steps: [{ workflow, step: "calibrate", modelChoice: { ...modelGroups.drafting.choices[0], connector: "Primary" } }],
        leaseMs: 60_000,
      }),
    );
    return Option.map(maybeTaken, ({ run, task }) => ({ run, task: task.id }));
  };
  return {
    arrive: (item: string): Promise<Id<"tasks">> => backend.mutation(api.tasks.create, { workflow, fields: { item, machine: "testbox" } }),
    /** The run and task Calibrate gives a worker now; none when no task may be taken. */
    maybeTake,
    take: async () => Option.getOrThrow(await maybeTake()),
    /**
     * Fails a run as the worker reports it, with `maybeOutside` when an outside service failed it, and returns when the
     * platform recorded the failure, the time its task's wait counts from.
     */
    fail: async (run: Id<"stepRuns">, maybeOutside: ReturnType<typeof limitedUntil> = Option.none()): Promise<number> => {
      const outside = Option.match(maybeOutside, { onNone: () => ({}), onSome: (failure) => ({ outside: failure }) });
      await backend.mutation(api.worker.fail, { run, error: "Calibrate failed", ...outside });
      const failed = Option.getOrThrow(Option.fromNullOr(await backend.run((ctx) => ctx.db.get(run))));
      return Option.getOrThrow(Option.fromUndefinedOr(failed.endedAt));
    },
    /** The end a task is at; none while it is in the queue or running. */
    maybeEnd: async (task: Id<"tasks">) =>
      Option.flatMap(Option.fromNullOr(await backend.query(api.tasks.get, { task })), (found) => Option.fromUndefinedOr(found.endedAs)),
  };
}

test("an item Claude's limit stopped keeps its place ahead of items that arrived after it, and runs again at the reset", async () => {
  const p = await platform();
  const first = await p.arrive("first");
  wait(1);
  await p.arrive("second");
  const taken = await p.take();
  expect(taken.task).toBe(first);
  const reset = now + 60 * 60_000;
  await p.fail(taken.run, limitedUntil(reset));
  wait(reset - now);
  expect((await p.take()).task).toBe(first);
});

test("an item is not taken before the reset its outside service stated", async () => {
  const p = await platform();
  await p.arrive("first");
  const reset = now + 60 * 60_000;
  await p.fail((await p.take()).run, limitedUntil(reset));
  wait(reset - now - 1);
  expect(await p.maybeTake()).toEqual(Option.none());
});

test("outside failures never use up an item's tries", async () => {
  const p = await platform();
  const task = await p.arrive("first");
  for (let failures = 0; failures < RETRIES.limit + 1; failures++) {
    const reset = now + 60 * 60_000;
    await p.fail((await p.take()).run, limitedUntil(reset));
    wait(reset - now);
  }
  const failedAt = await p.fail((await p.take()).run);
  expect(await p.maybeEnd(task)).toEqual(Option.none());
  waitUntil(failedAt + RETRIES.delayMs);
  expect((await p.take()).task).toBe(task);
});

test("a failure of the item's own still counts as a try, and its second in a row parks the item at failed", async () => {
  const p = await platform();
  const task = await p.arrive("first");
  const failedAt = await p.fail((await p.take()).run);
  expect(await p.maybeEnd(task)).toEqual(Option.none());
  waitUntil(failedAt + RETRIES.delayMs);
  await p.fail((await p.take()).run);
  expect(await p.maybeEnd(task)).toEqual(Option.some(RETRIES.giveUp));
});
