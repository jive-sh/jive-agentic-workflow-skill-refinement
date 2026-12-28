import { type StepOutcome, Workflow } from "@jive-sh/workflow-platform"
import { Effect, Option, Result, Schema } from "effect"
import { readText, RefinementMachine } from "./env"
import { checkpointFor, winnerOf } from "./install"
import { Jev } from "./jev/interface"
import { managedHost } from "./managed-host"
import { AgentRunner, FileStore } from "./platform"
import { activityDetails, DraftReply, modelGroups, needsClassifier, steps, titles, type Activities, type StepKey, type StepOutput } from "./refinement"
import { InstallCheckpoint } from "./refinement/change"
import { inputsOf, sharedInputsOf } from "./requeue"
import { shaOf, SkillFiles } from "./skills/skill-text"
import { guarded, RETRIES, step, type Task } from "./steps-shared"
import type { RefinementFields } from "./task"
import { Writer } from "./writer/interface"

const Progress = Schema.Struct({
  entries: Schema.Array(Schema.Struct({ key: Schema.String, value: Schema.Unknown })),
  checkpoint: Schema.optionalKey(InstallCheckpoint),
})
const progressFile = "progress.json"
class Next {
  constructor(readonly key: StepKey) {}
}

/** A claim executes one activity. Replay earlier results in order, then stop before the next call.
 * The shared workflow chooses which step comes next, including whether a revised draft needs new examples. */
