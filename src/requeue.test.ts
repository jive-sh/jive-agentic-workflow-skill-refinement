/** When a parked item is sent back: its retry time passed, or what it ran on changed. */
import { expect, test } from "bun:test"
import { inputsOf, rerunOf } from "./requeue"

const at = (iso: string) => Date.parse(iso) / 1000
const base = { now: at("2026-12-02T06:05:00Z"), waitsOnService: false, retryAt: null, inputs: "then", currentInputs: "then" }

test.each([
  { name: "an item waiting on a service goes back once its reset passed", input: { ...base, waitsOnService: true, retryAt: at("2026-12-02T06:00:00Z") }, why: "retry time 2026-12-02T06:00:00.000Z passed" },
  { name: "what it ran on changed sends a parked item back", input: { ...base, currentInputs: "now" }, why: "changed" },
])("$name", ({ input, why }) => {
  expect(rerunOf(input)).toContain(why)
})

test.each([
  { name: "an item waiting on a service before its reset", input: { ...base, waitsOnService: true, retryAt: at("2026-12-02T07:00:00Z") } },
  { name: "an item waiting on a service whose skills changed, before its reset", input: { ...base, waitsOnService: true, retryAt: at("2026-12-02T07:00:00Z"), currentInputs: "now" } },
  { name: "an item waiting on a service with no retry time", input: { ...base, waitsOnService: true, retryAt: null } },
  { name: "a parked item whose inputs stand", input: base },
  { name: "a parked item that never recorded its inputs", input: { ...base, inputs: null } },
])("$name stays where it is", ({ input }) => {
  expect(rerunOf(input)).toBeUndefined()
})

test("the same item's inputs are the same, and any difference in text or machine makes them differ", () => {
  expect(inputsOf("a", "m")).toBe(inputsOf("a", "m"))
  expect(inputsOf("a", "m")).not.toBe(inputsOf("b", "m"))
  expect(inputsOf("a", "m")).not.toBe(inputsOf("a", "n"))
})
