/**
 * THE SYNCED SKILLS AS THIS WORKFLOW READS AND CHANGES THEM: each skill's text and its sections, its example names, and
 * the one write that installs a change. skill-sync copies whatever is installed here to every machine; this module only
 * reads skill-sync's synced list (`SyncedSkills`), before an install and after it.
 */
import type { OutsideServiceUnavailable } from "@jive-sh/workflow-platform";
import { Array, Context, Data, type Effect, Option, pipe, Result } from "effect";
import type { CaseSection, Retirement } from "../evals/cases";

/** A synced skill as skill-sync's server lists it. */
export interface ListedSkill {
  readonly name: string;
  readonly files: number;
  /** Its last edit, at `at` (unix ms) on the machine `by`; none for a skill with no files yet. */
  readonly maybeEdit: Option.Option<{ readonly at: number; readonly by: string }>;
}
export const isSkillName = (name: string): boolean => name.length <= 64 && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name);

/** One `##` or `###` section of a skill, by the label a classifier chooses it by. */
export interface SkillSection {
  readonly skill: string;
  /** `skill § heading › subheading`, unique across the skills. */
  readonly label: string;
  readonly text: string;
}

/** A skill's whole text, and the hash it had when read, so an install never overwrites a change made since. */
export interface SkillText {
  readonly skill: string;
  readonly text: string;
  readonly sha: string;
}

/** One exact replacement in a skill's text: `find` must occur in it exactly once. */
export interface SkillEdit {
  readonly find: string;
  readonly replace: string;
}

/** One exact replacement in one synced skill's text. */
export interface SkillsEdit extends SkillEdit {
  readonly skill: string;
}

/** A skill a change creates: its folder name, the `description` agents decide to load it by, and its text after the frontmatter. */
export interface NewSkill {
  readonly name: string;
  readonly description: string;
  readonly body: string;
}

/** One example file a change writes (new, rewritten, or the one several are merged into), or deletes (no `text`). */
export interface ExampleChange {
  readonly skill: string;
  readonly name: string;
  readonly text: Option.Option<string>;
}

/** What an example file held when the change was made on it: `Unchecked` where nobody recorded it. */
export type ExampleBasis = Data.TaggedEnum<{
  Unchecked: {};
  NoFile: {};
  Text: { readonly sha: string };
}>;
export const ExampleBasis = Data.taggedEnum<ExampleBasis>();

/** An example's change as an install takes it: refused once the file holds neither its basis nor the change's own text. */
export interface ExampleWrite extends ExampleChange {
  readonly basis: ExampleBasis;
}

/**
 * What a change does to the synced skills: the new text of each skill it edits, the whole text of each it creates, each
 * skill it deletes (its folder, examples included), and each example file it writes or deletes.
 */
export interface SkillsChange {
  readonly edited: ReadonlyMap<string, string>;
  readonly created: ReadonlyMap<string, string>;
  readonly deleted: ReadonlySet<string>;
  readonly examples: ReadonlyArray<ExampleChange>;
}

/**
 * Skills a change may never delete: the one holding the rules for changing skills, which Draft reads each run, and the
 * one holding every A/B case.
 */
export const UNDELETABLE_SKILLS: ReadonlySet<string> = new Set(["autonomous-skill-refinement", "agentic-collaboration"]);

/** One skill an install wrote or deleted. */
export interface InstalledSkill {
  readonly skill: string;
  /** None for a skill the install created. */
  readonly maybeBeforeSha: Option.Option<string>;
  /** None for a skill the install deleted. */
  readonly maybeAfterSha: Option.Option<string>;
  readonly wordsBefore: number;
  readonly wordsAfter: number;
  readonly created: boolean;
}

/** What an install wrote, for its record. */
export interface Installed {
  readonly skills: ReadonlyArray<InstalledSkill>;
  readonly files: ReadonlyArray<string>;
}

export class SkillFilesError extends Data.TaggedError("SkillFilesError")<{ readonly reason: string }> {}
/** The service holding the skills could not be reached or could not answer, which says nothing of the item: the run is no try. */
export class SkillFilesUnavailable extends Data.TaggedError("SkillFilesUnavailable")<{
  readonly reason: string;
  readonly cause: OutsideServiceUnavailable;
}> {}
export type SkillFilesFailure = SkillFilesError | SkillFilesUnavailable;

