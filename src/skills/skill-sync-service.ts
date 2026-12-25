/**
 * THE SYNCED SKILLS AS SKILL-SYNC'S SERVICE HOLDS THEM: every read is of the service's own index and content, and an
 * install writes there, each file only on the version it was built on (`ifHash`), so the step that installs needs no
 * skills folder and no particular machine. Every machine's skill-sync daemon then pulls what was installed.
 */
import { OutsideServiceUnavailable } from '@jive-sh/workflow-platform';
import { Effect, Equal, Layer, Option, Result, Schema } from 'effect';
import type { IMachineCache } from '../env';
import { type CaseFile, type Installed, isSkillName, type ISkillFiles, type ListedSkill, sectionsOf, shaOf, SkillChangedError, SkillFiles, SkillFilesError, type SkillSection, skillsTextShaOf, type SkillText, syncedEditOf, UNDELETABLE_SKILLS, words } from './skill-text';

/**
 * One request to skill-sync's service, signed in as the machine the caller runs on: `path` is the service's own (`/files`,
 * `/skills`, `/content/<hash>`), and the caller adds the address, the machine's token and its name.
 */
export type SkillSyncServiceRequest = (path: string, init?: RequestInit) => Promise<Response>;

/** The parts of skill-sync's wire shapes this module reads (`@jive-sh/skill-sync`'s `wire.ts`). */
const FilesPage = Schema.Struct({ cursor: Schema.Finite, files: Schema.Array(Schema.Struct({ path: Schema.String, hash: Schema.NullOr(Schema.String) })) });
const SkillsList = Schema.Struct({ skills: Schema.Array(Schema.Struct({ name: Schema.String, files: Schema.Finite, editedAt: Schema.NullOr(Schema.Finite), editedBy: Schema.NullOr(Schema.String) })) });
const Refused = Schema.Struct({ currentHash: Schema.NullOr(Schema.String) });

/**
 * What this machine keeps of the service, so a read asks only for what changed: the index as of its cursor, and each
 * file's content under its hash. Content is addressed by its hash, so a kept copy that still hashes to it is the service's.
 */
const KEPT_INDEX = 'skill-sync-service/index.json';
const keptContent = (hash: string) => `skill-sync-service/content/${hash}`;
const SHA256 = /^[a-f0-9]{64}$/;
const decodeKeptIndex = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Struct({ cursor: Schema.Finite, files: Schema.Record(Schema.String, Schema.String) })));
interface IndexAt { readonly cursor: number; readonly files: ReadonlyMap<string, string> }
const NOTHING_READ: IndexAt = { cursor: 0, files: new Map() };

/** Where the A/B cases are, in the synced skills. */
const CASES = 'agentic-collaboration/evals/cases/';
const RETIRED = 'agentic-collaboration/evals/retired/';
const otherFields = Schema.Record(Schema.String, Schema.Unknown);
const decodeCase = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.StructWithRest(
  Schema.Struct({
    id: Schema.String,
    retired: Schema.optionalKey(Schema.StructWithRest(Schema.Struct({ at: Schema.String }), [otherFields])),
  }), [otherFields],
)));
/** Files read from the service at once. */
const READS_AT_ONCE = 8;
/** How often a history entry is appended again when another write to that file lands in between. */
const HISTORY_TRIES = 3;

const failure = (what: string) => (cause: unknown) => new SkillFilesError({ reason: `${what}: ${cause instanceof Error ? cause.message : String(cause)}` });

const unavailable = (reason:string) => new SkillFilesError({
  reason, cause: new OutsideServiceUnavailable({service:"skill-sync", reason, retryAt:Option.none()}),
});
const transport = (what:string) => (cause:unknown) => unavailable(failure(what)(cause).reason);
const httpFailure = (what:string, status:number) => {
  const reason = `${what}: skill-sync's service answered HTTP ${status}`;
  return status === 408 || status === 429 || status >= 500 ? unavailable(reason) : new SkillFilesError({reason});
};

type Install = Parameters<ISkillFiles['install']>[0];
type FileIndex = ReadonlyMap<string, string>;
export interface FileWrite { readonly path: string; readonly text: string | null; readonly ifHash: string | null }

