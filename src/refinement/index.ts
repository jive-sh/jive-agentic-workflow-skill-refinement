/**
 * SKILL REFINEMENT: ONE RUN PER FEEDBACK ITEM, EACH STEP A FRESH, SMALL CALL.
 *
 *   Pick              takes the head of the intake's queue.
 *   Calibrate judge   Jev, the judge of reply cases, grades the original replies Alex objected to (and the one he called
 *                     good) once per judge version; agreeing with him less often than the Opus judge did ends the run here.
 *   Classify          Jev names the skill section the item is about, and whether it is new, a repeat or a correction;
 *                     a section that points to another skill's section for the rule is asked again with those sections.
 *   Draft             the generative model reads every synced skill (whole while they fit its budget, that skill first,
 *                     with its line budget where it states a cap), their example names, its rules for changing skills and
 *                     the item, and writes candidate changes, the item's example and its A/B case. A candidate may edit
 *                     any synced skill, create or delete one, and write, merge or delete example files (`change.ts`). It
 *                     applies when its edits do, nothing it deletes is still named, and every sentence it takes out that
 *                     no synced skill holds after it is still required by its new text, or explicitly superseded or
 *                     asked to be removed in the item.
 *   Choose examples   each A/B case records the section that owns its failure (Classify's, for a case a run wrote); the
 *                     changed sections' cases (the item's section, and each one a candidate rewrites), and the item's own,
 *                     are tested. Jev places only a case with no section
 *                     recorded, or whose section is gone, and the answer is written into the case file.
 *   Retire cases      Jev answers, for each chosen case, whether the item's own words contradict what the case expects; a
 *                     case they do is moved to the retired cases with the item, its date and his words, and is not tested.
 *   A/B               for each chosen case, the generative model writes the reply under the current text and under
 *                     each candidate, two samples each.
 *   Judge             each reply goes to its case kind's judge: an action case to the Opus judge, a reply case to Jev;
 *                     candidates are ranked by their passes.
 *   Install           the best candidate that fails no case the current text passes, the shortest of equals, is committed
 *                     to the skills repository, rebased on any edit committed since Draft, then the repository's head
 *                     must still hold each skill it wrote as installed.
 *
 * With no winner (or no candidate that applies), Draft writes new candidates once more in the same run, reading why each
 * reply failed, against the same case; the current text's replies and verdicts are reused, so only the new candidates
 * are written and judged. Run on 23 past runs (2026-11-19), every run with no winner failed the item's own case under
 * the current text and both candidates alike, most often for a part another rule of the skill requires (a quote of his
 * message, a Blocked on you line), which a change to the one rule the item names cannot fix: those reasons reached Draft
 * only as a note for a next run, and an item whose inputs are unchanged gets none.
 *
 * The content rules (what a good change is) live in the `autonomous-skill-refinement` skill around this code; Draft
 * reads them from it each run. Jev classifies and judges; only Draft and A/B, which must write text, call a generative model,
 * except where TypeSafe cannot answer Jev's questions and a writer answers them instead (`jev/writer.ts`).
 */
import type { WorkflowGraph } from "@jive-sh/workflow-platform";
import { Array, Effect, Equal, Option, Record, Result, Schema } from "effect";
import { Jev } from "../jev/interface";
import type { OutsideServiceUnavailable } from "../jev/failure";
import { fileJson } from "../json";
import { Writer, type IWriter, type WriterError, type Written } from "../writer/interface";
import { findLineBudget, pointedSections, shaOf, SkillFiles, type SkillSection } from "../skills/skill-text";
import {
  actionJudgePrompt,
  actionJudgeRetryPrompt,
  actionPasses,
  ActionVerdict,
  type CaseSection,
  caseSummary,
  encodeCase,
  EvalCase,
  judgeOf,
  judgeQuestions,
  judgeState,
  judgeVersion,
  nextCaseFile,
  REPLY_CRITERIA,
  verdictOf,
  writerPrompt,
  writerSystem,
} from "../evals/cases";
import {
  Candidate,
  CANDIDATE_JSON,
  CHANGE_POWERS,
  changeOf,
  Checked,
  makeChange,
  InstalledChange,
  installedWords,
  PREFER_SHORTER,
  readSkillsNow,
  rejectedRules,
  shasOf,
  skillsContext,
  systemKey,
  versionSkills,
  type SkillsNow,
} from "./change";

import type { CaseHost, InferenceSubscription, RefinementDeps } from "./host";
export * as change from "./change";
export * as evals from "../evals/cases";
export * as skillText from "../skills/skill-text";
export * as writer from "../writer/interface";
export * as jev from "../jev/interface";
export * from "./host";
export { modelGroups, resources } from "./models";
export { InstalledChange };
const jsonIn = (text: string) => text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1);
const action = (resource: string, name: string) => ({ op: "action" as const, resource, name });
export const installationEffects = [
  action("synced skill", "create"),
  action("synced skill", "update"),
  action("synced skill", "delete"),
  action("synced example", "write"),
  action("synced example", "delete"),
  action("skill history", "append"),
];
export const WORKFLOW = "Skill refinement";
/** What the workflow does, in a line: its definition's description and the dashboard's top level. */
export const WORKFLOW_DESCRIPTION = "Turns each feedback item into a tested change to the synced skills.";
/** The skill that owns this process: Draft reads its rules for a good change on each run. */
export const OWNING_SKILL = "autonomous-skill-refinement";
/** Replies written per case and version: one varies too much to decide on (`evals/README.md`). */
export const SAMPLES = 2;
/** Candidate edits drafted per item. */
export const CANDIDATES = 2;
/** Draft's tries per run: the first, and one more that reads why the first one's replies failed. */
export const DRAFT_ROUNDS = 2;
/** Writer calls at once. */
const WRITERS_AT_ONCE = 4;

export const Classified = Schema.Struct({
  skill: Schema.String,
  section: Schema.String,
  sectionConfidence: Schema.Finite,
  kind: Schema.String,
  kindConfidence: Schema.Finite,
  jevModel: Schema.String,
});
/** Each synced skill's hash, by name. */
const SkillShas = Schema.Record(Schema.String, Schema.String);
const CheckedCandidate = Schema.Struct({ summary: Schema.String, ...Checked.fields });
/*
 * Every record below keeps its fields in the order a step has always stored them, since a task's records are checked by their hash.
 */
/**
 * A round of Draft: the skill it is for, that skill's hash and every synced skill's (`on`, from 0.21.0) when it read them,
 * its file, and each candidate's check.
 */
export const Drafted = Schema.Struct({
  skill: Schema.String,
  draftedOn: Schema.String,
  on: Schema.OptionFromOptionalKey(SkillShas),
  file: Schema.String,
  costUsd: Schema.Finite,
  candidates: Schema.Array(CheckedCandidate),
});
export type Drafted = typeof Drafted.Type;
/** The cases chosen, of how many, and how many of those Jev placed in this run (none recorded before 0.20.0). */
export const Chosen = Schema.Struct({
  cases: Schema.Array(Schema.String),
  considered: Schema.Finite,
  placed: Schema.OptionFromOptionalKey(Schema.Finite),
  sections: Schema.OptionFromOptionalKey(Schema.Array(Schema.String)),
});
export type Chosen = typeof Chosen.Type;
export const Retired = Schema.Struct({
  retired: Schema.Array(Schema.Struct({ case: Schema.String, file: Schema.String, contradicts: Schema.Finite })),
  kept: Schema.Array(Schema.String),
  quote: Schema.String,
});
export const Calibration = Schema.Struct({
  fingerprint: Schema.String,
  agreed: Schema.Finite,
  graded: Schema.Finite,
  opusAgreed: Schema.Finite,
  opusGraded: Schema.Finite,
  actionAgreed: Schema.Finite,
  actionGraded: Schema.Finite,
  actionBaselineAgreed: Schema.Finite,
  actionBaselineGraded: Schema.Finite,
  usable: Schema.Boolean,
  file: Schema.String,
  /** The verdicts it rests on. Only the machine's own copy has them, so a pass that takes that copy records them too. */
  verdicts: Schema.OptionFromOptionalKey(Schema.Array(Schema.Unknown)),
  actions: Schema.OptionFromOptionalKey(Schema.Array(Schema.Unknown)),
});
/** A round's A/B replies: `currentKey` names what the current text's writer read, so a later round reuses them only for the same. */
export const Replies = Schema.Struct({
  file: Schema.String,
  replies: Schema.Finite,
  writer: Schema.OptionFromOptionalKey(Schema.String),
  reused: Schema.OptionFromOptionalKey(Schema.Boolean),
  currentKey: Schema.OptionFromOptionalKey(Schema.String),
  costUsd: Schema.Finite,
});
export type Replies = typeof Replies.Type;
/** The versions a round compared, as `rank` orders them; the winner is a candidate's number in the draft. */
const Ranking = Schema.Struct({
  versions: Schema.Array(
    Schema.Struct({ version: Schema.String, passes: Schema.Finite, of: Schema.Finite, score: Schema.Finite, losesTo: Schema.Array(Schema.String) }),
  ),
  winner: Schema.OptionFromNullOr(Schema.Finite),
  why: Schema.String,
});
export const Ranked = Schema.Struct({ file: Schema.String, ...Ranking.fields });

