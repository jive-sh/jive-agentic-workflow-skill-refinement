/**
 * A CHANGE TO THE SYNCED SKILLS, AS BOTH WORKFLOWS DRAFT, CHECK AND INSTALL IT. A candidate may edit any synced skill,
 * create a skill, delete one, write, merge or delete example files, and merge an A/B case into another that tests the
 * same behavior: the per-item Draft (`skill-refinement.ts`) for one feedback item, and Skill consolidation
 * (`consolidation.ts`) for a finding of its review of every skill together. Every candidate passes the same gates before
 * A/B: its edits apply; nothing it deletes is still named by a skill; each case it merges tests the same behavior as the
 * one it is merged into. A consolidation's candidate must also leave the synced skills shorter, in words, with no file
 * more but the skills it creates, and may delete any rule: shrinking the skills is its job, and A/B is its test. A Skill
 * refinement candidate may delete a rule no synced skill states after it only when its new text still requires it, or
 * the person's quoted words in the item contradict it or ask for it to be removed: a change for one feedback item must not
 * drop rules the item is not about.
 */
import { Array, Effect, Equal, Option, Record, Result, Schema } from "effect";
import { Jev, type YesNoQuestion } from "../jev/interface";
import { caseSummary } from "../evals/cases";
import type { CaseHost } from "./host";
import {
  applyChange,
  danglingPointers,
  ExampleBasis,
  outlineOf,
  sectionsChangedBy,
  sentencesRemovedBy,
  shaOf,
  SkillFiles,
  SkillFilesUnavailable,
  textIn,
  textsAfter,
  totalWords,
  words,
  type SkillsChange,
  type SkillText,
} from "../skills/skill-text";

/** A list a candidate may leave out, which is written back as it came. */
const listOf = <S extends Schema.Constraint>(entry: S) => Schema.OptionFromOptionalKey(Schema.Array(entry));
const orEmpty = <A>(maybeList: Option.Option<ReadonlyArray<A>>): ReadonlyArray<A> => Option.getOrElse(maybeList, () => []);

/** One candidate change, as Draft writes it. */
export const Candidate = Schema.Struct({
  summary: Schema.String,
  /** Exact replacements, each in the skill it names; one naming none is in the skill the item or finding is about. */
  edits: Schema.Array(Schema.Struct({ skill: Schema.OptionFromOptionalKey(Schema.String), find: Schema.String, replace: Schema.String })),
  new_skills: listOf(Schema.Struct({ name: Schema.String, description: Schema.String, body: Schema.String })),
  deleted_skills: listOf(Schema.String),
  /** Example files written whole (new, rewritten, or the one several merge into), or deleted (no `text`). */
  examples: listOf(Schema.Struct({ skill: Schema.String, name: Schema.String, text: Schema.OptionFromNullOr(Schema.String) })),
  /** A/B cases merged into another case that tests the same behavior: each is retired, never deleted. */
  merged_cases: listOf(Schema.Struct({ case: Schema.String, into: Schema.String })),
  authorization_quotes: listOf(Schema.String),
});
export type Candidate = typeof Candidate.Type;

/** The candidate's JSON, as Draft's prompts ask for it. */
export const CANDIDATE_JSON =
  '{"summary": "the change in one sentence", "edits": [{"skill": "skill-name", "find": "...", "replace": "..."}], "new_skills": [], "deleted_skills": [], "examples": [], "merged_cases": [], "authorization_quotes": []}';

