import { OutsideServiceUnavailable, Resources } from "@jive-sh/workflow-platform";
import { Effect, Option, pipe, Record } from "effect";
import { classifierClient } from "jive-resource-provider-classifier/client/index.ts";
import { modelGroups } from "../refinement/models";
import { answersEvery, type IJev, JevError, unanswered } from "./interface";

const classifier = classifierClient({ resource: modelGroups.checking.choices[0].resource });

/** The workflow's typed questions and answers, over the classifier granted to this run. */
export const jevOn = (resources: Resources.IResources): IJev => ({
  *ask({ state, questions }) {
    // Convex checks every object key, including the labels in criteria and probabilities. Keep section headings
    // in the text Jev reads and reserve the short keys for this call alone.
    const labels = new Map<string, string>();
    const sent = Record.map(questions, (question) => {
      if (question.type === "noul") return question;
      const criteria = Record.mapEntries(question.criteria, (description, label) => {
        if (/^[A-Za-z0-9_-]{1,1024}$/.test(label)) return [label, Option.some(description)];
        const id = `option:${labels.size}`;
        labels.set(id, label);
        return [id, Option.some(JSON.stringify([label, description]))];
      });
      return { ...question, criteria };
    });
    const reply = yield* pipe(
      classifier.ask({ state, questions: sent }),
      Effect.provideService(Resources.Resources, resources),
      Effect.mapError((error) => {
        if (error._tag === "ClassifierUnavailable") {
          return new OutsideServiceUnavailable({ service: "jev", reason: error.reason, retryAt: Option.none() });
        }
        if (error._tag === "ClassificationFailed") return new JevError({ reason: error.reason });
        // The worker's or the organization's refusal, which is refused again on every try.
        if (error._tag === "ResourceCallRefused") return new JevError({ reason: error.message });
        // A call that got no answer is an outage, whose transport error stays out of the reason.
        return new OutsideServiceUnavailable({ service: "jev", reason: "The run's classifier call got no answer", retryAt: Option.none() });
      }),
    );
    const { model, inputTokens, outputTokens } = reply;
    const original = (id: string) => Option.getOrElse(Option.fromUndefinedOr(labels.get(id)), () => id);
    const answers = Record.map(reply.answers, (answer) => {
      if (typeof answer === "number") return answer;
      return { ...answer, choice: original(answer.choice), probabilities: Record.mapKeys(answer.probabilities, original) };
    });
    if (!answersEvery(questions, answers)) {
      return yield* Effect.fail(new JevError({ reason: `no answer for question ${unanswered(questions, answers).join(", ")}` }));
    }
    return { answers, model, inputTokens, outputTokens };
  },
});
