/**
 * Install through skill-sync's service: the change lands in the service, only on the text it was built on, with no skills
 * folder written, and every check Install makes still applies.
 */
import { afterAll, expect, test } from "bun:test"
import { Effect, Result } from "effect"
import fs from "node:fs"
import path from "node:path"
import { fakeSkillSyncService } from "../testing/fake-skill-sync-service"
import { BETTER, fakeWrite, RULE, runItem, setUp } from "../testing/harness"
import { SkillSyncServiceFilesLive } from "./skill-sync-service"
import { type ISkillFiles, shaOf, SkillFiles } from "./skill-text"

const root = path.join(import.meta.dir, "../../.synctest", `skill-sync-service-${Date.now().toString(36)}`)
afterAll(() => { fs.rmSync(root, { recursive: true, force: true }) })

/** A skills folder, and the service holding its files; the folder is never written after this. */
const serviceOf = (name: string, options: { readonly synced?: ReadonlyArray<string>; readonly pageSize?: number } = {}) => {
  const { skillsRoot, skillFile } = setUp(root, name)
  const service = fakeSkillSyncService({ skillsRoot, ...options })
  const folderBefore = fs.readFileSync(skillFile, "utf8")
  return { skillsRoot, skillFile, service, folderBefore, layer: SkillSyncServiceFilesLive({ request: service.request }) }
}

const withFiles = <A, E>(layer: ReturnType<typeof SkillSyncServiceFilesLive>, body: (files: ISkillFiles) => Effect.Effect<A, E>) =>
  Effect.runPromise(Effect.result(Effect.provide(Effect.flatMap(SkillFiles, body), layer)))

const changeOf = (text: string): Parameters<ISkillFiles["install"]>[0] => ({
  primary: "agentic-collaboration",
  edited: [{ skill: "agentic-collaboration", onSha: shaOf(text), newText: text.replace(RULE, BETTER) }],
  created: [], deleted: [], examples: [],
  history: "## The same entry",
  example: { name: "x.md", text: "x" },
  evalCase: { file: "case-09.json", json: "{}" },
})

test("one item is classified, drafted, A/B tested, judged and installed through the service, and no skills folder is written", async () => {
  const { skillsRoot, skillFile, service, folderBefore, layer } = serviceOf("end-to-end", { pageSize: 3 })
  const done = await runItem({ skillsRoot, write: fakeWrite([]), skillFiles: layer })
  expect(done.end).toBe("installed")
  expect(service.text("agentic-collaboration/SKILL.md")).toContain(BETTER)
  expect(service.text("agentic-collaboration/history.md")).toContain('"reply first"')
  expect(service.text("agentic-collaboration/examples/tool-call-before-reply.md")).toBeString()
  expect(service.text("agentic-collaboration/evals/cases/case-03.json")).toBeString()
  expect(done.fields.installed?.syncListLine).toStartWith("agentic-collaboration: ")
  expect(fs.readFileSync(skillFile, "utf8")).toBe(folderBefore)
  for (const name of ["case-01.json", "case-02.json", "good-01.json"]) {
    const file = "agentic-collaboration/evals/cases/" + name
    expect(JSON.parse(service.text(file)!)).toMatchObject({ section: { by: "Choose examples", label: "agentic-collaboration § 2. Replies" } })
    expect(JSON.parse(fs.readFileSync(path.join(skillsRoot, file), "utf8"))).not.toHaveProperty("section")
  }
  expect(service.requests.filter((r) => r.startsWith("PUT"))).toHaveLength(7)
})

test("a skill edited after Draft read it gets the winner rebased onto the new text, keeping the other edit", async () => {
  const { skillsRoot, service, layer } = serviceOf("rebased")
  const done = await runItem({
    skillsRoot, write: fakeWrite([]), skillFiles: layer,
    before: (step) => { if (step === "install") service.edit("agentic-collaboration/SKILL.md", `${service.text("agentic-collaboration/SKILL.md")}\n- Another machine's rule.\n`) },
  })
  expect(done.end).toBe("installed")
  expect(done.fields.installed?.rebased).toBe(true)
  expect(service.text("agentic-collaboration/SKILL.md")).toContain(BETTER)
  expect(service.text("agentic-collaboration/SKILL.md")).toContain("Another machine's rule.")
})

