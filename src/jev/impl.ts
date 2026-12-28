import { OutsideServiceUnavailable } from "@jive-sh/workflow-platform";
import { Effect, Layer, Option, pipe, Record, Schema } from "effect";
import { FetchHttpClient, HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import { answersEvery, Jev, JevError, unanswered, type IJev, type JevAnswers, type JevQuestion } from "./interface";

/**
 * A response of Jev's that is not an answer: an outside failure where Jev could not answer at all (a 408, 429 or 5xx, or
 * the model asked for unknown to it: `HTTP 400 … "Unknown model: jev-latest"` for 15 hours on 2026-11-26), else `JevError`.
 */
export const jevRefused = (input: { readonly status: number; readonly text: string }): JevError | OutsideServiceUnavailable => {
  const reason = `HTTP ${input.status}: ${input.text.slice(0, 600)}`;
  return input.status === 408 || input.status === 429 || input.status >= 500 || /unknown model/i.test(input.text)
    ? new OutsideServiceUnavailable({ service: "jev", reason, retryAt: Option.none() })
    : new JevError({ reason });
};

const SYSTEM_ONE_URL = "https://api.typesafe.ai/v1/systemone";

/** The answer shapes this workflow asks for, as TypeSafe's API returns them. */
const Answer = Schema.Union([
  Schema.Struct({ type: Schema.Literal("noul"), noul: Schema.Finite }),
  Schema.Struct({
    type: Schema.Literal("choice"),
    choice: Schema.String,
    confidence: Schema.Finite,
    probabilities: Schema.Record(Schema.String, Schema.Finite),
  }),
]);
const SystemOneResponse = Schema.Struct({
  model: Schema.String,
  answers: Schema.Record(Schema.String, Answer),
  usage: Schema.Struct({ input_tokens: Schema.Finite, output_tokens: Schema.Finite }),
});

/** An answer as a step reads it: the probability of yes, or the chosen option with every option's probability. */
const readable = (answer: typeof Answer.Type) =>
  answer.type === "noul" ? answer.noul : { choice: answer.choice, confidence: answer.confidence, probabilities: answer.probabilities };

/** Where Jev is reached and as whom: the API key the TypeSafe console issued, and the model alias to ask. */
export interface JevConfig {
  /** The public connector name offered by the daemon for managed decisions. */
  readonly maybeConnector: Option.Option<string>;
  /** Read at each request, so a key put in place reaches a running service. */
  readonly apiKey: () => string;
  readonly model: string;
}

class JevImpl implements IJev {
  constructor(
    private readonly client: HttpClient.HttpClient,
    private readonly config: JevConfig,
  ) {}

  *ask<Q extends Readonly<Record<string, JevQuestion>>>(input: {
    readonly state: unknown;
    readonly questions: Q;
  }): Effect.fn.Return<JevAnswers<Q>, JevError | OutsideServiceUnavailable> {
    const key = this.config.apiKey();
    if (!key.trim()) {
      return yield* Effect.fail(new OutsideServiceUnavailable({ service: "jev", reason: "The classifier is no longer signed in", retryAt: Option.none() }));
    }
    const body = { model: this.config.model, state: input.state, questions: input.questions };
    const request = pipe(
      HttpClientRequest.post(SYSTEM_ONE_URL),
      HttpClientRequest.bearerToken(key),
      // Long context costs the same and lifts the 32k-per-question limit to 262k: a skill's sections fill a question.
      HttpClientRequest.setHeader("TypeSafe-Danger-Zone-Long-Context", "true"),
      HttpClientRequest.bodyJsonUnsafe(body),
    );
    // Unreachable is an outside failure: no answer came.
    const response = yield* Effect.mapError(
      this.client.execute(request),
      (e) => new OutsideServiceUnavailable({ service: "jev", reason: e.message, retryAt: Option.none() }),
    );
    if (response.status < 200 || response.status >= 300) {
      const text = yield* Effect.orElseSucceed(response.text, () => "");
      return yield* Effect.fail(jevRefused({ status: response.status, text }));
    }
    const { body: reply } = yield* Effect.mapError(
      HttpClientResponse.schemaJson(Schema.Struct({ body: SystemOneResponse }))(response),
      (e) => new JevError({ reason: `unexpected response: ${e.message}` }),
    );
    const answers = Object.fromEntries(
      Object.keys(input.questions).flatMap((question) =>
        Option.toArray(Option.map(Record.get(reply.answers, question), (answer) => [question, readable(answer)] as const)),
      ),
    );
    if (!answersEvery(input.questions, answers)) {
      return yield* Effect.fail(new JevError({ reason: `no answer for question ${unanswered(input.questions, answers).join(", ")}` }));
    }
    return { answers, model: reply.model, inputTokens: reply.usage.input_tokens, outputTokens: reply.usage.output_tokens };
  }
}

export const JevLive = (config: JevConfig) =>
  pipe(
    Layer.effect(
      Jev,
      Effect.gen(function* () {
        return new JevImpl(yield* HttpClient.HttpClient, config);
      }),
    ),
    Layer.provide(FetchHttpClient.layer),
  );
