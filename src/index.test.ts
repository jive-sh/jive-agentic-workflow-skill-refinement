import { expect, test } from "bun:test";
import { problemsOf } from "@jive-sh/workflow-platform";
import { Schema } from "effect";
import { install, plan, refinementTask, skillRefinement, test as testStep } from "./index";
import { skillRefinement as compiled } from "./generated/skillRefinement";

test("the simplified shape has three steps, and none ends by waiting or failing: the platform takes a failed run again later", () => {
  expect(compiled.graph.steps.map((s) => s.id).sort()).toEqual(["install", "plan", "test"]);
  for (const s of [plan, testStep, install]) {
    expect(s.endStates).not.toContain("waitingOnService");
    expect(s.endStates).not.toContain("failed");
    expect(s.retries).toBeUndefined();
  }
});

test("a feedback item and the weekly review both start at Plan", () => {
  const graph = compiled.graph;
  expect(problemsOf(graph)).toEqual([]);
  expect(graph.events.map((event) => event.kind).sort()).toEqual(["task", "timer"]);
});

test("the workflow starts with no agents, so a deploy runs nothing until an owner raises the limit", () => {
  expect(skillRefinement.budgets.agents).toBe(0);
});

test("a timer's turn task carries no item, while a feedback task without its item or machine is still refused", () => {
  const timer = compiled.graph.events.find((event) => event.kind === "timer");
  expect(timer && "fields" in timer ? timer.fields : undefined).toMatchObject({ item: "", machine: "" });
  expect(() => Schema.decodeUnknownSync(refinementTask.fields)({})).toThrow();
});