const claim = (key: StepKey, task: Task) => Effect.gen(function* () {
  const progress: Array<typeof Progress.Type.entries[number]> = []
  let checkpoint: InstallCheckpoint | undefined
  if (key !== "CALIBRATE") {
    const raw = yield* readText(task.files, progressFile)
    if (shaOf(raw) !== task.fields.progressSha) return yield* Effect.fail("The step records changed after the last claim")
    const saved = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Progress))(raw)
    progress.push(...saved.entries)
    checkpoint = saved.checkpoint
  }
  const {runtime, machine, files, text, writes, writer, spend} = yield* managedHost(task, key, checkpoint)
  let position = 0
  let completed = false
  const activity = <K extends StepKey>(name: K) => ({
    run: <E,R>(execute: Effect.Effect<StepOutput<K>,E,R>) => Effect.gen(function* () {
      if (completed) return yield* Effect.fail(new Next(name))
      const record = progress[position++]
      if (record) {
        if (record.key !== name) return yield* Effect.fail("Unexpected activity in this task: " + record.key)
        const value = yield* Schema.decodeUnknownEffect(steps[name].success)(record.value)
        return value as StepOutput<K>
      }
      if (name !== key) return yield* Effect.fail("The workflow needs " + name + " before " + key)
      const value = yield* execute
      progress.push({key:name, value})
      completed = true
      return value
    })
  })
  const activities: Activities<unknown, never> = {
    CALIBRATE: activity("CALIBRATE"), CLASSIFY: activity("CLASSIFY"), DRAFT: activity("DRAFT"),
    CHOOSE: activity("CHOOSE"), RETIRE: activity("RETIRE"), AB: activity("AB"), JUDGE: activity("JUDGE"), INSTALL: activity("INSTALL")
  }
  const recorded = <K extends StepKey>(name: K) => {
    const entry = progress.findLast(p => p.key === name)
    return Schema.decodeUnknownSync(steps[name].success)(entry?.value) as StepOutput<K>
  }
  let rule = ""
  if (key === "INSTALL") {
    const draft = task.fields.draft
    const ranked = task.fields.ranked
    if (!draft || !ranked) return yield* Effect.fail("No draft and verdicts recorded")
    const draftBytes = yield* text(draft.file)
    const decoded = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(DraftReply))(draftBytes)
    const verified = winnerOf({
      draft: {...decoded, skill: draft.skill, draftedOn: draft.draftedOn, raw: draftBytes},
      draftBytes, draftSha: draft.sha, judgedText: yield* text(ranked.file), rankedSha: ranked.sha,
      winner: ranked.winner, wordsAfter: new Map(recorded("DRAFT").candidates.flatMap((c,i) => c.words ? [[i+1,c.words.after]] : [])),
    })
    if (Result.isFailure(verified)) return yield* Effect.fail(verified.failure)
    if (verified.success.number !== recorded("JUDGE").winner) return yield* Effect.fail("The recorded winner changed")
    rule = verified.success.candidate.summary
  }
  const result = yield* Effect.result(runtime.runFeedback({run:task.fields.item, item:task.fields.item, steps:activities}).pipe(
    Effect.provideService(Writer, writer),
  ))
  let next: StepKey | undefined
  if (Result.isFailure(result)) {
    if (result.failure instanceof Next) next = result.failure.key
    else if (key === "INSTALL" && typeof result.failure === "string" && result.failure.includes("no longer applies")) {
      const failureNote = result.failure
      return {
        next,
        gone: true,
        report: <const End extends string>(endState: End): StepOutcome<End, RefinementFields> =>
          Workflow.withNote(failureNote)(Workflow.outcome(endState)),
      }
    } else return yield* Effect.fail(result.failure)
  }
  if (!completed) return yield* Effect.fail("The claim ran no activity")
  if (key === "JUDGE" && next === "INSTALL") {
    const draft = recorded("DRAFT")
    const winner = recorded("JUDGE").winner
    const raw = yield* text(draft.file)
    if (shaOf(raw) !== task.fields.draft?.sha) return yield* Effect.fail("the draft file isn't the one Draft recorded")
    const reply = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(DraftReply))(raw)
    checkpoint = yield* checkpointFor(draft.skill, reply, winner)
  }
  const saved = JSON.stringify({entries:progress, checkpoint})
  writes.set(progressFile, saved)
  const progressSha = shaOf(saved)
  const note = <K extends StepKey>(name: K) => {
    const reason: (output: StepOutput<K>) => string = steps[name].reason as (output: StepOutput<K>) => string
    return reason(recorded(name))
  }
  const noteText = [note(key), spend.line].filter(Boolean).join("; ")
  const newFiles = [...writes].map(([name,value]) => ({name,bytes:new TextEncoder().encode(value)}))
  const calibrateInputs = key === "CALIBRATE"
    ? inputsOf(yield* text("item.md"), sharedInputsOf({ machine, skillsSha: yield* files.textSha() }))
    : ""
  const draftRecord = key === "DRAFT" ? recorded("DRAFT") : null
  const draftSha = draftRecord !== null ? shaOf(yield* text(draftRecord.file)) : ""
  const rankedRecord = key === "JUDGE" ? recorded("JUDGE") : null
  const rankedSha = rankedRecord !== null ? shaOf(yield* text(rankedRecord.file)) : ""
  const applyFields = <const End extends string>(base: ReturnType<typeof Workflow.outcome<End>>): StepOutcome<End, RefinementFields> => {
    if (key === "CALIBRATE") return Workflow.withFields({
      round: 1, inputs: calibrateInputs,
      classified: null, draft: null, chosenCases: null, previousWhy: null, currentText: null, ranked: null, installed: null, progressSha,
    })(base)
    if (key === "CLASSIFY") return Workflow.withFields({ classified: recorded(key), progressSha })(base)
    if (key === "DRAFT" && draftRecord !== null) return Workflow.withFields({ round: progress.filter(p => p.key === key).length, draft: { ...draftRecord, sha: draftSha }, progressSha })(base)
    if (key === "CHOOSE") return Workflow.withFields({ chosenCases: recorded(key).cases, progressSha })(base)
    if (key === "RETIRE") {
      const goneCases = new Set(recorded(key).retired.map(c => c.case))
      return Workflow.withFields({ chosenCases: recorded("CHOOSE").cases.filter(id => !goneCases.has(id)), progressSha })(base)
    }
    if (key === "JUDGE" && rankedRecord !== null) return Workflow.withFields({ ranked: { ...rankedRecord, sha: rankedSha }, progressSha })(base)
    if (key === "INSTALL") return Workflow.withFields({ installed: { ...recorded(key), rule }, progressSha })(base)
    return Workflow.withFields({ progressSha })(base)
  }
  return {
    next,
    gone: false,
    report: <const End extends string>(endState: End): StepOutcome<End, RefinementFields> => {
      const withFields = applyFields(Workflow.outcome(endState))
      const withFiles = newFiles.length > 0 ? Workflow.withFiles(newFiles)(withFields) : withFields
      return noteText.length > 0 ? Workflow.withNote(noteText)(withFiles) : withFiles
    },
  }
})

