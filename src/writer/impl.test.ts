import { expect, test } from "bun:test";
import { OutsideServiceUnavailable } from "@jive-sh/workflow-platform";
import { Effect, Option, Result, pipe } from "effect";
import { BARE_WRITER } from "../testing/harness";
import { writerOn } from "./impl";
import { WriterError } from "./interface";

const write = (failed: string) => {
  const writer = writerOn({ ...BARE_WRITER, write: async () => ({ failed }) });
  return pipe(
    Effect.gen(() => writer.write({ system: "instructions", prompt: "request" })),
    Effect.result,
    Effect.runPromise,
  );
};

test.each([
  { name: "Claude's credit diagnostic", reason: "Credit balance is too low" },
  { name: "a reported credit balance code", reason: "credit_balance_exhausted" },
  { name: "OpenAI's credit error with an HTTP 429 status", reason: 'HTTP 429: {"error":{"code":"credit_balance_exhausted"}}' },
])("the machine writer waits on $name", async ({ reason }) => {
  const failure = Option.getOrThrow(Result.getFailure(await write(reason)));
  expect(failure).toBeInstanceOf(OutsideServiceUnavailable);
  expect(failure).toMatchObject({ service: "writer", reason: "The writer's billing account needs attention", retryAt: Option.none() });
});

test.each([
  { name: "an authorization error", reason: "HTTP 401: insufficient_quota is not the cause" },
  { name: "an ordinary writer error", reason: "The requested output mentions Credit balance is too low" },
  { name: "an ambiguous quota code", reason: "insufficient_quota" },
  { name: "an unclassified rate limit", reason: 'HTTP 429: {"error":{"code":"rate_limit_exceeded"}}' },
])("the machine writer keeps $name as a writer failure", async ({ reason }) => {
  const failure = Option.getOrThrow(Result.getFailure(await write(reason)));
  expect(failure).toBeInstanceOf(WriterError);
  expect(failure).toMatchObject({ reason });
});
