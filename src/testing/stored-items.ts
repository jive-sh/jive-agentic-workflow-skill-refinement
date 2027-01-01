import { Resources, type SelectedModel } from "@jive-sh/workflow-platform";
import { Array, Effect, Layer, Option, Record, Schema } from "effect";
import { FetchHttpClient } from "effect/http";
import fs from "node:fs";
import path from "node:path";
import { RefinementMachine } from "../env";
import { type IJev, Jev } from "../jev/interface";
import { AgentRunner } from "../platform";
import type { IRefinementMachine } from "../env";
import { modelGroups } from "../refinement";
import { shaOf } from "../skills/skill-text";
import { fakeGitHost } from "./fake-git-host";
import {
  answering,
  BARE_MACHINE,
  BETTER,
  classifierCall,
  draftText,
  fakeJev,
  fakeRunner,
  type FakeWrite,
  fakeWrite,
  machineCache,
  machineCacheFolder,
  RULE,
  setUp,
} from "./harness";
import { RecordedStep, runStoredStep, stepAfter, StoredTask, taskAfter, textsUnder } from "./recorded-run";

/** One item from its first step to its end: what each step stored, and what the machine's cache and the synced skills held then. */
export const RecordedRun = Schema.Struct({
  start: StoredTask,
  steps: Schema.Array(RecordedStep),
  cache: Schema.Record(Schema.String, Schema.String),
  skills: Schema.Record(Schema.String, Schema.String),
  /** Each commit the steps sent to the skills repository, sorted: its title, and its arguments' hash. */
  sent: Schema.Array(Schema.String),
  /** The hash of each request the steps made of a model, sorted: a parked item runs again when the prompts change. */
  asked: Schema.Array(Schema.String),
});
export type RecordedRun = typeof RecordedRun.Type;

/** What the Opus judge made of the original replies of the items' cases, which a judge is held to. */
export const BASELINES: IRefinementMachine["baselines"] = {
  replies: [
    { case: "case-02", pass: false },
    { case: "good-01", pass: true },
  ],
  actions: [
    { case: "case-01", pass: false },
    { case: "case-07", pass: false },
  ],
};

/** Later than any file the tests write, so the times in a record are only this one. */
export const NOW = new Date("2030-01-01T00:00:00Z");

const OWNER = "agentic-collaboration";
const OTHER = "autonomous-skill-refinement";
const OLD = "old-habits";
/**
 * What the items' skills hold beyond the harness's: a third skill to delete, examples to rewrite and delete, and an A/B case of
 * another section, which the judge is still calibrated on once the item's own section has its cases retired.
 */
const EXTRA_FILES = {
  [`${OWNER}/evals/cases/case-07.json`]: JSON.stringify({
    id: "case-07",
    kind: "action",
    his_question: "is it tested?",
    original_reply: "bad: installed it untested",
    his_reaction: "test it first",
    action: { state_before: ["a change is ready"], wanted: "a test before the install", went_wrong: "an install before the test" },
    section: { skill: OWNER, label: `${OWNER} § 1. Feedback › Changing skills`, by: "Classify", confidence: 0.9 },
  }),
  [`${OLD}/SKILL.md`]: "---\nname: old-habits\n---\n\n## Habits\n- Check the clock twice before noon.\n",
  [`${OLD}/history.md`]: '# History\n"keep this quote"\n',
  [`${OLD}/examples/clock.md`]: "# The clock\n",
  [`${OWNER}/examples/existing.md`]: "# Existing\n",
  [`${OWNER}/examples/obsolete.md`]: "# Obsolete\n",
};

/** The items as they arrive: no step has written to them yet. */
export const START: StoredTask = {
  fields: JSON.stringify({ item: "2026-11-17T00-00-00-reply-first", machine: "testbox" }),
  files: { "item.md": 'His words: "reply first". What drew it: I ran a tool before replying.' },
  notes: [],
};

