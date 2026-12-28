/**
 * THE SYNCED SKILLS AS A SKILLS FOLDER ON THIS MACHINE HOLDS THEM, which skill-sync keeps in step with its service: the
 * implementation of `SkillFiles` the tests run the workflow on. The workflow itself reads and installs through skill-sync's
 * service (`SkillSyncServiceFilesLive`).
 */
import { type Duration, Effect, Equal, Layer, Option } from "effect";
import fs from "node:fs";
import path from "node:path";
import { type FileWrite, IndexedSkillFiles } from "../skills/skill-sync-service";
import {
  findSyncedEdit,
  type Installed,
  type ISkillFiles,
  type ListedSkill,
  shaOf,
  SkillChangedError,
  SkillFiles,
  SkillFilesError,
  type SkillFilesFailure,
  type SyncedEdit,
  type SyncedSkills,
} from "../skills/skill-text";

const failed = (what: string) => (e: unknown) => new SkillFilesError({ reason: `${what}: ${e instanceof Error ? e.message : String(e)}` });
const attempt = <A>(what: string, f: () => A) => Effect.try({ try: f, catch: failed(what) });
const secondOf = (ms: number) => Math.floor(ms / 1000);

class SkillFolder extends IndexedSkillFiles {
  private readonly versions = new Map<string, string>();

  constructor(
    private readonly root: string,
    private readonly syncedSkills: SyncedSkills,
    private readonly pullWait: PullWait,
  ) {
    super();
  }

  protected *index(): Effect.fn.Return<ReadonlyMap<string, string>, SkillFilesError> {
    return yield* attempt("the skills folder could not be listed", () => {
      const files = new Map<string, string>();
      for (const entry of fs.readdirSync(this.root, { recursive: true, withFileTypes: true })) {
        if (!entry.isFile()) continue;
        const file = path.join(entry.parentPath, entry.name);
        const name = path.relative(this.root, file);
        if (name.split(path.sep).some((part) => part.startsWith("."))) continue;
        const text = fs.readFileSync(file, "utf8");
        const hash = shaOf(text);
        this.versions.set(hash, text);
        files.set(name, hash);
      }
      return files;
    });
  }

  protected *listed(): Effect.fn.Return<ReadonlyArray<ListedSkill>, SkillFilesError> {
    const names = yield* attempt("the skills folder could not be listed", () => fs.readdirSync(this.root));
    return names.map((name) => ({ name, files: 0, maybeEdit: Option.none() }));
  }

  protected *content(file: string, hash: string): Effect.fn.Return<string, SkillFilesError> {
    return yield* Effect.fromOption(
      Option.fromUndefinedOr(this.versions.get(hash)),
      () => new SkillFilesError({ reason: `${file} could not be read at ${hash}` }),
    );
  }

  protected *put(input: FileWrite): Effect.fn.Return<boolean, SkillFilesError> {
    return yield* attempt(`${input.path} could not be written`, () => {
      const file = path.join(this.root, input.path);
      const holdsVersion = () => {
        const maybeCurrent = fs.existsSync(file) ? Option.some(shaOf(fs.readFileSync(file, "utf8"))) : Option.none();
        return Equal.equals(maybeCurrent, input.maybeIfHash);
      };
      if (Option.isNone(input.maybeText)) {
        if (!holdsVersion()) return false;
        fs.rmSync(file);
        for (let dir = path.dirname(file); dir !== this.root && fs.readdirSync(dir).length === 0; dir = path.dirname(dir)) fs.rmdirSync(dir);
        return true;
      }
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const next = path.join(path.dirname(file), `.${path.basename(file)}.installing`);
      try {
        fs.writeFileSync(next, input.maybeText.value);
        if (!holdsVersion()) return false;
        fs.renameSync(next, file);
        return true;
      } finally {
        fs.rmSync(next, { force: true });
      }
    });
  }

  protected *addSkill(): Effect.fn.Return<void> {}

  private *listNow(): Effect.fn.Return<ReadonlyArray<ListedSkill>, SkillFilesError> {
    return yield* Effect.tryPromise({ try: this.syncedSkills, catch: failed("the synced list could not be read") });
  }

