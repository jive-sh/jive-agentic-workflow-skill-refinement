/**
 * The synced skills through the skills repository: each step run reads one commit, an install is one commit that lands
 * only on the commit it was built on, and every check Install makes still applies. The repository is a fake of the
 * git-host provider's functions with their real rules (`testing/fake-git-host.ts`).
 */
import { afterAll, expect, test } from "bun:test";
import { MAX_FIELDS_BYTES, Resources } from "@jive-sh/workflow-platform";
import { Effect, Layer, Option, Result } from "effect";
import { FetchHttpClient, HttpClient } from "effect/http";
import fs from "node:fs";
import path from "node:path";
import { RefinementMachine } from "../env";
import { fileJson } from "../json";
import { fakeGitHost } from "../testing/fake-git-host";
import { BARE_MACHINE, BETTER, Ended, ITEM, machineCache, machineCacheFolder, RULE, RUN, runItem, setUp, Stopped } from "../testing/harness";
import { historyEntryFile, RepositorySkillFilesLive } from "./repository-skill-files";
import { ExampleBasis, type ISkillFiles, shaOf, SkillFiles, skillsTextShaOf } from "./skill-text";
import { CREDENTIAL_PATHS, type FileChange, SkillsRepository } from "./skills-repository";

const root = path.join(import.meta.dir, "../../.synctest", `repository-${Date.now().toString(36)}`);
afterAll(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

const SKILL = "agentic-collaboration";
const CASES = `${SKILL}/evals/cases/`;
/** The TypeSafe key's path beside the skills on a machine. This test's fake repository holds a stand-in, never the key. */
const CREDENTIAL = "autonomous-skill-refinement/typesafe-api-key";

/** A skills folder, the git host whose repository's head it is, and the cache of the machine that reads it. */
const fixture = (name: string) => {
  const { skillsRoot, skillFile } = setUp(root, name);
  return { skillsRoot, skillFile, host: fakeGitHost(skillsRoot), cache: machineCache(skillsRoot) };
};
type Fixture = ReturnType<typeof fixture>;
const machineLayer = (f: Fixture) => Layer.succeed(RefinementMachine, { ...BARE_MACHINE, cache: f.cache });

/** One step run: a reader of its own, with what earlier runs on the same machine kept in its cache. */
const run = <A, E>(f: Fixture, body: (files: ISkillFiles) => Effect.fn.Return<A, E>) =>
  Effect.runPromise(
    Effect.result(
      Effect.gen(function* () {
        return yield* body(yield* SkillFiles);
      }).pipe(Effect.provide(RepositorySkillFilesLive), Effect.provide(Layer.merge(f.host.layer, machineLayer(f)))),
    ),
  );

/** One step run's repository itself, for what no file operation would ask of it. */
const withRepository = <A, E>(f: Fixture, body: (repository: SkillsRepository) => Effect.fn.Return<A, E>) =>
  Effect.runPromise(
    Effect.result(
      Effect.gen(function* () {
        return yield* body(new SkillsRepository(yield* Resources.Resources, yield* HttpClient.HttpClient, f.cache));
      }).pipe(Effect.provide(FetchHttpClient.layer), Effect.provide(f.host.layer)),
    ),
  );

const commits = (f: Fixture) => f.host.calls.filter((call) => call.startsWith("commitSource"));
const headReads = (f: Fixture) => f.host.calls.filter((call) => call === "defaultBranchHead");

const changeOf = (text: string): Parameters<ISkillFiles["install"]>[0] => ({
  primary: SKILL,
  edited: [{ skill: SKILL, onText: text, newText: text.replace(RULE, BETTER) }],
  created: [],
  deleted: [],
  examples: [],
  history: { item: ITEM, entry: "## The same entry" },
  maybeExample: Option.some({ name: "x.md", text: "x" }),
  maybeEvalCase: Option.some({ file: "case-09.json", json: "{}" }),
});

test("one item is classified, drafted, A/B tested, judged and installed through the repository, one commit per write", async () => {
  const f = fixture("end-to-end");
  const done = await runItem({ ...RUN, skillsRoot: f.skillsRoot, maybeHost: Option.some(f.host) });
  expect(done.result).toEqual(Ended({ end: "installed" }));
  expect(f.host.held(`${SKILL}/SKILL.md`)).toContain(BETTER);
  expect(f.host.held(historyEntryFile({ skill: SKILL, item: ITEM }))).toContain('"reply first"');
  expect(f.host.holds(`${SKILL}/examples/tool-call-before-reply.md`)).toBe(true);
  expect(f.host.holds(`${CASES}case-03.json`)).toBe(true);
  expect(done.fields["installed"]).toMatchObject({
    syncListLine: expect.stringMatching(/^agentic-collaboration: \d+ files, holding the installed text at commit [0-9a-f]{40}$/),
  });
  for (const name of ["case-01.json", "case-02.json", "good-01.json"]) {
    expect(JSON.parse(f.host.held(CASES + name))).toMatchObject({ section: { by: "Choose examples", label: "agentic-collaboration § 2. Replies" } });
  }
  // Choose examples records three sections, one commit each, and Install writes its four files in one.
  const recorded = ["case-01.json", "case-02.json", "good-01.json"].map((name) => `commitSource Record the section of A/B case ${name}`);
  expect(commits(f)).toEqual([...recorded, `commitSource Install a change to ${SKILL}`]);
  // A tree is downloaded once for each commit it is read at: every later run of the machine reads its kept copy.
  expect(new Set(f.host.downloads).size).toBe(f.host.downloads.length);
});

test("one Choose step places eight cases with no section and commits each section on the one before it", async () => {
  const f = fixture("choose-eight");
  const drafted = await runItem({ ...RUN, skillsRoot: f.skillsRoot, maybeHost: Option.some(f.host), maybeUntil: Option.some("draft") });
  const intended = { facts: ["the build is green"], he_must_do: "nothing", intended_meaning: "the build is green" };
  const added = ["case-04.json", "case-05.json", "case-06.json", "case-07.json", "case-08.json"];
  for (const name of added) {
    const id = name.replace(".json", "");
    f.host.edit(CASES + name, JSON.stringify({ id, his_question: "is the build green?", original_reply: "bad: logs", his_reaction: "just tell me", intended }));
  }
  const unplaced = ["case-01.json", "case-02.json", "good-01.json", ...added];
  const before = f.host.calls.length;
  const chose = await runItem({
    ...RUN,
    skillsRoot: f.skillsRoot,
    maybeHost: Option.some(f.host),
    fields: JSON.parse(drafted.task.fields),
    files: drafted.task.files,
    startAt: "choose",
    maybeUntil: Option.some("choose"),
  });
  expect(chose.result).toEqual(Stopped({ outcome: "chosen" }));
  for (const name of unplaced) expect(JSON.parse(f.host.held(CASES + name))).toMatchObject({ section: { by: "Choose examples" } });
  const made = f.host.calls.slice(before);
  const recorded = made.filter((call) => call.startsWith("commitSource"));
  expect([...recorded].sort()).toEqual(unplaced.map((name) => `commitSource Record the section of A/B case ${name}`).sort());
  // One head read and one download of the tree it names, one read of the repository's ids, and one commit per section.
  expect(made.filter((call) => !call.startsWith("commitSource"))).toEqual(["defaultBranchHead", "archiveLink", "get"]);
});

test("a step run reads the head once and the tree once, and a later run at the same commit downloads nothing", async () => {
  const f = fixture("one-read");
  const readAll = function* (files: ISkillFiles) {
    return {
      names: yield* files.caseNames(),
      cases: yield* files.cases(),
      texts: yield* files.texts(),
      examples: yield* files.exampleNames(SKILL),
      sha: yield* files.textSha(),
    };
  };
  const first = await run(f, readAll);
  expect(Result.isSuccess(first)).toBe(true);
  expect({ heads: headReads(f).length, downloads: f.host.downloads.length }).toEqual({ heads: 1, downloads: 1 });
  expect(await run(f, readAll)).toEqual(first);
  expect({ heads: headReads(f).length, downloads: f.host.downloads.length }).toEqual({ heads: 2, downloads: 1 });
  f.host.edit(`${CASES}case-05.json`, JSON.stringify({ id: "case-05" }));
  f.host.remove(`${CASES}case-01.json`);
  const changed = await run(f, readAll);
  expect(f.host.downloads.length).toBe(2);
  expect(Result.isSuccess(changed) && changed.success.names).toEqual(["case-02.json", "case-05.json", "good-01.json"]);
});

test("a kept tree that can't be read, or is another commit's, is downloaded again and never served", async () => {
  const f = fixture("corrupt");
  const cases = (files: ISkillFiles) => files.cases();
  const first = await run(f, cases);
  const kept = path.join(machineCacheFolder(f.skillsRoot), "skills-repository", "tree.json");
  fs.writeFileSync(kept, '{"commit":"abc","files":{"agentic-coll');
  expect(await run(f, cases)).toEqual(first);
  fs.writeFileSync(kept, JSON.stringify({ commit: "another", files: { [`${CASES}case-01.json`]: "forged" } }));
  expect(await run(f, cases)).toEqual(first);
  expect(f.host.downloads.length).toBe(3);
});

test("the credential beside the skills is never read, listed, kept or written, whatever the repository holds", async () => {
  const f = fixture("credential");
  // A repository that holds it by mistake: no read answers it.
  f.host.edit(CREDENTIAL, "never-read");
  const read = await run(f, function* (files) {
    return { texts: yield* files.texts(), examples: yield* files.exampleNames("autonomous-skill-refinement") };
  });
  expect(Result.isSuccess(read) && JSON.stringify(read.success)).not.toContain("never-read");
  expect(fs.readFileSync(path.join(machineCacheFolder(f.skillsRoot), "skills-repository", "tree.json"), "utf8")).not.toContain(CREDENTIAL);
  for (const maybeText of [Option.some("written"), Option.none<string>()]) {
    const written = await withRepository(f, function* (repository) {
      return yield* repository.commit({ on: yield* repository.tree(), title: "Write the credential", changes: [{ path: CREDENTIAL, maybeText }] });
    });
    expect(Result.isFailure(written) && written.failure).toMatchObject({
      _tag: "SkillFilesError",
      reason: expect.stringContaining(`${CREDENTIAL} holds a credential`),
    });
  }
  expect(commits(f)).toEqual([]);
  expect(f.host.held(CREDENTIAL)).toBe("never-read");
  expect(CREDENTIAL_PATHS.has(CREDENTIAL)).toBe(true);
});

/** One change of `bytes` bytes of content, which base64 makes a third larger in the call's arguments. */
const ofBytes = (bytes: number): ReadonlyArray<FileChange> => [{ path: `${SKILL}/examples/large.md`, maybeText: Option.some("h".repeat(bytes)) }];

test("a commit whose arguments are over the organization's cap is refused whole before it is sent, naming their size", async () => {
  const f = fixture("over-the-cap");
  const result = await withRepository(f, function* (repository) {
    return yield* repository.commit({ on: yield* repository.tree(), title: "Too much", changes: ofBytes(160_000) });
  });
  expect(Result.isFailure(result) && result.failure).toMatchObject({
    _tag: "SkillFilesError",
    reason: expect.stringMatching(/^the commit's arguments are 213\d{3} bytes, over the 200000 the organization takes in one resource call$/),
  });
  expect(f.host.calls.filter((call) => call.startsWith("commitSource"))).toEqual([]);
  expect(MAX_FIELDS_BYTES).toBe(200_000);
});

test("the cap counts what the organization counts: arguments of exactly 200,000 bytes are sent, one byte more is not", async () => {
  const f = fixture("at-the-cap");
  // Each commit names a file of the same length on a head of the same length, so only the title changes its size.
  const commit = (input: { readonly file: string; readonly title: string }) =>
    withRepository(f, function* (repository) {
      const changes = [{ path: `${SKILL}/examples/${input.file}`, maybeText: Option.some("h".repeat(149_000)) }];
      return yield* repository.commit({ on: yield* repository.tree(), title: input.title, changes });
    });
  expect(Result.isSuccess(await commit({ file: "a.md", title: "t" }))).toBe(true);
  const probe = Option.getOrThrow(Option.fromUndefinedOr(f.host.argumentBytes.at(-1)));
  const title = "t".repeat(1 + MAX_FIELDS_BYTES - probe);
  expect(Result.isSuccess(await commit({ file: "b.md", title }))).toBe(true);
  expect(Option.fromUndefinedOr(f.host.argumentBytes.at(-1))).toEqual(Option.some(MAX_FIELDS_BYTES));
  const over = await commit({ file: "c.md", title: `${title}t` });
  expect(Result.isFailure(over) && over.failure.reason).toBe(
    `the commit's arguments are ${MAX_FIELDS_BYTES + 1} bytes, over the ${MAX_FIELDS_BYTES} the organization takes in one resource call`,
  );
  expect(f.host.argumentBytes).toHaveLength(2);
});

test("a commit the host refuses as over its own limits fails with the host's reason, and nothing is committed", async () => {
  const f = fixture("host-limit");
  const before = f.host.head();
  const changes = Array.from({ length: 33 }, (_, n) => ({ path: `${SKILL}/examples/e-${n}.md`, maybeText: Option.some("x") }));
  const result = await withRepository(f, function* (repository) {
    return yield* repository.commit({ on: yield* repository.tree(), title: "Too many files", changes });
  });
  expect(Result.isFailure(result) && result.failure).toMatchObject({ _tag: "SkillFilesError", reason: "a commit holds 1 to 32 changes" });
  expect(f.host.head()).toBe(before);
});

test("a deletion of a path the head doesn't hold is refused by the host, and nothing is committed", async () => {
  const f = fixture("missing-deletion");
  const before = f.host.head();
  const result = await withRepository(f, function* (repository) {
    return yield* repository.commit({
      on: yield* repository.tree(),
      title: "Delete what isn't there",
      changes: [{ path: `${SKILL}/examples/none.md`, maybeText: Option.none() }],
    });
  });
  expect(Result.isFailure(result) && result.failure).toMatchObject({
    _tag: "SkillFilesError",
    reason: expect.stringContaining("a deletion names a path the branch doesn't have"),
  });
  expect(f.host.head()).toBe(before);
});

test("a write on text that is no longer the one named lands nothing and says the skill changed", async () => {
  const f = fixture("changed");
  const text = f.host.held(`${SKILL}/SKILL.md`);
  f.host.edit(`${SKILL}/SKILL.md`, `${text}\n- edited elsewhere\n`);
  const result = await run(f, (files) => files.install(changeOf(text)));
  expect(Result.isFailure(result) && result.failure).toMatchObject({ _tag: "SkillChangedError", skill: SKILL });
  expect(f.host.held(`${SKILL}/SKILL.md`)).toContain("edited elsewhere");
  expect(f.host.holds(`${SKILL}/examples/x.md`)).toBe(false);
  expect(commits(f)).toEqual([]);
});

test("a commit landing between Install's read and its write gets a conflict, and nothing of the install is written", async () => {
  const f = fixture("raced");
  const text = f.host.held(`${SKILL}/SKILL.md`);
  f.host.beforeNextCommit(() => f.host.edit(`${SKILL}/SKILL.md`, `${text}\n- landed in between\n`));
  const result = await run(f, (files) => files.install(changeOf(text)));
  expect(Result.isFailure(result) && result.failure).toMatchObject({
    _tag: "SkillChangedError",
    reason: `the skills repository changed while the change to ${SKILL} was being made on it`,
  });
  expect(f.host.held(`${SKILL}/SKILL.md`)).toContain("landed in between");
  expect(f.host.held(`${SKILL}/SKILL.md`)).not.toContain(BETTER);
  expect(f.host.holds(`${CASES}case-09.json`)).toBe(false);
});

test("an example that already holds other content is refused before anything is committed", async () => {
  const f = fixture("example-taken");
  const text = f.host.held(`${SKILL}/SKILL.md`);
  f.host.edit(`${SKILL}/examples/x.md`, "someone else's example");
  const result = await run(f, (files) => files.install(changeOf(text)));
  expect(Result.isFailure(result) && result.failure.reason).toBe("example x.md already exists");
  expect(commits(f)).toEqual([]);
});

test("installing the same change again finds its history entry holding the same text, commits nothing and gives the same record", async () => {
  const f = fixture("again");
  const change = changeOf(f.host.held(`${SKILL}/SKILL.md`));
  const first = await run(f, (files) => files.install(change));
  const again = await run(f, (files) => files.install(change));
  expect(Result.isSuccess(again)).toBe(true);
  expect(again).toEqual(first);
  expect(commits(f)).toHaveLength(1);
  expect(f.host.held(historyEntryFile({ skill: SKILL, item: ITEM }))).toBe("## The same entry\n");
});

test("an install never reads or writes a skill's history.md, however large, and its commit carries only its own entry", async () => {
  const f = fixture("large-history");
  // As large as agentic-collaboration's history.md was on 2026-12-28 (233 KB): rewriting it whole would be over the cap.
  const large = `# History\n${"h".repeat(233_000)}\n`;
  f.host.edit(`${SKILL}/history.md`, large);
  const result = await run(f, (files) => files.install(changeOf(f.host.held(`${SKILL}/SKILL.md`))));
  expect(Result.isSuccess(result) && result.success.files).toContain(historyEntryFile({ skill: SKILL, item: ITEM }));
  expect(f.host.held(`${SKILL}/history.md`)).toBe(large);
  expect(f.host.argumentBytes).toHaveLength(1);
  expect(Option.exists(Option.fromUndefinedOr(f.host.argumentBytes.at(0)), (bytes) => bytes < 10_000)).toBe(true);
});

test("an item's history entry that already holds other text is refused before anything is committed", async () => {
  const f = fixture("entry-taken");
  f.host.edit(historyEntryFile({ skill: SKILL, item: ITEM }), "## Another entry\n");
  const result = await run(f, (files) => files.install(changeOf(f.host.held(`${SKILL}/SKILL.md`))));
  expect(Result.isFailure(result) && result.failure.reason).toBe(`the history entry of ${ITEM} already exists`);
  expect(commits(f)).toEqual([]);
});

test("an item whose id can't name a file is refused before anything is committed", async () => {
  const f = fixture("item-name");
  const result = await run(f, (files) => files.install({ ...changeOf(f.host.held(`${SKILL}/SKILL.md`)), history: { item: "../SKILL", entry: "## E" } }));
  expect(Result.isFailure(result) && result.failure.reason).toBe("../SKILL is no feedback item name");
  expect(commits(f)).toEqual([]);
});

test("a folder without a SKILL.md is no skill to read or install", async () => {
  const f = fixture("unsynced");
  f.host.edit("notes/history.md", "# Notes\n");
  const read = await run(f, (files) => files.skillText("notes"));
  expect(Result.isFailure(read) && read.failure.reason).toBe("there is no synced skill notes");
  const texts = await run(f, (files) => files.texts());
  expect(Result.isSuccess(texts) && texts.success.map((t) => t.skill)).toEqual([SKILL, "autonomous-skill-refinement"]);
});

test("one hash of the skills' text, which changes with any skill's text and with no other file", async () => {
  const f = fixture("hash");
  const sha = () => run(f, (files) => files.textSha());
  const before = await sha();
  f.host.edit("autonomous-skill-refinement/history.md", "not read");
  expect(await sha()).toEqual(before);
  f.host.edit("autonomous-skill-refinement/SKILL.md", `${f.host.held("autonomous-skill-refinement/SKILL.md")}- a rule\n`);
  expect(await sha()).not.toEqual(before);
});

/** Skills beyond the harness's: one to edit with examples to rewrite and remove, and one to delete. */
const withMoreSkills = (name: string) => {
  const f = fixture(name);
  f.host.edit("primary/SKILL.md", "original rule");
  f.host.edit("primary/examples/edit.md", "original");
  f.host.edit("primary/examples/remove.md", "obsolete");
  f.host.edit("old/SKILL.md", "old");
  f.host.edit("old/history.md", "original quote");
  f.host.edit("old/history/entry.md", "an earlier entry of old");
  f.host.edit("old/examples/nested/old.md", "nested");
  return f;
};

const change: Parameters<ISkillFiles["install"]>[0] = {
  primary: "primary",
  edited: [{ skill: "primary", onText: "original rule", newText: "shorter" }],
  created: [{ skill: "new", text: "new home" }],
  deleted: [{ skill: "old", onText: "old" }],
  history: { item: ITEM, entry: "## Moved" },
  maybeExample: Option.some({ name: "own.md", text: "own" }),
  maybeEvalCase: Option.some({ file: "case-12.json", json: '{"id":"different-id"}' }),
  examples: [
    { skill: "primary", name: "edit.md", text: Option.some("edited"), basis: ExampleBasis.Unchecked() },
    { skill: "primary", name: "remove.md", text: Option.none(), basis: ExampleBasis.Unchecked() },
    { skill: "new", name: "new.md", text: Option.some("created"), basis: ExampleBasis.Unchecked() },
  ],
};

test("an install whose answer was lost landed whole, and installing it again commits nothing and gives its record", async () => {
  const f = withMoreSkills("lost-answer");
  f.host.loseNextCommitAnswer();
  const first = await run(f, (files) => files.install(change));
  expect(Result.isFailure(first) && first.failure).toMatchObject({ _tag: "SkillFilesUnavailable", reason: expect.stringContaining("could not be committed") });
  const retry = await run(f, (files) => files.install(change));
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
    historyEntryFile({ skill: "primary", item: ITEM }),
    "primary/examples/own.md",
    `${CASES}case-12.json`,
    "primary/examples/edit.md",
    "primary/examples/remove.md",
    "new/examples/new.md",
  ]);
  expect(commits(f)).toEqual(["commitSource Install a change to primary"]);
  // The entry is its own file, and the deleted skill's history, its history.md and its own entries alike, is the primary skill's.
  expect(f.host.held(historyEntryFile({ skill: "primary", item: ITEM }))).toBe("## Moved\n");
  expect(f.host.held("primary/history/old/history.md")).toBe("original quote");
  expect(f.host.held("primary/history/old/entry.md")).toBe("an earlier entry of old");
  expect(f.host.holds("primary/history.md")).toBe(false);
  for (const gone of ["primary/examples/remove.md", "old/examples/nested/old.md", "old/history.md", "old/history/entry.md", "old/SKILL.md"])
    expect(f.host.holds(gone)).toBe(false);
  const read = await run(f, function* (files) {
    return {
      texts: yield* files.texts(),
      sha: yield* files.textSha(),
      names: yield* files.exampleNames("primary"),
      example: yield* files.exampleText({ skill: "primary", name: "edit.md" }),
    };
  });
  const texts = [
    { skill: SKILL, text: f.host.held(`${SKILL}/SKILL.md`) },
    { skill: "autonomous-skill-refinement", text: f.host.held("autonomous-skill-refinement/SKILL.md") },
    { skill: "new", text: "new home" },
    { skill: "primary", text: "shorter" },
  ];
  expect(Result.isSuccess(read) && read.success).toEqual({
    texts: texts.map((s) => ({ ...s, sha: shaOf(s.text) })),
    sha: skillsTextShaOf(texts),
    names: ["edit.md", "own.md"],
    example: "edited",
  });
});