const description = (key: StepKey) => {
  const detail = activityDetails[key]
  return {
    ...Workflow.ACTIVITY_DEFAULTS,
    title: titles[key],
    description: steps[key].description,
    ...("question" in detail ? { maybeQuestion: Option.some(detail.question) } : {}),
    ...("effects" in detail ? { effects: detail.effects } : {}),
  }
}
const sharedServices = [SkillFiles, FileStore, RefinementMachine] as const
const decisionServices = [Jev, ...sharedServices] as const

type GroupStep<Group extends "drafting" | "checking"> = {
  [K in StepKey]: typeof steps[K]["modelGroup"] extends Group ? K : never
}[StepKey]
type Exit<S extends readonly [string, ...string[]]> = (next: StepKey | undefined, gone: boolean) => S[number]

/** Translate the activity chosen by runFeedback to the corresponding BPMN exit. */
const binding = <const S extends readonly [string, ...string[]]>(key: StepKey, endStates: S, exit: Exit<S>) => ({
  ...Workflow.STEP_DEFAULTS,
  endStates,
  maybeRetries: Option.some(RETRIES),
  run: function* (task: Task) {
    return yield* guarded(function* () {
      const { next, gone, report } = yield* claim(key, task)
      return report(exit(next, gone))
    })
  },
})

const decision = <K extends GroupStep<"checking">>(key: K, exit: Exit<typeof steps[K]["endStates"]>) => {
  const { modelGroup } = steps[key]
  const bound = binding<typeof steps[K]["endStates"]>(key, steps[key].endStates, exit)
  return step.decision({ ...bound, modelGroup, activity: description(key), access: { ...Workflow.NO_ACCESS, services: decisionServices } })
}
const agent = <K extends GroupStep<"drafting">>(key: K, exit: Exit<typeof steps[K]["endStates"]>) => {
  const { modelGroup } = steps[key]
  const classifier = needsClassifier(key)
  return step.agent({
    ...binding<typeof steps[K]["endStates"]>(key, steps[key].endStates, exit),
    maybeActivity: Option.some(description(key)),
    modelGroup,
    access: {
      ...Workflow.NO_ACCESS,
      services: [AgentRunner, ...(classifier ? decisionServices : sharedServices)],
      resources: classifier ? [modelGroups.checking.choices[0].resource] : [],
    },
  })
}

export const calibrate = agent("CALIBRATE", next => next ? "usable" : "notUsable")
export const classify = decision("CLASSIFY", () => "classified")
export const draft = agent("DRAFT", next =>
  next === "CHOOSE" ? "drafted" : next === "AB" ? "covered" : next === "DRAFT" ? "draftAgain" : "noneApplied")
export const choose = decision("CHOOSE", () => "chosen")
export const retire = decision("RETIRE", () => "retired")
export const ab = agent("AB", () => "written")
export const judge = agent("JUDGE", next => next === "INSTALL" ? "winner" : next ? "draftAgain" : "noWinner")
export const install = decision("INSTALL", (_, gone) => gone ? "noLongerApplies" : "installed")
