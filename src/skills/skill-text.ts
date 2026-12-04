/**
 * THE SYNCED SKILLS AS THIS WORKFLOW READS AND CHANGES THEM: each skill's text and its sections, its example names, and
 * the one write that installs a change. skill-sync copies whatever is installed here to every machine; this module only
 * reads skill-sync's synced list (`SyncedSkills`), before an install and after it.
 */
import { Context, Data, Effect, Result } from 'effect';
/** A synced skill as skill-sync's server lists it: the only part of skill-sync's wire shapes this package needs. */
export interface ListedSkill { readonly name: string; readonly files: number; readonly editedAt: number | null; readonly editedBy: string | null }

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

/** What an install wrote, for its record. */
export interface Installed {
  readonly skill: string;
  readonly beforeSha: string;
  readonly afterSha: string;
  readonly wordsBefore: number;
  readonly wordsAfter: number;
  /** The files it wrote, as paths within the synced skills (`jive/SKILL.md`). */
  readonly files: ReadonlyArray<string>;
}

export class SkillFilesError extends Data.TaggedError('SkillFilesError')<{ readonly reason: string }> {}

/**
 * The skill's text is no longer the text a change was built on: an edit made here, or pulled from another machine, landed
 * while the change was being written, or replaced it afterwards. The caller builds the change again on the new text.
 */
export class SkillChangedError extends Data.TaggedError('SkillChangedError')<{ readonly skill: string; readonly reason: string }> {}

export const shaOf = (text: string): string => new Bun.CryptoHasher('sha256').update(text).digest('hex');
export const words = (text: string): number => text.split(/\s+/).filter(Boolean).length;

/** A skill's sections: each `##` heading, and each `###` under it as `heading › subheading`. Pure. */
export const sectionsOf = (skill: string, text: string): ReadonlyArray<SkillSection> => {
  const out: Array<{ label: string; lines: string[] }> = [];
  let h2: string | null = null;
  for (const line of text.split('\n')) {
    const two = /^## (.+)$/.exec(line);
    const three = /^### (.+)$/.exec(line);
    if (two !== null) { h2 = two[1]!.trim(); out.push({ label: `${skill} § ${h2}`, lines: [] }); continue; }
    if (three !== null) { out.push({ label: `${skill} § ${h2 ?? '(top)'} › ${three[1]!.trim()}`, lines: [] }); continue; }
    out[out.length - 1]?.lines.push(line);
  }
  return out.map((s) => ({ skill, label: s.label, text: s.lines.join('\n').trim() })).filter((s) => s.text.length > 0);
};

/**
 * The sections a section points to in another skill for its rules: each `skill` section N, or `skill` § N, it names, as
 * that skill's section N and the subsections under it. senior-swe § 1 › Communicating precisely opens "Reply shape, length,
 * links and **Blocked on you**: `agentic-collaboration` section 2", and Classify placed three Blocked on you items there
 * (2026-11-20), one of which installed its rule on that pointer line, apart from the rules it belongs with. Pure.
 */
