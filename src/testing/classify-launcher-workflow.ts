import { Resources, Workflow, type MachineSpec } from "@jive-sh/workflow-platform";
import { Effect, Option, Record, pipe } from "effect";
import { HttpClient, HttpClientError, HttpClientResponse } from "effect/http";
import { classifierClient } from "jive-resource-provider-classifier/client/index.ts";
import { RefinementMachine } from "../env";
import { answersEvery, Jev, JevError, type IJev } from "../jev/interface";
import { managedHost } from "../managed-host";
import { FileStore } from "../platform";
import { RepositorySkillFiles } from "../skills/repository-skill-files";
import { SkillFiles } from "../skills/skill-text";
import { SkillsRepository } from "../skills/skills-repository";
import { guarded } from "../steps-shared";
import { refinementTask } from "../task";

export const model = "fixture-jev";

export const machine = {
  image: "fixture.invalid/worker:1",
  command: ["bun", "run-worker.ts"],
  cpus: 1,
  memoryGib: 1,
  timeoutSeconds: 600,
  network: { kind: "none" },
  filesystems: [],
} satisfies MachineSpec;

/** Adapts the workflow's Jev questions to the released resource client on the taken run. */
const classifierFor = (resources: Resources.IResources): IJev => ({
  *ask({ state, questions }) {
    const answer = yield* pipe(
      classifierClient({ resource: "classifier" }).ask({
        state,
        questions: Record.map(questions, (question) =>
          question.type === "noul" ? question : { ...question, criteria: Record.map(question.criteria, Option.some) },
        ),
      }),
      Effect.provideService(Resources.Resources, resources),
      Effect.mapError((cause) => new JevError({ reason: "reason" in cause ? cause.reason : cause.message })),
    );
    if (!answersEvery(questions, answer.answers)) return yield* Effect.fail(new JevError({ reason: "invalid Classify answer" }));
    return { ...answer, answers: answer.answers };
  },
});

export const workflowName = "classifyLauncherProof";
export const classifyLauncherWorkflow = (fetchArchive: typeof fetch) =>
  Workflow.make({
    ...Workflow.WORKFLOW_DEFAULTS,
    name: workflowName,
    task: refinementTask,
    endStates: ["classified"],
    budgets: { agents: 0, cpu: 1 },
    resources: {
      machines: { provider: "compute", type: "worker", permissions: ["run"] },
      classifier: { provider: "classifier", type: "classifier", permissions: ["classify"] },
      skills: { provider: "git-host", type: "repository", permissions: ["read"] },
    },
    events: { arrive: { ...Workflow.EVENT_DEFAULTS, kind: "task" } },
    steps: (step) => ({
      classify: step.code({
        ...Workflow.STEP_DEFAULTS,
        maybeMachine: Option.some(machine),
        access: { ...Workflow.NO_ACCESS, services: [FileStore, Resources.Resources], resources: ["machines", "classifier", "skills"] },
        endStates: ["classified"],
        run: function* (task) {
          const classify = Effect.gen(function* () {
            const resources = yield* Resources.Resources;
            const denied = yield* Effect.flip(
              Effect.gen(() => resources.call({ resource: "outside-step", module: "repositories", function: "get", args: {} })),
            );
            if (denied.resource !== "outside-step") return yield* Effect.fail("the worker did not enforce the step's resource scope");
            const texts = new Map<string, string>();
            const cache = {
              *read(key: string) {
                return Option.fromUndefinedOr(texts.get(key));
              },
              *write({ key, text }: { key: string; text: string }) {
                texts.set(key, text);
              },
            };
            const archiveClient = HttpClient.make((request, url, signal) =>
              Effect.tryPromise({
                try: async () => HttpClientResponse.fromWeb(request, await fetchArchive(url, { method: request.method, signal })),
                catch: (cause) => new HttpClientError.HttpClientError({ reason: new HttpClientError.TransportError({ request, cause }) }),
              }),
            );
            const classified = yield* pipe(
              Effect.gen(function* () {
                const { runtime } = yield* managedHost({ task, key: "CLASSIFY", maybeCheckpoint: Option.none() });
                return yield* runtime.classify(task.fields.item);
              }),
              Effect.provideService(SkillFiles, new RepositorySkillFiles(new SkillsRepository(resources, archiveClient, cache))),
              Effect.provideService(Jev, classifierFor(resources)),
              Effect.provideService(RefinementMachine, {
                jevModel: model,
                maybeWriters: Option.none(),
                maybeBindings: Option.none(),
                cache,
                writerModel: "fixture-unused",
                name: "fixture-machine",
                now: () => 0,
                baselines: { replies: [], actions: [] },
              }),
            );
            return pipe(Workflow.outcome("classified"), Workflow.withFields({ classified: Option.some(classified) }));
          });
          return yield* guarded(function* () {
            return yield* classify;
          });
        },
      }),
    }),
    lines: [
      { ...Workflow.LINE_DEFAULTS, from: { event: "arrive" }, to: { step: "classify" } },
      { ...Workflow.LINE_DEFAULTS, from: { step: "classify", endState: "classified" }, to: { end: "classified" } },
    ],
  });
