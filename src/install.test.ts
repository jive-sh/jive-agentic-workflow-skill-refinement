/** What Install refuses to write, checked in code: a forged winner, a file that isn't the recorded one, a skill or name that leaves its folder, a size over its limit. */
import { expect, test } from "bun:test";
import { Option, Result, Schema } from "effect";
import { findRefusal, winnerOf } from "./install";
import { DraftReply, rank } from "./refinement";
import { shaOf } from "./skills/skill-text";
import { draftText } from "./testing/harness";

const draftBytes = draftText();
const { candidates } = Schema.decodeUnknownSync(Schema.fromJsonString(DraftReply))(draftBytes);
const wordsAfter = new Map<number, number>();
// Candidate 1 passes both cases; the current text fails its own case; candidate 2 fails one.
const judged = [
  { caseId: "case-01", version: 0, pass: true, score: 1 },
  { caseId: "this item (x)", version: 0, pass: false, score: 0 },
  { caseId: "case-01", version: 1, pass: true, score: 1 },
  { caseId: "this item (x)", version: 1, pass: true, score: 1 },
  { caseId: "case-01", version: 2, pass: false, score: 0 },
  { caseId: "this item (x)", version: 2, pass: true, score: 1 },
].flatMap((j) => [
  { ...j, sample: 0 },
  { ...j, sample: 1 },
]);
const judgedText = JSON.stringify({ judged });
const recorded = { candidates, draftBytes, draftSha: shaOf(draftBytes), judgedText, rankedSha: shaOf(judgedText), maybeWinner: Option.some(1), wordsAfter };
/** Verdicts on the current text alone, so no candidate is first. */
const noneText = JSON.stringify({ judged: judged.filter((j) => j.version === 0) });

test("the verdicts these tests rank give candidate 1", () => {
  expect(rank({ judged, wordsAfter }).winner).toEqual(Option.some(1));
});

test("the winner the verdicts rank first is the one installed", () => {
  const found = winnerOf(recorded);
  expect(Result.isSuccess(found) && found.success).toMatchObject({ number: 1, candidate: { summary: "makes the rule prominent" } });
});

test.each([
  {
    name: "a recorded winner the verdicts don't rank first",
    change: { maybeWinner: Option.some(2) },
    why: "the verdicts rank 1 first, not the recorded winner 2",
  },
  {
    name: "verdicts that rank a candidate where no winner was recorded",
    change: { maybeWinner: Option.none() },
    why: "the verdicts rank 1 first, not the recorded winner none",
  },
  { name: "a winner Draft wrote no candidate for", change: { candidates: [] }, why: "Draft wrote no candidate 1" },
  {
    name: "a recorded winner where the verdicts rank none",
    change: { judgedText: noneText, rankedSha: shaOf(noneText) },
    why: "the verdicts rank nothing first, not the recorded winner 1",
  },
  { name: "a draft file that isn't the recorded one", change: { draftBytes: `${draftBytes} ` }, why: "the draft file isn't the one Draft recorded" },
  { name: "a verdicts file that isn't the recorded one", change: { judgedText: `${judgedText} ` }, why: "the verdicts file isn't the one Judge recorded" },
])("$name is refused", ({ change, why }) => {
  const found = winnerOf({ ...recorded, ...change });
  expect(Result.isFailure(found) && found.failure).toContain(why);
});

const allowed = {
  skill: "agentic-collaboration",
  beforeBytes: 100,
  newText: "x".repeat(200),
  history: "h",
  example: { name: "topic-words.md", text: "t" },
  caseFile: "case-02.json",
};

test("a skill with its files in their folders and within the limits, is allowed", () => {
  expect(findRefusal(allowed)).toEqual(Option.none());
});

test.each([
  { name: "a skill name that leaves the folder", change: { skill: "../elsewhere" }, why: "../elsewhere is no skill name" },
  { name: "a skill with a slash", change: { skill: "agentic-collaboration/evals" }, why: "agentic-collaboration/evals is no skill name" },
  {
    name: "a skill over its size limit",
    change: { beforeBytes: 400_000, newText: "x".repeat(400_001) },
    why: "the skill would hold 400001 bytes, over 400000",
  },
  {
    name: "a skill growing too much in one change",
    change: { newText: "x".repeat(100 + 12_001) },
    why: "the skill would grow by 12001 bytes in one change, over 12000",
  },
  {
    name: "an example whose name leaves its folder",
    change: { example: { name: "../../SKILL.md", text: "t" } },
    why: "../../SKILL.md is no example file name",
  },
  { name: "an example whose name is no plain words", change: { example: { name: "a/b.md", text: "t" } }, why: "a/b.md is no example file name" },
  { name: "an example too long", change: { example: { name: "topic.md", text: "t".repeat(40_001) } }, why: "its example is too long" },
  { name: "a history entry too long", change: { history: "h".repeat(12_001) }, why: "its history entry is too long" },
  { name: "a case file name that isn't one", change: { caseFile: "../case-02.json" }, why: "../case-02.json is no A/B case file name" },
])("$name is refused", ({ change, why }) => {
  expect(findRefusal({ ...allowed, ...change })).toEqual(Option.some(why));
});
