import { AgentRunner, FileStore } from "./platform"
import { Effect } from "effect"
import { evalCasesFolder } from "./calibrate"
import { type DraftFile, itemCase, roundFile, SAMPLES, testedVersions } from "./draft-prompts"
import { RefinementMachine, jsonFile, readJson } from "./env"
import { type EvalCase, readCases, writerPrompt, writerSystem } from "./evals/cases"
import { SkillFiles } from "./skills/skill-text"
import { guarded, RETRIES, step, write } from "./steps-shared"

/** Writer calls at once. */
const WRITERS_AT_ONCE = 4

/** One reply a writer wrote: which case, which version of the skill, which sample. */
export interface WrittenReply { readonly case: typeof EvalCase.Type; readonly version: number; readonly sample: number; readonly reply: string }

/** Every (case, version, sample) to write: version 0 is the current text, then each candidate that applies under its number from Draft. */
const abJobs = (input: { readonly reply: Pick<DraftFile, "candidates">; readonly drafted: Parameters<typeof testedVersions>[0]["drafted"]; readonly current: string; readonly cases: ReadonlyArray<typeof EvalCase.Type> }) => {
  const versions = [{ version: 0, text: input.current }, ...testedVersions(input)]
  return input.cases.flatMap((c) => versions.flatMap(({ version, text }) => Array.from({ length: SAMPLES }, (_, sample) => ({ c, version, text, sample }))))
}

/** A/B for one round: the generative model writes the reply under the current text and each candidate, two samples each; a round drafted on the same text reuses the current text's replies. */
export const ab = step.agent({
  endStates: ["written", "waitingOnService", "failed"],
  access: { services: [AgentRunner, SkillFiles, FileStore, RefinementMachine] },
  retries: RETRIES,
  run: function* (task) {
    return yield* guarded(function* () {
      const machine = yield* RefinementMachine
      const round = task.fields.round
      const drafted = task.fields.draft
      if (drafted === null) return yield* Effect.fail("Draft has not run on this item")
      const reply = yield* readJson<DraftFile>(task.files, drafted.file)
      const current = (yield* (yield* SkillFiles).skillText(drafted.skill)).text
      const all = yield* readCases(evalCasesFolder(machine.skillsRoot))
      const cases = [...all.filter((c) => (task.fields.chosenCases ?? []).includes(c.id)), itemCase(reply, `this item (${task.fields.item})`)]
      const kept = task.fields.currentText
      const reused = kept !== null && kept.sha === drafted.draftedOn ? (yield* readJson<ReadonlyArray<WrittenReply>>(task.files, kept.replies)).filter((w) => w.version === 0) : []
      const jobs = abJobs({ reply, drafted, current, cases }).filter((j) => reused.length === 0 || j.version !== 0)
      const written = yield* Effect.forEach(jobs, (j) => Effect.gen(function* () {
        const text = yield* write({ instructions: writerSystem(drafted.skill, j.text), prompt: writerPrompt(j.c) })
        return { case: j.c, version: j.version, sample: j.sample, reply: text }
      }), { concurrency: WRITERS_AT_ONCE })
      const fileName = roundFile("replies", round)
      return { endState: "written" as const, files: [jsonFile(fileName, [...reused, ...written])], note: `${written.length} replies written${reused.length > 0 ? `, ${reused.length} reused` : ""}` }
    })
  },
})
