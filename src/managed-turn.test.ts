/**
 * One turn of the managed worker against a deployment that answers as the organization's does: what it asks for, what it sends
 * back and under whose token, and which task it reports as installed.
 */
import { afterAll, expect, test } from "bun:test";
import { Array, Effect, Layer, Option, Record, Result, Schema } from "effect";
import type { GenerationResult } from "jive-resource-provider-agentic";
import fs from "node:fs";
import path from "node:path";
import { type IMachineCache, RefinementMachine } from "./env";
import { skillRefinement } from "./generated/skillRefinement";
import { findItem, StepEnd, withoutAddressesOrCredentials } from "./managed-turn";
import { managedWorkerServices, managedWorkerTurn } from "./managed-worker";
import { AgentRunner } from "./platform";
import { resources } from "./refinement";
import { DEPLOYMENT, fakeDeployment, TOKEN } from "./testing/fake-deployment";
import { REPOSITORY } from "./testing/fake-git-host";
import { runStoredStep, stepAfter, type StoredTask, taskAfter } from "./testing/recorded-run";
import { BARE_SERVICES, BARE_WRITER, BETTER, fakeWrite } from "./testing/harness";
import { choiceFor, machineOf, START, STORED_ITEMS } from "./testing/stored-items";
import { WriterError } from "./writer/interface";

