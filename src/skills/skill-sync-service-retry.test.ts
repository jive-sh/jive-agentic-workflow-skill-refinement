import { afterAll, expect, test } from "bun:test"
import { Effect, Result } from "effect"
import fs from "node:fs"
import path from "node:path"
import type { IMachineCache } from "../env"
import { folderCache } from "../managed-worker"
import { fakeSkillSyncService } from "../testing/fake-skill-sync-service"
import { SkillSyncServiceFilesLive, type SkillSyncServiceRequest } from "./skill-sync-service"
import { type ISkillFiles, shaOf, SkillFiles, skillsTextShaOf } from "./skill-text"

const root = path.join(import.meta.dir, "../../.synctest", `service-retry-${Date.now().toString(36)}`)
// Outside `root`, which every fixture's service reads its files from.
const caches = `${root}-caches`
fs.mkdirSync(root, { recursive: true })
afterAll(() => {
  fs.rmSync(root, { recursive: true, force: true })
  fs.rmSync(caches, { recursive: true, force: true })
})

let fixtures = 0
/** A new service, and the cache of a machine that reads only from it. */
const fixture = () => {
  const service = fakeSkillSyncService({ skillsRoot: root, synced: ["primary", "old", "agentic-collaboration"], pageSize: 2 })
  service.edit("primary/SKILL.md", "original rule")
  service.edit("primary/examples/edit.md", "original")
  service.edit("primary/examples/remove.md", "obsolete")
  service.edit("old/SKILL.md", "old")
  service.edit("old/history.md", "original quote")
  service.edit("old/examples/nested/old.md", "nested")
  service.edit("agentic-collaboration/SKILL.md", "cases")
  return { ...service, cache: folderCache(path.join(caches, String(++fixtures))) }
}

/** One run: a fresh reader of the service, with what earlier runs on the same machine kept in `cache`. */
const run = <A, E>(input: { readonly request: SkillSyncServiceRequest; readonly cache: IMachineCache }, body: (files: ISkillFiles) => Effect.fn.Return<A, E>) =>
  Effect.runPromise(Effect.result(Effect.provide(Effect.gen(function* () { return yield* body(yield* SkillFiles) }), SkillSyncServiceFilesLive(input))))

const change: Parameters<ISkillFiles["install"]>[0] = {
  primary: "primary",
  edited: [{ skill: "primary", onSha: shaOf("original rule"), newText: "shorter" }],
  created: [{ skill: "new", text: "new home" }],
  deleted: [{ skill: "old", onSha: shaOf("old") }],
  history: "## Moved",
  example: { name: "own.md", text: "own" },
  evalCase: { file: "case-12.json", json: '{"id":"different-id"}' },
  examples: [
    { skill: "primary", name: "edit.md", text: "edited" },
    { skill: "primary", name: "remove.md", text: null },
    { skill: "new", name: "new.md", text: "created" },
  ],
}

const writes = [
  "new/SKILL.md", "/skills/new", "primary/SKILL.md", "primary/history.md", "primary/examples/own.md",
  "agentic-collaboration/evals/cases/case-12.json", "primary/examples/edit.md", "primary/examples/remove.md",
  "new/examples/new.md", "old/history.md", "old/examples/nested/old.md", "old/SKILL.md",
]

