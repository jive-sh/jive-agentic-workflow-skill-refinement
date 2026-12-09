import { Resources } from "@jive-sh/workflow-platform"
import { Effect, Schema } from "effect"
import { sectionsOf, SkillFilesError, type SkillSection } from "./skill-text"

const Refusal = Schema.Struct({ status: Schema.Literal("refused"), reason: Schema.String })
const SkillList = Schema.Union([
  Refusal,
  Schema.Struct({ status: Schema.Literal("listed"), skills: Schema.Array(Schema.Struct({ name: Schema.String })) }),
])
const FileRead = Schema.Union([
  Refusal,
  Schema.Struct({ status: Schema.Literal("missing") }),
  Schema.Struct({
    status: Schema.Literal("found"),
    hash: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/)),
    text: Schema.String,
  }),
])

/** Reads the sections from the bound skill library through its resource contract. */
export const sectionsFromLibrary = function* (input: {
  readonly resource: string
  readonly library: string
}): Effect.fn.Return<ReadonlyArray<SkillSection>, SkillFilesError, Resources.Resources> {
  const resources = yield* Resources.Resources
  const list = yield* Effect.gen(() => resources.call({
    resource: input.resource,
    module: "libraries",
    function: "listSkills",
    args: { id: input.library },
  })).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(SkillList)),
    Effect.mapError((error) => new SkillFilesError({ reason: `Could not list skills: ${error.message}` })),
  )
  if (list.status === "refused") return yield* Effect.fail(new SkillFilesError({ reason: list.reason }))

  const sections: SkillSection[] = []
  for (const { name } of [...list.skills].sort((a, b) => a.name.localeCompare(b.name))) {
    const path = `${name}/SKILL.md`
    const file = yield* Effect.gen(() => resources.call({
      resource: input.resource,
      module: "libraries",
      function: "readFile",
      args: { id: input.library, path },
    })).pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(FileRead)),
      Effect.mapError((error) => new SkillFilesError({ reason: `Could not read ${path}: ${error.message}` })),
    )
    if (file.status === "refused") return yield* Effect.fail(new SkillFilesError({ reason: file.reason }))
    if (file.status === "found") sections.push(...sectionsOf(name, file.text))
  }
  if (sections.length === 0) return yield* Effect.fail(new SkillFilesError({ reason: "The bound library has no skill sections to classify against" }))
  return sections
}
