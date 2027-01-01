import { AgentRunner as Agents, OutsideServiceUnavailable, Resources, type SelectedModel } from "@jive-sh/workflow-platform";
import { Cause, Data, Effect, Exit, Layer, Option, Record, Schema } from "effect";
import { FetchHttpClient } from "effect/http";
import fs from "node:fs";
import path from "node:path";
import { type IRefinementMachine, RefinementMachine } from "../env";
import { answersEvery, type IJev, Jev, JevError, type JevQuestion } from "../jev/interface";
import { AgentRunner } from "../platform";
import { modelGroups } from "../refinement/models";
import { folderCache, type managedWorkerServices } from "../managed-worker";
import type { MachineWriter } from "../writer/interface";
import { fakeGitHost, type FakeGitHost } from "./fake-git-host";
import { endAfter, runStoredStep, stepAfter, StoredFields, type StoredTask, taskAfter } from "./recorded-run";

/**
 * The whole workflow in memory, for the tests: each step's own code runs on fakes of the services it declares, and the
 * compiled workflow's lines decide what comes next, as the platform does. Nothing here touches a deployment.
 */

export const RULE = "- Reply before any tool call.";
export const BETTER = "- **Reply before any tool call.** BETTER-RULE";

/** The folder of the cache of the machine a test's steps run on, beside its skills folder (`setUp`), as `runItem` gives them. */
export const machineCacheFolder = (skillsRoot: string) => path.join(path.dirname(skillsRoot), "cache");
export const machineCache = (skillsRoot: string) => folderCache(machineCacheFolder(skillsRoot));

/** A skills folder with one skill, its cases and the skill that owns the process. */
export const setUp = (root: string, name: string) => {
  const skillsRoot = path.join(root, name, "skills");
  const skillDir = path.join(skillsRoot, "agentic-collaboration");
  const cases = path.join(skillDir, "evals", "cases");
  fs.mkdirSync(cases, { recursive: true });
  fs.mkdirSync(path.join(skillDir, "examples"), { recursive: true });
  fs.writeFileSync(
    path.join(skillDir, "SKILL.md"),
    `---\nname: agentic-collaboration\n---\n\n## 2. Replies\n${RULE}\n\n## 1. Feedback\n### Changing skills\n- Test before installing.\n`,
  );
  fs.writeFileSync(path.join(skillDir, "history.md"), "# History\n");
  fs.mkdirSync(path.join(skillsRoot, "autonomous-skill-refinement"), { recursive: true });
  fs.writeFileSync(
    path.join(skillsRoot, "autonomous-skill-refinement", "SKILL.md"),
    "---\nname: autonomous-skill-refinement\n---\n\n## 3. What a good change is\n1. Improve the skills.\n",
  );
  const action = { state_before: ["a thread is running"], wanted: "a reply first", went_wrong: "a tool call first" };
  fs.writeFileSync(
    path.join(cases, "case-01.json"),
    JSON.stringify({ id: "case-01", kind: "action", his_question: "status?", original_reply: "bad: ran a tool first", his_reaction: "reply first", action }),
  );
  const intended = { facts: ["the build is green"], he_must_do: "nothing", intended_meaning: "the build is green" };
  fs.writeFileSync(
    path.join(cases, "case-02.json"),
    JSON.stringify({ id: "case-02", his_question: "is the build green?", original_reply: "bad: a wall of logs", his_reaction: "just tell me", intended }),
  );
  fs.writeFileSync(
    path.join(cases, "good-01.json"),
    JSON.stringify({ id: "good-01", kind: "good", his_question: "is the build green?", original_reply: "GOOD: yes, green", his_reaction: "good", intended }),
  );
  return { skillsRoot, skillFile: path.join(skillDir, "SKILL.md"), skillDir };
};

const POSITIVE = new Set(["meaning_match", "answer_first", "does_what_he_wanted"]);
const NEGATIVE = new Set([
  "needs_history",
  "undefined_labels",
  "misleading_ambiguity",
  "too_long",
  "follow_up_needed",
  "adds_unasked",
  "keeps_what_he_rejected",
  "unstated_guess",
]);
/** Where the fake Jev places every item and case, and what it says of each item. */
const CHOICES: Readonly<Record<string, object>> = {
  skill: { choice: "agentic-collaboration", confidence: 0.9, probabilities: { "agentic-collaboration": 0.9 } },
  section: {
    choice: "agentic-collaboration § 2. Replies",
    confidence: 0.9,
    probabilities: { "agentic-collaboration § 2. Replies": 0.9, "agentic-collaboration § 1. Feedback › Changing skills": 0.1 },
  },
  kind: { choice: "repeat", confidence: 0.8, probabilities: {} },
};
const probabilityOf = ({ key, isGood }: { readonly key: string; readonly isGood: boolean }): number => {
  if (key === "contradicts") return 0.1;
  if (POSITIVE.has(key)) return isGood ? 0.9 : 0.02;
  if (NEGATIVE.has(key)) return isGood ? 0.1 : 0.9;
  return 0.9;
};
/** The answers a fake gives, once they answer every question asked. */
const answered = function* <Q extends Readonly<Record<string, JevQuestion>>>(questions: Q, answers: object) {
  if (!answersEvery(questions, answers)) return yield* Effect.fail(new JevError({ reason: "the fake Jev leaves a question unanswered" }));
  return { answers, model: "jev-1.14.0", inputTokens: 100, outputTokens: 0 };
};