/** What a candidate may do, as Draft's prompts say it. */
export const CHANGE_POWERS =
  "A candidate may change any synced skill, not only the one named: rewrite, merge or cut its text," +
  " move a rule to its one home in another skill (cut it where it was and state it there in the same candidate), split a domain into a new skill," +
  " or delete a skill whose every rule another skill states after the change." +
  ' "edits" are exact replacements, each in the skill it names: "find" must be copied exactly from that skill\'s text above and occur in it once.' +
  ' "new_skills" are skills written whole: {"name": "lowercase-hyphenated", "description": "when an agent loads it", "body": "its markdown after the frontmatter"}; a new skill serves every project.' +
  ' "deleted_skills" names skills removed with their examples.' +
  ' "examples" are example files: {"skill": "...", "name": "topic-words.md", "text": "..."} writes one whole (merge several into one by writing it and deleting the others), and "text": null deletes one.' +
  ' "merged_cases" retires an A/B case into another that tests the same behavior: {"case": "case-12", "into": "case-40"}.' +
  " Leave out any list the candidate does not use. Nothing a candidate deletes may still be named by a skill after it.";

/** The tie-break both workflows state: a shorter result wins between candidates that test equally well. */
export const PREFER_SHORTER =
  "Prefer rewriting, merging, moving and cutting to adding. Of candidates that pass the same tests, the one that leaves the synced skills shortest overall installs, so write each as short as it can be while keeping every requirement.";

/** The synced skills as a change is checked against them: each skill's text and hash, and its example files' names. */
export interface SkillsNow {
  readonly texts: ReadonlyMap<string, SkillText>;
  readonly examples: ReadonlyMap<string, ReadonlySet<string>>;
}

export const readSkillsNow = () =>
  Effect.gen(function* () {
    const files = yield* SkillFiles;
    const texts = yield* files.texts();
    const examples = new Map<string, ReadonlySet<string>>();
    for (const t of texts) examples.set(t.skill, new Set(yield* files.exampleNames(t.skill)));
    return { texts: new Map(texts.map((t) => [t.skill, t])), examples } satisfies SkillsNow;
  });

/** Every synced skill's text alone, by name. Pure. */
export const plainTexts = (now: SkillsNow): ReadonlyMap<string, string> => new Map([...now.texts].map(([skill, t]) => [skill, t.text]));

/** Each synced skill's hash, by name: what a draft was built on. Pure. */
export const shasOf = (now: SkillsNow): Readonly<Record<string, string>> => Object.fromEntries([...now.texts].map(([skill, t]) => [skill, t.sha]));

/**
 * How many words of whole skill text a Draft prompt holds. The synced skills were 53,000 words on Alex's Mac
 * (2026-12-14), about 70,000 tokens: all of them fit, so Draft sees every rule it could move, merge or cut. Past this, the
 * skills named first are given whole and the rest by their description and section headings.
 */
export const DRAFT_WORD_BUDGET = 80_000;

/** The names of a skill's example files; none for a skill that has none. Pure. */
const exampleNamesIn = (now: SkillsNow, skill: string): ReadonlySet<string> =>
  Option.getOrElse(Option.fromUndefinedOr(now.examples.get(skill)), () => new Set<string>());
/** The hash a skill's text has now; none for a skill that is not synced. Pure. */
const findSha = (texts: SkillsNow["texts"], skill: string): Option.Option<string> => Option.map(Option.fromUndefinedOr(texts.get(skill)), ({ sha }) => sha);

/** The skills as Draft reads them: `first` whole, then the others whole while they fit `DRAFT_WORD_BUDGET`, and the rest outlined. Pure. */
export const skillsContext = (input: { readonly now: SkillsNow; readonly first: ReadonlyArray<string> }): string => {
  const order = [
    ...new Set([
      ...input.first.filter((s) => input.now.texts.has(s)),
      ...[...input.now.texts.values()].sort((a, b) => words(a.text) - words(b.text)).map((t) => t.skill),
    ]),
  ];
  const texts = plainTexts(input.now);
  let left = DRAFT_WORD_BUDGET;
  const whole: string[] = [];
  const outlined: string[] = [];
  for (const skill of order) {
    const text = textIn(texts, skill);
    const examples = [...exampleNamesIn(input.now, skill)];
    if (words(text) <= left || whole.length === 0) {
      left -= words(text);
      whole.push(
        `The skill ${skill}'s whole text:\n<<<SKILL ${skill}\n${text}\nSKILL>>>\nIts example files: ${examples.length === 0 ? "none" : examples.join(", ")}`,
      );
    } else outlined.push(outlineOf({ skill, text }));
  }
  return [
    ...whole,
    ...(outlined.length === 0
      ? []
      : [`The other synced skills, too long to give whole here, by description and sections (edit them only by text you can quote):\n${outlined.join("\n")}`]),
  ].join("\n\n");
};

