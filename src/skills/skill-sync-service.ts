/**
 * THE SYNCED SKILLS AS SKILL-SYNC'S SERVICE HOLDS THEM: every read is of the service's own index and content, and an
 * install writes there, each file only on the version it was built on (`ifHash`), so the step that installs needs no
 * skills folder and no particular machine. Every machine's skill-sync daemon then pulls what was installed.
 */
import { OutsideServiceUnavailable } from "@jive-sh/workflow-platform";
import { Effect, Equal, flow, Layer, Option, pipe, Record, Result, Schema } from "effect";
import type { IMachineCache } from "../env";
import { fileJson } from "../json";
import {
  type CaseFile,
  ExampleBasis,
  findSyncedEdit,
  type Installed,
  isSkillName,
  type ISkillFiles,
  type ListedSkill,
  sectionsOf,
  shaOf,
  SkillChangedError,
  SkillFiles,
  SkillFilesError,
  type SkillFilesFailure,
  SkillFilesUnavailable,
  type SkillSection,
  skillsTextShaOf,
  type SkillText,
  UNDELETABLE_SKILLS,
  words,
} from "./skill-text";

/**
 * One request to skill-sync's service, signed in as the machine the caller runs on: `path` is the service's own (`/files`,
 * `/skills`, `/content/<hash>`), and the caller adds the address, the machine's token and its name.
 */
export type SkillSyncServiceRequest = (path: string, init: RequestInit) => Promise<Response>;

/** The parts of skill-sync's wire shapes this module reads and writes (`@jive-sh/skill-sync`'s `wire.ts`). A deleted file has no hash. */
const MaybeHash = Schema.OptionFromNullOr(Schema.String);
const FilesPage = Schema.Struct({ cursor: Schema.Finite, files: Schema.Array(Schema.Struct({ path: Schema.String, hash: MaybeHash })) });
const SkillsList = Schema.Struct({
  skills: Schema.Array(
    Schema.Struct({
      name: Schema.String,
      files: Schema.Finite,
      editedAt: Schema.OptionFromNullOr(Schema.Finite),
      editedBy: Schema.OptionFromNullOr(Schema.String),
    }),
  ),
});
const Refused = Schema.Struct({ currentHash: MaybeHash });
const encodeFileUpdate = Schema.encodeSync(
  Schema.fromJsonString(
    Schema.Struct({
      path: Schema.String,
      editedAt: Schema.Finite,
      hash: MaybeHash,
      /** The text in base64. */
      content: Schema.OptionFromNullOr(Schema.String),
      ifHash: MaybeHash,
    }),
  ),
);

/**
 * What this machine keeps of the service, so a read asks only for what changed: the index as of its cursor, and each
 * file's content under its hash. Content is addressed by its hash, so a kept copy that still hashes to it is the service's.
 */
const KEPT_INDEX = "skill-sync-service/index.json";
const keptContent = (hash: string) => `skill-sync-service/content/${hash}`;
const SHA256 = /^[a-f0-9]{64}$/;
const decodeKeptIndex = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Struct({ cursor: Schema.Finite, files: Schema.Record(Schema.String, Schema.String) })),
);
interface IndexAt {
  readonly cursor: number;
  readonly files: ReadonlyMap<string, string>;
}
const NOTHING_READ: IndexAt = { cursor: 0, files: new Map() };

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
/** Files read from the service at once. */
const READS_AT_ONCE = 8;
/** How often a history entry is appended again when another write to that file lands in between. */
const HISTORY_TRIES = 3;

const failure = (what: string) => (cause: unknown) => new SkillFilesError({ reason: `${what}: ${cause instanceof Error ? cause.message : String(cause)}` });

const unavailable = (reason: string) =>
  new SkillFilesUnavailable({ reason, cause: new OutsideServiceUnavailable({ service: "skill-sync", reason, retryAt: Option.none() }) });
const transport = (what: string) => (cause: unknown) => unavailable(failure(what)(cause).reason);
const httpFailure = (what: string, status: number): SkillFilesFailure => {
  const reason = `${what}: skill-sync's service answered HTTP ${status}`;
  return status === 408 || status === 429 || status >= 500 ? unavailable(reason) : new SkillFilesError({ reason });
};

