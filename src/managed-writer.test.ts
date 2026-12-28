/**
 * The worker's generative steps run on the machine's inference subscriptions, which the daemon supplies in the order its
 * owner configured: a step's call goes to the machine's writer, and the reset a refusing subscription stated reaches the
 * platform as the run's `retryAt`, so the item keeps its place until then and the run is no try.
 */
import { expect, test } from "bun:test";
import { AgentRunner as Agents, OutsideServiceUnavailable } from "@jive-sh/workflow-platform";
import { Array, Effect, Option, Result } from "effect";
import { managedWorkerServices } from "./managed-worker";
import { Jev } from "./jev/interface";
import { writersForClaim } from "./managed-host";
import { AgentRunner } from "./platform";
import { modelGroups } from "./refinement";
import { JevLive } from "./jev/impl";
import { guarded } from "./steps-shared";
import type { MachineWritten } from "./writer/interface";
import { BARE_MACHINE, BARE_SERVICES, BARE_WRITER } from "./testing/harness";

const SPEND = { model: "gpt-test", inputTokens: 3, cacheReadTokens: 1, cacheWriteTokens: 0, outputTokens: 2, costUsd: 0 };

/** The worker's services over a machine whose writer gives `answers` in turn; every request and transcript is kept. */
const machine = (answers: ReadonlyArray<MachineWritten>) => {
  const asked: Array<{ readonly system: string; readonly prompt: string }> = [];
  const transcripts: string[] = [];
  const layer = managedWorkerServices({
    ...BARE_SERVICES,
    writer: {
      ...BARE_WRITER,
      runsOn: "codex:first (gpt-test), claude:second (claude-test)",
      write: async (input) => {
        asked.push(input);
        return Option.getOrThrow(Array.get(answers, asked.length - 1));
      },
    },
    writeTranscript: async ({ name }) => {
      transcripts.push(name);
      return { name, ref: `ref-${name}` };
    },
  });
  /** One step's call, as a step makes it: through the agent runner, inside `guarded`. */
  const call = () =>
    Effect.runPromise(
      Effect.result(
        Effect.gen(() =>
          guarded(function* () {
            const runner = yield* AgentRunner;
            const { output } = yield* runner.run({ ...Agents.RUN_DEFAULTS, maybeInstructions: Option.some("the rules"), prompt: "the request", files: [] });
            return output;
          }),
        ).pipe(Effect.provide(layer)),
      ),
    );
  return { call, asked, transcripts };
};

test("a step's call is answered by the machine's writer, with its transcript kept", async () => {
  const m = machine([{ written: { text: "the reply", spend: SPEND, maybeUsage: Option.none() } }]);
  expect(await m.call()).toEqual(Result.succeed("the reply"));
  expect(m.asked).toEqual([{ system: "the rules", prompt: "the request" }]);
  expect(m.transcripts).toHaveLength(1);
});

test("no subscription free: the reset it stated is the run's retryAt, and the run is no try", async () => {
  const maybeRetryAt = Option.some(Date.parse("2026-12-18T06:00:00Z"));
  const reason = "writers unavailable: codex:first usage limit; retry at 2026-12-18T06:00:00.000Z";
  const m = machine([{ unavailable: { service: "writer", reason, maybeRetryAt } }]);
  const failure = Option.getOrThrow(Result.getFailure(await m.call()));
  expect(failure).toBeInstanceOf(OutsideServiceUnavailable);
  expect(failure).toMatchObject({ service: "writer", retryAt: maybeRetryAt });
});

test("no subscription free and no time stated: the platform's own wait applies", async () => {
  const m = machine([{ unavailable: { service: "writer", reason: "writers unavailable: claude:second signed out", maybeRetryAt: Option.none() } }]);
  const failure = Option.getOrThrow(Result.getFailure(await m.call()));
  expect(failure).toBeInstanceOf(OutsideServiceUnavailable);
  expect(failure).toMatchObject({ retryAt: Option.none() });
});

test("any other failure of the machine's writer is the run's own: a try, recorded with the reason the writer gave", async () => {
  const m = machine([{ failed: "the request was malformed" }]);
  expect(await m.call()).toEqual(Result.fail("the agent run failed: WriterError: the request was malformed"));
});

test("an error the machine's writer throws is recorded by its kind alone, since its message can name a folder of the machine", async () => {
  // With no answer left to give, the fake writer throws.
  const failure = Option.getOrThrow(Result.getFailure(await machine([]).call()));
  expect(failure).toBe("the agent run failed: WriterError: the machine's writer failed: Error");
});

