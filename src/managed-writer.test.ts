/**
 * The worker's generative steps run on the machine's inference subscriptions, which the daemon supplies in the order its
 * owner configured: a step's call goes to the machine's writer, and the reset a refusing subscription stated reaches the
 * platform as the run's `retryAt`, so the item keeps its place until then and the run is no try.
 */
import { expect, test } from "bun:test"
import { OutsideServiceUnavailable } from "@jive-sh/workflow-platform"
import { Effect, Option, Result } from "effect"
import { managedWorkerServices } from "./managed-worker"
import { Jev } from "./jev/interface"
import { writersForClaim } from "./managed-host"
import { modelGroups } from "./refinement"
import type { IRefinementMachine } from "./env"
import { JevLive } from "./jev/impl"
import { guarded, write } from "./steps-shared"
import type { MachineWritten } from "./writer/interface"

const SPEND = { model: "gpt-test", inputTokens: 3, cacheReadTokens: 1, cacheWriteTokens: 0, outputTokens: 2, costUsd: 0 }

/** The worker's services over a machine whose writer gives `answers` in turn; every request and transcript is kept. */
const machine = (answers: ReadonlyArray<MachineWritten>) => {
  const asked: Array<{ readonly system: string; readonly prompt: string }> = []
  const transcripts: string[] = []
  const layer = managedWorkerServices({
    machine: {
      cache: { *read() { return Option.none() }, *write() {} },
      jevModel: "jev-latest", writerModel: "codex:.codex (gpt-test), claude:.claude (claude-test)", name: "testbox", now: () => 0,
      baselines: { replies: [], actions: [] },
    },
    skillSync: async () => { throw new Error("the fixture has no skill-sync service") },
    jev: { apiKey: () => "", model: "jev-latest" },
    writer: {
      runsOn: "codex:.codex (gpt-test), claude:.claude (claude-test)",
      write: async (input) => { asked.push(input); return answers[asked.length - 1]! },
    },
    writeTranscript: async ({ name }) => { transcripts.push(name); return { name, ref: `ref-${name}` } },
  })
  /** One step's call, as a step makes it: through the agent runner, inside `guarded`. */
  const call = () => Effect.runPromise(Effect.result(Effect.gen(function* () {
    return yield* guarded(function* () { return yield* write({ instructions: "the rules", prompt: "the request" }) })
  }).pipe(Effect.provide(layer))))
  return { call, asked, transcripts }
}

test("a step's call is answered by the machine's writer, with its transcript kept", async () => {
  const m = machine([{ written: { text: "the reply", spend: SPEND } }])
  const result = await m.call()
  expect(Result.isSuccess(result) && result.success).toBe("the reply")
  expect(m.asked).toEqual([{ system: "the rules", prompt: "the request" }])
  expect(m.transcripts).toHaveLength(1)
})

test("no subscription free: the reset it stated is the run's retryAt, and the run is no try", async () => {
  const retryAt = Date.parse("2026-12-18T06:00:00Z")
  const m = machine([{ unavailable: { service: "writer", reason: "writers unavailable: codex:.codex usage limit; retry at 2026-12-18T06:00:00.000Z", retryAt } }])
  const result = await m.call()
  expect(Result.isFailure(result)).toBe(true)
  const failure = Result.isFailure(result) ? result.failure : undefined
  expect(failure).toBeInstanceOf(OutsideServiceUnavailable)
  expect(failure).toMatchObject({ service: "writer", retryAt: Option.some(retryAt) })
})

test("no subscription free and no time stated: the platform's own wait applies", async () => {
  const m = machine([{ unavailable: { service: "writer", reason: "writers unavailable: claude:.claude signed out", retryAt: null } }])
  const result = await m.call()
  const failure = Result.isFailure(result) ? result.failure : undefined
  expect(failure).toBeInstanceOf(OutsideServiceUnavailable)
  expect(failure).toMatchObject({ retryAt: Option.none() })
})

test("any other failure of the machine's writer is the run's own: a try", async () => {
  const m = machine([{ failed: "codex exec failed: the request was malformed" }])
  const result = await m.call()
  expect(Result.isFailure(result)).toBe(true)
  expect(Result.isFailure(result) ? result.failure : undefined).not.toBeInstanceOf(OutsideServiceUnavailable)
})

test("a missing classifier key waits without making a request or consuming a try", async () => {
  const result = await Effect.runPromise(Effect.result(Effect.gen(function* () {
    return yield* (yield* Jev).ask({ state: {}, questions: {} })
  }).pipe(Effect.provide(JevLive({ model: "jev-latest", apiKey: () => "" })))))
  expect(Result.isFailure(result) && result.failure).toMatchObject({
    _tag: "OutsideServiceUnavailable", service: "jev", reason: "The classifier is no longer signed in",
  })
})

test("same-model connectors cannot substitute for one another, and changed models cannot run", async () => {
  const choice = { ...modelGroups.drafting.choices[1], connector: "Second" }
  const classifier = { ...modelGroups.checking.choices[0], connector: "Classifier" }
  const machine: IRefinementMachine = {
    cache: { *read() { return Option.none() }, *write() {} },
    jevModel: classifier.model, writerModel: choice.model, name: "device", now: () => 0,
    baselines: { replies: [], actions: [] },
    bindings: {
      jevConnector: classifier.connector,
      forChoice: requested => requested.connector !== choice.connector ? undefined : {
        run: use => use({
          tool: "Second", provider: "claude", model: "changed",
          *write() { throw new Error("The wrong model must never be called") },
        }),
      },
    },
  }
  const wrongConnector = await Effect.runPromise(Effect.result(writersForClaim({
    machine, key: "DRAFT", maybeChoice: Option.some({ ...choice, connector: "First" }),
  })))
  const wrongClassifier = await Effect.runPromise(Effect.result(writersForClaim({
    machine, key: "INSTALL", maybeChoice: Option.some({ ...classifier, connector: "Other" }),
  })))
  const wrongModel = await Effect.runPromise(Effect.result(Effect.gen(function* () {
    const selected = yield* writersForClaim({ machine, key: "AB", maybeChoice: Option.some(choice) })
    return yield* selected!.run(() => Effect.die("The wrong backend cannot start a comparison"))
  })))
  for (const result of [wrongConnector, wrongClassifier, wrongModel]) {
    expect(Result.isFailure(result) && result.failure).toBeInstanceOf(OutsideServiceUnavailable)
  }
})
