import { fakeSkillSyncService } from "./testing/fake-skill-sync-service"
import { SkillSyncServiceFilesLive } from "./skills/skill-sync-service"
/** One feedback item through the whole workflow, on fakes of the services its steps declare. */
import { afterAll, expect, test } from "bun:test"
import { activityOfGraph, jev, OutsideServiceUnavailable } from "@jive-sh/workflow-platform"
import { skillRefinement } from "./generated/skillRefinement"
import { Option } from "effect"
import fs from "node:fs"
import path from "node:path"
import { BETTER, draftText, fakeJev, fakeWrite, RULE, runItem, setUp } from "./testing/harness"

const root = path.join(import.meta.dir, "../.synctest", `workflow-${Date.now().toString(36)}`)

test("activity distinguishes feedback, requeues and timer turns without changing runnable kinds", () => {
  const activity = activityOfGraph(skillRefinement.graph)
  expect(activity.inputs).toContainEqual(expect.objectContaining({ name: "event", resource: "skill-sync", eventTypes: ["feedback"] }))
  expect(activity.inputs).toContainEqual(expect.objectContaining({ id: "request", name: "enqueue" }))
  expect(activity.inputs).toContainEqual(expect.objectContaining({ name: "timer", schedule: "Every 5 minutes" }))
  for (const id of ["classify", "choose", "retire", "install"]) {
    expect(activity.steps.find(step => step.id === id)).toMatchObject({ kind: "decision", models: [jev] })
    expect(skillRefinement.graph.steps.find(step => step.id === id)?.kind).toBe("code")
  }
  expect(activity.steps.find(step => step.id === "draft")?.title).toBe("Propose skill edits")
  expect(activity.steps.find(step => step.id === "judge")?.kind).toBe("agent")
  expect(activity.steps.find(step => step.id === "requeueDue")?.effects).toEqual([{ op: "enqueue", target: skillRefinement.name }])
  expect(activity.edges.find(edge => edge.from === "judge" && edge.to === "draft")?.guard).toBe("Try another draft")
})
afterAll(() => { fs.rmSync(root, { recursive: true, force: true }) })

test("one item is classified, drafted, A/B tested, judged and installed, its record kept", async () => {
  const { skillsRoot, skillFile, skillDir } = setUp(root, "installs")
  const calls: string[] = []
  const done = await runItem({ skillsRoot, write: fakeWrite(calls) })
  expect(done.trace).toEqual(["calibrate", "classify", "draft", "choose", "retire", "ab", "judge", "install"])
  expect(done.end).toBe("installed")
  const receipt = done.files.find(f => f.name === "installed.json")!
  expect(JSON.parse(done.store.get(receipt.ref)!)).toMatchObject({skills:["agentic-collaboration"], authorizations:[], at:expect.any(String)})
  const skill = fs.readFileSync(skillFile, "utf8")
  expect(skill).toContain(BETTER)
  expect(fs.readFileSync(path.join(skillDir, "history.md"), "utf8")).toContain('"reply first"')
  expect(fs.existsSync(path.join(skillDir, "examples", "tool-call-before-reply.md"))).toBe(true)
  expect(fs.existsSync(path.join(skillDir, "evals", "cases", "case-03.json"))).toBe(true)
  expect(done.fields.installed).toMatchObject({ skill: "agentic-collaboration", rebased: false, rule: "makes the rule prominent" })
  // The record is the task's own, its files named within the synced skills, so it needs no particular machine.
  expect(done.fields.installed?.files).toEqual(["agentic-collaboration/SKILL.md", "agentic-collaboration/history.md", "agentic-collaboration/examples/tool-call-before-reply.md", "agentic-collaboration/evals/cases/case-03.json"])
  // Three chosen cases and the item's own, under the current text and the one candidate that applies, two samples each.
  expect(calls.filter((c) => c === "reply").length).toBe(4 * 2 * 2)
  // Two action cases (case-01 and the item's own), two versions, two samples, and calibration's one grade of case-01's original.
  expect(calls.filter((c) => c === "judge").length).toBe(2 * 2 * 2 + 1)
})

test("a judge that agrees with him less often than the Opus judge did ends the item before any item call", async () => {
  const { skillsRoot } = setUp(root, "uncalibrated")
  const calls: string[] = []
  const done = await runItem({ skillsRoot, write: fakeWrite(calls), jev: { ...fakeJev(), *ask(request) { const answered = yield* fakeJev().ask(request); return { ...answered, answers: Object.fromEntries(Object.entries(answered.answers).map(([k, v]) => [k, k === "section" || k === "kind" ? v : 0.5])) as never } } } })
  expect(done.end).toBe("judgeNotCalibrated")
  expect(done.trace).toEqual(["calibrate"])
  expect(calls.filter((c) => c === "draft").length).toBe(0)
})