/** What Draft writes for one item, as the model returns it. */
export const DraftReply = Schema.Struct({
  candidates: Schema.Array(Candidate),
  history: Schema.String,
  example: Schema.Struct({ name: Schema.String, text: Schema.String }),
  eval_case: Schema.Struct({
    his_question: Schema.String,
    original_reply: Schema.String,
    his_reaction: Schema.String,
    state_before: Schema.Array(Schema.String),
    wanted: Schema.String,
    went_wrong: Schema.String,
  }),
});
export type DraftReply = typeof DraftReply.Type;
/** A round's draft file: the draft, what it was written on, the writer's own words, and each candidate's check once all are checked. */
const DraftFile = Schema.Struct({
  ...DraftReply.fields,
  skill: Schema.String,
  draftedOn: Schema.String,
  on: SkillShas,
  raw: Schema.String,
  checks: Schema.OptionFromOptionalKey(Schema.Array(CheckedCandidate)),
});
/** A round's replies file: one written reply per case, version and sample. */
const RepliesFile = Schema.Array(
  Schema.Struct({ case: EvalCase, version: Schema.Finite, sample: Schema.Finite, reply: Schema.String, costUsd: Schema.Finite }),
);
const ReplyJudged = { caseId: Schema.String, version: Schema.Finite, sample: Schema.Finite };
const Grade = { pass: Schema.Boolean, score: Schema.Finite };
/** One reply's verdict, by its case kind's judge. */
const Judged = Schema.Union([
  Schema.Struct({ ...ReplyJudged, judge: Schema.Literal("opus"), verdict: ActionVerdict, ...Grade }),
  Schema.Struct({ ...ReplyJudged, judge: Schema.Literal("jev"), answers: Schema.Record(Schema.String, Schema.Finite), ...Grade }),
]);
type Judged = typeof Judged.Type;
/** A round's verdicts file. */
const JudgedFile = Schema.Struct({ judged: Schema.Array(Judged), ranked: Ranking });
/** The action judge's grades of the originals, as a machine keeps them. */
const OriginalGrades = Schema.Array(Schema.Struct({ id: Schema.String, pass: Schema.Boolean, why: Schema.String }));

/** What a later round of Draft writes: new candidates for the same case. */
const RevisedCandidates = Schema.Struct({ candidates: DraftReply.fields.candidates });

/** Let every in-flight call settle so a failed batch keeps the spend of every attempt. */
const batch = <A, B, E, R>(items: ReadonlyArray<A>, run: (item: A) => Effect.Effect<B, E, R>) =>
  Effect.gen(function* () {
    const results = yield* Effect.forEach(items, (item) => Effect.result(run(item)), { concurrency: WRITERS_AT_ONCE });
    return yield* Effect.forEach(results, (result) => (Result.isSuccess(result) ? Effect.succeed(result.success) : Effect.fail(result.failure)));
  });

/**
 * How likely Jev must find it that the item's own words contradict what a case expects, for the case to be retired: the
 * bar Draft holds a quote to before it may replace a rule (`DIRECT_CONFLICT_CUT` in `change.ts`), since retiring a case
 * lets a change through that the case would have stopped.
 */
const RETIRE_CUT = 0.8;

/**
 * The candidates A/B tests: those Draft found may be tested, as changes of the skills' text now, each under the number
 * Draft gave it (`version`), which Judge ranks it by and Install takes the winner by, whichever others stop applying. Pure.
 */
export const testedVersions = (input: { readonly candidates: ReadonlyArray<Candidate>; readonly drafted: Drafted; readonly now: SkillsNow }) =>
  input.candidates.flatMap((candidate, i) => {
    if (!Option.exists(Array.get(input.drafted.candidates, i), ({ applies }) => applies)) return [];
    const applied = changeOf({ now: input.now, primary: input.drafted.skill, candidate });
    return Result.isSuccess(applied) ? [{ candidate, version: i + 1, change: applied.success }] : [];
  });

/** Every section of the skills as Jev chooses among them: its label, and its opening as what it means. Pure. */
const sectionCriteria = (sections: ReadonlyArray<{ readonly label: string; readonly text: string }>) =>
  Object.fromEntries(sections.map((x) => [x.label, x.text.slice(0, 600)]));

/**
 * WHERE AN ITEM GOES: the skill whose sections Jev gives the most probability in all, then that skill's likeliest section.
 * Taking the single likeliest section put an item about how packages are laid out in effect's "Which conventions win" at
 * 0.17, by the word the two share, while senior-swe's sections held 0.53 in all. Measured on 10 items whose skill was known
 * (2026-11-16): the same skill as the single likeliest section on the other 9; asking for the skill first, from each
 * skill's description and opening, got 8 of 10. Pure.
 */
export const placeBySkill = (input: { readonly probabilities: Readonly<Record<string, number>>; readonly sections: ReadonlyArray<SkillSection> }) => {
  const skillOf = new Map(input.sections.map((x) => [x.label, x.skill]));
  const perSkill = new Map<string, number>();
  for (const [label, p] of Object.entries(input.probabilities)) {
    const maybeSkill = Option.fromUndefinedOr(skillOf.get(label));
    if (Option.isNone(maybeSkill)) continue;
    const sum = Option.getOrElse(Option.fromUndefinedOr(perSkill.get(maybeSkill.value)), () => 0);
    perSkill.set(maybeSkill.value, sum + p);
  }
  const likeliest = (entries: Iterable<readonly [string, number]>) =>
    Option.getOrThrowWith(Array.head([...entries].sort((a, b) => b[1] - a[1])), () => new Error("Jev gave no section of the synced skills a probability"));
  const [skill, skillProbability] = likeliest(perSkill);
  const inSkill = Object.entries(input.probabilities).filter(([label]) => Option.contains(Option.fromUndefinedOr(skillOf.get(label)), skill));
  const [section, sectionProbability] = likeliest(inSkill);
  return { skill, skillProbability, section, sectionProbability };
};

/**
 * WHERE A CASE WITH NO SECTION GOES: Jev names the skill, each listed by its section headings, then the section within it,
 * each by its opening. One question over every section's opening was about 19,000 tokens a case, and Choose examples asked
 * it for all 410 cases each time any section's opening changed: 4,880 requests and 92.5M of the day's 93.3M Jev input
 * tokens on one machine (2026-12-09). The two questions are about 1,200 tokens and 450 to 5,300 (senior-swe's 31
 * sections). Its spend is on the step's record.
 */
const placeCase = <R, E extends { readonly reason: string }>(
  { recordJevSpend }: CaseHost<R, E>,
  input: { readonly evalCase: EvalCase; readonly sections: ReadonlyArray<SkillSection> },
) =>
  Effect.gen(function* () {
    const jev = yield* Jev;
    const example = caseSummary(input.evalCase);
    const skills = [...new Set(input.sections.map((x) => x.skill))];
    const bySkill = yield* jev.ask({
      state: { example },
      questions: {
        skill: {
          type: "choice",
          instructions: "Which skill holds the rule whose breaking this example shows? Each skill is listed by its section headings.",
          criteria: Object.fromEntries(
            skills.map((skill) => [
              skill,
              input.sections
                .filter((x) => x.skill === skill)
                .map((x) => x.label.slice(skill.length + " § ".length))
                .join("; "),
            ]),
          ),
        },
      },
    });
    yield* recordJevSpend(`choose ${input.evalCase.id} skill`, bySkill.model, bySkill.inputTokens, bySkill.outputTokens);
    const skill = bySkill.answers.skill.choice;
    const within = input.sections.filter((x) => x.skill === skill);
    if (within.length === 0) return yield* Effect.fail(`Jev placed case ${input.evalCase.id} in skill ${skill}, which has no sections`);
    const bySection = yield* jev.ask({
      state: { example },
      questions: {
        section: {
          type: "choice",
          instructions: `Which section of the skill ${skill} holds the rule whose breaking this example shows?`,
          criteria: sectionCriteria(within),
        },
      },
    });
    yield* recordJevSpend(`choose ${input.evalCase.id} section`, bySection.model, bySection.inputTokens, bySection.outputTokens);
    return {
      skill,
      label: bySection.answers.section.choice,
      by: "Choose examples",
      confidence: bySkill.answers.skill.confidence * bySection.answers.section.confidence,
    } satisfies CaseSection;
  });

/**
 * THE EXAMPLES OF THE CHANGED RULES: the cases whose recorded section is one a change rewrites (the item's own case is
 * added by A/B). Asked as "does this rule govern it?", Jev said yes to 51 of 102 cases for one rule (2026-11-16), which
 * would have cost about $21 of A/B for one item. A case records its section in its own file, which syncs: Install writes
 * Classify's, and a case with none, or whose section is no longer in the skills (an edit removed or renamed it), is placed
 * once by Jev (`placeCase`) and its answer written back, so every machine reads it and none asks again. A case whose
 * section still exists keeps it, however the section's text changes. Before 0.20.0 each machine kept its own answers,
 * keyed by every section's opening, so any install that touched one asked every case again.
 */
