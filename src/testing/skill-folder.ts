/**
 * THE SYNCED SKILLS AS A SKILLS FOLDER ON THIS MACHINE HOLDS THEM, which skill-sync keeps in step with its service: the
 * implementation of `SkillFiles` the tests run the workflow on. The workflow itself reads and installs through skill-sync's
 * service (`SkillSyncServiceFilesLive`).
 */
import { Duration, Effect, Layer } from "effect"
import fs from "node:fs"
import path from "node:path"
import { type FileWrite, IndexedSkillFiles } from "../skills/skill-sync-service"
import { type Installed, type ISkillFiles, type ListedSkill, shaOf, SkillChangedError, SkillFiles, SkillFilesError, type SyncedEdit, syncedEditOf, type SyncedSkills } from "../skills/skill-text"

const attempt = <A>(what: string, f: () => A) => Effect.try({ try: f, catch: (e) => new SkillFilesError({ reason: `${what}: ${e instanceof Error ? e.message : String(e)}` }) });

interface FolderOptions {
  readonly root: string;
  readonly syncedSkills: SyncedSkills;
  readonly syncedNames?: () => ReadonlySet<string> | null;
  readonly addToSynced?: (skill: string) => Promise<void>;
  readonly pullWait?: PullWait;
}

class SkillFolder extends IndexedSkillFiles {
  private readonly root: string;
  private readonly pullWait: PullWait;
  private readonly versions = new Map<string, string>();

  constructor(private readonly options: FolderOptions) {
    super();
    this.root = options.root;
    this.pullWait = options.pullWait ?? PULL_WAIT;
  }

  protected *index(): Effect.fn.Return<ReadonlyMap<string, string>, SkillFilesError> {
    return yield* attempt('the skills folder could not be listed', () => {
      const files = new Map<string, string>();
      for (const entry of fs.readdirSync(this.root, { recursive: true, withFileTypes: true })) {
        if (!entry.isFile()) continue;
        const file = path.join(entry.parentPath, entry.name);
        const name = path.relative(this.root, file);
        if (name.split(path.sep).some((part) => part.startsWith('.'))) continue;
        const text = fs.readFileSync(file, 'utf8');
        const hash = shaOf(text);
        this.versions.set(hash, text);
        files.set(name, hash);
      }
      return files;
    });
  }

  protected *listed(): Effect.fn.Return<ReadonlyArray<ListedSkill>, SkillFilesError> {
    const names = this.options.syncedNames === undefined
      ? yield* attempt('the skills folder could not be listed', () => fs.readdirSync(this.root))
      : this.options.syncedNames();
    if (names === null) return yield* Effect.fail(new SkillFilesError({ reason: 'the synced list is not known yet: the daemon has not heard it from the server' }));
    return [...names].map((name) => ({ name, files: 0, editedAt: null, editedBy: null }));
  }

  protected *content(file: string, hash: string): Effect.fn.Return<string, SkillFilesError> {
    const text = this.versions.get(hash);
    if (text === undefined) return yield* Effect.fail(new SkillFilesError({ reason: `${file} could not be read at ${hash}` }));
    return text;
  }

  protected *put(input: FileWrite): Effect.fn.Return<boolean, SkillFilesError> {
    return yield* attempt(`${input.path} could not be written`, () => {
      const file = path.join(this.root, input.path);
      const current = () => fs.existsSync(file) ? shaOf(fs.readFileSync(file, 'utf8')) : null;
      if (input.text === null) {
        if (current() !== input.ifHash) return false;
        fs.rmSync(file);
        for (let dir = path.dirname(file); dir !== this.root && fs.readdirSync(dir).length === 0; dir = path.dirname(dir)) fs.rmdirSync(dir);
        return true;
      }
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const next = path.join(path.dirname(file), `.${path.basename(file)}.installing`);
      try {
        fs.writeFileSync(next, input.text);
        if (current() !== input.ifHash) return false;
        fs.renameSync(next, file);
        return true;
      } finally {
        fs.rmSync(next, { force: true });
      }
    });
  }

  protected *addSkill(skill: string): Effect.fn.Return<void, SkillFilesError> {
    const add = this.options.addToSynced;
    if (add !== undefined) yield* Effect.tryPromise({ try: () => add(skill), catch: (e) => new SkillFilesError({ reason: `skill ${skill} could not be put on the synced list: ${String(e)}` }) });
  }

