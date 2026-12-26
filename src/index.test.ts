import { expect, test } from "bun:test";
import { deepStrictEqual } from "node:assert/strict";
import { activityOfGraph, problemsOf } from "@jive-sh/workflow-platform";
import { Option, Schema } from "effect";
import manifest from "../package.json";
import { Jev } from "./jev/interface";
import { AgentRunner } from "./platform";
import { refinement, calibrate, classify, draft, choose, retire, ab, judge, install, requeueDue, refinementTask, retraction, skillRefinement } from "./index";
import { parkedEnds } from "./requeue";
import { skillRefinement as compiled } from "./generated/skillRefinement";

test("every step gives up at failed after its own failures, and has no end of its own for an outside service's", () => {
  for (const s of [calibrate, classify, draft, choose, retire, ab, judge, install]) {
    expect(s.endStates).not.toContain("waitingOnService");
    expect(s.endStates).toContain("failed");
    expect(s.retries?.giveUp).toBe("failed");
  }
});

test("only steps that write or judge text with a model take the agent budget", () => {
  const agents = [calibrate, classify, draft, choose, retire, ab, judge, install].filter((s) => s.kind === "agent").map((s) => s === calibrate ? "calibrate" : s === draft ? "draft" : s === ab ? "ab" : "judge");
  expect(agents.sort()).toEqual(["ab", "calibrate", "draft", "judge"]);
});

test("a retracted item ends at retracted, which no line leaves, no event resumes and Requeue due never sends back", () => {
  const graph = compiled.graph;
  expect(retraction).toMatchObject({ endState: "retracted", keepWhenEndedAs: ["installed"] });
  expect(graph.endStates).toContain(retraction.endState);
  expect(graph.lines.some((line) => "end" in line.from && line.from.end === retraction.endState)).toBe(false);
  expect(graph.events.some((event) => event.kind === "change")).toBe(false);
  expect(parkedEnds).not.toContain(retraction.endState);
  for (const kept of retraction.keepWhenEndedAs) expect(graph.endStates).toContain(kept);
});

test("every step that changes something outside the workflow says, in plain words, what of it stays after a retraction", () => {
  const actingOutside = compiled.graph.steps
    .filter((step) => (step.activity?.effects ?? []).some((effect) => effect.op === "action"))
    .map((step) => step.id)
    .sort();
  expect(actingOutside).toEqual(["choose", "install", "retire"]);
  expect(Object.keys(retraction.changesThatStay).sort()).toEqual(actingOutside);
  expect(retraction.changesThatStay.retire).toBe("the A/B cases it retired stay retired");
});

test("the workflow starts with no agents, so a deploy runs nothing until an owner raises the limit", () => {
  expect(skillRefinement.budgets.agents).toBe(0);
});

test("Requeue due reads and writes only the refinement workflow's tasks", () => {
  expect(requeueDue.access.tasks).toEqual({ read: ["skillRefinement"], write: ["skillRefinement"] });
  expect(requeueDue.access.services.length).toBe(4);
  expect(refinementTask.files).toContain("item.md");
});

test("one workflow has all three triggers: a feedback item, a request to run one again, and a 5-minute timer that starts Requeue due", () => {
  const graph = compiled.graph;
  expect(problemsOf(graph)).toEqual([]);
  expect(graph.events.map((event) => event.kind).sort()).toEqual(["request", "task", "timer"]);
  const timer = graph.events.find((event) => event.kind === "timer");
  expect(timer).toMatchObject({ everyMs: 5 * 60_000 });
  expect(graph.lines.find((line) => "event" in line.from && line.from.event === timer?.id)?.to).toEqual({ step: "requeueDue" });
  expect(graph.lines.find((line) => "step" in line.from && line.from.step === "requeueDue")?.to).toEqual({ end: "checked" });
});

test("a timer's turn task carries no item, while a feedback task without its item or machine is still refused", () => {
  const timer = compiled.graph.events.find((event) => event.kind === "timer");
  expect(timer && "fields" in timer ? timer.fields : undefined).toMatchObject({ item: "", machine: "" });
  expect(problemsOf(compiled.graph)).toEqual([]);
  expect(() => Schema.decodeUnknownSync(refinementTask.fields)({})).toThrow();
  expect(() => Schema.decodeUnknownSync(refinementTask.fields)({ item: "2026-12-11T01-29-49-x" })).toThrow();
  expect(compiled.graph.events.some((event) => event.id === "request" && event.kind === "request")).toBe(true);
});

test("the workflow's description, from its diagram's process documentation, is in its graph for the top of its page", () => {
  expect(compiled.graph.description).toStartWith("One feedback item becomes a tested change to the synced skills.");
});