/** A draft's JSON around its candidates, given as JSON since a writer's answer is text. */
const draftOf = (candidates: string) => draftText().replace(/"candidates":\[.*?\],"history"/, () => `"candidates":${candidates},"history"`);
const PROMINENT = JSON.stringify({ find: RULE, replace: BETTER });
const ALWAYS = JSON.stringify({ find: RULE, replace: `${RULE} Always.` });
const DELETED = JSON.stringify({ find: `${RULE}\n`, replace: "" });

export interface StoredItem {
  /** What each round of Draft answers, in order. */
  readonly drafts: ReadonlyArray<string>;
  /** Jev's answers that differ from the harness's, by the start of the question's key. */
  readonly answers: Readonly<Record<string, number>>;
  /** Whether each claim names a model the organization chose, as every managed claim does since 0.9.0. */
  readonly choosesModels: boolean;
  /** What the synced skills hold beyond every item's, by path. */
  readonly files: Readonly<Record<string, string>>;
  /** What the action judge's JSON holds beyond what it was asked for, as text. */
  readonly gradeExtra: string;
  /** Whether an earlier item had the judge calibrated on this machine, which keeps the calibration. */
  readonly isCalibratedEarlier: boolean;
}
const ON_NEW_MACHINE = { files: {}, gradeExtra: "", isCalibratedEarlier: false };

const FIRST_ITEMS: Readonly<Record<string, Omit<StoredItem, keyof typeof ON_NEW_MACHINE>>> = {
  "two skills, three examples and a merged case installed": {
    drafts: [
      draftOf(
        `[{"summary":"makes the rule prominent","edits":[${PROMINENT},{"skill":"${OTHER}","find":"Improve the skills.","replace":"Improve the skills. Keep them concise."}]` +
          `,"examples":[{"skill":"${OWNER}","name":"existing.md","text":"# Rewritten\\n"},{"skill":"${OWNER}","name":"obsolete.md","text":null},{"skill":"${OTHER}","name":"concise.md","text":"# Concise\\n"}]` +
          `,"merged_cases":[{"case":"case-02","into":"good-01"}]},{"summary":"edits text that is not there","edits":[{"find":"no such line","replace":"x"}]}]`,
      ),
    ],
    answers: {},
    choosesModels: true,
  },
  "a skill split, another deleted and a contradicted case retired": {
    drafts: [
      draftOf(
        `[{"summary":"splits the skill","edits":[${PROMINENT}],"new_skills":[{"name":"reply-order","description":"Loaded before a reply","body":"## Order\\n- State the answer before the evidence."}]` +
          `,"deleted_skills":["${OLD}"],"authorization_quotes":["reply first"]}]`,
      ),
    ],
    answers: { kept_: 0.1, contradicts: 0.95 },
    choosesModels: true,
  },
  "a second draft installed by a worker that chooses its own writer": {
    drafts: [
      draftOf(`[{"summary":"a change that helps nothing","edits":[${ALWAYS}]}]`),
      `{"candidates":[{"summary":"makes the rule prominent","edits":[${PROMINENT},{"find":"- Test before installing.","replace":"- Test every change before installing it."}]}]}`,
    ],
    answers: {},
    choosesModels: false,
  },
  "two drafts refused for a rule they delete": {
    drafts: [
      draftOf(`[{"summary":"deletes the rule","edits":[${DELETED}],"authorization_quotes":["reply first"]}]`),
      `{"candidates":[{"summary":"deletes the rule again","edits":[${DELETED}]}]}`,
    ],
    answers: { kept_: 0.1, scoped_: 0.1, removes_: 0.1 },
    choosesModels: true,
  },
  "no winner in two rounds": {
    drafts: [
      draftOf(`[{"summary":"a change that helps nothing","edits":[${ALWAYS}]}]`),
      `{"candidates":[{"summary":"helps nothing again","edits":[${ALWAYS}]}]}`,
    ],
    answers: {},
    choosesModels: true,
  },
  "a judge that is not calibrated": { drafts: [], answers: { meaning_match: 0.4, answer_first: 0.4 }, choosesModels: true },
};

