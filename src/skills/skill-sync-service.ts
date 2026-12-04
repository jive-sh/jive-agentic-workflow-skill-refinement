/**
 * THE SYNCED SKILLS AS SKILL-SYNC'S SERVICE HOLDS THEM: every read is of the service's own index and content, and an
 * install writes there, each file only on the version it was built on (`ifHash`), so the step that installs needs no
 * skills folder and no particular machine. Every machine's skill-sync daemon then pulls what was installed.
 */
import { Effect, Layer, Schema } from 'effect';
import { type CaseFile, type Installed, type ISkillFiles, type ListedSkill, sectionsOf, shaOf, SkillChangedError, SkillFiles, SkillFilesError, type SkillSection, skillsTextShaOf, type SkillText, syncedEditOf, words } from './skill-text';

/**
 * One request to skill-sync's service, signed in as the machine the caller runs on: `path` is the service's own (`/files`,
 * `/skills`, `/content/<hash>`), and the caller adds the address, the machine's token and its name.
 */
export type SkillSyncServiceRequest = (path: string, init?: RequestInit) => Promise<Response>;

/** The parts of skill-sync's wire shapes this module reads (`@jive-sh/skill-sync`'s `wire.ts`). */
const FilesPage = Schema.Struct({ cursor: Schema.Finite, files: Schema.Array(Schema.Struct({ path: Schema.String, hash: Schema.NullOr(Schema.String) })) });
const SkillsList = Schema.Struct({ skills: Schema.Array(Schema.Struct({ name: Schema.String, files: Schema.Finite, editedAt: Schema.NullOr(Schema.Finite), editedBy: Schema.NullOr(Schema.String) })) });
const Refused = Schema.Struct({ currentHash: Schema.NullOr(Schema.String) });

/** Where the A/B cases are, in the synced skills. */
const CASES = 'agentic-collaboration/evals/cases/';
/** Files read from the service at once. */
const READS_AT_ONCE = 8;
/** How often a history entry is appended again when another write to that file lands in between. */
const HISTORY_TRIES = 3;

const failure = (what: string) => (cause: unknown) => new SkillFilesError({ reason: `${what}: ${cause instanceof Error ? cause.message : String(cause)}` });

class SkillSyncServiceFiles implements ISkillFiles {
  constructor(private readonly request: SkillSyncServiceRequest) {}

  private *getJson<S extends Schema.Top>(what: string, path: string, schema: S): Effect.fn.Return<S['Type'], SkillFilesError, S['DecodingServices']> {
    const response = yield* Effect.tryPromise({ try: () => this.request(path), catch: failure(what) });
    if (!response.ok) return yield* Effect.fail(new SkillFilesError({ reason: `${what}: skill-sync's service answered HTTP ${response.status}` }));
    const body = yield* Effect.tryPromise({ try: () => response.json(), catch: failure(what) });
    return yield* Effect.mapError(Schema.decodeUnknownEffect(schema)(body), failure(what));
  }

  /** Every file the service holds now, by path, with its content's hash: deleted files are left out. */
  private *index(): Effect.fn.Return<ReadonlyMap<string, string>, SkillFilesError> {
    const files = new Map<string, string>();
    for (let since = 0; ;) {
      const page = yield* this.getJson('the synced files could not be listed', `/files?since=${since}`, FilesPage);
      // The service decides a page's size, so only an empty page is the end.
      if (page.files.length === 0) return files;
      for (const file of page.files) {
        if (file.hash === null) files.delete(file.path);
        else files.set(file.path, file.hash);
      }
      since = page.cursor;
    }
  }

  private *listed(): Effect.fn.Return<ReadonlyArray<ListedSkill>, SkillFilesError> {
    return (yield* this.getJson('the synced list could not be read', '/skills', SkillsList)).skills;
  }

  private *content(path: string, hash: string): Effect.fn.Return<string, SkillFilesError> {
    const what = `${path} could not be read`;
    const response = yield* Effect.tryPromise({ try: () => this.request(`/content/${hash}`), catch: failure(what) });
    if (!response.ok) return yield* Effect.fail(new SkillFilesError({ reason: `${what}: skill-sync's service answered HTTP ${response.status}` }));
    return yield* Effect.tryPromise({ try: () => response.text(), catch: failure(what) });
  }

  /** The skill's text, read through an index already fetched; refused for a skill not on the synced list. */
  private *textOf(input: { readonly skill: string; readonly index: ReadonlyMap<string, string>; readonly synced: ReadonlyArray<ListedSkill> }): Effect.fn.Return<SkillText, SkillFilesError> {
    const hash = input.index.get(`${input.skill}/SKILL.md`);
    if (!input.synced.some((s) => s.name === input.skill) || hash === undefined) return yield* Effect.fail(new SkillFilesError({ reason: `there is no synced skill ${input.skill}` }));
    const text = yield* this.content(`${input.skill}/SKILL.md`, hash);
    return { skill: input.skill, text, sha: shaOf(text) };
  }