const root = path.join(import.meta.dir, "../.synctest", `turn-${Date.now().toString(36)}`);
afterAll(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

/** An item brought to `step` on a machine of its own, named for the test (`label`). */
const itemAt = async (wanted: string, label: string = wanted) => {
  const [name, item] = Option.getOrThrow(Array.head(Object.entries(STORED_ITEMS)));
  const machine = machineOf({ root, name: `${name} ${label}`, item });
  let task: StoredTask = START;
  let step = "calibrate";
  while (step !== wanted) {
    const left = await Effect.runPromise(runStoredStep({ step, task, services: machine.services, maybeModelChoice: Option.some(choiceFor(step)) }));
    task = taskAfter(task, left);
    step = Option.getOrThrow(stepAfter(left));
  }
  return { machine, task };
};

let turns = 0;
/** The worker's one turn on the item at `step`, with every call it made of the deployment and every file it kept. */
const turnAt = async (
  step: string,
  writingOn: (cache: IMachineCache) => Layer.Layer<AgentRunner> | Layer.Layer<AgentRunner | RefinementMachine> = () => unboundRunner,
  refused: Readonly<Record<string, string>> = {},
  maybeGenerate: Option.Option<(args: Readonly<Record<string, unknown>>) => Promise<unknown>> = Option.none(),
) => {
  turns += 1;
  const { machine, task } = await itemAt(step, `${step} turn ${turns}`);
  const kept: Record<string, string> = {};
  const choice = choiceFor(step);
  // A step that writes also needs the classifier.
  const offered = [choice, ...[choiceFor("classify")].filter(({ resource }) => resource !== choice.resource)];
  const bound = [
    ...offered.map(({ resource, model }) => {
      const [, declared] = Option.getOrThrow(Array.findFirst(Object.entries(resources), ([name]) => name === resource));
      if (Option.isSome(maybeGenerate) && resource === choice.resource)
        return [resource, { ...declared, connection: "models:private", instance: "subscription-1" }] as const;
      return [resource, { ...declared, connection: "worker", instance: model }] as const;
    }),
    // The skills repository the organization bound, on its own GitHub connection.
    ["skills", { ...resources.skills, connection: "github", instance: REPOSITORY.id }] as const,
  ];
  const claim = JSON.stringify({
    workflow: "skillRefinement",
    step,
    run: "run-1",
    task: {
      id: "task-1",
      fields: JSON.parse(task.fields),
      files: Object.keys(task.files).map((name) => ({ name, ref: `stored/${name}` })),
      notes: task.notes.map((note) => ({ at: 0, workflow: "skillRefinement", note })),
    },
    modelChoice: choice,
    resources: Object.fromEntries(bound),
  });
  // The organization's `resourceCall` passes the run's call to the connector the resource is bound to: here, the fake host.
  const deployment = fakeDeployment(Option.some(claim), {
    maybeResourceCall: Option.some((args) => {
      const call = Schema.decodeUnknownSync(ResourceCall)(args);
      if (Option.isSome(maybeGenerate) && call.module === "inference") return maybeGenerate.value(call.args);
      return Effect.runPromise(Effect.gen(() => machine.host.resources.call(call)));
    }),
    refused,
  });
  const turned = await Effect.runPromise(
    managedWorkerTurn({
      deployment: new URL(DEPLOYMENT),
      worker: "device",
      token: async () => TOKEN,
      *modelOffers() {
        return offered.filter((one) => Option.isNone(maybeGenerate) || one.resource !== choice.resource).map((one) => ({ ...one, available: true }));
      },
      filesForRun: (run) => ({
        read: async ({ ref }) => {
          expect(run).toBe("run-1");
          return new TextEncoder().encode(Option.getOrThrow(Record.get(task.files, ref.replace("stored/", ""))));
        },
        write: async ({ name, bytes }) => {
          kept[name] = new TextDecoder().decode(bytes);
          return { name, ref: `new/${name}` };
        },
      }),
      request: deployment.request,
    }).pipe(Effect.provide(Layer.merge(machine.services, writingOn(machine.cache)))),
  );
  return { turned, deployment, kept, task, host: machine.host };
};

/** A run's call to a resource as the organization's `resourceCall` gets it. */
const ResourceCall = Schema.Struct({
  run: Schema.String,
  resource: Schema.String,
  module: Schema.String,
  function: Schema.String,
  args: Schema.Record(Schema.String, Schema.Unknown),
});
/** The functions of the skills repository a turn called, in order. */
const resourceFunctions = (deployment: ReturnType<typeof fakeDeployment>) =>
  deployment.allSentTo("workers:resourceCall").map((sent) => Schema.decodeUnknownSync(ResourceCall)(sent).function);

/** The worker's own runner on a machine whose bound subscription fails for `reason`, keeping the machine's own cache. */
const failingWriter = (reason: string) => (cache: IMachineCache) => {
  const selected = choiceFor("draft");
  const backend = {
    tool: "private-account",
    provider: "claude",
    model: selected.model,
    *write() {
      return yield* Effect.fail(new WriterError({ reason }));
    },
  };
  const services = managedWorkerServices({
    ...BARE_SERVICES,
    machine: { ...BARE_SERVICES.machine, cache },
    jev: { ...BARE_SERVICES.jev, maybeConnector: Option.some(choiceFor("classify").connector) },
    writer: { ...BARE_WRITER, selectionFor: () => Option.some({ run: (use) => use(backend) }) },
  });
  return Layer.unwrap(
    Effect.gen(function* () {
      return Layer.merge(Layer.succeed(AgentRunner, yield* AgentRunner), Layer.succeed(RefinementMachine, yield* RefinementMachine));
    }).pipe(Effect.provide(services)),
  );
};
/** The worker refuses to start without a runner it can bind to a connector, even for a step that writes no text. */
const unboundRunner = Layer.succeed(AgentRunner, {
  maybeForResource: Option.some(() => {
    throw new Error("a decision step binds no writer");
  }),
  *run() {
    return yield* Effect.die("a decision step writes no text");
  },
});

const ITEM = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Struct({ item: Schema.String })))(START.fields).item;
/** What a turn returns for the step it took of the item, run `run-1` of task `task-1`. */
const tookStep = (input: { readonly step: string; readonly end: StepEnd; readonly maybeInstalledTask: Option.Option<string> }) => ({
  maybeStep: Option.some({ workflow: "skillRefinement", step: input.step, run: "run-1", maybeItem: Option.some(ITEM), end: input.end }),
  maybeInstalledTask: input.maybeInstalledTask,
});