export const pointedSections = (section: SkillSection, sections: ReadonlyArray<SkillSection>): ReadonlyArray<SkillSection> => {
  const prefixes = [...section.text.matchAll(/`([a-z0-9-]+)`(?:'s)? (?:section|§) ?(\d+[a-z]?)\b/g)]
    .filter((pointer) => pointer[1] !== section.skill)
    .map((pointer) => `${pointer[1]} § ${pointer[2]}.`);
  return sections.filter((s) => prefixes.some((prefix) => s.label.startsWith(prefix)));
};

/** A sentence as its words, without the markdown around them: bold, code ticks, list marks and spacing. Pure. */
const sentenceWords = (sentence: string): string => sentence.replace(/[*`_]/g, '').replace(/^\s*(?:[-+]|\d+[.)])\s+/, '').replace(/\s+/g, ' ').trim();

/** A text's sentences of four words or more, each as its words without the stop that ends it. Pure. */
const sentencesOf = (text: string): ReadonlyArray<string> => text.split('\n')
  .flatMap((line) => line.split(/(?<=[.!?:;])\s+(?=[*`"(A-Z])/))
  .map((sentence) => sentenceWords(sentence).replace(/[.!?:;]+$/, ''))
  .filter((sentence) => sentence.split(' ').length >= 4);

/**
 * The sentences a change takes out of a skill that no synced skill holds after it: each sentence of `before` found
 * neither in `after` nor in `elsewhere` (the other skills' text), compared by their words. A rule moved to another
 * skill in the same change is not one of them only if that skill's text already holds it, which a change to one skill
 * never writes: the 2026-11-20 move of a numbering rule out of senior-swe installed the deletion alone. Pure.
 */
export const sentencesRemoved = (input: { readonly before: string; readonly after: string; readonly elsewhere: string }): ReadonlyArray<string> => {
  const kept = sentenceWords(`${input.after}\n${input.elsewhere}`.split('\n').map(sentenceWords).join(' '));
  return [...new Set(sentencesOf(input.before))].filter((sentence) => !kept.includes(sentence));
};

/** A skill's length against the cap it states for itself ("**Cap: 200 lines.**"); none for a skill that states none. Pure. */
export const lineBudgetOf = (text: string): { readonly lines: number; readonly cap: number } | null => {
  const cap = /\*\*Cap: (\d+) lines\.\*\*/.exec(text);
  return cap === null ? null : { lines: text.split('\n').length - (text.endsWith('\n') ? 1 : 0), cap: Number(cap[1]) };
};

/** Applies each edit to `text`, refusing one whose `find` is missing or occurs more than once, or a result over the skill's own stated cap. Pure. */
export const applyEdits = (text: string, edits: ReadonlyArray<SkillEdit>): Result.Result<string, string> => {
  let out = text;
  for (const [i, e] of edits.entries()) {
    const first = out.indexOf(e.find);
    if (e.find.length === 0 || first < 0) return Result.fail(`edit ${i + 1}'s text to replace is not in the skill: ${e.find.slice(0, 120)}`);
    if (out.indexOf(e.find, first + 1) >= 0) return Result.fail(`edit ${i + 1}'s text to replace occurs more than once: ${e.find.slice(0, 120)}`);
    out = out.slice(0, first) + e.replace + out.slice(first + e.find.length);
  }
  const budget = lineBudgetOf(out);
  if (budget !== null && budget.lines > budget.cap) return Result.fail(`the skill would have ${budget.lines} lines, over its own cap of ${budget.cap}`);
  return Result.succeed(out);
};

/**
 * One hash of every synced skill's text: what Classify and Draft read, so an item parked on its last outcome runs again
 * once a skill it may draft on has changed (an install, or another machine's edit pulled).
 */
export const skillsTextShaOf = (skills: ReadonlyArray<{ readonly skill: string; readonly text: string }>): string => shaOf([...skills]
  .sort((a, b) => (a.skill < b.skill ? -1 : a.skill > b.skill ? 1 : 0))
  .map((s) => `${s.skill}\n${s.text}`)
  .join('\n'));

/** One A/B case file as the synced skills hold it: its name in `agentic-collaboration/evals/cases` and its text. */
export interface CaseFile {
  readonly name: string;
  readonly text: string;
}

export interface ISkillFiles {
  /** Every synced skill's sections. */
  readonly sections: () => Effect.fn.Return<ReadonlyArray<SkillSection>, SkillFilesError>;
  readonly skillText: (skill: string) => Effect.fn.Return<SkillText, SkillFilesError>;
  /** The names of a skill's example files (`examples/*.md`), which name their topics. */
  readonly exampleNames: (skill: string) => Effect.fn.Return<ReadonlyArray<string>, SkillFilesError>;
  /** The A/B case files (`agentic-collaboration/evals/cases/*`), by name. */
  readonly cases: () => Effect.fn.Return<ReadonlyArray<CaseFile>, SkillFilesError>;
  /** One hash of every synced skill's text (`skillsTextShaOf`). */
  readonly textSha: () => Effect.fn.Return<string, SkillFilesError>;
  /**
   * Installs a change: the skill's new text, then its history entry, its example file and its A/B case. skill-sync keeps
   * the later of two edits to a file and drops the other, so an install on a copy that has not pulled another machine's
   * edit would overwrite that edit everywhere: it first waits for this copy to pull the skill's latest synced edit. The
   * text is written only while the skill still has the text `newText` was built on (`onSha`), checked again just before
   * the write; otherwise it fails with `SkillChangedError` and writes nothing. Installing the same change again, after a
   * `SkillChangedError`, adds no second history entry, example or case.
   */
  readonly install: (input: {
    readonly skill: string;
    readonly onSha: string;
    readonly newText: string;
    readonly history: string;
    readonly example: { readonly name: string; readonly text: string };
    readonly evalCase: { readonly file: string; readonly json: string };
  }) => Effect.fn.Return<Installed, SkillFilesError | SkillChangedError>;
  /**
   * Waits until skill-sync's server lists the skill edited at or after `since` (unix ms), which means every machine pulls
   * the installed text, and checks the copy still holds `afterSha`; another machine's later edit that replaced it fails
   * with `SkillChangedError`. Gives the synced list's line for it.
   */
  readonly confirmSynced: (input: { readonly skill: string; readonly since: number; readonly afterSha: string }) => Effect.fn.Return<string, SkillFilesError | SkillChangedError>;
  /** Whether every skill this copy holds has pulled the latest edit the synced list shows for it. */
  readonly syncedUp: () => Effect.fn.Return<boolean, SkillFilesError>;
}

export class SkillFiles extends Context.Service<SkillFiles, ISkillFiles>()('SkillFiles') {}


/** The synced list as skill-sync's server holds it, read by the daemon this runs in. */
export type SyncedSkills = () => Promise<ReadonlyArray<ListedSkill>>;

/** A skill's last synced edit: when (unix ms) and on which machine, and the line naming it for an install's record. */
export interface SyncedEdit {
  readonly at: number;
  readonly machine: string;
  readonly line: string;
}

/** A skill's last synced edit in the synced list; none for a skill not on it or with no files yet. Pure. */
export const syncedEditOf = (skills: ReadonlyArray<ListedSkill>, skill: string): SyncedEdit | null => {
  const listed = skills.find((s) => s.name === skill);
  if (listed === undefined || listed.editedAt === null || listed.editedBy === null) return null;
  return { at: listed.editedAt, machine: listed.editedBy, line: `${skill}: ${listed.files} files, last edited ${new Date(listed.editedAt).toISOString()} on ${listed.editedBy}` };
};