export const chooseExamples = <R, E extends { readonly reason: string }>(
  input: { readonly sections: ReadonlyArray<string>; readonly casesFolder: string },
  host: CaseHost<R, E>,
) =>
  Effect.gen(function* () {
    const { readCaseFiles, readCase, recordCaseSection } = host;
    const sections = yield* (yield* SkillFiles).sections();
    const labels = new Set(sections.map((x) => x.label));
    const cases = yield* readCaseFiles(input.casesFolder);
    const owners = yield* Effect.forEach(
      cases,
      ({ file, evalCase }) =>
        Effect.gen(function* () {
          const findOwner = ({ section }: EvalCase) => Option.filter(section, ({ label }) => labels.has(label));
          const maybeKnown = findOwner(evalCase);
          if (Option.isSome(maybeKnown)) return { id: evalCase.id, section: maybeKnown.value.label, placed: false };
          // Another machine's run may have placed it since this one read the cases: its answer arrives in the synced file.
          const now = yield* readCase({ folder: input.casesFolder, file });
          const maybePlaced = findOwner(now);
          if (Option.isSome(maybePlaced)) return { id: evalCase.id, section: maybePlaced.value.label, placed: false };
          const section = yield* placeCase(host, { evalCase: now, sections });
          yield* recordCaseSection({ folder: input.casesFolder, file, section });
          return { id: evalCase.id, section: section.label, placed: true };
        }),
      { concurrency: 8 },
    );
    const wanted = new Set(input.sections);
    return {
      cases: owners.filter((o) => wanted.has(o.section)).map((o) => o.id),
      considered: cases.length,
      placed: Option.some(owners.filter((o) => o.placed).length),
      sections: Option.some([...wanted]),
    } satisfies Chosen;
  });

/**
 * The skill's line budget, for a skill that states a cap: told to Draft before it writes, since a candidate over the cap
 * is refused after it (every jive item ended "no candidate applies: the skill would have 218 lines, over its own cap of
 * 200", the skill already at 201). Pure.
 */
const lineBudgetLine = (text: string): string =>
  Option.match(findLineBudget(text), {
    onNone: () => "",
    onSome: (budget) =>
      `The skill has ${budget.lines} lines and states its own cap of ${budget.cap}${budget.lines >= budget.cap ? ", so it has no room for a line more" : ""}. A candidate that leaves it over ${budget.cap} lines is refused: one that would go over compacts the skill in the same edits, the way the skill's own rule for its length says.`,
  });

/** What Draft writes candidates from: the item, where Jev placed it, and the skill it changes. */
export interface DraftInput {
  readonly itemText: string;
  readonly section: string;
  readonly sectionConfidence: number;
  readonly kind: string;
  /** Earlier runs' outcomes on this item, as the platform keeps them for the next agent; empty for none. */
  readonly notes: string;
  readonly examples: ReadonlyArray<string>;
  readonly skill: string;
  readonly skillText: string;
  /** Every synced skill as Draft reads them (`skillsContext`), that skill first; none, and only that skill is shown. */
  readonly maybeSkills: Option.Option<string>;
}

/** Draft's system prompt: the rules for changing skills, from the skill that owns them. Pure. */
export const draftSystem = (howToChange: string): string =>
  `You maintain Alex's skills: the rules every agent working for him loads. You change the synced skills for one piece of his feedback: any of them, not only the one it is about. These are the rules for changing skills, from the skill that owns them (${OWNING_SKILL}):\n\n${howToChange}`;

const draftContext = (input: DraftInput): ReadonlyArray<string> => [
  `The feedback item, as the agent that received it handed it over:\n${input.itemText}`,
  `Jev classified it as about "${input.section}" (confidence ${input.sectionConfidence.toFixed(2)}), kind: ${input.kind}.`,
  input.notes.length > 0 ? `Earlier tries on this item, and why they ended:\n${input.notes}` : "",
  `The skill it is about: ${input.skill}. Its example files, by name: ${input.examples.join(", ")}`,
  Option.getOrElse(input.maybeSkills, () => `The skill ${input.skill}'s whole text now:\n<<<SKILL ${input.skill}\n${input.skillText}\nSKILL>>>`),
  lineBudgetLine(input.skillText),
];

const EDITS_ASKED = `each a change to the synced skills. ${CHANGE_POWERS} ${PREFER_SHORTER}`;

const AUTHORIZATION_ASKED =
  "Keep every requirement except what Alex’s own words in this item directly contradict or ask to remove. Those words are his yes to replace or remove that requirement. Replace it everywhere the target skill requires it, preserve the other clauses, and copy the exact authorizing words into authorization_quotes. Use an empty list if the change preserves every requirement. An agent’s paraphrase or general complaint is insufficient.";

/** Draft's first prompt for an item: candidates, the history entry, the example and the item's A/B case. Pure. */
export const draftPrompt = (input: DraftInput): string =>
  [
    ...draftContext(input),
    `Write ${CANDIDATES} different candidate changes, ${EDITS_ASKED}` +
      ' Also write the history entry for history.md (a "## " heading naming the rule, then his words, the date and what drew them), the example file (name and text: what happened, his words, why), and the A/B case for this instance as an action case.',
    AUTHORIZATION_ASKED,
    "Make the action case answerable: the replay writer sees only his_question and state_before and has no tools." +
      " Give it the request to act on, not a note saying the request is unavailable. In state_before, include any earlier requirements still in force and the concrete facts, figures or links it will need to act or reply without guessing." +
      " If the handoff lacks a necessary detail, use a clearly hypothetical fixture that exercises the same requirement. Keep fixture values out of the history and the example of what actually happened." +
      " Keep the expected behavior and the original mistake out of state_before. The judge gets those separately as wanted and went_wrong.",
    "The case tests the behavior his reaction is about, and nothing else. Set his_question at the moment that behavior is decided, and keep the task around it no bigger than that decision needs." +
      " Write wanted as only what his reaction asks for, in about his words: never a spec of the rest of the task (which files, how many tests, which fields), since the judge fails a reply on anything wanted lists." +
      " A reply that breaks his rule must fail it, and one that follows his rule must pass it whatever else it does well or badly.",
    `Return only JSON: {"candidates": [${CANDIDATE_JSON}], "history": "...", "example": {"name": "topic-words.md", "text": "..."}, "eval_case": {"his_question": "his message that the agent acted on", "original_reply": "what the agent did and said", "his_reaction": "his exact words", "state_before": ["fact"], "wanted": "...", "went_wrong": "..."}}`,
  ]
    .filter(Boolean)
    .join("\n\n");

/**
 * Draft's next prompt in a run whose candidates did not win: the same item and case, the candidates tried, and why each
 * reply failed, for new candidates only; the case stays as the first round wrote it, so a candidate is never measured
 * against an easier one. Pure.
 */
export const reviseDraftPrompt = (
  input: DraftInput & {
    readonly evalCase: DraftReply["eval_case"];
    readonly tried: ReadonlyArray<{ readonly summary: string; readonly why: string; readonly rejected: Checked["rejected"] }>;
    readonly whyNoneWon: string;
  },
): string =>
  [
    ...draftContext(input),
    `The A/B case every candidate is tested on, which a winner must pass:\n${fileJson(input.evalCase)}`,
    `The candidates already tried for this item:\n${input.tried.map((t, i) => `${i + 1}. ${t.summary} (${t.why})${Option.match(t.rejected, { onNone: () => "", onSome: rejectedRules })}`).join("\n")}`,
    `Why none of them won: ${input.whyNoneWon}`,
    "Each failure above is a judge's reason for one reply written under one version of the skill: the current text or a candidate. A failure every version shares comes from text they all keep, which can be a rule other than the one the feedback names." +
      ` Find the rules in the skills' text that produce the failures, and write ${CANDIDATES} new candidate changes that remove them, ${EDITS_ASKED}`,
    AUTHORIZATION_ASKED,
    `Return only JSON: {"candidates": [${CANDIDATE_JSON}]}`,
  ]
    .filter(Boolean)
    .join("\n\n");

/**
 * Draft's version: its prompts on fixed inputs, and the counts a run tests with. With the judge's version and the skills'
 * text it decides when an item that ended without an install runs again (`configFingerprint`). Pure.
 */
export const draftVersion = (): string => {
  const fixed: DraftInput = {
    itemText: "",
    section: "",
    sectionConfidence: 0,
    kind: "",
    notes: "",
    examples: [],
    skill: "",
    skillText: "",
    maybeSkills: Option.none(),
  };
  return JSON.stringify({
    system: draftSystem(""),
    first: draftPrompt(fixed),
    revise: reviseDraftPrompt({
      ...fixed,
      evalCase: { his_question: "", original_reply: "", his_reaction: "", state_before: [], wanted: "", went_wrong: "" },
      tried: [],
      whyNoneWon: "",
    }),
    CANDIDATES,
    SAMPLES,
    DRAFT_ROUNDS,
  });
};

/** A round's file in the run folder: the first round's keeps its plain name. Pure. */
const roundFile = (name: string, round: number): string => (round === 1 ? `${name}.json` : `${name}-${round}.json`);

/** What calibration measured, in a line: each judge against its baseline. Pure. */
export const calibrationLine = (c: typeof Calibration.Type) =>
  `Jev agrees with Alex on ${c.agreed} of ${c.graded} original replies (Opus judge: ${c.opusAgreed} of ${c.opusGraded})` +
  (c.actionGraded === 0
    ? ""
    : `; the action judge fails ${c.actionAgreed} of ${c.actionGraded} action originals he objected to (original prompt: ${c.actionBaselineAgreed} of ${c.actionBaselineGraded})`);

export const meetsActionBar = ({
  rejected,
  total,
  expected,
  baseline,
}: {
  readonly rejected: number;
  readonly total: number;
  readonly expected: number;
  readonly baseline: number;
}) => total > 0 && baseline > 0 && rejected * baseline >= expected * total;