const inferenceArgs = Schema.Struct({ model: Schema.String, system: Schema.String, prompt: Schema.String });
const onConnector = async (step: string, generate: (args: typeof inferenceArgs.Type) => Promise<unknown>) => {
  const transcripts: string[] = [];
  const services = managedWorkerServices({
    ...BARE_SERVICES,
    writeTranscript: async ({ name, bytes }) => {
      transcripts.push(new TextDecoder().decode(bytes));
      return { name, ref: "recorded/" + name };
    },
  });
  const writingOn = () =>
    Layer.unwrap(
      Effect.gen(function* () {
        return Layer.succeed(AgentRunner, yield* AgentRunner);
      }).pipe(Effect.provide(services)),
    );
  const turn = await turnAt(
    step,
    writingOn,
    {},
    Option.some((args) => generate(Schema.decodeUnknownSync(inferenceArgs, { onExcessProperty: "error" })(args))),
  );
  const calls = turn.deployment
    .allSentTo("workers:resourceCall")
    .map((sent) => Schema.decodeUnknownSync(ResourceCall)(sent))
    .filter((call) => call.module === "inference");
  return { ...turn, transcripts, calls };
};

test.each(["draft", "ab"])("a connector-backed %s uses the run's selected model and meters every call", async (step) => {
  const choice = choiceFor(step);
  const reply = fakeWrite();
  const usage = { provider: "fixture", model: choice.model, unit: "percent" as const, subscription: "Team", window: "Week", value: 0.2 };
  const { deployment, calls, transcripts } = await onConnector(
    step,
    async ({ system, prompt, model }) =>
      ({
        status: "generated",
        text: reply({ instructions: system, prompt }),
        spend: { model, inputTokens: 3, cacheReadTokens: 2, cacheWriteTokens: 1, outputTokens: 4, costUsd: 0.25 },
        usage: [usage],
      }) satisfies GenerationResult,
  );
  expect(calls.length).toBeGreaterThan(step === "ab" ? 1 : 0);
  expect(transcripts).toHaveLength(calls.length);
  for (const [index, call] of calls.entries()) {
    expect(call).toEqual({
      run: "run-1",
      resource: choice.resource,
      module: "inference",
      function: "generate",
      args: { model: choice.model, system: expect.any(String), prompt: expect.any(String) },
    });
    const transcript = Option.getOrThrow(Array.get(transcripts, index));
    expect(
      Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Struct({ instructions: Schema.String, prompt: Schema.String, reply: Schema.String })))(transcript),
    ).toMatchObject({ instructions: expect.any(String), prompt: expect.any(String), reply: expect.any(String) });
    expect(transcript).not.toMatch(/models:private|subscription-1|private-account/);
  }
  const count = calls.length;
  expect(deployment.sentTo("workers:complete")).toMatchObject({
    run: "run-1",
    measurements: {
      agent: choice.model,
      spend: { fresh: 3 * count, cacheRead: 2 * count, cacheWrite: count, output: 4 * count, requests: count, costUsd: 0.25 * count },
      usage: calls.map(() => usage),
      transcripts: expect.arrayContaining([expect.objectContaining({ ref: expect.stringMatching(/^recorded\/agent-/) })]),
    },
  });
});

test("a lost generation response cannot trigger a second call or disclose the transport error", async () => {
  const { deployment, calls, transcripts, turned } = await onConnector("draft", async () => {
    throw new Error("The caller lost the connection at https://private.example.test/?secret=fixture");
  });
  expect(calls).toHaveLength(1);
  expect(transcripts).toEqual([]);
  const failed = deployment.sentTo("workers:fail");
  expect(failed).not.toHaveProperty("outside");
  expect(JSON.stringify({ turned, failed })).not.toMatch(/private\.example|secret=fixture/);
  expect(deployment.allSentTo("workers:complete")).toEqual([]);
});

test.each([
  { status: "refused", unavailable: false },
  { status: "unavailable", unavailable: true },
])("a connector reporting $status cannot fall back to a local writer or expose its reason", async ({ status, unavailable }) => {
  const retryAt = 2_000_000_000_000;
  const { deployment, calls, transcripts, turned } = await onConnector("draft", async () => ({
    status,
    reason: "secret@example.test /private/key",
    ...(unavailable ? { retryAt } : {}),
  }));
  expect(calls).toHaveLength(1);
  expect(transcripts).toEqual([]);
  const failed = deployment.sentTo("workers:fail");
  if (unavailable) expect(failed).toMatchObject({ outside: { service: "inference", retryAt } });
  else expect(failed).not.toHaveProperty("outside");
  expect(JSON.stringify({ turned, failed })).not.toMatch(/secret@example|private|subscription-1/);
  expect(deployment.allSentTo("workers:complete")).toEqual([]);
});

