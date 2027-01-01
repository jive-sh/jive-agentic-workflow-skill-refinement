/**
 * Retracting a feedback item handed over by mistake, with this workflow's graph and its `retraction`, through what an
 * organization runs: the platform's worker-access route `POST /worker/feedback/retract`, which withdraws the item's task
 * with the component's own `tasks.withdraw`.
 */
import { expect, test } from "bun:test";
import { defineSchema, httpRouter, internalMutationGeneric, internalQueryGeneric, makeFunctionReference } from "convex/server";
import { v } from "convex/values";
import { convexTest } from "convex-test";
import {
  type AuthorizeWorkerSession,
  WORKER_ACCESS_DEFAULTS,
  workerFunctions,
  workerHttp,
  workerTables,
  type WorkerAccessInput,
} from "@jive-sh/workflow-platform";
import type { ComponentApi } from "@jive-sh/workflow-platform/component/_generated/component.js";
import platformSchema from "@jive-sh/workflow-platform/component/schema.ts";
import { Option, Schema } from "effect";
import { skillRefinement } from "./generated/skillRefinement";
import { modelGroups } from "./refinement";
import { retraction } from "./skill-refinement";
import { componentModules } from "./testing/platform-component";

const workflow = skillRefinement.name;
const ITEM = "2026-12-28T00-00-00-sent-by-mistake";
/** The organization session of the machine that handed the item over, as jive-daemon derives it for the organization. */
const INTAKE_SESSION = "jive_org_laptop_intake";
/** The organization's session check: the laptop's session, for intake in acme, is its account's device; nothing else is. */
const authorizeSession: AuthorizeWorkerSession = async (_ctx, { sessionToken, organization, purpose }) =>
  sessionToken === INTAKE_SESSION && organization === "acme" && purpose === "intake"
    ? { status: "allowed", session: { accountId: "account-1", maybeDeviceId: Option.some("d1"), maybeDeviceName: Option.some("laptop") } }
    : { status: "refused", reason: "Session denied" };
const DRAFTING = { ...modelGroups.drafting.choices[0], connector: "Primary" };
const CHECKING = { ...modelGroups.checking.choices[0], connector: "Classifier" };
const decisions = new Set(["classify", "choose", "retire", "install"]);

const mutation = (name: string) => makeFunctionReference<"mutation">(`workflows:${name}`);
const query = (name: string) => makeFunctionReference<"query">(`workflows:${name}`);

/** An organization's server: the platform's worker access in front of skill refinement's component, as an organization mounts them. */
async function organization() {
  const access: WorkerAccessInput = {
    ...WORKER_ACCESS_DEFAULTS,
    maybeAuthorizeSession: Option.some(authorizeSession),
    organization: "acme",
    module: "workers",
    requirePackageVersionFor: [],
    maybeWorkerScopedPool: Option.none(),
    maybeFeedback: Option.some({
      workflow,
      fieldsOf: ({ item, machine, earlierTries }) => ({ item, machine, earlierTries }),
      textFile: "item.md",
      earlierTriesFile: "earlier-tries.md",
      maybeRetraction: Option.some(retraction),
    }),
    workflows: {
      take: mutation("take"),
      complete: mutation("complete"),
      fail: mutation("fail"),
      heartbeat: mutation("heartbeat"),
      createTask: mutation("createTask"),
      findTasks: query("findTasks"),
      budgets: query("budgets"),
      workflow: query("workflow"),
      task: query("task"),
      maybeCallResource: Option.none(),
      maybeWithdrawTask: Option.some(mutation("withdrawTask")),
      maybeTaskStatus: Option.none(),
      maybeWaiting: Option.none(),
      maybeReportModels: Option.none(),
    },
  };
  const functions = workerFunctions(access);
  const routes = workerHttp(access, functions.references);
  const router = httpRouter();
  router.route({ path: "/worker/feedback", method: "POST", handler: routes.addFeedback });
  router.route({ path: "/worker/feedback/retract", method: "POST", handler: routes.retractFeedback });
  const app = convexTest(defineSchema({ ...workerTables }), {
    "./convex/_generated/api.ts": async () => ({}),
    "./convex/http.ts": async () => ({ default: router }),
    "./convex/workers.ts": async () => functions,
    "./convex/workflows.ts": async () => ({
      createTask: internalMutationGeneric({
        args: { workflow: v.string(), fields: v.any(), event: v.optional(v.string()), files: v.optional(v.any()) },
        handler: async (ctx, args) => ctx.runMutation(platform.tasks.create, { workflow: args.workflow, fields: args.fields, files: args.files }),
      }),
      workflow: internalQueryGeneric({ args: { workflow: v.string() }, handler: async (ctx, args) => ctx.runQuery(platform.workflows.get, args) }),
      task: internalQueryGeneric({
        args: { workflow: v.string(), task: v.string() },
        handler: async (ctx, args) => ctx.runQuery(platform.tasks.get, { task: args.task }),
      }),
      withdrawTask: internalMutationGeneric({
        args: { workflow: v.string(), task: v.string(), endState: v.string(), note: v.string() },
        handler: async (ctx, { task, endState, note }) => ctx.runMutation(platform.tasks.withdraw, { task, endState, note }),
      }),
    }),
  });
  const platform: ComponentApi = app.registerComponent<ComponentApi>(workflow, platformSchema, componentModules);
  await app.mutation(platform.workflows.register, { graph: skillRefinement.graph });
  await app.mutation(platform.workflows.setBudgets, { workflow, budgets: { agents: 1, cpu: 1 } });
  const post = async (path: string, body: object) => {
    const response = await app.fetch(path, { headers: { "x-jive-session-token": INTAKE_SESSION }, method: "POST", body: JSON.stringify(body) });
    return { status: response.status, body: await response.json() };
  };
  const take = (step: string) =>
    app.mutation(platform.worker.take, {
      worker: "d1",
      steps: [{ workflow, step, modelChoice: decisions.has(step) ? CHECKING : DRAFTING }],
      leaseMs: 60_000,
    });
  /** The run of `step` a worker takes now; the test fails when no task waits there. */
  const taken = async (step: string) =>
    Schema.decodeUnknownSync(Schema.Struct({ run: Schema.String }))(Option.getOrThrow(Option.fromNullOr(await take(step)))).run;
  const complete = (run: string, endState: string) => app.mutation(platform.worker.complete, { workflow, run, endState });
  /** Runs `step` to `endState`. */
  const pass = async (step: string, endState: string) => complete(await taken(step), endState);
  return {
    add: async () =>
      Schema.decodeUnknownSync(Schema.Struct({ task: Schema.String }))((await post("/worker/feedback", { item: ITEM, text: "handed over by mistake" })).body)
        .task,
    retract: () => post("/worker/feedback/retract", { item: ITEM }),
    isTaken: async (step: string) => Option.isSome(Option.fromNullOr(await take(step))),
    taken,
    complete,
    pass,
    endedAs: async (task: string) =>
      Option.flatMap(Option.fromNullOr(await app.query(platform.tasks.get, { task })), (read) => Option.fromUndefinedOr(read.endedAs)),
  };
}

