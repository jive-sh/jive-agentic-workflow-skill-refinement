import { Resources } from "@jive-sh/workflow-platform"
import { Effect } from "effect"
import { classifierClient } from "jive-abstract-resource-provider-classifier/client/index.ts"
import { OutsideServiceUnavailable } from "../outside"
import { type JevAnswers, JevError, type JevQuestion } from "./interface"

export const classifyWithResource = function* <Q extends Readonly<Record<string, JevQuestion>>>({
  resource, state, questions,
}: {
  readonly resource: string
  readonly state: unknown
  readonly questions: Q
}): Effect.fn.Return<JevAnswers<Q>, JevError | OutsideServiceUnavailable, Resources.Resources> {
  return yield* classifierClient({ resource }).ask({ state, questions }).pipe(
    Effect.mapError((error) => error._tag === "ClassifierUnavailable"
      ? new OutsideServiceUnavailable({ service: "Jev", reason: error.reason })
      : new JevError({ reason: error._tag === "ClassificationFailed" ? error.reason : error.message })),
  )
}
