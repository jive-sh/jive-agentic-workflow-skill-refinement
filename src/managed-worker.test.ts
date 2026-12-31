import { SelectedWriter } from "./writer/impl";
import { connectorWriter } from "./writer/connector";
import { expect, test } from "bun:test";
import { Effect, Layer, Option, Result, Schema } from "effect";
import manifest from "../package.json";
import { modelGroups, resources } from "./refinement";
import { AgentRunner as Agents, TaskSchema, Workflow } from "@jive-sh/workflow-platform";
import { deploymentFetch, longLivedSteps, managedWorkerServices, managedWorkerTurn } from "./managed-worker";
import { workflows } from "./generated/workflows";
import { AgentRunner } from "./platform";
import { BARE_SERVICES, BARE_WRITER } from "./testing/harness";
import { DEPLOYMENT, fakeDeployment, TOKEN } from "./testing/fake-deployment";

const SPEND = { model: "writer", inputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 2, costUsd: 0.03 };

test.each([
  {
    name: "measured subscription charge",
    maybeUsage: Option.some([{ unit: "percent", provider: "fixture", model: "writer", subscription: "Team", window: "week", value: 0.2 }] as const),
  },
  { name: "unavailable measurement", maybeUsage: Option.none() },
])("the managed worker preserves a $name independently of list price", async ({ maybeUsage }) => {
  const services = managedWorkerServices({
    ...BARE_SERVICES,
    writer: { ...BARE_WRITER, write: async () => ({ written: { text: "reply", spend: SPEND, maybeUsage } }) },
  });
  const result = await Effect.runPromise(
    Effect.gen(function* () {
      return yield* (yield* AgentRunner).run({ ...Agents.RUN_DEFAULTS, prompt: "question", files: [] });
    }).pipe(Effect.provide(services)),
  );
  expect(result.maybeUsage).toEqual(maybeUsage);
  expect(result.spend.costUsd).toBe(0.03);
});

/** A runner no turn of these tests may bind or run. */
const forbiddenRunner = Layer.succeed(AgentRunner, {
  maybeForResource: Option.some(() => {
    throw new Error("An unoffered connector must never be bound");
  }),
  *run() {
    return yield* Effect.die("An unoffered connector must never run");
  },
});

test.each([
  { name: "an idle turn", mismatched: false },
  { name: "a claim with a different connector for the same model", mismatched: true },
])("a managed worker sends authenticated offers and handles $name", async ({ mismatched }) => {
  const offer = { ...modelGroups.drafting.choices[3], connector: "Writer", available: true };
  const unexpected = () => {
    throw new Error("No files may be read or written");
  };
  const claim = JSON.stringify({
    workflow: "skillRefinement",
    step: "ab",
    run: "run",
    task: { id: "task", fields: { item: "fixture", machine: "device" }, files: [], notes: [] },
    modelChoice: { ...modelGroups.drafting.choices[3], connector: "Different" },
    resources: { writer4: { provider: "agentic", type: "generative-inference", connection: "worker", instance: offer.model } },
  });
  const deployment = fakeDeployment(Option.liftPredicate(claim, () => mismatched));
  const turn = managedWorkerTurn({
    *modelOffers() {
      return [offer];
    },
    deployment: new URL(DEPLOYMENT),
    worker: "device",
    token: async () => TOKEN,
    filesForRun: () => ({ read: unexpected, write: unexpected }),
    request: deployment.request,
  }).pipe(Effect.provide(Layer.merge(managedWorkerServices(BARE_SERVICES), forbiddenRunner)));
  const turned = await Effect.runPromise(turn);
  expect(turned.maybeInstalledTask).toEqual(Option.none());
  // The refused claim is a failed run of its step; an idle turn took no step.
  expect(Option.map(turned.maybeStep, ({ end, ...took }) => ({ ...took, ended: end._tag }))).toEqual(
    Option.liftPredicate(
      { workflow: "skillRefinement", step: "ab", run: "run", maybeItem: Option.some("fixture"), ended: "Failed" as const },
      () => mismatched,
    ),
  );
  expect(deployment.sentTo("workers:take")).toMatchObject({
    worker: "device",
    leaseMs: 120_000,
    steps: longLivedSteps(workflows),
    packageVersions: { skillRefinement: manifest.version },
    modelGroups: true,
    modelOffers: [{ ...offer, workflow: "skillRefinement" }],
  });
  // An idle turn makes one call of the organization, its take: no budgets read before it.
  expect(deployment.paths()).toEqual(mismatched ? ["workers:take", "workers:fail"] : ["workers:take"]);
  if (mismatched) {
    expect(deployment.sentTo("workers:fail")).toMatchObject({
      error: expect.stringContaining("bound inference resource"),
      measurements: { spend: { requests: 0 } },
    });
  }
});

