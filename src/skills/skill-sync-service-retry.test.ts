import { afterAll, expect, test } from "bun:test";
import { Effect, Option, Result, Schema } from "effect";
import fs from "node:fs";
import path from "node:path";
import type { IMachineCache } from "../env";
import { fileJson } from "../json";
import { folderCache } from "../managed-worker";
import { fakeSkillSyncService } from "../testing/fake-skill-sync-service";
import { SkillSyncServiceFilesLive, type SkillSyncServiceRequest } from "./skill-sync-service";
import { ExampleBasis, type ISkillFiles, shaOf, SkillFiles, skillsTextShaOf } from "./skill-text";

const root = path.join(import.meta.dir, "../../.synctest", `service-retry-${Date.now().toString(36)}`);
// Outside `root`, which every fixture's service reads its files from.
const caches = `${root}-caches`;
fs.mkdirSync(root, { recursive: true });
afterAll(() => {
  fs.rmSync(root, { recursive: true, force: true });
  fs.rmSync(caches, { recursive: true, force: true });
});

let fixtures = 0;
/** A new service, and the cache of a machine that reads only from it. */
const fixture = () => {
  const service = fakeSkillSyncService(root, { maybeSynced: Option.some(["primary", "old", "agentic-collaboration"]), pageSize: 2 });
  service.edit("primary/SKILL.md", "original rule");
  service.edit("primary/examples/edit.md", "original");
  service.edit("primary/examples/remove.md", "obsolete");
  service.edit("old/SKILL.md", "old");
  service.edit("old/history.md", "original quote");
  service.edit("old/examples/nested/old.md", "nested");
  service.edit("agentic-collaboration/SKILL.md", "cases");
  return { ...service, cache: folderCache(path.join(caches, String(++fixtures))) };
};

/** One run: a fresh reader of the service, with what earlier runs on the same machine kept in `cache`. */
const run = <A, E>(input: { readonly request: SkillSyncServiceRequest; readonly cache: IMachineCache }, body: (files: ISkillFiles) => Effect.fn.Return<A, E>) =>
  Effect.runPromise(
    Effect.result(
      Effect.provide(
        Effect.gen(function* () {
          return yield* body(yield* SkillFiles);
        }),
        SkillSyncServiceFilesLive(input),
      ),
    ),
  );

const change: Parameters<ISkillFiles["install"]>[0] = {
  primary: "primary",
  edited: [{ skill: "primary", onSha: shaOf("original rule"), newText: "shorter" }],
  created: [{ skill: "new", text: "new home" }],
  deleted: [{ skill: "old", onSha: shaOf("old") }],
  history: "## Moved",
  maybeExample: Option.some({ name: "own.md", text: "own" }),
  maybeEvalCase: Option.some({ file: "case-12.json", json: '{"id":"different-id"}' }),
  examples: [
    { skill: "primary", name: "edit.md", text: Option.some("edited"), basis: ExampleBasis.Unchecked() },
    { skill: "primary", name: "remove.md", text: Option.none(), basis: ExampleBasis.Unchecked() },
    { skill: "new", name: "new.md", text: Option.some("created"), basis: ExampleBasis.Unchecked() },
  ],
};

/** The file a write names. */
const decodeTarget = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Struct({ path: Schema.String })));
const writes = [
  "new/SKILL.md",
  "/skills/new",
  "primary/SKILL.md",
  "primary/history.md",
  "primary/examples/own.md",
  "agentic-collaboration/evals/cases/case-12.json",
  "primary/examples/edit.md",
  "primary/examples/remove.md",
  "new/examples/new.md",
  "old/history.md",
  "old/examples/nested/old.md",
  "old/SKILL.md",
];

