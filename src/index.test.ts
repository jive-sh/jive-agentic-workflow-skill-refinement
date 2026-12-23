import { expect, test } from "bun:test";
import { problemsOf } from "@jive-sh/workflow-platform";
import { Schema } from "effect";
import { refinement, calibrate, classify, draft, choose, retire, ab, judge, install, requeueDue, refinementTask, skillRefinement } from "./index";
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
  const edges = refinement.graph({RUN_STARTS:"start", RUN_ENDS:"end", A_STEP_FAILS:"failure"})
  const local = edges.flatMap(({from,to}) => names.has(from) && names.has(to) && from !== "Pick" ? [names.get(from) + " -> " + names.get(to)] : [])
  const managed = compiled.graph.lines.flatMap(({from,to}) => "step" in from && "step" in to ? [from.step + " -> " + to.step] : [])
  expect(managed.sort()).toEqual(local.sort())
})
