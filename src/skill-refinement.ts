import { refinementTask } from "./task"

/**
 * Turns each feedback item into a tested change to the synced skills. Its flow is workflows/skill-refinement.bpmn.
 * The agent budget starts at 0, so a deploy runs nothing until an owner raises it.
 */
export const skillRefinement = {
  task: refinementTask,
  endStates: ["installed", "noWinner", "noCandidate", "noLongerApplies", "judgeNotCalibrated", "waitingOnService", "failed"],
  budgets: { agents: 0, cpu: 1 },
} as const
