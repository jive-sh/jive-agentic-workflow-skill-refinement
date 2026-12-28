/**
 * THE SYNCED SKILLS AS THE SKILLS REPOSITORY HOLDS THEM: every read is of the one commit the step run read
 * (`ISkillsRepository.tree`), and every write is one commit: Install's on that commit, and a case's section or retirement
 * on the head, while the files it writes hold what the run read. So the step that installs needs no skills folder and no
 * particular machine, and no write replaces an edit committed since it read. Every machine's skill-sync daemon then pulls
 * what was committed.
 */
import { MAX_FEEDBACK_ID, Resources } from "@jive-sh/workflow-platform";
import { Effect, Equal, Layer, Option, Record, Schema } from "effect";
import { FetchHttpClient, HttpClient } from "effect/http";
import { RefinementMachine } from "../env";
import { fileJson } from "../json";
import {
  type CaseFile,
  ExampleBasis,
  type Installed,
  isSkillName,
  type ISkillFiles,
  sectionsOf,
  shaOf,
  SkillChangedError,
  SkillFiles,
  SkillFilesError,
  type SkillFilesFailure,
  type SkillSection,
  skillsTextShaOf,
  type SkillText,
  UNDELETABLE_SKILLS,
  words,
} from "./skill-text";
import { type FileChange, type ISkillsRepository, SkillsRepository } from "./skills-repository";

/** Where the A/B cases are, in the synced skills. */
const CASES = "agentic-collaboration/evals/cases/";
const RETIRED = "agentic-collaboration/evals/retired/";
const decodeFields = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.StructWithRest(Schema.Struct({ id: Schema.String }), [Schema.Record(Schema.String, Schema.Unknown)])),
);
/** When a case was retired, where it was. */
const decodeRetirement = Schema.decodeUnknownEffect(Schema.Struct({ retired: Schema.OptionFromOptionalKey(Schema.Struct({ at: Schema.String })) }));
/** A case file as it is written back: every field kept as the file has it, its id and then its retirement first. */
const decodeCase = (text: string) =>
  Effect.gen(function* () {
    const fields = yield* decodeFields(text);
    yield* decodeRetirement(fields);
    return { ...Record.filter(fields, (_, name) => name === "id" || name === "retired"), ...fields };
  });
type CaseJson = Effect.Success<ReturnType<typeof decodeCase>>;
type Retired = Parameters<ISkillFiles["retireCase"]>[0]["retired"];
/** A retired case's file: its own fields as they were, and why it stopped counting. */
const retiredText = ({ data, retired }: { readonly data: CaseJson; readonly retired: Retired }) => fileJson({ ...data, retired });

const failure = (what: string) => (cause: unknown) => new SkillFilesError({ reason: `${what}: ${cause instanceof Error ? cause.message : String(cause)}` });

type Install = Parameters<ISkillFiles["install"]>[0];
type Files = ReadonlyMap<string, string>;

const skillFile = (skill: string) => `${skill}/SKILL.md`;
/** Where an install keeps a feedback item's history entry: a file of its own in the skill's `history/`, by the item's id. */
export const historyEntryFile = ({ skill, item }: { readonly skill: string; readonly item: string }) => `${skill}/history/${item}.md`;
/** A feedback item's id as skill-sync's intake names it, which the organization takes: letters, digits and hyphens. */
const isFeedbackItemName = (item: string) => item.length <= MAX_FEEDBACK_ID && /^[0-9A-Za-z][0-9A-Za-z-]*$/.test(item);
const exampleFile = (e: { readonly skill: string; readonly name: string }) => `${e.skill}/examples/${e.name}`;
const changed = (skill: string) => new SkillChangedError({ skill, reason: `skill ${skill} changed while the change was being made on it` });
const findText = (files: Files, path: string): Option.Option<string> => Option.fromUndefinedOr(files.get(path));
const findSha = (files: Files, path: string): Option.Option<string> => Option.map(findText(files, path), shaOf);
const namesUnder = (files: Files, prefix: string) =>
  [...files.keys()]
    .filter((p) => p.startsWith(prefix) && !p.slice(prefix.length).includes("/"))
    .map((p) => p.slice(prefix.length))
    .sort();
