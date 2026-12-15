import { Resources } from "@jive-sh/workflow-platform"
import { Effect } from "effect"
import { skillFilesClient } from "jive-abstract-resource-provider-skill-files/client/index.ts"
import { sectionsOf, SkillFilesError, type SkillSection } from "./skill-text"

export const sectionsFromLibrary = function* ({ resource }: {
  readonly resource: string
}): Effect.fn.Return<ReadonlyArray<SkillSection>, SkillFilesError, Resources.Resources> {
  const library = skillFilesClient({ resource })
  const list = yield* library.listSkills().pipe(
    Effect.mapError((error) => new SkillFilesError({ reason: `Could not list skills: ${error.message}` })),
  )
  if (list.status === "refused") return yield* Effect.fail(new SkillFilesError({ reason: list.reason }))

  const sections: SkillSection[] = []
  for (const { name } of [...list.skills].sort((a, b) => a.name.localeCompare(b.name))) {
    const path = `${name}/SKILL.md`
    const file = yield* library.readFile({ path }).pipe(
      Effect.mapError((error) => new SkillFilesError({ reason: `Could not read ${path}: ${error.message}` })),
    )
    if (file.status === "refused") return yield* Effect.fail(new SkillFilesError({ reason: file.reason }))
    if (file.status === "found") sections.push(...sectionsOf(name, file.text))
  }
  if (sections.length === 0) return yield* Effect.fail(new SkillFilesError({ reason: "The bound library has no skill sections to classify against" }))
  return sections
}