test.each([
  { what: "a stale deletion", override: { deleted: [{ skill: "old", onText: "stale" }] }, why: "skill old changed while the change was being made on it" },
  { what: "a protected deletion", override: { deleted: [{ skill: SKILL, onText: "cases" }] }, why: `no change may delete ${SKILL}` },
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
  { what: "a reserved case name", override: { maybeEvalCase: Option.some({ file: "case-03.json", json: "{}" }) }, why: "A/B case case-03.json is retired" },
  { what: "an occupied skill", override: { created: [{ skill: SKILL, text: "replacement" }], examples: [] }, why: `skill ${SKILL} already exists` },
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
])("refuses $what before committing anything", async ({ what, override, why }) => {
  const f = withMoreSkills(`refuses-${what.replaceAll(/[^a-z]+/g, "-")}`);
  f.host.edit(`${SKILL}/evals/retired/case-03.json`, "{}");
  f.host.edit("taken/history.md", "theirs");
  const result = await run(f, (files) => files.install({ ...change, ...override }));
  expect(Result.isFailure(result) && result.failure.reason).toBe(why);
  expect(commits(f)).toEqual([]);
});

const LISTED = { ...change, created: [], examples: [] };

test("a deleted skill's history that would take the commit over the cap refuses the install whole, naming the size", async () => {
  const f = withMoreSkills("carried-too-large");
  f.host.edit("old/history.md", "q".repeat(160_000));
  const result = await run(f, (files) => files.install(change));
  expect(Result.isFailure(result) && result.failure.reason).toMatch(
    /^the commit's arguments are \d+ bytes, over the 200000 the organization takes in one resource call$/,
  );
  expect(commits(f)).toEqual([]);
  expect(f.host.holds("old/SKILL.md")).toBe(true);
});