/** The synced skills: each top-level folder holding a `SKILL.md`. */
const skillsIn = (files: Files): ReadonlyArray<string> =>
  [...files.keys()]
    .filter((path) => path.split("/").length === 2 && path.endsWith("/SKILL.md"))
    .map((path) => path.slice(0, -"/SKILL.md".length))
    .sort();
/** How many files a skill's folder holds. */
const filesOfSkill = (files: Files, skill: string) => [...files.keys()].filter((path) => path.startsWith(`${skill}/`)).length;

export class RepositorySkillFiles implements ISkillFiles {
  constructor(private readonly repository: ISkillsRepository) {}

  /** The text of a file of the tree; refused for one it doesn't hold. */
  private *held(files: Files, path: string, what: string = `${path} could not be read`): Effect.fn.Return<string, SkillFilesError> {
    return yield* Effect.fromOption(findText(files, path), () => new SkillFilesError({ reason: what }));
  }

  private *textOf(files: Files, skill: string): Effect.fn.Return<SkillText, SkillFilesError> {
    const text = yield* this.held(files, skillFile(skill), `there is no synced skill ${skill}`);
    return { skill, text, sha: shaOf(text) };
  }

  *texts(): Effect.fn.Return<ReadonlyArray<SkillText>, SkillFilesFailure> {
    const { files } = yield* this.repository.tree();
    return yield* Effect.forEach(skillsIn(files), (skill) => Effect.gen(() => this.textOf(files, skill)));
  }

  *sections(): Effect.fn.Return<ReadonlyArray<SkillSection>, SkillFilesFailure> {
    return (yield* this.texts()).flatMap(({ skill, text }) => sectionsOf(skill, text));
  }

  *textSha(): Effect.fn.Return<string, SkillFilesFailure> {
    return skillsTextShaOf(yield* this.texts());
  }

  *skillText(skill: string): Effect.fn.Return<SkillText, SkillFilesFailure> {
    return yield* this.textOf((yield* this.repository.tree()).files, skill);
  }

  *exampleNames(skill: string): Effect.fn.Return<ReadonlyArray<string>, SkillFilesFailure> {
    return namesUnder((yield* this.repository.tree()).files, `${skill}/examples/`).filter((name) => name.endsWith(".md"));
  }

  *exampleText(input: Parameters<ISkillFiles["exampleText"]>[0]): Effect.fn.Return<string, SkillFilesFailure> {
    const path = exampleFile(input);
    return yield* this.held((yield* this.repository.tree()).files, path, `example ${path} could not be read`);
  }

  /** An active case file's path and text; refused for a name that leaves the cases' folder. */
  private *activeCase(files: Files, file: string): Effect.fn.Return<{ readonly path: string; readonly text: string }, SkillFilesError> {
    const path = CASES + file;
    const isCaseName = !file.includes("/") && file.endsWith(".json");
    const text = yield* Effect.fromOption(
      Option.filter(findText(files, path), () => isCaseName),
      () => new SkillFilesError({ reason: `no such case file ${file}` }),
    );
    return { path, text };
  }

  *caseText(file: string): Effect.fn.Return<string, SkillFilesFailure> {
    return (yield* this.activeCase((yield* this.repository.tree()).files, file)).text;
  }

  *caseNames(): Effect.fn.Return<ReadonlyArray<string>, SkillFilesFailure> {
    const { files } = yield* this.repository.tree();
    return [...new Set([...namesUnder(files, CASES), ...namesUnder(files, RETIRED)])];
  }

  *cases(): Effect.fn.Return<ReadonlyArray<CaseFile>, SkillFilesFailure> {
    const { files } = yield* this.repository.tree();
    return yield* Effect.forEach(namesUnder(files, CASES), (name) =>
      Effect.map(
        Effect.gen(() => this.held(files, CASES + name)),
        (text) => ({ name, text }),
      ),
    );
  }

