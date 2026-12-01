import { FileStore } from "./platform"
import { Effect, Result } from "effect"
import fs from "node:fs"
import path from "node:path"
import { evalCasesFolder } from "./calibrate"
import { checkCandidate } from "./check-candidate"
import { type DraftFile, itemCase } from "./draft-prompts"
import { fileNamed, jsonFile, RefinementMachine } from "./env"
import { type EvalCase, nextCaseFile } from "./evals/cases"
import { Jev } from "./jev/interface"
import { type Judged, rank } from "./judge"
import { applyEdits, shaOf, type SkillChangedError, SkillFiles } from "./skills/skill-text"
import { errorText, guarded, JevSpend, RETRIES, step } from "./steps-shared"

/** Installs per item on the skill's latest text, when an edit lands while one is being written or replaces it afterwards. */
const INSTALL_TRIES = 3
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
}): Result.Result<{ readonly candidate: DraftFile["candidates"][number]; readonly number: number }, string> => {
  if (shaOf(input.draftBytes) !== input.draftSha) return Result.fail("the draft file isn't the one Draft recorded on this task")
  if (shaOf(input.judgedText) !== input.rankedSha) return Result.fail("the verdicts file isn't the one Judge recorded on this task")
  const recomputed = rank((JSON.parse(input.judgedText) as { readonly judged: ReadonlyArray<Judged> }).judged)
  if (recomputed.winner === null || recomputed.winner !== input.winner) return Result.fail(`the verdicts rank ${recomputed.winner ?? "nothing"} first, not the recorded winner ${input.winner ?? "none"}`)
  const candidate = input.draft.candidates[recomputed.winner - 1]
  return candidate === undefined ? Result.fail(`Draft wrote no candidate ${recomputed.winner}`) : Result.succeed({ candidate, number: recomputed.winner })
}

/** What an install may write, checked in code: the skill is synced, the sizes are bounded and the names stay in their folders. Pure. */
export const refusalOf = (input: {
  readonly skillsRoot: string
  readonly skill: string
  readonly beforeBytes: number
  readonly newText: string
  readonly history: string
  readonly example: { readonly name: string; readonly text: string }
  readonly caseFile: string
}): string | undefined => {
  if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(input.skill)) return `${input.skill} is no skill name`
  if (path.dirname(path.join(input.skillsRoot, input.skill)) !== path.resolve(input.skillsRoot)) return `${input.skill} isn't a folder of the skills folder`
  if (!fs.existsSync(path.join(input.skillsRoot, input.skill, "SKILL.md"))) return `there is no synced skill ${input.skill}`
  const bytes = Buffer.byteLength(input.newText)
  if (bytes > MAX_SKILL_BYTES) return `the skill would hold ${bytes} bytes, over ${MAX_SKILL_BYTES}`
  if (bytes - input.beforeBytes > MAX_GROWTH_BYTES) return `the skill would grow by ${bytes - input.beforeBytes} bytes in one change, over ${MAX_GROWTH_BYTES}`
  if (Buffer.byteLength(input.history) > MAX_HISTORY_BYTES) return "its history entry is too long"
  if (!EXAMPLE_NAME.test(input.example.name)) return `${input.example.name} is no example file name`
  if (Buffer.byteLength(input.example.text) > MAX_EXAMPLE_BYTES) return "its example is too long"
  if (!/^case-\d+\.json$/.test(input.caseFile)) return `${input.caseFile} is no A/B case file name`
  return undefined
}

/**
 * Installs the winner on the skill's text as it is now, which may hold edits made since Draft read it: the winner's exact
 * replacements are applied to that text, so every edit outside the lines it replaces is kept. On rebased text the
 * rule-deletion check runs again. An edit landing during the install, or one from another machine replacing it afterwards,
 * rebases it again, up to `INSTALL_TRIES` times. A winner whose lines another edit has changed no longer applies, and the
 * item's next run drafts on the new text. What limits it is code here: which skill and files, how much, the rule-deletion
 * gate and the winner recomputed from the verdicts.
 */