/**
 * The skill's text is no longer the text a change was built on: an edit made here, or pulled from another machine, landed
 * while the change was being written, or replaced it afterwards. The caller builds the change again on the new text.
 */
export class SkillChangedError extends Data.TaggedError("SkillChangedError")<{ readonly skill: string; readonly reason: string }> {}

export const shaOf = (text: string): string => new Bun.CryptoHasher("sha256").update(text).digest("hex");
export const words = (text: string): number => text.split(/\s+/).filter(Boolean).length;

/** What the first group of `pattern` holds where `text` matches it. */
const firstGroup = (pattern: RegExp, text: string): Option.Option<string> =>
  Option.flatMap(Option.fromNullOr(pattern.exec(text)), (match) => Array.get(match, 1));

/** A skill's sections: each `##` heading, and each `###` under it as `heading › subheading`. Pure. */
export const sectionsOf = (skill: string, text: string): ReadonlyArray<SkillSection> => {
  const out: Array<{ readonly label: string; readonly lines: string[] }> = [];
  let heading = "(top)";
  for (const line of text.split("\n")) {
    const maybeHeading = firstGroup(/^## (.+)$/, line);
    const maybeSubheading = firstGroup(/^### (.+)$/, line);
    const maybeSection = Array.last(out);
    if (Option.isSome(maybeHeading)) {
      heading = maybeHeading.value.trim();
      out.push({ label: `${skill} § ${heading}`, lines: [] });
    } else if (Option.isSome(maybeSubheading)) out.push({ label: `${skill} § ${heading} › ${maybeSubheading.value.trim()}`, lines: [] });
    else if (Option.isSome(maybeSection)) maybeSection.value.lines.push(line);
  }
  return out.map((s) => ({ skill, label: s.label, text: s.lines.join("\n").trim() })).filter((s) => s.text.length > 0);
};

/**
 * The sections a section points to in another skill for its rules: each `skill` section N, or `skill` § N, it names, as
 * that skill's section N and the subsections under it. A section can open with such a pointer alone: Classify placed three
 * items there (2026-11-20), one of which installed its rule on that pointer line, apart from the rules it belongs with. Pure.
 */
export const pointedSections = (section: SkillSection, sections: ReadonlyArray<SkillSection>): ReadonlyArray<SkillSection> => {
  const prefixes = [...section.text.matchAll(/`([a-z0-9-]+)`(?:'s)? (?:section|§) ?(\d+[a-z]?)\b/g)].flatMap((pointer) =>
    pipe(
      Option.all({ skill: Array.get(pointer, 1), number: Array.get(pointer, 2) }),
      Option.filter(({ skill }) => skill !== section.skill),
      Option.map(({ skill, number }) => `${skill} § ${number}.`),
      Option.toArray,
    ),
  );
  return sections.filter((s) => prefixes.some((prefix) => s.label.startsWith(prefix)));
};

/** A sentence as its words, without the markdown around them: bold, code ticks, list marks and spacing. Pure. */
const sentenceWords = (sentence: string): string =>
  sentence
    .replace(/[*`_]/g, "")
    .replace(/^\s*(?:[-+]|\d+[.)])\s+/, "")
    .replace(/\s+/g, " ")
    .trim();

/** A text's sentences of four words or more, each as its words without the stop that ends it. Pure. */
const sentencesOf = (text: string): ReadonlyArray<string> =>
  text
    .split("\n")
    // Closing emphasis after punctuation still ends the sentence, as in **Keep this rule.** The next rule changes.
    .map((line) => line.replace(/([.!?:;])(?:\*{1,3}|_{1,3})(?=\s|$)/g, "$1"))
    .flatMap((line) => line.split(/(?<=[.!?:;])\s+(?=[*`"(A-Z])/))
    .map((sentence) => sentenceWords(sentence).replace(/[.!?:;]+$/, ""))
    .filter((sentence) => sentence.split(" ").length >= 4);

/**
 * The sentences a change takes out of a skill that no synced skill holds after it: each sentence of `before` found
 * neither in `after` nor in `elsewhere` (the other skills' text), compared by their words. A rule moved to another
 * skill in the same change is not one of them only if that skill's text already holds it, which a change to one skill
 * never writes: the 2026-11-20 move of a numbering rule out of senior-swe installed the deletion alone. Pure.
 */
export const sentencesRemoved = (input: { readonly before: string; readonly after: string; readonly elsewhere: string }): ReadonlyArray<string> => {
  const kept = sentenceWords(`${input.after}\n${input.elsewhere}`.split("\n").map(sentenceWords).join(" "));
  return [...new Set(sentencesOf(input.before))].filter((sentence) => !kept.includes(sentence));
};

/** Each sentence of four words or more that two synced skills or more both state, with the skills stating it. Pure. */
export const sentencesInSeveralSkills = (
  texts: ReadonlyMap<string, string>,
): ReadonlyArray<{ readonly sentence: string; readonly skills: ReadonlyArray<string> }> => {
  const where = new Map<string, Set<string>>();
  for (const [skill, text] of texts) {
    for (const sentence of sentencesOf(text)) {
      const skills = Option.getOrElse(Option.fromUndefinedOr(where.get(sentence)), () => new Set<string>());
      where.set(sentence, skills.add(skill));
    }
  }
  return [...where].filter(([, skills]) => skills.size > 1).map(([sentence, skills]) => ({ sentence, skills: [...skills].sort() }));
};

/** A skill's length against the cap it states for itself ("**Cap: 200 lines.**"); none for a skill that states none. Pure. */
export const findLineBudget = (text: string): Option.Option<{ readonly lines: number; readonly cap: number }> =>
  Option.map(firstGroup(/\*\*Cap: (\d+) lines\.\*\*/, text), (cap) => ({
    lines: text.split("\n").length - (text.endsWith("\n") ? 1 : 0),
    cap: Number(cap),
  }));

/** Applies each edit to `text`, refusing one whose `find` is missing or occurs more than once, or a result over the skill's own stated cap. Pure. */
export const applyEdits = (text: string, edits: ReadonlyArray<SkillEdit>): Result.Result<string, string> => {
  let out = text;
  for (const [i, e] of edits.entries()) {
    const first = out.indexOf(e.find);
    if (e.find.length === 0 || first < 0) return Result.fail(`edit ${i + 1}'s text to replace is not in the skill: ${e.find.slice(0, 120)}`);
    if (out.indexOf(e.find, first + 1) >= 0) return Result.fail(`edit ${i + 1}'s text to replace occurs more than once: ${e.find.slice(0, 120)}`);
    out = out.slice(0, first) + e.replace + out.slice(first + e.find.length);
  }
  return Option.match(
    Option.filter(findLineBudget(out), ({ lines, cap }) => lines > cap),
    {
      onNone: () => Result.succeed(out),
      onSome: ({ lines, cap }) => Result.fail(`the skill would have ${lines} lines, over its own cap of ${cap}`),
    },
  );
};

/** A new skill's `SKILL.md`: frontmatter whose `name` is its folder's and whose `description` is quoted, then its text. Pure. */
export const newSkillText = (skill: NewSkill): string =>
  `---\nname: ${skill.name}\ndescription: ${JSON.stringify(skill.description.trim())}\n---\n\n${skill.body.trim()}\n`;

/**
 * APPLIES A CHANGE ACROSS THE SYNCED SKILLS: each edit to the skill it names, each new skill written whole, each deleted
 * skill gone, each example file written or deleted. Refuses an edit naming a skill that is not synced or is deleted in the
 * same change, one whose text is not there once (`applyEdits`, the stated cap included), a new skill whose name is not a skill name or already taken, a deletion of a skill that is not synced or may not be deleted
 * (`UNDELETABLE_SKILLS`), an example name that is not a plain `.md` name, and a deletion of an example that does not
 * exist. A new skill whose name already holds exactly the text it would get counts as created, so installing the same
 * change again after a failed try succeeds. `texts` is every synced skill's text now, and `examples` its example files'
 * names, by skill. Pure.
 */
export const applyChange = (input: {
  readonly texts: ReadonlyMap<string, string>;
  readonly examples: ReadonlyMap<string, ReadonlySet<string>>;
  readonly edits: ReadonlyArray<SkillsEdit>;
  readonly newSkills: ReadonlyArray<NewSkill>;
  readonly deletedSkills: ReadonlyArray<string>;
  readonly exampleChanges: ReadonlyArray<ExampleChange>;
}): Result.Result<SkillsChange, string> => {
  const deleted = new Set<string>();
  for (const skill of input.deletedSkills) {
    if (!input.texts.has(skill)) return Result.fail(`it deletes skill ${skill}, which is not a synced skill`);
    if (UNDELETABLE_SKILLS.has(skill)) return Result.fail(`it deletes skill ${skill}, which no change may delete`);
    deleted.add(skill);
  }
  const created = new Map<string, string>();
  for (const skill of input.newSkills) {
    if (!isSkillName(skill.name))
      return Result.fail(`new skill "${skill.name}" is not a skill name: lowercase letters and digits in hyphen-joined words, at most 64 characters`);
    if (skill.description.trim() === "") return Result.fail(`new skill ${skill.name} has no description, which is how agents decide to load it`);
    if (skill.body.trim() === "") return Result.fail(`new skill ${skill.name} has no text`);
    const text = newSkillText(skill);
    const isTaken = Option.exists(Option.fromUndefinedOr(input.texts.get(skill.name)), (existing) => existing !== text);
    if (created.has(skill.name) || deleted.has(skill.name) || isTaken) return Result.fail(`new skill ${skill.name} is already a skill`);
    created.set(skill.name, text);
  }
  const bySkill = new Map<string, Array<SkillEdit>>();
  for (const [i, e] of input.edits.entries()) {
    const { skill } = e;
    if (!input.texts.has(skill) || deleted.has(skill))
      return Result.fail(
        `edit ${i + 1} names skill ${skill}, which is ${deleted.has(skill) ? "deleted in the same change" : created.has(skill) ? "new: a new skill is written whole" : "not a synced skill"}`,
      );
    const earlier = Option.getOrElse(Option.fromUndefinedOr(bySkill.get(skill)), () => []);
    bySkill.set(skill, [...earlier, { find: e.find, replace: e.replace }]);
  }
  const edited = new Map<string, string>();
  for (const [skill, edits] of bySkill) {
    const applied = applyEdits(textIn(input.texts, skill), edits);
    if (Result.isFailure(applied)) return Result.fail(`in ${skill}: ${applied.failure}`);
    edited.set(skill, applied.success);
  }
  for (const e of input.exampleChanges) {
    if (!/^[a-z0-9][a-z0-9-]*\.md$/.test(e.name)) return Result.fail(`example "${e.name}" is not a plain lowercase .md file name`);
    if (deleted.has(e.skill) || (!input.texts.has(e.skill) && !created.has(e.skill)))
      return Result.fail(`example ${e.name} is in skill ${e.skill}, which is ${deleted.has(e.skill) ? "deleted in the same change" : "not a synced skill"}`);
    const exists = Option.exists(Option.fromUndefinedOr(input.examples.get(e.skill)), (names) => names.has(e.name));
    if (Option.isNone(e.text) && !exists) return Result.fail(`it deletes example ${e.skill}/examples/${e.name}, which does not exist`);
    if (Option.exists(e.text, (text) => text.trim() === "")) return Result.fail(`example ${e.skill}/examples/${e.name} would be empty: delete it instead`);
  }
  return Result.succeed({ edited, created, deleted, examples: input.exampleChanges });
};

/** The text of a skill the caller knows is among `texts`. */
export const textIn = (texts: ReadonlyMap<string, string>, skill: string): string =>
  Option.getOrThrowWith(Option.fromUndefinedOr(texts.get(skill)), () => new Error(`there is no text of skill ${skill}`));

/** Each skill a change edits or deletes, with its text before and after it: empty after, for a deleted one. */
const rewrittenBy = ({ texts, change }: { readonly texts: ReadonlyMap<string, string>; readonly change: SkillsChange }) =>
  [...change.edited, ...[...change.deleted].map((skill) => [skill, ""] as const)].map(([skill, after]) => ({ skill, before: textIn(texts, skill), after }));

/** Every synced skill's text once a change is made, by name. Pure. */
export const textsAfter = (input: { readonly texts: ReadonlyMap<string, string>; readonly change: SkillsChange }): ReadonlyMap<string, string> =>
  new Map([...input.texts, ...input.change.edited, ...input.change.created].filter(([skill]) => !input.change.deleted.has(skill)));

/** The words of every synced skill together. Pure. */
export const totalWords = (texts: ReadonlyMap<string, string>): number => [...texts.values()].reduce((n, text) => n + words(text), 0);

/**
 * THE SENTENCES A CHANGE TAKES OUT THAT NO SYNCED SKILL STATES AFTER IT: for each skill it edits or deletes, each sentence
 * of its text before found neither in its text after (none, for a deleted skill) nor in any other skill's text after the
 * same change, a skill it creates included. A rule moved to its one home in another skill, or into a new skill, in the
 * same change is still stated, so it is not one of them (the 2026-11-20 move of a numbering rule out of senior-swe, which
 * could only delete it then). Pure.
 */
export const sentencesRemovedBy = (input: {
  readonly texts: ReadonlyMap<string, string>;
  readonly change: SkillsChange;
}): ReadonlyArray<{ readonly skill: string; readonly sentence: string }> => {
  const allAfter = textsAfter(input);
  return rewrittenBy(input).flatMap(({ skill, before, after }) =>
    sentencesRemoved({
      before,
      after,
      elsewhere: [...allAfter]
        .filter(([other]) => other !== skill)
        .map(([, t]) => t)
        .join("\n"),
    }).map((sentence) => ({ skill, sentence })),
  );
};

/**
 * What a change deletes that the skills still point to after it: a deleted skill named in backticks, or a deleted example
 * file named, in any synced skill's text after the change. Pure.
 */
export const danglingPointers = (input: { readonly texts: ReadonlyMap<string, string>; readonly change: SkillsChange }): ReadonlyArray<string> => {
  const after = [...textsAfter(input)];
  const gone = [
    ...[...input.change.deleted].map((skill) => ({ what: `skill ${skill}`, mark: `\`${skill}\`` })),
    ...input.change.examples.filter((e) => Option.isNone(e.text)).map((e) => ({ what: `example ${e.skill}/examples/${e.name}`, mark: e.name })),
  ];
  return gone.flatMap((g) => after.filter(([, text]) => text.includes(g.mark)).map(([skill]) => `${skill} still names ${g.what}`));
};

/**
 * The sections a change rewrites, by label: each section of an edited or deleted skill whose text the change alters or
 * removes. The A/B cases these sections own are the ones the change can break. Pure.
 */
export const sectionsChangedBy = (input: { readonly texts: ReadonlyMap<string, string>; readonly change: SkillsChange }): ReadonlyArray<string> =>
  rewrittenBy(input).flatMap(({ skill, before, after }) => {
    const kept = new Map(sectionsOf(skill, after).map((x) => [x.label, x.text]));
    return sectionsOf(skill, before)
      .filter((x) => !Option.contains(Option.fromUndefinedOr(kept.get(x.label)), x.text))
      .map((x) => x.label);
  });

/** A skill's outline for a prompt that holds no room for its whole text: its description and its section labels. Pure. */
export const outlineOf = (input: { readonly skill: string; readonly text: string }): string => {
  const maybeDescription = pipe(
    Array.head(input.text.split(/\n---\s*\n/)),
    Option.flatMap((frontmatter) => firstGroup(/^description:\s*(.*)$/m, frontmatter)),
  );
  const description = Option.getOrElse(maybeDescription, () => "").replace(/^"(.*)"$/, "$1");
  return `${input.skill}: ${description}\n  Sections: ${sectionsOf(input.skill, input.text)
    .map((x) => x.label.slice(input.skill.length + " § ".length))
    .join("; ")}`;
};

/**
 * One hash of every synced skill's text: what Classify and Draft read, so an item parked on its last outcome runs again
 * once a skill it may draft on has changed (an install, or another machine's edit pulled).
 */
export const skillsTextShaOf = (skills: ReadonlyArray<{ readonly skill: string; readonly text: string }>): string =>
  shaOf(
    [...skills]
      .sort((a, b) => (a.skill < b.skill ? -1 : a.skill > b.skill ? 1 : 0))
      .map((s) => `${s.skill}\n${s.text}`)
      .join("\n"),
  );

/** One A/B case file as the synced skills hold it: its name in `agentic-collaboration/evals/cases` and its text. */
export interface CaseFile {
  readonly name: string;
  readonly text: string;
}

export interface RefinementFiles {
  /** Every synced skill's sections. */
  readonly sections: () => Effect.fn.Return<ReadonlyArray<SkillSection>, SkillFilesFailure>;
  readonly skillText: (skill: string) => Effect.fn.Return<SkillText, SkillFilesFailure>;
  /** Every synced skill's text. */
  readonly texts: () => Effect.fn.Return<ReadonlyArray<SkillText>, SkillFilesFailure>;
  /** The names of a skill's example files (`examples/*.md`), which name their topics. */
  readonly exampleNames: (skill: string) => Effect.fn.Return<ReadonlyArray<string>, SkillFilesFailure>;
  /** One example file's text. */
  readonly exampleText: (input: { readonly skill: string; readonly name: string }) => Effect.fn.Return<string, SkillFilesFailure>;
  /**
   * Installs a change to the synced skills: each edited skill's new text and each new skill, then the change's history
   * entry in the primary skill (the one its feedback is about, or the one a consolidation restructures), and its example
   * file and A/B case when it has them. skill-sync keeps the later of two edits to a file and drops the other, so an
   * install on a copy that has not pulled another machine's edit would overwrite that edit everywhere: it first waits for
   * this copy to pull each edited skill's latest synced edit. Each edited skill is written only while every one still has
   * the text its new text was built on (`onSha`), checked again just before the writes, which land together: otherwise it
   * fails with `SkillChangedError` and writes none of them. A new skill is written and put on the synced list
   * (`AddToSynced`) before them, so no rule moved into it is ever missing from the synced skills. Once they land, each
   * deleted skill's folder is removed (skill-sync deletes each file everywhere, and the server takes a skill with no file
   * left off the list it shows, its `history.md` first appended to the primary skill's) and each example file is written
   * or deleted. Installing the same change again, after a
   * `SkillChangedError`, adds no second history entry, example, case or skill.
   */
  readonly install: (input: {
    readonly primary: string;
    readonly edited: ReadonlyArray<{ readonly skill: string; readonly onSha: string; readonly newText: string }>;
    readonly created: ReadonlyArray<{ readonly skill: string; readonly text: string }>;
    readonly deleted: ReadonlyArray<{ readonly skill: string; readonly onSha: string }>;
    readonly examples: ReadonlyArray<ExampleWrite>;
    readonly history: string;
    readonly maybeExample: Option.Option<{ readonly name: string; readonly text: string }>;
    readonly maybeEvalCase: Option.Option<{ readonly file: string; readonly json: string }>;
  }) => Effect.fn.Return<Installed, SkillFilesFailure | SkillChangedError>;
  /**
   * Waits until skill-sync's server lists the skill edited at or after `since` (unix ms), which means every machine pulls
   * the installed text, and checks the copy still holds `afterSha`; another machine's later edit that replaced it fails
   * with `SkillChangedError`. Gives the synced list's line for it.
   */
  readonly confirmSynced: (input: {
    readonly skill: string;
    readonly since: number;
    readonly afterSha: string;
  }) => Effect.fn.Return<string, SkillFilesFailure | SkillChangedError>;
}

export interface ISkillFiles extends RefinementFiles {
  readonly caseText: (file: string) => Effect.fn.Return<string, SkillFilesFailure>;
  readonly caseNames: () => Effect.fn.Return<ReadonlyArray<string>, SkillFilesFailure>;
  readonly recordCaseSection: (input: { readonly file: string; readonly section: CaseSection }) => Effect.fn.Return<void, SkillFilesFailure>;
  readonly retireCase: (input: { readonly id: string; readonly retired: Retirement }) => Effect.fn.Return<string, SkillFilesFailure>;
  /** The A/B case files (`agentic-collaboration/evals/cases/*`), by name. */
  readonly cases: () => Effect.fn.Return<ReadonlyArray<CaseFile>, SkillFilesFailure>;
  /** One hash of every synced skill's text (`skillsTextShaOf`). */
  readonly textSha: () => Effect.fn.Return<string, SkillFilesFailure>;
  /** Whether every skill this copy holds has pulled the latest edit the synced list shows for it. */
  readonly syncedUp: () => Effect.fn.Return<boolean, SkillFilesFailure>;
}

export class SkillFiles extends Context.Service<SkillFiles, ISkillFiles>()("SkillFiles") {}

/** The synced list as skill-sync's server holds it, read by the daemon this runs in. */
export type SyncedSkills = () => Promise<ReadonlyArray<ListedSkill>>;

/** A skill's last synced edit: when (unix ms) and on which machine, and the line naming it for an install's record. */
export interface SyncedEdit {
  readonly at: number;
  readonly machine: string;
  readonly line: string;
}

/** A skill's last synced edit in the synced list; none for a skill not on it or with no files yet. Pure. */
export const findSyncedEdit = (skills: ReadonlyArray<ListedSkill>, skill: string): Option.Option<SyncedEdit> =>
  Option.flatMap(
    Array.findFirst(skills, ({ name }) => name === skill),
    ({ files, maybeEdit }) =>
      Option.map(maybeEdit, ({ at, by }) => ({ at, machine: by, line: `${skill}: ${files} files, last edited ${new Date(at).toISOString()} on ${by}` })),
  );