test("a skill to delete that another machine already deleted stops the install before any commit", async () => {
  const f = withMoreSkills("deleted-elsewhere");
  for (const file of ["old/SKILL.md", "old/history.md", "old/history/entry.md", "old/examples/nested/old.md"]) f.host.remove(file);
  const result = await run(f, (files) => files.install(LISTED));
  expect(Result.isFailure(result) && result.failure).toMatchObject({ _tag: "SkillChangedError", skill: "old" });
  expect(commits(f)).toEqual([]);
});

test("a skill to delete whose other file changed meanwhile keeps every file", async () => {
  const f = withMoreSkills("deleted-changed");
  f.host.beforeNextCommit(() => f.host.edit("old/examples/nested/old.md", "a newer example"));
  const result = await run(f, (files) => files.install(LISTED));
  expect(Result.isFailure(result) && result.failure).toMatchObject({ _tag: "SkillChangedError" });
  expect(f.host.held("old/examples/nested/old.md")).toBe("a newer example");
  expect(f.host.holds("old/history.md")).toBe(true);
  expect(f.host.held("primary/SKILL.md")).toBe("original rule");
});

test("a concurrent history append and example edit are both kept: the install writes none of its files", async () => {
  const f = withMoreSkills("concurrent");
  const install = {
    ...change,
    created: [],
    deleted: [],
    edited: [],
    examples: change.examples.slice(0, 1),
    maybeExample: Option.none(),
    maybeEvalCase: Option.none(),
  };
  f.host.beforeNextCommit(() => {
    f.host.edit("primary/history.md", "another entry");
    f.host.edit("primary/examples/edit.md", "newer");
  });
  const result = await run(f, (files) => files.install(install));
  expect(Result.isFailure(result) && result.failure._tag).toBe("SkillChangedError");
  expect(f.host.held("primary/history.md")).toBe("another entry");
  expect(f.host.held("primary/examples/edit.md")).toBe("newer");
});

