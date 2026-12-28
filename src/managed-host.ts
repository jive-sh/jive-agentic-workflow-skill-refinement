import { AgentRunner as Agents, OutsideServiceUnavailable } from "@jive-sh/workflow-platform"
import { Effect, Option, Schema } from "effect"
import { RefinementMachine, outsideFailureOf, type IRefinementMachine } from "./env"
import { CasesError, EvalCase, replayable } from "./evals/cases"
import { AgentRunner, FileStore } from "./platform"
import { modelGroups, needsClassifier, refinementSteps, steps, type RefinementHost, type StepKey, type WriterSelection } from "./refinement"
import { SkillFiles, type SkillFilesError } from "./skills/skill-text"
import { JevSpend, type Task } from "./steps-shared"
import { SelectedWriter } from "./writer/impl"
import { type IWriter, WriterError } from "./writer/interface"

const unavailable = (reason: string) => new OutsideServiceUnavailable({
  service: "inference", reason, retryAt: Option.none(),
})

/** Resolve the claim before reading skill data. The daemon owns account identity and live availability. */
export const writersForClaim = ({ machine, key, maybeChoice }: {
  machine: IRefinementMachine
  key: StepKey
  maybeChoice: Task["maybeModelChoice"]
}) => Effect.gen(function* () {
  const { bindings } = machine
  if (Option.isNone(maybeChoice)) {
    if (!bindings) return machine.writers
    return yield* Effect.fail(unavailable("The claim has no model selection"))
  }
  const choice = maybeChoice.value
  const group = modelGroups[steps[key].modelGroup]
  if (!choice.connector.trim() || !group.choices.some(c => c.resource === choice.resource && c.model === choice.model)) {
    return yield* Effect.fail(unavailable("The selected model is outside the step's group"))
  }
  const classifier = modelGroups.checking.choices[0]
  if (needsClassifier(key) && (!bindings?.jevConnector?.trim() || machine.jevModel !== classifier.model)) {
    return yield* Effect.fail(unavailable("The declared classifier is not bound on this worker"))
  }
  if (group.kind === "decision") {
    if (bindings?.jevConnector !== choice.connector) return yield* Effect.fail(unavailable("The classifier connector changed"))
    return machine.writers
  }
  const selection = bindings?.forChoice?.(choice)
  if (!selection) return yield* Effect.fail(unavailable("The selected writer is no longer bound"))
  const pinned: WriterSelection = {
    run: use => selection.run(backend => Effect.gen(function* () {
      if (backend.model !== choice.model) return yield* Effect.fail(unavailable("The writer model changed"))
      // A comparison can reuse replies only on the same public binding. Never persist a private account path.
      return yield* use({
        model: backend.model, provider: backend.provider,
        tool: JSON.stringify([choice.resource, choice.model, choice.connector]),
        write: request => backend.write(request),
      })
    })),
  }
  return pinned
})

/** A managed claim gets only the services granted to that step. The worker meters each agent call. */
export const managedHost = (task: Task, key: StepKey, checkpoint?: import("./refinement/change").InstallCheckpoint) => Effect.gen(function* () {
  const files = yield* SkillFiles
  const machine = yield* RefinementMachine
  const writers = yield* writersForClaim({ machine, key, maybeChoice: task.maybeModelChoice })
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
        ...Agents.RUN_DEFAULTS, maybeInstructions: Option.some(system), prompt, files: [],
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
      const metered = (backend: IWriter) => Effect.provideService(call, SelectedWriter, {
        ...(Option.isSome(task.maybeModelChoice) ? { choice: task.maybeModelChoice.value } : {}),
        write: input => backend.write(input),
      })
      if (selected !== writer) return metered(selected)
      // Draft calls the default writer directly. Comparisons and action grading already select a whole batch.
      if (Option.isSome(task.maybeModelChoice) && writers) return writers.run(metered)
      return call
    },
    unavailable: (service, reason) => new OutsideServiceUnavailable({service, reason, retryAt: Option.none()}),
  }
  const earlier = task.fields.earlierTries && key === "DRAFT"
    ? yield* text("earlier-tries.md") : ""
  const runtime = refinementSteps({
    host, checkpoint, writers, folders: {local:"", skills:""}, models: {jev: machine.jevModel},
    opusJudgeGrades: machine.baselines.replies, opusActionJudgeGrades: machine.baselines.actions,
    intake: {text: () => text("item.md"), recordInstalled: (_,record) => host.writeJson("installed.json",record)},
    platform: {tasks: {notesForAgent: () => Effect.gen(function* () {
      return [earlier, ...task.notes.slice(-12).map(n => "- " + n.note.slice(0,600))].filter(Boolean).join("\n")
    })}},
  })
  return {runtime, machine, files, text, writes, writer, spend}
})
