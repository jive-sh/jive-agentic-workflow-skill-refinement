import { expect, test } from "bun:test";
import { OutsideServiceUnavailable, Resources } from "@jive-sh/workflow-platform";
import { Effect, Option, Result, pipe } from "effect";
import { modelGroups } from "../refinement/models";
import { guarded } from "../steps-shared";
import { connectorWriter } from "./connector";

const choice = { ...modelGroups.drafting.choices[0], connector: "Primary" };
const writer = connectorWriter(choice, { provider: "agentic", type: "generative-inference", connection: "models:primary", instance: "team" });

const write = (resources: Resources.IResources) =>
  pipe(
    Effect.gen(() => guarded(() => writer.write({ system: "instructions", prompt: "request" }))),
    Effect.provideService(Resources.Resources, resources),
    Effect.result,
    Effect.runPromise,
  );

const replyWith = (reply: unknown) =>
  write({
    *call() {
      return reply;
    },
  });

test.each([
  { name: "HTTP 402", reason: "HTTP 402: account secret@example.test has no credits" },
  { name: "an exhausted credit balance", reason: '{"error":{"code":"credit_balance_exhausted","message":"secret@example.test"}}' },
])("the guarded connector writer waits on $name with a public reason", async ({ reason }) => {
  const failure = Option.getOrThrow(Result.getFailure(await replyWith({ status: "refused", reason })));
  expect(failure).toBeInstanceOf(OutsideServiceUnavailable);
  expect(failure).toMatchObject({ service: "inference", reason: "The writer's billing account needs attention", retryAt: Option.none() });
});

test.each([
  { name: "a grant rejection", reason: "No grant to run generation on this model" },
  { name: "an authorization error with a billing-looking body", reason: 'HTTP 403: {"error":{"code":"credit_balance_exhausted"}}' },
  { name: "an ambiguous quota refusal", reason: 'HTTP 429: {"error":{"code":"insufficient_quota"}}' },
  {
    name: "a request error mentioning billing in its message",
    reason: 'HTTP 400: {"error":{"code":"context_length_exceeded","message":"The prompt quotes insufficient_quota and HTTP 402"}}',
  },
])("the guarded connector writer reports $name as an ordinary failure", async ({ reason }) => {
  expect(await replyWith({ status: "refused", reason })).toEqual(Result.fail("The model connector refused this run"));
});

test("the guarded connector writer keeps the reset from a temporary failure", async () => {
  const retryAt = 2_000_000_000_000;
  const failure = Option.getOrThrow(Result.getFailure(await replyWith({ status: "unavailable", reason: "Rate limited", retryAt })));
  expect(failure).toBeInstanceOf(OutsideServiceUnavailable);
  expect(failure).toMatchObject({ service: "inference", reason: "The selected writer is unavailable", retryAt: Option.some(retryAt) });
});

test("the guarded connector writer treats an opaque transport failure as an ordinary failure", async () => {
  const result = await write({
    *call() {
      return yield* Effect.fail(
        new Resources.ResourceCallFailed({ resource: choice.resource, call: "inference.generate", cause: "HTTP 402: private diagnostic" }),
      );
    },
  });
  expect(result).toEqual(Result.fail("The model connector call failed"));
});
