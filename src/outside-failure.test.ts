/**
 * What the workflow platform does with this workflow's items when Calibrate fails, run in the platform's own component:
 * a run Claude or Jev could not do is no try and keeps the item's place in the queue; a failure of the item's own is a
 * try, and its second in a row parks the item at `failed` (`RETRIES`).
 */
import { afterEach, expect, setSystemTime, test } from "bun:test"
import { convexTest } from "convex-test"
import { api } from "@jive-sh/workflow-platform/component/_generated/api.js"
import type { Id } from "@jive-sh/workflow-platform/component/_generated/dataModel.js"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { skillRefinement } from "./generated/skillRefinement"
import { modelGroups } from "./refinement"
import { RETRIES } from "./steps-shared"

const componentDir = path.dirname(fileURLToPath(import.meta.resolve("@jive-sh/workflow-platform/component/schema.ts")))
const modules = Object.fromEntries(
  [...new Bun.Glob("**/*.ts").scanSync(componentDir)]
    .filter((file) => !file.endsWith(".test.ts"))
    .map((file) => [`./${file}`, () => import(path.join(componentDir, file))]),
)
const schema = (await import(path.join(componentDir, "schema.ts"))).default

const workflow = skillRefinement.name
const START = Date.parse("2026-12-14T09:00:00Z")
let now = START
/** Moves the clock `ms` on: the platform reads it as `Date.now()`. */
const wait = (ms: number) => {
  now += ms
  setSystemTime(new Date(now))
}
/**
 * Moves the clock to `at`. convex-test runs each transaction at least a millisecond after the last commit when the
 * clock stands still, so the platform's own times can be ahead of `now`: a retry wait counts from the failure time it recorded.
 */
const waitUntil = (at: number) => {
  now = at
  setSystemTime(new Date(now))
}

afterEach(() => {
  now = START
  setSystemTime()
})

const weeklyLimit = { service: "claude", reason: "You've hit your weekly limit · resets 6am (UTC)" }

async function platform() {
  setSystemTime(new Date(now))
  const backend = convexTest(schema, modules)
  await backend.mutation(api.workflows.register, { graph: skillRefinement.graph })
  await backend.mutation(api.workflows.setBudgets, { workflow, budgets: { agents: 1, cpu: 1 } })
  return {
    arrive: (item: string): Promise<Id<"tasks">> => backend.mutation(api.tasks.create, { workflow, fields: { item, machine: "testbox" } }),
    /** The run and task Calibrate gives a worker now, or null when no task may be taken. */
    take: async (): Promise<{ readonly run: Id<"stepRuns">; readonly task: Id<"tasks"> } | null> => {
      const taken = await backend.mutation(api.worker.take, { worker: "testbox", steps: [{
        workflow, step: "calibrate", modelChoice: { ...modelGroups.drafting.choices[0], connector: "Primary" },
      }], leaseMs: 60_000 })
      return taken === null ? null : { run: taken.run, task: taken.task.id }
    },
    /**
     * Fails a run as the worker reports it, with `outside` when an outside service failed it, and returns when the
     * platform recorded the failure, the time its task's wait counts from.
     */
    fail: async (run: Id<"stepRuns">, outside?: { readonly service: string; readonly reason: string; readonly retryAt?: number }): Promise<number> => {
      await backend.mutation(api.worker.fail, { run, error: "Calibrate failed", ...(outside === undefined ? {} : { outside }) })
      return (await backend.run(async (ctx) => (await ctx.db.get(run))!.endedAt))!
    },
    endedAs: async (task: Id<"tasks">): Promise<string | undefined> => (await backend.query(api.tasks.get, { task }))?.endedAs,
  }
}

test("an item Claude's limit stopped keeps its place ahead of items that arrived after it, and runs again at the reset", async () => {
  const p = await platform()
  const first = await p.arrive("first")
  wait(1)
  await p.arrive("second")
  const taken = (await p.take())!
  expect(taken.task).toBe(first)
  const reset = now + 60 * 60_000
  await p.fail(taken.run, { ...weeklyLimit, retryAt: reset })
  wait(reset - now)
  expect((await p.take())?.task).toBe(first)
})

test("an item is not taken before the reset its outside service stated", async () => {
  const p = await platform()
  await p.arrive("first")
  const reset = now + 60 * 60_000
  await p.fail((await p.take())!.run, { ...weeklyLimit, retryAt: reset })
  wait(reset - now - 1)
  expect(await p.take()).toBeNull()
})

test("outside failures never use up an item's tries", async () => {
  const p = await platform()
  const task = await p.arrive("first")
  for (let failures = 0; failures < RETRIES.limit + 1; failures++) {
    const reset = now + 60 * 60_000
    await p.fail((await p.take())!.run, { ...weeklyLimit, retryAt: reset })
    wait(reset - now)
  }
  const failedAt = await p.fail((await p.take())!.run)
  expect(await p.endedAs(task)).toBeUndefined()
  waitUntil(failedAt + RETRIES.delayMs)
  expect((await p.take())?.task).toBe(task)
})

test("a failure of the item's own still counts as a try, and its second in a row parks the item at failed", async () => {
  const p = await platform()
  const task = await p.arrive("first")
  const failedAt = await p.fail((await p.take())!.run)
  expect(await p.endedAs(task)).toBeUndefined()
  waitUntil(failedAt + RETRIES.delayMs)
  await p.fail((await p.take())!.run)
  expect(await p.endedAs(task)).toBe(RETRIES.giveUp)
})
