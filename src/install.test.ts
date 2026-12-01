/** What Install refuses to write, checked in code: a forged winner, a file that isn't the recorded one, a skill or name that leaves its folder, a size over its limit. */
import { afterAll, expect, test } from "bun:test"
import { Result } from "effect"
import fs from "node:fs"
import path from "node:path"
import type { DraftFile } from "./draft-prompts"
import { refusalOf, winnerOf } from "./install"
import { rank } from "./judge"
import { shaOf } from "./skills/skill-text"
import { draftText, setUp } from "./testing/harness"

const root = path.join(import.meta.dir, "../.synctest", `install-${Date.now().toString(36)}`)
afterAll(() => { fs.rmSync(root, { recursive: true, force: true }) })

const draft = { ...(JSON.parse(draftText()) as DraftFile), skill: "jive", draftedOn: "x", raw: "" }
const draftBytes = JSON.stringify(draft)
// Candidate 1 passes both cases; the current text fails its own case; candidate 2 fails one.
const judged = [
  { caseId: "case-01", version: 0, pass: true, score: 1 }, { caseId: "this item (x)", version: 0, pass: false, score: 0 },
  { caseId: "case-01", version: 1, pass: true, score: 1 }, { caseId: "this item (x)", version: 1, pass: true, score: 1 },
  { caseId: "case-01", version: 2, pass: false, score: 0 }, { caseId: "this item (x)", version: 2, pass: true, score: 1 },
].flatMap((j) => [{ ...j, sample: 0 }, { ...j, sample: 1 }])
const judgedText = JSON.stringify({ judged, ranked: rank(judged) })
const recorded = { draft, draftBytes, draftSha: shaOf(draftBytes), judgedText, rankedSha: shaOf(judgedText), winner: 1 as number | null }

test("the winner the verdicts rank first is the one installed", () => {
  const found = winnerOf(recorded)
  expect(Result.isSuccess(found) && found.success).toMatchObject({ number: 1, candidate: { summary: "makes the rule prominent" } })
})

test.each([
  { name: "a recorded winner the verdicts don't rank first", change: { winner: 2 as number | null }, why: "the verdicts rank 1 first, not the recorded winner 2" },
  { name: "a recorded winner where the verdicts rank none", change: { judgedText: JSON.stringify({ judged: judged.filter((j) => j.version !== 1 && j.version !== 2), ranked: null }), rankedSha: shaOf(JSON.stringify({ judged: judged.filter((j) => j.version !== 1 && j.version !== 2), ranked: null })) }, why: "the verdicts rank nothing first" },
  { name: "a draft file that isn't the recorded one", change: { draftBytes: `${draftBytes} ` }, why: "the draft file isn't the one Draft recorded" },
  { name: "a verdicts file that isn't the recorded one", change: { judgedText: `${judgedText} ` }, why: "the verdicts file isn't the one Judge recorded" },
])("$name is refused", ({ change, why }) => {
  const found = winnerOf({ ...recorded, ...change })
  expect(Result.isFailure(found) && found.failure).toContain(why)
})

const { skillsRoot } = setUp(root, "limits")
const allowed = { skillsRoot, skill: "agentic-collaboration", beforeBytes: 100, newText: "x".repeat(200), history: "h", example: { name: "topic-words.md", text: "t" }, caseFile: "case-02.json" }

test("a skill that is synced, with its files in their folders and within the limits, is allowed", () => {
  expect(refusalOf(allowed)).toBeUndefined()
})

test.each([
  { name: "a skill name that leaves the folder", change: { skill: "../elsewhere" } },
  { name: "a skill with a slash", change: { skill: "agentic-collaboration/evals" } },
  { name: "a skill that isn't there", change: { skill: "no-such-skill" } },
  { name: "a skill over its size limit", change: { newText: "x".repeat(400_001) } },
  { name: "a skill growing too much in one change", change: { newText: "x".repeat(100 + 12_001) } },
  { name: "an example whose name leaves its folder", change: { example: { name: "../../SKILL.md", text: "t" } } },
  { name: "an example whose name is no plain words", change: { example: { name: "a/b.md", text: "t" } } },
  { name: "an example too long", change: { example: { name: "topic.md", text: "t".repeat(40_001) } } },
  { name: "a history entry too long", change: { history: "h".repeat(12_001) } },
  { name: "a case file name that isn't one", change: { caseFile: "../case-02.json" } },
])("$name is refused", ({ change }) => {
  expect(refusalOf({ ...allowed, ...change })).toBeString()
})
