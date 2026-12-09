import { Resources } from "@jive-sh/workflow-platform"
import { Effect, Schema } from "effect"
import { OutsideServiceUnavailable } from "../outside"
import { type JevAnswers, JevError, type JevQuestion } from "./interface"

const Probability = Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 1 }))
const Answer = Schema.Union([
  Probability,
  Schema.Struct({ choice: Schema.String, confidence: Probability, probabilities: Schema.Record(Schema.String, Probability) }),
])
const Classification = Schema.Union([
  Schema.Struct({
    status: Schema.Literal("classified"),
    answers: Schema.Record(Schema.String, Answer),
    model: Schema.String,
    inputTokens: Schema.Finite,
    outputTokens: Schema.Finite,
  }),
  Schema.Struct({ status: Schema.Literals(["refused", "unavailable"]), reason: Schema.String }),
])

/** The classifier resource contract, independent of the connector bound by the organization. */
export const classifyWithResource = function* <Q extends Readonly<Record<string, JevQuestion>>>(input: {
  readonly resource: string
  readonly model: string
  readonly state: unknown
  readonly questions: Q
}): Effect.fn.Return<JevAnswers<Q>, JevError | OutsideServiceUnavailable, Resources.Resources> {
  const resources = yield* Resources.Resources
  const raw = yield* Effect.gen(() => resources.call({
    resource: input.resource,
    module: "classifiers",
    function: "classify",
    args: {
      id: input.model,
      state: input.state,
      questions: Object.fromEntries(Object.entries(input.questions).map(([name, question]) => [
        name, question.type === "noul" ? { ...question, type: "yesNo" } : question,
      ])),
    },
  })).pipe(Effect.mapError((error) => new JevError({ reason: error.message })))
  const result = yield* Schema.decodeUnknownEffect(Classification)(raw).pipe(
    Effect.mapError(() => new JevError({ reason: "The classifier returned an invalid reply" })),
  )
  if (result.status === "unavailable") return yield* Effect.fail(new OutsideServiceUnavailable({ service: "Jev", reason: result.reason }))
  if (result.status !== "classified") return yield* Effect.fail(new JevError({ reason: result.reason }))

  for (const [name, question] of Object.entries(input.questions)) {
    const answer = Object.hasOwn(result.answers, name) ? result.answers[name] : undefined
    if (question.type === "noul" && typeof answer === "number") continue
    if (question.type === "choice" && typeof answer === "object"
      && Object.hasOwn(question.criteria, answer.choice)
      && Object.keys(question.criteria).length === Object.keys(answer.probabilities).length
      && Object.keys(question.criteria).every((label) => Object.hasOwn(answer.probabilities, label))) continue
    return yield* Effect.fail(new JevError({ reason: `The classifier returned an invalid answer for ${name}` }))
  }
  const answers = Object.fromEntries(Object.keys(input.questions).map((name) => [name, result.answers[name]]))
  return { answers: answers as JevAnswers<Q>["answers"], model: result.model, inputTokens: result.inputTokens, outputTokens: result.outputTokens }
}