const skillFile = (skill: string) => `${skill}/SKILL.md`;
const exampleFile = (e: { readonly skill: string; readonly name: string }) => `${e.skill}/examples/${e.name}`;
const changed = (skill: string) => new SkillChangedError({ skill, reason: `skill ${skill} changed while the change was being made on it` });
const namesUnder = (index: FileIndex, prefix: string) => [...index.keys()]
  .filter((p) => p.startsWith(prefix) && !p.slice(prefix.length).includes('/')).map((p) => p.slice(prefix.length)).sort();

/** The same file operations run against the service's index and the tests' isolated skills folder. */
export abstract class IndexedSkillFiles implements ISkillFiles {
  protected abstract index(): Effect.fn.Return<FileIndex, SkillFilesError>;
  protected abstract listed(): Effect.fn.Return<ReadonlyArray<ListedSkill>, SkillFilesError>;
  protected abstract content(path: string, hash: string): Effect.fn.Return<string, SkillFilesError>;
  protected abstract put(input: FileWrite): Effect.fn.Return<boolean, SkillFilesError>;
  protected abstract addSkill(skill: string): Effect.fn.Return<void, SkillFilesError>;
  abstract syncedUp(): ReturnType<ISkillFiles['syncedUp']>;
  abstract confirmSynced(input: Parameters<ISkillFiles['confirmSynced']>[0]): ReturnType<ISkillFiles['confirmSynced']>;

  /** The skill's text, read through an index already fetched; refused for a skill not on the synced list. */
  protected *textOf(input: { readonly skill: string; readonly index: FileIndex; readonly synced: ReadonlyArray<ListedSkill> }): Effect.fn.Return<SkillText, SkillFilesError> {
    const hash = input.index.get(skillFile(input.skill));
    if (!input.synced.some((s) => s.name === input.skill) || hash === undefined) return yield* Effect.fail(new SkillFilesError({ reason: `there is no synced skill ${input.skill}` }));
    const text = yield* this.content(skillFile(input.skill), hash);
    return { skill: input.skill, text, sha: shaOf(text) };
  }

  *texts(): Effect.fn.Return<ReadonlyArray<SkillText>, SkillFilesError> {
    const index = yield* this.index();
    const synced = (yield* this.listed()).filter((s) => index.has(skillFile(s.name))).sort((a, b) => a.name.localeCompare(b.name));
    return yield* Effect.forEach(synced, ({ name }) => Effect.gen(() => this.textOf({ skill: name, index, synced })), { concurrency: READS_AT_ONCE });
  }

  *sections(): Effect.fn.Return<ReadonlyArray<SkillSection>, SkillFilesError> {
    return (yield* this.texts()).flatMap(({ skill, text }) => sectionsOf(skill, text));
  }

  *textSha(): Effect.fn.Return<string, SkillFilesError> {
    return skillsTextShaOf(yield* this.texts());
  }

  *skillText(skill: string): Effect.fn.Return<SkillText, SkillFilesError> {
    return yield* this.textOf({ skill, index: yield* this.index(), synced: yield* this.listed() });
  }

  *exampleNames(skill: string): Effect.fn.Return<ReadonlyArray<string>, SkillFilesError> {
    return namesUnder(yield* this.index(), `${skill}/examples/`).filter((name) => name.endsWith('.md'));
  }

  *exampleText(input: Parameters<ISkillFiles['exampleText']>[0]): Effect.fn.Return<string, SkillFilesError> {
    const path = exampleFile(input);
    const hash = (yield* this.index()).get(path);
    if (hash === undefined) return yield* Effect.fail(new SkillFilesError({ reason: `example ${path} could not be read` }));
    return yield* this.content(path, hash);
  }

  *caseText(file: string): Effect.fn.Return<string, SkillFilesError> {
    const path = CASES + file;
    const hash = (yield* this.index()).get(path);
    if (hash === undefined || file.includes('/') || !file.endsWith('.json')) return yield* Effect.fail(new SkillFilesError({ reason: `no such case file ${file}` }));
    return yield* this.content(path, hash);
  }

  *caseNames(): Effect.fn.Return<ReadonlyArray<string>, SkillFilesError> {
    const index = yield* this.index();
    return [...new Set([...namesUnder(index, CASES), ...namesUnder(index, RETIRED)])];
  }

