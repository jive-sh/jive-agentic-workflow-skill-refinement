import { SelectedWriter } from "./writer/impl"
import { expect, test } from "bun:test"
import { Effect, Schema } from "effect"
import manifest from "../package.json"
import { modelGroups, resources } from "./refinement"
import { TaskSchema, Workflow } from "@jive-sh/workflow-platform"
import { folderCache, longLivedSteps, managedWorkerServices, managedWorkerTurn } from "./managed-worker"
import { workflows } from "./generated/workflows"
import { RefinementMachine } from "./env"
import { Jev } from "./jev/interface"
import { AgentRunner } from "./platform"
import { SkillFiles } from "./skills/skill-text"

test.each([
  { name: "measured subscription charge", usage: [{ unit: "percent", provider: "fixture", model: "writer", subscription: "Team", window: "week", value: 0.2 }] as const },
  { name: "unavailable measurement", usage: undefined },
])("the managed worker preserves a $name independently of list price", async ({ usage }) => {
  const services = managedWorkerServices({
    machine: {
      name: "test", writerModel: "writer", jevModel: "test", now: () => 0,
      baselines: { replies: [], actions: [] }, cache: folderCache(".synctest/unused"),
    },
    skillSync: async () => { throw new Error("Unexpected Skill Sync call") },
    jev: { model: "test", apiKey: () => { throw new Error("Unexpected classifier call") } },
    writer: {
      runsOn: "writer",
      write: async () => ({ written: { text: "reply", spend: {
        model: "writer", inputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 2, costUsd: 0.03,
        ...(usage === undefined ? {} : { usage }),
      } } }),
    },
    writeTranscript: async ({ name }) => ({ name, ref: "transcript" }),
  })
  const result = await Effect.runPromise(Effect.gen(function* () {
    return yield* (yield* AgentRunner).run({ prompt: "question", files: [] })
  }).pipe(Effect.provide(services)))
  expect(result.usage).toEqual(usage)
  expect(result.spend.costUsd).toBe(0.03)
})

test.each([
  { name: "an idle turn", mismatched: false },
  { name: "a claim with a different connector for the same model", mismatched: true },
])("a managed worker sends authenticated offers and handles $name", async ({ mismatched }) => {
  const calls: string[] = []
  const offer = { ...modelGroups.drafting.choices[3], connector: "Writer", available: true }
  const unexpected = () => { throw new Error("No files may be read or written") }
  const claim = {
    workflow: "skillRefinement", step: "ab", run: "run",
    task: { id: "task", fields: { item: "fixture", machine: "device" }, files: [], notes: [] },
    modelChoice: { ...modelGroups.drafting.choices[3], connector: "Different" },
    resources: { writer4: { provider: "agentic", type: "generative-inference", connection: "worker", instance: offer.model } },
  }
  const turn = managedWorkerTurn({
    *modelOffers() { return [offer] },
    deployment: new URL("https://destination.convex.cloud"),
    worker: "device",
    token: async () => "fixture-token",
    filesForRun: () => ({ read: unexpected, write: unexpected }),
    request: (async (url: URL | string, init: RequestInit) => {
      expect(new URL(url).origin).toBe("https://destination.convex.cloud")
      expect(init.redirect).toBe("error")
      expect(new Headers(init.headers).get("authorization")).toBe("Bearer fixture-token")
      const call = JSON.parse(String(init.body))
      calls.push(call.path)
      if (call.path === "workers:take") expect(call.args[0]).toMatchObject({
        worker: "device", leaseMs: 120_000, steps: longLivedSteps(workflows),
        packageVersions: { skillRefinement: manifest.version },
        modelGroups: true, modelOffers: [{ ...offer, workflow: "skillRefinement" }],
      })
      if (call.path === "workers:fail") {
        expect(call.args[0].error).toContain("bound inference resource")
        expect(call.args[0].measurements.spend.requests).toBe(0)
      }
      const value = call.path === "workers:budgets" ? [] : call.path === "workers:take" && mismatched ? claim : null
      return Response.json({ status: "success", value })
    }) as typeof fetch,
  }).pipe(
    Effect.provideService(RefinementMachine, {} as never),
    Effect.provideService(Jev, {} as never),
    Effect.provideService(AgentRunner, {
      forResource() { throw new Error("An unoffered connector must never be bound") },
      *run() { throw new Error("An unoffered connector must never run") },
    }),
    Effect.provideService(SkillFiles, {} as never),
  )
  expect(await Effect.runPromise(turn)).toEqual({ worked: mismatched, installedTask: undefined })
  expect(calls).toEqual(mismatched ? ["workers:budgets", "workers:take", "workers:fail"] : ["workers:budgets", "workers:take"])
})

test("a long-lived machine takes every step of these workflows but those on a compute resource", () => {
  const task = TaskSchema.make({ fields: Schema.Struct({ n: Schema.Finite }) })
  const split = Workflow.make({
    name: "split", task, endStates: ["done"], budgets: { agents: 1, cpu: 1 },
    modelGroups, resources: { ...resources, machines: { provider: "compute", type: "worker" } },
    events: { arrive: { kind: "task" } },
    steps: (step) => ({
      onMachine: step.code({ endStates: ["ok"], access: { resources: ["machines"] }, run: function* () { return { endState: "ok" as const } } }),
      here: step.agent({ modelGroup: "drafting", endStates: ["ok"], run: function* () { return { endState: "ok" as const } } }),
    }),
    lines: [
      { from: { event: "arrive" }, to: { step: "onMachine" } },
      { from: { step: "onMachine", endState: "ok" }, to: { step: "here" } },
      { from: { step: "here", endState: "ok" }, to: { end: "done" } },
    ],
  })
  expect(longLivedSteps([split])).toEqual([{ workflow: "split", step: "here" }])
  // Today no step of skill refinement is on a compute resource, so the long-lived machine takes them all.
  expect(longLivedSteps(workflows).map((s) => `${s.workflow}.${s.step}`).sort()).toEqual(
    ["skillRefinement.ab", "skillRefinement.calibrate", "skillRefinement.choose", "skillRefinement.classify", "skillRefinement.draft", "skillRefinement.install", "skillRefinement.judge", "skillRefinement.requeueDue", "skillRefinement.retire"],
  )
})

test("a selected writer stays on the metered agent path for the whole comparison", async () => {
  const transcripts: string[] = []
  const services = managedWorkerServices({
    machine: {name:"fixture", writerModel:"default", jevModel:"test", now:()=>0,
      baselines:{replies:[], actions:[]}, cache:folderCache(".synctest/unused")},
    skillSync: async () => { throw new Error("unexpected service call") },
    jev: {model:"test", apiKey:()=>""},
    writer: {runsOn:"default", write:async () => { throw new Error("must use the selected backend") }},
    writeTranscript: async ({name, bytes}) => {
      transcripts.push(new TextDecoder().decode(bytes))
      return {name, ref:name}
    },
  })
  const result = await Effect.runPromise(Effect.gen(function* () {
    return yield* (yield* AgentRunner).run({ prompt: "compare", files: [] })
  }).pipe(Effect.provide(services), Effect.provideService(SelectedWriter, {
    *write() { return {text:"selected",spend:{model:"fixture",inputTokens:7,cacheReadTokens:0,cacheWriteTokens:0,outputTokens:3,costUsd:0.04}} },
  })))
  expect(result.agent).toBe("fixture")
  expect(result.spend).toMatchObject({fresh:7,output:3,costUsd:0.04})
  expect(transcripts[0]).toContain("selected")
})
