import { fakeSkillSyncService } from "./testing/fake-skill-sync-service"
import { SkillSyncServiceFilesLive } from "./skills/skill-sync-service"
/** One feedback item through the whole workflow, on fakes of the services its steps declare. */
import { afterAll, expect, test } from "bun:test"
import { activityOfGraph, MODEL_BINDING_DEFAULTS, OutsideServiceUnavailable, selectModel, type SelectedModel } from "@jive-sh/workflow-platform"
import { skillRefinement } from "./generated/skillRefinement"
import { Effect, Option, Schema } from "effect"
import { shaOf } from "./skills/skill-text"
import { modelGroups } from "./refinement"
import { managedWorkerServices } from "./managed-worker"
import { AgentRunner } from "./platform"
import { SelectedWriter } from "./writer/impl"
import { RefinementMachine } from "./env"
import fs from "node:fs"
import path from "node:path"
import { BETTER, draftText, fakeJev, fakeWrite, machineCache, RULE, runItem, setUp } from "./testing/harness"

const root = path.join(import.meta.dir, "../.synctest", `workflow-${Date.now().toString(36)}`)

test("activity distinguishes feedback, requeues and timer turns without changing runnable kinds", () => {
  const activity = activityOfGraph(skillRefinement.graph)
  expect(activity.inputs).toContainEqual(expect.objectContaining({ name: "event", resource: "skill-sync", eventTypes: ["feedback"] }))
  expect(activity.inputs).toContainEqual(expect.objectContaining({ id: "request", name: "enqueue" }))
  expect(activity.inputs).toContainEqual(expect.objectContaining({ name: "timer", schedule: "Every 5 minutes" }))
  for (const id of ["classify", "choose", "retire", "install"]) {
    expect(activity.steps.find(step => step.id === id)).toMatchObject({ kind: "decision", modelGroup: "checking", models: [{ kind: "classification", name: "jev-latest" }] })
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
  const layer = SkillSyncServiceFilesLive({cache:machineCache(skillsRoot), request:service.request})
  const ready = await runItem({skillsRoot, write:fakeWrite(), skillFiles:layer, until:"judge"})
  expect(ready.outcome).toBe("winner")
  const files = Object.fromEntries(ready.files.map(f => [f.name, ready.store.get(f.ref)!]))
  const resume = {skillsRoot, startAt:"install", write:fakeWrite(), fields:ready.fields, files}
  let lost = false
  const failure = await runItem({...resume, skillFiles:SkillSyncServiceFilesLive({cache:machineCache(skillsRoot), request:async (url,init) => {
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
  const result = await runItem({skillsRoot, write, skillFiles:SkillSyncServiceFilesLive({cache:machineCache(skillsRoot), request:service.request}),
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
  const done = await runItem({skillsRoot, write:fakeWrite(), skillFiles:SkillSyncServiceFilesLive({cache:machineCache(skillsRoot),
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
    skillsRoot, skillFiles:SkillSyncServiceFilesLive({cache:machineCache(skillsRoot), request:service.request}),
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
    skillsRoot, skillFiles:SkillSyncServiceFilesLive({cache:machineCache(skillsRoot), request:service.request}), write:fakeWrite(),
    before: step => { if (step === "install") service.edit("agentic-collaboration/evals/cases/case-03.json",other) },
  })
  expect(done.end).toBe("installed")
  expect(service.text("agentic-collaboration/evals/cases/case-03.json")).toBe(other)
  expect(service.text("agentic-collaboration/evals/cases/case-04.json")).toContain(done.fields.item)
})

const fallbackWorker = async () => {
  const maybeSelected = selectModel({
    group: modelGroups.drafting,
    resolve: ({ resource }) => Option.some({ ...MODEL_BINDING_DEFAULTS, icon: "", connector: "Backup", available: resource === "writer4" }),
  })
  if (Option.isNone(maybeSelected)) throw new Error("Expected the last eligible writer")
  const selected = maybeSelected.value
  expect(selected.index).toBe(3)
  const choice = { resource: selected.resource, model: selected.model, connector: selected.connector }
  const checking = { ...modelGroups.checking.choices[0], connector: "Classifier" }
  const requested: SelectedModel[] = []
  const selections: Array<typeof SelectedWriter.Service> = []
  const calls: string[] = []
  const transcripts: string[] = []
  const reply = fakeWrite(calls)
  const services = managedWorkerServices({
    machine: {
      name: "test", writerModel: choice.model, jevModel: checking.model, now: () => 0,
      cache: { *read() { return Option.none() }, *write() {} }, baselines: { replies: [], actions: [] },
    },
    skillSync: async () => { throw new Error("Unexpected remote skill access") },
    jev: { ...checking, apiKey: () => "" },
    writer: {
      runsOn: choice.model,
      write: async () => { throw new Error("The default writer must never answer this claim") },
      forChoice: offered => {
        requested.push(offered)
        if (offered.connector !== choice.connector || offered.resource !== choice.resource || offered.model !== choice.model) return undefined
        return {
          run: use => use({
            tool: "private-account", provider: "codex", model: choice.model,
            *write({ system, prompt }) {
              selections.push(Option.getOrThrow(yield* Effect.serviceOption(SelectedWriter)))
              return {
                text: reply({ instructions: system, prompt }),
                spend: { model: choice.model, inputTokens: 2, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 3, costUsd: 0 },
              }
            },
          }),
        }
      },
    },
    writeTranscript: async ({ name }) => { transcripts.push(name); return { name, ref: name } },
  })
  const { bindings, runner } = await Effect.runPromise(Effect.gen(function* () {
    return { bindings: (yield* RefinementMachine).bindings, runner: yield* AgentRunner }
  }).pipe(Effect.provide(services)))
  const worker = {
    machine: { bindings },
    write: () => { throw new Error("Unexpected unbound writer") },
    agentRunner: Option.getOrThrow(runner.maybeForResource)({
      resource: choice.resource, maybeModel: Option.some(choice.model),
      binding: { provider: "agentic", type: "generative-inference", connection: "worker", instance: choice.model },
      resources: { *call() { throw new Error("Device offers do not authorize remote calls") } },
    }),
    modelChoice: (id: string) => Option.contains(Option.flatten(Option.map(Option.fromUndefinedOr(skillRefinement.runnableSteps[id]), step => step.maybeModelGroup)), "checking") ? checking : choice,
  }
  return { worker, runner, choice, requested, selections, calls, transcripts }
}

test("a legacy comparison without a model choice omits the key and still meters every reply", async () => {
  const { skillsRoot } = setUp(root, "legacy-comparison")
  const ready = await runItem({ skillsRoot, write: fakeWrite(), until: "retire" })
  expect(ready.outcome).toBe("retired")
  const { worker, runner, choice, selections, calls, transcripts } = await fallbackWorker()
  const writers = worker.machine.bindings?.forChoice?.(choice)
  if (!writers) throw new Error("Expected a comparison writer")
  const done = await runItem({
    skillsRoot, write: worker.write, machine: { writers }, startAt: "ab", until: "ab",
    fields: ready.fields, files: Object.fromEntries(ready.files.map(file => [file.name, ready.store.get(file.ref)!])),
    agentRunner: runner,
  })
  expect(done.outcome).toBe("written")
  expect(calls.length).toBeGreaterThan(0)
  expect(selections).toHaveLength(calls.length)
  for (const selected of selections) expect(Object.hasOwn(selected, "choice")).toBe(false)
  expect(transcripts).toHaveLength(calls.length)
})

test("a fallback claim uses only the offered connector for drafts, comparisons and action grades", async () => {
  const { skillsRoot } = setUp(root, "selected-writer")
  const { worker, choice, requested, selections, calls, transcripts } = await fallbackWorker()
  const done = await runItem({ skillsRoot, ...worker })
  expect(done.end).toBe("installed")
  expect(requested).toEqual([choice, choice, choice, choice])
  expect(selections).toHaveLength(calls.length)
  for (const selected of selections) expect(selected.choice).toEqual(choice)
  expect(new Set(calls)).toEqual(new Set(["draft", "reply", "judge"]))
  expect(transcripts.length).toBe(calls.length)
  expect(done.notes.join(" ")).not.toContain("private-account")
  expect([...done.store.values()].join(" ")).not.toContain("private-account")
})

// Freeze the round-one records independently of the current progress writer. The 0.8.0 worker
// persisted its own writer label on AB and had no model choice in the task or the progress file.
test.each([
  { from: "classify", outcome: "classified", next: "draft" },
  { from: "draft", outcome: "drafted", next: "choose" },
  { from: "draft", outcome: "draftAgain", next: "draft" },
  { from: "choose", outcome: "chosen", next: "retire" },
  { from: "retire", outcome: "retired", next: "ab" },
  { from: "ab", outcome: "written", next: "judge" },
])("a 0.8.0 checkpoint after $from reports $outcome resumes at $next with a newly selected writer", async ({ from, outcome, next }) => {
  const { skillsRoot, skillFile } = setUp(root, "upgrade-" + outcome)
  const item = "legacy-feedback"
  const classified = {
    skill: "agentic-collaboration", section: "agentic-collaboration § 2. Replies",
    sectionConfidence: 0.9, kind: "repeat", kindConfidence: 0.8, jevModel: "jev-1.14.0",
  }
  const draftedOn = shaOf(fs.readFileSync(skillFile, "utf8"))
  const applies = outcome !== "draftAgain"
  const candidate = { summary: "makes the rule prominent", applies, why: applies ? "applies" : "no match" }
  const draft = { skill: classified.skill, draftedOn, file: "draft.json", candidates: [candidate] }
  const draftBytes = draftText({ candidates: [{
    summary: candidate.summary, edits: [{ find: applies ? RULE : "no match", replace: BETTER }],
  }] })
  const cases = ["case-01"]
  const records = [
    { key: "CALIBRATE", value: {
      fingerprint: "legacy", agreed: 2, graded: 2, opusAgreed: 2, opusGraded: 2, actionAgreed: 0,
      actionGraded: 0, actionBaselineAgreed: 1, actionBaselineGraded: 1, usable: true, file: "judge-calibration/legacy.json",
    } },
    { key: "CLASSIFY", value: classified },
    { key: "DRAFT", value: { ...draft, costUsd: 0.01 } },
    { key: "CHOOSE", value: { cases, considered: 3, sections: [classified.section] } },
    { key: "RETIRE", value: { kept: cases, retired: [], quote: "reply first" } },
    { key: "AB", value: { file: "replies.json", replies: 8, costUsd: 0.08, writer: "legacy", reused: false, currentKey: "old" } },
  ]
  const entries = records.slice(0, records.findIndex(record => record.key === from.toUpperCase()) + 1)
  const progress = JSON.stringify({ entries })
  const files: Record<string, string> = { "item.md": "reply first", "progress.json": progress }
  if (from !== "classify") files["draft.json"] = draftBytes
  if (from === "ab") {
    const replies = ["case-01", `this item (${item})`].flatMap(id => [0, 1].flatMap(version => [0, 1].map(sample => ({
      case: { id, kind: "action", his_question: "status?", original_reply: "ran a tool", his_reaction: "reply first",
        action: { state_before: ["a thread runs"], wanted: "a reply first", went_wrong: "a tool call first" } },
      version, sample, reply: version ? "GOOD reply first" : "bad: a tool call first", costUsd: 0.01,
    }))))
    files["replies.json"] = JSON.stringify(replies)
  }
  const fields = Schema.decodeUnknownSync(skillRefinement.task.fields)({
    item, machine: "legacy-device", round: 1, inputs: shaOf("inputs"), classified, progressSha: shaOf(progress),
    ...(from !== "classify" && { draft: { ...draft, sha: shaOf(draftBytes) } }),
    ...(!["classify", "draft"].includes(from) && { chosenCases: cases }),
  })
  const line = skillRefinement.graph.lines.find(line => line.id === `step.${from}.${outcome}>step.${next}`)
  expect(line?.to).toEqual({ step: next })
  const { worker, calls } = await fallbackWorker()
  const changed = await runItem({
    skillsRoot, ...worker, startAt: next, fields, files: { ...files, "progress.json": progress + " " },
  })
  expect(changed.failure).toBe("The step records changed after the last claim")
  expect(calls).toEqual([])
  const done = await runItem({ skillsRoot, ...worker, startAt: next, fields, files })
  expect(done.failure).toBeUndefined()
  expect(done.end).toBe("installed")
  expect(done.fields.round).toBe(applies ? 1 : 2)
  expect(calls.filter(call => call === "draft")).toHaveLength(next === "draft" ? 1 : 0)
  expect(calls.includes("reply")).toBe(next !== "judge")
  expect(fs.readFileSync(skillFile, "utf8")).toContain(BETTER)
})

test("a missing or changed binding parks the claim before any call or skill edit", async () => {
  const { skillsRoot, skillFile } = setUp(root, "stale-binding")
  const original = fs.readFileSync(skillFile, "utf8")
  const checking = { ...modelGroups.checking.choices[0], connector: "Classifier" }
  const writer = { ...modelGroups.drafting.choices[0], connector: "Writer" }
  const calls: string[] = []
  for (const choice of [undefined, checking, writer, { ...writer, model: "wrong" }]) {
    const result = await runItem({
      skillsRoot, write: fakeWrite(calls), jev: fakeJev({ calls }),
      machine: { bindings: { forChoice: () => undefined, jevConnector: checking.connector } },
      modelChoice: () => choice,
    })
    expect(result.failure).toBeInstanceOf(OutsideServiceUnavailable)
    expect(result.trace).toEqual(["calibrate"])
    expect(result.files.map(file => file.name)).toEqual(["item.md"])
  }
  expect(calls).toEqual([])
  expect(fs.readFileSync(skillFile, "utf8")).toBe(original)
})