type Install = Parameters<ISkillFiles["install"]>[0];
type FileIndex = ReadonlyMap<string, string>;
/** One file's new text, or its deletion where there is none, on the version `maybeIfHash` names: no file, where there is none. */
export interface FileWrite {
  readonly path: string;
  readonly maybeText: Option.Option<string>;
  readonly maybeIfHash: Option.Option<string>;
}

const skillFile = (skill: string) => `${skill}/SKILL.md`;
const exampleFile = (e: { readonly skill: string; readonly name: string }) => `${e.skill}/examples/${e.name}`;
const changed = (skill: string) => new SkillChangedError({ skill, reason: `skill ${skill} changed while the change was being made on it` });
const findHash = (index: FileIndex, path: string): Option.Option<string> => Option.fromUndefinedOr(index.get(path));
const namesUnder = (index: FileIndex, prefix: string) =>
  [...index.keys()]
    .filter((p) => p.startsWith(prefix) && !p.slice(prefix.length).includes("/"))
    .map((p) => p.slice(prefix.length))
    .sort();

/** The same file operations run against the service's index and the tests' isolated skills folder. */
export abstract class IndexedSkillFiles implements ISkillFiles {
  protected abstract index(): Effect.fn.Return<FileIndex, SkillFilesFailure>;
  protected abstract listed(): Effect.fn.Return<ReadonlyArray<ListedSkill>, SkillFilesFailure>;
  protected abstract content(path: string, hash: string): Effect.fn.Return<string, SkillFilesFailure>;
  protected abstract put(input: FileWrite): Effect.fn.Return<boolean, SkillFilesFailure>;
  protected abstract addSkill(skill: string): Effect.fn.Return<void, SkillFilesFailure>;
  abstract syncedUp(): ReturnType<ISkillFiles["syncedUp"]>;
  abstract confirmSynced(input: Parameters<ISkillFiles["confirmSynced"]>[0]): ReturnType<ISkillFiles["confirmSynced"]>;

  /** The skill's text, read through an index already fetched; refused for a skill not on the synced list. */
  protected *textOf(input: {
    readonly skill: string;
    readonly index: FileIndex;
    readonly synced: ReadonlyArray<ListedSkill>;
  }): Effect.fn.Return<SkillText, SkillFilesFailure> {
    const isSynced = input.synced.some((s) => s.name === input.skill);
    const hash = yield* Effect.fromOption(
      Option.filter(findHash(input.index, skillFile(input.skill)), () => isSynced),
      () => new SkillFilesError({ reason: `there is no synced skill ${input.skill}` }),
    );
    const text = yield* this.content(skillFile(input.skill), hash);
    return { skill: input.skill, text, sha: shaOf(text) };
  }

  *texts(): Effect.fn.Return<ReadonlyArray<SkillText>, SkillFilesFailure> {
    const index = yield* this.index();
    const synced = (yield* this.listed()).filter((s) => index.has(skillFile(s.name))).sort((a, b) => a.name.localeCompare(b.name));
    return yield* Effect.forEach(synced, ({ name }) => Effect.gen(() => this.textOf({ skill: name, index, synced })), { concurrency: READS_AT_ONCE });
  }

  *sections(): Effect.fn.Return<ReadonlyArray<SkillSection>, SkillFilesFailure> {
    return (yield* this.texts()).flatMap(({ skill, text }) => sectionsOf(skill, text));
  }

  *textSha(): Effect.fn.Return<string, SkillFilesFailure> {
    return skillsTextShaOf(yield* this.texts());
  }

  *skillText(skill: string): Effect.fn.Return<SkillText, SkillFilesFailure> {
    return yield* this.textOf({ skill, index: yield* this.index(), synced: yield* this.listed() });
  }

  *exampleNames(skill: string): Effect.fn.Return<ReadonlyArray<string>, SkillFilesFailure> {
    return namesUnder(yield* this.index(), `${skill}/examples/`).filter((name) => name.endsWith(".md"));
  }

  *exampleText(input: Parameters<ISkillFiles["exampleText"]>[0]): Effect.fn.Return<string, SkillFilesFailure> {
    const path = exampleFile(input);
    const hash = yield* Effect.fromOption(findHash(yield* this.index(), path), () => new SkillFilesError({ reason: `example ${path} could not be read` }));
    return yield* this.content(path, hash);
  }

