import { ConvexHttpClient } from "convex/browser";
import { makeFunctionReference } from "convex/server";
import { AgentRunner as Agents, computeResourcesOf, FileStore as Files, Resources, Tasks, type WorkflowGraph } from "@jive-sh/workflow-platform";
// The worker loop's own modules, not its index, whose file store needs `node:crypto`: this module is bundled into Convex
// with the workflows, from the package's root.
import { ConvexWorkflowPlatformClient, WORKER_FUNCTION_DEFAULTS, WorkflowPlatformClient } from "@jive-sh/workflow-platform/worker/platform-client.js";
import { WORKER_DEFAULTS, workOnce, type WorkerOptions } from "@jive-sh/workflow-platform/worker/worker.js";
import { Effect, Equal, Layer, Option, pipe } from "effect";
import { type IMachineCache, JUDGE_BASELINES, RefinementMachine, type IRefinementMachine } from "./env";
import { findItem, type ManagedTurn, StepEnd, withoutAddressesOrCredentials } from "./managed-turn";
import { modelGroups } from "./refinement/models";
import { writerBillingFailure } from "./writer/failure";
import { SelectedWriter, writerOn } from "./writer/impl";
import { WriterError, type MachineWriter } from "./writer/interface";

interface RunFiles {
  read(file: { readonly name: string; readonly ref: string }): Promise<Uint8Array>;
  write(input: { readonly name: string; readonly bytes: Uint8Array }): Promise<{ readonly name: string; readonly ref: string }>;
}

const functions = {
  ...WORKER_FUNCTION_DEFAULTS,
  take: makeFunctionReference<"mutation">("workers:take"),
  complete: makeFunctionReference<"mutation">("workers:complete"),
  fail: makeFunctionReference<"mutation">("workers:fail"),
  heartbeat: makeFunctionReference<"mutation">("workers:heartbeat"),
  findTasks: makeFunctionReference<"query">("workers:findTasks"),
  // No `budgets` read before a take: the daemon's live wait already leaves out steps with no room in their budget, and
  // `take` checks the budget again. On the timer, a take at a budget of 0 gives nothing but still keeps the model report.
  // Each step's `Resources` calls, the skills repository's included, go to the organization as the step's run.
  maybeResourceCall: Option.some(makeFunctionReference<"action">("workers:resourceCall")),
};

type BoundModel = Agents.BoundInference;
/** A worker instance names a model. A connector instance names the subscription the run reserved. */
const isGranted = (bound: BoundModel, selected: typeof SelectedWriter.Service) =>
  Option.exists(
    selected.maybeChoice,
    (choice) =>
      choice.resource === bound.resource &&
      Option.contains(bound.maybeModel, choice.model) &&
      bound.binding.provider === "agentic" &&
      bound.binding.type === "generative-inference" &&
      (bound.binding.connection === "worker"
        ? Option.isNone(selected.maybeConnectorBinding) && choice.model === bound.binding.instance
        : Option.exists(selected.maybeConnectorBinding, (binding) => Equal.equals(binding, bound.binding))),
  );

/** Both kinds of writer use the same transcript and spend accounting. */
const agentRunnerOn = (input: { readonly writer: MachineWriter; readonly writeTranscript: RunFiles["write"] }): Agents.IAgentRunner => {
  const machineWriter = writerOn(input.writer);
  const runner = (maybeBound: Option.Option<BoundModel>): Agents.IAgentRunner => ({
    maybeForResource: Option.none(),
    *run(call) {
      if (call.files.length > 0 || call.tools.kind !== "none") {
        return yield* Effect.fail(new Agents.AgentRunFailed({ cause: "Skill refinement only supports agent calls without tools or attached files" }));
      }
      const maybeSelected = yield* Effect.serviceOption(SelectedWriter);
      const maybeChoice = Option.flatMap(maybeSelected, (selected) => selected.maybeChoice);
      if (
        Option.match(maybeBound, {
          onNone: () => Option.exists(maybeSelected, (selected) => Option.isSome(selected.maybeConnectorBinding)),
          onSome: (bound) => !Option.exists(maybeSelected, (selected) => isGranted(bound, selected)),
        })
      ) {
        return yield* Effect.fail(new Agents.AgentRunFailed({ cause: "The writer does not match this worker's model grant" }));
      }
      const selected = Option.getOrElse(maybeSelected, () => machineWriter);
      const maybeInstructions = call.maybeInstructions;
      const system = Option.getOrElse(maybeInstructions, () => "");
      const write = Effect.gen(() => selected.write({ system, prompt: call.prompt }));
      const written = yield* pipe(
        Option.match(
          Option.filter(maybeBound, ({ binding }) => binding.connection !== "worker"),
          {
            onNone: () => write,
            onSome: ({ resources }) => Effect.provideService(write, Resources.Resources, resources),
          },
        ),
        Effect.mapError((cause) => {
          // A selected machine subscription supplies its writer directly and can bypass writerOn.
          if (cause instanceof WriterError) {
            const failure = Option.getOrElse(writerBillingFailure("writer", cause.reason), () => cause);
            return new Agents.AgentRunFailed({ cause: failure });
          }
          return new Agents.AgentRunFailed({ cause });
        }),
      );
      const transcript = yield* Effect.tryPromise({
        try: () =>
          input.writeTranscript({
            name: "agent-" + crypto.randomUUID() + ".json",
            bytes: new TextEncoder().encode(
              JSON.stringify({
                ...Option.match(maybeInstructions, { onNone: () => ({}), onSome: (instructions) => ({ instructions }) }),
                prompt: call.prompt,
                reply: written.text,
              }),
            ),
          }),
        catch: (cause) => new Agents.AgentRunFailed({ cause }),
      });
      const { spend } = written;
      return {
        output: written.text,
        agent: Option.match(maybeChoice, { onNone: () => spend.model, onSome: (choice) => choice.model }),
        maybeUsage: written.maybeUsage,
        transcript,
        stoppedAtTurnLimit: false,
        spend: {
          fresh: spend.inputTokens,
          cacheWrite: spend.cacheWriteTokens,
          cacheRead: spend.cacheReadTokens,
          output: spend.outputTokens,
          requests: 1,
          costUsd: spend.costUsd,
        },
      };
    },
  });
  return { ...runner(Option.none()), maybeForResource: Option.some((bound) => runner(Option.some(bound))) };
};

