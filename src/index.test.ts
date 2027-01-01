import { expect, test } from "bun:test";
import { deepStrictEqual } from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { activityOfGraph, problemsOf, Resources } from "@jive-sh/workflow-platform";
import { Array, Option, Record, Schema } from "effect";
import { build } from "esbuild";
import manifest from "../package.json";
import { AgentRunner } from "./platform";
import { refinement, calibrate, classify, draft, choose, retire, ab, judge, install, requeueDue, refinementTask, retraction, skillRefinement } from "./index";
import { parkedEnds } from "./requeue";
import { skillRefinement as compiled } from "./generated/skillRefinement";

const { graph } = compiled;
const resources = Option.getOrThrow(Option.fromUndefinedOr(graph.resources));
const modelGroups = Option.getOrThrow(Option.fromUndefinedOr(graph.modelGroups));
const stepOf = (id: string) => Option.getOrThrow(Array.findFirst(graph.steps, (step) => step.id === id));

test("every step gives up at failed after its own failures, and has no end of its own for an outside service's", () => {
  for (const s of [calibrate, classify, draft, choose, retire, ab, judge, install]) {
    expect(s.endStates).not.toContain("waitingOnService");
    expect(s.endStates).toContain("failed");
    expect(s.maybeRetries).toMatchObject({ value: { giveUp: "failed" } });
  }
});

test("only steps that write or judge text with a model take the agent budget", () => {
  const agents = [calibrate, classify, draft, choose, retire, ab, judge, install]
    .filter((s) => s.kind === "agent")
    .map((s) => (s === calibrate ? "calibrate" : s === draft ? "draft" : s === ab ? "ab" : "judge"));
  expect(agents.sort()).toEqual(["ab", "calibrate", "draft", "judge"]);
});

test("a retracted item ends at retracted, which no line leaves, no event resumes and Requeue due never sends back", () => {
  expect(retraction).toMatchObject({ endState: "retracted", keepWhenEndedAs: ["installed"] });
  expect(graph.endStates).toContain(retraction.endState);
  expect(graph.lines.some((line) => "end" in line.from && line.from.end === retraction.endState)).toBe(false);
  expect(graph.events.some((event) => event.kind === "change")).toBe(false);
  expect(parkedEnds).not.toContain(retraction.endState);
  for (const kept of retraction.keepWhenEndedAs) expect(graph.endStates).toContain(kept);
});

test("every step that changes something outside the workflow says, in plain words, what of it stays after a retraction", () => {
  const effectsOf = (step: (typeof graph.steps)[number]) =>
    Option.flatMap(Option.fromUndefinedOr(step.activity), (activity) => Option.fromUndefinedOr(activity.effects));
  const actingOutside = graph.steps
    .filter((step) => Option.exists(effectsOf(step), (effects) => effects.some((effect) => effect.op === "action")))
    .map((step) => step.id)
    .sort();
  expect(actingOutside).toEqual(["choose", "install", "retire"]);
  expect(Object.keys(retraction.changesThatStay).sort()).toEqual(actingOutside);
  expect(retraction.changesThatStay.retire).toBe("the A/B cases it retired stay retired");
});

test("the workflow starts with no agents, so a deploy runs nothing until an owner raises the limit", () => {
  expect(skillRefinement.budgets.agents).toBe(0);
});

test("the workflow declares the skills repository it reads and commits to, and the organization binds which one it is", () => {
  expect(resources).toMatchObject({ skills: { provider: "git-host", type: "repository", permissions: ["read", "write-source"] } });
  // No step reads the skills any other way: the Skill Sync service is no service of any step.
  for (const step of graph.steps) expect(Option.getOrThrow(Option.fromUndefinedOr(step.access)).services).not.toContain("SkillFiles");
});

test("Requeue due reads and writes only the refinement workflow's tasks", () => {
  expect(requeueDue.access.tasks).toEqual({ read: ["skillRefinement"], write: ["skillRefinement"] });
  expect(requeueDue.access.services.length).toBe(4);
  expect(requeueDue.access.resources).toEqual(["skills"]);
  expect(refinementTask.files).toContain("item.md");
});