export const steps = {
  PICK: {
    name: "Pick",
    runs: "deterministic",
    description: "Take the next feedback item from the queue.",
    success: Schema.Option(Schema.String),
    picked: Option.isSome,
  },
  CALIBRATE: {
    modelGroup: "drafting",
    endStates: ["usable", "notUsable", "failed"],
    name: "Calibrate judge",
    runs: "agentic",
    shared: true,
    description: "Check whether the judges agree with past feedback often enough to grade new replies.",
    success: Calibration,
    reason: (c: typeof Calibration.Type) => calibrationLine(c),
  },
  CLASSIFY: {
    modelGroup: "checking",
    endStates: ["classified", "failed"],
    name: "Classify",
    runs: "agentic",
    description: "Identify the affected skill section and whether the feedback is new, repeated or a correction.",
    success: Classified,
    reason: (c: typeof Classified.Type) => `${c.section} (${c.kind})`,
  },
  DRAFT: {
    modelGroup: "drafting",
    endStates: ["drafted", "covered", "draftAgain", "noneApplied", "failed"],
    name: "Draft",
    runs: "agentic",
    description: "The agent proposes changes to skill instructions and examples based on the feedback.",
    success: Drafted,
    reason: (d: typeof Drafted.Type) => `${d.candidates.filter((c) => c.applies).length} of ${d.candidates.length} candidates apply`,
  },
  CHOOSE: {
    modelGroup: "checking",
    endStates: ["chosen", "failed"],
    name: "Choose examples",
    runs: "agentic",
    description: "Select the examples that test each section the proposed edits would change.",
    success: Chosen,
    reason: (c: typeof Chosen.Type) =>
      `${c.cases.length} of ${c.considered} cases${Option.match(
        Option.filter(c.placed, (placed) => placed > 0),
        { onNone: () => "", onSome: (placed) => `, ${placed} placed by Jev` },
      )}`,
  },
  RETIRE: {
    modelGroup: "checking",
    endStates: ["retired", "failed"],
    name: "Retire cases",
    runs: "agentic",
    description: "Archive examples that contradict the new feedback and exclude them from testing.",
    success: Retired,
    reason: (r: typeof Retired.Type) => `${r.retired.length} of ${r.retired.length + r.kept.length} cases retired`,
  },
  AB: {
    modelGroup: "drafting",
    endStates: ["written", "failed"],
    name: "A/B",
    runs: "agentic",
    description: "Write replies to the same examples using the current instructions and each proposed edit.",
    success: Replies,
    reason: (r: typeof Replies.Type) => `${r.replies} replies, $${r.costUsd.toFixed(2)}`,
  },
  JUDGE: {
    modelGroup: "drafting",
    endStates: ["winner", "draftAgain", "noWinner", "failed"],
    name: "Judge",
    runs: "agentic",
    description: "Compare the replies and reject edits that make an example worse.",
    success: Ranked,
    reason: (r: typeof Ranked.Type) => r.why,
  },
  INSTALL: {
    modelGroup: "checking",
    endStates: ["installed", "noLongerApplies", "failed"],
    name: "Install",
    runs: "agentic",
    description: "Apply the winning edits, preserve unrelated changes and verify that every updated skill synced.",
    success: InstalledChange,
    reason: (i: typeof InstalledChange.Type) => i.syncListLine,
  },
} as const;
/** Display text is independent of the activity names persisted in existing SQLite runs. */
export const titles = {
  PICK: steps.PICK.name,
  CALIBRATE: steps.CALIBRATE.name,
  CLASSIFY: steps.CLASSIFY.name,
  DRAFT: "Propose skill edits",
  CHOOSE: steps.CHOOSE.name,
  RETIRE: steps.RETIRE.name,
  AB: steps.AB.name,
  JUDGE: steps.JUDGE.name,
  INSTALL: steps.INSTALL.name,
} as const;
export const activityDetails = {
  CALIBRATE: { question: "Is the judge calibrated?" },
  CLASSIFY: {},
  DRAFT: { title: titles.DRAFT, question: "Which edits can be tested?" },
  CHOOSE: { effects: [action("evaluation case", "assign section")] },
  RETIRE: { effects: [action("evaluation case", "retire")] },
  AB: {},
  JUDGE: { question: "Did a candidate win?" },
  INSTALL: { effects: installationEffects },
} as const;

export const activityOf = <J, M>({ jev, models }: { readonly jev: J; readonly models: readonly M[] }) =>
  ({
    PICK: {
      inputs: [
        { id: "enqueue", name: "enqueue" },
        { id: "event", name: "event", resource: "workflow", eventTypes: ["feedback"] },
      ],
      question: "Is feedback available?",
    },
    CALIBRATE: { ...activityDetails.CALIBRATE, models },
    CLASSIFY: { ...activityDetails.CLASSIFY, classifiers: [jev] },
    DRAFT: { ...activityDetails.DRAFT, models },
    CHOOSE: { ...activityDetails.CHOOSE, classifiers: [jev] },
    RETIRE: { ...activityDetails.RETIRE, classifiers: [jev] },
    AB: { ...activityDetails.AB, models },
    JUDGE: { ...activityDetails.JUDGE, models },
    INSTALL: { ...activityDetails.INSTALL, classifiers: [jev] },
  }) as const;

/** SQLite admits work through Pick and records failures under one shared edge. The other routes come from BPMN. */
export const graph = <S, T, U>({ RUN_STARTS, RUN_ENDS, A_STEP_FAILS, compiled }: { RUN_STARTS: S; RUN_ENDS: T; A_STEP_FAILS: U; compiled: WorkflowGraph }) => {
  const names = new Map(Object.entries(steps).map(([id, step]) => [id.toLowerCase(), step.name]));
  const findName = (id: string) => Option.fromUndefinedOr(names.get(id));
  const routes = compiled.lines.flatMap((line) => {
    const { from, to } = line;
    // The managed timer has no SQLite activity, so its step has no name here.
    const targets = "step" in to ? Option.toArray(findName(to.step)) : [RUN_ENDS];
    if ("event" in from && from.event === "task") {
      return targets.map((target) => ({ from: steps.PICK.name, to: target, when: "an item picked" }));
    }
    if (!("step" in from) || from.endState === "failed") return [];
    const when = Option.getOrElse(Option.fromUndefinedOr(line.guard), () => from.endState);
    return Option.toArray(findName(from.step)).flatMap((source) => targets.map((target) => ({ from: source, to: target, when })));
  });
  return [
    { from: RUN_STARTS, to: steps.PICK.name, when: "each run" },
    { from: steps.PICK.name, to: RUN_ENDS, when: "the run is past its run limit" },
    ...routes,
    { from: A_STEP_FAILS, to: RUN_ENDS, when: "a step fails" },
  ];
};
export type StepKey = Exclude<keyof typeof steps, "PICK">;
export const needsClassifier = (key: StepKey) => key !== "AB";
export type StepOutput<K extends StepKey> = (typeof steps)[K]["success"]["Type"];
export type Activities<Failure, Services> = {
  [K in StepKey]: {
    /** `call` counts the step's calls in one run, from 1: a run started before rounds existed has only first calls. */
    run<E, R>(execute: Effect.Effect<StepOutput<K>, E, R>, call: number): Effect.Effect<StepOutput<K>, Failure, Services | R>;
  };
};

const encodeDraftFile = Schema.encodeSync(DraftFile);
const encodeReplies = Schema.encodeSync(RepliesFile);
const encodeJudged = Schema.encodeSync(JudgedFile);