export const install = step.code({
  endStates: ["installed", "noLongerApplies", "waitingOnService", "failed"],
  access: { services: [Jev, SkillFiles, FileStore, RefinementMachine] },
  retries: RETRIES,
  run: function* (task) {
    return yield* guarded(function* () {
      const machine = yield* RefinementMachine
      const spend = new JevSpend()
      const files = yield* SkillFiles
      const store = yield* FileStore
      const { draft: drafted, ranked } = task.fields
      if (drafted === null || ranked === null) return yield* Effect.fail("Draft and Judge have not run on this item")
      const draftText = new TextDecoder().decode(yield* store.read(yield* fileNamed(task.files, drafted.file)))
      const judgedText = new TextDecoder().decode(yield* store.read(yield* fileNamed(task.files, ranked.file)))
      const draft = JSON.parse(draftText) as DraftFile
      const found = winnerOf({ draft, draftBytes: draftText, draftSha: drafted.sha, judgedText, rankedSha: ranked.sha, winner: ranked.winner })
      if (Result.isFailure(found)) return yield* Effect.fail(found.failure)
      const { candidate, number } = found.success
      if (draft.skill !== drafted.skill) return yield* Effect.fail("the draft's skill isn't the recorded one")
      // Chosen once, so a retry rewrites this case instead of taking the next free number.
      const caseFile = nextCaseFile(fs.readdirSync(evalCasesFolder(machine.skillsRoot)))
      const evalCase: typeof EvalCase.Type = itemCase(draft, caseFile.replace(/\.json$/, ""))
      for (let tries = 1; ; tries++) {
        const current = yield* files.skillText(drafted.skill)
        const rebased = current.sha !== drafted.draftedOn
        const checked = rebased
          ? yield* checkCandidate(spend, { current: current.text, elsewhere: (yield* files.sections()).filter((x) => x.skill !== drafted.skill).map((x) => x.text).join("\n"), edits: candidate.edits })
          : { applies: true, why: "applies" }
        if (!checked.applies) return { endState: "noLongerApplies" as const, note: `skill ${drafted.skill} changed since Draft, and the winner, candidate ${number}, no longer applies to it: ${checked.why}` }
        const newText = Result.getOrThrow(applyEdits(current.text, candidate.edits))
        const refused = refusalOf({ skillsRoot: machine.skillsRoot, skill: drafted.skill, beforeBytes: Buffer.byteLength(current.text), newText, history: draft.history, example: draft.example, caseFile })
        if (refused !== undefined) return yield* Effect.fail(`Install refuses candidate ${number}: ${refused}`)
        const before = machine.now() * 1000
        const attempt = yield* Effect.result(Effect.gen(function* () {
          const installed = yield* files.install({ skill: drafted.skill, onSha: current.sha, newText, history: draft.history, example: draft.example, evalCase: { file: caseFile, json: JSON.stringify(evalCase, null, 1) } })
          const syncListLine = yield* files.confirmSynced({ skill: drafted.skill, since: before, afterSha: installed.afterSha })
          return { installed, syncListLine }
        }))
        if (Result.isFailure(attempt)) {
          const failure = attempt.failure as unknown
          if (typeof failure === "object" && failure !== null && (failure as SkillChangedError)._tag === "SkillChangedError" && tries < INSTALL_TRIES) continue
          return yield* Effect.fail(typeof failure === "object" && failure !== null && "reason" in failure ? String((failure as { readonly reason: unknown }).reason) : errorText(failure))
        }
        const { installed, syncListLine } = attempt.success
        const record = { skill: installed.skill, rule: candidate.summary, wordsBefore: installed.wordsBefore, wordsAfter: installed.wordsAfter, files: installed.files.map((f) => path.relative(machine.skillsRoot, f)), rebased, syncListLine }
        // The install record on this machine, where the skill's own rules look for it.
        const folder = path.join(machine.cacheRoot, "installed")
        fs.mkdirSync(folder, { recursive: true })
        fs.writeFileSync(path.join(folder, `${path.basename(task.fields.item)}.json`), JSON.stringify({ item: task.fields.item, rule: candidate.summary, draftedOn: drafted.draftedOn, rebased, ...installed, syncListLine, at: new Date().toISOString() }, null, 1))
        return {
          endState: "installed" as const,
          fields: { installed: record },
          files: [jsonFile("installed.json", record)],
          note: `installed in ${installed.skill} (${installed.wordsBefore} to ${installed.wordsAfter} words)${spend.line ? `; ${spend.line}` : ""}`,
        }
      }
    })
  },
})