/** How likely Jev must find it that a removed sentence's requirement is still stated, for the change to keep it. */
const KEPT_REQUIREMENT_CUT = 0.5;
// Task 277's live controls: the quote stated a direct conflict in both. Jev scored the scoped
// replacement 0.82 for retaining unrelated requirements, and the overbroad replacement 0.23.
const DIRECT_CONFLICT_CUT = 0.8;
const SCOPED_REPLACEMENT_CUT = 0.7;
/**
 * How likely Jev must find it that the quote asks for everything a removed sentence requires to go, for the sentence to be
 * deleted with nothing in its place. The direct-conflict bar: asking for all of a rule to go is a direct conflict with all
 * of it. Without this, a quote asking for a whole rule to go (2026-12-09) contradicted it at 0.8 and above, yet each draft
 * deleting it was refused: the scoped question asks the replacement to keep every other behavior of the sentence, and a rule
 * wanted gone whole has none to keep.
 */
const WHOLE_REMOVAL_CUT = DIRECT_CONFLICT_CUT;
/** How likely Jev must find it that a merged case tests the same behavior as the one it merges into: the bar for retiring a case (`RETIRE_CUT`). */
const SAME_CASE_CUT = 0.8;

export const ReplacementAuthorization = Schema.Struct({ removed: Schema.String, quote: Schema.String });
/**
 * A sentence a candidate deleted without a yes to it, whole, for Draft's next round: with the quote that contradicts it when
 * Jev found one, whose replacement still dropped a requirement the quote does not cover.
 */
export const RejectedRule = Schema.Struct({ removed: Schema.String, contradictedBy: Schema.OptionFromOptionalKey(Schema.String) });

/** What a candidate's check found: whether it may be tested, why not, and what it does to the skills' size. */
export const Checked = Schema.Struct({
  applies: Schema.Boolean,
  why: Schema.String,
  authorizations: listOf(ReplacementAuthorization),
  rejected: listOf(RejectedRule),
  /** The skills it edits, creates or deletes. */
  skills: listOf(Schema.String),
  /** The sections it rewrites, whose A/B cases it can break. */
  sections: listOf(Schema.String),
  /** The synced skills' words, and the words of the example files it touches, before and after it. */
  words: Schema.OptionFromOptionalKey(Schema.Struct({ before: Schema.Finite, after: Schema.Finite })),
  /** Its change in the number of synced files: skills and example files. */
  filesAdded: Schema.OptionFromOptionalKey(Schema.Finite),
});
export type Checked = typeof Checked.Type;
/** A check that measured nothing of the change and asked nothing about it, for each check's own findings to be laid over. */
const UNMEASURED = {
  authorizations: Option.none(),
  rejected: Option.none(),
  skills: Option.none(),
  sections: Option.none(),
  words: Option.none(),
  filesAdded: Option.none(),
};

/** The change a candidate makes on the skills now, or why it cannot be made. Pure. */
export const changeOf = (input: { readonly now: SkillsNow; readonly primary: string; readonly candidate: Candidate }): Result.Result<SkillsChange, string> =>
  applyChange({
    texts: plainTexts(input.now),
    examples: input.now.examples,
    edits: input.candidate.edits.map((edit) => ({ ...edit, skill: Option.getOrElse(edit.skill, () => input.primary) })),
    newSkills: orEmpty(input.candidate.new_skills),
    deletedSkills: orEmpty(input.candidate.deleted_skills),
    exampleChanges: orEmpty(input.candidate.examples),
  });

/** The skills a change touches. Pure. */
export const touchedBy = (change: SkillsChange): ReadonlyArray<string> => [...change.edited.keys(), ...change.created.keys(), ...change.deleted];