test("a write on text that is no longer the one named lands nothing and says the skill changed", async () => {
  const { service, layer } = serviceOf("changed")
  const text = service.text("agentic-collaboration/SKILL.md")!
  service.edit("agentic-collaboration/SKILL.md", `${text}\n- edited elsewhere\n`)
  const result = await withFiles(layer, (files) => Effect.gen(() => files.install(changeOf(text))))
  expect(Result.isFailure(result) && (result.failure as { _tag: string })._tag).toBe("SkillChangedError")
  expect(service.text("agentic-collaboration/SKILL.md")).toContain("edited elsewhere")
  expect(service.text("agentic-collaboration/examples/x.md")).toBeUndefined()
})

test("an edit landing between Install's read and its write is never overwritten", async () => {
  const { service, layer } = serviceOf("raced")
  const text = service.text("agentic-collaboration/SKILL.md")!
  // Another machine pushes an edit it made a minute ago: by edit time alone, the install would win.
  service.beforeNextWrite(() => service.edit("agentic-collaboration/SKILL.md", `${text}\n- landed in between\n`, Date.now() - 60_000))
  const result = await withFiles(layer, (files) => Effect.gen(() => files.install(changeOf(text))))
  expect(Result.isFailure(result) && (result.failure as { _tag: string })._tag).toBe("SkillChangedError")
  expect(service.text("agentic-collaboration/SKILL.md")).toContain("landed in between")
  expect(service.text("agentic-collaboration/SKILL.md")).not.toContain(BETTER)
})

test("an example that already holds other content is refused before the skill is written", async () => {
  const { service, layer } = serviceOf("example-taken")
  const text = service.text("agentic-collaboration/SKILL.md")!
  service.edit("agentic-collaboration/examples/x.md", "someone else's example")
  const result = await withFiles(layer, (files) => Effect.gen(() => files.install(changeOf(text))))
  expect(Result.isFailure(result) && String((result.failure as { reason: string }).reason)).toContain("example x.md already exists")
  expect(service.text("agentic-collaboration/SKILL.md")).toBe(text)
})

test("installing the same change again after the skill was written adds no second history entry", async () => {
  const { service, layer } = serviceOf("again")
  const text = service.text("agentic-collaboration/SKILL.md")!
  const change = changeOf(text)
  const first = await withFiles(layer, (files) => Effect.gen(() => files.install(change)))
  const again = await withFiles(layer, (files) => Effect.gen(() => files.install(change)))
  expect(again).toEqual(first)
  expect(Result.isSuccess(again)).toBe(true)
  expect(service.text("agentic-collaboration/history.md")!.split("## The same entry").length).toBe(2)
})

test("a skill not on the synced list is none to read or install", async () => {
  const { layer } = serviceOf("unsynced", { synced: ["autonomous-skill-refinement"] })
  const result = await withFiles(layer, (files) => Effect.gen(() => files.skillText("agentic-collaboration")))
  expect(Result.isFailure(result) && String((result.failure as { reason: string }).reason)).toBe("there is no synced skill agentic-collaboration")
})

test("the case files and examples are read from the service's index, every page of it", async () => {
  const { layer } = serviceOf("listing", { pageSize: 2 })
  const result = await withFiles(layer, (files) => Effect.gen(function* () { return { cases: (yield* files.cases()).map((c) => c.name), sections: (yield* files.sections()).map((s) => s.skill) } }))
  expect(Result.isSuccess(result) && result.success.cases).toEqual(["case-01.json", "case-02.json", "good-01.json"])
  expect(Result.isSuccess(result) && [...new Set(result.success.sections)]).toEqual(["agentic-collaboration", "autonomous-skill-refinement"])
})