test("a turn on the timer at a budget of 0 still takes with its offers, so the organization keeps its model report", async () => {
  // Only a machine asking on the timer meets a budget of 0: the live wait leaves those steps out.
  const offer = { ...modelGroups.drafting.choices[3], connector: "Writer", available: true };
  const unexpected = () => {
    throw new Error("No files may be read or written");
  };
  const deployment = fakeDeployment(Option.none(), {
    maybeResourceCall: Option.none(),
    refused: {},
    budgets: [{ workflow: "skillRefinement", budgets: { agents: 0, cpu: 0 } }],
  });
  const turned = await Effect.runPromise(
    managedWorkerTurn({
      *modelOffers() {
        return [offer];
      },
      deployment: new URL(DEPLOYMENT),
      worker: "device",
      token: async () => TOKEN,
      filesForRun: () => ({ read: unexpected, write: unexpected }),
      request: deployment.request,
    }).pipe(Effect.provide(Layer.merge(managedWorkerServices(BARE_SERVICES), forbiddenRunner))),
  );
  expect(turned.maybeStep).toEqual(Option.none());
  expect(deployment.paths()).toEqual(["workers:take"]);
  expect(deployment.sentTo("workers:take")).toMatchObject({
    steps: longLivedSteps(workflows),
    modelOffers: [{ ...offer, workflow: "skillRefinement" }],
  });
});

test("a request that would leave the deployment is refused before a token is made", async () => {
  const never = () => {
    throw new Error("no token and no request may be made");
  };
  const request = deploymentFetch({ origin: DEPLOYMENT, token: never, request: Object.assign(never, { preconnect: fetch.preconnect }) });
  await expect(request("https://elsewhere.convex.cloud/api/query")).rejects.toThrow("Worker request left the configured deployment");
});

test("a long-lived machine takes every step of these workflows but those on a compute resource", () => {
  const task = TaskSchema.make({ fields: Schema.Struct({ n: Schema.Finite }) });
  const split = Workflow.make({
    ...Workflow.WORKFLOW_DEFAULTS,
    name: "split",
    task,
    endStates: ["done"],
    budgets: { agents: 1, cpu: 1 },
    modelGroups,
    resources: { ...resources, machines: { provider: "compute", type: "worker" } },
    events: { arrive: { ...Workflow.EVENT_DEFAULTS, kind: "task" } },
    steps: (step) => ({
      onMachine: step.code({
        ...Workflow.STEP_DEFAULTS,
        endStates: ["ok"],
        access: { ...Workflow.NO_ACCESS, resources: ["machines"] },
        run: function* () {
          return Workflow.outcome("ok");
        },
      }),
      here: step.agent({
        ...Workflow.STEP_DEFAULTS,
        modelGroup: "drafting",
        endStates: ["ok"],
        run: function* () {
          return Workflow.outcome("ok");
        },
      }),
    }),
    lines: [
      { ...Workflow.LINE_DEFAULTS, from: { event: "arrive" }, to: { step: "onMachine" } },
      { ...Workflow.LINE_DEFAULTS, from: { step: "onMachine", endState: "ok" }, to: { step: "here" } },
      { ...Workflow.LINE_DEFAULTS, from: { step: "here", endState: "ok" }, to: { end: "done" } },
    ],
  });
  expect(longLivedSteps([split])).toEqual([{ workflow: "split", step: "here" }]);
  // Today no step of skill refinement is on a compute resource, so the long-lived machine takes them all.
  expect(
    longLivedSteps(workflows)
      .map((s) => `${s.workflow}.${s.step}`)
      .sort(),
  ).toEqual([
    "skillRefinement.ab",
    "skillRefinement.calibrate",
    "skillRefinement.choose",
    "skillRefinement.classify",
    "skillRefinement.draft",
    "skillRefinement.install",
    "skillRefinement.judge",
    "skillRefinement.requeueDue",
    "skillRefinement.retire",
  ]);
});

