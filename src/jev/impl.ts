import { OutsideServiceUnavailable, Resources } from "@jive-sh/workflow-platform";
import { Effect, Option, Record } from "effect";
import { classifierClient } from "jive-resource-provider-classifier/client/index.ts";
import { modelGroups } from "../refinement/models";
import { answersEvery, type IJev, JevError, unanswered } from "./interface";

const classifier = classifierClient({ resource: modelGroups.checking.choices[0].resource });

/** The workflow's typed questions and answers, over the classifier granted to this run. */
export const jevOn = (resources: Resources.IResources): IJev => ({
  *ask({ state, questions }) {
    const reply = yield* Effect.mapError(
      Effect.provideService(
        classifier.ask({
          state,
          questions: Record.map(questions, (question) =>
            question.type === "noul" ? question : { ...question, criteria: Record.map(question.criteria, Option.some) },
          ),
        }),
        Resources.Resources,
        resources,
      ),
      (error) => {
        if (error._tag === "ClassifierUnavailable") {
          return new OutsideServiceUnavailable({ service: "jev", reason: error.reason, retryAt: Option.none() });
        }
        if (error._tag === "ClassificationFailed") return new JevError({ reason: error.reason });
        // The platform's resource failure can also mean the caller was refused.
        return new JevError({ reason: "The run's classifier call failed" });
      },
    );
    const { answers, model, inputTokens, outputTokens } = reply;
    if (!answersEvery(questions, answers)) {
      return yield* Effect.fail(new JevError({ reason: `no answer for question ${unanswered(questions, answers).join(", ")}` }));
    }
    return { answers, model, inputTokens, outputTokens };
  },
});
