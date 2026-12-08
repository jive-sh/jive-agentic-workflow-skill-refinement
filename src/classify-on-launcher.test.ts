import { expect, test } from "bun:test"
import { Workflow } from "@jive-sh/workflow-platform"
import { runComputeWorker } from "@jive-sh/workflow-platform/worker/compute-worker.js"
import { type IResourceCalls, type IWorkflowPlatformClient, type TakenStep, WorkflowPlatformClient } from "@jive-sh/workflow-platform/worker/platform-client.js"
import { Effect, Option } from "effect"
import { FetchHttpClient } from "effect/http"
import { classifyOnLauncher, classifyResources } from "./classify-on-launcher"
import { refinementTask } from "./task"

const workflow = Workflow.make({
  name: "classifyLauncherProof",
  task: refinementTask,
  endStates: ["classified", "waitingOnService", "failed"],
  budgets: { agents: 0, cpu: 1 },
  resources: classifyResources,
  events: { arrive: { kind: "task" } },
  steps: () => ({ classify: classifyOnLauncher }),
  lines: [
    { from: { event: "arrive" }, to: { step: "classify" } },
    { from: { step: "classify", endState: "classified" }, to: { end: "classified" } },
    { from: { step: "classify", endState: "waitingOnService" }, to: { end: "waitingOnService" } },
    { from: { step: "classify", endState: "failed" }, to: { end: "failed" } },
  ],
})

const item = "His words: reply before running a tool."
const skill = "## Replies\nReply before running a tool."
const section = "collaboration § Replies"
const model = "fixture-jev"
const library = "fixture-library"
const task: TakenStep = {
  run: "fixture-run",
  workflow: workflow.name,
  step: "classify",
  task: {
    id: "fixture-task",
    fields: { item: "fixture-item", machine: "fixture-source" },
    files: [{ name: "item.md", ref: "fixture-item-ref" }],
    notes: [],
  },
  resources: {
    classifier: { connection: "classifier:fixture", provider: "classifier", type: "classifier", instance: model },
    skills: { connection: "skill-files:fixture", provider: "skill-files", type: "library", instance: library },
  },
}

test("Classify runs with run files and both bound resources on the compute worker", async () => {
  const fileReads: Array<{ token: string | null; run: string | null; ref: string | null }> = []
  const site = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const url = new URL(request.url)
      if (request.method !== "GET" || url.pathname !== "/worker/files") return new Response(null, { status: 404 })
      fileReads.push({ token: request.headers.get("authorization"), run: url.searchParams.get("run"), ref: url.searchParams.get("ref") })
      return new Response(item)
    },
  })
  const calls: Array<Parameters<IResourceCalls["call"]>[0]> = []
  const completions: Array<Parameters<IWorkflowPlatformClient["complete"]>[0]> = []
  const failures: Array<string> = []
  let taken = false
  const organization: IWorkflowPlatformClient = {
    *budgets() { return Option.none() },
    *take(input) {
      expect(input.steps).toEqual([{ workflow: workflow.name, step: "classify" }])
      if (taken) return null
      taken = true
      return task
    },
    *complete(input) { completions.push(input) },
    *fail(input) { failures.push(input.error) },
    *heartbeat() {},
    *findTasks() { return [] },
    resourceCalls() {
      return Option.some({
        *call(input) {
          calls.push(input)
          if (input.resource === "skills" && input.function === "listSkills") {
            return { status: "listed", skills: [{ name: "collaboration", files: 1, editedAt: null, editedBy: null }] }
          }
          if (input.resource === "skills" && input.function === "readFile") {
            return { status: "found", text: skill, hash: new Bun.CryptoHasher("sha256").update(skill).digest("hex") }
          }
          const placement = calls.length === 3
          return {
            status: "classified", model, inputTokens: 10, outputTokens: 1,
            answers: placement
              ? { section: { choice: section, confidence: 1, probabilities: { [section]: 1 } } }
              : { kind: { choice: "repeat", confidence: 0.8, probabilities: { new: 0.1, repeat: 0.8, correction: 0.1 } } },
          }
        },
      })
    },
  }
  try {
    const ran = await Effect.runPromise(Effect.gen(() => runComputeWorker({
      environment: {
        JIVE_ORGANIZATION_URL: "https://unused.convex.cloud",
        JIVE_ORGANIZATION_SITE_URL: site.url.origin,
        JIVE_WORKER_MODULE: "workers",
        JIVE_WORKER_TOKEN: "fixture-token",
        JIVE_WORKER_ID: "compute:fixture",
        JIVE_WORKFLOW: workflow.name,
        JIVE_WORKFLOW_MODULE: "fixture/workflows",
        JIVE_COMPUTE_RESOURCE: "machines",
      },
      importWorkflowModule: async () => ({ workflow }),
    })).pipe(Effect.provideService(WorkflowPlatformClient, organization), Effect.provide(FetchHttpClient.layer)))

    expect(ran).toBe(1)
    expect(failures).toEqual([])
    expect(fileReads).toEqual([{ token: "Bearer fixture-token", run: task.run, ref: "fixture-item-ref" }])
    expect(calls.map(({ run, resource, module, function: name, args }) => [run, resource, module, name, args["id"]])).toEqual([
      [task.run, "skills", "libraries", "listSkills", library],
      [task.run, "skills", "libraries", "readFile", library],
      [task.run, "classifier", "classifiers", "classify", model],
      [task.run, "classifier", "classifiers", "classify", model],
    ])
    expect(calls[1]?.args["path"]).toBe("collaboration/SKILL.md")
    expect(calls[2]?.args["state"]).toEqual({ feedback_item: item })
    expect(completions).toHaveLength(1)
    expect(completions[0]?.endState).toBe("classified")
    expect(completions[0]?.fields).toMatchObject({
      classified: { skill: "collaboration", section, sectionConfidence: 1, kind: "repeat", kindConfidence: 0.8, jevModel: model },
    })
  } finally {
    await site.stop(true)
  }
})