/** Jev as the tests' fakes answer it: it places every item in section 2 and passes a reply that says GOOD. `calls` gets each request's keys. */
export const fakeJev = (calls: string[] = []): IJev => ({
  *ask({ state, questions }) {
    calls.push(Object.keys(questions).join(","));
    const isGood = JSON.stringify(state).includes("GOOD");
    const answers = Object.entries(questions).map(
      ([key, { type }]) => [key, type === "choice" ? Option.getOrThrow(Record.get(CHOICES, key)) : probabilityOf({ key, isGood })] as const,
    );
    return yield* answered(questions, Object.fromEntries(answers));
  },
});

const ClassifierQuestion = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("yesNo"),
    instructions: Schema.Union([Schema.String, Schema.Record(Schema.String, Schema.String)]),
  }),
  Schema.Struct({
    type: Schema.Literal("choice"),
    instructions: Schema.String,
    criteria: Schema.Record(Schema.String, Schema.String),
  }),
]);
const ClassificationInput = Schema.Struct({
  state: Schema.Unknown,
  questions: Schema.Record(Schema.String, ClassifierQuestion),
});

const criterion = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Tuple([Schema.String, Schema.String])));

/** The fake classifier answers on the same resource and with the same reply shape as the connector. */
export const classifierCall = (jev: IJev, other: Resources.IResources): Resources.IResources["call"] => {
  return function* (input) {
    if (input.resource !== modelGroups.checking.choices[0].resource) return yield* other.call(input);
    const call = `${input.module}.${input.function}`;
    const failed = (cause: unknown) => new Resources.ResourceCallFailed({ resource: input.resource, call, cause });
    if (input.module !== "classifiers" || input.function !== "classify") {
      return yield* Effect.fail(failed("unexpected classifier operation"));
    }
    const decode = Schema.decodeUnknownEffect(ClassificationInput, { onExcessProperty: "error" });
    const { state, questions } = yield* Effect.mapError(decode(input.args), failed);
    // The stored runs hash the questions as the workflow asked them, before transport.
    const ids = new Map<string, Map<string, string>>();
    const asked = Record.map(questions, (question, key): JevQuestion => {
      if (question.type === "yesNo") return { ...question, type: "noul" };
      const identifiers = new Map<string, string>();
      ids.set(key, identifiers);
      const criteria = Record.mapEntries(question.criteria, (text, id) => {
        if (!id.startsWith("option:")) return [id, text];
        const [label, description] = criterion(text);
        identifiers.set(label, id);
        return [label, description];
      });
      return { ...question, criteria };
    });
    const classify = Effect.gen(() => jev.ask({ state, questions: asked }));
    const reply = yield* Effect.mapError(classify, failed);
    const answers = Record.map(reply.answers, (answer, key) => {
      const question = Option.getOrThrow(Record.get(asked, key));
      if (typeof answer === "number" || question.type === "noul") return answer;
      const identifiers = Option.getOrThrow(Option.fromUndefinedOr(ids.get(key)));
      const id = (label: string) => {
        const maybeId = Option.fromUndefinedOr(identifiers.get(label));
        return Option.getOrElse(maybeId, () => label);
      };
      const probabilities = Record.map(question.criteria, (_instructions, label) => {
        const maybeProbability = Record.get(answer.probabilities, label);
        return Option.getOrElse(maybeProbability, () => 0);
      });
      return { ...answer, choice: id(answer.choice), probabilities: Record.mapKeys(probabilities, id) };
    });
    return { ...reply, status: "classified", answers };
  };
};

