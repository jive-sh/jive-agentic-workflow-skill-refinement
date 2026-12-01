import { requeueTask } from "./requeue"

/** Sends parked feedback items back when their reason to wait is gone. Its flow is workflows/skill-refinement-retries.bpmn. */
export const skillRefinementRetries = {
  task: requeueTask,
  endStates: ["checked"],
  budgets: { agents: 0, cpu: 1 },
} as const
