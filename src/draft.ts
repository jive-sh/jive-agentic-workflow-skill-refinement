import { AgentRunner, FileStore } from "./platform"
import { Effect } from "effect"
import { checkCandidate } from "./check-candidate"
import { RefinementMachine, jsonFile, readJson, readText } from "./env"
import { type DraftFile, DraftReply, draftPrompt, draftSystem, OWNING_SKILL, DRAFT_ROUNDS, RevisedCandidates, reviseDraftPrompt, roundFile } from "./draft-prompts"
import { Jev } from "./jev/interface"
import { decodeModelJson, guarded, JevSpend, RETRIES, step, write } from "./steps-shared"
import { lineBudgetOf, SkillFiles, shaOf, type SkillEdit } from "./skills/skill-text"

/** The notes a run writes on a task, as Draft reads them: what its steps said before, oldest first, the most recent last. */
const earlierNotes = (notes: ReadonlyArray<{ readonly note: string }>): string => notes.slice(-12).map((n) => `- ${n.note.slice(0, 600)}`).join("\n")

/**
 * Draft for one round. The first writes the candidates, history entry, example and case; the second, given why the first
 * round's replies failed, writes new candidates only, keeping that round's history, example and case. A round whose
 * candidates none apply drafts again, reading why, until the last.
 */
export const draft = step.agent({
  activity: {
    title: "Draft changes",
    description: "Propose edits and check that they apply without deleting a rule.",
    question: "Can any candidate be tested?",
  },
  endStates: ["drafted", "draftAgain", "noneApplied", "failed"],
  access: { services: [AgentRunner, Jev, SkillFiles, FileStore, RefinementMachine] },
  retries: RETRIES,
  run: function* (task) {
    return yield* guarded(function* () {
      const spend = new JevSpend()
      const files = yield* SkillFiles
      const round = task.fields.round
      const classified = task.fields.classified
      if (classified === null) return yield* Effect.fail("Classify has not run on this item")
      const target = yield* files.skillText(classified.skill)
      const howToChange = (yield* files.skillText(OWNING_SKILL)).text
      const earlierTries = task.fields.earlierTries ? yield* readText(task.files, "earlier-tries.md") : ""
      const context = {
        itemText: yield* readText(task.files, "item.md"),
        section: classified.section, sectionConfidence: classified.sectionConfidence, kind: classified.kind,
        notes: [earlierTries, earlierNotes(task.notes)].filter(Boolean).join("\n"),
        examples: yield* files.exampleNames(classified.skill),
        skill: classified.skill, skillText: target.text, budget: lineBudgetOf(target.text),
      }
      const previous = round === 1 ? null : yield* readJson<DraftFile>(task.files, roundFile("draft", round - 1))
      const written = yield* write({
        instructions: draftSystem(howToChange),
        prompt:
          previous === null
            ? draftPrompt(context)
            : reviseDraftPrompt({ ...context, evalCase: previous.eval_case, tried: task.fields.draft?.candidates ?? [], whyNoneWon: task.fields.previousWhy ?? "" }),
      })
      const reply: DraftReply =
        previous === null
          ? yield* decodeModelJson(DraftReply, written, "the draft")
          : { ...previous, candidates: (yield* decodeModelJson(RevisedCandidates, written, `round ${round}'s draft`)).candidates }
      const elsewhere = (yield* files.sections()).filter((x) => x.skill !== classified.skill).map((x) => x.text).join("\n")
      const checked: Array<{ summary: string; applies: boolean; why: string }> = []
      for (const c of reply.candidates) checked.push({ summary: c.summary, ...(yield* checkCandidate(spend, { current: target.text, elsewhere, edits: c.edits as ReadonlyArray<SkillEdit> })) })
      const record: DraftFile = { ...reply, skill: classified.skill, draftedOn: target.sha, raw: written }
      const fileName = roundFile("draft", round)
      const bytes = jsonFile(fileName, record)
      const sha = shaOf(new TextDecoder().decode(bytes.bytes))
      const applies = checked.some((c) => c.applies)
      const draftRecord = { file: fileName, sha, skill: classified.skill, draftedOn: target.sha, candidates: checked }
      const why = checked.map((c) => c.why).join("; ")
      const note = [`${checked.filter((c) => c.applies).length} of ${checked.length} candidates apply${applies ? "" : `: ${why}`}`, spend.line].filter(Boolean).join("; ")
      if (applies) return { endState: "drafted" as const, files: [bytes], fields: { draft: draftRecord }, note }
      const last = round >= DRAFT_ROUNDS
      return {
        endState: last ? ("noneApplied" as const) : ("draftAgain" as const),
        files: [bytes],
        fields: { draft: draftRecord, previousWhy: `none applied: ${why}`, ...(last ? {} : { round: round + 1 }) },
        note,
      }
    })
  },
})