/** A key no schema of this workflow names. A schema drops one in what it writes, without a word. */
const UNNAMED = '"note":{"unnamed":[1,null]}';
export const STORED_ITEMS: Readonly<Record<string, StoredItem>> = {
  ...Record.map(FIRST_ITEMS, (item) => ({ ...ON_NEW_MACHINE, ...item })),
  "unnamed keys in every answer and file, on a machine that calibrated the judge earlier": {
    drafts: [
      draftOf(`[{${UNNAMED},"summary":"a change that helps nothing","edits":[{${UNNAMED},${ALWAYS.slice(1)}]}]`)
        .replace('"history"', `${UNNAMED},"history"`)
        .replace('"eval_case":{', `"eval_case":{${UNNAMED},`),
      `{${UNNAMED},"candidates":[{${UNNAMED},"summary":"makes the rule prominent","edits":[{${UNNAMED},${PROMINENT.slice(1)}]` +
        `,"examples":[{${UNNAMED},"skill":"${OWNER}","name":"existing.md","text":"# Rewritten\\n"}]}]}`,
    ],
    answers: {},
    choosesModels: true,
    files: {
      [`${OWNER}/evals/cases/case-08.json`]:
        `{${UNNAMED},"his_question":"is it live?","id":"case-08","kind":"action","original_reply":"bad: a tool call first","his_reaction":"answer me"` +
        `,"action":{${UNNAMED},"state_before":["a deploy runs"],"wanted":"a reply first","went_wrong":"a tool call first"}}`,
    },
    gradeExtra: `,${UNNAMED}`,
    isCalibratedEarlier: true,
  },
  "four candidates refused, on a machine that calibrated both judges earlier": {
    drafts: [
      draftOf(
        `[{"summary":"deletes a skill another names","edits":[],"deleted_skills":["${OLD}"]}` +
          `,{"summary":"merges two cases that differ","edits":[${PROMINENT}],"merged_cases":[{"case":"case-02","into":"good-01"}]}]`,
      ),
      `{"candidates":[{"summary":"merges a case that isn't there","edits":[${PROMINENT}],"merged_cases":[{"case":"case-99","into":"good-01"}]}` +
        `,{"summary":"deletes the rule","edits":[${DELETED}],"authorization_quotes":["reply first"]}]}`,
    ],
    answers: { same: 0.1, kept_: 0.1, attributed_: 0.1 },
    choosesModels: false,
    files: { "clocks/SKILL.md": "---\nname: clocks\n---\n\n## Clocks\n- `old-habits` says when to check one.\n" },
    gradeExtra: "",
    isCalibratedEarlier: true,
  },
};

const WRITER = { ...modelGroups.drafting.choices[0], connector: "Primary" };
const CLASSIFIER = { ...modelGroups.checking.choices[0], connector: "Classifier" };
const DECISIONS = ["classify", "choose", "retire", "install"];
/** The model the organization reserves for a step's claim. */
export const choiceFor = (step: string): SelectedModel => (DECISIONS.includes(step) ? CLASSIFIER : WRITER);

/** The machine's one subscription, under a name no record may hold. */
const BINDINGS: Option.Option.Value<IRefinementMachine["maybeBindings"]> = {
  selectionFor: () =>
    Option.some({
      run: (use) =>
        use({
          tool: "private-account",
          provider: "claude",
          model: WRITER.model,
          *write() {
            return yield* Effect.die("every call goes through the agent runner");
          },
        }),
    }),
};