test.each(writes.map((file) => ({ file })))("a lost response after writing $file leaves the install safe to replay", async ({ file }) => {
  const service = fixture();
  const written: string[] = [];
  let lost = false;
  const request: SkillSyncServiceRequest = async (at, init) => {
    const response = await service.request(at, init);
    if (!Option.contains(Option.fromUndefinedOr(init.method), "PUT") || !response.ok) return response;
    const target = at === "/files" ? decodeTarget(Option.getOrThrow(Option.fromNullishOr(init.body))).path : at;
    written.push(target);
    if (target === file && !lost) {
      lost = true;
      return new Response("lost", { status: 503 });
    }
    return response;
  };
  const install = () => run({ request, cache: service.cache }, (files) => files.install(change));
  const first = await install();
  expect(Result.isFailure(first) && first.failure.reason).toContain("503");
  if (file === "new/SKILL.md" || file === "/skills/new") expect(service.held("primary/SKILL.md")).toBe("original rule");
  const retry = await install();
  expect(Result.isSuccess(retry) && retry.success.skills).toEqual([
    {
      skill: "primary",
      maybeBeforeSha: Option.some(shaOf("original rule")),
      maybeAfterSha: Option.some(shaOf("shorter")),
      wordsBefore: 2,
      wordsAfter: 1,
      created: false,
    },
    { skill: "new", maybeBeforeSha: Option.none(), maybeAfterSha: Option.some(shaOf("new home")), wordsBefore: 0, wordsAfter: 2, created: true },
    { skill: "old", maybeBeforeSha: Option.some(shaOf("old")), maybeAfterSha: Option.none(), wordsBefore: 1, wordsAfter: 0, created: false },
  ]);
  expect(Result.isSuccess(retry) && retry.success.files).toEqual([
    "primary/SKILL.md",
    "new/SKILL.md",
    "old",
    "primary/history.md",
    "primary/examples/own.md",
    "agentic-collaboration/evals/cases/case-12.json",
    "primary/examples/edit.md",
    "primary/examples/remove.md",
    "new/examples/new.md",
  ]);
  expect(written).toEqual(writes);
  expect(service.held("primary/history.md")).toBe("\n## Moved\n\n## History of the deleted skill old\n\noriginal quote\n");
  expect(service.holds("primary/examples/remove.md")).toBe(false);
  expect(service.holds("old/examples/nested/old.md")).toBe(false);
  expect(service.holds("old/history.md")).toBe(false);
  expect(service.holds("old/SKILL.md")).toBe(false);
  const read = await run({ request, cache: service.cache }, function* (files) {
    return {
      texts: yield* files.texts(),
      sha: yield* files.textSha(),
      names: yield* files.exampleNames("primary"),
      example: yield* files.exampleText({ skill: "primary", name: "edit.md" }),
      synced: yield* files.syncedUp(),
    };
  });
  const texts = [
    { skill: "agentic-collaboration", text: "cases" },
    { skill: "new", text: "new home" },
    { skill: "primary", text: "shorter" },
  ];
  expect(Result.isSuccess(read) && read.success).toEqual({
    texts: texts.map((s) => ({ ...s, sha: shaOf(s.text) })),
    sha: skillsTextShaOf(texts),
    names: ["edit.md", "own.md"],
    example: "edited",
    synced: true,
  });
});

test.each([
  {
    what: "a stale deletion",
    override: { deleted: [{ skill: "old", onSha: shaOf("stale") }] },
    why: "skill old changed while the change was being made on it",
  },
  {
    what: "a protected deletion",
    override: { deleted: [{ skill: "agentic-collaboration", onSha: shaOf("cases") }] },
    why: "no change may delete agentic-collaboration",
  },
  {
    what: "an unlisted example",
    override: { examples: [{ skill: "other", name: "a.md", text: Option.some("x"), basis: ExampleBasis.Unchecked() }] },
    why: "there is no synced skill other to write to",
  },
  {
    what: "an example created after the winner was chosen",
    override: { examples: [{ skill: "primary", name: "edit.md", text: Option.some("edited"), basis: ExampleBasis.NoFile() }] },
    why: "example primary/examples/edit.md changed after the winner was chosen",
  },
  {
    what: "an example edited after the winner was chosen",
    override: { examples: [{ skill: "primary", name: "edit.md", text: Option.some("edited"), basis: ExampleBasis.Text({ sha: shaOf("older") }) }] },
    why: "example primary/examples/edit.md changed after the winner was chosen",
  },
  {
    what: "a reserved case name",
    override: { maybeEvalCase: Option.some({ file: "case-03.json", json: "{}" }) },
    why: "A/B case case-03.json is retired",
  },
  {
    what: "an occupied skill",
    override: { created: [{ skill: "agentic-collaboration", text: "replacement" }], examples: [] },
    why: "skill agentic-collaboration already exists",
  },
  {
    what: "a new skill whose folder holds another machine's files",
    override: { created: [{ skill: "taken", text: "new home" }], examples: [] },
    why: "skill taken already exists",
  },
  {
    what: "a path outside examples",
    override: { maybeExample: Option.some({ name: "../SKILL.md", text: "danger" }) },
    why: "../SKILL.md is no example file name",
  },
])("refuses $what before writing any file", async ({ override, why }) => {
  const service = fixture();
  service.edit("agentic-collaboration/evals/retired/case-03.json", "{}");
  service.edit("taken/history.md", "theirs");
  const result = await run(service, (files) => files.install({ ...change, ...override }));
  expect(Result.isFailure(result) && result.failure.reason).toBe(why);
  expect(service.requests.filter((r) => r.startsWith("PUT"))).toEqual([]);
});