test("an action judge that passes an original he objected to ends the item before any item call", async () => {
  const { skillsRoot } = setUp(root, "lenient-judge")
  const calls: string[] = []
  const write = (call: { readonly instructions: string; readonly prompt: string }) => {
    if (call.prompt.startsWith("Grade what an agent decided")) return JSON.stringify({ does_what_he_wanted: true, adds_unasked: false, keeps_what_he_rejected: false, unstated_guess: false, why: "lenient" })
    return fakeWrite(calls)(call)
  }
  const done = await runItem({ skillsRoot, write })
  expect(done.end).toBe("judgeNotCalibrated")
  expect(calls).toEqual([])
})

test("with no winner, Draft writes again from why each reply failed, on the same case, and only the new candidates are written and judged", async () => {
  const { skillsRoot } = setUp(root, "second-round")
  const calls: string[] = []
  let drafts = 0
  const prompts: string[] = []
  const write = (call: { readonly instructions: string; readonly prompt: string }) => {
    if (call.prompt.includes('Return only JSON: {"candidates"')) {
      drafts += 1
      prompts.push(call.prompt)
      calls.push("draft")
      // The first round's candidates change nothing a reply sees; the second's make it GOOD.
      return drafts === 1 ? draftText({ candidates: [{ summary: "a change that helps nothing", edits: [{ find: RULE, replace: `${RULE} Always.` }] }] }) : JSON.stringify({ candidates: [{ summary: "makes the rule prominent", edits: [{ find: RULE, replace: BETTER }] }] })
    }
    return fakeWrite(calls)(call)
  }
  const done = await runItem({ skillsRoot, write })
  expect(done.end).toBe("installed")
  expect(done.trace).toEqual(["calibrate", "classify", "draft", "choose", "retire", "ab", "judge", "draft", "ab", "judge", "install"])
  expect(prompts[1]).toContain("Why none of them won")
  expect(prompts[1]).toContain("a tool call first")
  // Round 2 writes only its own candidate; the current text's replies and verdicts come from round 1.
  expect(calls.filter((c) => c === "reply").length).toBe(4 * 2 * 2 + 4 * 2 * 1)
})

test("a candidate that deletes a rule no synced skill states after it is never tested or installed, and the next Draft reads why", async () => {
  const { skillsRoot, skillFile } = setUp(root, "deletes-a-rule")
  const before = fs.readFileSync(skillFile, "utf8")
  const prompts: string[] = []
  const write = (call: { readonly instructions: string; readonly prompt: string }) => {
    if (call.prompt.startsWith("Grade what an agent decided")) return fakeWrite()(call)
    if (call.prompt.includes('Return only JSON: {"candidates"')) {
      prompts.push(call.prompt)
      return draftText({ candidates: [{ summary: "moves the rule to another skill", edits: [{ find: `${RULE}\n`, replace: "" }] }] })
    }
    return "a reply"
  }
  // Jev finds the replacement no longer requires what it deleted.
  const done = await runItem({ skillsRoot, write, jev: fakeJev({ kept: 0.1 }) })
  expect(done.end).toBe("noCandidate")
  expect(done.trace).toEqual(["calibrate", "classify", "draft", "draft"])
  expect(prompts[1]).toContain("it deletes a rule no synced skill states after it, which needs his yes")
  expect(fs.readFileSync(skillFile, "utf8")).toBe(before)
})

test("a step no subscription was free for fails as an outside failure with the reset the machine's writer gives, and the item keeps what it has", async () => {
  const { skillsRoot } = setUp(root, "limited")
  let limited = true
  const done = await runItem({
    skillsRoot,
    now: () => Date.parse("2026-11-30T13:43:53Z") / 1000,
    write: (call) => {
      if (limited && call.prompt.includes('Return only JSON: {"candidates"')) {
        limited = false
        return "LIMITED"
      }
      return fakeWrite()(call)
    },
  })
  expect(done.at).toBe("draft")
  const failure = done.failure
  if (!(failure instanceof OutsideServiceUnavailable)) throw new Error(`the run failed with ${String(failure)}, not an outside failure`)
  expect(failure.service).toBe("claude")
  expect(Option.getOrNull(failure.retryAt)).toBe(Date.parse("2026-12-02T06:00:00Z"))
  expect(done.fields.classified).not.toBeNull()
})

