/** Which candidate installs, if any: the ranking that keeps a change from making any example worse. */
import { expect, test } from "bun:test";
import { rank } from ".";

/** Replies per version and case, each case's as a string of passes (`+`) and failures (`-`). */
const judgedOf = (versions: ReadonlyArray<Readonly<Record<string, string>>>) =>
  versions.flatMap((cases, version) =>
    Object.entries(cases).flatMap(([caseId, replies]) => [...replies].map((reply) => ({ caseId, version, pass: reply === "+", score: reply === "+" ? 1 : 0 }))),
  );
const winnerLine = ({ why }: { readonly why: string }) => why.replace(/;.*| \(.*/, "");
const NONE = "no candidate passes the item's own case without failing a case the current text passes";
const OWN = "this item (x)";

test.each([
  {
    name: "a candidate that fixes the item and loses nothing wins",
    versions: [
      { a: "++", [OWN]: "--" },
      { a: "++", [OWN]: "++" },
    ],
    line: "candidate 1 passes 2 of 2 cases, the current text 1",
  },
  {
    name: "one reply fewer on another case loses it",
    versions: [
      { a: "+-", [OWN]: "--" },
      { a: "--", [OWN]: "++" },
    ],
    line: NONE,
  },
  {
    name: "a candidate that fails the item's own case never wins",
    versions: [
      { a: "--", [OWN]: "--" },
      { a: "++", [OWN]: "+-" },
    ],
    line: NONE,
  },
  {
    name: "the most cases passed wins",
    versions: [
      { a: "--", b: "--", [OWN]: "--" },
      { a: "++", b: "--", [OWN]: "++" },
      { a: "++", b: "++", [OWN]: "++" },
    ],
    line: "candidate 2 passes 3 of 3 cases, the current text 0",
  },
  {
    name: "with no case of the item's own, the other cases decide",
    versions: [{ a: "--" }, { a: "++" }],
    line: "candidate 1 passes 1 of 1 cases, the current text 0",
  },
  { name: "with no candidate there is no winner", versions: [{ a: "++", [OWN]: "--" }], line: NONE },
])("$name", ({ versions, line }) => {
  expect(winnerLine(rank({ judged: judgedOf(versions), wordsAfter: new Map() }))).toBe(line);
});

test("of equals, the one that leaves the skills shortest wins, and one whose length isn't known comes last", () => {
  const judged = judgedOf([{ [OWN]: "--" }, { [OWN]: "++" }, { [OWN]: "++" }, { [OWN]: "++" }]);
  const wordsAfter = new Map([
    [2, 480],
    [3, 470],
  ]);
  expect(winnerLine(rank({ judged, wordsAfter }))).toStartWith("candidate 3 ");
});