/** Its size before and after: the synced skills' words with the touched examples', and the synced files it adds (fewer for a negative number). */
const sizeOf = (input: { readonly now: SkillsNow; readonly change: SkillsChange }) =>
  Effect.gen(function* () {
    const files = yield* SkillFiles;
    let examplesBefore = 0;
    let examplesAfter = 0;
    let filesAdded = input.change.created.size;
    for (const e of input.change.examples) {
      const existed = exampleNamesIn(input.now, e.skill).has(e.name);
      if (existed) examplesBefore += words(yield* files.exampleText({ skill: e.skill, name: e.name }));
      if (Option.isSome(e.text)) examplesAfter += words(e.text.value);
      filesAdded += (Option.isSome(e.text) ? 1 : 0) - (existed ? 1 : 0);
    }
    for (const skill of input.change.deleted) {
      const names = exampleNamesIn(input.now, skill);
      filesAdded -= 1 + names.size;
      for (const name of names) examplesBefore += words(yield* files.exampleText({ skill, name }));
    }
    const texts = plainTexts(input.now);
    return {
      words: { before: totalWords(texts) + examplesBefore, after: totalWords(textsAfter({ texts, change: input.change })) + examplesAfter },
      filesAdded,
    };
  });

/**
 * Every rule a candidate was refused for deleting, whole, each with what lets the next candidate keep it: with no quote
 * against it, the sentence stays as it is; with one, only what the quote contradicts may change. Pure.
 */
export const rejectedRules = (rejected: ReadonlyArray<typeof RejectedRule.Type>): string =>
  rejected.length === 0
    ? ""
    : `
   It was refused for deleting these ${rejected.length} rules, which no synced skill states after it:${rejected
     .map((r, k) =>
       Option.match(r.contradictedBy, {
         onNone: () => `\n   ${k + 1}. "${r.removed}" No words of his in the item contradict it: keep this sentence as it is.`,
         onSome: (quote) =>
           `\n   ${k + 1}. "${r.removed}" His words "${quote}" contradict part of it: change only that part, and keep every other requirement of the sentence in the text that replaces it.`,
       }),
     )
     .join("")}`;

/** Each version's skill texts for an A/B writer: every skill any tested candidate touches, plus `primary`, as that version has them. Pure. */
export const versionSkills = (input: {
  readonly now: SkillsNow;
  readonly primary: string;
  readonly changes: ReadonlyArray<SkillsChange>;
}): {
  readonly current: ReadonlyArray<{ readonly skill: string; readonly text: string }>;
  readonly candidates: ReadonlyArray<ReadonlyArray<{ readonly skill: string; readonly text: string }>>;
} => {
  const shown = [...new Set([input.primary, ...input.changes.flatMap(touchedBy)])];
  const texts = plainTexts(input.now);
  const of = (after: ReadonlyMap<string, string>) =>
    shown.flatMap((skill) => Option.toArray(Option.map(Option.fromUndefinedOr(after.get(skill)), (text) => ({ skill, text }))));
  return { current: of(texts), candidates: input.changes.map((change) => of(textsAfter({ texts, change }))) };
};

/** A change's installed record: each skill it wrote or deleted and the synced list's line for each it wrote. */
export const InstalledChange = Schema.Struct({
  skill: Schema.String,
  skills: Schema.Array(Schema.String),
  created: Schema.Array(Schema.String),
  deleted: Schema.Array(Schema.String),
  wordsBefore: Schema.Finite,
  wordsAfter: Schema.Finite,
  files: Schema.Array(Schema.String),
  rebased: Schema.Boolean,
  syncListLine: Schema.String,
});

/** Installs per run on the skills' latest text, when an edit lands while one is being written or replaces it afterwards. */
const INSTALL_TRIES = 3;

