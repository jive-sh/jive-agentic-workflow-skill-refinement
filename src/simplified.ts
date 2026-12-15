import { Effect } from "effect"
import { AgentRunner, FileStore } from "./platform"
import { RefinementMachine } from "./env"
import { Jev } from "./jev/interface"
import { SkillFiles } from "./skills/skill-text"
import { Writer } from "./writer/interface"
import { step } from "./steps-shared"

/**
 * PROPOSED, NOT BUILT: the simplified shape drawn in workflows/skill-refinement.bpmn on the simplified-shape branch.
 * Each step declares its end states and access so the diagram compiles and the workflow page can draw it; its run
 * refuses until it is built. No step declares `retries`: a run that can't reach an outside service fails, and the
 * platform puts the task back at the front of its queue after a delay that doubles up to half an hour, so the task
 * waits at its step instead of ending.
 */
const notBuilt = (stepName: string) => Effect.fail(`${stepName} is proposed and not built yet`)

/** The fields of the task each turn of the weekly review timer starts: it carries no feedback item. */
export const reviewTurn = { item: "", machine: "" }

/**
 * Writes one change set. For a feedback item: the item, an index of every skill (names, headings, word counts) and
 * the sections it names. For the weekly review: every skill at once, looking for overlap, contradiction and wordiness.
 * A change set may create, rewrite, merge, split or delete skills, rules, examples and eval cases; a feedback item's
 * change set adds the item's own eval case. On a revision it also reads why Test refused the last change set.
 */
export const plan = step.agent({
  endStates: ["planned", "nothingToChange"],
  access: { services: [AgentRunner, Writer, SkillFiles, FileStore, RefinementMachine] },
  run: function* () {
    return yield* notBuilt("Plan")
  },
})

/**
 * Answers the eval cases of every skill the change set touches, under the changed text only, and has Jev grade each
 * answer pass or fail. Each case's result on the installed text was recorded at the last install, so the installed
 * text is never answered again. Passes when every case that passed still passes, the item's own case passes, and the
 * total word count of the touched skills does not go up. Otherwise it sends the reasons back to Plan, twice at most.
 */
export const test = step.agent({
  endStates: ["passes", "revise", "rejected"],
  access: { services: [AgentRunner, Writer, Jev, SkillFiles, FileStore, RefinementMachine] },
  run: function* () {
    return yield* notBuilt("Test")
  },
})

/**
 * Writes the change set through skill-sync's service on the versions Plan read, and records each case's new result
 * as the baseline the next Test compares against. A skill changed since Plan read it sends the task back to Plan.
 */
export const install = step.code({
  endStates: ["installed", "changedSinceRead"],
  access: { services: [SkillFiles, FileStore, RefinementMachine] },
  run: function* () {
    return yield* notBuilt("Install")
  },
})
