import { refinementTask } from "./task"

/**
 * Turns each feedback item, and a weekly review of every skill, into one tested change set to the synced skills. Its
 * flow is workflows/skill-refinement.bpmn: Plan, Test and Install (src/simplified.ts, proposed and not built).
 * The agent budget starts at 0, so a deploy runs nothing until an owner raises it.
 */
export const skillRefinement = {
  task: refinementTask,
  endStates: ["installed", "nothingToChange", "rejected"],
  budgets: { agents: 0, cpu: 1 },
} as const
