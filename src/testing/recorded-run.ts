import type { Resources, SelectedModel } from "@jive-sh/workflow-platform";
import { Array, Effect, Layer, Option, Record, Schema } from "effect";
import fs from "node:fs";
import path from "node:path";
import type { RefinementMachine } from "../env";
import { skillRefinement } from "../generated/skillRefinement";
import type { Jev } from "../jev/interface";
import { type AgentRunner, FileStore, Tasks } from "../platform";
import { modelGroups, resources } from "../refinement";

/** A task as the organization keeps it between two steps: its fields as JSON, and its files' text and its notes, oldest first. */
export const StoredTask = Schema.Struct({
  fields: Schema.String,
  files: Schema.Record(Schema.String, Schema.String),
  notes: Schema.Array(Schema.String),
});
export type StoredTask = typeof StoredTask.Type;

/** What one step left: the end state it reported, the fields as stored after it, and the files and notes it wrote. */
export const RecordedStep = Schema.Struct({ step: Schema.String, endState: Schema.String, ...StoredTask.fields });
export type RecordedStep = typeof RecordedStep.Type;

/** A task's fields as stored: null for a field no step has set. */
export const StoredFields = Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown));

/** The task as stored once a step has left what it did. */
export const taskAfter = (task: StoredTask, left: StoredTask): StoredTask => ({
  fields: left.fields,
  files: { ...task.files, ...left.files },
  notes: [...task.notes, ...left.notes],
});

/** What the platform gives a run of the task: its files, each under its own name, and no other task to read. */
const platformOf = (files: StoredTask["files"]) =>
  Layer.merge(
    Layer.succeed(FileStore, {
      *read({ name }) {
        return new TextEncoder().encode(yield* Effect.orDie(Effect.fromOption(Record.get(files, name))));
      },
      *write({ name }) {
        return yield* Effect.die(`the worker keeps ${name}, never the step`);
      },
    }),
    Layer.succeed(Tasks, {
      *find() {
        return [];
      },
    }),
  );

/**
 * Runs one step on a task as stored, the way the platform's worker does: it decodes the fields with the workflow's task
 * schema, lays what the step changed over them, encodes them all again and keeps each file the step wrote.
 */
export const runStoredStep = (input: {
  readonly step: string;
  readonly task: StoredTask;
  readonly maybeModelChoice: Option.Option<SelectedModel>;
  readonly services: Layer.Layer<Resources.Resources | RefinementMachine | AgentRunner | Jev>;
}) =>
  Effect.gen(function* () {
    const { step, task } = input;
    const schema = skillRefinement.task.fields;
    const runnable = yield* Effect.fromOption(Record.get(skillRefinement.runnableSteps, step));
    const fields = yield* Schema.decodeUnknownEffect(schema)(yield* Schema.decodeUnknownEffect(StoredFields)(task.fields));
    const classifier = modelGroups.checking.choices[0];
    const maybeBinding = Option.map(input.maybeModelChoice, ({ resource, model }) => {
      const [, { provider, type }] = Option.getOrThrow(Array.findFirst(Object.entries(resources), ([name]) => name === resource));
      return [resource, { provider, type, connection: "worker", instance: model }] as const;
    });
    const classifierBinding = { ...resources[classifier.resource], connection: "classifier", instance: classifier.model };
    const outcome = yield* Effect.provide(
      Effect.gen(() =>
        runnable.run({
          taskId: "task",
          fields,
          files: Object.keys(task.files).map((name) => ({ name, ref: name })),
          notes: task.notes.map((note) => ({ at: 0, workflow: skillRefinement.name, note })),
          lastFingerprint: Option.none(),
          maybeModelChoice: input.maybeModelChoice,
          resources: {
            ...Object.fromEntries(Option.toArray(maybeBinding)),
            ...(Option.isSome(maybeBinding) && runnable.access.resources.includes(classifier.resource) ? { [classifier.resource]: classifierBinding } : {}),
          },
          maybeAffinityBranch: Option.none(),
          maybeGitCheckout: Option.none(),
        }),
      ),
      Layer.merge(input.services, platformOf(task.files)),
    );
    const changed = Option.getOrElse(outcome.maybeFields, () => ({}));
    const encoded = yield* Schema.encodeUnknownEffect(schema)({ ...fields, ...changed });
    const left: RecordedStep = {
      step,
      endState: outcome.endState,
      fields: JSON.stringify(encoded),
      files: Object.fromEntries(outcome.files.map(({ name, bytes }) => [name, new TextDecoder().decode(bytes)])),
      notes: Option.toArray(outcome.maybeNote),
    };
    return left;
  });

/** Where a task goes after `step` ended in `endState`, by the compiled workflow's lines. */
const placeAfter = ({ step, endState }: Pick<RecordedStep, "step" | "endState">) =>
  Option.getOrThrowWith(
    Array.findFirst(skillRefinement.graph.lines, ({ from }) => "step" in from && from.step === step && from.endState === endState),
    () => new Error(`no line leaves ${step} at ${endState}`),
  ).to;
/** The step it goes to; none at an end. */
export const stepAfter = (left: Pick<RecordedStep, "step" | "endState">): Option.Option<string> => {
  const place = placeAfter(left);
  return "step" in place ? Option.some(place.step) : Option.none();
};
/** The end it reaches. */
export const endAfter = (left: Pick<RecordedStep, "step" | "endState">): string => {
  const place = placeAfter(left);
  if ("step" in place) throw new Error(`${left.step} at ${left.endState} goes on to ${place.step}`);
  return place.end;
};

/** The text of every file under `folder`, by its path there, in the order of their names. */
export const textsUnder = (folder: string): Readonly<Record<string, string>> =>
  Object.fromEntries(
    fs
      .readdirSync(folder, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => path.join(entry.parentPath, entry.name))
      .sort()
      .map((file) => [path.relative(folder, file), fs.readFileSync(file, "utf8")]),
  );
