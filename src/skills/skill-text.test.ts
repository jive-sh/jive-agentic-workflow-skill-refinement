/** What the skills' text says: a skill's stated cap, its sections and what points between them, and what a change takes out. */
import { expect, test } from "bun:test";
import { Array, Option, Result } from "effect";
import { applyEdits, findLineBudget, pointedSections, sectionsOf, sentencesRemoved } from "./skill-text";

test("a change that leaves a skill over its own stated line cap does not apply", () => {
  const capped = `---\nname: x\n---\n- **Cap: 5 lines.** Compact it.\n- a rule\n`;
  expect(Result.isSuccess(applyEdits(capped, [{ find: "- a rule", replace: "- a shorter rule" }]))).toBe(true);
  const over = applyEdits(capped, [{ find: "- a rule", replace: "- a rule\n- another rule" }]);
  expect(Result.isFailure(over) && over.failure).toBe("the skill would have 6 lines, over its own cap of 5");
});

test("a skill's line budget counts its lines against the cap it states, and a skill stating none has none", () => {
  expect(findLineBudget("a\nb\n- **Cap: 2 lines.**\n")).toEqual(Option.some({ lines: 3, cap: 2 }));
  expect(findLineBudget("a\nb\n")).toEqual(Option.none());
});

test("a section that points to another skill's section for a rule names that section and its subsections, and only those", () => {
  const sections = [
    ...sectionsOf(
      "senior-swe",
      "## 1. Do what was asked\n### Communicating precisely\nReply shape, length, links and **Blocked on you**: `agentic-collaboration` section 2. Engineering writing adds:\n- Plain names.\n## 2. Decide and act\n- Rule 2 of `senior-swe` section 1 is its own.\n",
    ),
    ...sectionsOf(
      "agentic-collaboration",
      "## 2. Replies\nHow replies read.\n### Blocked on you\n- Number each item.\n## 20. Other\n- Not section 2.\n## 3. Proof\n- Prove claims.\n",
    ),
  ];
  const at = (label: string) => Option.getOrThrow(Array.findFirst(sections, (s) => s.label === label));
  expect(pointedSections(at("senior-swe § 1. Do what was asked › Communicating precisely"), sections).map((s) => s.label)).toEqual([
    "agentic-collaboration § 2. Replies",
    "agentic-collaboration § 2. Replies › Blocked on you",
  ]);
  // A pointer to its own skill is not followed: Classify already chose among that skill's sections.
  expect(pointedSections(at("senior-swe § 2. Decide and act"), sections)).toEqual([]);
  expect(pointedSections(at("agentic-collaboration § 3. Proof"), sections)).toEqual([]);
});

test("a sentence a change takes out counts as removed only when no synced skill holds its words after it", () => {
  const before =
    "## 1. Replies\n- **Blocked on you numbers never change** before the old ones are settled. Keep each item short and plain.\n- Link every reference.\n";
  // Deleted outright: removed. Its neighbour on the line, and the short line, are not.
  expect(sentencesRemoved({ before, after: "## 1. Replies\n- Keep each item short and plain.\n- Link every reference.\n", elsewhere: "" })).toEqual([
    "Blocked on you numbers never change before the old ones are settled",
  ]);
  // Already in another skill, in other markdown: not removed.
  expect(
    sentencesRemoved({
      before,
      after: "## 1. Replies\n- Keep each item short and plain.\n",
      elsewhere: "1. Blocked on you numbers never change before the old ones are settled: always.",
    }),
  ).toEqual([]);
  // Reworded in place, so its words differ: removed, for Jev to judge whether the new text still requires it.
  expect(sentencesRemoved({ before, after: before.replace("never change", "stay fixed"), elsewhere: "" })).toEqual([
    "Blocked on you numbers never change before the old ones are settled",
  ]);
});