export const refinementSteps = <R, E extends { readonly reason: string }, F, I, Subscription extends InferenceSubscription>(
  deps: RefinementDeps<R, E, F, I, Subscription>,
) => {
  const {
    readCases,
    retireCase,
    runFolder,
    evalCasesFolder,
    retiredCasesFolder,
    recordJevSpend,
    writeWithSpend,
    writeOnSubscription,
    unavailable,
    readJson,
    writeJson,
    join,
    exists,
    caseNames,
  } = deps.host;
  const { maybeWriters } = deps;
  /** A JSON file an earlier step wrote, as `schema` reads it. */
  const readAs = <A>(schema: Schema.ConstraintDecoder<A>, file: string) =>
    Effect.flatMap(readJson(file), (value) =>
      Effect.mapError(Schema.decodeUnknownEffect(schema)(value), (e) => `${file} does not hold what its step writes: ${e.message}`),
    );
  const readDraft = (drafted: Drafted) => readAs(DraftReply, drafted.file);
  const { checkCandidate, installCandidate } = makeChange(deps.host);
  /** One call of a comparison or batch, all on the same writer, its spend recorded under `id`. */
  type Write = (id: string, input: Parameters<IWriter["write"]>[0]) => Effect.Effect<Written, WriterError | OutsideServiceUnavailable, R>;
  const onOwnWriter = Effect.gen(function* () {
    const writer = yield* Writer;
    return (...[id, input]: Parameters<Write>) => writeWithSpend(writer, id, input);
  });
  const onSubscription =
    (subscription: Subscription): Write =>
    (id, input) =>
      writeOnSubscription(subscription, id, input);
  const classify = (item: string) =>
    Effect.gen(function* () {
      // No Jev call for an item no writer can draft now: it would fail at Draft with the same words, after Classify's
      // spend (358 runs in a day on a machine whose writer was signed out or at its usage limit, 2026-12-09).
      if (Option.isSome(maybeWriters)) yield* maybeWriters.value.run(() => Effect.void);
      const jev = yield* Jev;
      const text = yield* deps.intake.text(item);
      const sections = yield* (yield* SkillFiles).sections();
      const where = yield* jev.ask({
        state: { feedback_item: text },
        questions: {
          section: {
            type: "choice",
            instructions: "Which section of the skills is the rule this feedback is about, the one a change for it would edit?",
            criteria: sectionCriteria(sections),
          },
        },
      });
      yield* recordJevSpend("classify section", where.model, where.inputTokens, where.outputTokens);
      const placed = placeBySkill({ probabilities: where.answers.section.probabilities, sections });
      const sectionAt = (label: string) =>
        Option.getOrThrowWith(
          Array.findFirst(sections, (s) => s.label === label),
          () => new Error(`there is no section ${label}`),
        );
      const placedSection = sectionAt(placed.section);
      // A section that points to another skill's section for a rule does not hold it: Jev chooses again among it and those.
      const pointed = pointedSections(placedSection, sections);
      const maybeHolder =
        pointed.length === 0
          ? Option.none()
          : Option.some(
              yield* jev.ask({
                state: { feedback_item: text },
                questions: {
                  section: {
                    type: "choice",
                    instructions:
                      "Which of these sections holds the rule this feedback is about, the one a change for it would edit? A section that only points to another skill's section for the rule does not hold it.",
                    criteria: sectionCriteria([placedSection, ...pointed]),
                  },
                },
              }),
            );
      if (Option.isSome(maybeHolder)) {
        const { model, inputTokens, outputTokens } = maybeHolder.value;
        yield* recordJevSpend("classify pointed section", model, inputTokens, outputTokens);
      }
      const { section, sectionConfidence } = Option.match(maybeHolder, {
        onNone: () => ({ section: placedSection, sectionConfidence: placed.sectionProbability }),
        onSome: ({ answers }) => ({ section: sectionAt(answers.section.choice), sectionConfidence: answers.section.confidence }),
      });
      const kind = yield* jev.ask({
        state: { feedback_item: text, the_section_now: section.text },
        questions: {
          kind: {
            type: "choice",
            instructions: "What is this feedback, against the section as it reads now?",
            criteria: {
              new: "The section has no rule covering what he objects to.",
              repeat: "The section already has a rule covering it, and the agent broke it again.",
              correction: "It corrects an earlier feedback item, or a rule saved for one (a wording, a mechanism added to his words).",
            },
          },
        },
      });
      yield* recordJevSpend("classify kind", kind.model, kind.inputTokens, kind.outputTokens);
      return {
        skill: section.skill,
        section: section.label,
        sectionConfidence,
        kind: kind.answers.kind.choice,
        kindConfidence: kind.answers.kind.confidence,
        jevModel: kind.model,
      };
    });

  /** A round that installed nothing, for the next one to draft from. */
  type PreviousRound = { readonly drafted: Drafted; readonly whyNoneWon: string };

  /**
   * Draft for one round. The first writes the candidates, history entry, example and case; a later one, given the round
   * before it, writes new candidates only, keeping that round's history, example and case.
   */
  const draft = (input: {
    readonly item: string;
    readonly run: string;
    readonly classified: typeof Classified.Type;
    readonly round: number;
    readonly maybePrevious: Option.Option<PreviousRound>;
  }) =>
    Effect.gen(function* () {
      const files = yield* SkillFiles;
      const write = yield* onOwnWriter;
      const now = yield* readSkillsNow();
      const target = yield* Effect.fromOption(
        Option.fromUndefinedOr(now.texts.get(input.classified.skill)),
        () => `skill ${input.classified.skill} is no longer a synced skill`,
      );
      const howToChange = (yield* files.skillText(OWNING_SKILL)).text;
      const context: DraftInput = {
        itemText: yield* deps.intake.text(input.item),
        section: input.classified.section,
        sectionConfidence: input.classified.sectionConfidence,
        kind: input.classified.kind,
        notes: yield* Effect.orElseSucceed(deps.platform.tasks.notesForAgent({ workflow: WORKFLOW, item: input.item }), () => ""),
        examples: yield* files.exampleNames(input.classified.skill),
        skill: input.classified.skill,
        skillText: target.text,
        maybeSkills: Option.some(skillsContext({ now, first: [input.classified.skill, OWNING_SKILL] })),
      };
      const maybeEarlier = Option.isSome(input.maybePrevious)
        ? Option.some({ ...input.maybePrevious.value, reply: yield* readDraft(input.maybePrevious.value.drafted) })
        : Option.none();
      const written = yield* write(input.round === 1 ? "draft" : `draft ${input.round}`, {
        system: draftSystem(howToChange),
        prompt: Option.match(maybeEarlier, {
          onNone: () => draftPrompt(context),
          onSome: ({ reply, drafted, whyNoneWon }) => reviseDraftPrompt({ ...context, evalCase: reply.eval_case, tried: drafted.candidates, whyNoneWon }),
        }),
      });
      const decoded = Option.match(maybeEarlier, {
        onNone: () =>
          Effect.mapError(
            Schema.decodeUnknownEffect(Schema.fromJsonString(DraftReply))(jsonIn(written.text)),
            (e) => `the draft was not the JSON asked for: ${e.message}`,
          ),
        onSome: (earlier) =>
          Effect.mapBoth(Schema.decodeUnknownEffect(Schema.fromJsonString(RevisedCandidates))(jsonIn(written.text)), {
            onFailure: (e) => `round ${input.round}'s draft was not the JSON asked for: ${e.message}`,
            onSuccess: ({ candidates }): DraftReply => ({ ...earlier.reply, candidates }),
          }),
      });
      const reply = yield* decoded;
      const file = join(runFolder(deps.folders, input.run), roundFile("draft", input.round));
      const on = shasOf(now);
      const writeDraft = (maybeChecks: (typeof DraftFile.Type)["checks"]) =>
        writeJson(file, encodeDraftFile({ ...reply, skill: input.classified.skill, draftedOn: target.sha, on, raw: written.text, checks: maybeChecks }));
      const candidates = yield* Effect.forEach(reply.candidates, (candidate) =>
        Effect.map(
          checkCandidate({
            now,
            primary: input.classified.skill,
            itemText: context.itemText,
            candidate,
            casesFolder: evalCasesFolder(deps.folders),
            mustShrink: false,
            mayDeleteRules: false,
          }),
          (checked) => ({ summary: candidate.summary, ...checked }),
        ),
      ).pipe(Effect.tapError(() => writeDraft(Option.none())));
      yield* writeDraft(Option.some(candidates));
      return {
        skill: input.classified.skill,
        draftedOn: target.sha,
        on: Option.some(on),
        file,
        costUsd: written.spend.costUsd,
        candidates,
      } satisfies Drafted;
    });

  /** The item's own case, as Draft wrote it, under the id it gets when installed. */
  const itemCase = (reply: DraftReply, id: string): EvalCase => ({
    id,
    feedbackItem: Option.none(),
    kind: Option.some("action"),
    his_question: reply.eval_case.his_question,
    original_reply: reply.eval_case.original_reply,
    his_reaction: reply.eval_case.his_reaction,
    intended: Option.none(),
    action: Option.some({ state_before: reply.eval_case.state_before, wanted: reply.eval_case.wanted, went_wrong: reply.eval_case.went_wrong }),
    section: Option.none(),
  });

  /**
   * CASES NEWER FEEDBACK CONTRADICTS STOP COUNTING. A case keeps what was wanted when it was written; when the person later
   * wants the opposite, a candidate that does what they now say fails it, and Install takes no candidate that fails a case
   * the current text passes, so the newer feedback could never install. Jev answers yes or no per chosen case (never a
   * generative model); a case it finds contradicted is moved, never deleted, with the item, the date and its words.
   */
  const retire = (input: { readonly item: string; readonly chosen: typeof Chosen.Type; readonly drafted: typeof Drafted.Type }) =>
    Effect.gen(function* () {
      const jev = yield* Jev;
      const reply = yield* readDraft(input.drafted);
      const itemText = yield* deps.intake.text(input.item);
      const quote = reply.eval_case.his_reaction;
      const cases = (yield* readCases(evalCasesFolder(deps.folders))).filter((c) => input.chosen.cases.includes(c.id));
      const judged = yield* Effect.forEach(
        cases,
        (c) =>
          Effect.gen(function* () {
            const asked = yield* jev.ask({
              state: {
                feedback_item: itemText,
                his_words: quote,
                example: caseSummary(c),
                what_the_example_expects: Option.getOrElse(
                  Option.orElse(
                    Option.map(c.action, ({ wanted }) => wanted),
                    () => Option.map(c.intended, (intended) => intended.intended_meaning),
                  ),
                  () => "",
                ),
              },
              questions: {
                contradicts: {
                  type: "noul",
                  instructions: {
                    question:
                      "Does Alex, in this feedback item, ask for behavior that directly contradicts what this example expects, so that an agent doing what he now asks would fail the example? Wanting something more, or something different, that the example does not rule out is not a contradiction.",
                  },
                },
              },
            });
            yield* recordJevSpend(`retire ${c.id}`, asked.model, asked.inputTokens, asked.outputTokens);
            return { id: c.id, contradicts: asked.answers.contradicts };
          }),
        { concurrency: 8 },
      );
      const retired: Array<(typeof Retired.Type)["retired"][number]> = [];
      const at = new Date().toISOString();
      for (const j of judged.filter((x) => x.contradicts >= RETIRE_CUT)) {
        const file = yield* retireCase({
          folder: evalCasesFolder(deps.folders),
          retiredFolder: retiredCasesFolder(deps.folders),
          id: j.id,
          retired: { by: input.item, at, quote, contradicts: j.contradicts },
        });
        retired.push({ case: j.id, file, contradicts: j.contradicts });
      }
      const gone = new Set(retired.map((r) => r.case));
      return { retired, kept: input.chosen.cases.filter((id) => !gone.has(id)), quote };
    });

  /** The judge's version: its questions, the rule that scores them, and the cases it is calibrated on. */
  const judgeFingerprint = (cases: ReadonlyArray<typeof EvalCase.Type>, model: string) =>
    shaOf(JSON.stringify({ judge: judgeVersion(), model, cases: cases.map((c) => [c.id, c.original_reply]) }));

  /**
   * The Opus judge's grade of one plan and reply for an action case, its spend on the step's record. A verdict that is not
   * the JSON asked for goes back to the judge once with what was wrong: on one machine, 2026-12-09, 8 Judge steps failed
   * on a verdict without "unstated_guess", each discarding its run's A/B replies. A key still missing fails as before;
   * it is never read as false.
   */
  const actionGrade = (write: Write, input: { readonly id: string; readonly c: typeof EvalCase.Type; readonly reply: string }) =>
    Effect.gen(function* () {
      const system = "You grade one agent's plan and reply. Return only the JSON asked for.";
      const prompt = actionJudgePrompt(input.c, input.reply);
      const decode = (text: string) =>
        Effect.mapError(
          Schema.decodeUnknownEffect(Schema.fromJsonString(ActionVerdict))(jsonIn(text)),
          (e) => `the action judge's verdict on ${input.c.id} was not the JSON asked for: ${e.message}`,
        );
      const graded = yield* write(input.id, { system, prompt });
      const first = yield* Effect.result(decode(graded.text));
      if (Result.isSuccess(first)) return first.success;
      const again = yield* write(`${input.id} again`, {
        system,
        prompt: actionJudgeRetryPrompt({ prompt, answer: graded.text, error: first.failure }),
      });
      return yield* decode(again.text);
    });

  const gradeOriginals = (write: Write, cases: ReadonlyArray<EvalCase>) =>
    batch(cases, (c) =>
      Effect.map(actionGrade(write, { id: `calibrate ${c.id}`, c, reply: c.original_reply }), (verdict) => ({
        id: c.id,
        pass: actionPasses(verdict),
        why: verdict.why,
      })),
    );

  const calibratedActionWriter = (writer: Subscription) =>
    Effect.gen(function* () {
      const baseline = deps.opusActionJudgeGrades;
      const ids = new Set(baseline.map((grade) => grade.case));
      const cases = (yield* readCases(evalCasesFolder(deps.folders))).filter((c) => ids.has(c.id) && judgeOf(c) !== "jev");
      // By provider and model, never account: an account changes no model's verdicts, so every account of one model shares its calibration.
      const file = join(deps.folders.local, "judge-calibration", judgeFingerprint(cases, writer.provider + ":" + writer.model) + ".json");
      const actions = (yield* exists(file)) ? yield* readAs(OriginalGrades, file) : yield* gradeOriginals(onSubscription(writer), cases);
      if (!(yield* exists(file))) yield* writeJson(file, actions);
      const rejected = actions.filter((action) => !action.pass).length;
      const expected = baseline.filter((action) => !action.pass).length;
      const line =
        writer.tool +
        " " +
        writer.model +
        " rejected " +
        rejected +
        " of " +
        actions.length +
        " originals (baseline " +
        expected +
        " of " +
        baseline.length +
        ")";
      if (!meetsActionBar({ rejected, total: actions.length, expected, baseline: baseline.length })) {
        return yield* Effect.fail(unavailable("action judge", "below calibration bar: " + line));
      }
      return line;
    });

  /**
   * BOTH JUDGES ARE HELD TO A BAR BEFORE ANY ITEM'S MODEL CALL, once per judge version. Jev, the judge of reply cases, must
   * agree with the person on the original replies at least as often as the Opus judge did; the Opus judge of action cases
   * must fail at least as many of the rejected action originals (all of them) as the evals' original action-judge prompt
   * did, so a change to its prompt never makes it more lenient on what was rejected.
   */
  const calibrate = () =>
    Effect.gen(function* () {
      const jev = yield* Jev;
      const all = yield* readCases(evalCasesFolder(deps.folders));
      const replyCases = new Set(all.filter((c) => judgeOf(c) === "jev").map((c) => c.id));
      const opus = deps.opusJudgeGrades.filter((o) => replyCases.has(o.case));
      const actionBaseline = deps.opusActionJudgeGrades;
      // With no grade to compare against, the bar would be zero and any judge would pass it.
      if (opus.length === 0 || actionBaseline.length === 0) return yield* Effect.fail("the Opus judge has no baseline grades, so no judge can be held to them");
      const graded = new Set(opus.map((o) => o.case));
      const cases = all.filter((c) => graded.has(c.id));
      const actionIds = new Set(actionBaseline.map((o) => o.case));
      const actionCases = all.filter((c) => actionIds.has(c.id));
      const fingerprint = judgeFingerprint([...cases, ...actionCases], Option.isNone(maybeWriters) ? deps.models.jev : "reply:" + deps.models.jev);
      const file = join(deps.folders.local, "judge-calibration", `${fingerprint}.json`);
      if (yield* exists(file)) return yield* readAs(Calibration, file);
      // Every original reply was rejected but the ones labelled good: a judge agrees when it fails those and passes these.
      const wanted = (id: string) => id.startsWith("good-");
      const verdicts = yield* Effect.forEach(
        cases,
        (c) =>
          Effect.gen(function* () {
            const a = yield* jev.ask({ state: judgeState(c, c.original_reply), questions: judgeQuestions() });
            return { id: c.id, a, verdict: verdictOf(a.answers) };
          }),
        { concurrency: 8 },
      );
      for (const v of verdicts) yield* recordJevSpend(`calibrate ${v.id}`, v.a.model, v.a.inputTokens, v.a.outputTokens);
      const agreed = verdicts.filter((v) => v.verdict.pass === wanted(v.id)).length;
      const opusAgreed = opus.filter((o) => o.pass === wanted(o.case)).length;
      const actions = Option.isNone(maybeWriters) ? yield* gradeOriginals(yield* onOwnWriter, actionCases) : [];
      const actionAgreed = actions.filter((a) => !a.pass).length;
      const actionBaselineAgreed = actionBaseline.filter((o) => !o.pass).length;
      const result = {
        fingerprint,
        agreed,
        graded: verdicts.length,
        opusAgreed,
        opusGraded: opus.length,
        actionAgreed,
        actionGraded: actions.length,
        actionBaselineAgreed,
        actionBaselineGraded: actionBaseline.length,
        usable:
          verdicts.length > 0 &&
          agreed / verdicts.length >= opusAgreed / opus.length &&
          (Option.isSome(maybeWriters) || actionAgreed / actions.length >= actionBaselineAgreed / actionBaseline.length),
        file,
        verdicts: Option.none(),
        actions: Option.none(),
      };
      yield* writeJson(file, { ...result, verdicts: verdicts.map((v) => ({ id: v.id, ...v.a.answers, ...v.verdict })), actions });
      return result;
    });

  /** An earlier round's replies: the text they were written under (`currentKey`) and the subscription that wrote them. */
  type EarlierReplies = { readonly replies: string } & Pick<Replies, "currentKey" | "writer">;

  /**
   * A/B for one round: each chosen case, and the item's own when there is one, written under the current text and each candidate
   * Draft found may be tested, `SAMPLES` times each. A version's writer reads every skill any tested candidate touches, as
   * that version has them (`versionSkills`). Given an earlier round's replies whose current text read the same, the
   * current text's are taken from them, not written again.
   */
  const ab = (input: {
    readonly run: string;
    readonly drafted: Drafted;
    readonly cases: ReadonlyArray<string>;
    readonly maybeOwnCase: Option.Option<EvalCase>;
    readonly round: number;
    readonly maybePrevious: Option.Option<EarlierReplies>;
  }) =>
    Effect.gen(function* () {
      const reply = yield* readAs(RevisedCandidates, input.drafted.file);
      const now = yield* readSkillsNow();
      const tested = testedVersions({ candidates: reply.candidates, drafted: input.drafted, now });
      const shown = versionSkills({ now, primary: input.drafted.skill, changes: tested.map((t) => t.change) });
      const versions = [{ version: 0, skills: shown.current }, ...Array.zipWith(tested, shown.candidates, ({ version }, skills) => ({ version, skills }))];
      const all = yield* readCases(evalCasesFolder(deps.folders));
      const cases = [...all.filter((c) => input.cases.includes(c.id)), ...Option.toArray(input.maybeOwnCase)];
      // A later draft may touch another section in the same skill. Compare identical cases only.
      const currentKey = shaOf(JSON.stringify([systemKey(shown.current), cases.map((c) => encodeCase(c))]));
      const jobs = cases.flatMap((c) => versions.flatMap(({ version, skills }) => Array.makeBy(SAMPLES, (sample) => ({ c, version, skills, sample }))));
      /** Every reply still to write, on one writer: `maybeTool` names the subscription, which a later round must share to reuse them. */
      const compared = ({ write, maybeTool }: { readonly write: Write; readonly maybeTool: Option.Option<string> }) =>
        Effect.gen(function* () {
          const maybeSame = Option.filter(
            input.maybePrevious,
            (previous) => Option.contains(previous.currentKey, currentKey) && Equal.equals(maybeTool, previous.writer),
          );
          const reused = Option.isSome(maybeSame) ? (yield* readAs(RepliesFile, maybeSame.value.replies)).filter((w) => w.version === 0) : [];
          const written = yield* batch(
            jobs.filter((j) => reused.length === 0 || j.version !== 0),
            (j) =>
              Effect.map(
                write(`${input.round === 1 ? "" : `round ${input.round} `}${j.c.id} v${j.version} s${j.sample}`, {
                  system: writerSystem(j.skills),
                  prompt: writerPrompt(j.c),
                }),
                (w: Written) => ({ case: j.c, version: j.version, sample: j.sample, reply: w.text, costUsd: w.spend.costUsd }),
              ),
          );
          return { reused, written, maybeTool };
        });
      const { reused, written, maybeTool } = Option.isNone(maybeWriters)
        ? yield* compared({ write: yield* onOwnWriter, maybeTool: Option.none() })
        : yield* maybeWriters.value.run((backend) => compared({ write: onSubscription(backend), maybeTool: Option.some(backend.tool) }));

      const file = join(runFolder(deps.folders, input.run), roundFile("replies", input.round));
      yield* writeJson(file, encodeReplies([...reused, ...written]));
      return {
        file,
        replies: written.length,
        writer: maybeTool,
        reused: Option.some(reused.length > 0),
        currentKey: Option.some(currentKey),
        costUsd: written.reduce((s, w) => s + w.costUsd, 0),
      } satisfies Replies;
    });

  /**
   * Ranks the versions by passes. A candidate wins only if it fails no case the current text passes (a case passes for a
   * version when most of its samples pass) and passes the item's own case where there is one; of those, the most passes
   * wins, and of equals the one that leaves the synced skills shortest (`wordsAfter`, by version).
   */
  const judge = (input: {
    readonly run: string;
    readonly replies: Replies;
    readonly round: number;
    /** The file of an earlier round's verdicts, when this round's current text took its replies from that round. */
    readonly maybeCurrentTextVerdicts: Option.Option<string>;
    readonly wordsAfter: ReadonlyMap<number, number>;
  }) =>
    Effect.gen(function* () {
      const jev = yield* Jev;
      const written = yield* readAs(RepliesFile, input.replies.file);
      // An earlier round's verdicts on the current text's replies stand: those replies are the same ones.
      const reused = Option.isSome(input.maybeCurrentTextVerdicts)
        ? (yield* readAs(JudgedFile, input.maybeCurrentTextVerdicts.value)).judged.filter((j) => j.version === 0)
        : [];
      const active = written.filter((w) => reused.length === 0 || w.version !== 0);
      const actionCases = active.filter((w) => judgeOf(w.case) === "opus");
      const replyCases = active.filter((w) => judgeOf(w.case) === "jev");
      const replies = yield* Effect.forEach(
        replyCases,
        (w) =>
          Effect.gen(function* () {
            const id = `judge ${input.round === 1 ? "" : `round ${input.round} `}${w.case.id} v${w.version} s${w.sample}`;
            const a = yield* jev.ask({ state: judgeState(w.case, w.reply), questions: judgeQuestions() });
            yield* recordJevSpend(id, a.model, a.inputTokens, a.outputTokens);
            return {
              caseId: w.case.id,
              version: w.version,
              sample: w.sample,
              judge: "jev" as const,
              answers: a.answers,
              ...verdictOf(a.answers),
            };
          }),
        { concurrency: WRITERS_AT_ONCE },
      );
      const judgeActions = (write: Write) =>
        batch(actionCases, (w) =>
          Effect.map(actionGrade(write, { id: `judge ${input.round} ${w.case.id} v${w.version} s${w.sample}`, c: w.case, reply: w.reply }), (verdict) => ({
            caseId: w.case.id,
            version: w.version,
            sample: w.sample,
            judge: "opus" as const,
            verdict,
            pass: actionPasses(verdict),
            score: actionPasses(verdict) ? 1 : 0,
          })),
        );
      const actions =
        actionCases.length === 0
          ? { verdicts: [], calibration: "" }
          : Option.isNone(maybeWriters)
            ? { verdicts: yield* judgeActions(yield* onOwnWriter), calibration: "" }
            : yield* maybeWriters.value.run((backend) =>
                Effect.gen(function* () {
                  const calibration = yield* calibratedActionWriter(backend);
                  const verdicts = yield* judgeActions(onSubscription(backend));
                  return { verdicts, calibration };
                }),
              );
      const fresh = [...replies, ...actions.verdicts];
      const judged = [...reused, ...fresh];
      const ranked = rank({ judged, wordsAfter: input.wordsAfter });
      const file = join(runFolder(deps.folders, input.run), roundFile("judged", input.round));
      yield* writeJson(file, encodeJudged({ judged, ranked }));
      // The outcome note the next Draft of this item reads: with no winner, why each failing reply failed, so it can aim there.
      const failures = failureReasons(judged);
      const result = Option.isNone(ranked.winner) && failures.length > 0 ? `${ranked.why}. Why replies failed: ${failures.join(" | ")}` : ranked.why;
      const why = actions.calibration === "" ? result : actions.calibration + ". " + result;
      return { file, ...ranked, why };
    });

  /**
   * Installs the winner (`installCandidate`), with the item's history entry, example and A/B case. A winner whose lines
   * another edit has changed no longer applies, and the item's next run drafts on the new text.
   */
  const install = (input: {
    readonly item: string;
    readonly run: string;
    readonly classified: typeof Classified.Type;
    readonly drafted: Drafted;
    readonly winner: number;
  }) =>
    Effect.gen(function* () {
      const reply = yield* readDraft(input.drafted);
      const winner = yield* Effect.fromOption(Array.get(reply.candidates, input.winner - 1), () => `Draft wrote no candidate ${input.winner}`);
      // Chosen once, so a retry rewrites this case instead of taking the next free number.
      const retiredFolder = retiredCasesFolder(deps.folders);
      const names = yield* caseNames(deps.folders);
      let caseFile = Option.match(deps.maybeCheckpoint, { onNone: () => nextCaseFile(names), onSome: (checkpoint) => checkpoint.caseFile });
      if (names.includes(caseFile)) {
        // Another item may have claimed the next number while this one waited for a worker.
        const maybeOwn = Array.findFirst(yield* readCases(evalCasesFolder(deps.folders)), (c) => Option.contains(c.feedbackItem, input.item));
        caseFile = Option.match(maybeOwn, { onNone: () => nextCaseFile(names), onSome: (own) => own.id + ".json" });
      }
      // The case records where Classify placed its item, so Choose examples reads its owner on every machine without asking Jev.
      const section: CaseSection = {
        skill: input.classified.skill,
        label: input.classified.section,
        by: "Classify",
        confidence: input.classified.sectionConfidence,
      };
      const evalCase = { ...encodeCase(itemCase(reply, caseFile.replace(/\.json$/, ""))), feedbackItem: input.item, section };
      const deletesPrimary = Option.exists(winner.deleted_skills, (deleted) => deleted.includes(input.drafted.skill));
      const maybeAuthorizations = Option.flatMap(Array.get(input.drafted.candidates, input.winner - 1), ({ authorizations }) => authorizations);
      const installed = yield* Effect.mapError(
        installCandidate({
          maybeCheckpoint: deps.maybeCheckpoint,
          primary: input.drafted.skill,
          historySkill: deletesPrimary ? OWNING_SKILL : input.drafted.skill,
          draftedOn: Option.getOrElse(input.drafted.on, () => ({ [input.drafted.skill]: input.drafted.draftedOn })),
          candidate: winner,
          authorizations: Option.getOrElse(maybeAuthorizations, () => []),
          itemText: yield* deps.intake.text(input.item),
          mustShrink: false,
          mayDeleteRules: false,
          history: { item: input.item, entry: reply.history },
          maybeExample: Option.some(reply.example),
          maybeEvalCase: Option.some({ file: caseFile, json: fileJson(evalCase) }),
          cases: { folder: evalCasesFolder(deps.folders), retiredFolder, by: input.item },
        }),
        (why) => (typeof why === "string" ? why.replace("the winner no longer applies", `the winner, candidate ${input.winner}, no longer applies`) : why),
      );
      yield* deps.intake.recordInstalled(input.item, {
        item: input.item,
        run: input.run,
        rule: winner.summary,
        authorizations: installed.authorizations,
        draftedOn: input.drafted.draftedOn,
        ...Option.match(input.drafted.on, { onNone: () => ({}), onSome: (on) => ({ on }) }),
        ...installed.record,
        at: new Date().toISOString(),
      });
      return installed.record;
    });

  const runFeedback = <Failure, Services>({
    run,
    item,
    steps,
  }: {
    readonly run: string;
    readonly item: string;
    readonly steps: Activities<Failure, Services>;
  }) =>
    Effect.gen(function* () {
      const { CALIBRATE, CLASSIFY, DRAFT, CHOOSE, RETIRE, AB, JUDGE, INSTALL } = steps;
      // The judge is checked first: a judge that cannot be trusted would waste every model call after it.
      const calibration = yield* CALIBRATE.run(calibrate(), 1);
      if (!calibration.usable) return { item, outcome: `the judge is not calibrated: ${calibrationLine(calibration)}`, finished: false };
      const classified = yield* CLASSIFY.run(classify(item), 1);
      /** The cases of `sections` beside those chosen earlier. Only the new ones can be retired. */
      const chooseMore = (input: {
        readonly maybeEarlier: Option.Option<ChosenCases>;
        readonly sections: ReadonlyArray<string>;
        readonly drafted: Drafted;
        readonly round: number;
      }) =>
        Effect.gen(function* () {
          const { maybeEarlier, drafted } = input;
          const call = Option.isNone(maybeEarlier) ? 1 : input.round;
          const cases = Option.getOrElse(
            Option.map(maybeEarlier, (earlier) => earlier.cases),
            (): ReadonlyArray<string> => [],
          );
          const covered = Option.getOrElse(
            Option.flatMap(maybeEarlier, (earlier) => earlier.sections),
            () => [],
          );
          const wanted = { sections: [...new Set([...covered, ...input.sections])], casesFolder: evalCasesFolder(deps.folders) };
          const examples = yield* CHOOSE.run(chooseExamples(wanted, deps.host), call);
          const fresh = { ...examples, cases: examples.cases.filter((c) => !cases.includes(c)) };
          const { kept } = yield* RETIRE.run(retire({ item, chosen: fresh, drafted }), call);
          return { sections: examples.sections, cases: [...cases, ...kept] } satisfies ChosenCases;
        });
      let maybeChosen = Option.none<ChosenCases>();
      let maybePrevious = Option.none<PreviousRound>();
      // The current text's replies and verdicts, once a round has written them: a later round whose current text reads the same
      // compares against these.
      let maybeCurrentText = Option.none<EarlierReplies & { readonly verdicts: string }>();
      let outcome = "";
      for (let round = 1; round <= DRAFT_ROUNDS; round++) {
        const drafted = yield* DRAFT.run(draft({ item, run, classified, round, maybePrevious }), round);
        if (!drafted.candidates.some((c) => c.applies)) {
          const why = drafted.candidates.map((c) => c.why).join("; ");
          outcome = `no candidate applies: ${why}`;
          maybePrevious = Option.some({ drafted, whyNoneWon: `none applied: ${why}` });
          continue;
        }
        // The cases of the item's section and of every section a candidate rewrites, in whichever skill: chosen again when a
        // later round's candidates rewrite a section the earlier choice did not cover, and only the new cases are retired.
        const applying = drafted.candidates.filter((c) => c.applies);
        const sections = [...new Set([classified.section, ...applying.flatMap((c) => Option.getOrElse(c.sections, () => []))])];
        // A choice recorded before 0.20.0 names no sections: it was made for the item's own.
        const maybeCovering = Option.filter(maybeChosen, (earlier) => {
          const covered = Option.getOrElse(earlier.sections, () => [classified.section]);
          return sections.every((section) => covered.includes(section));
        });
        const chosen = Option.isSome(maybeCovering) ? maybeCovering.value : yield* chooseMore({ maybeEarlier: maybeChosen, sections, drafted, round });
        maybeChosen = Option.some(chosen);
        const maybeOwnCase = Option.some(itemCase(yield* readDraft(drafted), `this item (${item})`));
        const replies = yield* AB.run(ab({ run, drafted, cases: chosen.cases, maybeOwnCase, round, maybePrevious: maybeCurrentText }), round);
        const wordsAfter = new Map(drafted.candidates.flatMap((c, i) => Option.toArray(Option.map(c.words, ({ after }) => [i + 1, after] as const))));
        const maybeCurrentTextVerdicts = Option.map(
          Option.filter(maybeCurrentText, () => Option.contains(replies.reused, true)),
          ({ verdicts }) => verdicts,
        );
        const ranked = yield* JUDGE.run(judge({ run, replies, round, maybeCurrentTextVerdicts, wordsAfter }), round);
        if (Option.isSome(ranked.winner)) {
          const installed = yield* INSTALL.run(install({ item, run, classified, drafted, winner: ranked.winner.value }), 1);
          return { item, outcome: `installed in ${installedWords(installed)}${round === 1 ? "" : `, from draft ${round}`}`, finished: true };
        }
        outcome = `no candidate wins: ${ranked.why}`;
        maybePrevious = Option.some({ drafted, whyNoneWon: ranked.why });
        maybeCurrentText = Option.some({ currentKey: replies.currentKey, replies: replies.file, verdicts: ranked.file, writer: replies.writer });
      }
      return { item, outcome: `after ${DRAFT_ROUNDS} drafts, ${outcome}`, finished: false };
    });
  return { runFeedback, classify, draft, calibrate, ab, judge, retire, install, calibrationLine, itemCase };
};
/** The cases a run tests, and the sections they were chosen for. */
type ChosenCases = Pick<Chosen, "cases" | "sections">;