test("a step's commit goes to the skills repository through the organization's resourceCall, as the step's run", async () => {
  const { deployment, host } = await turnAt("install");
  const headBefore = Option.getOrThrow(
    Array.findFirst(
      deployment.allSentTo("workers:resourceCall").map((sent) => Schema.decodeUnknownSync(ResourceCall)(sent)),
      (call) => call.function === "commitSource",
    ),
  );
  expect(headBefore).toMatchObject({
    run: "run-1",
    resource: "skills",
    module: "repositories",
    args: {
      repositoryImmutableId: REPOSITORY.repositoryImmutableId,
      ownerImmutableId: REPOSITORY.ownerImmutableId,
      branch: "main",
      expectedHead: expect.stringMatching(/^[0-9a-f]{40}$/),
      title: "Install a change to agentic-collaboration",
    },
  });
  expect(headBefore.args).not.toHaveProperty("id");
  expect(host.held("agentic-collaboration/SKILL.md")).toContain(BETTER);
  // One head read, the repository's ids for the commit, the commit itself; then the heads that confirm it, and the merged case's retirement.
  expect(resourceFunctions(deployment)).toEqual(["defaultBranchHead", "get", "commitSource", "defaultBranchHead", "defaultBranchHead", "commitSource"]);
});

test("an installed item is reported with its record, and the turn names its step, run, item and task", async () => {
  const { turned, deployment, kept, task } = await turnAt("install");
  expect(turned).toEqual(tookStep({ step: "install", end: StepEnd.Completed({ endState: "installed" }), maybeInstalledTask: Option.some("task-1") }));
  expect(deployment.paths().filter((called) => called !== "workers:resourceCall")).toEqual(["workers:budgets", "workers:take", "workers:complete"]);
  expect(deployment.sentTo("workers:take")).toMatchObject({ worker: "device", leaseMs: 120_000 });
  const completed = deployment.sentTo("workers:complete");
  expect(completed).toMatchObject({ run: "run-1", workflow: "skillRefinement", endState: "installed" });
  const before = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)))(task.fields);
  expect(completed["fields"]).toEqual({
    ...before,
    installed: expect.objectContaining({ skill: "agentic-collaboration", rule: "makes the rule prominent", rebased: false }),
    progressSha: expect.stringMatching(/^[0-9a-f]{64}$/),
  });
  expect(Object.keys(kept).sort()).toEqual(["installed.json", "progress.json"]);
});

test("a step whose writer fails is reported with the reason the writer gave, and names no account of the machine", async () => {
  const { turned, deployment, kept } = await turnAt("draft", failingWriter("Primary failed to write"));
  expect(deployment.paths().filter((called) => called !== "workers:resourceCall")).toEqual(["workers:budgets", "workers:take", "workers:fail"]);
  expect(resourceFunctions(deployment)).toEqual(["defaultBranchHead"]);
  const failed = deployment.sentTo("workers:fail");
  const reason = "Error: the agent run failed: WriterError: Primary failed to write";
  expect(failed).toMatchObject({ run: "run-1", error: reason });
  expect(failed).not.toHaveProperty("outside");
  expect(JSON.stringify(failed)).not.toContain("private-account");
  expect(kept).toEqual({});
  expect(turned).toEqual(tookStep({ step: "draft", end: StepEnd.Failed({ reason }), maybeInstalledTask: Option.none() }));
});

test("any other step's turn names its end state and no installed task", async () => {
  const { turned, deployment } = await turnAt("classify");
  expect(turned).toEqual(tookStep({ step: "classify", end: StepEnd.Completed({ endState: "classified" }), maybeInstalledTask: Option.none() }));
  expect(deployment.sentTo("workers:complete")).toMatchObject({ endState: "classified" });
});

const HOST = new URL(DEPLOYMENT).host;