const LISTED = { ...change, created: [], examples: [] };

test("a skill to delete that another machine already deleted stops the install before any write", async () => {
  const service = fixture();
  for (const file of ["old/SKILL.md", "old/history.md", "old/examples/nested/old.md"]) service.remove(file);
  const result = await run(service, (files) => files.install(LISTED));
  expect(Result.isFailure(result) && result.failure).toMatchObject({ _tag: "SkillChangedError", skill: "old" });
  expect(service.requests.filter((r) => r.startsWith("PUT"))).toEqual([]);
});

test("a skill to delete whose other file changed meanwhile keeps every file", async () => {
  const service = fixture();
  // The last of its files to go, so the others would be gone before the service refuses.
  service.beforeNextWrite(() => service.edit("old/examples/nested/old.md", "a newer example"));
  const result = await run(service, (files) => files.install(LISTED));
  expect(Result.isFailure(result) && result.failure).toMatchObject({ _tag: "SkillChangedError", skill: "old" });
  expect(service.held("old/examples/nested/old.md")).toBe("a newer example");
  expect(service.holds("old/history.md")).toBe(true);
  expect(service.holds("old/SKILL.md")).toBe(true);
});

test("an install is confirmed only while the service still holds its text", async () => {
  const service = fixture();
  const confirm = (text: string) => run(service, (files) => files.confirmSynced({ skill: "primary", since: Date.now() - 1000, afterSha: shaOf(text) }));
  expect(await confirm("original rule")).toMatchObject({ success: expect.stringMatching(/^primary: 3 files, last edited .* on another-machine$/) });
  expect(await confirm("the installed text")).toMatchObject({ failure: { _tag: "SkillChangedError", skill: "primary" } });
});

test("a concurrent history append is kept, and a concurrent example edit is refused", async () => {
  const service = fixture();
  const install = {
    ...change,
    created: [],
    deleted: [],
    edited: [],
    examples: change.examples.slice(0, 1),
    maybeExample: Option.none(),
    maybeEvalCase: Option.none(),
  };
  service.beforeNextWrite(() => {
    service.edit("primary/history.md", "another entry");
    service.edit("primary/examples/edit.md", "newer");
  });
  const result = await run(service, (files) => files.install(install));
  expect(Result.isFailure(result) && result.failure._tag).toBe("SkillChangedError");
  expect(service.held("primary/history.md")).toBe("another entry\n## Moved\n");
  expect(service.held("primary/examples/edit.md")).toBe("newer");
});

const file = "case-32.json";
const active = "agentic-collaboration/evals/cases/" + file;
const archive = "agentic-collaboration/evals/retired/" + file;
const record = { id: "another-id", extra: { quote: "kept" } };
const section = { skill: "primary", label: "primary § Heading", by: "Classify", confidence: 0.95 } as const;
const retired = { by: "item-a", at: "2026-12-23T00:00:00Z", quote: "merge", contradicts: 1, duplicateOf: "other" };

test("retirement finds the id, keeps unmodelled fields and finishes after a failed delete", async () => {
  const service = fixture();
  service.edit(active, JSON.stringify(record));
  expect(Result.isSuccess(await run(service, (files) => files.recordCaseSection({ file, section })))).toBe(true);
  expect(JSON.parse(service.held(active))).toEqual({ ...record, section });
  const retire = () => run(service, (files) => files.retireCase({ id: record.id, retired }));
  service.beforeNextWrite(() =>
    service.beforeNextWrite(() => {
      throw new Error("lost connection");
    }),
  );
  expect(Result.isFailure(await retire())).toBe(true);
  expect(service.holds(active)).toBe(true);
  expect(JSON.parse(service.held(archive))).toEqual({ ...record, section, retired });
  const retry = await run(service, (files) => files.retireCase({ id: record.id, retired: { ...retired, at: "2026-12-24T00:00:00Z" } }));
  expect(Result.isSuccess(retry) && retry.success).toBe(file);
  expect(await retire()).toEqual(retry);
  expect(JSON.parse(service.held(archive))).toEqual({ ...record, section, retired });
  expect(service.holds(active)).toBe(false);
  const result = await run(service, function* (files) {
    return { names: yield* files.caseNames(), cases: yield* files.cases() };
  });
  expect(Result.isSuccess(result) && result.success).toEqual({ names: [file], cases: [] });
});