  *cases(): Effect.fn.Return<ReadonlyArray<CaseFile>, SkillFilesError> {
    const index = yield* this.index();
    return yield* Effect.forEach(namesUnder(index, CASES), (name) =>
      Effect.map(Effect.gen(() => this.content(CASES + name, index.get(CASES + name)!)), (text) => ({ name, text })), { concurrency: READS_AT_ONCE });
  }

  *recordCaseSection({ file, section }: Parameters<ISkillFiles['recordCaseSection']>[0]): Effect.fn.Return<void, SkillFilesError> {
    const path = CASES + file;
    const hash = (yield* this.index()).get(path);
    if (hash === undefined || file.includes('/') || !file.endsWith('.json')) return yield* Effect.fail(new SkillFilesError({ reason: `no such case file ${file}` }));
    const data = yield* Effect.mapError(decodeCase(yield* this.content(path, hash)), failure(file));
    const text = JSON.stringify({ ...data, section }, null, 1);
    if (shaOf(text) !== hash && !(yield* this.put({ path, text, ifHash: hash }))) {
      return yield* Effect.fail(new SkillFilesError({ reason: `case ${file} changed while its section was recorded` }));
    }
  }

  *retireCase({ id, retired }: Parameters<ISkillFiles['retireCase']>[0]): Effect.fn.Return<string, SkillFilesError> {
    const index = yield* this.index();
    // Copy first. A retry can find both copies or only the archive after a lost response.
    for (const folder of [CASES, RETIRED]) {
      for (const file of namesUnder(index, folder).filter((name) => name.endsWith('.json'))) {
        const path = folder + file;
        const hash = index.get(path)!;
        const data = yield* Effect.mapError(decodeCase(yield* this.content(path, hash)), failure(file));
        if (data.id !== id) continue;
        const archive = RETIRED + file;
        const archivedHash = index.get(archive);
        const prior = archivedHash === undefined ? undefined : folder === RETIRED ? data :
          yield* Effect.mapError(decodeCase(yield* this.content(archive, archivedHash)), failure(file));
        // A resumed workflow may supply a fresh time. Keep the first timestamp and compare every other field.
        const kept = { ...data, retired: { ...retired, at: prior?.retired?.at ?? retired.at } };
        const saved = prior === undefined
          ? yield* this.put({ path: archive, text: JSON.stringify(kept, null, 1), ifHash: null })
          : Equal.equals(prior, kept);
        if (!saved) {
          return yield* Effect.fail(new SkillFilesError({ reason: `a different retired case already holds ${file}` }));
        }
        if (folder === RETIRED) return file;
        if (!(yield* this.put({ path, text: null, ifHash: hash }))) {
          return yield* Effect.fail(new SkillFilesError({ reason: `case ${file} changed while it was being retired` }));
        }
        return file;
      }
    }
    return yield* Effect.fail(new SkillFilesError({ reason: `no case file holds ${id}` }));
  }

  private *appendHistory(input: { readonly path: string; readonly entries: ReadonlyArray<string> }): Effect.fn.Return<void, SkillFilesError> {
    for (let tries = 0; tries < HISTORY_TRIES; tries++) {
      const held = (yield* this.index()).get(input.path);
      const before = held === undefined ? '' : yield* this.content(input.path, held);
      let text = before;
      for (const entry of input.entries) if (!text.includes(entry)) text += `\n${entry}\n`;
      if (text === before || (yield* this.put({ path: input.path, text, ifHash: held ?? null }))) return;
    }
    return yield* Effect.fail(new SkillFilesError({ reason: `${input.path} kept changing while its history entry was added` }));
  }

