import { type AgentRunner, OutsideServiceUnavailable, Resources, type SelectedModel } from "@jive-sh/workflow-platform";
import { Effect, Option, Schema } from "effect";
import { shaOf } from "../skills/skill-text";
import { writerBillingFailure } from "./failure";
import { type MachineSubscription, WriterError } from "./interface";

const count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const amount = Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0));
const label = Schema.String.check(Schema.makeFilter((text: string) => text.trim().length > 0 && !/[\\/@\p{Cc}]/u.test(text)));
const charge = { provider: label, model: Schema.String };
const usage = Schema.Union([
  Schema.Struct({ ...charge, unit: Schema.Literal("usd"), value: amount }),
  Schema.Struct({
    ...charge,
    unit: Schema.Literal("percent"),
    subscription: label,
    window: label,
    value: Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 100 })),
  }),
]);
const generated = Schema.Struct({
  status: Schema.Literal("generated"),
  text: Schema.String,
  spend: Schema.Struct({
    model: Schema.String,
    inputTokens: count,
    cacheReadTokens: count,
    cacheWriteTokens: count,
    outputTokens: count,
    costUsd: amount,
  }),
  usage: Schema.OptionFromOptionalKey(Schema.Array(usage)),
});
const answer = Schema.Union([
  generated,
  Schema.Struct({ status: Schema.Literal("unavailable"), reason: Schema.String, retryAt: Schema.OptionFromOptionalKey(count) }),
  Schema.Struct({ status: Schema.Literal("refused"), reason: Schema.String }),
]);
const decode = Schema.decodeUnknownOption(answer, { onExcessProperty: "error" });
const invalid = () => new WriterError({ reason: "The model connector returned an invalid reply" });

/** The runner supplies the run's single-resource service. Only the platform may add the selected model, account and caller. */
export const connectorWriter = (choice: SelectedModel, binding: AgentRunner.BoundInference["binding"]): MachineSubscription => ({
  model: choice.model,
  provider: "agentic",
  // Reuse A/B baselines only on the same subscription. Keep raw binding IDs out of saved replies.
  tool: shaOf(JSON.stringify(["connector", choice.resource, choice.model, choice.connector, binding.connection, binding.instance])),
  *write({ system, prompt }) {
    const resources = yield* Effect.fromOption(
      yield* Effect.serviceOption(Resources.Resources),
      () => new WriterError({ reason: "The run has no connector grant" }),
    );
    const args = { system, prompt };
    // A refusal is the worker's or the organization's words about the request (its size over the cap among them), never
    // the connector's, and it is refused again on every try. A call that got no answer is an outage, whose transport error
    // stays out of the reason.
    const raw = yield* Effect.mapError(
      Effect.gen(() => resources.call({ resource: choice.resource, module: "inference", function: "generate", args })),
      (e) =>
        e._tag === "ResourceCallRefused"
          ? new WriterError({ reason: e.message })
          : new OutsideServiceUnavailable({ service: "inference", reason: "The model connector call got no answer", retryAt: Option.none() }),
    );
    // Neither a transport error nor a connector's raw reason is safe to put in a task, transcript or log.
    const reply = yield* Effect.fromOption(decode(raw), invalid);
    if (reply.status === "refused") {
      const failure = Option.getOrElse(
        writerBillingFailure("inference", reply.reason),
        () => new WriterError({ reason: "The model connector refused this run" }),
      );
      return yield* Effect.fail(failure);
    }
    if (reply.status === "unavailable") {
      return yield* Effect.fail(new OutsideServiceUnavailable({ service: "inference", reason: "The selected writer is unavailable", retryAt: reply.retryAt }));
    }
    if (reply.spend.model !== choice.model || Option.exists(reply.usage, (charges) => charges.some((entry) => entry.model !== choice.model))) {
      return yield* Effect.fail(invalid());
    }
    return { text: reply.text, spend: reply.spend, maybeUsage: reply.usage };
  },
});
