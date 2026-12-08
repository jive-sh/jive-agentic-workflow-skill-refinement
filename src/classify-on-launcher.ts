import { Resources, type Workflow } from "@jive-sh/workflow-platform"
import { Effect } from "effect"
import { classifierClient } from "jive-abstract-connector-classifier/client"
import { skillFilesClient } from "jive-abstract-connector-skill-files/client"
import { classifyItem } from "./classify"
import { readText } from "./env"
import { Jev, JevError } from "./jev/interface"
import { OutsideServiceUnavailable } from "./outside"
import { FileStore } from "./platform"
import { sectionsOf, SkillFilesError, type SkillSection } from "./skills/skill-text"
import { guardedAt, RETRIES, step } from "./steps-shared"

export const classifyResources = {
  machines: { provider: "compute", type: "worker" },
  classifier: { provider: "classifier", type: "classifier", permissions: ["classify"] },
  skills: { provider: "skill-files", type: "library", permissions: ["read"] },
} satisfies NonNullable<Parameters<typeof Workflow.make>[0]["resources"]>

/** Classify uses the run's item file and the two resources bound to this workflow. */
export const classifyOnLauncher = step.code({
  endStates: ["classified", "waitingOnService", "failed"],
  access: { services: [FileStore, Resources.Resources], resources: ["machines", "classifier", "skills"] },
  retries: RETRIES,
  run: function* (task) {
    return yield* guardedAt(() => Date.now() / 1000, function* () {
      const model = task.resources?.["classifier"]?.instance
      const library = task.resources?.["skills"]?.instance
      if (model === undefined || library === undefined) return yield* Effect.fail("Classify requires a bound classifier and skills library")
      const text = yield* readText(task.files, "item.md")
      const files = skillFilesClient({ resource: "skills", id: library })
      const listed = yield* files.listSkills()
      if (listed.status === "refused") return yield* Effect.fail(new SkillFilesError({ reason: listed.reason }))
      const skills = [...listed.skills].sort((a, b) => a.name.localeCompare(b.name))
      const sections: SkillSection[] = []
      for (const { name } of skills) {
        const file = yield* files.readFile({ path: `${name}/SKILL.md` })
        if (file.status === "refused") return yield* Effect.fail(new SkillFilesError({ reason: file.reason }))
        if (file.status === "found") sections.push(...sectionsOf(name, file.text))
      }
      if (sections.length === 0) return yield* Effect.fail(new SkillFilesError({ reason: "The bound library has no skill sections to classify against" }))
      const classifier = classifierClient({ resource: "classifier", model })
      const resources = yield* Resources.Resources
      return yield* Effect.gen(() => classifyItem(text, sections)).pipe(Effect.provideService(Jev, {
        *ask(input) {
          return yield* classifier.ask(input).pipe(
            Effect.provideService(Resources.Resources, resources),
            Effect.mapError((error) => error._tag === "ClassifierUnavailable"
              ? new OutsideServiceUnavailable({ service: "Jev", reason: error.reason })
              : new JevError({ reason: error._tag === "ClassificationFailed" ? error.reason : error.message })),
          )
        },
      }))
    })
  },
})