  *recordCaseSection({ file, section }: Parameters<ISkillFiles["recordCaseSection"]>[0]): Effect.fn.Return<void, SkillFilesFailure> {
    const tree = yield* this.repository.tree();
    const { path, text: before } = yield* this.activeCase(tree.files, file);
    const data = yield* Effect.mapError(decodeCase(before), failure(file));
    const text = fileJson({ ...data, section });
    if (text === before) return;
    const changes = [{ path, maybeText: Option.some(text) }];
    if (!(yield* this.repository.commitIfFilesUnchanged({ on: tree, title: `Record the section of A/B case ${file}`, changes }))) {
      return yield* Effect.fail(new SkillFilesError({ reason: `case ${file} changed while its section was recorded` }));
    }
  }

  *retireCase({ id, retired }: Parameters<ISkillFiles["retireCase"]>[0]): Effect.fn.Return<string, SkillFilesFailure> {
    const tree = yield* this.repository.tree();
    for (const folder of [CASES, RETIRED]) {
      for (const file of namesUnder(tree.files, folder).filter((name) => name.endsWith(".json"))) {
        const path = folder + file;
        const text = yield* this.held(tree.files, path);
        const data = yield* Effect.mapError(decodeCase(text), failure(file));
        if (data.id !== id) continue;
        if (folder === RETIRED) return file;
        const archive = RETIRED + file;
        const maybeArchived = findText(tree.files, archive);
        if (Option.isSome(maybeArchived) && !(yield* this.isRetiredAs({ data, prior: maybeArchived.value, retired, file }))) {
          return yield* Effect.fail(new SkillFilesError({ reason: `a different retired case already holds ${file}` }));
        }
        // The archive and the deletion land together, so the case is never in both folders or in neither.
        const changes: ReadonlyArray<FileChange> = [
          ...(Option.isSome(maybeArchived) ? [] : [{ path: archive, maybeText: Option.some(retiredText({ data, retired })) }]),
          { path, maybeText: Option.none() },
        ];
        if (!(yield* this.repository.commitIfFilesUnchanged({ on: tree, title: `Retire A/B case ${file}`, changes }))) {
          return yield* Effect.fail(new SkillFilesError({ reason: `case ${file} changed while it was being retired` }));
        }
        return file;
      }
    }
    return yield* Effect.fail(new SkillFilesError({ reason: `no case file holds ${id}` }));
  }

  /**
   * Whether the retired case `prior` is `data` retired as asked. A resumed workflow may supply a fresh time, so every field is
   * compared but that one.
   */
  private *isRetiredAs(input: {
    readonly data: CaseJson;
    readonly prior: string;
    readonly retired: Retired;
    readonly file: string;
  }): Effect.fn.Return<boolean, SkillFilesFailure> {
    const { data, retired, file } = input;
    const prior = yield* Effect.mapError(decodeCase(input.prior), failure(file));
    const { retired: maybeRetired } = yield* Effect.mapError(decodeRetirement(prior), failure(file));
    const at = Option.match(maybeRetired, { onNone: () => retired.at, onSome: (first) => first.at });
    return Equal.equals(prior, { ...data, retired: { ...retired, at } });
  }

