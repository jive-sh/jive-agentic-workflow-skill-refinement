import { jev } from "@jive-sh/workflow-platform"
import { FileStore } from "./platform"
import { Jev } from "./jev/interface"
import { RefinementMachine, readText } from "./env"
import { askJev, guarded, JevSpend, RETRIES, step } from "./steps-shared"
import { pointedSections, type SkillSection, SkillFiles } from "./skills/skill-text"

/** Every section of the skills as Jev chooses among them: its label, and its opening as what it means. Pure. */
export const sectionCriteria = (sections: ReadonlyArray<{ readonly label: string; readonly text: string }>) =>
  Object.fromEntries(sections.map((x) => [x.label, x.text.slice(0, 600)]))

/**
 * WHERE AN ITEM GOES: the skill whose sections Jev gives the most probability in all, then that skill's likeliest section.
 * Taking the single likeliest section put the convention-over-configuration item (how jive lays out packages) in effect's
 * "Which conventions win" at 0.17, by the word the two share, while senior-swe's sections held 0.53 in all. Measured on 10
 * items whose skill was known (2026-11-16): the same skill as the single likeliest section on the other 9. Pure.
 */
export const placeBySkill = (input: { readonly probabilities: Readonly<Record<string, number>>; readonly sections: ReadonlyArray<SkillSection> }) => {
  const skillOf = new Map(input.sections.map((x) => [x.label, x.skill]))
  const perSkill = new Map<string, number>()
  for (const [label, p] of Object.entries(input.probabilities)) {
    const skill = skillOf.get(label)
    if (skill !== undefined) perSkill.set(skill, (perSkill.get(skill) ?? 0) + p)
  }
  const [skill] = [...perSkill].sort((a, b) => b[1] - a[1])[0]!
  const [section, sectionProbability] = Object.entries(input.probabilities).filter(([label]) => skillOf.get(label) === skill).sort((a, b) => b[1] - a[1])[0]!
  return { skill, section, sectionProbability }
}

/** Classify: Jev names the skill section the item is about, and whether it is new, a repeat or a correction. A section that points to another skill's section for the rule is asked again among those. */
export const classify = step.code({
  activity: {
    title: "Classify the feedback",
    description: "Identify the skill, section and type of change the feedback concerns.",
    question: "Was the feedback classified?",
    kind: "decision",
    classifiers: [jev],
  },
  endStates: ["classified", "failed"],
  access: { services: [Jev, SkillFiles, FileStore, RefinementMachine] },
  retries: RETRIES,
  run: function* (task) {
    return yield* guarded(function* () {
      const spend = new JevSpend()
      const text = yield* readText(task.files, "item.md")
      const sections = yield* (yield* SkillFiles).sections()
      const where = yield* askJev(spend, {
        state: { feedback_item: text },
        questions: { section: { type: "choice", instructions: "Which section of the skills is the rule this feedback is about, the one a change for it would edit?", criteria: sectionCriteria(sections) } },
      })
      const placed = placeBySkill({ probabilities: where.answers.section.probabilities, sections })
      const placedSection = sections.find((s) => s.label === placed.section)!
      const pointed = pointedSections(placedSection, sections)
      const holder =
        pointed.length === 0
          ? null
          : yield* askJev(spend, {
              state: { feedback_item: text },
              questions: {
                section: {
                  type: "choice",
                  instructions:
                    "Which of these sections holds the rule this feedback is about, the one a change for it would edit? A section that only points to another skill's section for the rule does not hold it.",
                  criteria: sectionCriteria([placedSection, ...pointed]),
                },
              },
            })
      const section = holder === null ? placedSection : sections.find((s) => s.label === holder.answers.section.choice)!
      const sectionConfidence = holder === null ? placed.sectionProbability : holder.answers.section.confidence
      const kind = yield* askJev(spend, {
        state: { feedback_item: text, the_section_now: section.text },
        questions: {
          kind: {
            type: "choice",
            instructions: "What is this feedback, against the section as it reads now?",
            criteria: {
              new: "The section has no rule covering what he objects to.",
              repeat: "The section already has a rule covering it, and the agent broke it again.",
              correction: "It corrects an earlier feedback item, or a rule saved for one (a wording, a mechanism added to his words).",
            },
          },
        },
      })
      return {
        endState: "classified" as const,
        fields: {
          classified: {
            skill: section.skill,
            section: section.label,
            sectionConfidence,
            kind: kind.answers.kind.choice,
            kindConfidence: kind.answers.kind.confidence,
            jevModel: kind.model,
          },
        },
        note: [`${section.label} (${kind.answers.kind.choice})`, spend.line].filter(Boolean).join("; "),
      }
    })
  },
})
