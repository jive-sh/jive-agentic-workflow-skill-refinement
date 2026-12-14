import { Effect } from "effect"
import { AgentRunner, FileStore } from "./platform"
import { RefinementMachine } from "./env"
import { Jev } from "./jev/interface"
import { SkillFiles } from "./skills/skill-text"
import { Writer } from "./writer/interface"
import { RETRIES, step } from "./steps-shared"

/**
 * PROPOSED, NOT BUILT: the periodic consolidation run drawn in workflows/skill-refinement.bpmn on the proposed-shape
 * branch. Each step declares its end states and access so the diagram compiles and the workflow page can draw it; its
 * run refuses until it is built.
 */
const notBuilt = (stepName: string) => Effect.fail(`${stepName} is proposed and not built yet`)

/** The fields of the task each turn of the weekly consolidation timer starts: like Requeue due's turn, it carries no feedback item. */
export const consolidationTurn = { item: "", machine: "" }

/** Reads every synced skill at once and records findings: unclear text, wordiness, overlap between rules, and contradictions. */
export const reviewSkills = step.agent({
  endStates: ["findings", "nothingFound", "waitingOnService", "failed"],
  access: { services: [AgentRunner, Writer, SkillFiles, FileStore, RefinementMachine] },
  retries: RETRIES,
  run: function* () {
    return yield* notBuilt("Review skills")
  },
})

/** Drafts edits across the skills from the review's findings: merging, shortening and removing rules. */
export const draftConsolidation = step.agent({
  endStates: ["drafted", "waitingOnService", "failed"],
  access: { services: [AgentRunner, Writer, SkillFiles, FileStore, RefinementMachine] },
  retries: RETRIES,
  run: function* () {
    return yield* notBuilt("Draft consolidation")
  },
})

/** Answers every existing eval case under the drafted skills and judges each answer pass or fail. */
export const runEvalCases = step.agent({
  endStates: ["ran", "waitingOnService", "failed"],
  access: { services: [AgentRunner, Jev, Writer, SkillFiles, FileStore, RefinementMachine] },
  retries: RETRIES,
  run: function* () {
    return yield* notBuilt("Run eval cases")
  },
})

/** Passes the draft to Install only when the skills' total word count goes down and every eval case still passes. */
export const checkConsolidation = step.code({
  endStates: ["passes", "rejected", "failed"],
  access: { services: [SkillFiles, FileStore, RefinementMachine] },
  retries: RETRIES,
  run: function* () {
    return yield* notBuilt("Check consolidation")
  },
})
