import { Effect, Result } from "effect"
import { type DraftReply, rank } from "./refinement"
import { readSkillsNow, changeOf, type InstallCheckpoint } from "./refinement/change"
import { nextCaseFile } from "./evals/cases"
import { shaOf, SkillFiles } from "./skills/skill-text"

type DraftFile = DraftReply & {readonly skill: string; readonly draftedOn: string; readonly raw: string}
/** The most a skill may grow in one install, and the most bytes a skill's text may have: code's own limit on what a worker can write. */
const MAX_GROWTH_BYTES = 12_000
const MAX_SKILL_BYTES = 400_000
const MAX_EXAMPLE_BYTES = 40_000
const MAX_HISTORY_BYTES = 12_000

/** An example's or case's file name: plain words, so it never leaves its folder. */
const EXAMPLE_NAME = /^[a-z0-9][a-z0-9-]{0,100}\.md$/

/** The candidate Install writes, or why it may not: the recorded draft and verdict files must be the ones this task's steps recorded, and the winner must be what those verdicts rank first. Pure of writes. */
export const winnerOf = (input: {
  readonly draft: DraftFile
  readonly draftBytes: string
  readonly draftSha: string
  readonly judgedText: string
  readonly rankedSha: string
  readonly winner: number | null
  readonly wordsAfter?: ReadonlyMap<number,number>
}): Result.Result<{ readonly candidate: DraftFile["candidates"][number]; readonly number: number }, string> => {
  if (shaOf(input.draftBytes) !== input.draftSha) return Result.fail("the draft file isn't the one Draft recorded on this task")
  if (shaOf(input.judgedText) !== input.rankedSha) return Result.fail("the verdicts file isn't the one Judge recorded on this task")
  const recomputed = rank({ judged: (JSON.parse(input.judgedText) as Parameters<typeof rank>[0]).judged, ...(input.wordsAfter && {wordsAfter: input.wordsAfter}) })
  if (recomputed.winner === null || recomputed.winner !== input.winner) return Result.fail(`the verdicts rank ${recomputed.winner ?? "nothing"} first, not the recorded winner ${input.winner ?? "none"}`)
  const candidate = input.draft.candidates[recomputed.winner - 1]
  return candidate === undefined ? Result.fail(`Draft wrote no candidate ${recomputed.winner}`) : Result.succeed({ candidate, number: recomputed.winner })
}

/** What an install may write, checked in code: the sizes are bounded and the names stay in their folders. That the skill is synced, `SkillFiles` checks as it reads it. Pure. */
export const refusalOf = (input: {
  readonly skill: string
  readonly beforeBytes: number
  readonly newText: string
  readonly history: string
  readonly example: { readonly name: string; readonly text: string }
  readonly caseFile: string
}): string | undefined => {
  if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(input.skill)) return `${input.skill} is no skill name`
  const bytes = Buffer.byteLength(input.newText)
  if (bytes > MAX_SKILL_BYTES) return `the skill would hold ${bytes} bytes, over ${MAX_SKILL_BYTES}`
  if (bytes - input.beforeBytes > MAX_GROWTH_BYTES) return `the skill would grow by ${bytes - input.beforeBytes} bytes in one change, over ${MAX_GROWTH_BYTES}`
  if (Buffer.byteLength(input.history) > MAX_HISTORY_BYTES) return "its history entry is too long"
  if (!EXAMPLE_NAME.test(input.example.name)) return `${input.example.name} is no example file name`
  if (Buffer.byteLength(input.example.text) > MAX_EXAMPLE_BYTES) return "its example is too long"
  if (!/^case-\d+\.json$/.test(input.caseFile)) return `${input.caseFile} is no A/B case file name`
  return undefined
}

/** Save the selected sources before the platform hands Install to a worker. */
export const checkpointFor = (primary: string, draft: DraftReply, winner: number | null) => Effect.gen(function* () {
  const candidate = winner === null ? undefined : draft.candidates[winner - 1]
  if (candidate === undefined) return yield* Effect.fail("A winner must be recorded before install")
  const now = yield* readSkillsNow()
  const change = changeOf({now, primary, candidate})
  if (Result.isFailure(change)) return undefined
  const {edited, created, deleted, examples} = change.success
  const files = yield* SkillFiles
  const caseFile = nextCaseFile(yield* files.caseNames())
  for (const [skill, newText] of [...edited, ...created]) {
    const why = refusalOf({skill, beforeBytes: Buffer.byteLength(now.texts.get(skill)?.text ?? ""), newText,
      history:draft.history, example:draft.example, caseFile})
    if (why) return yield* Effect.fail(why)
  }
  for (const example of examples) {
    if (!EXAMPLE_NAME.test(example.name) || Buffer.byteLength(example.text ?? "") > MAX_EXAMPLE_BYTES)
      return yield* Effect.fail("Invalid example " + example.name)
  }
  return {
    at: Date.now(), caseFile,
    exampleSources: yield* Effect.forEach(examples, ({skill,name}) => Effect.gen(function* () {
      const sha = now.examples.get(skill)?.has(name) ? shaOf(yield* files.exampleText({skill,name})) : null
      return {skill,name,sha}
    })),
    sources: [...new Set([...edited.keys(), ...deleted, ...created.keys(), ...examples.map(e => e.skill)])].map(skill => ({
      skill, text: now.texts.get(skill)?.text ?? null,
      afterSha: deleted.has(skill) ? null : shaOf(edited.get(skill) ?? created.get(skill) ?? now.texts.get(skill)!.text),
      examples: [...(now.examples.get(skill) ?? [])],
    })),
  } satisfies InstallCheckpoint
})
