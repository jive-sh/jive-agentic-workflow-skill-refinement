/** When a parked item is sent back: what it ran on changed. */
import { expect, test } from "bun:test"
import { inputsOf, rerunOf } from "./requeue"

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
