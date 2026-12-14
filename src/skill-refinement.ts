import { refinementTask } from "./task"

/**
 * Turns each feedback item into a tested change to the synced skills. Its flow is workflows/skill-refinement.bpmn: a
 * feedback item or a request to run one again starts a pass, and a 5-minute timer starts Requeue due, which sends
 * parked items back once their reason to wait is gone and ends its turn `checked`.
 * The agent budget starts at 0, so a deploy runs nothing until an owner raises it.
 */
export const skillRefinement = {
  task: refinementTask,
  endStates: ["installed", "noWinner", "noCandidate", "noLongerApplies", "judgeNotCalibrated", "waitingOnService", "failed", "checked", "nothingToConsolidate", "notConsolidated"],
  budgets: { agents: 0, cpu: 1 },
} as const