test.each(writes.map((file) => ({ file })))("a lost response after writing $file leaves the install safe to replay", async ({ file }) => {
  const service = fixture()
  const written: string[] = []
  let lost = false
  const request: SkillSyncServiceRequest = async (at, init) => {
    const response = await service.request(at, init)
    if (init?.method !== "PUT" || !response.ok) return response
    const target = at === "/files" ? JSON.parse(String(init.body)).path : at
    written.push(target)
    if (target === file && !lost) {
      lost = true
      return new Response("lost", { status: 503 })
    }
    return response
  }
  const install = () => run({ request, cache: service.cache }, (files) => files.install(change))
  const first = await install()
  expect(Result.isFailure(first) && first.failure.reason).toContain("503")
  if (file === "new/SKILL.md" || file === "/skills/new") expect(service.text("primary/SKILL.md")).toBe("original rule")
  const retry = await install()
  expect(Result.isSuccess(retry) && retry.success.skills).toEqual([
    { skill: "primary", beforeSha: shaOf("original rule"), afterSha: shaOf("shorter"), wordsBefore: 2, wordsAfter: 1, created: false },
    { skill: "new", beforeSha: null, afterSha: shaOf("new home"), wordsBefore: 0, wordsAfter: 2, created: true },
    { skill: "old", beforeSha: shaOf("old"), afterSha: null, wordsBefore: 1, wordsAfter: 0, created: false },
  ])
  expect(Result.isSuccess(retry) && retry.success.files).toEqual([
    "primary/SKILL.md", "new/SKILL.md", "old", "primary/history.md", "primary/examples/own.md",
    "agentic-collaboration/evals/cases/case-12.json", "primary/examples/edit.md", "primary/examples/remove.md", "new/examples/new.md",
  ])
  expect(written).toEqual(writes)
  expect(service.text("primary/history.md")).toBe("\n## Moved\n\n## History of the deleted skill old\n\noriginal quote\n")
  expect(service.text("primary/examples/remove.md")).toBeUndefined()
  expect(service.text("old/examples/nested/old.md")).toBeUndefined()
  expect(service.text("old/history.md")).toBeUndefined()
  expect(service.text("old/SKILL.md")).toBeUndefined()
  const read = await run({ request, cache: service.cache }, function* (files) {
    return {
      texts: yield* files.texts(), sha: yield* files.textSha(), names: yield* files.exampleNames("primary"),
      example: yield* files.exampleText({ skill: "primary", name: "edit.md" }), synced: yield* files.syncedUp(),
    }
  })
  const texts = [{ skill: "agentic-collaboration", text: "cases" }, { skill: "new", text: "new home" }, { skill: "primary", text: "shorter" }]
  expect(Result.isSuccess(read) && read.success).toEqual({
    texts: texts.map((s) => ({ ...s, sha: shaOf(s.text) })), sha: skillsTextShaOf(texts), names: ["edit.md", "own.md"], example: "edited", synced: true,
  })
})

test.each([
  { what: "a stale deletion", override: { deleted: [{ skill: "old", onSha: shaOf("stale") }] } },
  { what: "a protected deletion", override: { deleted: [{ skill: "agentic-collaboration", onSha: shaOf("cases") }] } },
  { what: "an unlisted example", override: { examples: [{ skill: "other", name: "a.md", text: "x" }] } },
  { what: "a reserved case name", override: { evalCase: { file: "case-03.json", json: "{}" } } },
  { what: "an occupied skill", override: { created: [{ skill: "agentic-collaboration", text: "replacement" }] } },
  { what: "a path outside examples", override: { example: { name: "../SKILL.md", text: "danger" } } },
])("refuses $what before writing any file", async ({ override }) => {
  const service = fixture()
  service.edit("agentic-collaboration/evals/retired/case-03.json", "{}")
  const result = await run(service, (files) => files.install({ ...change, ...override }))
  expect(Result.isFailure(result)).toBe(true)
  expect(service.requests.filter((r) => r.startsWith("PUT"))).toEqual([])
})

test("a concurrent history append is kept, and a concurrent example edit is refused", async () => {
  const service = fixture()
  const install = { ...change, created: [], deleted: [], edited: [], examples: change.examples.slice(0, 1), example: undefined, evalCase: undefined }
  service.beforeNextWrite(() => {
    service.edit("primary/history.md", "another entry")
    service.edit("primary/examples/edit.md", "newer")
  })
  const result = await run(service, (files) => files.install(install))
  expect(Result.isFailure(result) && result.failure._tag).toBe("SkillChangedError")
  expect(service.text("primary/history.md")).toBe("another entry\n## Moved\n")
  expect(service.text("primary/examples/edit.md")).toBe("newer")
})

const file = "case-32.json"
const active = "agentic-collaboration/evals/cases/" + file
const archive = "agentic-collaboration/evals/retired/" + file
const record = { id: "another-id", extra: { quote: "kept" } }
const section = { skill: "primary", label: "primary § Heading", by: "Classify", confidence: 0.95 } as const
const retired = { by: "item-a", at: "2026-12-23T00:00:00Z", quote: "merge", contradicts: 1, duplicateOf: "other" }