  *install(input: Install): Effect.fn.Return<Installed, SkillFilesError | SkillChangedError> {
    const index = yield* this.index();
    const synced = new Set((yield* this.listed()).map((s) => s.name));
    const existing = (skill: string) => synced.has(skill) && index.has(skillFile(skill));
    const created = new Set(input.created.map((c) => c.skill));
    const deleted = new Set(input.deleted.map((d) => d.skill));
    const touched = [...input.edited, ...input.created, ...input.deleted].map((s) => s.skill);
    const historyFile = `${input.primary}/history.md`;
    const history = [input.history.trim()];
    const refused = (reason: string) => Effect.fail(new SkillFilesError({ reason }));

    if (touched.length !== new Set(touched).size) return yield* refused('a skill may only be edited, created or deleted once');
    for (const skill of [input.primary, ...touched, ...input.examples.map((e) => e.skill)]) {
      if (!isSkillName(skill)) return yield* refused(`${skill} is no skill name`);
    }
    for (const skill of [input.primary, ...input.examples.map((e) => e.skill)]) {
      if (deleted.has(skill) || (!existing(skill) && !created.has(skill))) return yield* refused(`there is no synced skill ${skill} to write to`);
    }
    for (const e of [...input.examples, ...(input.example === undefined ? [] : [input.example])]) {
      if (!/^[a-z0-9][a-z0-9-]*\.md$/.test(e.name)) return yield* refused(`${e.name} is no example file name`);
    }
    if (input.evalCase !== undefined) {
      const file = input.evalCase.file;
      if (!/^case-\d+\.json$/.test(file)) return yield* refused(`${file} is no A/B case file name`);
      if (index.has(RETIRED + file)) return yield* refused(`A/B case ${file} is retired`);
    }
    const own = [
      ...(input.example === undefined ? [] : [{ path: exampleFile({ skill: input.primary, name: input.example.name }), text: input.example.text, what: `example ${input.example.name}` }]),
      ...(input.evalCase === undefined ? [] : [{ path: CASES + input.evalCase.file, text: input.evalCase.json, what: `A/B case ${input.evalCase.file}` }]),
    ];
    const examples = input.examples.map((e) => ({ ...e, path: exampleFile(e) }));
    for (const {path, onSha, text} of examples) {
      const current = index.get(path) ?? null;
      if (onSha !== undefined && current !== onSha && current !== (text === null ? null : shaOf(text))) {
        return yield* refused(`example ${path} changed after the winner was chosen`);
      }
    }
    const paths = [...own, ...examples].map((file) => file.path);
    if (paths.length !== new Set(paths).size) return yield* refused('a file may only be written once per install');
    for (const file of own) {
      const held = index.get(file.path);
      if (held !== undefined && held !== shaOf(file.text)) return yield* refused(`${file.what} already exists`);
    }
    const inSkill = (skill: string) => [...index.keys()].filter((path) => path.startsWith(`${skill}/`));
    for (const c of input.created) {
      const held = index.get(skillFile(c.skill));
      if (held === undefined ? inSkill(c.skill).length > 0 : held !== shaOf(c.text)) return yield* refused(`skill ${c.skill} already exists`);
    }

    // Check every source before the first write. Content is addressed by hash, so the original word counts survive a retry.
    const before = new Map<string, number>();
    const edits = new Map(input.edited.map((e) => [e.skill, shaOf(e.newText)]));
    for (const e of [...input.edited, ...input.deleted]) {
      if (deleted.has(e.skill) && UNDELETABLE_SKILLS.has(e.skill)) return yield* refused(`no change may delete ${e.skill}`);
      const path = skillFile(e.skill);
      const held = index.get(path);
      if (deleted.has(e.skill) && held === undefined && inSkill(e.skill).length === 0) {
        const recorded = index.get(historyFile);
        if (!recorded || !input.history.trim() || !(yield* this.content(historyFile, recorded)).includes(input.history.trim())) return yield* Effect.fail(changed(e.skill));
      } else {
        if (!existing(e.skill)) return yield* refused(`there is no synced skill ${e.skill}`);
        if (held !== e.onSha && held !== edits.get(e.skill)) return yield* Effect.fail(changed(e.skill));
      }
      if (!/^[a-f0-9]{64}$/.test(e.onSha)) return yield* Effect.fail(changed(e.skill));
      before.set(e.skill, words(yield* this.content(path, e.onSha)));
    }
    for (const { skill } of input.deleted) {
      const path = `${skill}/history.md`;
      const hash = index.get(path);
      if (hash !== undefined) history.push(`## History of the deleted skill ${skill}\n\n${(yield* this.content(path, hash)).trim()}`);
    }

    // Publish new homes before removing rules from the old ones. Registration can fail after the file has landed.
    for (const { skill, text } of input.created) {
      const path = skillFile(skill);
      if (!index.has(path) && !(yield* this.put({ path, text, ifHash: null }))) return yield* refused(`skill ${skill} already exists`);
      if (!synced.has(skill)) yield* this.addSkill(skill);
    }
    if (input.created.length > 0) {
      const current = yield* this.index();
      for (const { skill } of [...input.edited, ...input.deleted]) {
        if (current.get(skillFile(skill)) !== index.get(skillFile(skill))) return yield* Effect.fail(changed(skill));
      }
      for (const c of input.created) if (current.get(skillFile(c.skill)) !== shaOf(c.text)) return yield* Effect.fail(changed(c.skill));
    }
    for (const e of input.edited) {
      const path = skillFile(e.skill);
      if (index.get(path) !== shaOf(e.newText) && !(yield* this.put({ path, text: e.newText, ifHash: e.onSha }))) return yield* Effect.fail(changed(e.skill));
    }
    yield* this.appendHistory({ path: historyFile, entries: history });
    for (const file of own) {
      if (!index.has(file.path) && !(yield* this.put({ path: file.path, text: file.text, ifHash: null }))) return yield* refused(`${file.what} already exists`);
    }
    for (const { skill, path, text } of examples) {
      const ifHash = index.get(path) ?? null;
      if (ifHash === (text === null ? null : shaOf(text))) continue;
      if (!(yield* this.put({ path, text, ifHash }))) return yield* Effect.fail(changed(skill));
    }
    for (const { skill, onSha } of input.deleted) {
      const main = skillFile(skill);
      if (!index.has(main)) continue;
      // Keep SKILL.md until last. A partial deletion still has a version to check, and the copied history is already safe.
      const current = yield* this.index();
      if (current.get(main) !== onSha) return yield* Effect.fail(changed(skill));
      for (const path of current.keys()) {
        if (path.startsWith(`${skill}/`) && current.get(path) !== index.get(path)) return yield* Effect.fail(changed(skill));
      }
      for (const path of [...inSkill(skill).filter((p) => p !== main), main]) {
        if (!(yield* this.put({ path, text: null, ifHash: index.get(path)! }))) return yield* Effect.fail(changed(skill));
      }
    }
    return {
      skills: [
        ...input.edited.map((e) => ({ skill: e.skill, beforeSha: e.onSha, afterSha: shaOf(e.newText), wordsBefore: before.get(e.skill)!, wordsAfter: words(e.newText), created: false })),
        ...input.created.map((c) => ({ skill: c.skill, beforeSha: null, afterSha: shaOf(c.text), wordsBefore: 0, wordsAfter: words(c.text), created: true })),
        ...input.deleted.map((d) => ({ skill: d.skill, beforeSha: d.onSha, afterSha: null, wordsBefore: before.get(d.skill)!, wordsAfter: 0, created: false })),
      ],
      files: [...input.edited.map((e) => skillFile(e.skill)), ...input.created.map((c) => skillFile(c.skill)), ...deleted, historyFile, ...paths],
    };
  }
}