test("an install is confirmed only while the head still holds its text, and the line names the commit", async () => {
  const f = withMoreSkills("confirmed");
  const confirm = (text: string) => run(f, (files) => files.confirmSynced({ skill: "primary", afterSha: shaOf(text) }));
  expect(await confirm("original rule")).toMatchObject({ success: `primary: 3 files, holding the installed text at commit ${f.host.head()}` });
  expect(await confirm("the installed text")).toMatchObject({ failure: { _tag: "SkillChangedError", skill: "primary" } });
});

const file = "case-32.json";
const active = CASES + file;
const archive = `${SKILL}/evals/retired/${file}`;
const record = { id: "another-id", extra: { quote: "kept" } };
const section = { skill: "primary", label: "primary § Heading", by: "Classify", confidence: 0.95 } as const;
const retired = { by: "item-a", at: "2026-12-23T00:00:00Z", quote: "merge", contradicts: 1, duplicateOf: "other" };

test("retirement finds the id, keeps unmodelled fields, moves the case in one commit and is the same again after a lost answer", async () => {
  const f = withMoreSkills("retire");
  f.host.edit(active, JSON.stringify(record));
  expect(Result.isSuccess(await run(f, (files) => files.recordCaseSection({ file, section })))).toBe(true);
  expect(JSON.parse(f.host.held(active))).toEqual({ ...record, section });
  f.host.loseNextCommitAnswer();
  expect(Result.isFailure(await run(f, (files) => files.retireCase({ id: record.id, retired })))).toBe(true);
  expect(f.host.holds(active)).toBe(false);
  expect(JSON.parse(f.host.held(archive))).toEqual({ ...record, section, retired });
  const retry = await run(f, (files) => files.retireCase({ id: record.id, retired: { ...retired, at: "2026-12-24T00:00:00Z" } }));
  expect(Result.isSuccess(retry) && retry.success).toBe(file);
  expect(JSON.parse(f.host.held(archive))).toEqual({ ...record, section, retired });
  expect(commits(f)).toEqual([`commitSource Record the section of A/B case ${file}`, `commitSource Retire A/B case ${file}`]);
  const result = await run(f, function* (files) {
    return { names: yield* files.caseNames(), cases: (yield* files.cases()).map((c) => c.name) };
  });
  expect(Result.isSuccess(result) && result.success.names).toContain(file);
  expect(Result.isSuccess(result) && result.success.cases).not.toContain(file);
});