  /**
   * Writes one file only while the service holds `ifHash` for it (null: no such file); false when it holds anything
   * else, which the caller decides about.
   */
  private *put(input: { readonly path: string; readonly text: string; readonly ifHash: string | null }): Effect.fn.Return<boolean, SkillFilesError> {
    const what = `${input.path} could not be written`;
    const response = yield* Effect.tryPromise({
      try: () => this.request('/files', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ path: input.path, editedAt: Date.now(), hash: shaOf(input.text), content: Buffer.from(input.text).toString('base64'), ifHash: input.ifHash }),
      }),
      catch: failure(what),
    });
    if (response.status === 409) {
      yield* Effect.mapError(Effect.flatMap(Effect.tryPromise(() => response.json()), Schema.decodeUnknownEffect(Refused)), failure(what));
      return false;
    }
    if (!response.ok) return yield* Effect.fail(new SkillFilesError({ reason: `${what}: skill-sync's service answered HTTP ${response.status}` }));
    return true;
  }

  *sections(): Effect.fn.Return<ReadonlyArray<SkillSection>, SkillFilesError> {
    const index = yield* this.index();
    const synced = yield* this.listed();
    const out: SkillSection[] = [];
    for (const { name } of [...synced].sort((a, b) => a.name.localeCompare(b.name))) {
      if (!index.has(`${name}/SKILL.md`)) continue;
      out.push(...sectionsOf(name, (yield* this.textOf({ skill: name, index, synced })).text));
    }
    return out;
  }

  *skillText(skill: string): Effect.fn.Return<SkillText, SkillFilesError> {
    return yield* this.textOf({ skill, index: yield* this.index(), synced: yield* this.listed() });
  }

  *exampleNames(skill: string): Effect.fn.Return<ReadonlyArray<string>, SkillFilesError> {
    const prefix = `${skill}/examples/`;
    return [...(yield* this.index()).keys()].filter((p) => p.startsWith(prefix) && p.endsWith('.md') && !p.slice(prefix.length).includes('/')).map((p) => p.slice(prefix.length)).sort();
  }

  *cases(): Effect.fn.Return<ReadonlyArray<CaseFile>, SkillFilesError> {
    const held = [...(yield* this.index())].filter(([p]) => p.startsWith(CASES) && !p.slice(CASES.length).includes('/')).sort((a, b) => (a[0] < b[0] ? -1 : 1));
    return yield* Effect.forEach(held, ([p, hash]) => Effect.map(Effect.gen(() => this.content(p, hash)), (text) => ({ name: p.slice(CASES.length), text })), { concurrency: READS_AT_ONCE });
  }

  *textSha(): Effect.fn.Return<string, SkillFilesError> {
    const index = yield* this.index();
    const synced = (yield* this.listed()).filter((s) => index.has(`${s.name}/SKILL.md`));
    return skillsTextShaOf(yield* Effect.forEach(synced, (s) => Effect.gen(() => this.textOf({ skill: s.name, index, synced })), { concurrency: READS_AT_ONCE }));
  }

  *install(input: Parameters<ISkillFiles['install']>[0]): Effect.fn.Return<Installed, SkillFilesError | SkillChangedError> {
    const index = yield* this.index();
    const before = yield* this.textOf({ skill: input.skill, index, synced: yield* this.listed() });
    const changed = () => new SkillChangedError({ skill: input.skill, reason: `skill ${input.skill} changed while the change was being made on it` });
    if (before.sha !== input.onSha) return yield* Effect.fail(changed());
    const skillFile = `${input.skill}/SKILL.md`;
    const historyFile = `${input.skill}/history.md`;
    const exampleFile = `${input.skill}/examples/${input.example.name}`;
    const caseFile = `${CASES}${input.evalCase.file}`;
    // A file this change writes may already hold what it writes, from an earlier try of the same install; any other content is not its own.
    const own = [{ path: exampleFile, text: input.example.text, what: `example ${input.example.name}` }, { path: caseFile, text: input.evalCase.json, what: `A/B case ${input.evalCase.file}` }];
    for (const file of own) {
      const held = index.get(file.path);
      if (held !== undefined && held !== shaOf(file.text)) return yield* Effect.fail(new SkillFilesError({ reason: `${file.what} already exists` }));
    }
    if (!(yield* this.put({ path: skillFile, text: input.newText, ifHash: input.onSha }))) return yield* Effect.fail(changed());
    const history = input.history.trim();
    for (let tries = 1; ; tries++) {
      const held = (yield* this.index()).get(historyFile);
      const text = held === undefined ? '' : yield* this.content(historyFile, held);
      if (text.includes(history)) break;
      if (yield* this.put({ path: historyFile, text: `${text}\n${history}\n`, ifHash: held ?? null })) break;
      if (tries >= HISTORY_TRIES) return yield* Effect.fail(new SkillFilesError({ reason: `${historyFile} kept changing while its history entry was added` }));
    }
    for (const file of own) {
      if (index.get(file.path) === shaOf(file.text)) continue;
      if (!(yield* this.put({ path: file.path, text: file.text, ifHash: null }))) return yield* Effect.fail(new SkillFilesError({ reason: `${file.what} already exists` }));
    }
    return { skill: input.skill, beforeSha: before.sha, afterSha: shaOf(input.newText), wordsBefore: words(before.text), wordsAfter: words(input.newText), files: [skillFile, historyFile, exampleFile, caseFile] };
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

export const SkillSyncServiceFilesLive = (input: { readonly request: SkillSyncServiceRequest }) => Layer.succeed(SkillFiles, new SkillSyncServiceFiles(input.request));