class SkillSyncServiceFiles extends IndexedSkillFiles {
  private maybeIndexRead: Option.Option<IndexAt> = Option.none();
  constructor(private readonly request: SkillSyncServiceRequest, private readonly cache: IMachineCache) { super(); }

  private *getJson<S extends Schema.Top>(what: string, path: string, schema: S): Effect.fn.Return<S['Type'], SkillFilesError, S['DecodingServices']> {
    const response = yield* Effect.tryPromise({ try: () => this.request(path), catch: transport(what) });
    if (!response.ok) return yield* Effect.fail(httpFailure(what, response.status));
    const body = yield* Effect.tryPromise({ try: () => response.json(), catch: transport(what) });
    return yield* Effect.mapError(Schema.decodeUnknownEffect(schema)(body), failure(what));
  }

  /**
   * Every file the service holds now, by path, with its content's hash: deleted files are left out. Only the changes after
   * the index this machine last read are asked for; every change gets a new cursor and a deletion is one too, so applying
   * them gives what reading from the start would.
   */
  protected *index(): Effect.fn.Return<ReadonlyMap<string, string>, SkillFilesError> {
    const known = Option.isSome(this.maybeIndexRead) ? this.maybeIndexRead.value : yield* this.keptIndex();
    // A copy, so an index a caller already holds stays the one it read.
    const files = new Map(known.files);
    let since = known.cursor;
    for (;;) {
      const page = yield* this.getJson('the synced files could not be listed', `/files?since=${since}`, FilesPage);
      // The service decides a page's size, so only an empty page is the end.
      if (page.files.length === 0) break;
      for (const file of page.files) {
        if (file.hash === null) files.delete(file.path);
        else files.set(file.path, file.hash);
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

  protected *listed(): Effect.fn.Return<ReadonlyArray<ListedSkill>, SkillFilesError> {
    return (yield* this.getJson('the synced list could not be read', '/skills', SkillsList)).skills;
  }

  /** The content held under `hash`, downloaded only when this machine has no copy that still hashes to it. */
  protected *content(path: string, hash: string): Effect.fn.Return<string, SkillFilesError> {
    const keepable = SHA256.test(hash);
    if (keepable) {
      const maybeKept = yield* this.cache.read(keptContent(hash));
      if (Option.isSome(maybeKept) && shaOf(maybeKept.value) === hash) return maybeKept.value;
    }
    const what = `${path} could not be read`;
    const response = yield* Effect.tryPromise({ try: () => this.request(`/content/${hash}`), catch: transport(what) });
    if (!response.ok) return yield* Effect.fail(httpFailure(what, response.status));
    const text = yield* Effect.tryPromise({ try: () => response.text(), catch: transport(what) });
    // A file whose bytes aren't text (its hash is over the bytes) is never kept, so it is downloaded each time as before.
    if (keepable && shaOf(text) === hash) yield* this.cache.write({ key: keptContent(hash), text });
    return text;
  }

  /**
   * Writes one file only while the service holds `ifHash` for it (null: no such file); false when it holds anything
   * else, which the caller decides about.
   */
  protected *put(input: FileWrite): Effect.fn.Return<boolean, SkillFilesError> {
    const hash = input.text === null ? null : shaOf(input.text);
    const what = `${input.path} could not be written`;
    const response = yield* Effect.tryPromise({
      try: () => this.request('/files', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ path: input.path, editedAt: Date.now(), hash, content: input.text === null ? null : Buffer.from(input.text).toString('base64'), ifHash: input.ifHash }),
      }),
      catch: transport(what),
    });
    if (response.status === 409) {
      const refused = yield* Effect.mapError(Effect.flatMap(Effect.tryPromise(() => response.json()), Schema.decodeUnknownEffect(Refused)), failure(what));
      return refused.currentHash === hash;
    }
    if (!response.ok) return yield* Effect.fail(httpFailure(what, response.status));
    return true;
  }