/** What an installed change did, in words, for a run's outcome: the skills it touched and their words before and after. Pure. */
export const installedWords = (i: typeof InstalledChange.Type): string => {
  const edited = i.skills.filter((s) => !i.created.includes(s) && !i.deleted.includes(s));
  const parts = [
    edited.join(", "),
    ...(i.created.length === 0 ? [] : [`new skill ${i.created.join(", ")}`]),
    ...(i.deleted.length === 0 ? [] : [`deleting ${i.deleted.join(", ")}`]),
  ].filter((p) => p !== "");
  return `${parts.join(", ")} (${i.wordsBefore} to ${i.wordsAfter} words)`;
};

/** A key for what a version's writer reads, so a later round reuses the current text's replies only when that is unchanged. Pure. */
export const systemKey = (skills: ReadonlyArray<{ readonly skill: string; readonly text: string }>): string => shaOf(JSON.stringify(skills));

/** The checked journal retains the sources of the winning edit. When a conditional
 * write succeeded but the worker lost the response, reuse its exact checked base. */
export const InstallCheckpoint = Schema.Struct({
  at: Schema.Finite,
  caseFile: Schema.String,
  exampleSources: Schema.Array(Schema.Struct({ skill: Schema.String, name: Schema.String, sha: Schema.OptionFromNullOr(Schema.String) })),
  sources: Schema.Array(
    Schema.Struct({
      skill: Schema.String,
      text: Schema.OptionFromNullOr(Schema.String),
      afterSha: Schema.OptionFromNullOr(Schema.String),
      examples: Schema.Array(Schema.String),
    }),
  ),
});
export type InstallCheckpoint = typeof InstallCheckpoint.Type;

const resumeSources = (now: SkillsNow, checkpoint: InstallCheckpoint): SkillsNow => {
  const texts = new Map(now.texts);
  const examples = new Map(now.examples);
  for (const source of checkpoint.sources) {
    if (!Equal.equals(findSha(texts, source.skill), source.afterSha)) continue;
    if (Option.isSome(source.text)) texts.set(source.skill, { skill: source.skill, text: source.text.value, sha: shaOf(source.text.value) });
    else texts.delete(source.skill);
    examples.set(source.skill, new Set(source.examples));
  }
  return { texts, examples };
};