const CHOICE = { ...modelGroups.drafting.choices[0], connector: "Primary" };
const SUBSCRIPTION = { provider: "agentic", type: "generative-inference", connection: "models:primary", instance: "team" };
const GENERATED = { status: "generated", text: "answer", spend: { ...SPEND, model: CHOICE.model } };

test("rebinding the same writer invalidates its A/B baseline without exposing a subscription ID", () => {
  const key = connectorWriter(CHOICE, SUBSCRIPTION).tool;
  expect(connectorWriter(CHOICE, { ...SUBSCRIPTION }).tool).toBe(key);
  expect(connectorWriter(CHOICE, { ...SUBSCRIPTION, instance: "other" }).tool).not.toBe(key);
  expect(connectorWriter(CHOICE, { ...SUBSCRIPTION, connection: "models:other" }).tool).not.toBe(key);
  expect(key).not.toMatch(/models:primary|team/);
});

/** Call the bound runner with extra properties from an untyped caller. Only the platform supplies routing arguments. */
const throughConnector = async (reply: unknown, binding: Agents.BoundInference["binding"] = SUBSCRIPTION) => {
  const requests: Array<Parameters<Agents.BoundInference["resources"]["call"]>[0]> = [];
  const transcriptNames: string[] = [];
  const services = managedWorkerServices({
    ...BARE_SERVICES,
    writeTranscript: async ({ name }) => {
      transcriptNames.push(name);
      return { name, ref: name };
    },
  });
  const selected = { ...connectorWriter(CHOICE, SUBSCRIPTION), maybeChoice: Option.some(CHOICE), maybeConnectorBinding: Option.some(SUBSCRIPTION) };
  const call = Effect.gen(function* () {
    const bind = Option.getOrThrow((yield* AgentRunner).maybeForResource);
    const runner = bind({
      binding,
      resource: CHOICE.resource,
      maybeModel: Option.some(CHOICE.model),
      resources: {
        *call(input) {
          requests.push(input);
          return reply;
        },
      },
    });
    const injected = {
      ...Agents.RUN_DEFAULTS,
      files: [],
      prompt: "request",
      maybeInstructions: Option.some("instructions"),
      model: "substitute",
      id: "another-account",
      connection: "different",
      caller: { organization: "other" },
    };
    return yield* runner.run(injected);
  }).pipe(Effect.provide(services), Effect.provideService(SelectedWriter, selected));
  return { result: await Effect.runPromise(Effect.result(call)), requests, transcriptNames };
};

test("a worker cannot override the claim's model, id, connection or caller", async () => {
  const { result, requests, transcriptNames } = await throughConnector(GENERATED);
  expect(requests).toEqual([{ resource: CHOICE.resource, module: "inference", function: "generate", args: { system: "instructions", prompt: "request" } }]);
  expect(Result.getOrThrow(result)).toMatchObject({ agent: CHOICE.model, output: "answer", maybeUsage: Option.none() });
  expect(transcriptNames).toHaveLength(1);
});

test.each([
  { ...SUBSCRIPTION, instance: "different" },
  { ...SUBSCRIPTION, connection: "models:other" },
  { ...SUBSCRIPTION, connection: "worker", instance: CHOICE.model },
  { ...SUBSCRIPTION, provider: "classifier", type: "classifier" },
])("a changed binding cannot dispatch the pinned writer on %p", async (binding) => {
  const { result, requests, transcriptNames } = await throughConnector(GENERATED, binding);
  expect(Result.isFailure(result)).toBe(true);
  expect(requests).toEqual([]);
  expect(transcriptNames).toEqual([]);
});

test.each([
  { ...GENERATED, spend: { ...GENERATED.spend, model: "substitute" } },
  { ...GENERATED, spend: { ...GENERATED.spend, inputTokens: -1 } },
  { ...GENERATED, spend: { ...GENERATED.spend, costUsd: Infinity } },
  { ...GENERATED, usage: [{ unit: "usd", provider: "fixture", value: 2, model: "substitute" }] },
  { ...GENERATED, usage: [{ unit: "percent", provider: "fixture", value: 2, model: CHOICE.model, subscription: "private@example.test", window: "week" }] },
  { ...GENERATED, token: "private" },
])("an invalid generation reply is refused without writing a transcript or retrying %p", async (reply) => {
  const { result, requests, transcriptNames } = await throughConnector(reply);
  const failure = Option.getOrThrow(Result.getFailure(result));
  expect(failure.message).toContain("The model connector returned an invalid reply");
  expect(failure.message).not.toContain("private");
  expect(requests).toHaveLength(1);
  expect(transcriptNames).toEqual([]);
});

