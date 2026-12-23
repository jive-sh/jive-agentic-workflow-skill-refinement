import { OutsideServiceUnavailable } from "@jive-sh/workflow-platform"
import { Effect, Option, Schema } from "effect"
import { RefinementMachine, outsideFailureOf } from "./env"
import { CasesError, EvalCase, replayable } from "./evals/cases"
import { AgentRunner, FileStore } from "./platform"
import { refinementSteps, type RefinementHost } from "./refinement"
import { SkillFiles, type SkillFilesError } from "./skills/skill-text"
import { JevSpend, type Task } from "./steps-shared"
import { SelectedWriter } from "./writer/impl"
import { type IWriter, WriterError } from "./writer/interface"

/** A managed claim gets only the services granted to that step. The worker meters each agent call. */
export const managedHost = (task: Task, drafting: boolean, checkpoint?: import("./refinement/change").InstallCheckpoint) => Effect.gen(function* () {
  const files = yield* SkillFiles
  const machine = yield* RefinementMachine
  const store = yield* FileStore
  const runner = yield* Effect.serviceOption(AgentRunner)
  const spend = new JevSpend()
  const writes = new Map<string, string>()
  const text = (name: string) => Effect.gen(function* () {
    const written = writes.get(name)
    if (written !== undefined) return written
    const ref = task.files.find((f) => f.name === name)
    if (!ref) return yield* Effect.fail("the task carries no file " + name)
    return new TextDecoder().decode(yield* store.read(ref))
  })
  const writer: IWriter = {
    *write({system, prompt}) {
      if (Option.isNone(runner)) return yield* Effect.fail(new WriterError({reason: "This activity was not granted a writer"}))
      const call = yield* Effect.mapError(Effect.gen(() => runner.value.run({
        instructions: system, prompt, files: [], tools: {kind:"none"},
      })), e => outsideFailureOf(e) ?? new WriterError({ reason: e.message }))
      return { text: call.output, spend: {
        model: call.agent, inputTokens: call.spend.fresh, cacheReadTokens: call.spend.cacheRead,
        cacheWriteTokens: call.spend.cacheWrite, outputTokens: call.spend.output, costUsd: call.spend.costUsd,
      } }
    },
  }
  const decode = Schema.decodeUnknownEffect(Schema.fromJsonString(EvalCase))
  const readCaseFiles = () => Effect.gen(function* () {
    const all = yield* files.cases()
    const cases = []
    for (const {name, text} of all) {
      if (!name.endsWith(".json")) continue
      const evalCase = yield* Effect.mapError(decode(text), e => new CasesError({reason: name + ": " + e.message}))
      if (replayable(evalCase)) cases.push({file: name, evalCase})
    }
    return cases
  })
  const cached = (file: string) => Effect.gen(() => machine.cache.read(file))
  const host: RefinementHost<never, CasesError | SkillFilesError, unknown> = {
    join: (...parts) => parts.filter(Boolean).join("/"),
    runFolder: () => "", evalCasesFolder: () => "cases", retiredCasesFolder: () => "retired",
    caseNames: () => Effect.gen(() => files.caseNames()),
    exists: file => Effect.map(cached(file), Option.isSome),
    readJson: <A>(file: string) => Effect.gen(function* () {
      const raw = file.startsWith("judge-calibration/") ? Option.getOrThrow(yield* cached(file)) : yield* text(file)
      return yield* Effect.try(() => JSON.parse(raw) as A)
    }),
    writeJson: (file, value) => Effect.gen(function* () {
      const encoded = JSON.stringify(value, null, 1)
      if (file.startsWith("judge-calibration/")) yield* machine.cache.write({key: file, text: encoded})
      else writes.set(file, encoded)
    }),
    readCaseFiles,
    readCases: () => Effect.map(readCaseFiles(), all => all.map(c => c.evalCase)),
    readCase: ({file}) => Effect.gen(function* () {
      return yield* Effect.mapError(decode(yield* files.caseText(file)), e => new CasesError({reason: file + ": " + e.message}))
    }),
    recordCaseSection: input => Effect.gen(() => files.recordCaseSection(input)),
    retireCase: input => Effect.gen(() => files.retireCase(input)),
    recordJevSpend: (_, model, inputTokens, outputTokens) => Effect.sync(() => spend.add({model, inputTokens, outputTokens})),
    writeWithSpend: (selected, _, request) => {
      const call = Effect.gen(() => writer.write(request))
      return selected === writer ? call : Effect.provideService(call, SelectedWriter, selected)
    },
    unavailable: (service, reason) => new OutsideServiceUnavailable({service, reason, retryAt: Option.none()}),
  }
  const earlier = task.fields.earlierTries && drafting
    ? yield* text("earlier-tries.md") : ""
  const runtime = refinementSteps({
    host, checkpoint, writers: machine.writers, folders: {local:"", skills:""}, models: {jev: machine.jevModel},
    opusJudgeGrades: machine.baselines.replies, opusActionJudgeGrades: machine.baselines.actions,
    intake: {text: () => text("item.md"), recordInstalled: (_,record) => host.writeJson("installed.json",record)},
    platform: {tasks: {notesForAgent: () => Effect.gen(function* () {
      return [earlier, ...task.notes.slice(-12).map(n => "- " + n.note.slice(0,600))].filter(Boolean).join("\n")
    })}},
  })
  return {runtime, machine, files, text, writes, writer, spend}
})
