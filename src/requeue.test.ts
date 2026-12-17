/** When a parked item is sent back: what it ran on changed. */
import { expect, test } from "bun:test"
import { inputsOf, rerunOf, sharedInputsOf } from "./requeue"

test("what it ran on changed sends a parked item back", () => {
  expect(rerunOf({ inputs: "then", currentInputs: "now" })).toContain("changed")
})

test.each([
  { name: "a parked item whose inputs stand", input: { inputs: "then", currentInputs: "then" } },
  { name: "a parked item that never recorded its inputs", input: { inputs: null, currentInputs: "now" } },
])("$name stays where it is", ({ input }) => {
  expect(rerunOf(input)).toBeUndefined()
})

test("the same item's inputs are the same, and any difference in text or machine makes them differ", () => {
  expect(inputsOf("a", "m")).toBe(inputsOf("a", "m"))
  expect(inputsOf("a", "m")).not.toBe(inputsOf("b", "m"))
  expect(inputsOf("a", "m")).not.toBe(inputsOf("a", "n"))
})

test("machines whose inference subscriptions differ give an item the same inputs, so none sends back what another ran", () => {
  const workspace = { jevModel: "jev-latest", writerModel: "claude:.claude-alex (claude-opus-5-5), codex:.codex (gpt-6.2-sol)" }
  const laptop = { jevModel: "jev-latest", writerModel: "claude:.claude (claude-opus-5-5)" }
  const parked = inputsOf("item", sharedInputsOf({ machine: workspace, skillsSha: "skills" }))
  expect(rerunOf({ inputs: parked, currentInputs: inputsOf("item", sharedInputsOf({ machine: laptop, skillsSha: "skills" })) })).toBeUndefined()
  // What every machine sees changing still sends it back: a skill installed, or Jev's model.
  expect(rerunOf({ inputs: parked, currentInputs: inputsOf("item", sharedInputsOf({ machine: laptop, skillsSha: "skills after an install" })) })).toContain("changed")
  expect(rerunOf({ inputs: parked, currentInputs: inputsOf("item", sharedInputsOf({ machine: { ...laptop, jevModel: "jev-next" }, skillsSha: "skills" })) })).toContain("changed")
})
