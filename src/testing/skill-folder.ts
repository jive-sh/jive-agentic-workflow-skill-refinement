/**
 * THE SYNCED SKILLS AS A SKILLS FOLDER ON THIS MACHINE HOLDS THEM, which skill-sync keeps in step with its service: the
 * implementation of `SkillFiles` the tests run the workflow on. The workflow itself reads and installs through skill-sync's
 * service (`SkillSyncServiceFilesLive`).
 */
import { Duration, Effect, Layer } from "effect"
import fs from "node:fs"
import path from "node:path"
import { type CaseFile, type Installed, type ISkillFiles, sectionsOf, shaOf, SkillChangedError, SkillFiles, SkillFilesError, type SkillSection, skillsTextShaOf, type SkillText, type SyncedEdit, syncedEditOf, type SyncedSkills, words } from "../skills/skill-text"

const attempt = <A>(what: string, f: () => A) => Effect.try({ try: f, catch: (e) => new SkillFilesError({ reason: `${what}: ${e instanceof Error ? e.message : String(e)}` }) });

class SkillFolder implements ISkillFiles {
  constructor(private readonly root: string, private readonly syncedSkills: SyncedSkills, private readonly pullWait: PullWait) {}

  private *syncedEdit(skill: string): Effect.fn.Return<SyncedEdit | null, SkillFilesError> {
    const skills = yield* Effect.tryPromise({ try: this.syncedSkills, catch: (e) => new SkillFilesError({ reason: `the synced list could not be read: ${e instanceof Error ? e.message : String(e)}` }) });
    return syncedEditOf(skills, skill);
  }

  *sections(): Effect.fn.Return<ReadonlyArray<SkillSection>, SkillFilesError> {
    const skills = yield* attempt('the skills folder could not be listed', () =>
      fs.readdirSync(this.root).filter((d) => !d.startsWith('.') && fs.existsSync(path.join(this.root, d, 'SKILL.md'))).sort());
    const out: SkillSection[] = [];
    for (const skill of skills) out.push(...sectionsOf(skill, (yield* this.skillText(skill)).text));
    return out;
  }

  *skillText(skill: string): Effect.fn.Return<SkillText, SkillFilesError> {
    const text = yield* attempt(`skill ${skill} could not be read`, () => fs.readFileSync(path.join(this.root, skill, 'SKILL.md'), 'utf8'));
    return { skill, text, sha: shaOf(text) };
  }

  *exampleNames(skill: string): Effect.fn.Return<ReadonlyArray<string>, SkillFilesError> {
    const dir = path.join(this.root, skill, 'examples');
    return yield* attempt(`skill ${skill}'s examples could not be listed`, () => (fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.endsWith('.md')).sort() : []));
  }

  *cases(): Effect.fn.Return<ReadonlyArray<CaseFile>, SkillFilesError> {
    const dir = path.join(this.root, 'agentic-collaboration', 'evals', 'cases');
    return yield* attempt('the A/B cases could not be read', () => (fs.existsSync(dir) ? fs.readdirSync(dir).sort().map((name) => ({ name, text: fs.readFileSync(path.join(dir, name), 'utf8') })) : []));
  }

  *textSha(): Effect.fn.Return<string, SkillFilesError> {
    const skills = yield* attempt('the skills folder could not be listed', () =>
      fs.readdirSync(this.root).filter((d) => !d.startsWith('.') && fs.existsSync(path.join(this.root, d, 'SKILL.md'))));
    const texts: Array<{ readonly skill: string; readonly text: string }> = [];
    for (const skill of skills) texts.push(yield* this.skillText(skill));
    return skillsTextShaOf(texts);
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
    const unpulled = yield* this.unpulledEdit(input.skill);
    if (unpulled !== null) return yield* Effect.fail(new SkillFilesError({ reason: `skill ${input.skill} has a synced edit from ${unpulled.machine} at ${new Date(unpulled.at).toISOString()} that this copy has not pulled yet` }));
    const before = yield* this.skillText(input.skill);
    const changed = () => new SkillChangedError({ skill: input.skill, reason: `skill ${input.skill} changed while the change was being made on it` });
    if (before.sha !== input.onSha) return yield* Effect.fail(changed());
    const dir = path.join(this.root, input.skill);
    const skillFile = path.join(dir, 'SKILL.md');
    const historyFile = path.join(dir, 'history.md');
    const exampleFile = path.join(dir, 'examples', input.example.name);
    const caseFile = path.join(this.root, 'agentic-collaboration', 'evals', 'cases', input.evalCase.file);
    /** A file this change writes may already hold what it writes, from an earlier try of the same install; any other content is not its own. */
    const holdsOther = (file: string, text: string) => fs.existsSync(file) && fs.readFileSync(file, 'utf8') !== text;
    yield* attempt('the change could not be written', () => {
      if (holdsOther(exampleFile, input.example.text)) throw new Error(`example ${input.example.name} already exists`);
      if (holdsOther(caseFile, input.evalCase.json)) throw new Error(`A/B case ${input.evalCase.file} already exists`);
    });
    // Written beside it, then renamed over it, so no reader ever sees half a skill; the text is checked once more right
    // before the rename, so an edit that landed while the change was being made is never overwritten.
    const next = `${skillFile}.installing`;
    const landed = yield* attempt('the change could not be written', () => {
      fs.writeFileSync(next, input.newText);
      if (shaOf(fs.readFileSync(skillFile, 'utf8')) !== input.onSha) {
        fs.rmSync(next);
        return false;
      }
      fs.renameSync(next, skillFile);
      return true;
    });
    if (!landed) return yield* Effect.fail(changed());
    yield* attempt('the change could not be written', () => {
      const history = input.history.trim();
      if (!fs.readFileSync(historyFile, 'utf8').includes(history)) fs.appendFileSync(historyFile, `\n${history}\n`);
      fs.mkdirSync(path.dirname(exampleFile), { recursive: true });
      fs.writeFileSync(exampleFile, input.example.text);
      fs.writeFileSync(caseFile, input.evalCase.json);
    });
    return { skill: input.skill, beforeSha: before.sha, afterSha: shaOf(input.newText), wordsBefore: words(before.text), wordsAfter: words(input.newText), files: [skillFile, historyFile, exampleFile, caseFile].map((file) => path.relative(this.root, file)) };
  }

  *syncedUp(): Effect.fn.Return<boolean, SkillFilesError> {
    const skills = yield* Effect.tryPromise({ try: this.syncedSkills, catch: (e) => new SkillFilesError({ reason: `the synced list could not be read: ${e instanceof Error ? e.message : String(e)}` }) });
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

export const SkillFilesLive = (input: { readonly root: string; readonly syncedSkills: SyncedSkills; readonly pullWait?: PullWait }) =>
  Layer.succeed(SkillFiles, new SkillFolder(input.root, input.syncedSkills, input.pullWait ?? PULL_WAIT));