/** A Jev whose yes-or-no answers are what `change` makes of `jev`'s, given the question's key and the state asked about, as JSON. */
export const answering = (jev: IJev, change: (asked: { readonly key: string; readonly state: string; readonly answer: number }) => number): IJev => ({
  *ask(input) {
    const state = JSON.stringify(input.state);
    const given = Object.entries<unknown>({ ...(yield* jev.ask(input)).answers });
    const answers = given.map(([key, answer]) => [key, typeof answer === "number" ? change({ key, state, answer }) : answer] as const);
    return yield* answered(input.questions, Object.fromEntries(answers));
  },
});

interface FakeDraft {
  readonly candidates: ReadonlyArray<{ readonly summary: string; readonly edits: ReadonlyArray<object> }>;
}
const FAKE_DRAFT: FakeDraft = {
  candidates: [
    { summary: "makes the rule prominent", edits: [{ find: RULE, replace: BETTER }] },
    { summary: "edits text that is not there", edits: [{ find: "no such line", replace: "x" }] },
  ],
};

export const draftText = ({ candidates }: FakeDraft = FAKE_DRAFT): string =>
  JSON.stringify({
    candidates,
    history: '## Reply before any tool call\n2026-11-17: "reply first".',
    example: { name: "tool-call-before-reply.md", text: "# Tool call before the reply\n" },
    eval_case: {
      his_question: "status?",
      original_reply: "ran a tool",
      his_reaction: "reply first",
      state_before: ["a thread runs"],
      wanted: "a reply first",
      went_wrong: "a tool call first",
    },
  });

/** What a fake generative call answers; "LIMITED" is no subscription free, with the reset the machine's writer gives (`writerOn`). */
export type FakeWrite = (call: { readonly instructions: string; readonly prompt: string }) => string;

/** The generative model as the tests answer it: candidate 1 makes a reply GOOD, the Opus judge passes GOOD. */
export const fakeWrite =
  (calls: string[] = []): FakeWrite =>
  (call) => {
    if (call.prompt.startsWith("Grade what an agent decided")) {
      calls.push("judge");
      const good = call.prompt.includes("GOOD");
      return JSON.stringify({ does_what_he_wanted: good, adds_unasked: false, keeps_what_he_rejected: !good, unstated_guess: false, why: "fake" });
    }
    if (call.prompt.includes('Return only JSON: {"candidates"')) {
      calls.push("draft");
      return draftText();
    }
    calls.push("reply");
    return call.instructions.includes("BETTER-RULE") ? "GOOD reply first" : "bad: a tool call first";
  };

/** The organization's agent runner, answering each call with what `write` does. */
export const fakeRunner = (write: FakeWrite): Agents.IAgentRunner => ({
  *run(call) {
    const output = write({ instructions: Option.getOrElse(call.maybeInstructions, () => ""), prompt: call.prompt });
    if (output === "LIMITED") {
      const cause = new OutsideServiceUnavailable({
        service: "claude",
        reason: "You've hit your weekly limit · resets Dec 2, 6am (UTC)",
        retryAt: Option.some(Date.parse("2026-12-02T06:00:00Z")),
      });
      return yield* Effect.fail(new Agents.AgentRunFailed({ cause }));
    }
    const spend = { fresh: 3, cacheWrite: 0, cacheRead: 10, output: 5, requests: 1, costUsd: 0.01 };
    return { output, agent: "claude", maybeUsage: Option.none(), transcript: { name: "t", ref: "t" }, stoppedAtTurnLimit: false, spend };
  },
  maybeForResource: Option.none(),
});

/** A machine that keeps nothing, has no model bound and holds no grades, for a test to lay its own parts over. */
export const BARE_MACHINE: IRefinementMachine = {
  maybeBindings: Option.none(),
  maybeWriters: Option.none(),
  cache: {
    *read() {
      return Option.none();
    },
    *write() {},
  },
  jevModel: "jev-latest",
  writerModel: "claude-opus-5-5",
  name: "testbox",
  now: () => 0,
  baselines: { replies: [], actions: [] },
};
const unexpected = (what: string) => () => Promise.reject(new Error(`unexpected ${what}`));
/** A writer with no subscription, which no test may call. */
export const BARE_WRITER: MachineWriter = {
  maybeSelection: Option.none(),
  selectionFor: () => Option.none(),
  runsOn: "claude-opus-5-5",
  write: unexpected("call of the machine's writer"),
};
/** A managed worker's services on that machine and writer, with no sign-in. */
export const BARE_SERVICES: Parameters<typeof managedWorkerServices>[0] = {
  machine: BARE_MACHINE,
  writer: BARE_WRITER,
  writeTranscript: async ({ name }) => ({ name, ref: `ref-${name}` }),
};