  *install(input: Install): Effect.fn.Return<Installed, SkillFilesFailure | SkillChangedError> {
    const tree = yield* this.repository.tree();
    const index = tree.files;
    const synced = new Set(skillsIn(index));
    const created = new Set(input.created.map((c) => c.skill));
    const deleted = new Set(input.deleted.map((d) => d.skill));
    const touched = [...input.edited, ...input.created, ...input.deleted].map((s) => s.skill);
    const { item } = input.history;
    const entry = input.history.entry.trim();
    const entryFile = historyEntryFile({ skill: input.primary, item });
    const refused = (reason: string) => Effect.fail(new SkillFilesError({ reason }));
    const inSkill = (skill: string) => [...index.keys()].filter((path) => path.startsWith(`${skill}/`));

    if (!isFeedbackItemName(item)) return yield* refused(`${item} is no feedback item name`);
    if (touched.length !== new Set(touched).size) return yield* refused("a skill may only be edited, created or deleted once");
    for (const skill of [input.primary, ...touched, ...input.examples.map((e) => e.skill)]) {
      if (!isSkillName(skill)) return yield* refused(`${skill} is no skill name`);
    }
    for (const skill of [input.primary, ...input.examples.map((e) => e.skill)]) {
      if (deleted.has(skill) || (!synced.has(skill) && !created.has(skill))) return yield* refused(`there is no synced skill ${skill} to write to`);
    }
    for (const e of [...input.examples, ...Option.toArray(input.maybeExample)]) {
      if (!/^[a-z0-9][a-z0-9-]*\.md$/.test(e.name)) return yield* refused(`${e.name} is no example file name`);
    }
    for (const { file } of Option.toArray(input.maybeEvalCase)) {
      if (!/^case-\d+\.json$/.test(file)) return yield* refused(`${file} is no A/B case file name`);
      if (index.has(RETIRED + file)) return yield* refused(`A/B case ${file} is retired`);
    }
    // A deleted skill's history goes to the primary skill's, under the deleted skill's name, in the same commit.
    const carried = input.deleted.flatMap(({ skill }) =>
      inSkill(skill)
        .filter((path) => path === `${skill}/history.md` || path.startsWith(`${skill}/history/`))
        .flatMap((from) =>
          Option.toArray(
            Option.map(findText(index, from), (text) => ({
              path: `${input.primary}/history/${skill}/${from.slice(`${skill}/`.length).replace(/^history\//, "")}`,
              text,
              what: `the history of the deleted skill ${skill}`,
            })),
          ),
        ),
    );
    const own = [
      ...(entry === "" ? [] : [{ path: entryFile, text: `${entry}\n`, what: `the history entry of ${item}` }]),
      ...Option.toArray(input.maybeExample).map(({ name, text }) => ({ path: exampleFile({ skill: input.primary, name }), text, what: `example ${name}` })),
      ...Option.toArray(input.maybeEvalCase).map(({ file, json }) => ({ path: CASES + file, text: json, what: `A/B case ${file}` })),
      ...carried,
    ];
    const examples = input.examples.map((e) => ({ ...e, path: exampleFile(e), maybeSha: Option.map(e.text, shaOf) }));
    for (const { path, basis, maybeSha } of examples) {
      const maybeCurrent = findSha(index, path);
      const isUnchanged = ExampleBasis.$match(basis, {
        Unchecked: () => true,
        NoFile: () => Option.isNone(maybeCurrent),
        Text: ({ sha }) => Option.contains(maybeCurrent, sha),
      });
      if (!isUnchanged && !Equal.equals(maybeCurrent, maybeSha)) return yield* refused(`example ${path} changed after the winner was chosen`);
    }
    const written = [...own, ...examples].map((file) => file.path);
    if (written.length !== new Set(written).size) return yield* refused("a file may only be written once per install");
    // What the record names: a retry after a lost answer finds a deleted skill gone, so what was carried from it is named by the skill.
    const carriedPaths = new Set(carried.map((file) => file.path));
    const paths = written.filter((path) => !carriedPaths.has(path));
    for (const file of own) {
      if (Option.exists(findSha(index, file.path), (held) => held !== shaOf(file.text))) return yield* refused(`${file.what} already exists`);
    }
    for (const c of input.created) {
      const isTaken = Option.match(findSha(index, skillFile(c.skill)), {
        onNone: () => inSkill(c.skill).length > 0,
        onSome: (held) => held !== shaOf(c.text),
      });
      if (isTaken) return yield* refused(`skill ${c.skill} already exists`);
    }

    // Every source checked before the one commit. A skill that holds its new text already is an earlier try's, written.
    const newShas = new Map(input.edited.map((e) => [e.skill, shaOf(e.newText)]));
    for (const e of [...input.edited, ...input.deleted]) {
      if (deleted.has(e.skill) && UNDELETABLE_SKILLS.has(e.skill)) return yield* refused(`no change may delete ${e.skill}`);
      const maybeHeld = findSha(index, skillFile(e.skill));
      if (deleted.has(e.skill) && Option.isNone(maybeHeld) && inSkill(e.skill).length === 0) {
        // Its files are gone already: only an earlier try of this same change, which left its history entry, may have deleted them.
        const isRecorded = entry !== "" && Option.contains(findText(index, entryFile), `${entry}\n`);
        if (!isRecorded) return yield* Effect.fail(changed(e.skill));
      } else {
        if (!synced.has(e.skill)) return yield* refused(`there is no synced skill ${e.skill}`);
        const isWritten = Option.exists(Option.fromUndefinedOr(newShas.get(e.skill)), (sha) => Option.contains(maybeHeld, sha));
        if (!Option.contains(maybeHeld, shaOf(e.onText)) && !isWritten) return yield* Effect.fail(changed(e.skill));
      }
    }

    const writes = new Map<string, Option.Option<string>>();
    const write = (path: string, text: string) => {
      if (!Option.contains(findText(index, path), text)) writes.set(path, Option.some(text));
    };
    for (const { skill, text } of input.created) write(skillFile(skill), text);
    for (const { skill, newText } of input.edited) write(skillFile(skill), newText);
    for (const file of own) write(file.path, file.text);
    for (const { path, text: maybeText } of examples) {
      if (Option.isSome(maybeText)) write(path, maybeText.value);
      else if (index.has(path)) writes.set(path, Option.none());
    }
    for (const { skill } of input.deleted) for (const path of inSkill(skill)) writes.set(path, Option.none());
    const changes = [...writes].map(([path, maybeText]) => ({ path, maybeText }));
    if (!(yield* this.repository.commit({ on: tree, title: `Install a change to ${input.primary}`, changes }))) {
      return yield* Effect.fail(
        new SkillChangedError({ skill: input.primary, reason: `the skills repository changed while the change to ${input.primary} was being made on it` }),
      );
    }
    return {
      skills: [
        ...input.edited.map((e) => ({
          skill: e.skill,
          maybeBeforeSha: Option.some(shaOf(e.onText)),
          maybeAfterSha: Option.some(shaOf(e.newText)),
          wordsBefore: words(e.onText),
          wordsAfter: words(e.newText),
          created: false,
        })),
        ...input.created.map((c) => ({
          skill: c.skill,
          maybeBeforeSha: Option.none(),
          maybeAfterSha: Option.some(shaOf(c.text)),
          wordsBefore: 0,
          wordsAfter: words(c.text),
          created: true,
        })),
        ...input.deleted.map((d) => ({
          skill: d.skill,
          maybeBeforeSha: Option.some(shaOf(d.onText)),
          maybeAfterSha: Option.none(),
          wordsBefore: words(d.onText),
          wordsAfter: 0,
          created: false,
        })),
      ],
      files: [...input.edited.map((e) => skillFile(e.skill)), ...input.created.map((c) => skillFile(c.skill)), ...deleted, ...paths],
    };
  }

