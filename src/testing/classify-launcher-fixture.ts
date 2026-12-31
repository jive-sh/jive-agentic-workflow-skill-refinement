import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { computeLauncherFunctions, computeLauncherTables, computeTakeAllowed, type WorkerCapability } from "@jive-sh/workflow-platform";
import type { ComponentApi } from "@jive-sh/workflow-platform/component/_generated/component.js";
import schema from "@jive-sh/workflow-platform/component/schema.ts";
import { actionGeneric, componentsGeneric, defineSchema, makeFunctionReference } from "convex/server";
import { v, type Infer } from "convex/values";
import { convexTest } from "convex-test";
import { Option, Predicate } from "effect";
import { model, workflowName, type classifyLauncherWorkflow } from "./classify-launcher-workflow";

const fixturePackage = "fixture-skill-refinement";
const pool = "fixture-pool";
const caller = { holder: `workflow:${workflowName}`, organization: "fixture-org" };
export const fixtureModule = `${fixturePackage}/workflows`;
export const fixtureToken = "fixture-token";
export const fixtureFileRef = "fixture-item-ref";

export const bindings = {
  machines: { provider: "compute", type: "worker", connection: "fakeCompute:fixture", instance: pool },
  classifier: { provider: "classifier", type: "classifier", connection: "classifier:fixture", instance: model },
  skills: { provider: "git-host", type: "repository", connection: "git-host:fixture", instance: "fixture-skills" },
};

const componentDirectory = dirname(fileURLToPath(import.meta.resolve("@jive-sh/workflow-platform/component/schema.ts")));
const componentModules = Object.fromEntries(
  Array.from(new Bun.Glob("**/*.ts").scanSync(componentDirectory)).map((path) => [`./${path}`, () => import(join(componentDirectory, path))]),
);
const providerArgs = {
  connection: v.literal("fixture"),
  caller: v.object({ holder: v.literal(caller.holder), organization: v.literal(caller.organization) }),
  id: v.literal(pool),
};
const lookupArgs = { ...providerArgs, worker: v.string() };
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
    pool: v.literal(pool),
    environment: v.record(v.string(), v.string()),
  }),
};

/** Convex's component references are proxies and reply to every generated function name. */
const isWorkflow = (value: object): value is ComponentApi => Predicate.isNotNullish(value);
const isCompute = (value: object): value is Pick<WorkerCapability, "workers"> => Predicate.isNotNullish(value);

export async function classifyLauncherFixture(siteUrl: string, workflow: ReturnType<typeof classifyLauncherWorkflow>) {
  const components: Record<string, object> = componentsGeneric();
  const component = Option.getOrThrow(Option.filter(Option.fromUndefinedOr(components[workflow.name]), isWorkflow));
  const { workers } = Option.getOrThrow(Option.filter(Option.fromUndefinedOr(components["fakeCompute"]), isCompute));
  const bound = new Set(Object.keys(bindings));
  const permission = { canRun: true };
  const requirementsFor = () =>
    Object.entries(bindings).map(([name, binding]) =>
      bound.has(name) ? { name, status: "bound" as const, binding } : { name, status: "unbound" as const, reason: "fixture binding withheld" },
    );
  const launcher = computeLauncherFunctions({
    module: "launcher",
    organization: caller.organization,
    mount: "fakeCompute",
    workerModule: "workers",
    workflows: [workflow],
    components,
    maybeWorkerScopedPool: Option.some(pool),
    resources: {
      requirementsFor: async () => requirementsFor(),
      findAvailableModel: async () => Option.none(),
      modelChoiceAvailable: async () => false,
      findWorkerCapability: async (_, request) => {
        if (
          request.workflow !== workflow.name ||
          request.step !== "classify" ||
          request.resource !== "machines" ||
          request.permission !== "run" ||
          request.binding.connection !== bindings.machines.connection ||
          request.binding.instance !== bindings.machines.instance ||
          !bound.has("machines") ||
          !permission.canRun
        )
          return Option.none();
        return Option.some({ caller, workers });
      },
    },
    readSpendingLimit: async () => ({ holds: false }),
    findOrganizationIssuer: () => Option.some(siteUrl),
    findSigningKey: () => Option.some("fixture-signing-key"),
    signWorkerToken: async () => fixtureToken,
  });
  const t = convexTest(defineSchema(computeLauncherTables), {
    "./_generated/api.ts": async () => ({}),
    "./launcher.ts": async () => launcher,
  });
  t.registerComponent(workflow.name, schema, componentModules);

  const machines = new Set<string>();
  const removed: string[] = [];
  const created: Array<Infer<typeof createArgs.spec>> = [];
  t.registerComponent("fakeCompute", defineSchema({}), {
    "./_generated/api.ts": async () => ({}),
    "./workers.ts": async () => ({
      createBound: actionGeneric({
        args: createArgs,
        handler: (_, { spec }) => {
          const id = `${spec.pool}/${spec.name}`;
          created.push(spec);
          machines.add(id);
          return { status: "ready", resource: { id, pool: spec.pool, state: "starting" } };
        },
      }),
      getBound: actionGeneric({
        args: lookupArgs,
        handler: (_, { worker, id }) =>
          machines.has(worker) ? { status: "found", resource: { id: worker, pool: id, state: "running" } } : { status: "missing" },
      }),
      removeBound: actionGeneric({
        args: lookupArgs,
        handler: (_, { worker }) => {
          if (!machines.delete(worker)) return { status: "missing" };
          removed.push(worker);
          return { status: "removed" };
        },
      }),
    }),
  });
  await t.mutation(component.workflows.register, { graph: workflow.graph, package: { name: fixturePackage, version: "1.0.0" } });
  const task = await t.mutation(component.tasks.create, {
    workflow: workflow.name,
    event: "arrive",
    fields: { item: "fixture-item", machine: "fixture-source" },
    files: [{ name: "item.md", ref: fixtureFileRef }],
  });
  return {
    t,
    component,
    task,
    bound,
    permission,
    created,
    removed,
    async launch() {
      await t.action(makeFunctionReference<"action">("launcher:launch"), {});
      await t.finishAllScheduledFunctions(() => {});
    },
    take: (input: { worker: string; steps: Array<{ workflow: string; step: string }>; leaseMs: number }) =>
      t.run(async (ctx) => {
        const maybeRegistered = Option.fromNullOr(await ctx.runQuery(component.workflows.get, { workflow: workflow.name }));
        if (
          !(await computeTakeAllowed({
            db: ctx.db,
            device: input.worker,
            definition: workflow,
            maybeWorkerScopedPool: Option.some(pool),
            maybeRegistered,
            requirements: requirementsFor(),
            steps: input.steps,
          }))
        )
          return Option.none();
        return Option.fromNullishOr(await ctx.runMutation(component.worker.take, input));
      }),
  };
}