test("an edit made to the skill after Draft, outside the lines the winner replaces, is kept: the winner installs on top of it", async () => {
  const { skillsRoot, skillFile } = setUp(root, "rebased")
  const done = await runItem({
    skillsRoot, write: fakeWrite(),
    before: (step) => { if (step === "ab") fs.writeFileSync(skillFile, fs.readFileSync(skillFile, "utf8").replace("- Test before installing.", "- Test before installing, on every machine.")) },
  })
  expect(done.end).toBe("installed")
  const skill = fs.readFileSync(skillFile, "utf8")
  expect(skill).toContain(BETTER)
  expect(skill).toContain("- Test before installing, on every machine.")
  expect(done.fields.installed).toMatchObject({ rebased: true })
})

test("an edit made to the skill after Draft, to the lines the winner replaces, is never overwritten", async () => {
  const { skillsRoot, skillFile } = setUp(root, "conflict")
  const theirs = "- Reply before any tool call, and before any skill read."
  const done = await runItem({ skillsRoot, write: fakeWrite(), before: (step) => { if (step === "install") fs.writeFileSync(skillFile, fs.readFileSync(skillFile, "utf8").replace(RULE, theirs)) } })
  expect(done.end).toBe("noLongerApplies")
  expect(fs.readFileSync(skillFile, "utf8")).toContain(theirs)
  expect(fs.readFileSync(skillFile, "utf8")).not.toContain(BETTER)
})

test("a candidate that leaves the item's own case failing never wins", async () => {
  const { skillsRoot, skillFile } = setUp(root, "own-case")
  const before = fs.readFileSync(skillFile, "utf8")
  const write = (call: { readonly instructions: string; readonly prompt: string }) => {
    if (call.prompt.startsWith("Grade what an agent decided")) {
      // The item's own case never passes, whatever is written.
      const own = call.prompt.includes("a thread runs")
      const good = !own && call.prompt.includes("GOOD")
      return JSON.stringify({ does_what_he_wanted: good, adds_unasked: false, keeps_what_he_rejected: !good, unstated_guess: false, why: own ? "still a tool call first" : "ok" })
    }
    if (call.prompt.includes('Return only JSON: {"candidates"')) return draftText()
    return "GOOD reply first"
  }
  const done = await runItem({ skillsRoot, write })
  expect(done.end).toBe("noWinner")
  expect(done.fields.ranked?.why).toContain("no candidate passes the item's own case")
  expect(fs.readFileSync(skillFile, "utf8")).toBe(before)
})

test("an item's draft or verdict file that isn't the one its steps recorded installs nothing", async () => {
  for (const tampered of ["draft.json", "judged.json"]) {
    const { skillsRoot, skillFile } = setUp(root, `tampered-${tampered}`)
    const before = fs.readFileSync(skillFile, "utf8")
    const done = await runItem({
      skillsRoot, write: fakeWrite(),
      before: (step, store, files) => {
        if (step !== "install") return
        const file = files.find((f) => f.name === tampered)!
        store.set(file.ref, JSON.stringify({ ...JSON.parse(store.get(file.ref)!), note: "changed after it was recorded" }))
      },
    })
    expect(done.at).toBe("install")
    expect(String(done.failure)).toContain("isn't the one")
    expect(fs.readFileSync(skillFile, "utf8")).toBe(before)
  }
})

test("an install resumes after another worker lost the write response, without a second edit or case", async () => {
  const { skillsRoot } = setUp(root, "lost-write")
  const service = fakeSkillSyncService({skillsRoot})
  const layer = SkillSyncServiceFilesLive({request:service.request})
  const ready = await runItem({skillsRoot, write:fakeWrite(), skillFiles:layer, until:"judge"})
  expect(ready.outcome).toBe("winner")
  const files = Object.fromEntries(ready.files.map(f => [f.name, ready.store.get(f.ref)!]))
  const resume = {skillsRoot, startAt:"install", write:fakeWrite(), fields:ready.fields, files}
  let lost = false
  const failure = await runItem({...resume, skillFiles:SkillSyncServiceFilesLive({request:async (url,init) => {
    const response = await service.request(url,init)
    if (!lost && init?.method === "PUT" && url === "/files") {
      lost = true
      throw new Error("lost the write response")
    }
    return response
  }})})
  expect(failure.failure).toBeDefined()
  expect(service.text("agentic-collaboration/SKILL.md")).toContain(BETTER)
  for (let retry = 0; retry < 2; retry++) {
    const done = await runItem({...resume,skillFiles:layer})
    expect(done.end).toBe("installed")
  }
  expect(service.text("agentic-collaboration/history.md")!.split("## Reply before any tool call")).toHaveLength(2)
  expect(service.text("agentic-collaboration/evals/cases/case-03.json")).toContain("reply first")
  expect(service.text("agentic-collaboration/evals/cases/case-04.json")).toBeUndefined()
})

