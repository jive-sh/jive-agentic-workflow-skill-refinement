import { FileStore, Tasks } from "./platform"
import { step } from "./steps-shared"
import { draftVersion } from "./draft-prompts"
import { RefinementMachine, readText } from "./env"
import { judgeVersion } from "./evals/cases"
import { shaOf, SkillFiles } from "./skills/skill-text"

/** Everything an item runs on beyond its text, on this machine: the skills' text, Draft's and the judge's versions and the models. */
export const machineInputsOf = (input: { readonly machine: { readonly jevModel: string; readonly writerModel: string }; readonly skillsSha: string }): string =>
  JSON.stringify({ judge: judgeVersion(), draft: draftVersion(), skills: input.skillsSha, jev: input.machine.jevModel, writer: input.machine.writerModel })

/** An item's inputs: its own text and everything beyond it. */
export const inputsOf = (itemText: string, machineInputs: string): string => shaOf(`${itemText}\n${machineInputs}`)

/**
 * Why a parked item runs again, if it does: its retry time passed, or what it ran on changed (its text, a skill, Draft, the
 * judge or a model). An item waiting on an outside service waits for its time alone. Pure.
 */
export const rerunOf = (input: {
  readonly now: number
  readonly waitsOnService: boolean
  readonly retryAt: number | null
  readonly inputs: string | null
  readonly currentInputs: string
}): string | undefined => {
  if (input.waitsOnService) return input.retryAt !== null && input.retryAt <= input.now ? `its retry time ${new Date(input.retryAt * 1000).toISOString()} passed` : undefined
  return input.inputs !== null && input.inputs !== input.currentInputs ? "what it ran on changed: its text, a skill, Draft, the judge or a model" : undefined
}

/**
 * The fields of the task each turn of the 5-minute timer starts (`jive:turn` in the diagram): a turn carries no feedback
 * item, so it names none, and `refinementTask` keeps refusing a feedback task without its item and machine.
 */
export const requeueTurn = { item: "", machine: "" }

/** The ends a parked item can be sent back from, and the event it is sent back through. */
const PARKED = ["noWinner", "noCandidate", "noLongerApplies", "judgeNotCalibrated", "waitingOnService", "failed"] as const

/**
 * The step the workflow's 5-minute timer starts, on a turn task that carries no item of its own. It sends back each
 * parked item whose reason to wait is gone (`rerunOf`). It acts only while this machine's skills are up to
 * date with the synced list, so a copy that hasn't pulled an edit yet never counts it as a changed input.
 */
export const requeueDue = step.code({
  endStates: ["checked"],
  access: { services: [SkillFiles, RefinementMachine, Tasks, FileStore], tasks: { read: ["skillRefinement"], write: ["skillRefinement"] } },
  run: function* () {
    const machine = yield* RefinementMachine
    const tasks = yield* Tasks
    const files = yield* SkillFiles
    if (!(yield* files.syncedUp())) return { endState: "checked" as const, note: "this machine's skills aren't up to date with the synced list; nothing is compared" }
    const now = machine.now()
    const machineInputs = machineInputsOf({ machine, skillsSha: yield* files.textSha() })
    const others: Array<{ readonly workflow: string; readonly taskId: string; readonly note: string; readonly requeue: { readonly event: string } }> = []
    const seen: Array<string> = []
    for (const end of PARKED) {
      for (const parked of yield* tasks.find({ workflow: "skillRefinement", at: { end }, limit: 200 })) {
        const fields = parked.fields as { readonly retryAt?: number | null; readonly inputs?: string | null }
        // An item waiting only on an outside service needs no file read; the rest compare their own text.
        const itemText = end === "waitingOnService" ? "" : yield* readText(parked.files, "item.md")
        const why = rerunOf({
          now,
          waitsOnService: end === "waitingOnService",
          retryAt: fields.retryAt ?? null,
          inputs: fields.inputs ?? null,
          currentInputs: inputsOf(itemText, machineInputs),
        })
        if (why === undefined) continue
        seen.push(parked.taskId)
        others.push({ workflow: "skillRefinement", taskId: parked.taskId, note: `sent back to be run again: ${why}`, requeue: { event: "request" } })
      }
    }
    return { endState: "checked" as const, others, note: `${seen.length} parked items sent back` }
  },
})
