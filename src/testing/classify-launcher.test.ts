/**
 * Skill refinement 0.14.0's Classify and Draft on a worker the platform's launcher started, with fake compute,
 * classifier, git host and writer connectors behind their resources (`classify-launcher-fixture.ts`).
 */
import { afterAll, expect, setDefaultTimeout, test } from "bun:test";
import { Array, Option, Schema } from "effect";
import fs from "node:fs";
import path from "node:path";
import { modelGroups } from "../refinement/models";
import { bindings, CALL_REFUSAL, fixtureModule, fixtureToken, GRANT_REFUSAL, onLauncher, type OldJevSettings, runOwner } from "./classify-launcher-fixture";
import { MACHINES, workflowName } from "./classify-launcher-workflow";
import { choiceFor } from "./stored-items";

const root = path.join(import.meta.dir, "../../.synctest", `launcher-${Date.now().toString(36)}`);
afterAll(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

// Each test brings an item through its earlier steps, then starts and ends a machine: longer than bun's 5 seconds.
setDefaultTimeout(60_000);
const CLASSIFIER = modelGroups.checking.choices[0];
const Classified = Schema.Struct({ endedAs: Schema.String, fields: Schema.Struct({ classified: Schema.Struct({ jevModel: Schema.String }) }) });
const Reply = Schema.Struct({ model: Schema.String });
const TaskFiles = Schema.Struct({ files: Schema.Array(Schema.Struct({ name: Schema.String, ref: Schema.String })) });
const onlyRun = (runs: ReadonlyArray<string>) => {
  expect(runs).toHaveLength(1);
  return Option.getOrThrow(Array.head(runs));
};

test("Classify runs on the machine the launcher started, asking the run's jev grant as the run's owner", async () => {
  const proof = await onLauncher({ root, step: "classify", jev: "bound", maybeOldJevSettings: Option.none(), maybeFailedCall: Option.none() });
  expect(proof.created).toHaveLength(1);
  expect(proof.environment).toMatchObject({
    JIVE_WORKER_ID: proof.worker,
    JIVE_ORG_SESSION_TOKEN: fixtureToken,
    JIVE_WORKFLOW: workflowName,
    JIVE_WORKFLOW_MODULE: fixtureModule,
    JIVE_COMPUTE_RESOURCE: MACHINES,
    JIVE_COMPUTE_STEP: Option.some("classify"),
  });
  expect(proof.maybeRan).toEqual(Option.some(1));
  expect(proof.failures).toEqual([]);
  const run = onlyRun(proof.runs);
  expect(proof.completes.map((done) => ({ run: done.run, endState: done.endState }))).toEqual([{ run, endState: "classified" }]);

  const classifierCalls = proof.connectorCalls.filter((call) => call.resource === CLASSIFIER.resource);
  expect(classifierCalls.length).toBeGreaterThan(0);
  for (const call of classifierCalls) {
    expect(call).toMatchObject({
      run,
      caller: runOwner,
      binding: { connection: bindings.jev.connection, instance: CLASSIFIER.model },
      module: "classifiers",
      function: "classify",
    });
    expect(Object.keys(call.args).sort()).toEqual(["questions", "state"]);
  }
  // The answer the task keeps is the bound connector's, by the model it named.
  const models = proof.classifierReplies.map((reply) => Schema.decodeUnknownSync(Reply)(reply).model);
  const classified = Schema.decodeUnknownSync(Classified)(proof.after);
  expect(classified.endedAs).toBe("classified");
  expect(models).toContain(classified.fields.classified.jevModel);
});

test("Classify needs no classifier key on the machine, and a daemon's old settings change nothing", async () => {
  const keyReads: string[] = [];
  const old: OldJevSettings = {
    model: "old-model",
    maybeConnector: Option.some("old-connector"),
    apiKey: () => {
      keyReads.push("read");
      return "leftover-key";
    },
  };
  const proof = await onLauncher({ root, step: "classify", jev: "bound", maybeOldJevSettings: Option.some(old), maybeFailedCall: Option.none() });
  // The machine holds only what the launcher put there: the platform's own variables, none of them a classifier's.
  for (const name of Object.keys(proof.launchedEnvironment)) {
    expect(name).toMatch(/^JIVE_/);
    expect(name).not.toMatch(/KEY|TYPESAFE|JEV|CLASSIF/i);
  }
  expect(JSON.stringify(proof.launchedEnvironment)).not.toMatch(/leftover-key|typesafe/i);
  expect(keyReads).toEqual([]);
  expect(proof.failures).toEqual([]);
  expect(proof.completes.map(({ endState }) => endState)).toEqual(["classified"]);
  const classifierCalls = proof.connectorCalls.filter((call) => call.resource === CLASSIFIER.resource);
  expect(classifierCalls.length).toBeGreaterThan(0);
  for (const call of classifierCalls) expect(call.binding).toEqual({ connection: bindings.jev.connection, instance: CLASSIFIER.model });
  expect(JSON.stringify(proof.platformCalls)).not.toMatch(/leftover-key|old-connector|old-model/);
  // Outside the organization, the machine reached only the git host's archive of the skills, never a classifier of its own.
  expect(new Set(proof.outsideFetches).size).toBe(1);
  expect(proof.outsideFetches.join(" ")).not.toMatch(/typesafe/i);
  expect(Schema.decodeUnknownSync(Classified)(proof.after).fields.classified.jevModel).not.toBe(old.model);
});

test("Draft writes through the connector writer its model group chose, on that writer's own bound resource", async () => {
  const choice = choiceFor("draft");
  expect(choice.resource).toBe(modelGroups.drafting.choices[0].resource);
  const proof = await onLauncher({ root, step: "draft", jev: "bound", maybeOldJevSettings: Option.none(), maybeFailedCall: Option.none() });
  expect(proof.failures).toEqual([]);
  const run = onlyRun(proof.runs);
  expect(proof.completes.map((done) => done.run)).toEqual([run]);
  const writerCalls = proof.connectorCalls.filter((call) => call.resource === choice.resource);
  expect(writerCalls.length).toBeGreaterThan(0);
  for (const call of writerCalls) {
    expect(call).toEqual({
      run,
      resource: choice.resource,
      caller: runOwner,
      binding: { connection: bindings.writer1.connection, instance: bindings.writer1.instance },
      module: "inference",
      function: "generate",
      args: { model: choice.model, system: expect.any(String), prompt: expect.any(String) },
    });
  }
  expect(proof.writerReplies).toHaveLength(writerCalls.length);
  // The run reaches only its writer, its classifier and the skills: no other writer of the group.
  const reachable = new Set<string>([choice.resource, CLASSIFIER.resource, "skills"]);
  for (const call of proof.platformCalls) expect(reachable.has(call.resource)).toBe(true);
});

test.each([
  { name: "Classify with no jev binding", step: "classify" as const, jev: "missing" as const, words: "do not agree on a bound inference resource" },
  { name: "Draft with no jev binding", step: "draft" as const, jev: "missing" as const, words: "The run has no matching classifier connector grant" },
  { name: "Classify whose jev grant is refused", step: "classify" as const, jev: "refused" as const, words: GRANT_REFUSAL },
])("$name fails with the refusal's words and no classifier call", async ({ step, jev, words }) => {
  const proof = await onLauncher({ root, step, jev, maybeOldJevSettings: Option.none(), maybeFailedCall: Option.none() });
  // Unbound, the classifier stops the launcher from starting any machine for the workflow.
  expect(proof.createdWithoutJev).toBe(0);
  const run = onlyRun(proof.runs);
  expect(proof.completes).toEqual([]);
  expect(proof.failures.length).toBeGreaterThan(0);
  for (const failure of proof.failures) {
    expect(failure.run).toBe(run);
    expect(JSON.stringify({ error: failure.error, outside: Option.getOrNull(failure.maybeOutside) })).toContain(words);
  }
  expect(proof.connectorCalls.filter((call) => call.resource === CLASSIFIER.resource)).toEqual([]);
  expect(proof.writerReplies).toEqual([]);
});

/** Each outside call a step makes through its run, and the outage a call with no answer is waited on as. */
const CALLS = [
  {
    name: "Classify's classifier call",
    step: "classify" as const,
    resource: CLASSIFIER.resource,
    service: "jev",
    reason: "The run's classifier call got no answer",
  },
  {
    name: "Draft's writer call",
    step: "draft" as const,
    resource: choiceFor("draft").resource,
    service: "inference",
    reason: "The model connector call got no answer",
  },
];

test.each(CALLS)("$name that the organization refuses ends the try with the refusal's words", async ({ step, resource }) => {
  const maybeFailedCall = Option.some({ resource, answer: "refused" as const });
  const proof = await onLauncher({ root, step, jev: "bound", maybeOldJevSettings: Option.none(), maybeFailedCall });
  const run = onlyRun(proof.runs);
  expect(proof.completes).toEqual([]);
  const failure = Option.getOrThrow(Array.head(proof.failures));
  expect(proof.failures.map((one) => one.run)).toEqual([run]);
  // A try of the item's own: no outside service is waited on, and the connector never got the call.
  expect(failure.error).toContain(CALL_REFUSAL);
  expect(failure.maybeOutside).toEqual(Option.none());
  expect(proof.connectorCalls.filter((call) => call.resource === resource)).toEqual([]);
});

test.each(CALLS)("$name that gets no answer waits as an outage of its service", async ({ step, resource, service, reason }) => {
  const maybeFailedCall = Option.some({ resource, answer: "unanswered" as const });
  const proof = await onLauncher({ root, step, jev: "bound", maybeOldJevSettings: Option.none(), maybeFailedCall });
  const run = onlyRun(proof.runs);
  expect(proof.completes).toEqual([]);
  const failure = Option.getOrThrow(Array.head(proof.failures));
  expect(proof.failures.map((one) => one.run)).toEqual([run]);
  expect(failure.maybeOutside).toEqual(Option.some(expect.objectContaining({ service, reason })));
  expect(proof.platformCalls.some((call) => call.resource === resource)).toBe(true);
  expect(proof.connectorCalls.filter((call) => call.resource === resource)).toEqual([]);
});

test("the files a run writes are kept as that run's, for its own task only", async () => {
  const proof = await onLauncher({ root, step: "classify", jev: "bound", maybeOldJevSettings: Option.none(), maybeFailedCall: Option.none() });
  const run = onlyRun(proof.runs);
  expect(proof.fileWrites.length).toBeGreaterThan(0);
  for (const { run: writer, ref } of proof.fileWrites) {
    expect(writer).toBe(run);
    expect(Option.fromUndefinedOr(proof.files.get(ref))).toMatchObject(Option.some({ task: proof.task, maybeRun: Option.some(run) }));
  }
  // What the run read was its own task's, and what it reported is what it wrote or its task was given.
  expect(proof.fileReads.length).toBeGreaterThan(0);
  for (const read of proof.fileReads) expect(read).toMatchObject({ run, allowed: true });
  const written = new Set(proof.fileWrites.map(({ ref }) => ref));
  const reported = proof.completes.flatMap(({ files }) => files);
  expect(reported.filter(({ ref }) => written.has(ref)).map(({ name }) => name)).toContain("progress.json");
  for (const { ref } of reported) expect(Option.map(Option.fromUndefinedOr(proof.files.get(ref)), ({ task }) => task)).toEqual(Option.some(proof.task));
  const kept = Schema.decodeUnknownSync(TaskFiles)(proof.after).files;
  const progress = Option.getOrThrow(Array.findFirst(kept, ({ name }) => name === "progress.json"));
  expect(written.has(progress.ref)).toBe(true);
  // Once the run has ended, its files are read by no run through the worker's route, its own included.
  expect(proof.laterReads.length).toBe(proof.fileWrites.length);
  for (const later of proof.laterReads) expect(later).toMatchObject({ byWriter: 403, byAnother: 403 });
});

test.each([
  { name: "its work ends", jev: "bound" as const },
  { name: "its step failed", jev: "refused" as const },
])("the launcher removes the machine once $name", async ({ jev }) => {
  const proof = await onLauncher({ root, step: "classify", jev, maybeOldJevSettings: Option.none(), maybeFailedCall: Option.none() });
  expect(proof.maybeRan).toEqual(Option.some(1));
  // Held until the worker exits, then removed by the launcher's next turn.
  expect(proof.machinesBeforeCleanup).toEqual([proof.worker]);
  expect(proof.removed).toEqual([proof.worker]);
  expect(jev === "bound" ? proof.completes.length : proof.failures.length).toBe(1);
});
