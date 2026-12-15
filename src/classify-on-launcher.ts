import { Resources, type Workflow } from "@jive-sh/workflow-platform"
import { Effect } from "effect"
import { classifyItem } from "./classify"
import { readText } from "./env"
import { Jev } from "./jev/interface"
import { classifyWithResource } from "./jev/resource"
import { FileStore } from "./platform"
import { sectionsFromLibrary } from "./skills/library-resource"
import { guardedAt, RETRIES, step } from "./steps-shared"

export const classifyResources = {
  machines: { provider: "compute", type: "worker", permissions: ["run"] },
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
      const sections = yield* sectionsFromLibrary({ resource: "skills", library })
      const resources = yield* Resources.Resources
      return yield* Effect.gen(() => classifyItem(text, sections)).pipe(Effect.provideService(Jev, {
        *ask(input) {
          return yield* Effect.gen(() => classifyWithResource({ resource: "classifier", model, ...input })).pipe(
            Effect.provideService(Resources.Resources, resources),
          )
        },
      }))
    })
  },
})
