import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import {
  computeLauncherFunctions, computeLauncherTables, computeTakeAllowed, Workflow, type MachineSpec,
} from "@jive-sh/workflow-platform"
import type { ComponentApi } from "@jive-sh/workflow-platform/component/_generated/component.js"
import schema from "@jive-sh/workflow-platform/component/schema.ts"
import { actionGeneric, componentsGeneric, defineSchema, makeFunctionReference, mutationGeneric } from "convex/server"
import { v, type Infer } from "convex/values"
import { convexTest } from "convex-test"
import { classifyOnLauncher, classifyResources } from "./classify-on-launcher"
import { refinementTask } from "./task"

export const fixturePackage = "fixture-skill-refinement"
export const fixtureModule = `${fixturePackage}/workflows`
export const fixtureToken = "fixture-token"
export const fixtureFileRef = "fixture-item-ref"
export const model = "fixture-jev"
export const library = "fixture-library"

export const machine = {
  image: "fixture.invalid/worker:1",
  command: ["bun", "run-worker.ts"],
  cpus: 1,
  memoryGib: 1,
  timeoutSeconds: 600,
  network: { kind: "none" },
  filesystems: [],
} satisfies MachineSpec

export const workflow = Workflow.make({
  name: "classifyLauncherProof",
  task: refinementTask,
  endStates: ["classified", "waitingOnService", "failed"],
  budgets: { agents: 0, cpu: 1 },
  resources: classifyResources,
  events: { arrive: { kind: "task" } },
  steps: () => ({ classify: { ...classifyOnLauncher, machine } }),
  lines: [
    { from: { event: "arrive" }, to: { step: "classify" } },
    { from: { step: "classify", endState: "classified" }, to: { end: "classified" } },
    { from: { step: "classify", endState: "waitingOnService" }, to: { end: "waitingOnService" } },
    { from: { step: "classify", endState: "failed" }, to: { end: "failed" } },
  ],
})

export const resourceBindings = {
  classifier: { connection: "classifier:fixture", provider: "classifier", type: "classifier", instance: model },
  skills: { connection: "skill-files:fixture", provider: "skill-files", type: "library", instance: library },
}

const componentDirectory = dirname(fileURLToPath(import.meta.resolve("@jive-sh/workflow-platform/component/schema.ts")))
const componentModules = Object.fromEntries(
  Array.from(new Bun.Glob("**/*.ts").scanSync(componentDirectory))
    .filter((path) => !path.endsWith(".test.ts"))
    .map((path) => [`./${path}`, () => import(join(componentDirectory, path))]),
)
const providerArgs = {
  connection: v.literal("fixture"),
  caller: v.object({ holder: v.literal(`workflow:${workflow.name}`), organization: v.literal("fixture-org") }),
}
const lookupArgs = { ...providerArgs, id: v.string() }
const createArgs = {
  ...providerArgs,
  spec: v.object({
    image: v.string(),
    command: v.array(v.string()),
    cpus: v.number(),
    memoryGib: v.number(),
    timeoutSeconds: v.number(),
    network: v.object({ kind: v.literal("none") }),
    filesystems: v.array(v.any()),
    name: v.string(),
    pool: v.literal("fixture-pool"),
    environment: v.record(v.string(), v.string()),
  }),
}

export async function classifyLauncherFixture(options: { siteUrl: string }) {
  const components: Record<string, object> = componentsGeneric()
  const component = components[workflow.name] as ComponentApi
  const bound = new Set(Object.keys(resourceBindings))
  const requirementsFor = () => [
    { name: "machines", status: "bound" as const, binding: { provider: "compute", type: "worker", connection: "fakeCompute:fixture", instance: "fixture-pool" } },
    ...Object.entries(resourceBindings).map(([name, binding]) => (
      bound.has(name) ? { name, status: "bound" as const, binding } : { name, status: "unbound" as const, reason: "fixture binding withheld" }
    )),
  ]
  const install = computeLauncherFunctions({
    module: "launcher",
    organization: "fixture-org",
    mount: "fakeCompute",
    workerModule: "workers",
    workflows: [workflow],
    components,
    resources: {
      requirementsFor: async () => requirementsFor(),
      reconcileGrants: async () => {},
      grantsOn: async () => [],
    },
    inventory: { connections: async () => [{ connection: "fakeCompute:fixture" }] },
    readSpendingLimit: async () => ({ holds: false }),
    workflowHolder: (name) => `workflow:${name}`,
    organizationIssuer: () => options.siteUrl,
    signingKey: () => undefined,
    signWorkerToken: async () => fixtureToken,
  })
  const t = convexTest(defineSchema(computeLauncherTables), {
    "./_generated/api.ts": async () => ({}),
    "./launcher.ts": async () => install,
  })
  t.registerComponent(workflow.name, schema, componentModules)

  // All three worker operations resolve to this in-memory component via Convex handles.
  const machines = new Set<string>()
  const removed: string[] = []
  const created: Array<Infer<typeof createArgs.spec>> = []
  const create = actionGeneric({
    args: createArgs,
    handler: (_, { spec }) => {
      created.push(spec)
      machines.add(`${spec.pool}/${spec.name}`)
      return { status: "ready", resource: { state: "starting" } }
    },
  })
  t.registerComponent("fakeCompute", defineSchema({}), {
    "./_generated/api.ts": async () => ({}),
    "./connection.ts": async () => ({
      allow: mutationGeneric({
        args: { connection: v.literal("fixture"), organization: v.literal("fixture-org"), holder: v.string(), grants: v.array(v.any()) },
        handler: () => null,
      }),
    }),
    "./workers.ts": async () => ({
      create,
      get: actionGeneric({
        args: lookupArgs,
        handler: (_, { id }) => machines.has(id)
          ? { status: "found", resource: { state: "running", exitCode: null } }
          : { status: "missing" },
      }),
      remove: actionGeneric({
        args: lookupArgs,
        handler: (_, { id }) => {
          if (!machines.delete(id)) return { status: "missing" }
          removed.push(id)
          return { status: "removed" }
        },
      }),
    }),
  })
  await t.mutation(component.workflows.register, {
    graph: workflow.graph,
    package: { name: fixturePackage, version: "1.0.0" },
  })
  const task = await t.mutation(component.tasks.create, {
    workflow: workflow.name,
    event: "arrive",
    fields: { item: "fixture-item", machine: "fixture-source" },
    files: [{ name: "item.md", ref: fixtureFileRef }],
  })
  return {
    t, component, task, bound, created, removed,
    async launch() {
      await t.action(makeFunctionReference<"action">("launcher:launch"), {})
      await t.finishAllScheduledFunctions(() => {})
    },
    take: (input: { worker: string; steps: Array<{ workflow: string; step: string }>; leaseMs: number }) =>
      t.run(async (ctx) => {
        const registered = await ctx.runQuery(component.workflows.get, { workflow: workflow.name })
        if (!await computeTakeAllowed({
          db: ctx.db,
          device: input.worker,
          definition: workflow,
          registered,
          requirements: requirementsFor(),
          steps: input.steps,
        })) return null
        return ctx.runMutation(component.worker.take, input)
      }),
  }
}
