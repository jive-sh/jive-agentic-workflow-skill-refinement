import { Result } from "effect"
import { applyEdits, sentencesRemoved, type SkillEdit } from "./skills/skill-text"
import { askJev, type JevSpend } from "./steps-shared"

/** How likely Jev must find it that a removed sentence's requirement is still stated, for the change to keep it. */
const KEPT_REQUIREMENT_CUT = 0.5

/**
 * Whether a drafted candidate may be tested and installed: its edits apply to the skill's text, and every sentence it
 * takes out that no synced skill holds after it is still required by the text that replaced it, as Jev judges. Deleting a
 * rule he set needs his yes (autonomous-skill-refinement § 3 rule 4); on 2026-11-20 a candidate that moved his numbering
 * rule out of senior-swe "with" an edit to agentic-collaboration installed the deletion alone, as a change to one skill does.
 */
export const checkCandidate = function* (spend: JevSpend, input: { readonly current: string; readonly elsewhere: string; readonly edits: ReadonlyArray<SkillEdit> }) {
  const applied = applyEdits(input.current, input.edits)
  if (Result.isFailure(applied)) return { applies: false, why: applied.failure }
  const removed = sentencesRemoved({ before: input.current, after: applied.success, elsewhere: input.elsewhere })
  if (removed.length === 0) return { applies: true, why: "applies" }
  const asked = yield* askJev(spend, {
    state: { removed_sentences: removed, text_that_replaced_them: input.edits.map((e) => e.replace).join("\n\n") },
    questions: Object.fromEntries(removed.map((sentence, i) => [`kept_${i}`, { type: "noul" as const, instructions: { question: "Does the text that replaced them still require what this removed sentence requires?", focus: sentence } }])),
  })
  const lost = removed.filter((_, i) => (asked.answers[`kept_${i}`] as number) < KEPT_REQUIREMENT_CUT)
  return lost.length === 0
    ? { applies: true, why: "applies" }
    : { applies: false, why: `it deletes a rule no synced skill states after it, which needs his yes: "${lost[0]}"${lost.length > 1 ? ` and ${lost.length - 1} more` : ""}` }
}
