import { ConvexHttpClient } from "convex/browser"
import { makeFunctionReference } from "convex/server"
import { AgentRunner as Agents, computeResourcesOf, FileStore as Files, Tasks, type Workflow } from "@jive-sh/workflow-platform"
// The worker loop's own modules, not its index, whose file store needs `node:crypto`: this module is bundled into Convex
// with the workflows, from the package's root.
import { ConvexWorkflowPlatformClient, WORKER_FUNCTION_DEFAULTS, WorkflowPlatformClient } from "@jive-sh/workflow-platform/worker/platform-client.js"
import { WORKER_DEFAULTS, workOnce, type WorkerOptions } from "@jive-sh/workflow-platform/worker/worker.js"
import { Effect, Layer, Option } from "effect"
import { type IMachineCache, JUDGE_BASELINES, RefinementMachine, type IRefinementMachine } from "./env"
import { JevLive, type JevConfig } from "./jev/impl"
import { SkillSyncServiceFilesLive, type SkillSyncServiceRequest } from "./skills/skill-sync-service"
import { SelectedWriter, WriterLive } from "./writer/impl"
import { Writer, type MachineWriter } from "./writer/interface"

interface RunFiles {
  read(file: { readonly name: string; readonly ref: string }): Promise<Uint8Array>
  write(input: { readonly name: string; readonly bytes: Uint8Array }): Promise<{ readonly name: string; readonly ref: string }>
}

const functions = {
  ...WORKER_FUNCTION_DEFAULTS,
  take: makeFunctionReference<"mutation">("workers:take"),
  complete: makeFunctionReference<"mutation">("workers:complete"),
  fail: makeFunctionReference<"mutation">("workers:fail"),
  heartbeat: makeFunctionReference<"mutation">("workers:heartbeat"),
  findTasks: makeFunctionReference<"query">("workers:findTasks"),
  maybeBudgets: Option.some(makeFunctionReference<"query">("workers:budgets")),
}

/**
 * The daemon resolves the organization's selected writer on this machine and supplies its sign-in to the
 * skill-sync service, which the steps read from and Install writes through.
 */
export const managedWorkerServices = (input: {
  readonly machine: IRefinementMachine
  readonly skillSync: SkillSyncServiceRequest
  readonly jev: JevConfig
  readonly writer: MachineWriter
  readonly writeTranscript: RunFiles["write"]
}) => Layer.mergeAll(
  Layer.succeed(RefinementMachine, {
    ...input.machine,
    jevModel: input.jev.model,
    bindings: { forChoice: input.writer.forChoice, jevConnector: input.jev.connector },
  }),
  JevLive(input.jev),
  SkillSyncServiceFilesLive({ request: input.skillSync, cache: input.machine.cache }),
  Layer.effect(Agents.AgentRunner, Effect.gen(function* () {
    const writer = yield* Writer
    const runner = (bound?: Agents.BoundInference): Agents.IAgentRunner => ({
      maybeForResource: Option.none(),
      *run(call) {
        if (call.files.length > 0 || call.tools.kind !== "none") {
          return yield* Effect.fail(new Agents.AgentRunFailed({ cause: "Skill refinement only supports agent calls without tools or attached files" }))
        }
        const selection = yield* Effect.serviceOption(SelectedWriter)
        const choice = Option.getOrUndefined(selection)?.choice
        if (bound && (!choice || bound.binding.connection !== "worker" || choice.resource !== bound.resource ||
            !Option.contains(bound.maybeModel, choice.model) || choice.model !== bound.binding.instance)) {
          return yield* Effect.fail(new Agents.AgentRunFailed({ cause: "The writer does not match this worker's model grant" }))
        }
        const selected = Option.getOrElse(selection, () => writer)
        const instructions = Option.getOrUndefined(call.maybeInstructions)
        const written = yield* Effect.gen(() => selected.write({ system: instructions ?? "", prompt: call.prompt })).pipe(
          Effect.mapError((cause) => new Agents.AgentRunFailed({ cause })),
        )
        const transcript = yield* Effect.tryPromise({
          try: () => input.writeTranscript({
            name: "agent-" + crypto.randomUUID() + ".json",
            bytes: new TextEncoder().encode(JSON.stringify({ instructions, prompt: call.prompt, reply: written.text })),
          }),
          catch: (cause) => new Agents.AgentRunFailed({ cause }),
        })
        return {
          output: written.text,
          agent: choice?.model ?? written.spend.model,
          maybeUsage: Option.fromUndefinedOr(written.spend.usage),
          transcript,
          stoppedAtTurnLimit: false,
          spend: { fresh: written.spend.inputTokens, cacheWrite: written.spend.cacheWriteTokens, cacheRead: written.spend.cacheReadTokens, output: written.spend.outputTokens, requests: 1, costUsd: written.spend.costUsd },
        }
      },
    })
    return { ...runner(), maybeForResource: Option.some(runner) } satisfies Agents.IAgentRunner
  })).pipe(Layer.provide(WriterLive(input.writer))),
)

/**
 * The steps a long-lived machine takes: every code and agent step but those on a compute resource, which the
 * organization's launcher runs on machines of their own. Pure.
 */
export const longLivedSteps = (workflows: ReadonlyArray<Workflow.WorkflowDefinition<any, any, any>>) => workflows.flatMap((workflow) => {
  const onCompute = new Set(computeResourcesOf(workflow.graph).flatMap((r) => r.steps))
  return Object.keys(workflow.runnableSteps).filter((step) => !onCompute.has(step)).map((step) => ({ workflow: workflow.name, step }))
})

