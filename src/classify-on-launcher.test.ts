import { expect, test } from "bun:test"
import { ComputeWorkerEnvironment, runComputeWorker } from "@jive-sh/workflow-platform/worker/compute-worker.js"
import { type IResourceCalls, type IWorkflowPlatformClient, PlatformCallFailed, WorkflowPlatformClient } from "@jive-sh/workflow-platform/worker/platform-client.js"
import { Effect, Option, Schema } from "effect"
import { FetchHttpClient } from "effect/http"
import {
  classifyLauncherFixture, fixtureFileRef, fixtureModule, fixtureToken, library, machine, model, resourceBindings, workflow,
} from "./classify-launcher.fixture"

const item = "His words: reply before running a tool."
const skill = "## Replies\nReply before running a tool."
const section = "collaboration § Replies"

test("The platform launches Classify with its declared machine and both bound resources", async () => {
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
  const previousCloudUrl = process.env["CONVEX_CLOUD_URL"]
  try {
    process.env["CONVEX_CLOUD_URL"] = site.url.origin
    const f = await classifyLauncherFixture({ siteUrl: site.url.origin })
    for (const name of Object.keys(resourceBindings)) {
      f.bound.delete(name)
      await f.launch()
      expect(f.created).toEqual([])
      f.bound.add(name)
    }

    await f.launch()
    expect(f.created).toHaveLength(1)
    const launched = f.created[0]!
    const environment = Schema.decodeUnknownSync(ComputeWorkerEnvironment)(launched.environment)
    const worker = `${launched.pool}/${launched.name}`
    expect(launched).toMatchObject(machine)
    expect(environment).toMatchObject({
      JIVE_ORGANIZATION_URL: site.url.origin,
      JIVE_ORGANIZATION_SITE_URL: site.url.origin,
      JIVE_WORKER_MODULE: "workers",
      JIVE_WORKER_TOKEN: fixtureToken,
      JIVE_WORKER_ID: worker,
      JIVE_WORKFLOW: workflow.name,
      JIVE_WORKFLOW_MODULE: fixtureModule,
      JIVE_COMPUTE_RESOURCE: "machines",
      JIVE_COMPUTE_STEP: "classify",
    })

    const calls: Array<Parameters<IResourceCalls["call"]>[0]> = []
    const takenRuns = new Map<string, NonNullable<Awaited<ReturnType<typeof f.take>>>["run"]>()
    const failures: string[] = []
    const organization: IWorkflowPlatformClient = {
      *budgets() { return Option.none() },
      *take(input) {
        expect(input.worker).toBe(worker)
        expect(input.steps).toEqual([{ workflow: workflow.name, step: "classify" }])
        const taken = yield* Effect.tryPromise({
          try: () => f.take({ worker: `compute:${input.worker}`, steps: [...input.steps], leaseMs: input.leaseMs }),
          catch: (cause) => new PlatformCallFailed({ call: "take", cause }),
        })
        if (!taken) return null
        takenRuns.set(taken.run, taken.run)
        return { ...taken, resources: resourceBindings }
      },
      *complete(input) {
        const run = takenRuns.get(input.run)
        if (!run) return yield* Effect.fail(new PlatformCallFailed({ call: "complete", cause: "no fixture run" }))
        yield* Effect.tryPromise({
          try: () => f.t.mutation(f.component.worker.complete, {
            run,
            workflow: input.workflow,
            endState: input.endState,
            ...(input.fields === undefined ? {} : { fields: input.fields }),
          }),
          catch: (cause) => new PlatformCallFailed({ call: "complete", cause }),
        })
      },
      *fail(input) { failures.push(input.error) },
      *heartbeat() {},
      *findTasks() { return [] },
      resourceCalls() {
        return Option.some({
          *call(input) {
            if (!takenRuns.has(input.run)) return yield* Effect.fail(new PlatformCallFailed({ call: input.function, cause: "no fixture run" }))
            calls.push(input)
            if (input.resource === "skills" && input.module === "libraries" && input.args["id"] === library) {
              if (input.function === "listSkills") {
                return { status: "listed", skills: [{ name: "collaboration", files: 1, editedAt: null, editedBy: null }] }
              }
              if (input.function === "readFile" && input.args["path"] === "collaboration/SKILL.md") {
                return { status: "found", text: skill, hash: new Bun.CryptoHasher("sha256").update(skill).digest("hex") }
              }
            }
            if (input.resource === "classifier" && input.module === "classifiers" && input.function === "classify" && input.args["id"] === model) {
              const placement = calls.filter((call) => call.resource === "classifier").length === 1
              return {
                status: "classified", model, inputTokens: 10, outputTokens: 1,
                answers: placement
                  ? { section: { choice: section, confidence: 1, probabilities: { [section]: 1 } } }
                  : { kind: { choice: "repeat", confidence: 0.8, probabilities: { new: 0.1, repeat: 0.8, correction: 0.1 } } },
              }
            }
            return yield* Effect.fail(new PlatformCallFailed({ call: input.function, cause: "unexpected fixture resource call" }))
          },
        })
      },
    }
    const ran = await Effect.runPromise(Effect.gen(() => runComputeWorker({
      environment,
      importWorkflowModule: async (specifier) => {
        expect(specifier).toBe(fixtureModule)
        return { workflow }
      },
    })).pipe(Effect.provideService(WorkflowPlatformClient, organization), Effect.provide(FetchHttpClient.layer)))

    expect(ran).toBe(1)
    expect(failures).toEqual([])
    const [run] = takenRuns.keys()
    expect(fileReads).toEqual([{ token: `Bearer ${fixtureToken}`, run, ref: fixtureFileRef }])
    expect(calls.map(({ run, resource, module, function: name, args }) => ({ run, resource, module, name, id: args["id"] }))).toEqual([
      { run, resource: "skills", module: "libraries", name: "listSkills", id: library },
      { run, resource: "skills", module: "libraries", name: "readFile", id: library },
      { run, resource: "classifier", module: "classifiers", name: "classify", id: model },
      { run, resource: "classifier", module: "classifiers", name: "classify", id: model },
    ])
    expect(calls[2]?.args["state"]).toEqual({ feedback_item: item })

    expect(await f.t.query(f.component.tasks.get, { task: f.task })).toMatchObject({
      endedAs: "classified",
      fields: { classified: { skill: "collaboration", section, sectionConfidence: 1, kind: "repeat", kindConfidence: 0.8, jevModel: model } },
    })
    await f.launch()
    expect(f.created).toHaveLength(1)
    expect(f.removed).toEqual([worker])
  } finally {
    if (previousCloudUrl === undefined) delete process.env["CONVEX_CLOUD_URL"]
    else process.env["CONVEX_CLOUD_URL"] = previousCloudUrl
    await site.stop(true)
  }
})
