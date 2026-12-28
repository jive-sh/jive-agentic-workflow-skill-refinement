/**
 * What a task stores is the same to the byte. An organization finishes tasks an earlier version started, and a machine reads
 * the cache and the synced skills an earlier version wrote, so test/stored-tasks.json holds what 0.9.2 stored after each step
 * of eight items. Each step here starts from the text 0.9.2 stored before it, and must store what 0.9.2 did. Since 0.12.0
 * the skills are a repository's, so the records hold the commits sent and the tree kept in place of the service's writes
 * and index, and Install's line (`syncListLine`, its note, and the progress hash covering it) names the commit. Install
 * also writes the item's history entry as a file of its own in place of appending to `history.md`, so the installed
 * record names that file and the skills hold it.
 */
import { afterAll, afterEach, beforeEach, expect, setSystemTime, test } from "bun:test";
import { Array, Effect, Option, Record, Schema } from "effect";
import fs from "node:fs";
import path from "node:path";
import { runStoredStep, taskAfter } from "./testing/recorded-run";
import { choiceFor, machineOf, NOW, record, RecordedRun, STORED_ITEMS } from "./testing/stored-items";

const root = path.join(import.meta.dir, "../.synctest", `stored-${Date.now().toString(36)}`);
afterAll(() => {
  fs.rmSync(root, { recursive: true, force: true });
});
beforeEach(() => {
  setSystemTime(NOW);
});
afterEach(() => {
  setSystemTime();
});

const storedBefore = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Record(Schema.String, RecordedRun)))(
  fs.readFileSync(path.join(import.meta.dir, "../test/stored-tasks.json"), "utf8"),
);

test("an item sent back starts its next pass with nothing left of the last one", async () => {
  const [name, item] = Option.getOrThrow(Array.findFirst(Object.entries(STORED_ITEMS), ([one]) => one === "no winner in two rounds"));
  const { start, steps } = Option.getOrThrow(Record.get(storedBefore, name));
  const machine = machineOf({ root, name: "sent back", item });
  const last = steps.reduce(taskAfter, start);
  // No step writes these two any more, but a task from before 0.8.0 can hold them.
  const older = { previousWhy: "none applied", currentText: { sha: "s", replies: "replies.json", verdicts: "judged.json" } };
  const calibrated = await Effect.runPromise(
    runStoredStep({
      step: "calibrate",
      task: { ...last, fields: JSON.stringify({ ...JSON.parse(last.fields), ...older }) },
      services: machine.services,
      maybeModelChoice: Option.some(choiceFor("calibrate")),
    }),
  );
  expect(calibrated).toEqual(Option.getOrThrow(Array.head(steps)));
});

test.each(Object.entries(STORED_ITEMS).map(([name, item]) => ({ name, item })))("$name: every step stores what 0.9.2 stored", async ({ name, item }) => {
  const expected = Option.getOrThrow(Record.get(storedBefore, name));
  const run = await record({ root, name, item, storedAs: ({ index, left }) => Option.getOrElse(Array.get(expected.steps, index), () => left) });
  expect(run).toEqual(expected);
});