test("the reason a turn returns keeps no address, no host of the deployment, no token and no file's content", async () => {
  const said = `Primary failed at ${DEPLOYMENT}/api/run?key=${TOKEN}, sent ${TOKEN} to ${HOST}`;
  const { turned, deployment, task } = await turnAt("draft", failingWriter(said));
  // The organization keeps what the step failed with, as the platform's worker sends it.
  expect(deployment.sentTo("workers:fail")).toMatchObject({ error: `Error: the agent run failed: WriterError: ${said}` });
  const reason = "Error: the agent run failed: WriterError: Primary failed at <address>, sent <withheld> to <withheld>";
  expect(turned).toEqual(tookStep({ step: "draft", end: StepEnd.Failed({ reason }), maybeInstalledTask: Option.none() }));
  const returned = JSON.stringify(turned);
  for (const secret of [TOKEN, HOST, DEPLOYMENT]) expect(returned).not.toContain(secret);
  const contents = Object.values(task.files).filter((text) => text.length > 40);
  expect(contents.length).toBeGreaterThan(0);
  for (const text of contents) expect(returned).not.toContain(text);
});

test("an end state the organization refused is the run's failure, with no installed task and no address in its reason", async () => {
  const { turned, deployment } = await turnAt("install", () => unboundRunner, { "workers:complete": `Refused at ${DEPLOYMENT}/api/mutation for ${TOKEN}` });
  expect(deployment.paths()).toContain("workers:fail");
  const { maybeStep, maybeInstalledTask } = turned;
  expect(maybeInstalledTask).toEqual(Option.none());
  const { end } = Option.getOrThrow(maybeStep);
  expect(end._tag).toBe("Failed");
  const reason = end._tag === "Failed" ? end.reason : "";
  expect(reason).toStartWith("its end state installed could not be reported:");
  expect(reason).toContain("Refused at <address> for <withheld>");
  for (const secret of [TOKEN, HOST]) expect(reason).not.toContain(secret);
});

test("a turn whose failure never reached the organization says that neither report did", async () => {
  const { turned, deployment } = await turnAt("draft", failingWriter("Primary failed to write"), { "workers:fail": "The deployment is down" });
  expect(deployment.paths().filter((called) => called === "workers:fail").length).toBeGreaterThan(1);
  expect(turned).toEqual(tookStep({ step: "draft", end: StepEnd.Unreported(), maybeInstalledTask: Option.none() }));
});

test("a feedback task's fields name its item, and the timer's turn task names none", () => {
  const timer = Option.getOrThrow(Array.findFirst(skillRefinement.graph.events, (event) => event.kind === "timer"));
  expect(findItem("fields" in timer ? timer.fields : {})).toEqual(Option.none());
  expect(findItem(JSON.parse(START.fields))).toEqual(Option.some(ITEM));
  expect(findItem({ machine: "testbox" })).toEqual(Option.none());
});

test("a reason keeps its words but no address or withheld value, and an empty value withholds nothing", () => {
  expect(withoutAddressesOrCredentials({ text: "see https://a.example/x?t=1 and file:///Users/me/x, key k1", withheld: ["k1", ""] })).toBe(
    "see <address> and <address>, key <withheld>",
  );
});

test.each([
  { name: "a deployment without TLS", deployment: "http://destination.convex.cloud" },
  { name: "a deployment named with a user", deployment: "https://user@destination.convex.cloud" },
  { name: "a deployment named with a password", deployment: "https://:secret@destination.convex.cloud" },
])("$name is refused before any request carries the token", async ({ deployment }) => {
  const never = () => {
    throw new Error("nothing may be asked for");
  };
  const { machine } = await itemAt("calibrate");
  const refused = await Effect.runPromise(
    Effect.result(
      managedWorkerTurn({
        deployment: new URL(deployment),
        worker: "device",
        token: never,
        modelOffers: never,
        filesForRun: never,
        request: Object.assign(never, { preconnect: fetch.preconnect }),
      }).pipe(Effect.provide(Layer.merge(machine.services, unboundRunner))),
    ),
  );
  expect(Result.isFailure(refused) ? String(refused.failure) : refused).toBe("Error: Worker requires a configured HTTPS deployment");
});
