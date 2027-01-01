import { AgentRunner as Agents, OutsideServiceUnavailable, Resources } from "@jive-sh/workflow-platform";
import { Array, Effect, Option, Record, Schema, String as Str } from "effect";
import { RefinementMachine, findOutsideFailure, type IRefinementMachine } from "./env";
import { CasesError, EvalCase, replayable } from "./evals/cases";
import { jevOn } from "./jev/impl";
import { AgentRunner, FileStore } from "./platform";
import { modelGroups, needsClassifier, refinementSteps, steps, type RefinementHost, type StepKey, type WriterSelection } from "./refinement";
import { resources } from "./refinement/models";
import type { InstallCheckpoint } from "./refinement/change";
import { fileJson } from "./json";
import { SkillFiles, type SkillFilesFailure } from "./skills/skill-text";
import type { SelectedModel } from "@jive-sh/workflow-platform";
import { JevSpend, type Task } from "./steps-shared";
import { SelectedWriter } from "./writer/impl";
import { connectorWriter } from "./writer/connector";
import { type IMeasuredWriter, type IWriter, type MachineSubscription, WriterError } from "./writer/interface";

const decodeJson = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));
const unavailable = (reason: string) =>
  new OutsideServiceUnavailable({
    service: "inference",
    reason,
    retryAt: Option.none(),
  });

/**
 * Resolve a claim before reading any skill. A connector binding never falls through to a machine subscription.
 */
export const writersForClaim = (
  input: {
    readonly machine: IRefinementMachine;
    readonly key: StepKey;
    /** The model the organization reserved for the claim. */
    readonly maybeChoice: Option.Option<SelectedModel>;
  },
  maybeConnectorBinding: (typeof SelectedWriter.Service)["maybeConnectorBinding"] = Option.none(),
) =>
  Effect.gen(function* () {
    const { machine, key, maybeChoice } = input;
    const { maybeBindings } = machine;
    if (Option.isNone(maybeChoice)) {
      if (Option.isNone(maybeBindings)) return machine.maybeWriters;
      return yield* Effect.fail(unavailable("The claim has no model selection"));
    }
    const choice = maybeChoice.value;
    const group = modelGroups[steps[key].modelGroup];
    if (!choice.connector.trim() || !group.choices.some((c) => c.resource === choice.resource && c.model === choice.model)) {
      return yield* Effect.fail(unavailable("The selected model is outside the step's group"));
    }
    if (group.kind === "decision") return machine.maybeWriters;
    if (Option.isSome(maybeConnectorBinding)) {
      const binding = maybeConnectorBinding.value;
      if (
        binding.provider !== "agentic" ||
        binding.type !== "generative-inference" ||
        !binding.connection.trim() ||
        !binding.instance.trim() ||
        binding.instance === "*"
      ) {
        return yield* Effect.fail(unavailable("The selected subscription is not bound"));
      }
      const backend = connectorWriter(choice, binding);
      const pinned: WriterSelection<MachineSubscription> = { run: (use) => use(backend) };
      return Option.some(pinned);
    }
    const selection = yield* Effect.fromOption(
      Option.flatMap(maybeBindings, (bindings) => bindings.selectionFor(choice)),
      () => unavailable("The selected writer is no longer bound"),
    );
    const pinned: WriterSelection<MachineSubscription> = {
      run: (use) =>
        selection.run((backend) =>
          Effect.gen(function* () {
            if (backend.model !== choice.model) return yield* Effect.fail(unavailable("The writer model changed"));
            // A comparison can reuse replies only on the same public binding. Never persist a private account path.
            return yield* use({
              model: backend.model,
              provider: backend.provider,
              tool: JSON.stringify([choice.resource, choice.model, choice.connector]),
              write: (request) => backend.write(request),
            });
          }),
        ),
    };
    return Option.some(pinned);
  });