test("one workflow has all three triggers: a feedback item, a request to run one again, and a 5-minute timer that starts Requeue due", () => {
  expect(problemsOf(graph)).toEqual([]);
  expect(graph.events.map((event) => event.kind).sort()).toEqual(["request", "task", "timer"]);
  const timer = Option.getOrThrow(Array.findFirst(graph.events, (event) => event.kind === "timer"));
  expect(timer).toMatchObject({ everyMs: 5 * 60_000 });
  const targetsOf = (isFrom: (from: (typeof graph.lines)[number]["from"]) => boolean) => graph.lines.filter(({ from }) => isFrom(from)).map(({ to }) => to);
  expect(targetsOf((from) => "event" in from && from.event === timer.id)).toEqual([{ step: "requeueDue" }]);
  expect(targetsOf((from) => "step" in from && from.step === "requeueDue")).toContainEqual({ end: "checked" });
});

test("a timer's turn task carries no item, while a feedback task without its item or machine is still refused", () => {
  expect(graph.events).toContainEqual(expect.objectContaining({ kind: "timer", fields: expect.objectContaining({ item: "", machine: "" }) }));
  expect(problemsOf(graph)).toEqual([]);
  expect(() => Schema.decodeUnknownSync(refinementTask.fields)({})).toThrow();
  expect(() => Schema.decodeUnknownSync(refinementTask.fields)({ item: "2026-12-11T01-29-49-x" })).toThrow();
  expect(graph.events.some((event) => event.id === "request" && event.kind === "request")).toBe(true);
});

test("the workflow's description, from its diagram's process documentation, is in its graph for the top of its page", () => {
  expect(Option.getOrThrow(Option.fromUndefinedOr(graph.description))).toStartWith("One feedback item becomes a tested change to the synced skills.");
});

test("the direct managed transitions match the local activity graph, including rounds that need no new examples", () => {
  const names = new Map<string, string>(Object.entries(refinement.steps).map(([id, step]) => [step.name, id.toLowerCase()]));
  const findId = (name: string) => Option.fromUndefinedOr(names.get(name));
  const edges = refinement.graph({ RUN_STARTS: "start", RUN_ENDS: "end", A_STEP_FAILS: "failure", compiled: compiled.graph });
  const local = edges
    .filter(({ from }) => from !== "Pick")
    .flatMap(({ from, to }) => Option.toArray(Option.all([findId(from), findId(to)])))
    .map((ids) => ids.join(" -> "));
  const managed = compiled.graph.lines.flatMap(({ from, to }) => ("step" in from && "step" in to ? [from.step + " -> " + to.step] : []));
  expect(managed.sort()).toEqual(local.sort());
  expect(edges).toContainEqual({ from: "Pick", to: "Calibrate judge", when: "an item picked" });
  expect(edges).toContainEqual({ from: "Judge", to: "Draft", when: "Try another draft" });
  expect(edges).toContainEqual({ from: "Draft", to: "A/B", when: "All changed sections already covered" });
  expect(edges).toContainEqual({ from: "Install", to: "end", when: "Skill changed" });
});

const base = new URL("../dist/base/", import.meta.url);
const BuiltPackage = Schema.Struct({
  version: Schema.String,
  exports: Schema.Struct({
    ".": Schema.Struct({ import: Schema.String }),
    "./workflows": Schema.String,
    "./managed-worker.ts": Schema.String,
  }),
});
const readBuiltPackage = async () => Schema.decodeUnknownSync(BuiltPackage)(await Bun.file(new URL("package.json", base)).json());

test("the Convex bundle of the published workflows and package root reaches no worker modules", async () => {
  const packaged = await readBuiltPackage();
  const { metafile } = await build({
    absWorkingDir: fileURLToPath(base),
    entryPoints: [packaged.exports["./workflows"], packaged.exports["."].import],
    bundle: true,
    platform: "browser",
    format: "esm",
    conditions: ["convex", "module"],
    define: { "process.env.NODE_ENV": '"production"' },
    splitting: true,
    outdir: "out",
    write: false,
    metafile: true,
  });
  // Inputs include modules reached through re-exports even when tree shaking removes their code.
  const inputs = Object.keys(metafile.inputs).map((path) => path.replaceAll("\\", "/"));
  expect(inputs).toContain("src/index.ts");
  expect(inputs).toContain("dist/index.js");
  expect(inputs.filter((path) => path.includes("@jive-sh/workflow-platform/worker/") || /(^|\/)managed-worker\.[jt]s$/.test(path))).toEqual([]);
});

