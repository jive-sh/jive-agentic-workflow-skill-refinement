/**
 * Skill refinement's real Classify and Draft on a worker the platform's own launcher started: the platform's launcher,
 * compute worker and worker loop, and its workflow component, run as an organization installs them. Only what lies behind
 * a resource is fake: the compute connector that starts and removes machines, the classifier connector, the git host and
 * the writer's model connector. The organization's worker functions (`take`, `complete`, `fail`, `resourceCall`) and
 * its worker file routes are stood in for here, holding runs and files to the rules the platform's own hold them to.
 */
import { computeLauncherFunctions, computeTakeAllowed, computeLauncherTables, Resources, type SelectedModel } from "@jive-sh/workflow-platform";
import type { ComponentApi } from "@jive-sh/workflow-platform/component/_generated/component.js";
import schema from "@jive-sh/workflow-platform/component/schema.ts";
import { ComputeWorkerEnvironment, runComputeWorker } from "@jive-sh/workflow-platform/worker/compute-worker.js";
import {
  type IResourceCalls,
  type IWorkflowPlatformClient,
  PlatformCallFailed,
  type TakeInput,
  TakenStep,
  decodeRunAnswerSync,
  WorkflowPlatformClient,
} from "@jive-sh/workflow-platform/worker/platform-client.js";
import { actionGeneric, componentsGeneric, defineSchema, makeFunctionReference } from "convex/server";
import { v, type Infer } from "convex/values";
import { convexTest } from "convex-test";
import { Array, Effect, Option, Predicate, Record, Schema, pipe } from "effect";
import { FetchHttpClient } from "effect/http";
import { managedWorkerServices } from "../managed-worker";
import { resources } from "../refinement/models";
import { BARE_SERVICES, fakeWrite } from "./harness";
import { REPOSITORY } from "./fake-git-host";
import { componentModules } from "./platform-component";
import { runStoredStep, stepAfter, type StoredTask, taskAfter } from "./recorded-run";
import { choiceFor, machineOf, START, STORED_ITEMS } from "./stored-items";
import { classifyLauncherWorkflow, MACHINES, workflowName } from "./classify-launcher-workflow";

const fixturePackage = "fixture-skill-refinement";
const organization = "fixture-org";
const pool = "fixture-pool";
/** Who a run's resource calls are made as: the run's own workflow, in its organization. */
export const runOwner = { holder: `workflow:${workflowName}`, organization };
export const fixtureModule = `${fixturePackage}/workflows`;
/** A worker session as the organization issues it (`getWorkerSessionToken`): `jive_org_` and the session. */
export const fixtureToken = "jive_org_fixture";

/** What the organization bound each declared resource to; the writers the drafting group doesn't use stay unbound. */
export const bindings = {
  [MACHINES]: { provider: "compute", type: "worker", connection: "fakeCompute:fixture", instance: pool },
  jev: { provider: resources.jev.provider, type: resources.jev.type, connection: "classifier:fixture", instance: choiceFor("classify").model },
  writer1: { provider: resources.writer1.provider, type: resources.writer1.type, connection: "agentic:fixture", instance: "subscription-1" },
  skills: { provider: resources.skills.provider, type: resources.skills.type, connection: "git-host:fixture", instance: REPOSITORY.id },
} as const;
const bound: Readonly<Record<string, (typeof bindings)[keyof typeof bindings]>> = bindings;
const bindingOf = (name: string) => Record.get(bound, name);

/** The platform's own words for a call that doesn't belong to the run's taken model (`runResourceReader`). */
export const GRANT_REFUSAL = "the run did not take this inference resource";

export type FixtureStep = "classify" | "draft";
/** How the organization grants the run its `jev` classifier. */
export type JevGrant = "bound" | "missing" | "refused";
/** What an older daemon still passes its worker: the classifier settings 0.14.0 no longer reads. */
export interface OldJevSettings {
  readonly model: string;
  readonly maybeConnector: Option.Option<string>;
  readonly apiKey: () => string;
}

/** The platform's own words for a call whose arguments are over its cap (`refuseOver`), a refusal of the call itself. */
export const CALL_REFUSAL = "the call's arguments is too large";