test("retirement finds the id, keeps unmodelled fields and finishes after a failed delete", async () => {
  const service = fixture()
  service.edit(active, JSON.stringify(record))
  expect(Result.isSuccess(await run(service, (files) => files.recordCaseSection({ file, section })))).toBe(true)
  expect(JSON.parse(service.text(active)!)).toEqual({ ...record, section })
  const retire = () => run(service, (files) => files.retireCase({ id: record.id, retired }))
  service.beforeNextWrite(() => service.beforeNextWrite(() => { throw new Error("lost connection") }))
  expect(Result.isFailure(await retire())).toBe(true)
  expect(service.text(active)).toBeString()
  expect(JSON.parse(service.text(archive)!)).toEqual({ ...record, section, retired })
  const retry = await run(service, (files) => files.retireCase({ id: record.id, retired: { ...retired, at: "2026-12-24T00:00:00Z" } }))
  expect(Result.isSuccess(retry) && retry.success).toBe(file)
  expect(await retire()).toEqual(retry)
  expect(JSON.parse(service.text(archive)!)).toEqual({ ...record, section, retired })
  expect(service.text(active)).toBeUndefined()
  const result = await run(service, function* (files) { return { names: yield* files.caseNames(), cases: yield* files.cases() } })
  expect(Result.isSuccess(result) && result.success).toEqual({ names: [file], cases: [] })
})

test("another machine's case edit cannot be replaced by recording a section or retiring an older version", async () => {
  const service = fixture()
  service.edit(active, JSON.stringify(record))
  service.beforeNextWrite(() => service.edit(active, JSON.stringify({ ...record, v: 2 })))
  expect(Result.isFailure(await run(service, (files) => files.recordCaseSection({ file, section })))).toBe(true)
  expect(JSON.parse(service.text(active)!)).toEqual({ ...record, v: 2 })
  service.beforeNextWrite(() => service.edit(active, JSON.stringify({ ...record, v: 3 })))
  const retire = () => run(service, (files) => files.retireCase({ id: record.id, retired }))
  expect(Result.isFailure(await retire())).toBe(true)
  expect(Result.isFailure(await retire())).toBe(true)
  expect(JSON.parse(service.text(active)!)).toEqual({ ...record, v: 3 })
  expect(JSON.parse(service.text(archive)!)).toEqual({ ...record, v: 2, retired })
})

test("a retry with a second edited skill preserves a newer version of the first", async () => {
  const service = fixture()
  const install = {
    ...change, deleted: [], created: [], examples: [],
    edited: [...change.edited, { skill: "old", onSha: shaOf("old"), newText: "new text" }],
  }
  service.beforeNextWrite(() => service.beforeNextWrite(() => { throw new Error("lost connection") }))
  const retry = () => run(service, (files) => files.install(install))
  expect(Result.isFailure(await retry())).toBe(true)
  expect(service.text("primary/SKILL.md")).toBe("shorter")
  service.edit("primary/SKILL.md", "later edit")
  const failed = await retry()
  expect(Result.isFailure(failed) && failed.failure).toMatchObject({ _tag: "SkillChangedError", skill: "primary" })
  expect(service.text("primary/SKILL.md")).toBe("later edit")
  expect(service.text("old/SKILL.md")).toBe("old")
  expect(service.text("primary/history.md")).toBeUndefined()
})

test("a changed skill during registration stops the edits, and the new skill is reused on retry", async () => {
  const service = fixture()
  service.beforeNextWrite(() => service.edit("old/SKILL.md", "do not delete"))
  const retry = () => run(service, (files) => files.install(change))
  const failed = await retry()
  expect(Result.isFailure(failed) && failed.failure).toMatchObject({ _tag: "SkillChangedError", skill: "old" })
  expect(service.text("primary/SKILL.md")).toBe("original rule")
  expect(service.text("old/history.md")).toBe("original quote")
  service.edit("old/SKILL.md", "old")
  expect(Result.isSuccess(await retry())).toBe(true)
  expect(service.requests.filter((r) => r === "PUT /skills/new")).toHaveLength(1)
})
