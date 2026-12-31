import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ComputeWorkerEnvironment, runComputeWorker } from "@jive-sh/workflow-platform/worker/compute-worker.js";
import {
  type IResourceCalls,
  type IWorkflowPlatformClient,
  PlatformCallFailed,
  TakenStep,
  WorkflowPlatformClient,
} from "@jive-sh/workflow-platform/worker/platform-client.js";
import { Array, Effect, Option, Predicate, Schema, pipe } from "effect";
import { FetchHttpClient } from "effect/http";
import { bindings, classifyLauncherFixture, fixtureFileRef, fixtureModule, fixtureToken } from "./classify-launcher-fixture";
import { classifyLauncherWorkflow, machine, model } from "./classify-launcher-workflow";
import { fakeGitHost } from "./fake-git-host";

const item = "His words: reply before running a tool.";
const rule = "Reply before running a tool.";
const section = "collaboration § Replies";
const decodeTaken = Schema.decodeUnknownEffect(TakenStep);

test("the platform-owned launcher runs real Classify with a bound classifier and Git repository", async () => {
  const repository = mkdtempSync(join(process.cwd(), ".classify-fixture-"));
  const maybePreviousCloudUrl = Option.fromUndefinedOr(process.env["CONVEX_CLOUD_URL"]);
  const fileReads: Array<{ token: string; run: string; ref: string }> = [];
  const activeRuns = new Set<string>();
  const skill = join(repository, "collaboration");
  mkdirSync(skill);
  writeFileSync(join(skill, "SKILL.md"), `## Replies\n${rule}\n`);
  const git = fakeGitHost(repository);
  const workflow = classifyLauncherWorkflow(git.fetch);
  const site = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const url = new URL(request.url);
      if (request.method !== "GET" || url.pathname !== "/worker/files") return new Response("", { status: 404 });
      const maybeRead = Option.all({
        token: Option.fromNullOr(request.headers.get("authorization")),
        run: Option.fromNullOr(url.searchParams.get("run")),
        ref: Option.fromNullOr(url.searchParams.get("ref")),
      });
      if (Option.isNone(maybeRead)) return new Response("", { status: 403 });
      const { token, run, ref } = maybeRead.value;
      fileReads.push(maybeRead.value);
      if (token !== `Bearer ${fixtureToken}` || !activeRuns.has(run) || ref !== fixtureFileRef) return new Response("", { status: 403 });
      return new Response(item);
    },
  });
  try {
    process.env["CONVEX_CLOUD_URL"] = site.url.origin;
    const f = await classifyLauncherFixture(site.url.origin, workflow);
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
    const launched = Option.getOrThrow(Array.head(f.created));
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
    const takenRuns = new Map<string, string>();
    const failures: string[] = [];
    const completionErrors: string[] = [];
    const takeErrors: string[] = [];
    const activity = { takes: 0, idleTakes: 0, completes: 0 };
    const organization: IWorkflowPlatformClient = {
      *budgets() {
        return Option.none();
      },
      *takeNext(input) {
        activity.takes++;
        expect(input.worker).toBe(worker);
        expect(input.steps).toEqual([{ workflow: workflow.name, step: "classify" }]);
        const takeFailed = (stage: string, cause: unknown) => {
          takeErrors.push(`${stage}: ${String(cause)}`);
          return new PlatformCallFailed({ call: "take", cause });
        };
        const maybeRaw = yield* Effect.tryPromise({
          try: async () => Option.fromNullishOr(await f.take({ worker: `compute:${input.worker}`, steps: [...input.steps], leaseMs: input.leaseMs })),
          catch: (cause) => takeFailed("component", cause),
        });
        if (Option.isNone(maybeRaw)) {
          activity.idleTakes++;
          return Option.none();
        }
        const taken = yield* Effect.mapError(decodeTaken(maybeRaw.value), (cause) => takeFailed("decode", cause));
        takenRuns.set(taken.run, maybeRaw.value.run);
        activeRuns.add(taken.run);
        return Option.some({ ...taken, maybeResources: Option.some(bindings) });
      },
      *complete(input) {
        activity.completes++;
        const maybeRun = Option.fromUndefinedOr(takenRuns.get(input.run));
        if (Option.isNone(maybeRun) || !activeRuns.has(input.run))
          return yield* Effect.fail(new PlatformCallFailed({ call: "complete", cause: "no active fixture run" }));
        yield* Effect.tryPromise({
          try: () =>
            f.t.mutation(f.component.worker.complete, {
              run: maybeRun.value,
              workflow: input.workflow,
              endState: input.endState,
              ...Option.match(Option.fromUndefinedOr(input.fields), { onNone: () => ({}), onSome: (fields) => ({ fields }) }),
            }),
          catch: (cause) => {
            completionErrors.push(String(cause));
            return new PlatformCallFailed({ call: "complete", cause });
          },
        });
        activeRuns.delete(input.run);
      },
      *fail(input) {
        failures.push(input.error);
      },
      *heartbeat() {},
      heartbeatTarget: Option.none,
      *findTasks() {
        return [];
      },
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
              return yield* Effect.mapError(
                Effect.gen(() => git.resources.call(input)),
                refusal,
              );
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
    const maybeRan = await Effect.runPromise(
      pipe(
        Effect.gen(() =>
          runComputeWorker({
            environment,
            importWorkflowModule: async (specifier) => {
              expect(specifier).toBe(fixtureModule);
              return { workflow };
            },
          }),
        ),
        Effect.provideService(WorkflowPlatformClient, organization),
        Effect.provide(FetchHttpClient.layer),
        Effect.timeoutOption("3 seconds"),
      ),
    );

    if (Option.isNone(maybeRan)) {
      const progress = {
        ...activity,
        fileReads: fileReads.length,
        calls: calls.length,
        downloads: git.downloads.length,
        completionErrors,
        takeErrors,
        failures,
      };
      throw new Error(`worker timed out: ${JSON.stringify(progress)}`);
    }
    expect(maybeRan.value).toBe(1);
    expect(activity).toEqual({ takes: 2, idleTakes: 1, completes: 1 });
    expect(failures).toEqual([]);
    const run = Option.getOrThrow(Array.head(Array.fromIterable(takenRuns.keys())));
    expect(fileReads).toEqual([{ token: `Bearer ${fixtureToken}`, run, ref: fixtureFileRef }]);
    expect(calls.map(({ run, resource, module, function: name, args }) => ({ run, resource, module, name, fields: Object.keys(args).sort() }))).toEqual([
      { run, resource: "skills", module: "repositories", name: "defaultBranchHead", fields: [] },
      { run, resource: "skills", module: "repositories", name: "archiveLink", fields: ["ref"] },
      { run, resource: "classifier", module: "classifiers", name: "classify", fields: ["questions", "state"] },
      { run, resource: "classifier", module: "classifiers", name: "classify", fields: ["questions", "state"] },
    ]);
    expect(git.downloads).toEqual([git.head()]);
    expect(Option.getOrThrow(Array.get(calls, 2)).args).toMatchObject({
      state: { feedback_item: item },
      questions: { section: { type: "choice", criteria: { [section]: rule } } },
    });
    expect(Option.getOrThrow(Array.get(calls, 3)).args["state"]).toEqual({ feedback_item: item, the_section_now: rule });

    expect(Option.getOrThrow(Option.fromNullOr(await f.t.query(f.component.tasks.get, { task: f.task })))).toMatchObject({
      endedAs: "classified",
      fields: { classified: { skill: "collaboration", section, sectionConfidence: 1, kind: "repeat", kindConfidence: 0.8, jevModel: model } },
    });
    await f.launch();
    expect(f.created).toHaveLength(1);
    expect(f.removed).toEqual([worker]);
  } finally {
    if (Option.isNone(maybePreviousCloudUrl)) delete process.env["CONVEX_CLOUD_URL"];
    else process.env["CONVEX_CLOUD_URL"] = maybePreviousCloudUrl.value;
    await site.stop(true);
    rmSync(repository, { recursive: true });
  }
});