const selectedWriter = (maybeChoice: (typeof SelectedWriter.Service)["maybeChoice"]) => ({
  maybeChoice,
  maybeConnectorBinding: Option.none(),
  *write() {
    const spend = { model: "fixture", inputTokens: 7, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 3, costUsd: 0.04 };
    return { text: "selected", spend, maybeUsage: Option.none() };
  },
});

test("a selected writer stays on the metered agent path for the whole comparison", async () => {
  const transcripts: string[] = [];
  const services = managedWorkerServices({
    ...BARE_SERVICES,
    writeTranscript: async ({ name, bytes }) => {
      transcripts.push(new TextDecoder().decode(bytes));
      return { name, ref: name };
    },
  });
  const result = await Effect.runPromise(
    Effect.gen(function* () {
      return yield* (yield* AgentRunner).run({ ...Agents.RUN_DEFAULTS, prompt: "compare", files: [] });
    }).pipe(Effect.provide(services), Effect.provideService(SelectedWriter, selectedWriter(Option.none()))),
  );
  expect(result.agent).toBe("fixture");
  expect(result.spend).toMatchObject({ fresh: 7, output: 3, costUsd: 0.04 });
  expect(transcripts).toEqual(['{"prompt":"compare","reply":"selected"}']);
});

const BOUND = {
  resource: CHOICE.resource,
  maybeModel: Option.some(CHOICE.model),
  binding: { provider: "agentic", type: "generative-inference", connection: "worker", instance: CHOICE.model },
  resources: {
    *call() {
      return yield* Effect.die("the machine's own writer makes no remote call");
    },
  },
};
test.each([
  { name: "the claim's own model", bound: BOUND, maybeChoice: Option.some(CHOICE), isGranted: true },
  { name: "a writer no claim selected", bound: BOUND, maybeChoice: Option.none(), isGranted: false },
  { name: "another resource", bound: { ...BOUND, resource: "writer2" }, maybeChoice: Option.some(CHOICE), isGranted: false },
  { name: "another model", bound: { ...BOUND, maybeModel: Option.some("other") }, maybeChoice: Option.some(CHOICE), isGranted: false },
  {
    name: "a binding of the organization's own",
    bound: { ...BOUND, binding: { ...BOUND.binding, connection: "anthropic" } },
    maybeChoice: Option.some(CHOICE),
    isGranted: false,
  },
  {
    name: "a binding to another model",
    bound: { ...BOUND, binding: { ...BOUND.binding, instance: "other" } },
    maybeChoice: Option.some(CHOICE),
    isGranted: false,
  },
])("a bound runner answers on $name only when the claim granted it", async ({ bound, maybeChoice, isGranted }) => {
  const answer = await Effect.runPromise(
    Effect.gen(function* () {
      const maybeBind = (yield* AgentRunner).maybeForResource;
      const runner = Option.getOrThrow(Option.map(maybeBind, (bind) => bind(bound)));
      return yield* runner.run({ ...Agents.RUN_DEFAULTS, prompt: "compare", files: [] });
    }).pipe(
      Effect.map(({ agent }) => agent),
      Effect.catchTag("AgentRunFailed", (failed) => Effect.succeed(String(failed.cause))),
      Effect.provide(managedWorkerServices(BARE_SERVICES)),
      Effect.provideService(SelectedWriter, selectedWriter(maybeChoice)),
    ),
  );
  expect(answer).toBe(isGranted ? CHOICE.model : "The writer does not match this worker's model grant");
});

test.each([
  { name: "tools", tools: { kind: "reading", folder: ".", maxTurns: 1 }, files: [] },
  { name: "a file", tools: { kind: "none" }, files: [{ name: "item.md", ref: "item" }] },
] as const)("a call with $name never reaches a writer", async ({ tools, files }) => {
  const call: Agents.AgentRunInput = { ...Agents.RUN_DEFAULTS, prompt: "read it", files, tools };
  const refused = await Effect.runPromise(
    Effect.flip(
      Effect.gen(function* () {
        return yield* (yield* AgentRunner).run(call);
      }),
    ).pipe(Effect.provide(managedWorkerServices(BARE_SERVICES))),
  );
  expect(refused.message).toContain("only supports agent calls without tools or attached files");
});
