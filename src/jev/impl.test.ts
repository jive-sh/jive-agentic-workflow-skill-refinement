/** What the classifier's client makes of each answer: which failures say nothing about the item, and which are the run's own. */
import { expect, test } from "bun:test";
import { OutsideServiceUnavailable } from "@jive-sh/workflow-platform";
import { Effect, Option, Result } from "effect";
import { FetchHttpClient } from "effect/http";
import { JevLive } from "./impl";
import { Jev, JevError } from "./interface";

const QUESTIONS = {
  same: { type: "noul", instructions: "Are they the same?" },
  kind: { type: "choice", instructions: "Which kind?", criteria: { new: "nothing covers it", repeat: "a rule covers it" } },
} as const;
const ANSWERS = '{"same":{"type":"noul","noul":0.25},"kind":{"type":"choice","choice":"repeat","confidence":0.75,"probabilities":{"new":0.25,"repeat":0.75}}}';
const bodyOf = (answers: string) => `{"model":"jev-1.14.0","answers":${answers},"usage":{"input_tokens":7,"output_tokens":2}}`;

/** Asks both questions of a service that gives `response`, and keeps the request it got. */
const ask = async (response: () => Response) => {
  const requests: Array<Request> = [];
  const fetchFake = Object.assign(
    async (...[url, ...init]: Parameters<typeof fetch>) => {
      requests.push(new Request(String(url), ...init));
      return response();
    },
    { preconnect: fetch.preconnect },
  );
  const result = await Effect.runPromise(
    Effect.result(
      Effect.gen(function* () {
        return yield* (yield* Jev).ask({ state: { example: "x" }, questions: QUESTIONS });
      }).pipe(
        Effect.provide(JevLive({ model: "jev-latest", apiKey: () => "fixture-key", maybeConnector: Option.none() })),
        Effect.provideService(FetchHttpClient.Fetch, fetchFake),
      ),
    ),
  );
  return { result, requests };
};

test("every question is asked in one signed request, and each answer comes back in its question's own form", async () => {
  const { result, requests } = await ask(() => new Response(bodyOf(ANSWERS)));
  expect(result).toEqual(
    Result.succeed({
      answers: { same: 0.25, kind: { choice: "repeat", confidence: 0.75, probabilities: { new: 0.25, repeat: 0.75 } } },
      model: "jev-1.14.0",
      inputTokens: 7,
      outputTokens: 2,
    }),
  );
  expect(requests).toHaveLength(1);
  for (const request of requests) {
    expect(request.url).toBe("https://api.typesafe.ai/v1/systemone");
    expect(Option.fromNullOr(request.headers.get("authorization"))).toEqual(Option.some("Bearer fixture-key"));
    expect(await request.text()).toBe(JSON.stringify({ model: "jev-latest", state: { example: "x" }, questions: QUESTIONS }));
  }
});

test.each([
  { name: "a question left unanswered", body: bodyOf('{"same":{"type":"noul","noul":0.25}}'), reason: "no answer for question kind" },
  {
    name: "an option the question doesn't name",
    body: bodyOf(ANSWERS.replace('"choice":"repeat"', '"choice":"other"')),
    reason: "no answer for question kind",
  },
  {
    name: "a choice where a probability was asked for",
    body: bodyOf('{"same":{"type":"choice","choice":"repeat","confidence":1,"probabilities":{}}}'),
    reason: "no answer for question same",
  },
  { name: "every question left unanswered", body: bodyOf("{}"), reason: "no answer for question same, kind" },
  { name: "a body that is no answer", body: '{"model":"jev-1.14.0"}', reason: "unexpected response: " },
])("$name fails the run as its own", async ({ body, reason }) => {
  const { result } = await ask(() => new Response(body));
  const failure = Result.isFailure(result) ? result.failure : result;
  expect(failure).toBeInstanceOf(JevError);
  expect(failure).toMatchObject({ reason: expect.stringContaining(reason) });
});

test.each([
  { name: "a timeout", status: 408, text: "", isOutside: true },
  { name: "a rate limit", status: 429, text: "slow down", isOutside: true },
  { name: "an outage", status: 503, text: "", isOutside: true },
  { name: "a model it doesn't know", status: 400, text: 'Unknown model: "jev-latest"', isOutside: true },
  { name: "a malformed request", status: 422, text: "too many options", isOutside: false },
])("$name counts as a try only when it says something about the item", async ({ status, text, isOutside }) => {
  const { result } = await ask(() => new Response(text, { status }));
  const failure = Result.isFailure(result) ? result.failure : result;
  expect(failure instanceof OutsideServiceUnavailable).toBe(isOutside);
  expect(failure).toMatchObject({ reason: `HTTP ${status}: ${text}` });
});