export const makeChange = <R, E extends { readonly reason: string }>({
  readCases,
  retireCase,
  recordJevSpend,
}: Pick<CaseHost<R, E>, "readCases" | "retireCase" | "recordJevSpend">) => {
  /**
   * THE GATES A CANDIDATE PASSES BEFORE IT IS TESTED (and again at Install on text that changed since Draft). `itemText` is
   * the text a quote authorizing a replacement must come from: the feedback item, or for a consolidation the history
   * entries of the skills it touches. With `mustShrink`, a candidate that leaves the synced skills no shorter, or adds a file
   * beyond the skills it creates, is refused. Without `mayDeleteRules`, a candidate that takes out a sentence no synced
   * skill states after it is refused unless its new text still requires it or a quote of the person authorizes the change: one
   * that contradicts the sentence and is carried out by its replacement, every other requirement kept, or one that asks
   * for all the sentence requires to go, which is then deleted with no replacement.
   */
  const checkCandidate = (input: {
    readonly now: SkillsNow;
    readonly primary: string;
    readonly itemText: string;
    readonly candidate: Candidate;
    readonly casesFolder: string;
    readonly mustShrink: boolean;
    readonly mayDeleteRules: boolean;
  }) =>
    Effect.gen(function* () {
      const applied = changeOf(input);
      if (Result.isFailure(applied)) return { ...UNMEASURED, applies: false, why: applied.failure } satisfies Checked;
      const change = applied.success;
      const texts = plainTexts(input.now);
      const size = yield* sizeOf({ now: input.now, change });
      const measured = {
        ...UNMEASURED,
        skills: Option.some(touchedBy(change)),
        sections: Option.some(sectionsChangedBy({ texts, change })),
        words: Option.some(size.words),
        filesAdded: Option.some(size.filesAdded),
      };
      const refusedFor = (why: string): Checked => ({ ...measured, applies: false, why });
      const dangling = danglingPointers({ texts, change });
      if (dangling.length > 0) return refusedFor(`it deletes what a skill still names: ${dangling.join("; ")}`);
      if (input.mustShrink && size.words.after >= size.words.before)
        return refusedFor(`it does not shorten the synced skills: ${size.words.before} to ${size.words.after} words`);
      if (input.mustShrink && size.filesAdded > change.created.size) return refusedFor(`it adds ${size.filesAdded} files beyond the skills it creates`);

      const jev = yield* Jev;
      const merged = orEmpty(input.candidate.merged_cases);
      if (merged.length > 0) {
        const cases = new Map((yield* readCases(input.casesFolder)).map((c) => [c.id, c]));
        for (const m of merged) {
          const maybePair = Option.all({ gone: Option.fromUndefinedOr(cases.get(m.case)), into: Option.fromUndefinedOr(cases.get(m.into)) });
          if (Option.isNone(maybePair) || m.case === m.into) return refusedFor(`it merges case ${m.case} into ${m.into}, which are not two cases`);
          const { gone, into } = maybePair.value;
          const same = yield* jev.ask({
            state: { merged_case: caseSummary(gone), kept_case: caseSummary(into) },
            questions: {
              same: {
                type: "noul",
                instructions: "Do these two examples test the same behavior, so that an agent passing the kept one would also pass the merged one?",
              },
            },
          });
          yield* recordJevSpend(`check merge ${m.case}`, same.model, same.inputTokens, same.outputTokens);
          if (same.answers.same < SAME_CASE_CUT) return refusedFor(`it merges case ${m.case} into ${m.into}, which tests other behavior`);
        }
      }

      const removed = input.mayDeleteRules ? [] : sentencesRemovedBy({ texts, change }).map((r) => r.sentence);
      if (removed.length === 0) return { ...measured, applies: true, why: "applies" } satisfies Checked;
      const quotes = [...new Set(orEmpty(input.candidate.authorization_quotes))].filter((quote) => quote.trim() !== "" && input.itemText.includes(quote));
      const questions: Record<string, YesNoQuestion> = {};
      for (const [j, quote] of quotes.entries()) {
        questions[`attributed_${j}`] = {
          type: "noul",
          instructions: {
            question: "Does the feedback directly attribute these exact words to Alex, rather than offering an agent’s paraphrase or inference?",
            quote,
          },
        };
      }
      for (const [i, sentence] of removed.entries()) {
        questions[`kept_${i}`] = {
          type: "noul",
          instructions: { question: "Does the text that replaced them still require what this removed sentence requires?", focus: sentence },
        };
        for (const [j, quote] of quotes.entries()) {
          questions[`conflicts_${i}_${j}`] = {
            type: "noul",
            instructions: {
              question:
                "Does this quote state a behavioral instruction from Alex that directly contradicts a requirement in the removed sentence, or asks for that requirement to be removed? A question, vague complaint, or general approval alone is insufficient.",
              quote,
              removed_sentence: sentence,
            },
          };
          questions[`scoped_${i}_${j}`] = {
            type: "noul",
            instructions: {
              question:
                "Does the replacement implement the conflicting instruction in the quote and still require every other behavior required by the removed sentence? The quote authorizes only what it directly contradicts.",
              quote,
              removed_sentence: sentence,
            },
          };
          questions[`removes_${i}_${j}`] = {
            type: "noul",
            instructions: {
              question:
                "Does this quote ask for everything the removed sentence requires to stop, so that no requirement of it is left to keep? A quote that contradicts only part of the sentence does not.",
              quote,
              removed_sentence: sentence,
            },
          };
        }
      }
      const asked = yield* jev.ask({
        state: {
          removed_sentences: removed,
          text_that_replaced_them: [...input.candidate.edits.map((e) => e.replace), ...change.created.values()].join("\n\n"),
          ...(quotes.length === 0 ? {} : { feedback_item: input.itemText }),
        },
        questions,
      });
      yield* recordJevSpend("draft kept rules", asked.model, asked.inputTokens, asked.outputTokens);
      const answerTo = (key: string) => Option.getOrElse(Record.get(asked.answers, key), () => 0);
      const rejected: Array<typeof RejectedRule.Type> = [];
      const authorizations: Array<typeof ReplacementAuthorization.Type> = [];
      for (const [i, sentence] of removed.entries()) {
        if (answerTo(`kept_${i}`) >= KEPT_REQUIREMENT_CUT) continue;
        const isContradiction = (j: number) => answerTo(`attributed_${j}`) > 0.5 && answerTo(`conflicts_${i}_${j}`) >= DIRECT_CONFLICT_CUT;
        const isCarriedOut = (j: number) => answerTo(`scoped_${i}_${j}`) >= SCOPED_REPLACEMENT_CUT || answerTo(`removes_${i}_${j}`) >= WHOLE_REMOVAL_CUT;
        const maybeQuote = Array.findFirst(quotes, (_, j) => isContradiction(j) && isCarriedOut(j));
        if (Option.isSome(maybeQuote)) authorizations.push({ removed: sentence, quote: maybeQuote.value });
        else rejected.push({ removed: sentence, contradictedBy: Array.findFirst(quotes, (_, j) => isContradiction(j)) });
      }
      const maybeLost = Array.head(rejected);
      if (Option.isNone(maybeLost)) return { ...measured, applies: true, why: "applies", authorizations: Option.some(authorizations) } satisfies Checked;
      const more = rejected.length > 1 ? ` and ${rejected.length - 1} more` : "";
      return {
        ...refusedFor(`it deletes a rule no synced skill states after it, which needs his yes: "${maybeLost.value.removed}"${more}`),
        authorizations: Option.some(authorizations),
        rejected: Option.some(rejected),
      } satisfies Checked;
    });

  /**
   * INSTALLS A WINNER on the skills' text as it is now, which may hold edits made since Draft read them (here, or pulled
   * from another machine): its exact replacements are applied to that text, so every edit outside the lines it replaces is
   * kept, and on text that changed since Draft its gates run again. An edit landing during the install, or one from another
   * machine replacing it afterwards, rebases it again, up to `INSTALL_TRIES` times. Then the synced list must show each
   * skill it wrote edited after the install, and each case it merges is retired into the one it merges into.
   */
  const installCandidate = (input: {
    /** The sources the winner was chosen on, when they were saved before this worker took the step. */
    readonly maybeCheckpoint: Option.Option<InstallCheckpoint>;
    readonly primary: string;
    readonly historySkill: string;
    readonly draftedOn: Readonly<Record<string, string>>;
    readonly candidate: Candidate;
    readonly authorizations: ReadonlyArray<typeof ReplacementAuthorization.Type>;
    readonly itemText: string;
    readonly mustShrink: boolean;
    readonly mayDeleteRules: boolean;
    readonly history: string;
    readonly maybeExample: Option.Option<{ readonly name: string; readonly text: string }>;
    readonly maybeEvalCase: Option.Option<{ readonly file: string; readonly json: string }>;
    readonly cases: { readonly folder: string; readonly retiredFolder: string; readonly by: string };
  }) =>
    Effect.gen(function* () {
      const files = yield* SkillFiles;
      const { maybeCheckpoint } = input;
      const basisOf = (example: { readonly skill: string; readonly name: string }) => {
        const sources = Option.match(maybeCheckpoint, { onNone: () => [], onSome: (checkpoint) => checkpoint.exampleSources });
        return Option.match(
          Array.findFirst(sources, (source) => source.skill === example.skill && source.name === example.name),
          {
            onNone: () => ExampleBasis.Unchecked(),
            onSome: (source) => Option.match(source.sha, { onNone: () => ExampleBasis.NoFile(), onSome: (sha) => ExampleBasis.Text({ sha }) }),
          },
        );
      };
      for (let tries = 1; ; tries++) {
        const current = yield* readSkillsNow();
        const now = Option.match(maybeCheckpoint, { onNone: () => current, onSome: (checkpoint) => resumeSources(current, checkpoint) });
        const applied = changeOf({ now, primary: input.primary, candidate: input.candidate });
        if (Result.isFailure(applied))
          return yield* Effect.fail(`the skills it changes changed since Draft, and the winner no longer applies to it: ${applied.failure}`);
        const change = applied.success;
        const touched = [...change.edited.keys(), ...change.deleted];
        const rebased =
          touched.some((skill) => !Equal.equals(Record.get(input.draftedOn, skill), findSha(now.texts, skill))) ||
          [...change.created.keys()].some((skill) => now.texts.has(skill));
        const checked: Checked = rebased
          ? yield* checkCandidate({
              now,
              primary: input.primary,
              itemText: input.itemText,
              candidate: input.candidate,
              casesFolder: input.cases.folder,
              mustShrink: input.mustShrink,
              mayDeleteRules: input.mayDeleteRules,
            })
          : { ...UNMEASURED, applies: true, why: "applies", authorizations: Option.some(input.authorizations) };
        if (!checked.applies) return yield* Effect.fail(`the skills it changes changed since Draft, and the winner no longer applies to it: ${checked.why}`);
        const before = Date.now();
        const onSha = (skill: string) => Option.getOrThrow(findSha(now.texts, skill));
        const attempt = yield* Effect.result(
          Effect.gen(function* () {
            const installed = yield* files.install({
              primary: input.historySkill,
              edited: [...change.edited].map(([skill, newText]) => ({ skill, onSha: onSha(skill), newText })),
              created: [...change.created].filter(([skill]) => !now.texts.has(skill)).map(([skill, text]) => ({ skill, text })),
              deleted: [...change.deleted].map((skill) => ({ skill, onSha: onSha(skill) })),
              examples: change.examples.map((example) => ({ ...example, basis: basisOf(example) })),
              history: input.history,
              maybeExample: input.maybeExample,
              maybeEvalCase: input.maybeEvalCase,
            });
            const since = Option.match(maybeCheckpoint, { onNone: () => before, onSome: ({ at }) => at });
            const lines: string[] = [];
            for (const { skill, maybeAfterSha } of installed.skills)
              if (Option.isSome(maybeAfterSha)) lines.push(yield* files.confirmSynced({ skill, since, afterSha: maybeAfterSha.value }));
            return { installed, lines };
          }),
        );
        if (Result.isFailure(attempt)) {
          if (attempt.failure._tag === "SkillChangedError" && tries < INSTALL_TRIES) continue;
          return yield* Effect.fail(attempt.failure instanceof SkillFilesUnavailable ? attempt.failure : attempt.failure.reason);
        }
        const { installed, lines } = attempt.success;
        for (const m of orEmpty(input.candidate.merged_cases)) {
          yield* Effect.mapError(
            retireCase({
              folder: input.cases.folder,
              retiredFolder: input.cases.retiredFolder,
              id: m.case,
              retired: { by: input.cases.by, at: new Date().toISOString(), quote: "", contradicts: 1, duplicateOf: m.into },
            }),
            (e) => (e instanceof SkillFilesUnavailable ? e : e.reason),
          );
        }
        return {
          record: {
            skill: input.primary,
            skills: installed.skills.map((s) => s.skill),
            created: installed.skills.filter((s) => s.created).map((s) => s.skill),
            deleted: [...change.deleted],
            wordsBefore: installed.skills.reduce((n, s) => n + s.wordsBefore, 0),
            wordsAfter: installed.skills.reduce((n, s) => n + s.wordsAfter, 0),
            files: installed.files,
            rebased,
            syncListLine: lines.join("; "),
          } satisfies typeof InstalledChange.Type,
          authorizations: orEmpty(checked.authorizations),
        };
      }
    });

  return { checkCandidate, installCandidate };
};