test("only the daemon entry point exports the managed worker", async () => {
  const packaged = await readBuiltPackage();
  const root: typeof import("./index") = await import(new URL(packaged.exports["."].import, base).href);
  const worker: unknown = await import(new URL(packaged.exports["./managed-worker.ts"], base).href);
  for (const name of ["managedWorkerServices", "managedWorkerTurn", "runManagedTurn"]) {
    expect(worker).toHaveProperty(name, expect.any(Function));
    expect(root).not.toHaveProperty(name);
  }
});

test("the built package exposes the same model groups, routes and worker version at both entry points", async () => {
  const packaged = await readBuiltPackage();
  const { refinement: local }: typeof import("./index") = await import(new URL(packaged.exports["."].import, base).href);
  const { skillRefinement: managed }: typeof import("./generated/workflows") = await import(new URL(packaged.exports["./workflows"], base).href);
  // The library build stamps the staging folder locally. The compiler pins the worker to the release version.
  expect(packaged.version).toBe(`${manifest.version}-local`);
  expect(Option.getOrThrow(managed.package).version).toBe(manifest.version);
  expect(managed.graph).toEqual(compiled.graph);
  deepStrictEqual(local.modelGroups, Option.getOrThrow(Option.fromUndefinedOr(managed.graph.modelGroups)));
  deepStrictEqual(local.resources, Option.getOrThrow(Option.fromUndefinedOr(managed.graph.resources)));
  const markers = { RUN_STARTS: "start", RUN_ENDS: "end", A_STEP_FAILS: "failure" };
  expect(local.graph({ ...markers, compiled: managed.graph })).toEqual(refinement.graph({ ...markers, compiled: compiled.graph }));
});

test("the local steps and the compiled workflow share every model assignment, outcome and queue label", () => {
  deepStrictEqual(resources, refinement.resources);
  deepStrictEqual(modelGroups, refinement.modelGroups);
  const writers = ["writer1", "writer2", "writer3", "writer4"];
  expect(Option.getOrThrow(Record.get(modelGroups, "drafting")).choices.map((choice) => choice.resource)).toEqual(writers);
  for (const name of writers) expect(resources).toMatchObject({ [name]: { permissions: ["generate"] } });
  expect(resources).toMatchObject({ jev: { permissions: ["classify"] } });
  const { edges } = activityOfGraph(graph);
  for (const [key, local] of Object.entries(refinement.steps)) {
    if (!("modelGroup" in local)) continue;
    const id = key.toLowerCase();
    const step = stepOf(id);
    expect(Option.fromUndefinedOr(step.modelGroup)).toEqual(Option.some(local.modelGroup));
    expect(step.endStates).toEqual([...local.endStates]);
    const offered: string[] = refinement.modelGroups[local.modelGroup].choices.map((choice) => choice.resource);
    if (["calibrate", "draft", "judge"].includes(id)) offered.push("jev");
    // Every step reads the skills or A/B cases, so each lists the skills repository after its models.
    offered.push("skills");
    const access = Option.getOrThrow(Option.fromUndefinedOr(step.access));
    expect(Option.fromUndefinedOr(access.resources)).toEqual(Option.some(offered));
    expect(access.services).toContain(Resources.Resources.key);
    expect(access.services.includes(AgentRunner.key)).toBe(local.modelGroup === "drafting");
    for (const outcome of local.endStates) {
      const lines = graph.lines.filter(({ from }) => "step" in from && from.step === id && from.endState === outcome);
      expect(lines).toHaveLength(1);
      for (const line of lines) {
        const guard = Option.getOrElse(Option.fromUndefinedOr(line.guard), () => outcome);
        expect(edges.filter((edge) => edge.id === line.id)).toEqual([expect.objectContaining({ guard })]);
      }
    }
  }
  expect(Option.getOrThrow(Record.get(compiled.runnableSteps, "requeueDue")).maybeModelGroup).toEqual(Option.none());
  expect(graph.lines.filter((line) => "event" in line.from).map((line) => ({ id: line.id, maybeGuard: Option.fromUndefinedOr(line.guard) }))).toEqual([
    { id: "event.task>step.calibrate", maybeGuard: Option.some("New feedback") },
    { id: "event.request>step.calibrate", maybeGuard: Option.some("Retry feedback") },
    { id: "event.timer.5.minute>step.requeueDue", maybeGuard: Option.some("Check parked feedback every 5 minutes") },
  ]);
});