test("an item no step has started is withdrawn to retracted at once, and no step takes it again", async () => {
  const org = await organization();
  const task = await org.add();
  expect(await org.retract()).toEqual({ status: 200, body: { outcome: "retracted", task, changesThatStay: [] } });
  expect(await org.endedAs(task)).toEqual(Option.some("retracted"));
  expect(await org.isTaken("calibrate")).toBe(false);
});

test("an item in a step that changes nothing outside ends at retracted when that step's run ends, and the step after it never starts", async () => {
  const org = await organization();
  const task = await org.add();
  const calibrate = await org.taken("calibrate");
  expect(await org.retract()).toEqual({ status: 200, body: { outcome: "retractedWhenStepEnds", task, step: "calibrate", changesThatStay: [] } });
  await org.complete(calibrate, "usable");
  expect(await org.endedAs(task)).toEqual(Option.some("retracted"));
  expect(await org.isTaken("classify")).toBe(false);
});

test("an item in Choose examples or Retire cases is refused until that step ends, and the answer names what each of them left in place", async () => {
  const org = await organization();
  const task = await org.add();
  await org.pass("calibrate", "usable");
  await org.pass("classify", "classified");
  await org.pass("draft", "drafted");
  for (const [step, endState] of [
    ["choose", "chosen"],
    ["retire", "retired"],
  ] as const) {
    const run = await org.taken(step);
    expect(await org.retract()).toEqual({ status: 409, body: { outcome: "inStep", task, step } });
    await org.complete(run, endState);
  }
  const ab = await org.taken("ab");
  expect((await org.retract()).body).toMatchObject({
    outcome: "retractedWhenStepEnds",
    step: "ab",
    changesThatStay: [
      { step: "choose", stays: retraction.changesThatStay.choose },
      { step: "retire", stays: retraction.changesThatStay.retire },
    ],
  });
  await org.complete(ab, "written");
  expect(await org.endedAs(task)).toEqual(Option.some("retracted"));
  expect(await org.isTaken("judge")).toBe(false);
});

test("an item in Install is refused until it ends, and an installed item is kept where it ended", async () => {
  const org = await organization();
  const task = await org.add();
  for (const [step, endState] of [
    ["calibrate", "usable"],
    ["classify", "classified"],
    ["draft", "drafted"],
    ["choose", "chosen"],
    ["retire", "retired"],
    ["ab", "written"],
    ["judge", "winner"],
  ] as const) {
    await org.pass(step, endState);
  }
  const install = await org.taken("install");
  expect(await org.retract()).toEqual({ status: 409, body: { outcome: "inStep", task, step: "install" } });
  await org.complete(install, "installed");
  expect(await org.retract()).toMatchObject({ status: 409, body: { outcome: "ended", task, endedAs: "installed" } });
  expect(await org.endedAs(task)).toEqual(Option.some("installed"));
});