  /** An active case file's path and hash; refused for a name that leaves the cases' folder. */
  private *activeCase(file: string): Effect.fn.Return<{ readonly path: string; readonly hash: string }, SkillFilesFailure> {
    const path = CASES + file;
    const isCaseName = !file.includes("/") && file.endsWith(".json");
    const hash = yield* Effect.fromOption(
      Option.filter(findHash(yield* this.index(), path), () => isCaseName),
      () => new SkillFilesError({ reason: `no such case file ${file}` }),
    );
    return { path, hash };
  }

  *caseText(file: string): Effect.fn.Return<string, SkillFilesFailure> {
    const { path, hash } = yield* this.activeCase(file);
    return yield* this.content(path, hash);
  }

  *caseNames(): Effect.fn.Return<ReadonlyArray<string>, SkillFilesFailure> {
    const index = yield* this.index();
    return [...new Set([...namesUnder(index, CASES), ...namesUnder(index, RETIRED)])];
  }

  /** The text of a file the index holds. */
  private *held(index: FileIndex, path: string): Effect.fn.Return<string, SkillFilesFailure> {
    const hash = yield* Effect.fromOption(findHash(index, path), () => new SkillFilesError({ reason: `${path} could not be read` }));
    return yield* this.content(path, hash);
  }

  *cases(): Effect.fn.Return<ReadonlyArray<CaseFile>, SkillFilesFailure> {
    const index = yield* this.index();
    return yield* Effect.forEach(
      namesUnder(index, CASES),
      (name) =>
        Effect.map(
          Effect.gen(() => this.held(index, CASES + name)),
          (text) => ({ name, text }),
        ),
      { concurrency: READS_AT_ONCE },
    );
  }

  *recordCaseSection({ file, section }: Parameters<ISkillFiles["recordCaseSection"]>[0]): Effect.fn.Return<void, SkillFilesFailure> {
    const { path, hash } = yield* this.activeCase(file);
    const data = yield* Effect.mapError(decodeCase(yield* this.content(path, hash)), failure(file));
    const text = fileJson({ ...data, section });
    if (shaOf(text) !== hash && !(yield* this.put({ path, maybeText: Option.some(text), maybeIfHash: Option.some(hash) }))) {
      return yield* Effect.fail(new SkillFilesError({ reason: `case ${file} changed while its section was recorded` }));
    }
  }