  /**
   * Reads the default branch's head again and checks the skill still holds the installed text there: another machine's
   * later commit that replaced it fails with `SkillChangedError`. Gives the line naming the commit it was confirmed at.
   */
  *confirmSynced(input: Parameters<ISkillFiles["confirmSynced"]>[0]): Effect.fn.Return<string, SkillFilesFailure | SkillChangedError> {
    const { files, commit } = yield* this.repository.latest();
    const now = yield* this.textOf(files, input.skill);
    if (now.sha !== input.afterSha) {
      return yield* Effect.fail(
        new SkillChangedError({ skill: input.skill, reason: `skill ${input.skill} no longer holds the installed text: a later commit replaced it` }),
      );
    }
    return `${input.skill}: ${filesOfSkill(files, input.skill)} files, holding the installed text at commit ${commit}`;
  }
}

/**
 * The synced skills for one step run, read through the `skills` resource the run's step declares: its own repository
 * reader, so every read in the run is of one commit. `RefinementMachine` gives the machine's cache of the last tree read.
 */
export const RepositorySkillFilesLive = Layer.effect(
  SkillFiles,
  Effect.gen(function* () {
    const calls = yield* Resources.Resources;
    const http = yield* HttpClient.HttpClient;
    const { cache } = yield* RefinementMachine;
    return new RepositorySkillFiles(new SkillsRepository(calls, http, cache));
  }),
).pipe(Layer.provide(FetchHttpClient.layer));