/** Accepted from existing package callers during the daemon's version handoff. The run selects its classifier. */
interface JevConfig {
  readonly maybeConnector: Option.Option<string>;
  readonly apiKey?: () => string;
  readonly model: string;
}

/**
 * The daemon supplies local subscriptions. The platform gives each claimed run its own access to the skills repository
 * and its declared connector resources.
 */
export const managedWorkerServices = (input: {
  readonly machine: Omit<IRefinementMachine, "jevModel" | "maybeBindings" | "maybeWriters">;
  readonly jev?: JevConfig;
  readonly writer: MachineWriter;
  readonly writeTranscript: RunFiles["write"];
}) =>
  Layer.mergeAll(
    Layer.succeed(RefinementMachine, {
      ...input.machine,
      jevModel: modelGroups.checking.choices[0].model,
      maybeBindings: Option.some({ selectionFor: input.writer.selectionFor }),
      maybeWriters: input.writer.maybeSelection,
    }),
    Layer.succeed(Agents.AgentRunner, agentRunnerOn(input)),
  );

/**
 * The steps a long-lived machine takes: every code and agent step but those on a compute resource, which the
 * organization's launcher runs on machines of their own. Pure.
 */
export const longLivedSteps = (
  workflows: ReadonlyArray<{ readonly name: string; readonly graph: WorkflowGraph; readonly runnableSteps: Readonly<Record<string, unknown>> }>,
) =>
  workflows.flatMap((workflow) => {
    const onCompute = new Set(computeResourcesOf(workflow.graph).flatMap((r) => r.steps));
    return Object.keys(workflow.runnableSteps)
      .filter((step) => !onCompute.has(step))
      .map((step) => ({ workflow: workflow.name, step }));
  });

/**
 * A single platform turn. The daemon supplies machine services and a fresh token for each request. It says which step it
 * took and how that step's run ended: the reason a failed run gives keeps no address, and neither the deployment's host
 * nor any token the turn was handed.
 */