test("one candidate changes two skills and retires only the contradicted example before A/B", async () => {
  const {skillsRoot} = setUp(root, "two-skills")
  const service = fakeSkillSyncService({skillsRoot})
  const other = "autonomous-skill-refinement"
  const original = service.text(other + "/SKILL.md")!
  const write = (call: Parameters<ReturnType<typeof fakeWrite>>[0]) =>
    call.prompt.includes('Return only JSON: {"candidates"') ? JSON.stringify({
      ...JSON.parse(draftText()),
      candidates: [{summary:"two edits", edits:[
        {find:RULE, replace:BETTER},
        {skill:other, find:"Improve the skills.", replace:"Improve the skills. Keep them concise."},
      ]}],
    }) : fakeWrite()(call)
  const jev = fakeJev()
  const result = await runItem({skillsRoot, write, skillFiles:SkillSyncServiceFilesLive({request:service.request}),
    jev: { *ask(input) {
      const answer = yield* jev.ask(input)
      if (!("contradicts" in input.questions) || !JSON.stringify(input.state).includes("a tool call first")) return answer
      return {...answer, answers:{...answer.answers, contradicts:0.95}}
    } },
  })
  expect(result.end).toBe("installed")
  expect(service.text(other + "/SKILL.md")).toEqual(original.replace("Improve the skills.", "Improve the skills. Keep them concise."))
  expect(service.text("agentic-collaboration/SKILL.md")).toContain(BETTER)
  expect(service.text("agentic-collaboration/evals/retired/case-01.json")).toContain("reply first")
  expect(service.text("agentic-collaboration/evals/cases/case-01.json")).toBeUndefined()
  expect(result.fields.chosenCases).toEqual(["case-02","good-01"])
})

test("a missing handover file blocks the draft before any writer sees incomplete context", async () => {
  const {skillsRoot} = setUp(root, "incomplete-handover")
  const calls:string[] = []
  const result = await runItem({skillsRoot, fields:{earlierTries:true}, write:fakeWrite(calls)})
  expect(result.at).toBe("draft")
  expect(String(result.failure)).toContain("earlier-tries.md")
  expect(calls).not.toContain("draft")
})

test("a temporary Skill Sync outage leaves the item retryable with the service's reason", async () => {
  const {skillsRoot} = setUp(root, "unavailable-skill-sync")
  const done = await runItem({skillsRoot, write:fakeWrite(), skillFiles:SkillSyncServiceFilesLive({
    request: async () => new Response("busy", {status:503}),
  })})
  expect(done.failure).toBeInstanceOf(OutsideServiceUnavailable)
  expect(done.failure).toMatchObject({service:"skill-sync", reason:expect.stringContaining("HTTP 503")})
})

test("a concurrent edit to a candidate's example survives the installer's outer retry", async () => {
  const {skillsRoot} = setUp(root, "example-race")
  const service = fakeSkillSyncService({skillsRoot})
  const example = "agentic-collaboration/examples/existing.md"
  service.edit(example, "original")
  const done = await runItem({
    skillsRoot, skillFiles:SkillSyncServiceFilesLive({request:service.request}),
    write:call => {
      if (!call.prompt.includes('Return only JSON: {"candidates"')) return fakeWrite()(call)
      const draft = JSON.parse(draftText())
      draft.candidates[0].examples = [{skill:"agentic-collaboration", name:"existing.md", text:"the draft"}]
      return JSON.stringify(draft)
    },
    before: step => { if (step === "install") service.beforeNextWrite(() => service.edit(example, "newer edit")) },
  })
  expect(String(done.failure)).toContain("changed after the winner was chosen")
  expect(service.text(example)).toBe("newer edit")
})

test("another item taking the next case number never overwrites it or strands the winner", async () => {
  const {skillsRoot} = setUp(root, "case-race")
  const service = fakeSkillSyncService({skillsRoot})
  const other = service.text("agentic-collaboration/evals/cases/case-02.json")!.replace("case-02","case-03")
  const done = await runItem({
    skillsRoot, skillFiles:SkillSyncServiceFilesLive({request:service.request}), write:fakeWrite(),
    before: step => { if (step === "install") service.edit("agentic-collaboration/evals/cases/case-03.json",other) },
  })
  expect(done.end).toBe("installed")
  expect(service.text("agentic-collaboration/evals/cases/case-03.json")).toBe(other)
  expect(service.text("agentic-collaboration/evals/cases/case-04.json")).toContain(done.fields.item)
})
