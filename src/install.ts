import { Array, Effect, Option, pipe, Result, Schema } from "effect";
import { type DraftReply, rank } from "./refinement";
import { type Candidate, readSkillsNow, changeOf, type InstallCheckpoint } from "./refinement/change";
import { nextCaseFile } from "./evals/cases";
import { shaOf, SkillFiles } from "./skills/skill-text";

/** The most a skill may grow in one install, and the most bytes a skill's text may have: code's own limit on what a worker can write. */
const MAX_GROWTH_BYTES = 12_000;
const MAX_SKILL_BYTES = 400_000;
const MAX_EXAMPLE_BYTES = 40_000;
const MAX_HISTORY_BYTES = 12_000;

/** An example's or case's file name: plain words, so it never leaves its folder. */
const EXAMPLE_NAME = /^[a-z0-9][a-z0-9-]{0,100}\.md$/;

/** What ranking the recorded verdicts again reads of them. */
const Verdicts = Schema.fromJsonString(
  Schema.Struct({
    judged: Schema.Array(Schema.Struct({ caseId: Schema.String, version: Schema.Finite, pass: Schema.Boolean, score: Schema.Finite })),
  }),
);

const candidateAt = (candidates: ReadonlyArray<Candidate>, number: number): Option.Option<Candidate> => Array.get(candidates, number - 1);

/**
 * The candidate Install writes, or why it may not: the recorded draft and verdict files must be the ones this task's steps
 * recorded, and the winner must be what those verdicts rank first. Pure of writes.
 */
export const winnerOf = (input: {
  readonly candidates: ReadonlyArray<Candidate>;
  readonly draftBytes: string;
  readonly draftSha: string;
  readonly judgedText: string;
  readonly rankedSha: string;
  readonly maybeWinner: Option.Option<number>;
  readonly wordsAfter: ReadonlyMap<number, number>;
}): Result.Result<{ readonly candidate: Candidate; readonly number: number }, string> => {
  if (shaOf(input.draftBytes) !== input.draftSha) return Result.fail("the draft file isn't the one Draft recorded on this task");
  if (shaOf(input.judgedText) !== input.rankedSha) return Result.fail("the verdicts file isn't the one Judge recorded on this task");
  const { judged } = Schema.decodeUnknownSync(Verdicts)(input.judgedText);
  const { winner: maybeRanked } = rank({ judged, wordsAfter: input.wordsAfter });
  const named = (maybeNumber: Option.Option<number>, none: string) => Option.match(maybeNumber, { onNone: () => none, onSome: String });
  return pipe(
    Option.filter(maybeRanked, (number) => Option.contains(input.maybeWinner, number)),
    Result.fromOption(() => `the verdicts rank ${named(maybeRanked, "nothing")} first, not the recorded winner ${named(input.maybeWinner, "none")}`),
    Result.flatMap((number) =>
      Result.map(
        Result.fromOption(candidateAt(input.candidates, number), () => `Draft wrote no candidate ${number}`),
        (candidate) => ({ candidate, number }),
      ),
    ),
  );
};

/**
 * Why an install may not write this, if it may not: the sizes are bounded and the names stay in their folders. That the skill
 * is synced, `SkillFiles` checks as it reads it. Pure.
 */
export const findRefusal = (input: {
  readonly skill: string;
  readonly beforeBytes: number;
  readonly newText: string;
  readonly history: string;
  readonly example: { readonly name: string; readonly text: string };
  readonly caseFile: string;
}): Option.Option<string> => {
  const bytes = Buffer.byteLength(input.newText);
  const growth = bytes - input.beforeBytes;
  const checks = [
    { isMet: /^[a-z0-9][a-z0-9-]{0,63}$/.test(input.skill), refusal: `${input.skill} is no skill name` },
    { isMet: bytes <= MAX_SKILL_BYTES, refusal: `the skill would hold ${bytes} bytes, over ${MAX_SKILL_BYTES}` },
    { isMet: growth <= MAX_GROWTH_BYTES, refusal: `the skill would grow by ${growth} bytes in one change, over ${MAX_GROWTH_BYTES}` },
    { isMet: Buffer.byteLength(input.history) <= MAX_HISTORY_BYTES, refusal: "its history entry is too long" },
    { isMet: EXAMPLE_NAME.test(input.example.name), refusal: `${input.example.name} is no example file name` },
    { isMet: Buffer.byteLength(input.example.text) <= MAX_EXAMPLE_BYTES, refusal: "its example is too long" },
    { isMet: /^case-\d+\.json$/.test(input.caseFile), refusal: `${input.caseFile} is no A/B case file name` },
  ];
  return Option.map(
    Array.findFirst(checks, ({ isMet }) => !isMet),
    ({ refusal }) => refusal,
  );
};

/**
 * The selected sources, saved before the platform hands Install to a worker; none when the winner no longer applies to the
 * skills as they are, which Install then finds itself.
 */
export const checkpointFor = (input: { readonly primary: string; readonly draft: DraftReply; readonly maybeWinner: Option.Option<number> }) =>
  Effect.gen(function* () {
    const { primary, draft } = input;
    const candidate = yield* Effect.fromOption(
      Option.flatMap(input.maybeWinner, (winner) => candidateAt(draft.candidates, winner)),
      () => "A winner must be recorded before install",
    );
    const now = yield* readSkillsNow();
    const change = changeOf({ now, primary, candidate });
    if (Result.isFailure(change)) return Option.none();
    const { edited, created, deleted, examples } = change.success;
    const files = yield* SkillFiles;
    const caseFile = nextCaseFile(yield* files.caseNames());
    const findText = (skill: string) => Option.map(Option.fromUndefinedOr(now.texts.get(skill)), ({ text }) => text);
    const exampleNames = (skill: string) => Option.getOrElse(Option.fromUndefinedOr(now.examples.get(skill)), () => new Set<string>());
    for (const [skill, newText] of [...edited, ...created]) {
      const beforeBytes = Buffer.byteLength(Option.getOrElse(findText(skill), () => ""));
      const maybeRefusal = findRefusal({ skill, beforeBytes, newText, history: draft.history, example: draft.example, caseFile });
      if (Option.isSome(maybeRefusal)) return yield* Effect.fail(maybeRefusal.value);
    }
    for (const { name, text } of examples) {
      if (!EXAMPLE_NAME.test(name) || Option.exists(text, (written) => Buffer.byteLength(written) > MAX_EXAMPLE_BYTES))
        return yield* Effect.fail("Invalid example " + name);
    }
    /** A skill's text once the change is made; none for one it deletes. */
    const findTextAfter = (skill: string) =>
      pipe(
        Option.fromUndefinedOr(edited.get(skill)),
        Option.orElse(() => Option.fromUndefinedOr(created.get(skill))),
        Option.orElse(() => findText(skill)),
        Option.filter(() => !deleted.has(skill)),
      );
    const checkpoint: InstallCheckpoint = {
      at: Date.now(),
      caseFile,
      exampleSources: yield* Effect.forEach(examples, ({ skill, name }) =>
        Effect.gen(function* () {
          const maybeSha = exampleNames(skill).has(name) ? Option.some(shaOf(yield* files.exampleText({ skill, name }))) : Option.none();
          return { skill, name, sha: maybeSha };
        }),
      ),
      sources: [...new Set([...edited.keys(), ...deleted, ...created.keys(), ...examples.map((e) => e.skill)])].map((skill) => ({
        skill,
        text: findText(skill),
        afterSha: Option.map(findTextAfter(skill), shaOf),
        examples: [...exampleNames(skill)],
      })),
    };
    return Option.some(checkpoint);
  });