  private *syncedEdit(skill: string): Effect.fn.Return<SyncedEdit | null, SkillFilesError> {
    const skills = yield* Effect.tryPromise({ try: this.options.syncedSkills, catch: (e) => new SkillFilesError({ reason: `the synced list could not be read: ${e instanceof Error ? e.message : String(e)}` }) });
    return syncedEditOf(skills, skill);
  }

  /** The skill's latest synced edit that this copy has not pulled yet, after waiting up to `pullWait` for the pull; none once pulled. */
  private *unpulledEdit(skill: string): Effect.fn.Return<SyncedEdit | null, SkillFilesError> {
    const dir = path.join(this.root, skill);
    for (let tries = 0; ; tries++) {
      const synced = yield* this.syncedEdit(skill);
      const pulled = yield* attempt(`skill ${skill}'s files could not be listed`, () => newestEdit(dir));
      // A pulled file takes the server's edit time, so a server edit later than every file here has not been pulled yet.
      if (synced === null || Math.floor(synced.at / 1000) <= Math.floor(pulled / 1000)) return null;
      if (tries >= this.pullWait.tries) return synced;
      yield* Effect.sleep(this.pullWait.interval);
    }
  }

  *install(input: Parameters<ISkillFiles['install']>[0]): Effect.fn.Return<Installed, SkillFilesError | SkillChangedError> {
    for (const { skill } of [...input.edited, ...input.deleted]) {
      if (!fs.existsSync(path.join(this.root, skill, 'SKILL.md'))) continue;
      const unpulled = yield* this.unpulledEdit(skill);
      if (unpulled !== null) return yield* Effect.fail(new SkillFilesError({ reason: `skill ${skill} has a synced edit from ${unpulled.machine} at ${new Date(unpulled.at).toISOString()} that this copy has not pulled yet` }));
    }
    return yield* super.install(input);
  }

  *syncedUp(): Effect.fn.Return<boolean, SkillFilesError> {
    const skills = yield* Effect.tryPromise({ try: this.options.syncedSkills, catch: (e) => new SkillFilesError({ reason: `the synced list could not be read: ${e instanceof Error ? e.message : String(e)}` }) });
    for (const listed of skills) {
      const dir = path.join(this.root, listed.name);
      if (!fs.existsSync(path.join(dir, "SKILL.md"))) return false;
      if (listed.editedAt !== null && Math.floor(listed.editedAt / 1000) > Math.floor(newestEdit(dir) / 1000)) return false;
    }
    return true;
  }

  *confirmSynced(input: { readonly skill: string; readonly since: number; readonly afterSha: string }): Effect.fn.Return<string, SkillFilesError | SkillChangedError> {
    for (let tries = 0; tries < 10; tries++) {
      const synced = yield* this.syncedEdit(input.skill);
      // The list shows seconds; an edit in the same second as the install counts.
      if (synced !== null && Math.floor(synced.at / 1000) >= Math.floor(input.since / 1000)) {
        const now = (yield* this.skillText(input.skill)).sha;
        if (now !== input.afterSha) return yield* Effect.fail(new SkillChangedError({ skill: input.skill, reason: `skill ${input.skill} no longer holds the installed text: an edit from ${synced.machine} replaced it` }));
        return synced.line;
      }
      yield* Effect.sleep('15 seconds');
    }
    return yield* Effect.fail(new SkillFilesError({ reason: `the synced list never showed ${input.skill} edited after the install at ${new Date(input.since).toISOString()}` }));
  }
}

/** The latest modification time (unix ms) of any file skill-sync copies in a folder: none under a name starting with a dot. */
const newestEdit = (dir: string): number => fs.readdirSync(dir, { recursive: true, withFileTypes: true })
  .filter((e) => e.isFile() && !path.relative(dir, path.join(e.parentPath, e.name)).split(path.sep).some((part) => part.startsWith('.')))
  .reduce((latest, e) => Math.max(latest, fs.statSync(path.join(e.parentPath, e.name)).mtimeMs), 0);

/** How long an install waits for this copy to pull a synced edit of the skill it has not pulled yet: `tries` more reads of the list, `interval` apart. */
export interface PullWait {
  readonly tries: number;
  readonly interval: Duration.Input;
}

/** Two minutes: an edit another machine pushes normally reaches this copy within seconds; one still missing after that is left to the item's next run. */
const PULL_WAIT: PullWait = { tries: 8, interval: '15 seconds' };

export const SkillFilesLive = (input: FolderOptions) => Layer.succeed(SkillFiles, new SkillFolder(input));
