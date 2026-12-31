import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ComputeWorkerEnvironment, runComputeWorker } from "@jive-sh/workflow-platform/worker/compute-worker.js";
import { type IResourceCalls, type IWorkflowPlatformClient, PlatformCallFailed, TakenStep, WorkflowPlatformClient } from "@jive-sh/workflow-platform/worker/platform-client.js";
import { Effect, Option, Predicate, Schema, pipe } from "effect";
import { FetchHttpClient } from "effect/http";
import { bindings, classifyLauncherFixture, fixtureFileRef, fixtureModule, fixtureToken } from "./classify-launcher-fixture";
import { machine, model, workflow } from "./classify-launcher-workflow";
import { fakeGitHost } from "./fake-git-host";

const item = "His words: reply before running a tool.";
const rule = "Reply before running a tool.";
const section = "collaboration § Replies";
const decodeTaken = Schema.decodeUnknownEffect(Schema.OptionFromNullOr(TakenStep));

test("the platform-owned launcher runs real Classify with a bound classifier and Git repository", async () => {
  const repository = mkdtempSync(join(process.cwd(), ".classify-fixture-"));
  const previousCloudUrl = process.env["CONVEX_CLOUD_URL"];
  const fileReads: Array<{ token: string | null; run: string | null; ref: string | null }> = [];
  const activeRuns = new Set<string>();
  const archiveLinks = new Map<string, string>();
  const skill = join(repository, "collaboration");
  mkdirSync(skill);
  writeFileSync(join(skill, "SKILL.md"), `## Replies\n${rule}\n`);
  const git = fakeGitHost(repository);
  const site = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const url = new URL(request.url);
      const archive = archiveLinks.get(url.pathname + url.search);
      if (archive !== undefined && request.method === "GET") return git.fetch(archive);
      if (request.method !== "GET" || url.pathname !== "/worker/files") return new Response(null, { status: 404 });
      const token = request.headers.get("authorization");
      const run = url.searchParams.get("run");
      const ref = url.searchParams.get("ref");
      fileReads.push({ token, run, ref });
      if (token !== `Bearer ${fixtureToken}` || run === null || !activeRuns.has(run) || ref !== fixtureFileRef) {
        return new Response(null, { status: 403 });
      }
      return new Response(item);
    },
  });
  try {
    process.env["CONVEX_CLOUD_URL"] = site.url.origin;
    const f = await classifyLauncherFixture(site.url.origin);
    for (const name of Object.keys(bindings)) {
      f.bound.delete(name);
      await f.launch();
      expect(f.created).toEqual([]);
      f.bound.add(name);
    }
    f.permission.canRun = false;
    await f.launch();
    expect(f.created).toEqual([]);
    f.permission.canRun = true;

    await f.launch();
    expect(f.created).toHaveLength(1);
    const [launched] = f.created;
    if (launched === undefined) throw new Error("the launcher created no worker");
    const worker = `${launched.pool}/${launched.name}`;
    const environment = Schema.decodeUnknownSync(ComputeWorkerEnvironment)(launched.environment);
    expect(launched).toMatchObject(machine);
    expect(environment).toMatchObject({
      JIVE_ORGANIZATION_URL: site.url.origin,
      JIVE_ORGANIZATION_SITE_URL: site.url.origin,
      JIVE_WORKER_MODULE: "workers",
      JIVE_WORKER_TOKEN: fixtureToken,
      JIVE_WORKER_ID: worker,
      JIVE_WORKFLOW: workflow.name,
      JIVE_WORKFLOW_MODULE: fixtureModule,
      JIVE_COMPUTE_RESOURCE: "machines",
      JIVE_COMPUTE_STEP: Option.some("classify"),
    });

    const calls: Array<Parameters<IResourceCalls["call"]>[0]> = [];
    const takenRuns = new Map<string, NonNullable<Awaited<ReturnType<typeof f.take>>>["run"]>();
    const failures: string[] = [];
    const organization: IWorkflowPlatformClient = {
      *budgets() { return Option.none(); },
      *takeNext(input) {
        expect(input.worker).toBe(worker);
        expect(input.steps).toEqual([{ workflow: workflow.name, step: "classify" }]);
        const raw = yield* Effect.tryPromise({
          try: () => f.take({ worker: `compute:${input.worker}`, steps: [...input.steps], leaseMs: input.leaseMs }),
          catch: (cause) => new PlatformCallFailed({ call: "take", cause }),
        });
        const maybeTaken = yield* Effect.mapError(decodeTaken(raw), (cause) => new PlatformCallFailed({ call: "take", cause }));
        if (Option.isSome(maybeTaken) && raw !== null) {
          takenRuns.set(maybeTaken.value.run, raw.run);
          activeRuns.add(maybeTaken.value.run);
        }
        return Option.map(maybeTaken, (taken) => ({ ...taken, maybeResources: Option.some(bindings) }));
      },
      *complete(input) {
        const run = takenRuns.get(input.run);
        if (run === undefined || !activeRuns.has(input.run)) return yield* Effect.fail(new PlatformCallFailed({ call: "complete", cause: "no active fixture run" }));
        yield* Effect.tryPromise({
          try: () => f.t.mutation(f.component.worker.complete, {
            run,
            workflow: input.workflow,
            endState: input.endState,
            ...(input.fields === undefined ? {} : { fields: input.fields }),
          }),
          catch: (cause) => new PlatformCallFailed({ call: "complete", cause }),
        });
        activeRuns.delete(input.run);
      },
      *fail(input) { failures.push(input.error); },
      *heartbeat() {},
      heartbeatTarget: Option.none,
      *findTasks() { return []; },
      commentCalls: Option.none,
      resourceCalls() {
        return Option.some({
          *call(input) {
            calls.push(input);
            const refusal = (cause: unknown) => new PlatformCallFailed({ call: `${input.module}.${input.function}`, cause });
            if (!activeRuns.has(input.run) || !f.bound.has(input.resource) || Object.hasOwn(input.args, "id")) {
              return yield* Effect.fail(refusal("no bound resource for the active fixture run"));
            }
            if (input.resource === "skills" && input.module === "repositories" && ["defaultBranchHead", "archiveLink"].includes(input.function)) {
              const reply = yield* Effect.mapError(Effect.gen(() => git.resources.call(input)), refusal);
              if (Predicate.hasProperty(reply, "url") && typeof reply.url === "string") {
                const original = new URL(reply.url);
                const path = original.pathname + original.search;
                archiveLinks.set(path, reply.url);
                return { ...reply, url: site.url.origin + path };
              }
              return reply;
            }
            if (input.resource === "classifier" && input.module === "classifiers" && input.function === "classify") {
              const questions = input.args["questions"];
              const answers = Predicate.hasProperty(questions, "section")
                ? { section: { choice: section, confidence: 1, probabilities: { [section]: 1 } } }
                : { kind: { choice: "repeat", confidence: 0.8, probabilities: { new: 0.1, repeat: 0.8, correction: 0.1 } } };
              return { status: "classified", model, inputTokens: 10, outputTokens: 1, answers };
            }
            return yield* Effect.fail(refusal("unexpected resource call"));
          },
        });
      },
    };
    const ran = await Effect.runPromise(pipe(
      Effect.gen(() => runComputeWorker({
        environment,
        importWorkflowModule: async (specifier) => {
          expect(specifier).toBe(fixtureModule);
          return { workflow };
        },
      })),
      Effect.provideService(WorkflowPlatformClient, organization),
      Effect.provide(FetchHttpClient.layer),
    ));

    expect(ran).toBe(1);
    expect(failures).toEqual([]);
    const [run] = takenRuns.keys();
    expect(fileReads).toEqual([{ token: `Bearer ${fixtureToken}`, run, ref: fixtureFileRef }]);
    expect(calls.map(({ run, resource, module, function: name, args }) => ({ run, resource, module, name, fields: Object.keys(args).sort() }))).toEqual([
      { run, resource: "skills", module: "repositories", name: "defaultBranchHead", fields: [] },
      { run, resource: "skills", module: "repositories", name: "archiveLink", fields: ["ref"] },
      { run, resource: "classifier", module: "classifiers", name: "classify", fields: ["questions", "state"] },
      { run, resource: "classifier", module: "classifiers", name: "classify", fields: ["questions", "state"] },
    ]);
    expect(git.downloads).toEqual([git.head()]);
    expect(calls[2]?.args).toMatchObject({ state: { feedback_item: item }, questions: { section: { type: "choice", criteria: { [section]: rule } } } });
    expect(calls[3]?.args["state"]).toEqual({ feedback_item: item, the_section_now: rule });

    expect(await f.t.query(f.component.tasks.get, { task: f.task })).toMatchObject({
      endedAs: "classified",
      fields: { classified: { skill: "collaboration", section, sectionConfidence: 1, kind: "repeat", kindConfidence: 0.8, jevModel: model } },
    });
    await f.launch();
    expect(f.created).toHaveLength(1);
    expect(f.removed).toEqual([worker]);
  } finally {
    if (previousCloudUrl === undefined) delete process.env["CONVEX_CLOUD_URL"];
    else process.env["CONVEX_CLOUD_URL"] = previousCloudUrl;
    await site.stop(true);
    rmSync(repository, { recursive: true });
  }
});
