/**
 * Install through skill-sync's service: the change lands in the service, only on the text it was built on, with no skills
 * folder written, and every check Install makes still applies.
 */
import { afterAll, expect, test } from "bun:test";
import { Array, Effect, Option, Result } from "effect";
import fs from "node:fs";
import path from "node:path";
import { fakeSkillSyncService } from "../testing/fake-skill-sync-service";
import { BETTER, Ended, machineCache, machineCacheFolder, RULE, RUN, runItem, setUp } from "../testing/harness";
import { SkillSyncServiceFilesLive, type SkillSyncServiceRequest } from "./skill-sync-service";
import { type ISkillFiles, shaOf, SkillFiles } from "./skill-text";

const root = path.join(import.meta.dir, "../../.synctest", `skill-sync-service-${Date.now().toString(36)}`);
afterAll(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

const SERVICE = { maybeSynced: Option.none(), pageSize: 500 };
/**
 * A skills folder, and the service holding its files; the folder is never written after this. `asked` is every request's
 * path and query; `nextRun` reads the service afresh, with what earlier runs kept in the same machine's cache.
 */
const serviceOf = (
  name: string,
  { maybeSynced, pageSize }: { readonly maybeSynced: Option.Option<ReadonlyArray<string>>; readonly pageSize: number } = SERVICE,
) => {
  const { skillsRoot, skillFile } = setUp(root, name);
  const service = fakeSkillSyncService(skillsRoot, { maybeSynced, pageSize });
  const folderBefore = fs.readFileSync(skillFile, "utf8");
  const asked: Array<string> = [];
  const request: SkillSyncServiceRequest = (at, init) => {
    asked.push(at);
    return service.request(at, init);
  };
  const nextRun = () => SkillSyncServiceFilesLive({ request, cache: machineCache(skillsRoot) });
  return { skillsRoot, skillFile, service, folderBefore, asked, nextRun, layer: nextRun() };
};

const CASES = "agentic-collaboration/evals/cases/";
const indexReads = (asked: ReadonlyArray<string>) => asked.filter((at) => at.startsWith("/files?"));
const downloads = (asked: ReadonlyArray<string>) => asked.filter((at) => at.startsWith("/content/"));
const readAll = (files: ISkillFiles) =>
  Effect.gen(function* () {
    return {
      names: yield* files.caseNames(),
      cases: yield* files.cases(),
      texts: yield* files.texts(),
      examples: yield* files.exampleNames("agentic-collaboration"),
    };
  });

const withFiles = <A, E>(layer: ReturnType<typeof SkillSyncServiceFilesLive>, body: (files: ISkillFiles) => Effect.Effect<A, E>) =>
  Effect.runPromise(Effect.result(Effect.provide(Effect.flatMap(SkillFiles, body), layer)));

const changeOf = (text: string): Parameters<ISkillFiles["install"]>[0] => ({
  primary: "agentic-collaboration",
  edited: [{ skill: "agentic-collaboration", onSha: shaOf(text), newText: text.replace(RULE, BETTER) }],
  created: [],
  deleted: [],
  examples: [],
  history: "## The same entry",
  maybeExample: Option.some({ name: "x.md", text: "x" }),
  maybeEvalCase: Option.some({ file: "case-09.json", json: "{}" }),
});

test("one item is classified, drafted, A/B tested, judged and installed through the service, and no skills folder is written", async () => {
  const { skillsRoot, skillFile, service, folderBefore, layer } = serviceOf("end-to-end", { ...SERVICE, pageSize: 3 });
  const done = await runItem({ ...RUN, skillsRoot, maybeSkillFiles: Option.some(layer) });
  expect(done.result).toEqual(Ended({ end: "installed" }));
  expect(service.held("agentic-collaboration/SKILL.md")).toContain(BETTER);
  expect(service.held("agentic-collaboration/history.md")).toContain('"reply first"');
  expect(service.holds("agentic-collaboration/examples/tool-call-before-reply.md")).toBe(true);
  expect(service.holds("agentic-collaboration/evals/cases/case-03.json")).toBe(true);
  expect(done.fields["installed"]).toMatchObject({ syncListLine: expect.stringMatching(/^agentic-collaboration: /) });
  expect(fs.readFileSync(skillFile, "utf8")).toBe(folderBefore);
  for (const name of ["case-01.json", "case-02.json", "good-01.json"]) {
    const file = "agentic-collaboration/evals/cases/" + name;
    expect(JSON.parse(service.held(file))).toMatchObject({ section: { by: "Choose examples", label: "agentic-collaboration § 2. Replies" } });
    expect(JSON.parse(fs.readFileSync(path.join(skillsRoot, file), "utf8"))).not.toHaveProperty("section");
  }
  expect(service.requests.filter((r) => r.startsWith("PUT"))).toHaveLength(7);
});

test("a skill edited after Draft read it gets the winner rebased onto the new text, keeping the other edit", async () => {
  const { skillsRoot, service, layer } = serviceOf("rebased");
  const done = await runItem({
    ...RUN,
    skillsRoot,
    maybeSkillFiles: Option.some(layer),
    before: (step) => {
      if (step === "install") service.edit("agentic-collaboration/SKILL.md", `${service.held("agentic-collaboration/SKILL.md")}\n- Another machine's rule.\n`);
    },
  });
  expect(done.result).toEqual(Ended({ end: "installed" }));
  expect(done.fields["installed"]).toMatchObject({ rebased: true });
  expect(service.held("agentic-collaboration/SKILL.md")).toContain(BETTER);
  expect(service.held("agentic-collaboration/SKILL.md")).toContain("Another machine's rule.");
});

test("a write on text that is no longer the one named lands nothing and says the skill changed", async () => {
  const { service, layer } = serviceOf("changed");
  const text = service.held("agentic-collaboration/SKILL.md");
  service.edit("agentic-collaboration/SKILL.md", `${text}\n- edited elsewhere\n`);
  const result = await withFiles(layer, (files) => Effect.gen(() => files.install(changeOf(text))));
  expect(Result.isFailure(result) && result.failure._tag).toBe("SkillChangedError");
  expect(service.held("agentic-collaboration/SKILL.md")).toContain("edited elsewhere");
  expect(service.holds("agentic-collaboration/examples/x.md")).toBe(false);
});

test("an edit landing between Install's read and its write is never overwritten", async () => {
  const { service, layer } = serviceOf("raced");
  const text = service.held("agentic-collaboration/SKILL.md");
  // Another machine pushes an edit it made a minute ago: by edit time alone, the install would win.
  service.beforeNextWrite(() => service.edit("agentic-collaboration/SKILL.md", `${text}\n- landed in between\n`, Date.now() - 60_000));
  const result = await withFiles(layer, (files) => Effect.gen(() => files.install(changeOf(text))));
  expect(Result.isFailure(result) && result.failure._tag).toBe("SkillChangedError");
  expect(service.held("agentic-collaboration/SKILL.md")).toContain("landed in between");
  expect(service.held("agentic-collaboration/SKILL.md")).not.toContain(BETTER);
});

test("an example that already holds other content is refused before the skill is written", async () => {
  const { service, layer } = serviceOf("example-taken");
  const text = service.held("agentic-collaboration/SKILL.md");
  service.edit("agentic-collaboration/examples/x.md", "someone else's example");
  const result = await withFiles(layer, (files) => Effect.gen(() => files.install(changeOf(text))));
  expect(Result.isFailure(result) && result.failure.reason).toContain("example x.md already exists");
  expect(service.held("agentic-collaboration/SKILL.md")).toBe(text);
});

test("installing the same change again after the skill was written adds no second history entry", async () => {
  const { service, layer } = serviceOf("again");
  const text = service.held("agentic-collaboration/SKILL.md");
  const change = changeOf(text);
  const first = await withFiles(layer, (files) => Effect.gen(() => files.install(change)));
  const again = await withFiles(layer, (files) => Effect.gen(() => files.install(change)));
  expect(again).toEqual(first);
  expect(Result.isSuccess(again)).toBe(true);
  expect(service.held("agentic-collaboration/history.md").split("## The same entry").length).toBe(2);
});

test("a skill not on the synced list is none to read or install", async () => {
  const { layer } = serviceOf("unsynced", { ...SERVICE, maybeSynced: Option.some(["autonomous-skill-refinement"]) });
  const result = await withFiles(layer, (files) => Effect.gen(() => files.skillText("agentic-collaboration")));
  expect(Result.isFailure(result) && result.failure.reason).toBe("there is no synced skill agentic-collaboration");
});

test("the case files and examples are read from the service's index, every page of it", async () => {
  const { layer } = serviceOf("listing", { ...SERVICE, pageSize: 2 });
  const result = await withFiles(layer, (files) =>
    Effect.gen(function* () {
      return { cases: (yield* files.cases()).map((c) => c.name), sections: (yield* files.sections()).map((s) => s.skill) };
    }),
  );
  expect(Result.isSuccess(result) && result.success.cases).toEqual(["case-01.json", "case-02.json", "good-01.json"]);
  expect(Result.isSuccess(result) && [...new Set(result.success.sections)]).toEqual(["agentic-collaboration", "autonomous-skill-refinement"]);
});

test("a second index read asks only for the changes after its cursor and gives what a read from the start gives, deletions included", async () => {
  const { service, asked, layer, nextRun } = serviceOf("cursor", { ...SERVICE, pageSize: 2 });
  const first = await withFiles(layer, readAll);
  expect(Result.isSuccess(first)).toBe(true);
  const cursor = Option.getOrThrow(Array.last(indexReads(asked)));
  expect(cursor).not.toBe("/files?since=0");
  const atUnchanged = asked.length;
  expect(await withFiles(layer, readAll)).toEqual(first);
  // caseNames, cases, texts and exampleNames each read the index once.
  expect(indexReads(asked.slice(atUnchanged))).toEqual([cursor, cursor, cursor, cursor]);

  service.edit(`${CASES}case-02.json`, JSON.stringify({ id: "case-02", changed: true }));
  service.edit(`${CASES}case-05.json`, JSON.stringify({ id: "case-05" }));
  service.edit("agentic-collaboration/examples/added.md", "added");
  service.remove(`${CASES}case-01.json`);
  const atChanged = asked.length;
  const changed = await withFiles(layer, readAll);
  const inNextRun = await withFiles(nextRun(), readAll);
  const fromStart = await withFiles(
    SkillSyncServiceFilesLive({
      request: service.request,
      cache: {
        *read() {
          return Option.none();
        },
        *write() {},
      },
    }),
    readAll,
  );
  expect(Array.head(indexReads(asked.slice(atChanged)))).toEqual(Option.some(cursor));
  expect(indexReads(asked.slice(atChanged))).not.toContain("/files?since=0");
  expect(changed).toEqual(fromStart);
  expect(inNextRun).toEqual(fromStart);
  expect(Result.isSuccess(fromStart) && fromStart.success.names).toEqual(["case-02.json", "case-05.json", "good-01.json"]);
  expect(Result.isSuccess(fromStart) && fromStart.success.examples).toEqual(["added.md"]);
});

test("on production's figures, cases() asks 463 requests on a machine that kept nothing and 1 after, in the run and the next; a changed case is downloaded alone", async () => {
  const { service, asked, layer, nextRun } = serviceOf("production");
  // As the service held them in December 2026: 1,639 index rows, 1,288 of them live, 458 of those A/B cases.
  for (let n = 0; n < 455; n++) service.edit(`${CASES}case-${1000 + n}.json`, JSON.stringify({ id: `case-${1000 + n}` }));
  for (let n = 0; n < 827; n++) service.edit(`agentic-collaboration/examples/example-${n}.md`, `example ${n}`);
  for (let n = 0; n < 351; n++) {
    service.edit(`agentic-collaboration/examples/gone-${n}.md`, `gone ${n}`);
    service.remove(`agentic-collaboration/examples/gone-${n}.md`);
  }
  const cost = async (files: typeof layer) => {
    const from = asked.length;
    const result = await withFiles(files, (f) => Effect.gen(() => f.cases()));
    expect(Result.isSuccess(result) && result.success).toHaveLength(458);
    return { requests: asked.length - from, indexReads: indexReads(asked.slice(from)).length, downloads: downloads(asked.slice(from)).length };
  };
  expect(await cost(layer)).toEqual({ requests: 463, indexReads: 5, downloads: 458 });
  expect(await cost(layer)).toEqual({ requests: 1, indexReads: 1, downloads: 0 });
  expect(await cost(nextRun())).toEqual({ requests: 1, indexReads: 1, downloads: 0 });

  const edited = JSON.stringify({ id: "case-1000", changed: true });
  service.edit(`${CASES}case-1000.json`, edited);
  const from = asked.length;
  expect(await cost(nextRun())).toEqual({ requests: 3, indexReads: 2, downloads: 1 });
  expect(downloads(asked.slice(from))).toEqual([`/content/${shaOf(edited)}`]);
});

test("a kept copy that is gone or no longer hashes to its content is downloaded again, never served, and an unreadable kept index is read from the start", async () => {
  const { service, asked, layer, nextRun, skillsRoot } = serviceOf("corrupt");
  const first = await withFiles(layer, (files) => Effect.gen(() => files.cases()));
  expect(Result.isSuccess(first)).toBe(true);
  const keptFiles = fs.readdirSync(machineCacheFolder(skillsRoot), { recursive: true, withFileTypes: true }).filter((e) => e.isFile());
  const kept = (name: string) => {
    const { parentPath } = Option.getOrThrow(Array.findFirst(keptFiles, (e) => e.name === name));
    return path.join(parentPath, name);
  };
  const keptCase = (file: string) => kept(shaOf(service.held(CASES + file)));
  fs.writeFileSync(keptCase("case-01.json"), "corrupted");
  fs.rmSync(keptCase("case-02.json"));
  fs.writeFileSync(kept("index.json"), '{"cursor":6,"files":{"agentic-coll');

  const from = asked.length;
  expect(await withFiles(nextRun(), (files) => Effect.gen(() => files.cases()))).toEqual(first);
  expect(Array.head(indexReads(asked.slice(from)))).toEqual(Option.some("/files?since=0"));
  expect(downloads(asked.slice(from)).sort()).toEqual(["case-01.json", "case-02.json"].map((file) => `/content/${shaOf(service.held(CASES + file))}`).sort());
  expect(fs.readFileSync(keptCase("case-01.json"), "utf8")).toBe(service.held(CASES + "case-01.json"));
  expect(fs.readFileSync(keptCase("case-02.json"), "utf8")).toBe(service.held(CASES + "case-02.json"));
});
