/** When a parked item is sent back: what it ran on changed. */
import { expect, test } from "bun:test";
import { Option } from "effect";
import { findRerunReason, inputsOf, sharedInputsOf } from "./requeue";

const CHANGED = "what it ran on changed: its text, a skill, Draft, the judge or Jev's model";

test("what it ran on changed sends a parked item back", () => {
  expect(findRerunReason({ maybeInputs: Option.some("then"), currentInputs: "now" })).toEqual(Option.some(CHANGED));
});

test.each([
  { name: "a parked item whose inputs stand", input: { maybeInputs: Option.some("then"), currentInputs: "then" } },
  { name: "a parked item that never recorded its inputs", input: { maybeInputs: Option.none(), currentInputs: "now" } },
])("$name stays where it is", ({ input }) => {
  expect(findRerunReason(input)).toEqual(Option.none());
});

test("the same item's inputs are the same, and any difference in text or machine makes them differ", () => {
  expect(inputsOf("a", "m")).toBe(inputsOf("a", "m"));
  expect(inputsOf("a", "m")).not.toBe(inputsOf("b", "m"));
  expect(inputsOf("a", "m")).not.toBe(inputsOf("a", "n"));
});

test("machines whose inference subscriptions differ give an item the same inputs, so none sends back what another ran", () => {
  const workspace = { jevModel: "jev-latest", writerModel: "claude:first (claude-opus-5-5), codex:second (gpt-6.2-sol)" };
  const laptop = { jevModel: "jev-latest", writerModel: "claude:third (claude-opus-5-5)" };
  const maybeInputs = Option.some(inputsOf("item", sharedInputsOf({ machine: workspace, skillsSha: "skills" })));
  const reasonOn = (shared: Parameters<typeof sharedInputsOf>[0]) => findRerunReason({ maybeInputs, currentInputs: inputsOf("item", sharedInputsOf(shared)) });
  expect(reasonOn({ machine: laptop, skillsSha: "skills" })).toEqual(Option.none());
  // What every machine sees changing still sends it back: a skill installed, or Jev's model.
  expect(reasonOn({ machine: laptop, skillsSha: "skills after an install" })).toEqual(Option.some(CHANGED));
  expect(reasonOn({ machine: { ...laptop, jevModel: "jev-next" }, skillsSha: "skills" })).toEqual(Option.some(CHANGED));
});