test("a case whose archive holds a different retired case is refused, and both stay", async () => {
  const f = withMoreSkills("retire-taken");
  f.host.edit(active, JSON.stringify(record));
  f.host.edit(archive, JSON.stringify({ id: "someone-else", retired }));
  const result = await run(f, (files) => files.retireCase({ id: record.id, retired }));
  expect(Result.isFailure(result) && result.failure.reason).toBe(`a different retired case already holds ${file}`);
  expect(f.host.holds(active)).toBe(true);
  expect(commits(f)).toEqual([]);
});

test("a case file is written back with its id and its retirement first, then every other key where it was", async () => {
  const f = withMoreSkills("case-order");
  const earlier = { at: "2026-01-01T00:00:00Z", note: "kept" };
  f.host.edit(active, JSON.stringify({ zeta: 1, retired: earlier, id: "another-id", alpha: [true] }));
  expect(Result.isSuccess(await run(f, (files) => files.recordCaseSection({ file, section })))).toBe(true);
  expect(f.host.held(active)).toBe(fileJson({ id: "another-id", retired: earlier, zeta: 1, alpha: [true], section }));
});

test("a case file with a retirement that names no time is refused, as is a name outside the cases' folder", async () => {
  const f = withMoreSkills("case-refused");
  f.host.edit(active, JSON.stringify({ ...record, retired: {} }));
  f.host.edit(`${CASES}nested/case-01.json`, JSON.stringify(record));
  const refused = async (name: string) => Result.isFailure(await run(f, (files) => files.recordCaseSection({ file: name, section })));
  expect(await refused(file)).toBe(true);
  expect(await refused("nested/case-01.json")).toBe(true);
  expect(commits(f)).toEqual([]);
});

