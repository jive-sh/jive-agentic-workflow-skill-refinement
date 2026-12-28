import { modelGroups, resources } from "./refinement/models";
import { refinementTask } from "./task";

/**
 * How a delivered item that was handed over by mistake is retracted: the organization withdraws its task to `endState`,
 * which no line leaves, so no step starts for it again. An item that ended at one of `keepWhenEndedAs` already changed
 * the synced skills, so its retraction is refused rather than recorded as if nothing had changed. `changesThatStay` says,
 * for each step that writes outside the workflow (its `action` effects), what it already wrote that a retraction leaves
 * in place, so the answer to a retraction names it rather than implying nothing changed.
 */
export const retraction = {
  endState: "retracted",
  keepWhenEndedAs: ["installed"],
  changesThatStay: {
    // Choose examples records the section Jev placed a case in, in the case's own file; any item's run would record the same.
    choose: "the sections it recorded on A/B cases that had none stay, since they hold for every item",
    retire: "the A/B cases it retired stay retired",
    // Install commits the change whole, then retires each case it merges in a commit of its own: a run that stopped can leave either.
    install: "the commits it made before it stopped stay: the change, whole, and each merged case it retired",
  },
} as const;

/**
 * Turns each feedback item into a tested change to the synced skills. Its flow is workflows/skill-refinement.bpmn: a
 * feedback item or a request to run one again starts a pass, and a 5-minute timer starts Requeue due, which sends
 * parked items back once what they ran on changed and ends its turn `checked`. A retracted item ends at `retracted`.
 * The agent budget starts at 0, so a deploy runs nothing until an owner raises it.
 */
export const skillRefinement = {
  task: refinementTask,
  resources,
  modelGroups,
  endStates: ["installed", "noWinner", "noCandidate", "noLongerApplies", "judgeNotCalibrated", "failed", "checked", retraction.endState],
  budgets: { agents: 0, cpu: 1 },
} as const;