/** A managed claim gets only the services granted to that step. The worker meters each agent call. */
export const managedHost = (input: {
  readonly task: Task;
  readonly key: StepKey;
  /** What Judge saved for Install (`checkpointFor`). */
  readonly maybeCheckpoint: Option.Option<InstallCheckpoint>;
}) =>
  Effect.gen(function* () {
    const { task, key, maybeCheckpoint } = input;
    const files = yield* SkillFiles;
    const machine = yield* RefinementMachine;
    const maybeChoice = task.maybeModelChoice;
    const maybeBinding = Option.flatMap(maybeChoice, (choice) => Record.get(task.resources, choice.resource));
    if (Option.isSome(maybeChoice) && Option.isNone(maybeBinding)) return yield* Effect.fail(unavailable("The claim has no matching resource binding"));
    const maybeConnectorBinding = Option.filter(maybeBinding, (binding) => binding.connection !== "worker");
    const maybeWriters = yield* writersForClaim({ machine, key, maybeChoice }, maybeConnectorBinding);
    const classifier = modelGroups.checking.choices[0];
    const maybeJev = yield* Effect.gen(function* () {
      if (!needsClassifier(key) || Option.isNone(maybeChoice)) return Option.none();
      const declared = resources[classifier.resource];
      const maybeClassifier = Record.get(task.resources, classifier.resource);
      const isBound = Option.exists(
        maybeClassifier,
        ({ provider, type, connection, instance }) =>
          provider === declared.provider &&
          type === declared.type &&
          connection.trim() !== "" &&
          connection !== "worker" &&
          instance === classifier.model,
      );
      if (!isBound) {
        return yield* Effect.fail(
          new OutsideServiceUnavailable({
            service: classifier.resource,
            reason: "The run has no matching classifier connector grant",
            retryAt: Option.none(),
          }),
        );
      }
      return Option.some(jevOn(yield* Resources.Resources));
    });
    const store = yield* FileStore;
    const maybeRunner = yield* Effect.serviceOption(AgentRunner);
    const spend = new JevSpend();
    const writes = new Map<string, string>();
    const text = (name: string) =>
      Effect.gen(function* () {
        const maybeWritten = Option.fromUndefinedOr(writes.get(name));
        if (Option.isSome(maybeWritten)) return maybeWritten.value;
        const ref = yield* Effect.fromOption(
          Array.findFirst(task.files, (f) => f.name === name),
          () => "the task carries no file " + name,
        );
        return new TextDecoder().decode(yield* store.read(ref));
      });
    const writer: IWriter = {
      *write({ system, prompt }) {
        const runner = yield* Effect.fromOption(maybeRunner, () => new WriterError({ reason: "This activity was not granted a writer" }));
        const call = yield* Effect.mapError(
          Effect.gen(() => runner.run({ ...Agents.RUN_DEFAULTS, maybeInstructions: Option.some(system), prompt, files: [] })),
          (e) => Option.getOrElse(findOutsideFailure(e), () => new WriterError({ reason: e.message })),
        );
        return {
          text: call.output,
          spend: {
            model: call.agent,
            inputTokens: call.spend.fresh,
            cacheReadTokens: call.spend.cacheRead,
            cacheWriteTokens: call.spend.cacheWrite,
            outputTokens: call.spend.output,
            costUsd: call.spend.costUsd,
          },
        };
      },
    };
    const decode = Schema.decodeUnknownEffect(Schema.fromJsonString(EvalCase));
    const readCaseFiles = () =>
      Effect.gen(function* () {
        const cases: Array<{ readonly file: string; readonly evalCase: EvalCase }> = [];
        for (const { name, text } of yield* files.cases()) {
          if (!name.endsWith(".json")) continue;
          const evalCase = yield* Effect.mapError(decode(text), (e) => new CasesError({ reason: name + ": " + e.message }));
          if (replayable(evalCase)) cases.push({ file: name, evalCase });
        }
        return cases;
      });
    const cached = (file: string) => Effect.gen(() => machine.cache.read(file));
    /** One call through the agent runner, which meters it, on `backend`. */
    const metered = ({ backend, request }: { readonly backend: IMeasuredWriter; readonly request: Parameters<IWriter["write"]>[0] }) =>
      Effect.provideService(
        Effect.gen(() => writer.write(request)),
        SelectedWriter,
        { maybeChoice, maybeConnectorBinding, write: (input) => backend.write(input) },
      );
    const host: RefinementHost<never, CasesError | SkillFilesFailure, unknown, MachineSubscription> = {
      join: (...parts) => parts.filter(Str.isNonEmpty).join("/"),
      runFolder: () => "",
      evalCasesFolder: () => "cases",
      retiredCasesFolder: () => "retired",
      caseNames: () => Effect.gen(() => files.caseNames()),
      exists: (file) => Effect.map(cached(file), Option.isSome),
      readJson: (file) =>
        Effect.gen(function* () {
          return yield* decodeJson(file.startsWith("judge-calibration/") ? yield* Effect.fromOption(yield* cached(file)) : yield* text(file));
        }),
      writeJson: (file, value) =>
        Effect.gen(function* () {
          const encoded = fileJson(value);
          if (file.startsWith("judge-calibration/")) yield* machine.cache.write({ key: file, text: encoded });
          else writes.set(file, encoded);
        }),
      readCaseFiles,
      readCases: () => Effect.map(readCaseFiles(), (all) => all.map((c) => c.evalCase)),
      readCase: ({ file }) =>
        Effect.gen(function* () {
          return yield* Effect.mapError(decode(yield* files.caseText(file)), (e) => new CasesError({ reason: file + ": " + e.message }));
        }),
      recordCaseSection: (input) => Effect.gen(() => files.recordCaseSection(input)),
      retireCase: (input) => Effect.gen(() => files.retireCase(input)),
      recordJevSpend: (_, model, inputTokens, outputTokens) => Effect.sync(() => spend.add({ model, inputTokens, outputTokens })),
      // Draft calls the steps' own writer. A claim's one call still goes to the subscription the claim reserved.
      writeWithSpend: (_writer, _id, request) =>
        Option.match(
          Option.filter(maybeWriters, () => Option.isSome(maybeChoice)),
          {
            onNone: () => Effect.gen(() => writer.write(request)),
            onSome: (writers) => writers.run((backend) => metered({ backend, request })),
          },
        ),
      writeOnSubscription: (backend, _id, request) => metered({ backend, request }),
      unavailable: (service, reason) => new OutsideServiceUnavailable({ service, reason, retryAt: Option.none() }),
    };
    const earlier = task.fields.earlierTries && key === "DRAFT" ? yield* text("earlier-tries.md") : "";
    const runtime = refinementSteps({
      host,
      maybeCheckpoint,
      maybeWriters,
      folders: { local: "", skills: "" },
      models: { jev: Option.isSome(maybeJev) ? classifier.model : machine.jevModel },
      opusJudgeGrades: machine.baselines.replies,
      opusActionJudgeGrades: machine.baselines.actions,
      intake: { text: () => text("item.md"), recordInstalled: (_, record) => host.writeJson("installed.json", record) },
      platform: {
        tasks: {
          notesForAgent: () =>
            Effect.gen(function* () {
              return [earlier, ...task.notes.slice(-12).map((n) => "- " + n.note.slice(0, 600))].filter(Str.isNonEmpty).join("\n");
            }),
        },
      },
    });
    return { runtime, machine, files, text, writes, writer, spend, maybeJev };
  });
