import { type MachineSpec, Workflow } from "@jive-sh/workflow-platform";
import { Option } from "effect";
import { classify, draft } from "../managed-steps";
import { skillRefinement } from "../skill-refinement";

/** The compute resource the fixture adds: the launcher starts a machine on it for each step below. */
export const MACHINES = "machines";

export const machine = {
  image: "fixture.invalid/worker:1",
  command: ["bun", "run-worker.ts"],
  cpus: 1,
  memoryGib: 1,
  timeoutSeconds: 600,
  network: { kind: "none" },
  filesystems: [],
} satisfies MachineSpec;

/** What the fixture changes of a step: the machine it runs on, and that its run may reach that machine's resource. */
interface Placement {
  readonly maybeMachine: Option.Option<MachineSpec>;
  readonly access: { readonly resources: ReadonlyArray<string> };
}

/** The workflow's own step, its code unchanged, placed on a machine of the fixture's compute resource. */
const onMachine = <Step extends Placement>(step: Step): Step => ({
  ...step,
  maybeMachine: Option.some(machine),
  access: { ...step.access, resources: [...step.access.resources, MACHINES] },
});

export const workflowName = "skillRefinementOnMachines";

/**
 * Skill refinement's real Classify and Draft, with its task schema, resources and model groups, where the platform's
 * launcher starts their worker. The workflow itself declares no compute resource, so this adds one and nothing else.
 */
export const classifyLauncherWorkflow = Workflow.make({
  ...Workflow.WORKFLOW_DEFAULTS,
  name: workflowName,
  task: skillRefinement.task,
  modelGroups: skillRefinement.modelGroups,
  resources: { ...skillRefinement.resources, [MACHINES]: { provider: "compute", type: "worker", permissions: ["run"] } },
  endStates: ["classified", "drafted", "covered", "draftAgain", "noneApplied", "failed"],
  // The workflow's own agent budget starts at 0; the fixture's owner raised it so Draft can be taken.
  budgets: { agents: 1, cpu: 1 },
  events: {
    arrive: { ...Workflow.EVENT_DEFAULTS, kind: "task" },
    toDraft: { ...Workflow.EVENT_DEFAULTS, kind: "task" },
  },
  steps: () => ({ classify: onMachine(classify), draft: onMachine(draft) }),
  lines: [
    { ...Workflow.LINE_DEFAULTS, from: { event: "arrive" }, to: { step: "classify" } },
    { ...Workflow.LINE_DEFAULTS, from: { step: "classify", endState: "classified" }, to: { end: "classified" } },
    { ...Workflow.LINE_DEFAULTS, from: { step: "classify", endState: "failed" }, to: { end: "failed" } },
    { ...Workflow.LINE_DEFAULTS, from: { event: "toDraft" }, to: { step: "draft" } },
    { ...Workflow.LINE_DEFAULTS, from: { step: "draft", endState: "drafted" }, to: { end: "drafted" } },
    { ...Workflow.LINE_DEFAULTS, from: { step: "draft", endState: "covered" }, to: { end: "covered" } },
    { ...Workflow.LINE_DEFAULTS, from: { step: "draft", endState: "draftAgain" }, to: { end: "draftAgain" } },
    { ...Workflow.LINE_DEFAULTS, from: { step: "draft", endState: "noneApplied" }, to: { end: "noneApplied" } },
    { ...Workflow.LINE_DEFAULTS, from: { step: "draft", endState: "failed" }, to: { end: "failed" } },
  ],
});
