import { OutsideServiceUnavailable } from "@jive-sh/workflow-platform";
import { Option, Schema } from "effect";

const billingCode = Schema.Literal("credit_balance_exhausted");
const isBillingCode = Schema.is(billingCode);
const billingError = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ error: Schema.Union([Schema.Struct({ code: billingCode }), Schema.Struct({ type: billingCode })]) })),
);

/** Recognize explicit billing signals in a writer's failure reply before its diagnostic is withheld. */
export const writerBillingFailure = (service: "writer" | "inference", reason: string): Option.Option<OutsideServiceUnavailable> => {
  const diagnostic = reason.trim();
  const billing =
    /^HTTP 402(?: Payment Required)?(?::|$)/.test(diagnostic) ||
    isBillingCode(diagnostic) ||
    diagnostic === "Credit balance is too low" ||
    Option.isSome(billingError(diagnostic.replace(/^HTTP 429:\s*/, "")));
  return billing
    ? Option.some(new OutsideServiceUnavailable({ service, reason: "The writer's billing account needs attention", retryAt: Option.none() }))
    : Option.none();
};
