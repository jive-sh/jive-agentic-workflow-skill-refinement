/**
 * The worker's generative steps run on the machine's inference subscriptions, which the daemon supplies in the order its
 * owner configured: a step's call goes to the machine's writer, and the reset a refusing subscription stated reaches the
 * platform as the run's `retryAt`, so the item keeps its place until then and the run is no try.
 */
import { expect, test } from "bun:test"
import { OutsideServiceUnavailable } from "@jive-sh/workflow-platform"
import { Effect, Option, Result } from "effect"
import { managedWorkerServices } from "./managed-worker"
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