export const managedWorkerTurn = (input: {
  readonly deployment: URL;
  readonly worker: string;
  /** The models this machine can serve now. With none, the worker still takes timer turns. */
  readonly modelOffers: Option.Option.Value<WorkerOptions["maybeModelOffers"]>;
  readonly token: () => Promise<string>;
  readonly filesForRun: (run: string) => RunFiles;
  readonly request: typeof fetch;
}) =>
  Effect.gen(function* () {
    if (input.deployment.protocol !== "https:" || input.deployment.username !== "" || input.deployment.password !== "") {
      return yield* Effect.fail(new Error("Worker requires a configured HTTPS deployment"));
    }
    const origin = input.deployment.origin;
    const { workflows } = yield* Effect.promise(() => import("./generated/workflows"));
    const handedOut: Array<string> = [];
    const token = async () => {
      const issued = await input.token();
      handedOut.push(issued);
      return issued;
    };
    const client = new ConvexHttpClient(origin, { logger: false, fetch: deploymentFetch({ origin, token, request: input.request }) });
    // The report that reached the organization last: the worker reports a run's end once, or its failure after that.
    let maybeReported = Option.none<StepEnd>();
    class WorkerClient extends ConvexWorkflowPlatformClient {
      override heartbeatTarget() {
        return Option.none();
      }
      override *takeNext(args: Parameters<ConvexWorkflowPlatformClient["takeNext"]>[0]) {
        const packageVersions = Object.fromEntries(workflows.map((workflow) => [workflow.name, Option.getOrThrow(workflow.package).version]));
        return yield* super.takeNext({ ...args, packageVersions });
      }
      override *complete(args: Parameters<ConvexWorkflowPlatformClient["complete"]>[0]) {
        yield* super.complete(args);
        maybeReported = Option.some(StepEnd.Completed({ endState: args.endState }));
      }
      override *fail(args: Parameters<ConvexWorkflowPlatformClient["fail"]>[0]) {
        yield* super.fail(args);
        const withheld = [input.deployment.host, ...handedOut];
        maybeReported = Option.some(StepEnd.Failed({ reason: withoutAddressesOrCredentials({ text: args.error, withheld }) }));
      }
    }
    const result = yield* Effect.gen(() =>
      workOnce({
        ...WORKER_DEFAULTS,
        worker: input.worker,
        workflows,
        maybeSteps: Option.some(longLivedSteps(workflows)),
        leaseMs: 120_000,
        maybeModelOffers: Option.some(input.modelOffers),
        maybeFileStoreOf: Option.some(({ run }) => storeOf(input.filesForRun(run))),
      }),
    ).pipe(
      Effect.provideService(WorkflowPlatformClient, new WorkerClient(client, functions)),
      // The platform replaces this with its run-bound Tasks service after claiming a step.
      Effect.provideService(Tasks.Tasks, {
        *find() {
          return yield* Effect.fail(new Tasks.TasksCallFailed({ cause: UNCLAIMED }));
        },
      }),
      // And this with the store of the run it claimed (`fileStoreOf`).
      Effect.provideService(Files.FileStore, storeOf({ read: refuseUnclaimed, write: refuseUnclaimed })),
    );
    if (result._tag === "Idle") return { maybeStep: Option.none(), maybeInstalledTask: Option.none() } satisfies ManagedTurn;
    const { taken } = result;
    const end = Option.getOrElse(maybeReported, () => StepEnd.Unreported());
    const isInstalled = taken.workflow === "skillRefinement" && end._tag === "Completed" && end.endState === "installed";
    return {
      maybeStep: Option.some({ workflow: taken.workflow, step: taken.step, run: taken.run, maybeItem: findItem(taken.task.fields), end }),
      maybeInstalledTask: Option.liftPredicate(taken.task.id, () => isInstalled),
    } satisfies ManagedTurn;
  });

const UNCLAIMED = "Worker turn has no claimed run";
const refuseUnclaimed = () => Promise.reject(new Error(UNCLAIMED));

/** One run's files as the platform's file store. */
const storeOf = (files: RunFiles): Files.IFileStore => ({
  *read(file) {
    return yield* Effect.tryPromise({ try: () => files.read(file), catch: (cause) => new Files.FileStoreError({ file: file.name, cause }) });
  },
  *write(file) {
    return yield* Effect.tryPromise({ try: () => files.write(file), catch: (cause) => new Files.FileStoreError({ file: file.name, cause }) });
  },
});

/** Requests to one deployment only, each with a fresh token, that follow no redirect and give up after 15 seconds. */
export const deploymentFetch = (input: { readonly origin: string; readonly token: () => Promise<string>; readonly request: typeof fetch }): typeof fetch =>
  Object.assign(
    async (...[url, ...init]: Parameters<typeof fetch>) => {
      const target = new URL(url instanceof Request ? url.url : url);
      if (target.origin !== input.origin) throw new Error("Worker request left the configured deployment");
      const sent: RequestInit = Object.assign({}, ...init);
      const headers = new Headers(Option.getOrElse(Option.fromUndefinedOr(sent.headers), () => ({})));
      headers.set("authorization", "Bearer " + (await input.token()));
      return input.request(url, { ...sent, headers, redirect: "error", signal: AbortSignal.timeout(15_000) });
    },
    { preconnect: input.request.preconnect },
  );

/** A cache in a folder of the machine (`root`), each key a file under it. Bun's own file calls, so no Node module is imported. */
export const folderCache = (root: string): IMachineCache => ({
  *read(key) {
    const file = Bun.file(`${root}/${key}`);
    return (yield* Effect.promise(() => file.exists())) ? Option.some(yield* Effect.promise(() => file.text())) : Option.none();
  },
  *write(input) {
    yield* Effect.promise(() => Bun.write(`${root}/${input.key}`, input.text));
  },
});

export const runManagedTurn = async (
  input: Parameters<typeof managedWorkerTurn>[0] & {
    /** The machine's folder for the workflow's caches, never synced. */
    readonly cacheRoot: string;
    readonly jev?: JevConfig;
    readonly writer: MachineWriter;
  },
) => {
  let maybeFiles = Option.none<RunFiles>();
  return Effect.runPromise(
    managedWorkerTurn({
      ...input,
      filesForRun: (run) => {
        const files = input.filesForRun(run);
        maybeFiles = Option.some(files);
        return files;
      },
    }).pipe(
      Effect.provide(
        managedWorkerServices({
          machine: {
            cache: folderCache(input.cacheRoot),
            writerModel: input.writer.runsOn,
            name: input.worker,
            now: () => Date.now() / 1000,
            baselines: JUDGE_BASELINES,
          },
          writer: input.writer,
          writeTranscript: async (transcript) => {
            const files = Option.getOrThrowWith(maybeFiles, () => new Error(UNCLAIMED));
            return files.write(transcript);
          },
        }),
      ),
    ),
  );
};
