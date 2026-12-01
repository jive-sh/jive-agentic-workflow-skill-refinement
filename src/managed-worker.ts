import { ConvexHttpClient } from "convex/browser"
import { makeFunctionReference } from "convex/server"
import { AgentRunner as Agents, FileStore as Files, Tasks } from "@jive-sh/workflow-platform"
import { ConvexWorkflowPlatformClient, WorkflowPlatformClient, workOnce } from "@jive-sh/workflow-platform/worker/index.ts"
import { Effect, Layer, Option } from "effect"
import { JUDGE_BASELINES, RefinementMachine, type IRefinementMachine } from "./env"
import { JevLive, type JevConfig } from "./jev/impl"
import { SkillFilesLive, type SyncedSkills } from "./skills/skill-text"
import { WriterLive, type WriterConfig } from "./writer/impl"
import { Writer } from "./writer/interface"

interface RunFiles {
  read(file: { readonly name: string; readonly ref: string }): Promise<Uint8Array>
  write(input: { readonly name: string; readonly bytes: Uint8Array }): Promise<{ readonly name: string; readonly ref: string }>
}

const functions = {
  take: makeFunctionReference<"mutation">("workers:take"),
  complete: makeFunctionReference<"mutation">("workers:complete"),
  fail: makeFunctionReference<"mutation">("workers:fail"),
  heartbeat: makeFunctionReference<"mutation">("workers:heartbeat"),
  findTasks: makeFunctionReference<"query">("workers:findTasks"),
  budgets: makeFunctionReference<"query">("workers:budgets"),
}

/** The daemon supplies the same local skills, model configuration, and account it already uses. */
export const managedWorkerServices = (input: {
  readonly machine: IRefinementMachine
  readonly syncedSkills: SyncedSkills
  readonly jev: JevConfig
  readonly writer: WriterConfig
  readonly writeTranscript: RunFiles["write"]
}) => Layer.mergeAll(
  Layer.succeed(RefinementMachine, input.machine),
  JevLive(input.jev),
  SkillFilesLive({ root: input.machine.skillsRoot, syncedSkills: input.syncedSkills }),
  Layer.effect(Agents.AgentRunner, Effect.gen(function* () {
    const writer = yield* Writer
    return {
      *run(call) {
        if (call.files.length > 0 || (call.tools !== undefined && call.tools.kind !== "none")) {
          return yield* Effect.fail(new Agents.AgentRunFailed({ cause: "Skill refinement only supports agent calls without tools or attached files" }))
        }
        const written = yield* Effect.gen(() => writer.write({ system: call.instructions ?? "", prompt: call.prompt })).pipe(
          Effect.mapError((cause) => new Agents.AgentRunFailed({ cause })),
        )
        const transcript = yield* Effect.tryPromise({
          try: () => input.writeTranscript({
            name: "agent-" + crypto.randomUUID() + ".json",
            bytes: new TextEncoder().encode(JSON.stringify({ instructions: call.instructions, prompt: call.prompt, reply: written.text })),
          }),
          catch: (cause) => new Agents.AgentRunFailed({ cause }),
        })
        return {
          output: written.text,
          agent: written.spend.model,
          transcript,
          stoppedAtTurnLimit: false,
          spend: { fresh: written.spend.inputTokens, cacheWrite: written.spend.cacheWriteTokens, cacheRead: written.spend.cacheReadTokens, output: written.spend.outputTokens, requests: 1, costUsd: written.spend.costUsd },
        }
      },
    } satisfies Agents.IAgentRunner
  })).pipe(Layer.provide(WriterLive(input.writer))),
)

/** A single platform turn. The daemon supplies machine services and a fresh token for each request. */
export const managedWorkerTurn = (input: {
  readonly deployment: URL
  readonly worker: string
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
    override *take(args: Parameters<ConvexWorkflowPlatformClient["take"]>[0]) {
      const taken = yield* super.take(args)
      if (taken !== null) files = input.filesForRun(taken.run)
      return taken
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
  const result = yield* Effect.gen(() => workOnce({ worker: input.worker, workflows, leaseMs: 120_000 })).pipe(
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

export const runManagedTurn = async (input: Parameters<typeof managedWorkerTurn>[0] & {
  readonly skillsRoot: string
  readonly cacheRoot: string
  readonly syncedSkills: SyncedSkills
  readonly jev: JevConfig
  readonly writer: WriterConfig
}) => {
  let files: RunFiles | undefined
  return Effect.runPromise(managedWorkerTurn({
    ...input,
    filesForRun: (run) => { files = input.filesForRun(run); return files },
  }).pipe(Effect.provide(managedWorkerServices({
    machine: {
      skillsRoot: input.skillsRoot, cacheRoot: input.cacheRoot,
      jevModel: input.jev.model, writerModel: input.writer.model,
      name: input.worker, now: () => Date.now() / 1000, baselines: JUDGE_BASELINES,
    },
    syncedSkills: input.syncedSkills,
    jev: input.jev,
    writer: input.writer,
    writeTranscript: async (transcript) => {
      if (files === undefined) throw new Error("Worker turn has no claimed run")
      return files.write(transcript)
    },
  }))))
}