/** A call of one resource that the organization refuses for what it asks, or that gets no answer. */
export interface FailedCall {
  readonly resource: string;
  readonly answer: "refused" | "unanswered";
}

/** What a test sets up: where the item's files go, the step the launcher starts a machine for, and the run's grants. */
export interface Scenario {
  readonly root: string;
  readonly step: FixtureStep;
  readonly jev: JevGrant;
  readonly maybeOldJevSettings: Option.Option<OldJevSettings>;
  readonly maybeFailedCall: Option.Option<FailedCall>;
}

/** One call as the connector behind a resource got it. */
export interface ConnectorCall {
  readonly run: string;
  readonly resource: string;
  readonly caller: typeof runOwner;
  readonly binding: { readonly connection: string; readonly instance: string };
  readonly module: string;
  readonly function: string;
  readonly args: Readonly<Record<string, unknown>>;
}

/** A file the organization keeps for a task: given with the task, or written by one of its runs. */
interface KeptFile {
  readonly name: string;
  readonly task: string;
  readonly maybeRun: Option.Option<string>;
  readonly bytes: Uint8Array;
}

/** A file a run wrote, under the name it gave it. */
interface WrittenFile {
  readonly run: string;
  readonly name: string;
  readonly ref: string;
}
/** A run the organization was told ended, with the files it reported for its task. */
interface CompletedRun {
  readonly run: string;
  readonly endState: string;
  readonly files: ReadonlyArray<{ readonly name: string; readonly ref: string }>;
}
/** A run of the worker's, from its take until it ends: the task it took and what the organization bound for it. */
interface TakenRun {
  readonly task: string;
  readonly step: string;
  readonly granted: Readonly<Record<string, unknown>>;
}

