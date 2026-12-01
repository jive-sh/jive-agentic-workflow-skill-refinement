import { expect, test } from "bun:test"
import { Effect } from "effect"
import { managedWorkerTurn } from "./managed-worker"
import { RefinementMachine } from "./env"
import { Jev } from "./jev/interface"
import { AgentRunner } from "./platform"
import { SkillFiles } from "./skills/skill-text"

test("a managed worker reads budgets and takes work through authenticated, origin-bound Convex calls", async () => {
  const calls: string[] = []
  const turn = managedWorkerTurn({
    deployment: new URL("https://destination.convex.cloud"),
    worker: "device",
    token: async () => "fixture-token",
    filesForRun: () => { throw new Error("No run was claimed") },
    request: (async (url: URL | string, init: RequestInit) => {
      expect(new URL(url).origin).toBe("https://destination.convex.cloud")
      expect(init.redirect).toBe("error")
      expect(new Headers(init.headers).get("authorization")).toBe("Bearer fixture-token")
      const call = JSON.parse(String(init.body))
      calls.push(call.path)
      if (call.path === "workers:take") expect(call.args[0]).toMatchObject({ worker: "device", leaseMs: 120_000 })
      return Response.json({ status: "success", value: call.path === "workers:budgets" ? [] : null })
    }) as typeof fetch,
  }).pipe(
    Effect.provideService(RefinementMachine, {} as never),
    Effect.provideService(Jev, {} as never),
    Effect.provideService(AgentRunner, {} as never),
    Effect.provideService(SkillFiles, {} as never),
  )
  expect(await Effect.runPromise(turn)).toEqual({ worked: false, installedTask: undefined })
  expect(calls).toEqual(["workers:budgets", "workers:take"])
})
