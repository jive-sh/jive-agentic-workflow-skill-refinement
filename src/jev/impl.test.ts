import { expect, test } from "bun:test";
import { OutsideServiceUnavailable, Resources } from "@jive-sh/workflow-platform";
import { Effect, Option, Result } from "effect";
import { jevOn } from "./impl";
import { JevError } from "./interface";

const QUESTIONS = {
  same: { type: "noul", instructions: { question: "Are they the same?" } },
  kind: { type: "choice", instructions: "Which kind?", criteria: { new: "nothing covers it", repeat: "a rule covers it" } },
} as const;
const ANSWERS = { same: 0.25, kind: { choice: "repeat", confidence: 0.75, probabilities: { new: 0.25, repeat: 0.75 } } } as const;
const REPLY = { status: "classified", answers: ANSWERS, model: "jev-1.14.0", inputTokens: 7, outputTokens: 2 };

const ask = (call: Resources.IResources["call"]) =>
  Effect.runPromise(Effect.result(Effect.gen(() => jevOn({ call }).ask({ state: { example: "x" }, questions: QUESTIONS }))));

test("asks every question in one run-bound call and preserves typed answers and usage", async () => {
  const calls: Array<Parameters<Resources.IResources["call"]>[0]> = [];
  const result = await ask(function* (input) {
    calls.push(input);
    return { ...REPLY, answers: { ...ANSWERS, unasked: 0.5 } };
  });
  const reply = Result.getOrThrow(result);
  const kind: "new" | "repeat" = reply.answers.kind.choice;
  expect(kind).toBe("repeat");
  expect(reply).toEqual({ answers: ANSWERS, model: "jev-1.14.0", inputTokens: 7, outputTokens: 2 });
  expect(calls).toEqual([
    {
      resource: "jev",
      module: "classifiers",
      function: "classify",
      args: {
        state: { example: "x" },
        questions: { ...QUESTIONS, same: { ...QUESTIONS.same, type: "yesNo" } },
      },
    },
  ]);
});

test("section labels stay readable and distinct when Convex cannot carry them as field names", async () => {
  const section = "skill § Feedback › 選択";
  const criteria = { [section]: "First", "option:0": "Second", repeat: "Third" };
  const jev = jevOn({
    *call({ args }) {
      expect(args).toEqual({
        state: {},
        questions: {
          section: {
            type: "choice",
            instructions: "Which section?",
            criteria: { "option:0": JSON.stringify([section, "First"]), "option:1": JSON.stringify(["option:0", "Second"]), repeat: "Third" },
          },
        },
      });
      const probabilities = { "option:0": 0.3, "option:1": 0.6, repeat: 0.1 };
      return { ...REPLY, answers: { section: { choice: "option:1", confidence: 0.6, probabilities } } };
    },
  });
  const questions = { section: { type: "choice", instructions: "Which section?", criteria } } as const;
  const { answers } = await Effect.runPromise(Effect.gen(() => jev.ask({ state: {}, questions })));
  expect(answers.section).toEqual({ choice: "option:0", confidence: 0.6, probabilities: { [section]: 0.3, "option:0": 0.6, repeat: 0.1 } });
});

test.each([
  { name: "a missing answer", answers: { same: 0.25 } },
  { name: "a label outside the question", answers: { ...ANSWERS, kind: { ...ANSWERS.kind, choice: "other" } } },
  { name: "a missing probability", answers: { ...ANSWERS, kind: { ...ANSWERS.kind, probabilities: { repeat: 0.75 } } } },
])("$name fails the run as its own", async ({ answers }) => {
  const result = await ask(function* () {
    return { ...REPLY, answers };
  });
  const failure = Option.getOrThrow(Result.getFailure(result));
  expect(failure).toBeInstanceOf(JevError);
  expect(failure).toMatchObject({ reason: expect.stringContaining("kind") });
});

test("a typed provider outage is a wait without consuming a try", async () => {
  const reason = "The classifier did not respond in time";
  const result = await ask(function* () {
    return { status: "unavailable", reason };
  });
  const failure = Option.getOrThrow(Result.getFailure(result));
  expect(failure).toBeInstanceOf(OutsideServiceUnavailable);
  expect(failure).toMatchObject({ service: "jev", reason, retryAt: Option.none() });
});

test("a call the organization refuses fails the run with the refusal's words, as no outage", async () => {
  const refusal = { tag: "OutsideStepAccess", message: "this resource has no remote connector grant" };
  const result = await ask(function* ({ resource }) {
    return yield* Effect.fail(new Resources.ResourceCallRefused({ resource, call: "classifiers.classify", refusal }));
  });
  const failure = Option.getOrThrow(Result.getFailure(result));
  expect(failure).toBeInstanceOf(JevError);
  expect(failure).toMatchObject({
    reason: "the call classifiers.classify on resource jev was refused (OutsideStepAccess): this resource has no remote connector grant",
  });
});

test("a call that got no answer is a wait without consuming a try, and its reason keeps no transport error", async () => {
  const result = await ask(function* ({ resource }) {
    return yield* Effect.fail(new Resources.ResourceCallFailed({ resource, call: "classifiers.classify", cause: "TypeSafe answered HTTP 502" }));
  });
  const failure = Option.getOrThrow(Result.getFailure(result));
  expect(failure).toBeInstanceOf(OutsideServiceUnavailable);
  expect(failure).toMatchObject({ service: "jev", reason: "The run's classifier call got no answer", retryAt: Option.none() });
});