test("another machine's case edit cannot be replaced by recording a section or retiring an older version", async () => {
  const f = withMoreSkills("case-race");
  f.host.edit(active, JSON.stringify(record));
  f.host.beforeNextCommit(() => f.host.edit(active, JSON.stringify({ ...record, v: 2 })));
  const recorded = await run(f, (files) => files.recordCaseSection({ file, section }));
  expect(Result.isFailure(recorded) && recorded.failure).toMatchObject({
    _tag: "SkillFilesError",
    reason: `case ${file} changed while its section was recorded`,
  });
  expect(JSON.parse(f.host.held(active))).toEqual({ ...record, v: 2 });
  f.host.beforeNextCommit(() => f.host.edit(active, JSON.stringify({ ...record, v: 3 })));
  const retiring = await run(f, (files) => files.retireCase({ id: record.id, retired }));
  expect(Result.isFailure(retiring) && retiring.failure).toMatchObject({ _tag: "SkillFilesError", reason: `case ${file} changed while it was being retired` });
  expect(JSON.parse(f.host.held(active))).toEqual({ ...record, v: 3 });
  expect(f.host.holds(archive)).toBe(false);
});

test("a commit to another file between a run's read and its section's commit stays, and the section lands on top of it", async () => {
  const f = withMoreSkills("case-unrelated");
  f.host.edit(active, JSON.stringify(record));
  f.host.beforeNextCommit(() => f.host.edit("primary/examples/edit.md", "another machine's edit"));
  expect(Result.isSuccess(await run(f, (files) => files.recordCaseSection({ file, section })))).toBe(true);
  expect(JSON.parse(f.host.held(active))).toEqual({ ...record, section });
  expect(f.host.held("primary/examples/edit.md")).toBe("another machine's edit");
  // The first was sent on the commit the run read, and the host answered it with a conflict.
  expect(commits(f)).toEqual([`commitSource Record the section of A/B case ${file}`, `commitSource Record the section of A/B case ${file}`]);
});