const WriterArgs = Schema.Struct({ system: Schema.String, prompt: Schema.String, model: Schema.String });
const GrantedBinding = Schema.Struct({ connection: Schema.String, instance: Schema.String });
/** The bound contract's request (`workers.createBound`, `getBound`, `removeBound`): whose machine it is, in which pool. */
const providerArgs = {
  connection: v.literal("fixture"),
  organization: v.literal(organization),
  id: v.literal(pool),
  owner: v.literal(runOwner.holder),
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
export type LaunchedMachine = Infer<typeof createArgs.spec>;

/** Convex's component references are proxies and reply to every generated function name. */
const isWorkflow = (value: object): value is ComponentApi => Predicate.isNotNullish(value);

/** Skill refinement's stored item, brought to `step` by its earlier steps on a machine of the test's own. */
const itemAt = async (input: Pick<Scenario, "root" | "step">) => {
  const [name, item] = Option.getOrThrow(Array.head(Object.entries(STORED_ITEMS)));
  const machine = machineOf({ root: input.root, name: `${name} on the launcher ${input.step}`, item });
  let task: StoredTask = START;
  let step = "calibrate";
  while (step !== input.step) {
    const left = await Effect.runPromise(runStoredStep({ step, task, services: machine.services, maybeModelChoice: Option.some(choiceFor(step)) }));
    task = taskAfter(task, left);
    step = Option.getOrThrow(stepAfter(left));
  }
  return { machine, task };
};

const decodeTaken = Schema.decodeUnknownEffect(TakenStep);

/**
 * Brings an item to `step`, lets the platform's launcher start a machine for it, runs the platform's compute worker on
 * that machine until it finds nothing more to take, and lets the launcher end the machine. Records everything each fake
 * connector and the organization's stand-ins were asked.
 */
export const onLauncher = async (input: Scenario) => {
  const { machine, task: stored } = await itemAt(input);
  const connectorCalls: Array<ConnectorCall> = [];
  const classifierReplies: Array<unknown> = [];
  const writerReplies: Array<unknown> = [];
  const platformCalls: Array<Parameters<IResourceCalls["call"]>[0]> = [];
  const files = new Map<string, KeptFile>();
  const fileReads: Array<{ readonly run: string; readonly ref: string; readonly allowed: boolean }> = [];
  const fileWrites: Array<WrittenFile> = [];
  const failures: Array<{ readonly run: string; readonly error: string; readonly maybeOutside: Option.Option<unknown> }> = [];
  const completes: Array<CompletedRun> = [];
  const takes = { asked: 0, idle: 0 };
  /** Every run this worker took, by id. */
  const runs = new Map<string, TakenRun>();
  const active = new Set<string>();
  const write = fakeWrite();

  const site = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      if (url.pathname !== "/worker/files") return new Response("", { status: 404 });
      const maybeRun = Option.filter(Option.fromNullOr(url.searchParams.get("run")), (run) => active.has(run));
      const isWorker = Option.contains(Option.fromNullOr(request.headers.get("authorization")), `Bearer ${fixtureToken}`);
      if (!isWorker || Option.isNone(maybeRun)) return new Response("", { status: 403 });
      const run = maybeRun.value;
      const taskOfRun = Option.getOrThrow(Option.fromUndefinedOr(runs.get(run))).task;
      if (request.method === "POST") {
        const name = Option.getOrThrow(Option.fromNullOr(url.searchParams.get("name")));
        const ref = `written-${files.size}`;
        files.set(ref, { name, task: taskOfRun, maybeRun: Option.some(run), bytes: new Uint8Array(await request.arrayBuffer()) });
        fileWrites.push({ run, name, ref });
        return Response.json({ name, ref });
      }
      const ref = Option.getOrThrow(Option.fromNullOr(url.searchParams.get("ref")));
      const maybeFile = Option.filter(Option.fromUndefinedOr(files.get(ref)), (file) => file.task === taskOfRun);
      fileReads.push({ run, ref, allowed: Option.isSome(maybeFile) });
      return Option.match(maybeFile, { onNone: () => new Response("", { status: 403 }), onSome: (file) => new Response(file.bytes) });
    },
  });

  /** The connectors behind the organization's resource calls, each answering for its own binding. */
  const connector = function* (call: ConnectorCall) {
    connectorCalls.push(call);
    if (call.resource === "skills") return yield* Effect.gen(() => machine.host.resources.call(call));
    if (call.resource === "jev") {
      const reply = yield* Effect.gen(() => machine.call(call));
      classifierReplies.push(reply);
      return reply;
    }
    if (call.resource === "writer1") {
      const { system, prompt, model } = Schema.decodeUnknownSync(WriterArgs)(call.args);
      const reply = {
        status: "generated",
        text: write({ instructions: system, prompt }),
        spend: { model, inputTokens: 3, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 4, costUsd: 0.25 },
      };
      writerReplies.push(reply);
      return reply;
    }
    return yield* Effect.fail(`no connector for ${call.resource}`);
  };

  /**
   * The machine's network, for the worker's run: the organization's site, and every other address at the fake git host,
   * which answers only for its archive host. `FetchHttpClient` uses the current `globalThis.fetch` on each request.
   */
  const originalFetch = globalThis.fetch;
  const outsideFetches: Array<string> = [];
  const machineFetch = Object.assign(
    async (...sent: Parameters<typeof fetch>) => {
      const [request] = sent;
      const { origin } = new URL(request instanceof Request ? request.url : String(request));
      if (origin === site.url.origin) return originalFetch(...sent);
      outsideFetches.push(origin);
      return machine.host.fetch(...sent);
    },
    { preconnect: originalFetch.preconnect },
  );
  const maybePreviousCloudUrl = Option.fromUndefinedOr(process.env["CONVEX_CLOUD_URL"]);
  process.env["CONVEX_CLOUD_URL"] = site.url.origin;
  globalThis.fetch = machineFetch;
  try {
    const workflow = classifyLauncherWorkflow;
    const components: Record<string, object> = componentsGeneric();
    const component = Option.getOrThrow(Option.filter(Option.fromUndefinedOr(components[workflow.name]), isWorkflow));
    const bindingsInForce = new Set(Object.keys(bindings));
    const declared = Option.getOrElse(Option.fromUndefinedOr(workflow.graph.resources), () => ({}));
    const requirementOf = (name: string) => {
      const maybeBinding = Option.filter(bindingOf(name), () => bindingsInForce.has(name));
      return Option.match(maybeBinding, {
        onNone: () => ({ name, status: "unbound" as const, reason: "the fixture bound no connection" }),
        onSome: (binding) => ({ name, status: "bound" as const, binding }),
      });
    };
    const requirementsFor = () => Object.keys(declared).map(requirementOf);
    const launcher = computeLauncherFunctions({
      module: "launcher",
      organization,
      mount: "fakeCompute",
      workerModule: "workers",
      connector: { contract: "bound" },
      workflows: [workflow],
      components,
      maybeWorkerScopedPool: Option.some(pool),
      resources: {
        requirementsFor: async () => requirementsFor(),
        findAvailableModel: async () => Option.none(),
        modelChoiceAvailable: async (_ctx, _workflow, group, given) => group.choices.some(({ resource }) => Record.has(given, resource)),
        mayRunMachine: async (_, request) => {
          const isGranted =
            request.workflow === workflow.name &&
            request.step === input.step &&
            request.resource === MACHINES &&
            request.permission === "run" &&
            request.binding.connection === bindings[MACHINES].connection &&
            request.binding.instance === bindings[MACHINES].instance;
          return isGranted;
        },
        findConnectionsOfAccount: async () => [],
      },
      readSpendingLimit: async () => ({ holds: false }),
      findOrganizationSiteUrl: () => Option.some(site.url.origin),
      getWorkerSessionToken: async () => fixtureToken,
    });
    const t = convexTest(defineSchema(computeLauncherTables), {
      "./_generated/api.ts": async () => ({}),
      "./launcher.ts": async () => launcher,
    });
    t.registerComponent(workflow.name, schema, componentModules);

    /** Each machine the compute connector holds, running until its command exits with the worker's exit code. */
    const machines = new Map<string, { readonly state: "running" } | { readonly state: "succeeded" | "failed"; readonly exitCode: number }>();
    const removed: string[] = [];
    const created: Array<LaunchedMachine> = [];
    t.registerComponent("fakeCompute", defineSchema({}), {
      "./_generated/api.ts": async () => ({}),
      "./workers.ts": async () => ({
        createBound: actionGeneric({
          args: createArgs,
          handler: (_, { spec }) => {
            const id = `${spec.pool}/${spec.name}`;
            created.push(spec);
            machines.set(id, { state: "running" });
            return { status: "ready", resource: { id, pool: spec.pool, state: "starting" } };
          },
        }),
        getBound: actionGeneric({
          args: lookupArgs,
          handler: (_, { worker, id }) =>
            Option.match(Option.fromUndefinedOr(machines.get(worker)), {
              onNone: () => ({ status: "missing" }),
              onSome: (held) => ({ status: "found", resource: { id: worker, pool: id, ...held } }),
            }),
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
    const launch = async () => {
      await t.action(makeFunctionReference<"action">("launcher:launch"), {});
      await t.finishAllScheduledFunctions(() => {});
    };
    await t.mutation(component.workflows.register, { graph: workflow.graph, package: { name: fixturePackage, version: "1.0.0" } });
    const taskFiles = Object.keys(stored.files).map((name) => ({ name, ref: `given-${name}` }));
    const task = await t.mutation(component.tasks.create, {
      workflow: workflow.name,
      event: input.step === "classify" ? "arrive" : "toDraft",
      fields: Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)))(stored.fields),
      files: taskFiles,
    });
    for (const { name, ref } of taskFiles) {
      const text = Option.getOrThrow(Record.get(stored.files, name));
      files.set(ref, { name, task, maybeRun: Option.none(), bytes: new TextEncoder().encode(text) });
    }

    // With the classifier unbound, the launcher starts no machine at all: no step of this workflow can run without it.
    bindingsInForce.delete("jev");
    await launch();
    const createdWithoutJev = created.length;
    bindingsInForce.add("jev");

    await launch();
    const launched = Option.getOrThrowWith(Array.head(created), () => new Error("the launcher started no machine"));
    const worker = `${launched.pool}/${launched.name}`;
    const environment = Schema.decodeUnknownSync(ComputeWorkerEnvironment)(launched.environment);

    /** What the organization grants a run it gives this worker, as its `take` answers. */
    const granted: Record<string, unknown> = { ...bindings };
    if (input.jev === "missing") delete granted["jev"];

    /** As the organization's `take` for a compute device: the platform's own check, then the component's take. */
    const takeFor = async (take: TakeInput) => {
      const taking = t.run(async (ctx) => {
        const maybeRegistered = Option.fromNullOr(await ctx.runQuery(component.workflows.get, { workflow: workflow.name }));
        const allowed = await computeTakeAllowed({
          db: ctx.db,
          device: `compute:${take.worker}`,
          definition: workflow,
          maybeWorkerScopedPool: Option.some(pool),
          maybeRegistered,
          requirements: requirementsFor(),
          steps: take.steps,
        });
        if (!allowed) return;
        // The organization reserves the first choice of the step's group that it bound.
        const steps = take.steps.map((one) => ({ ...one, modelChoice: choiceFor(one.step) satisfies SelectedModel }));
        return ctx.runMutation(component.worker.take, { worker: `compute:${take.worker}`, steps, leaseMs: take.leaseMs });
      });
      // Convex's answer stays in its wire form until it is out of convex-test.
      return Option.fromNullishOr(await taking);
    };
    const takeFailed = (cause: unknown) => new PlatformCallFailed({ call: "take", cause });

    const platform: IWorkflowPlatformClient = {
      *budgets() {
        return Option.none();
      },
      *takeNext(take) {
        takes.asked++;
        const maybeTaken = yield* Effect.tryPromise({ try: () => takeFor(take), catch: takeFailed });
        if (Option.isNone(maybeTaken)) {
          takes.idle++;
          return Option.none();
        }
        const decoded = yield* Effect.mapError(decodeTaken({ ...maybeTaken.value, resources: granted }), takeFailed);
        runs.set(decoded.run, { task: decoded.task.id, step: decoded.step, granted });
        active.add(decoded.run);
        return Option.some(decoded);
      },
      *complete(done) {
        const maybeRun = Option.filter(Option.fromUndefinedOr(runs.get(done.run)), () => active.has(done.run));
        if (Option.isNone(maybeRun)) return yield* Effect.fail(new PlatformCallFailed({ call: "complete", cause: "no active run of this worker" }));
        const reported = Option.getOrElse(Option.fromUndefinedOr(done.files), () => []);
        // As the organization's `complete`: every file a run reports is one stored for its own task.
        if (!reported.every(({ ref }) => Option.exists(Option.fromUndefinedOr(files.get(ref)), (file) => file.task === maybeRun.value.task))) {
          return yield* Effect.fail(new PlatformCallFailed({ call: "complete", cause: "a file reported is another task's" }));
        }
        const completing = t.mutation(component.worker.complete, {
          run: done.run,
          workflow: done.workflow,
          endState: done.endState,
          files: [...reported],
          ...Option.match(Option.fromUndefinedOr(done.fields), { onNone: () => ({}), onSome: (fields) => ({ fields }) }),
          ...Option.match(Option.fromUndefinedOr(done.note), { onNone: () => ({}), onSome: (note) => ({ note }) }),
        });
        // The component answers null while the run's result counts, or the end state its task was withdrawn to.
        const completeFailed = (cause: unknown) => new PlatformCallFailed({ call: "complete", cause });
        const maybeAnswer = yield* Effect.tryPromise({ try: async () => Option.fromNullOr(await completing), catch: completeFailed });
        completes.push({ run: done.run, endState: done.endState, files: reported });
        active.delete(done.run);
        return Option.flatMap(maybeAnswer, decodeRunAnswerSync);
      },
      *fail(failed) {
        failures.push({ run: failed.run, error: failed.error, maybeOutside: Option.fromUndefinedOr(failed.outside) });
        yield* Effect.tryPromise({
          try: () =>
            t.mutation(component.worker.fail, {
              run: failed.run,
              error: failed.error,
              ...Option.match(Option.fromUndefinedOr(failed.outside), { onNone: () => ({}), onSome: (outside) => ({ outside }) }),
            }),
          catch: (cause) => new PlatformCallFailed({ call: "fail", cause }),
        });
        active.delete(failed.run);
      },
      *heartbeat() {
        return Option.none();
      },
      heartbeatTarget: Option.none,
      *findTasks() {
        return [];
      },
      commentCalls: Option.none,
      resourceCalls() {
        return Option.some({
          *call(call) {
            platformCalls.push(call);
            const name = `${call.module}.${call.function}`;
            const unanswered = (cause: unknown) => new PlatformCallFailed({ call: `resource call ${name}`, cause });
            // `resourceCall` refuses by throwing, with a tag the worker's client turns into `ResourceCallRefused`.
            const { resource } = call;
            const refused = (tag: string, message: string) => new Resources.ResourceCallRefused({ resource, call: name, refusal: { tag, message } });
            const maybeFailed = Option.filter(input.maybeFailedCall, (one) => one.resource === call.resource);
            const fails = (answer: FailedCall["answer"]) => Option.exists(maybeFailed, (one) => one.answer === answer);
            // As the organization's `resourceCall`: the run is this worker's and still running, and the resource is bound to it.
            const maybeRun = Option.filter(Option.fromUndefinedOr(runs.get(call.run)), () => active.has(call.run));
            if (Option.isNone(maybeRun)) return yield* Effect.fail(refused("RunNotYours", "that run isn't this worker's"));
            const maybeBinding = Option.flatMap(Record.get(maybeRun.value.granted, call.resource), Schema.decodeUnknownOption(GrantedBinding));
            if (Option.isNone(maybeBinding)) return { status: "refused", reason: "the resource is not bound" };
            if (call.resource === "jev" && input.jev === "refused") return { status: "refused", reason: GRANT_REFUSAL };
            if (fails("refused")) return yield* Effect.fail(refused("WorkerRequestTooLarge", CALL_REFUSAL));
            if (fails("unanswered")) return yield* Effect.fail(unanswered("the organization's server could not be reached"));
            const answered = Effect.gen(() => connector({ ...call, caller: runOwner, binding: maybeBinding.value }));
            return yield* Effect.mapError(answered, unanswered);
          },
        });
      },
    };

    const services = Option.match(input.maybeOldJevSettings, {
      onNone: () => managedWorkerServices(BARE_SERVICES),
      onSome: (jev) => managedWorkerServices({ ...BARE_SERVICES, jev }),
    });
    const maybeRan = await Effect.runPromise(
      pipe(
        Effect.gen(() =>
          runComputeWorker({
            environment,
            importWorkflowModule: async (specifier) => (specifier === fixtureModule ? { workflow } : {}),
          }),
        ),
        Effect.provideService(WorkflowPlatformClient, platform),
        Effect.provide(services),
        Effect.provide(FetchHttpClient.layer),
        Effect.timeoutOption("20 seconds"),
      ),
    );
    // The machine's command is the compute worker: it exits 0 once no task is left for it (`runComputeWorker`).
    if (Option.isSome(maybeRan)) machines.set(worker, { state: "succeeded", exitCode: 0 });
    const machinesBeforeCleanup = [...machines.keys()];
    await launch();
    const after = Option.getOrThrow(Option.fromNullOr(await t.query(component.tasks.get, { task })));
    /** What the organization's file route answers `run` for `ref` now, with the worker's own token. */
    const readAs = async (run: string, ref: string) => {
      const url = `${site.url.origin}/worker/files?run=${encodeURIComponent(run)}&ref=${encodeURIComponent(ref)}`;
      const response = await fetch(url, { headers: { authorization: `Bearer ${fixtureToken}` } });
      return response.status;
    };
    const readLater = async (written: WrittenFile) => ({
      ...written,
      byWriter: await readAs(written.run, written.ref),
      byAnother: await readAs("another-run", written.ref),
    });
    const laterReads = await Promise.all(fileWrites.map(readLater));
    return {
      task,
      stored,
      createdWithoutJev,
      created,
      removed,
      worker,
      environment,
      launchedEnvironment: launched.environment,
      maybeRan,
      takes,
      runs: [...runs.keys()],
      platformCalls,
      connectorCalls,
      classifierReplies,
      writerReplies,
      files,
      fileReads,
      fileWrites,
      failures,
      completes,
      machinesBeforeCleanup,
      after,
      laterReads,
      outsideFetches,
    };
  } finally {
    globalThis.fetch = originalFetch;
    if (Option.isNone(maybePreviousCloudUrl)) delete process.env["CONVEX_CLOUD_URL"];
    else process.env["CONVEX_CLOUD_URL"] = maybePreviousCloudUrl.value;
    await site.stop(true);
  }
};