/** Why each failing reply failed: the Opus judge's sentence, or the reply criteria Jev failed it on. Pure. */
export const failureReasons = (
  judged: ReadonlyArray<
    { readonly caseId: string; readonly version: number; readonly sample: number; readonly pass: boolean } & (
      { readonly judge: "opus"; readonly verdict: ActionVerdict } | { readonly judge: "jev"; readonly answers: Readonly<Record<string, number>> }
    )
  >,
): ReadonlyArray<string> =>
  judged
    .filter((j) => !j.pass)
    .map((j) => {
      const failed =
        j.judge === "opus"
          ? j.verdict.why
          : `failed ${Object.entries(REPLY_CRITERIA)
              .filter(([k, c]) => {
                const yes = Option.getOrElse(Record.get(j.answers, k), () => 0);
                return (c.passesWhen === "yes" ? yes : 1 - yes) < 0.5;
              })
              .map(([k]) => k)
              .join(", ")}`;
      return `${j.caseId} ${j.version === 0 ? "current" : `candidate ${j.version}`} sample ${j.sample}: ${failed}`;
    });

/**
 * How likely it is that a candidate passing `candidate` of its `samples` replies, against the current text's `current` of
 * as many, does at least that much better by chance when both pass equally often: Fisher's exact test, one-sided. 1 for
 * no gain. Pure.
 */