test("a commit to another file between a run's read and its retirement stays, and the case moves on top of it", async () => {
  const f = withMoreSkills("retire-unrelated");
  f.host.edit(active, JSON.stringify(record));
  f.host.beforeNextCommit(() => f.host.edit("primary/examples/edit.md", "another machine's edit"));
  const result = await run(f, (files) => files.retireCase({ id: record.id, retired }));
  expect(Result.isSuccess(result) && result.success).toBe(file);
  expect(f.host.holds(active)).toBe(false);
  expect(JSON.parse(f.host.held(archive))).toEqual({ ...record, retired });
  expect(f.host.held("primary/examples/edit.md")).toBe("another machine's edit");
});

test("a branch that moves before each of three tries leaves the section unwritten, as an outside failure", async () => {
  const f = withMoreSkills("case-busy");
  f.host.edit(active, JSON.stringify(record));
  let edits = 0;
  f.host.beforeEveryCommit(() => {
    edits += 1;
    f.host.edit("primary/examples/edit.md", `edit ${edits}`);
  });
  const result = await run(f, (files) => files.recordCaseSection({ file, section }));
  expect(Result.isFailure(result) && result.failure).toMatchObject({
    _tag: "SkillFilesUnavailable",
    reason: `Record the section of A/B case ${file} could not be committed: the default branch moved on each of 3 tries`,
  });
  expect(JSON.parse(f.host.held(active))).toEqual(record);
  expect(commits(f)).toHaveLength(3);
});

test("a call the organization refuses fails with the organization's words, as an outside failure", async () => {
  const f = fixture("refused-call");
  f.host.refuseEveryCall("outside this resource binding");
  const result = await run(f, (files) => files.texts());
  expect(Result.isFailure(result) && result.failure).toMatchObject({
    _tag: "SkillFilesUnavailable",
    reason: expect.stringContaining("outside this resource binding"),
  });
});

test.each([
  { name: "refuses it", failure: "refused" as const, why: "HTTP 403" },
  { name: "can't be reached", failure: "unreachable" as const, why: "TransportError" },
])("a tree whose download $name is an outside failure that names no archive address", async ({ failure, why }) => {
  const f = fixture(`download-${failure}`);
  f.host.failDownloads(failure);
  const result = await run(f, (files) => files.texts());
  const reason = Result.isFailure(result) ? result.failure.reason : "";
  expect(Result.isFailure(result) && result.failure._tag).toBe("SkillFilesUnavailable");
  expect(reason).toContain(why);
  for (const address of ["codeload.test", "token="]) expect(reason).not.toContain(address);
});