/** One machine's services for an item's steps, with each request to a model kept by its hash. */
export const machineOf = ({ root, name, item }: { readonly root: string; readonly name: string; readonly item: StoredItem }) => {
  const { skillsRoot } = setUp(root, name.replaceAll(/[^a-z0-9]+/g, "-"));
  for (const [file, text] of Object.entries({ ...EXTRA_FILES, ...item.files })) {
    fs.mkdirSync(path.dirname(path.join(skillsRoot, file)), { recursive: true });
    fs.writeFileSync(path.join(skillsRoot, file), text);
  }
  const host = fakeGitHost(skillsRoot);
  const cache = machineCache(skillsRoot);
  const asked: string[] = [];
  const sent: string[] = [];
  const drafts = [...item.drafts];
  const gradeWithExtra = (call: { readonly prompt: string }, text: string) =>
    call.prompt.startsWith("Grade what an agent decided") ? text.replace(/}$/, () => `${item.gradeExtra}}`) : text;
  const reply = fakeWrite();
  const answers = answering(fakeJev(), ({ key, answer }) =>
    Option.match(
      Array.findFirst(Object.entries(item.answers), ([start]) => key.startsWith(start)),
      { onNone: () => answer, onSome: ([, changed]) => changed },
    ),
  );
  const jev: IJev = {
    *ask(input) {
      asked.push(shaOf(JSON.stringify(input)));
      return yield* answers.ask(input);
    },
  };
  const write: FakeWrite = (call) => {
    asked.push(shaOf(JSON.stringify(call)));
    return call.prompt.includes('Return only JSON: {"candidates"')
      ? Option.getOrThrow(Option.fromUndefinedOr(drafts.shift()))
      : gradeWithExtra(call, reply(call));
  };
  const call = classifierCall(jev, host.resources);
  const services = Layer.mergeAll(
    Layer.succeed(RefinementMachine, {
      ...BARE_MACHINE,
      maybeBindings: Option.liftPredicate(BINDINGS, () => item.choosesModels),
      cache,
      now: () => NOW.getTime() / 1000,
      baselines: BASELINES,
    }),
    Layer.succeed(Jev, jev),
    Layer.succeed(AgentRunner, fakeRunner(write)),
    Layer.succeed(FetchHttpClient.Fetch, host.fetch),
    Layer.succeed(Resources.Resources, {
      *call(input) {
        if (input.function === "commitSource") sent.push(`${String(input.args["title"])} ${shaOf(JSON.stringify(input.args))}`);
        return yield* call(input);
      },
    }),
  );
  return {
    services,
    host,
    call,
    cache,
    asked,
    skills: () => host.texts(),
    sent,
    /** What the machine keeps: the tree it downloaded only by its name, since every file of it is in `skills`. */
    kept: () => Record.map(textsUnder(machineCacheFolder(skillsRoot)), (text, file) => (file.startsWith("skills-repository/") ? "" : text)),
  };
};

/** Runs an item's steps in turn on one machine until one ends the item. */
export const record = async (input: {
  readonly root: string;
  readonly name: string;
  readonly item: StoredItem;
  /** What the step at `index` is taken to have left for the next one, given what it did leave. */
  readonly storedAs: (at: { readonly index: number; readonly left: RecordedStep }) => RecordedStep;
}): Promise<RecordedRun> => {
  const machine = machineOf(input);
  if (input.item.isCalibratedEarlier) {
    const earlier = { ...START, fields: START.fields.replace("2026-11-17", "2026-11-16") };
    const maybeModelChoice = Option.liftPredicate(choiceFor("calibrate"), () => input.item.choosesModels);
    await Effect.runPromise(runStoredStep({ step: "calibrate", task: earlier, services: machine.services, maybeModelChoice }));
  }
  const steps: Array<RecordedStep> = [];
  let task = START;
  let maybeStep = Option.some("calibrate");
  while (Option.isSome(maybeStep)) {
    const step = maybeStep.value;
    const left = await Effect.runPromise(
      runStoredStep({
        step,
        task,
        services: machine.services,
        maybeModelChoice: Option.liftPredicate(choiceFor(step), () => input.item.choosesModels),
      }),
    );
    task = taskAfter(task, input.storedAs({ index: steps.length, left }));
    steps.push(left);
    maybeStep = stepAfter(left);
  }
  return { start: START, steps, cache: machine.kept(), skills: machine.skills(), sent: machine.sent.sort(), asked: machine.asked.sort() };
};