/** A single platform turn. The daemon supplies machine services and a fresh token for each request. */
export const managedWorkerTurn = (input: {
  readonly deployment: URL
  readonly worker: string
  readonly modelOffers?: Option.Option.Value<WorkerOptions["maybeModelOffers"]>
  readonly token: () => Promise<string>
  readonly filesForRun: (run: string) => RunFiles
  readonly request?: typeof fetch
}) => Effect.gen(function* () {
  if (input.deployment.protocol !== "https:" || input.deployment.username || input.deployment.password) {
    return yield* Effect.fail(new Error("Worker requires a configured HTTPS deployment"))
  }
  const origin = input.deployment.origin
  const { workflows } = yield* Effect.promise(() => import("./generated/workflows"))
  const request = input.request ?? fetch
  const client = new ConvexHttpClient(origin, {
    logger: false,
    fetch: (async (url: string | URL | Request, init?: RequestInit) => {
      const target = new URL(url instanceof Request ? url.url : url)
      if (target.origin !== origin) throw new Error("Worker request left the configured deployment")
      const headers = new Headers(init?.headers)
      headers.set("authorization", "Bearer " + await input.token())
      return request(url, { ...init, headers, redirect: "error", signal: AbortSignal.timeout(15_000) })
    }) as typeof fetch,
  })
  let files: RunFiles | undefined
  let installed = false
  class WorkerClient extends ConvexWorkflowPlatformClient {
    override heartbeatTarget() { return Option.none() }
    override *takeNext(args: Parameters<ConvexWorkflowPlatformClient["takeNext"]>[0]) {
      const packageVersions = Object.fromEntries(workflows.map(workflow => [workflow.name, Option.getOrThrow(workflow.package).version]))
      const offer = { ...args, packageVersions }
      const maybeTaken = yield* super.takeNext(offer)
      if (Option.isSome(maybeTaken)) files = input.filesForRun(maybeTaken.value.run)
      return maybeTaken
    }
    override *complete(args: Parameters<ConvexWorkflowPlatformClient["complete"]>[0]) {
      yield* super.complete(args)
      installed = args.workflow === "skillRefinement" && args.endState === "installed"
    }
  }
  const requireFiles = () => {
    if (files === undefined) throw new Error("Worker turn has no claimed run")
    return files
  }
  const result = yield* Effect.gen(() => workOnce({
    ...WORKER_DEFAULTS,
    worker: input.worker,
    workflows,
    maybeSteps: Option.some(longLivedSteps(workflows)),
    leaseMs: 120_000,
    // With no accounts to offer the worker can still take timer turns.
    maybeModelOffers: Option.some(input.modelOffers ?? function* () { return [] }),
  })).pipe(
    Effect.provideService(WorkflowPlatformClient, new WorkerClient(client, functions)),
    // The platform replaces this with its run-bound Tasks service after claiming a step.
    Effect.provideService(Tasks.Tasks, {
      *find() { return yield* Effect.fail(new Tasks.TasksCallFailed({ cause: "Worker turn has no claimed run" })) },
    }),
    Effect.provideService(Files.FileStore, {
      *read(file) {
        return yield* Effect.tryPromise({ try: () => requireFiles().read(file), catch: (cause) => new Files.FileStoreError({ file: file.name, cause }) })
      },
      *write(file) {
        return yield* Effect.tryPromise({ try: () => requireFiles().write(file), catch: (cause) => new Files.FileStoreError({ file: file.name, cause }) })
      },
    }),
  )
  return {
    worked: result._tag === "Ran",
    installedTask: result._tag === "Ran" && result.outcome === "completed" && installed ? result.taken.task.id : undefined,
  }
})

/** A cache in a folder of the machine (`root`), each key a file under it. Bun's own file calls, so no Node module is imported. */
export const folderCache = (root: string): IMachineCache => ({
  *read(key) {
    const file = Bun.file(`${root}/${key}`)
    return (yield* Effect.promise(() => file.exists())) ? Option.some(yield* Effect.promise(() => file.text())) : Option.none()
  },
  *write(input) {
    yield* Effect.promise(() => Bun.write(`${root}/${input.key}`, input.text))
  },
})

export const runManagedTurn = async (input: Parameters<typeof managedWorkerTurn>[0] & {
  /** The machine's folder for the workflow's caches, never synced. */
  readonly cacheRoot: string
  readonly skillSync: SkillSyncServiceRequest
  readonly jev: JevConfig
  readonly writer: MachineWriter
}) => {
  let files: RunFiles | undefined
  return Effect.runPromise(managedWorkerTurn({
    ...input,
    filesForRun: (run) => { files = input.filesForRun(run); return files },
  }).pipe(Effect.provide(managedWorkerServices({
    machine: {
      cache: folderCache(input.cacheRoot), writers: input.writer.selection,
      jevModel: input.jev.model, writerModel: input.writer.runsOn,
      name: input.worker, now: () => Date.now() / 1000, baselines: JUDGE_BASELINES,
    },
    skillSync: input.skillSync,
    jev: input.jev,
    writer: input.writer,
    writeTranscript: async (transcript) => {
      if (files === undefined) throw new Error("Worker turn has no claimed run")
      return files.write(transcript)
    },
  }))))
}
