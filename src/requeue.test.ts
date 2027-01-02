/** When a parked item is sent back: what it ran on changed; and which turns read every parked end in full. */
import { expect, test } from "bun:test";
import { Option } from "effect";
import { findRerunReason, inputsOf, isFullLook, sharedInputsOf } from "./requeue";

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

test.each([
  { name: "at 12:00 UTC", at: Date.UTC(2027, 0, 2, 12, 0), full: true },
  { name: "just before 12:05", at: Date.UTC(2027, 0, 2, 12, 4, 59, 999), full: true },
  { name: "at 12:05", at: Date.UTC(2027, 0, 2, 12, 5), full: false },
  { name: "at the top of another hour", at: Date.UTC(2027, 0, 2, 13, 0), full: false },
  { name: "just before 18:00", at: Date.UTC(2027, 0, 2, 17, 59, 59, 999), full: false },
])("a turn $name takes a full look: $full", ({ at, full }) => {
  expect(isFullLook(at)).toBe(full);
});

test.each([0, 1000, 150_000, 299_999])("turns 5 minutes apart for a day, the first %d ms past midnight, take 4 full looks", (offset) => {
  const turns = globalThis.Array.from({ length: 288 }, (_, index) => Date.UTC(2027, 0, 2) + offset + index * 5 * 60 * 1000);
  expect(turns.filter((turn) => isFullLook(turn))).toHaveLength(4);
});