  protected *addSkill(skill: string): Effect.fn.Return<void, SkillFilesError> {
    const what = `skill ${skill} could not be put on the synced list`;
    const response = yield* Effect.tryPromise({ try: () => this.request(`/skills/${encodeURIComponent(skill)}`, { method: 'PUT' }), catch: transport(what) });
    if (!response.ok) return yield* Effect.fail(httpFailure(what, response.status));
  }

  /** The service is where the change landed, so it is synced once written: this only checks no later edit replaced it. */
  *confirmSynced(input: { readonly skill: string; readonly since: number; readonly afterSha: string }): Effect.fn.Return<string, SkillFilesError | SkillChangedError> {
    const synced = yield* this.listed();
    const edit = syncedEditOf(synced, input.skill);
    if (edit === null || Math.floor(edit.at / 1000) < Math.floor(input.since / 1000)) {
      return yield* Effect.fail(new SkillFilesError({ reason: `the synced list doesn't show ${input.skill} edited after the install at ${new Date(input.since).toISOString()}` }));
    }
    const now = yield* this.textOf({ skill: input.skill, index: yield* this.index(), synced });
    if (now.sha !== input.afterSha) return yield* Effect.fail(new SkillChangedError({ skill: input.skill, reason: `skill ${input.skill} no longer holds the installed text: an edit from ${edit.machine} replaced it` }));
    return edit.line;
  }

  *syncedUp(): Effect.fn.Return<boolean, SkillFilesError> {
    return true;
  }
}

/** `cache` is the machine's own (`IRefinementMachine.cache`): what is kept there may be deleted at any time. */
export const SkillSyncServiceFilesLive = (input: { readonly request: SkillSyncServiceRequest; readonly cache: IMachineCache }) =>
  Layer.succeed(SkillFiles, new SkillSyncServiceFiles(input.request, input.cache));
