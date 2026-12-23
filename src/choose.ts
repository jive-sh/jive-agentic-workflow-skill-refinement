import { jev } from "@jive-sh/workflow-platform"
import { FileStore } from "./platform"
import { Effect, Option } from "effect"
import { caseSummary, casesOf } from "./evals/cases"
import { sectionCriteria } from "./classify"
import { RefinementMachine } from "./env"
import { Jev } from "./jev/interface"
import { askJev, guarded, JevSpend, RETRIES, step } from "./steps-shared"
import { shaOf, SkillFiles } from "./skills/skill-text"

/**
 * THE EXAMPLES OF THE CHANGED RULE: the cases whose failure Jev places in the section the item changes, asked as Classify
 * asks (one section of all the skills' sections owns each failure), plus the item's own. Asked as "does this rule
 * govern it?", Jev said yes to 51 of 102 cases for one rule (2026-11-16), which would have cost about $21 of A/B for
 * one item. Each case's section is kept per case text and skills version, so it is asked once on a machine.
 */
export const choose = step.code({
  activity: {
    title: "Choose examples",
    description: "Select examples that exercise the affected section, including the feedback itself.",
    question: "Are the examples ready?",
    kind: "decision",
    classifiers: [jev],
  },
  endStates: ["chosen", "failed"],
  access: { services: [Jev, SkillFiles, FileStore, RefinementMachine] },
  retries: RETRIES,
  run: function* (task) {
    return yield* guarded(function* () {
      // A later round keeps the cases the first one chose.
      if (task.fields.chosenCases !== null) return { endState: "chosen" as const, note: "the first round's cases stand" }
      const classified = task.fields.classified
      if (classified === null) return yield* Effect.fail("Classify has not run on this item")
      const machine = yield* RefinementMachine
      const spend = new JevSpend()
      const files = yield* SkillFiles
      const sections = yield* files.sections()
      const criteria = sectionCriteria(sections)
      const version = shaOf(JSON.stringify(criteria))
      const cases = yield* casesOf(yield* files.cases())
      const owners = yield* Effect.forEach(cases, (c) => Effect.gen(function* () {
        const key = `case-sections/${shaOf(JSON.stringify(c))}-${version}.json`
        const cached = yield* machine.cache.read(key)
        if (Option.isSome(cached)) return { id: c.id, section: String((JSON.parse(cached.value) as { readonly section: unknown }).section) }
        const asked = yield* askJev(spend, {
          state: { example: caseSummary(c) },
          questions: { section: { type: "choice", instructions: "Which section of the skills holds the rule whose breaking this example shows?", criteria } },
        })
        yield* machine.cache.write({ key, text: JSON.stringify({ case: c.id, section: asked.answers.section.choice, confidence: asked.answers.section.confidence }) })
        return { id: c.id, section: asked.answers.section.choice }
      }), { concurrency: 8 })
      const chosen = owners.filter((o) => o.section === classified.section).map((o) => o.id)
      return { endState: "chosen" as const, fields: { chosenCases: chosen }, note: [`${chosen.length} of ${cases.length} cases`, spend.line].filter(Boolean).join("; ") }
    })
  },
})