  /** The skill's latest synced edit that this copy has not pulled yet, after waiting up to `pullWait` for the pull; none once pulled. */
  private *unpulledEdit(skill: string): Effect.fn.Return<Option.Option<SyncedEdit>, SkillFilesError> {
    const dir = path.join(this.root, skill);
    for (let tries = 0; ; tries++) {
      const skills = yield* this.listNow();
      const pulled = yield* attempt(`skill ${skill}'s files could not be listed`, () => newestEdit(dir));
      // A pulled file takes the server's edit time, so a server edit later than every file here has not been pulled yet.
      const maybeUnpulled = Option.filter(findSyncedEdit(skills, skill), ({ at }) => secondOf(at) > secondOf(pulled));
      if (Option.isNone(maybeUnpulled) || tries >= this.pullWait.tries) return maybeUnpulled;
      yield* Effect.sleep(this.pullWait.interval);
    }
  }

  override *install(input: Parameters<ISkillFiles["install"]>[0]): Effect.fn.Return<Installed, SkillFilesFailure | SkillChangedError> {
    for (const { skill } of [...input.edited, ...input.deleted]) {
      if (!fs.existsSync(path.join(this.root, skill, "SKILL.md"))) continue;
      const maybeUnpulled = yield* this.unpulledEdit(skill);
      if (Option.isSome(maybeUnpulled)) {
        const { machine, at } = maybeUnpulled.value;
        const reason = `skill ${skill} has a synced edit from ${machine} at ${new Date(at).toISOString()} that this copy has not pulled yet`;
        return yield* Effect.fail(new SkillFilesError({ reason }));
      }
    }
    return yield* super.install(input);
  }

  *syncedUp(): Effect.fn.Return<boolean, SkillFilesError> {
    for (const { name, maybeEdit } of yield* this.listNow()) {
      const dir = path.join(this.root, name);
      if (!fs.existsSync(path.join(dir, "SKILL.md"))) return false;
      if (Option.exists(maybeEdit, ({ at }) => secondOf(at) > secondOf(newestEdit(dir)))) return false;
    }
    return true;
  }

  *confirmSynced(input: Parameters<ISkillFiles["confirmSynced"]>[0]): Effect.fn.Return<string, SkillFilesFailure | SkillChangedError> {
    const { skill, since, afterSha } = input;
    for (let tries = 0; tries < 10; tries++) {
      // The list shows seconds; an edit in the same second as the install counts.
      const maybeEdit = Option.filter(findSyncedEdit(yield* this.listNow(), skill), ({ at }) => secondOf(at) >= secondOf(since));
      if (Option.isSome(maybeEdit)) {
        const { sha } = yield* this.skillText(skill);
        const { machine, line } = maybeEdit.value;
        const reason = `skill ${skill} no longer holds the installed text: an edit from ${machine} replaced it`;
        return sha === afterSha ? line : yield* Effect.fail(new SkillChangedError({ skill, reason }));
      }
      yield* Effect.sleep("15 seconds");
    }
    return yield* Effect.fail(
      new SkillFilesError({ reason: `the synced list never showed ${skill} edited after the install at ${new Date(since).toISOString()}` }),
    );
  }
}

/** The latest modification time (unix ms) of any file skill-sync copies in a folder: none under a name starting with a dot. */
const newestEdit = (dir: string): number =>
  fs
    .readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter(
      (e) =>
        e.isFile() &&
        !path
          .relative(dir, path.join(e.parentPath, e.name))
          .split(path.sep)
          .some((part) => part.startsWith(".")),
    )
    .reduce((latest, e) => Math.max(latest, fs.statSync(path.join(e.parentPath, e.name)).mtimeMs), 0);

/** How long an install waits for this copy to pull a synced edit of the skill it has not pulled yet: `tries` more reads of the list, `interval` apart. */
export interface PullWait {
  readonly tries: number;
  readonly interval: Duration.Input;
}

/** Two minutes: an edit another machine pushes normally reaches this copy within seconds; one still missing after that is left to the item's next run. */
const PULL_WAIT: PullWait = { tries: 8, interval: "15 seconds" };

export const SkillFilesLive = (input: { readonly root: string; readonly syncedSkills: SyncedSkills }, pullWait: PullWait = PULL_WAIT) =>
  Layer.succeed(SkillFiles, new SkillFolder(input.root, input.syncedSkills, pullWait));