  *retireCase({ id, retired }: Parameters<ISkillFiles["retireCase"]>[0]): Effect.fn.Return<string, SkillFilesFailure> {
    const index = yield* this.index();
    // Copy first. A retry can find both copies or only the archive after a lost response.
    for (const folder of [CASES, RETIRED]) {
      for (const file of namesUnder(index, folder).filter((name) => name.endsWith(".json"))) {
        const path = folder + file;
        const text = yield* this.held(index, path);
        const data = yield* Effect.mapError(decodeCase(text), failure(file));
        if (data.id !== id) continue;
        const archive = RETIRED + file;
        const saved = yield* index.has(archive)
          ? this.isRetiredAs({ data, prior: path === archive ? text : yield* this.held(index, archive), retired, file })
          : this.put({ path: archive, maybeText: Option.some(retiredText({ data, retired })), maybeIfHash: Option.none() });
        if (!saved) {
          return yield* Effect.fail(new SkillFilesError({ reason: `a different retired case already holds ${file}` }));
        }
        if (folder === RETIRED) return file;
        if (!(yield* this.put({ path, maybeText: Option.none(), maybeIfHash: findHash(index, path) }))) {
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
    readonly retired: Parameters<ISkillFiles["retireCase"]>[0]["retired"];
    readonly file: string;
  }): Effect.fn.Return<boolean, SkillFilesFailure> {
    const { data, retired, file } = input;
    const prior = yield* Effect.mapError(decodeCase(input.prior), failure(file));
    const { retired: maybeRetired } = yield* Effect.mapError(decodeRetirement(prior), failure(file));
    const at = Option.match(maybeRetired, { onNone: () => retired.at, onSome: (first) => first.at });
    return Equal.equals(prior, { ...data, retired: { ...retired, at } });
  }

  private *appendHistory(input: { readonly path: string; readonly entries: ReadonlyArray<string> }): Effect.fn.Return<void, SkillFilesFailure> {
    for (let tries = 0; tries < HISTORY_TRIES; tries++) {
      const maybeHeld = findHash(yield* this.index(), input.path);
      const before = Option.isSome(maybeHeld) ? yield* this.content(input.path, maybeHeld.value) : "";
      let text = before;
      for (const entry of input.entries) if (!text.includes(entry)) text += `\n${entry}\n`;
      if (text === before || (yield* this.put({ path: input.path, maybeText: Option.some(text), maybeIfHash: maybeHeld }))) return;
    }
    return yield* Effect.fail(new SkillFilesError({ reason: `${input.path} kept changing while its history entry was added` }));
  }

  *install(input: Install): Effect.fn.Return<Installed, SkillFilesFailure | SkillChangedError> {
    const index = yield* this.index();
    const synced = new Set((yield* this.listed()).map((s) => s.name));
    const existing = (skill: string) => synced.has(skill) && index.has(skillFile(skill));
    const created = new Set(input.created.map((c) => c.skill));
    const deleted = new Set(input.deleted.map((d) => d.skill));
    const touched = [...input.edited, ...input.created, ...input.deleted].map((s) => s.skill);
    const historyFile = `${input.primary}/history.md`;
    const entry = input.history.trim();
    const history = [entry];
    const refused = (reason: string) => Effect.fail(new SkillFilesError({ reason }));

    if (touched.length !== new Set(touched).size) return yield* refused("a skill may only be edited, created or deleted once");
    for (const skill of [input.primary, ...touched, ...input.examples.map((e) => e.skill)]) {
      if (!isSkillName(skill)) return yield* refused(`${skill} is no skill name`);
    }
    for (const skill of [input.primary, ...input.examples.map((e) => e.skill)]) {
      if (deleted.has(skill) || (!existing(skill) && !created.has(skill))) return yield* refused(`there is no synced skill ${skill} to write to`);
    }
    for (const e of [...input.examples, ...Option.toArray(input.maybeExample)]) {
      if (!/^[a-z0-9][a-z0-9-]*\.md$/.test(e.name)) return yield* refused(`${e.name} is no example file name`);
    }
    for (const { file } of Option.toArray(input.maybeEvalCase)) {
      if (!/^case-\d+\.json$/.test(file)) return yield* refused(`${file} is no A/B case file name`);
      if (index.has(RETIRED + file)) return yield* refused(`A/B case ${file} is retired`);
    }
    const own = [
      ...Option.toArray(input.maybeExample).map(({ name, text }) => ({ path: exampleFile({ skill: input.primary, name }), text, what: `example ${name}` })),
      ...Option.toArray(input.maybeEvalCase).map(({ file, json }) => ({ path: CASES + file, text: json, what: `A/B case ${file}` })),
    ];
    const examples = input.examples.map((e) => ({ ...e, path: exampleFile(e), maybeSha: Option.map(e.text, shaOf) }));
    for (const { path, basis, maybeSha } of examples) {
      const maybeCurrent = findHash(index, path);
      const isUnchanged = ExampleBasis.$match(basis, {
        Unchecked: () => true,
        NoFile: () => Option.isNone(maybeCurrent),
        Text: ({ sha }) => Option.contains(maybeCurrent, sha),
      });
      if (!isUnchanged && !Equal.equals(maybeCurrent, maybeSha)) return yield* refused(`example ${path} changed after the winner was chosen`);
    }
    const paths = [...own, ...examples].map((file) => file.path);
    if (paths.length !== new Set(paths).size) return yield* refused("a file may only be written once per install");
    for (const file of own) {
      if (Option.exists(findHash(index, file.path), (held) => held !== shaOf(file.text))) return yield* refused(`${file.what} already exists`);
    }
    const inSkill = (skill: string) => [...index.keys()].filter((path) => path.startsWith(`${skill}/`));
    for (const c of input.created) {
      const isTaken = Option.match(findHash(index, skillFile(c.skill)), {
        onNone: () => inSkill(c.skill).length > 0,
        onSome: (held) => held !== shaOf(c.text),
      });
      if (isTaken) return yield* refused(`skill ${c.skill} already exists`);
    }

    // Check every source before the first write. Content is addressed by hash, so the original word counts survive a retry.
    const before = new Map<string, number>();
    const wordsBefore = (skill: string) => Option.getOrThrow(Option.fromUndefinedOr(before.get(skill)));
    const edits = new Map(input.edited.map((e) => [e.skill, shaOf(e.newText)]));
    for (const e of [...input.edited, ...input.deleted]) {
      if (deleted.has(e.skill) && UNDELETABLE_SKILLS.has(e.skill)) return yield* refused(`no change may delete ${e.skill}`);
      const path = skillFile(e.skill);
      const maybeHeld = findHash(index, path);
      if (deleted.has(e.skill) && Option.isNone(maybeHeld) && inSkill(e.skill).length === 0) {
        // Its files are gone already: only an earlier try of this same change, which left its history entry, may have deleted them.
        const isRecorded = index.has(historyFile) && entry !== "" && (yield* this.held(index, historyFile)).includes(entry);
        if (!isRecorded) return yield* Effect.fail(changed(e.skill));
      } else {
        if (!existing(e.skill)) return yield* refused(`there is no synced skill ${e.skill}`);
        const isWritten = Option.exists(Option.fromUndefinedOr(edits.get(e.skill)), (sha) => Option.contains(maybeHeld, sha));
        if (!Option.contains(maybeHeld, e.onSha) && !isWritten) return yield* Effect.fail(changed(e.skill));
      }
      if (!SHA256.test(e.onSha)) return yield* Effect.fail(changed(e.skill));
      before.set(e.skill, words(yield* this.content(path, e.onSha)));
    }
    for (const { skill } of input.deleted) {
      const path = `${skill}/history.md`;
      if (index.has(path)) history.push(`## History of the deleted skill ${skill}\n\n${(yield* this.held(index, path)).trim()}`);
    }

    // Publish new homes before removing rules from the old ones. Registration can fail after the file has landed.
    for (const { skill, text } of input.created) {
      const path = skillFile(skill);
      if (!index.has(path) && !(yield* this.put({ path, maybeText: Option.some(text), maybeIfHash: Option.none() })))
        return yield* refused(`skill ${skill} already exists`);
      if (!synced.has(skill)) yield* this.addSkill(skill);
    }
    const isSameAs = (current: FileIndex) => (path: string) => Equal.equals(findHash(current, path), findHash(index, path));
    if (input.created.length > 0) {
      const current = yield* this.index();
      for (const { skill } of [...input.edited, ...input.deleted]) {
        if (!isSameAs(current)(skillFile(skill))) return yield* Effect.fail(changed(skill));
      }
      for (const c of input.created) if (!Option.contains(findHash(current, skillFile(c.skill)), shaOf(c.text))) return yield* Effect.fail(changed(c.skill));
    }
    for (const e of input.edited) {
      const path = skillFile(e.skill);
      const isWritten = Option.contains(findHash(index, path), shaOf(e.newText));
      if (!isWritten && !(yield* this.put({ path, maybeText: Option.some(e.newText), maybeIfHash: Option.some(e.onSha) })))
        return yield* Effect.fail(changed(e.skill));
    }
    yield* this.appendHistory({ path: historyFile, entries: history });
    for (const file of own) {
      if (!index.has(file.path) && !(yield* this.put({ path: file.path, maybeText: Option.some(file.text), maybeIfHash: Option.none() })))
        return yield* refused(`${file.what} already exists`);
    }
    for (const { skill, path, text, maybeSha } of examples) {
      const maybeIfHash = findHash(index, path);
      if (Equal.equals(maybeIfHash, maybeSha)) continue;
      if (!(yield* this.put({ path, maybeText: text, maybeIfHash }))) return yield* Effect.fail(changed(skill));
    }
    for (const { skill, onSha } of input.deleted) {
      const main = skillFile(skill);
      if (!index.has(main)) continue;
      // Keep SKILL.md until last. A partial deletion still has a version to check, and the copied history is already safe.
      const current = yield* this.index();
      if (!Option.contains(findHash(current, main), onSha)) return yield* Effect.fail(changed(skill));
      for (const path of current.keys()) {
        if (path.startsWith(`${skill}/`) && !isSameAs(current)(path)) return yield* Effect.fail(changed(skill));
      }
      for (const path of [...inSkill(skill).filter((p) => p !== main), main]) {
        if (!(yield* this.put({ path, maybeText: Option.none(), maybeIfHash: findHash(index, path) }))) return yield* Effect.fail(changed(skill));
      }
    }
    return {
      skills: [
        ...input.edited.map((e) => ({
          skill: e.skill,
          maybeBeforeSha: Option.some(e.onSha),
          maybeAfterSha: Option.some(shaOf(e.newText)),
          wordsBefore: wordsBefore(e.skill),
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
          maybeBeforeSha: Option.some(d.onSha),
          maybeAfterSha: Option.none(),
          wordsBefore: wordsBefore(d.skill),
          wordsAfter: 0,
          created: false,
        })),
      ],
      files: [...input.edited.map((e) => skillFile(e.skill)), ...input.created.map((c) => skillFile(c.skill)), ...deleted, historyFile, ...paths],
    };
  }
}

type CaseJson = Effect.Success<ReturnType<typeof decodeCase>>;
/** A retired case's file: its own fields as they were, and why it stopped counting. */
const retiredText = ({ data, retired }: { readonly data: CaseJson; readonly retired: Parameters<ISkillFiles["retireCase"]>[0]["retired"] }) =>
  fileJson({ ...data, retired });

class SkillSyncServiceFiles extends IndexedSkillFiles {
  private maybeIndexRead: Option.Option<IndexAt> = Option.none();
  constructor(
    private readonly request: SkillSyncServiceRequest,
    private readonly cache: IMachineCache,
  ) {
    super();
  }

  /** The service's answer to one request, once it is a success. */
  private *answer(what: string, ...request: Parameters<SkillSyncServiceRequest>): Effect.fn.Return<Response, SkillFilesFailure> {
    const response = yield* Effect.tryPromise({ try: () => this.request(...request), catch: transport(what) });
    return response.ok ? response : yield* Effect.fail(httpFailure(what, response.status));
  }

  private *getJson<A>(what: string, path: string, schema: Schema.Codec<A, unknown>): Effect.fn.Return<A, SkillFilesFailure> {
    const response = yield* this.answer(what, path, {});
    return yield* pipe(
      Effect.tryPromise({ try: () => response.json(), catch: transport(what) }),
      Effect.flatMap(flow(Schema.decodeUnknownEffect(schema), Effect.mapError(failure(what)))),
    );
  }

  /**
   * Every file the service holds now, by path, with its content's hash: deleted files are left out. Only the changes after
   * the index this machine last read are asked for; every change gets a new cursor and a deletion is one too, so applying
   * them gives what reading from the start would.
   */
  protected *index(): Effect.fn.Return<ReadonlyMap<string, string>, SkillFilesFailure> {
    const known = Option.isSome(this.maybeIndexRead) ? this.maybeIndexRead.value : yield* this.keptIndex();
    // A copy, so an index a caller already holds stays the one it read.
    const files = new Map(known.files);
    let since = known.cursor;
    for (;;) {
      const page = yield* this.getJson("the synced files could not be listed", `/files?since=${since}`, FilesPage);
      // The service decides a page's size, so only an empty page is the end.
      if (page.files.length === 0) break;
      for (const file of page.files) {
        if (Option.isSome(file.hash)) files.set(file.path, file.hash.value);
        else files.delete(file.path);
      }
      since = page.cursor;
    }
    this.maybeIndexRead = Option.some({ cursor: since, files });
    if (since !== known.cursor) yield* this.cache.write({ key: KEPT_INDEX, text: JSON.stringify({ cursor: since, files: Object.fromEntries(files) }) });
    return files;
  }

  /** The index as this machine last read it; none when it has none or its copy can't be read, so it is read from the start. */
  private *keptIndex(): Effect.fn.Return<IndexAt> {
    const maybeText = yield* this.cache.read(KEPT_INDEX);
    if (Option.isNone(maybeText)) return NOTHING_READ;
    const decoded = yield* Effect.result(decodeKeptIndex(maybeText.value));
    return Result.isSuccess(decoded) ? { cursor: decoded.success.cursor, files: new Map(Object.entries(decoded.success.files)) } : NOTHING_READ;
  }

  protected *listed(): Effect.fn.Return<ReadonlyArray<ListedSkill>, SkillFilesFailure> {
    const { skills } = yield* this.getJson("the synced list could not be read", "/skills", SkillsList);
    return skills.map(({ name, files, editedAt, editedBy }) => ({ name, files, maybeEdit: Option.all({ at: editedAt, by: editedBy }) }));
  }

  /** The content held under `hash`, downloaded only when this machine has no copy that still hashes to it. */
  protected *content(path: string, hash: string): Effect.fn.Return<string, SkillFilesFailure> {
    const keepable = SHA256.test(hash);
    if (keepable) {
      const maybeKept = yield* this.cache.read(keptContent(hash));
      if (Option.isSome(maybeKept) && shaOf(maybeKept.value) === hash) return maybeKept.value;
    }
    const what = `${path} could not be read`;
    const response = yield* this.answer(what, `/content/${hash}`, {});
    const text = yield* Effect.tryPromise({ try: () => response.text(), catch: transport(what) });
    // A file whose bytes aren't text (its hash is over the bytes) is never kept, so it is downloaded each time as before.
    if (keepable && shaOf(text) === hash) yield* this.cache.write({ key: keptContent(hash), text });
    return text;
  }

  /** Writes one file only while the service holds the version `maybeIfHash` names; false when it holds anything else, which the caller decides about. */
  protected *put({ path, maybeText, maybeIfHash }: FileWrite): Effect.fn.Return<boolean, SkillFilesFailure> {
    const maybeHash = Option.map(maybeText, shaOf);
    const maybeContent = Option.map(maybeText, (text) => Buffer.from(text).toString("base64"));
    const what = `${path} could not be written`;
    const body = encodeFileUpdate({ path, editedAt: Date.now(), hash: maybeHash, content: maybeContent, ifHash: maybeIfHash });
    const response = yield* Effect.tryPromise({
      try: () => this.request("/files", { method: "PUT", headers: { "content-type": "application/json" }, body }),
      catch: transport(what),
    });
    if (response.status === 409) {
      const refused = yield* pipe(
        Effect.tryPromise(() => response.json()),
        Effect.flatMap(Schema.decodeUnknownEffect(Refused)),
        Effect.mapError(failure(what)),
      );
      return Equal.equals(refused.currentHash, maybeHash);
    }
    if (!response.ok) return yield* Effect.fail(httpFailure(what, response.status));
    return true;
  }

  protected *addSkill(skill: string): Effect.fn.Return<void, SkillFilesFailure> {
    yield* this.answer(`skill ${skill} could not be put on the synced list`, `/skills/${encodeURIComponent(skill)}`, { method: "PUT" });
  }

  /** The service is where the change landed, so it is synced once written: this only checks no later edit replaced it. */
  *confirmSynced(input: {
    readonly skill: string;
    readonly since: number;
    readonly afterSha: string;
  }): Effect.fn.Return<string, SkillFilesFailure | SkillChangedError> {
    const synced = yield* this.listed();
    const edit = yield* Effect.fromOption(
      Option.filter(findSyncedEdit(synced, input.skill), ({ at }) => Math.floor(at / 1000) >= Math.floor(input.since / 1000)),
      () => new SkillFilesError({ reason: `the synced list doesn't show ${input.skill} edited after the install at ${new Date(input.since).toISOString()}` }),
    );
    const now = yield* this.textOf({ skill: input.skill, index: yield* this.index(), synced });
    if (now.sha !== input.afterSha)
      return yield* Effect.fail(
        new SkillChangedError({
          skill: input.skill,
          reason: `skill ${input.skill} no longer holds the installed text: an edit from ${edit.machine} replaced it`,
        }),
      );
    return edit.line;
  }

  *syncedUp(): Effect.fn.Return<boolean, SkillFilesFailure> {
    return true;
  }
}

/** `cache` is the machine's own (`IRefinementMachine.cache`): what is kept there may be deleted at any time. */
export const SkillSyncServiceFilesLive = (input: { readonly request: SkillSyncServiceRequest; readonly cache: IMachineCache }) =>
  Layer.succeed(SkillFiles, new SkillSyncServiceFiles(input.request, input.cache));
