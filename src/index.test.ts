import { expect, test } from "bun:test";
import { calibrate, classify, draft, choose, ab, judge, install, requeueDue, refinementTask, skillRefinement, skillRefinementRetries } from "./index";

test("every step ends where the diagram expects, and waits on a service or fails rather than losing the item", () => {
  for (const s of [calibrate, classify, draft, choose, ab, judge, install]) {
    expect(s.endStates).toContain("waitingOnService");
    expect(s.endStates).toContain("failed");
    expect(s.retries?.giveUp).toBe("failed");
  }
});

test("only steps that write or judge text with a model take the agent budget", () => {
  const agents = [calibrate, classify, draft, choose, ab, judge, install].filter((s) => s.kind === "agent").map((s) => s === calibrate ? "calibrate" : s === draft ? "draft" : s === ab ? "ab" : "judge");
  expect(agents.sort()).toEqual(["ab", "calibrate", "draft", "judge"]);
});

test("the workflow starts with no agents, so a deploy runs nothing until an owner raises the limit", () => {
  expect(skillRefinement.budgets.agents).toBe(0);
  expect(skillRefinementRetries.budgets.agents).toBe(0);
});

test("the retries step reads and writes only the refinement workflow's tasks", () => {
  expect(requeueDue.access.tasks).toEqual({ read: ["skillRefinement"], write: ["skillRefinement"] });
  expect(requeueDue.access.services.length).toBe(4);
  expect(refinementTask.files).toContain("item.md");
});