test("a missing classifier key waits without making a request or consuming a try", async () => {
  const result = await Effect.runPromise(
    Effect.result(
      Effect.gen(function* () {
        return yield* (yield* Jev).ask({ state: {}, questions: {} });
      }).pipe(Effect.provide(JevLive(BARE_SERVICES.jev))),
    ),
  );
  expect(Option.getOrThrow(Result.getFailure(result))).toMatchObject({
    _tag: "OutsideServiceUnavailable",
    service: "jev",
    reason: "The classifier is no longer signed in",
  });
});

const choice = { ...modelGroups.drafting.choices[1], connector: "Second" };
const classifier = { ...modelGroups.checking.choices[0], connector: "Classifier" };
/** A machine whose one writer is bound to `choice`, and now runs another model. */
const bound = {
  ...BARE_MACHINE,
  jevModel: classifier.model,
  maybeBindings: Option.some({
    maybeJevConnector: Option.some(classifier.connector),
    selectionFor: ({ connector }: { readonly connector: string }) =>
      Option.liftPredicate(
        {
          run: <A, E, R>(use: (backend: typeof changedWriter) => Effect.Effect<A, E, R>) => use(changedWriter),
        },
        () => connector === choice.connector,
      ),
  }),
};
const changedWriter = {
  tool: "Second",
  provider: "claude",
  model: "changed",
  *write() {
    return yield* Effect.die("The wrong model must never be called");
  },
};

test("same-model connectors cannot substitute for one another, and changed models cannot run", async () => {
  const reasonOf = async <A, E>(claim: Effect.Effect<A, E>) => {
    const failure = Option.getOrThrow(Result.getFailure(await Effect.runPromise(Effect.result(claim))));
    expect(failure).toBeInstanceOf(OutsideServiceUnavailable);
    return failure instanceof OutsideServiceUnavailable ? failure.reason : "";
  };
  const claim = writersForClaim({ machine: bound, key: "DRAFT", maybeChoice: Option.some({ ...choice, connector: "First" }) });
  expect(await reasonOf(claim)).toBe("The selected writer is no longer bound");
  const decision = writersForClaim({ machine: bound, key: "INSTALL", maybeChoice: Option.some({ ...classifier, connector: "Other" }) });
  expect(await reasonOf(decision)).toBe("The classifier connector changed");
  const comparison = Effect.gen(function* () {
    const maybeSelected = yield* writersForClaim({ machine: bound, key: "AB", maybeChoice: Option.some(choice) });
    return yield* Option.getOrThrow(maybeSelected).run(() => Effect.die("The wrong backend cannot start a comparison"));
  });
  expect(await reasonOf(comparison)).toBe("The writer model changed");
});

test.each([
  { name: "a claim with no model selection", key: "DRAFT", maybeChoice: Option.none(), reason: "The claim has no model selection" },
  { name: "a model of another group", key: "DRAFT", maybeChoice: Option.some(classifier), reason: "The selected model is outside the step's group" },
  {
    name: "a selection with no connector",
    key: "AB",
    maybeChoice: Option.some({ ...choice, connector: " " }),
    reason: "The selected model is outside the step's group",
  },
] as const)("$name is refused before any skill is read", async ({ key, maybeChoice, reason }) => {
  const result = await Effect.runPromise(Effect.result(writersForClaim({ machine: bound, key, maybeChoice })));
  expect(Option.getOrThrow(Result.getFailure(result))).toMatchObject({ _tag: "OutsideServiceUnavailable", reason });
});

test.each([
  { name: "no classifier connector", maybeJevConnector: Option.none(), jevModel: classifier.model },
  { name: "a blank classifier connector", maybeJevConnector: Option.some(" "), jevModel: classifier.model },
  { name: "another classifier model", maybeJevConnector: Option.some(classifier.connector), jevModel: "jev-old" },
])("a step that also classifies is refused on a machine with $name", async ({ maybeJevConnector, jevModel }) => {
  const maybeBindings = Option.map(bound.maybeBindings, (bindings) => ({ ...bindings, maybeJevConnector }));
  const claim = writersForClaim({ machine: { ...bound, jevModel, maybeBindings }, key: "DRAFT", maybeChoice: Option.some(choice) });
  const result = await Effect.runPromise(Effect.result(claim));
  expect(Option.getOrThrow(Result.getFailure(result))).toMatchObject({ reason: "The declared classifier is not bound on this worker" });
});