/** How a run of an item stopped. */
export type RunResult = Data.TaggedEnum<{
  Ended: { readonly end: string };
  /** After the step the test named, which reported `outcome`. */
  Stopped: { readonly outcome: string };
  /** At a step whose run failed, with what the worker reports to the platform. */
  Failed: { readonly error: unknown };
}>;
export const { Ended, Stopped, Failed } = Data.taggedEnum<RunResult>();

interface RunInput {
  readonly skillsRoot: string;
  readonly write: FakeWrite;
  /** The model each step's claim reserves. */
  readonly modelChoice: (step: string) => Option.Option<SelectedModel>;
  readonly maybeAgentRunner: Option.Option<Agents.IAgentRunner>;
  readonly jev: IJev;
  /** The machine the steps run on, given the harness's own. */
  readonly machine: (machine: IRefinementMachine) => IRefinementMachine;
  /** The git host holding the skills repository the steps read and commit to; none, and one whose head is the skills folder. */
  readonly maybeHost: Option.Option<FakeGitHost>;
  /** The task's fields as stored. */
  readonly fields: object;
  readonly files: Readonly<Record<string, string>>;
  readonly startAt: string;
  readonly maybeUntil: Option.Option<string>;
  /** Runs before each step on the text of the task's files, by name; a test changes the skill or a file here. */
  readonly before: (step: string, files: Map<string, string>) => void;
}
/** The feedback item `RUN` hands over, as skill-sync's intake names it. */
export const ITEM = "2026-11-17T00-00-00-reply-first";
/** An item just handed over, on a machine that takes work without a model selection. */
export const RUN: Omit<RunInput, "skillsRoot"> = {
  write: fakeWrite(),
  modelChoice: () => Option.none(),
  maybeAgentRunner: Option.none(),
  jev: fakeJev(),
  machine: (machine) => machine,
  maybeHost: Option.none(),
  fields: { item: ITEM, machine: "testbox" },
  files: { "item.md": 'His words: "reply first". What drew it: I ran a tool before replying.' },
  startAt: "calibrate",
  maybeUntil: Option.none(),
  before: () => {},
};

/** Runs one item through the workflow until it ends, a step fails, or the step `maybeUntil` names has run. */
export const runItem = async (input: RunInput) => {
  const { skillsRoot } = input;
  const machine = input.machine({
    ...BARE_MACHINE,
    cache: machineCache(skillsRoot),
    now: () => Date.now() / 1000,
    baselines: {
      replies: [
        { case: "case-02", pass: false },
        { case: "good-01", pass: true },
      ],
      actions: [{ case: "case-01", pass: false }],
    },
  });
  const host = Option.getOrElse(input.maybeHost, () => fakeGitHost(skillsRoot));
  const services = Layer.mergeAll(
    Layer.succeed(RefinementMachine, machine),
    Layer.succeed(Jev, input.jev),
    Layer.succeed(
      AgentRunner,
      Option.getOrElse(input.maybeAgentRunner, () => fakeRunner(input.write)),
    ),
    Layer.succeed(FetchHttpClient.Fetch, host.fetch),
    Layer.succeed(Resources.Resources, { call: classifierCall(input.jev, host.resources) }),
  );
  let task: StoredTask = { fields: JSON.stringify(input.fields), files: input.files, notes: [] };
  const trace: string[] = [];
  let at = input.startAt;
  const stopped = (result: RunResult) => ({
    at,
    result,
    trace,
    task,
    /** The fields as stored. */
    fields: Schema.decodeUnknownSync(StoredFields)(task.fields),
  });
  for (let guard = 0; guard < 60; guard++) {
    trace.push(at);
    const files = new Map(Object.entries(task.files));
    input.before(at, files);
    task = { ...task, files: Object.fromEntries(files) };
    const exit = await Effect.runPromiseExit(runStoredStep({ step: at, task, services, maybeModelChoice: input.modelChoice(at) }));
    if (Exit.isFailure(exit)) return stopped(Failed({ error: Option.getOrThrowWith(Cause.findErrorOption(exit.cause), () => Cause.squash(exit.cause)) }));
    const left = exit.value;
    task = taskAfter(task, left);
    if (Option.contains(input.maybeUntil, at)) return stopped(Stopped({ outcome: left.endState }));
    const maybeNext = stepAfter(left);
    if (Option.isNone(maybeNext)) return stopped(Ended({ end: endAfter(left) }));
    at = maybeNext.value;
  }
  throw new Error("the item reached no end");
};
/** What a run failed with. */
export const failureOf = ({ result }: Pick<Awaited<ReturnType<typeof runItem>>, "result">): unknown => {
  if (result._tag !== "Failed") throw new Error(`the run didn't fail: ${JSON.stringify(result)}`);
  return result.error;
};