test("the direct managed transitions match the local activity graph, including rounds that need no new examples", () => {
  const names = new Map(Object.entries(refinement.steps).map(([id, step]) => [step.name as string, id.toLowerCase()]))
  const edges = refinement.graph({RUN_STARTS:"start", RUN_ENDS:"end", A_STEP_FAILS:"failure", compiled: compiled.graph})
  const local = edges.flatMap(({from,to}) => names.has(from) && names.has(to) && from !== "Pick" ? [names.get(from) + " -> " + names.get(to)] : [])
  const managed = compiled.graph.lines.flatMap(({from,to}) => "step" in from && "step" in to ? [from.step + " -> " + to.step] : [])
  expect(managed.sort()).toEqual(local.sort())
  expect(edges).toContainEqual({ from: "Pick", to: "Calibrate judge", when: "an item picked" })
  expect(edges).toContainEqual({ from: "Judge", to: "Draft", when: "Try another draft" })
  expect(edges).toContainEqual({ from: "Draft", to: "A/B", when: "All changed sections already covered" })
  expect(edges).toContainEqual({ from: "Install", to: "end", when: "Skill changed" })
})

test("the built package exposes the same model groups, routes and worker version at both entry points", async () => {
  const base = new URL("../dist/base/", import.meta.url)
  const packaged = Schema.decodeUnknownSync(Schema.Struct({
    version: Schema.String,
    exports: Schema.Struct({ ".": Schema.Struct({ import: Schema.String }), "./workflows": Schema.String }),
  }))(await Bun.file(new URL("package.json", base)).json())
  const { refinement: local }: typeof import("./index") = await import(new URL(packaged.exports["."].import, base).href)
  const { skillRefinement: managed }: typeof import("./generated/workflows") = await import(new URL(packaged.exports["./workflows"], base).href)
  // The library build stamps the staging folder locally. The compiler pins the worker to the release version.
  expect(packaged.version).toBe(`${manifest.version}-local`)
  expect(Option.getOrThrow(managed.package).version).toBe(manifest.version)
  expect(managed.graph).toEqual(compiled.graph)
  deepStrictEqual(local.modelGroups, managed.graph.modelGroups)
  deepStrictEqual(local.resources, managed.graph.resources)
  const markers = { RUN_STARTS: "start", RUN_ENDS: "end", A_STEP_FAILS: "failure" }
  expect(local.graph({ ...markers, compiled: managed.graph })).toEqual(refinement.graph({ ...markers, compiled: compiled.graph }))
})

test("the local steps and the compiled workflow share every model assignment, outcome and queue label", () => {
  const { graph } = compiled
  deepStrictEqual(graph.resources, refinement.resources)
  deepStrictEqual(graph.modelGroups, refinement.modelGroups)
  expect(graph.modelGroups?.["drafting"]?.choices.map(choice => choice.resource)).toEqual(["writer1", "writer2", "writer3", "writer4"])
  for (const name of ["writer1", "writer2", "writer3", "writer4"]) {
    expect(graph.resources?.[name]?.permissions).toEqual(["generate"])
  }
  expect(graph.resources?.["jev"]?.permissions).toEqual(["classify"])
  const { edges } = activityOfGraph(graph)
  for (const [key, local] of Object.entries(refinement.steps)) {
    if (!("modelGroup" in local)) continue
    const id = key.toLowerCase()
    const step = graph.steps.find(candidate => candidate.id === id)!
    expect(step.modelGroup).toBe(local.modelGroup)
    expect(step.endStates).toEqual([...local.endStates])
    const resources: string[] = refinement.modelGroups[local.modelGroup].choices.map(choice => choice.resource)
    if (["calibrate", "draft", "judge"].includes(id)) resources.push("jev")
    expect(step.access?.resources).toEqual(resources)
    expect(step.access?.services.includes(Jev.key)).toBe(resources.includes("jev"))
    expect(step.access?.services.includes(AgentRunner.key)).toBe(local.modelGroup === "drafting")
    for (const outcome of local.endStates) {
      const lines = graph.lines.filter(({ from }) => "step" in from && from.step === id && from.endState === outcome)
      expect(lines).toHaveLength(1)
      const line = lines[0]!
      expect(edges.find(edge => edge.id === line.id)?.guard).toBe(line.guard ?? outcome)
    }
  }
  expect(compiled.runnableSteps["requeueDue"]?.modelGroup).toBeUndefined()
  expect(graph.lines.filter(line => "event" in line.from).map(line => [line.id, line.guard])).toEqual([
    ["event.task>step.calibrate", "New feedback"],
    ["event.request>step.calibrate", "Retry feedback"],
    ["event.timer.5.minute>step.requeueDue", "Check parked feedback every 5 minutes"],
  ])
})