export const chanceOfGain = (input: { readonly candidate: number; readonly current: number; readonly samples: number }): number => {
  const { candidate, current, samples } = input;
  if (candidate <= current) return 1;
  const passes = candidate + current;
  const logChoose = (n: number, k: number) => {
    let r = 0;
    for (let i = 1; i <= k; i++) r += Math.log(n - k + i) - Math.log(i);
    return r;
  };
  const all = logChoose(2 * samples, passes);
  let p = 0;
  for (let k = candidate; k <= Math.min(samples, passes); k++) p += Math.exp(logChoose(samples, k) + logChoose(samples, passes - k) - all);
  return Math.min(1, p);
};

/**
 * Each version's passes, the cases it loses to the current text, and the winner. A version loses a case when it passes
 * fewer of that case's replies than the current text: counting a case passed only when most of its replies pass let
 * a candidate passing none of a case's two replies install over a current text passing one (senior-swe, 2026-12-08,
 * 6 of 12 replies against 7). Pure.
 */
export const rank = (input: {
  readonly judged: ReadonlyArray<{ readonly caseId: string; readonly version: number; readonly pass: boolean; readonly score: number }>;
  /** Each candidate's synced words after it, by version: of candidates equal on passes and score, the shortest wins. */
  readonly wordsAfter: ReadonlyMap<number, number>;
}): typeof Ranking.Type => {
  const { judged } = input;
  const wordsOf = (version: number) => Option.getOrElse(Option.fromUndefinedOr(input.wordsAfter.get(version)), () => Number.POSITIVE_INFINITY);
  const versions = [...new Set(judged.map((j) => j.version))].sort((a, b) => a - b);
  const caseIds = [...new Set(judged.map((j) => j.caseId))];
  const samplesOf = (version: number, caseId: string) => judged.filter((j) => j.version === version && j.caseId === caseId);
  const passedReplies = (version: number, caseId: string) => samplesOf(version, caseId).filter((s) => s.pass).length;
  const passesCase = (version: number, caseId: string) => passedReplies(version, caseId) * 2 > samplesOf(version, caseId).length;
  const allPassed = (version: number) => caseIds.reduce((n, c) => n + passedReplies(version, c), 0);
  const allSamples = (version: number) => caseIds.reduce((n, c) => n + samplesOf(version, c).length, 0);
  const passedCases = (version: number) => caseIds.filter((c) => passesCase(version, c)).length;
  const ranked = versions.map((v) => ({
    v,
    row: {
      version: v === 0 ? "current" : `candidate ${v}`,
      passes: passedCases(v),
      of: caseIds.length,
      score: judged.filter((j) => j.version === v).reduce((s, j) => s + j.score, 0),
      losesTo: v === 0 ? [] : caseIds.filter((c) => passedReplies(v, c) < passedReplies(0, c)),
    },
  }));
  const rows = ranked.map(({ row }) => row);
  const maybeOwnCase = Array.findFirst(caseIds, (c) => c.startsWith("this item"));
  const passesOwnCase = (version: number) => Option.match(maybeOwnCase, { onNone: () => true, onSome: (own) => passesCase(version, own) });
  const maybeBest = Array.head(
    ranked
      .filter(({ v, row }) => v !== 0 && row.losesTo.length === 0 && passesOwnCase(v))
      .sort((a, b) => b.row.passes - a.row.passes || b.row.score - a.row.score || wordsOf(a.v) - wordsOf(b.v)),
  );
  const why = Option.match(maybeBest, {
    onNone: () =>
      `no candidate passes the item's own case without failing a case the current text passes (${rows.map((r) => `${r.version}: ${r.passes}/${r.of}`).join(", ")})`,
    onSome: ({ v: best, row }) =>
      `candidate ${best} passes ${row.passes} of ${caseIds.length} cases, the current text ${passedCases(0)}` +
      `; replies ${allPassed(best)} of ${allSamples(best)} against ${allPassed(0)} of ${allSamples(0)}, a gain chance gives ${Math.round(100 * chanceOfGain({ candidate: allPassed(best), current: allPassed(0), samples: allSamples(0) }))}% of the time`,
  });
  return { versions: rows, winner: Option.map(maybeBest, ({ v }) => v), why };
};