test("a case file is written back with its id and its retirement first, then every other key where it was", async () => {
  const service = fixture();
  const earlier = { at: "2026-01-01T00:00:00Z", note: "kept" };
  service.edit(active, JSON.stringify({ zeta: 1, retired: earlier, id: "another-id", alpha: [true] }));
  expect(Result.isSuccess(await run(service, (files) => files.recordCaseSection({ file, section })))).toBe(true);
  expect(service.held(active)).toBe(fileJson({ id: "another-id", retired: earlier, zeta: 1, alpha: [true], section }));
});

test("a case file with a retirement that names no time is refused, as is a name outside the cases' folder", async () => {
  const service = fixture();
  service.edit(active, JSON.stringify({ ...record, retired: {} }));
  service.edit("agentic-collaboration/evals/cases/nested/case-01.json", JSON.stringify(record));
  const refused = async (name: string) => Result.isFailure(await run(service, (files) => files.recordCaseSection({ file: name, section })));
  expect(await refused(file)).toBe(true);
  expect(await refused("nested/case-01.json")).toBe(true);
  expect(service.requests.filter((r) => r.startsWith("PUT"))).toEqual([]);
});

test("another machine's case edit cannot be replaced by recording a section or retiring an older version", async () => {
  const service = fixture();
  service.edit(active, JSON.stringify(record));
  service.beforeNextWrite(() => service.edit(active, JSON.stringify({ ...record, v: 2 })));
  expect(Result.isFailure(await run(service, (files) => files.recordCaseSection({ file, section })))).toBe(true);
  expect(JSON.parse(service.held(active))).toEqual({ ...record, v: 2 });
  service.beforeNextWrite(() => service.edit(active, JSON.stringify({ ...record, v: 3 })));
  const retire = () => run(service, (files) => files.retireCase({ id: record.id, retired }));
  expect(Result.isFailure(await retire())).toBe(true);
  expect(Result.isFailure(await retire())).toBe(true);
  expect(JSON.parse(service.held(active))).toEqual({ ...record, v: 3 });
  expect(JSON.parse(service.held(archive))).toEqual({ ...record, v: 2, retired });
});

test("a retry with a second edited skill preserves a newer version of the first", async () => {
  const service = fixture();
  const install = {
    ...change,
    deleted: [],
    created: [],
    examples: [],
    edited: [...change.edited, { skill: "old", onSha: shaOf("old"), newText: "new text" }],
  };
  service.beforeNextWrite(() =>
    service.beforeNextWrite(() => {
      throw new Error("lost connection");
    }),
  );
  const retry = () => run(service, (files) => files.install(install));
  expect(Result.isFailure(await retry())).toBe(true);
  expect(service.held("primary/SKILL.md")).toBe("shorter");
  service.edit("primary/SKILL.md", "later edit");
  const failed = await retry();
  expect(Result.isFailure(failed) && failed.failure).toMatchObject({ _tag: "SkillChangedError", skill: "primary" });
  expect(service.held("primary/SKILL.md")).toBe("later edit");
  expect(service.held("old/SKILL.md")).toBe("old");
  expect(service.holds("primary/history.md")).toBe(false);
});

test("a changed skill during registration stops the edits, and the new skill is reused on retry", async () => {
  const service = fixture();
  service.beforeNextWrite(() => service.edit("old/SKILL.md", "do not delete"));
  const retry = () => run(service, (files) => files.install(change));
  const failed = await retry();
  expect(Result.isFailure(failed) && failed.failure).toMatchObject({ _tag: "SkillChangedError", skill: "old" });
  expect(service.held("primary/SKILL.md")).toBe("original rule");
  expect(service.held("old/history.md")).toBe("original quote");
  service.edit("old/SKILL.md", "old");
  expect(Result.isSuccess(await retry())).toBe(true);
  expect(service.requests.filter((r) => r === "PUT /skills/new")).toHaveLength(1);
});
