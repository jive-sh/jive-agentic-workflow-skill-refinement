import { AgentRunner, FileStore } from "./platform"
import { Effect, Schema } from "effect"
import fs from "node:fs"
import path from "node:path"
import { actionJudgePrompt, actionPasses, ActionVerdict, type EvalCase, judgeOf, judgeQuestions, judgeState, readCases, verdictOf } from "./evals/cases"
import { Jev } from "./jev/interface"
import { inputsOf, machineInputsOf } from "./requeue"
import { judgeKey, readText, RefinementMachine } from "./env"
import { askJev, decodeModelJson, guarded, JevSpend, RETRIES, step, write } from "./steps-shared"
import { shaOf } from "./skills/skill-text"

export const Calibration = Schema.Struct({
  fingerprint: Schema.String, agreed: Schema.Finite, graded: Schema.Finite, opusAgreed: Schema.Finite, opusGraded: Schema.Finite,
  actionAgreed: Schema.Finite, actionGraded: Schema.Finite, actionBaselineAgreed: Schema.Finite, actionBaselineGraded: Schema.Finite,
  usable: Schema.Boolean,
})
export type Calibration = typeof Calibration.Type

/** What calibration measured, in a line: each judge against its baseline. Pure. */
export const calibrationLine = (c: Calibration) =>
  `Jev agrees with Alex on ${c.agreed} of ${c.graded} original replies (Opus judge: ${c.opusAgreed} of ${c.opusGraded}); the action judge fails ${c.actionAgreed} of ${c.actionGraded} action originals he objected to (original prompt: ${c.actionBaselineAgreed} of ${c.actionBaselineGraded})`

/** Where the A/B examples are, in the synced skills folder. */
export const evalCasesFolder = (skillsRoot: string) => path.join(skillsRoot, "agentic-collaboration", "evals", "cases")

const WRITERS_AT_ONCE = 4

/** The Opus judge's grade of one plan and reply for an action case. */
export const opusGrade = function* (input: { readonly c: typeof EvalCase.Type; readonly reply: string }) {
  const text = yield* write({ instructions: "You grade one agent's plan and reply. Return only the JSON asked for.", prompt: actionJudgePrompt(input.c, input.reply) })
  return yield* decodeModelJson(ActionVerdict, text, `the Opus judge's verdict on ${input.c.id}`)
}

/**
 * BOTH JUDGES ARE HELD TO A BAR BEFORE ANY ITEM'S MODEL CALL, once per judge version and machine (the result is cached
 * beside the skills). Jev must agree with Alex on the original replies at least as often as the Opus judge did; the Opus
 * judge of action cases must fail at least as many of the action originals he objected to as the evals' original
 * action-judge prompt did. A judge below its bar ends the item here, spending no model call on it.
 */
const calibrateNow = function* (spend: JevSpend) {
  const machine = yield* RefinementMachine
  const all = yield* readCases(evalCasesFolder(machine.skillsRoot))
  const replyCases = new Set(all.filter((c) => judgeOf(c) === "jev").map((c) => c.id))
  const opus = machine.baselines.replies.filter((o) => replyCases.has(o.case))
  const actionBaseline = machine.baselines.actions
  // With no grade to compare against, the bar would be zero and any judge would pass it.
  if (opus.length === 0 || actionBaseline.length === 0) return yield* Effect.fail("the Opus judge has no baseline grades, so no judge can be held to them")
  const graded = new Set(opus.map((o) => o.case))
  const cases = all.filter((c) => graded.has(c.id))
  const actionIds = new Set(actionBaseline.map((o) => o.case))
  const actionCases = all.filter((c) => actionIds.has(c.id))
  const fingerprint = shaOf(`${judgeKey(machine)}\n${JSON.stringify([...cases, ...actionCases].map((c) => [c.id, c.original_reply]))}`)
  const file = path.join(machine.cacheRoot, "judge-calibration", `${fingerprint}.json`)
  if (fs.existsSync(file)) return Schema.decodeUnknownSync(Calibration)(JSON.parse(fs.readFileSync(file, "utf8")))
  // He objected to every original reply but the ones he labelled good: a judge agrees with him when it fails those and passes these.
  const wanted = (id: string) => id.startsWith("good-")
  const verdicts = yield* Effect.forEach(cases, (c) => Effect.gen(function* () {
    const asked = yield* askJev(spend, { state: judgeState(c, c.original_reply), questions: judgeQuestions() })
    return { id: c.id, verdict: verdictOf(asked.answers as Record<string, number>) }
  }), { concurrency: 8 })
  const agreed = verdicts.filter((v) => v.verdict.pass === wanted(v.id)).length
  const opusAgreed = opus.filter((o) => o.pass === wanted(o.case)).length
  const actions = yield* Effect.forEach(actionCases, (c) => Effect.gen(function* () {
    const verdict = yield* opusGrade({ c, reply: c.original_reply })
    return { id: c.id, pass: actionPasses(verdict) }
  }), { concurrency: WRITERS_AT_ONCE })
  const actionAgreed = actions.filter((a) => !a.pass).length
  const actionBaselineAgreed = actionBaseline.filter((o) => !o.pass).length
  const result: Calibration = {
    fingerprint, agreed, graded: verdicts.length, opusAgreed, opusGraded: opus.length,
    actionAgreed, actionGraded: actions.length, actionBaselineAgreed, actionBaselineGraded: actionBaseline.length,
    usable: verdicts.length > 0 && agreed / verdicts.length >= opusAgreed / opus.length && actionAgreed / actions.length >= actionBaselineAgreed / actionBaseline.length,
  }
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, JSON.stringify(result, null, 1))
  return result
}

export const calibrate = step.agent({
  endStates: ["usable", "notUsable", "waitingOnService", "failed"],
  access: { services: [AgentRunner, Jev, FileStore, RefinementMachine] },
  retries: RETRIES,
  run: function* (task) {
    return yield* guarded(function* () {
      const machine = yield* RefinementMachine
      const spend = new JevSpend()
      const itemText = yield* readText(task.files, "item.md")
      const c = yield* calibrateNow(spend)
      // Each pass starts from empty results, and records what it ran on: a parked item runs again once that changes.
      return {
        endState: c.usable ? ("usable" as const) : ("notUsable" as const),
        fields: {
          round: 1, inputs: inputsOf(itemText, machineInputsOf(machine)), chosenCases: null, draft: null, previousWhy: null,
          currentText: null, ranked: null, retryAt: null, classified: null,
        },
        note: [calibrationLine(c), spend.line].filter(Boolean).join("; "),
      }
    })
  },
})
