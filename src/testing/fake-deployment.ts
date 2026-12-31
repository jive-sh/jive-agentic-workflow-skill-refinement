import type { WorkflowBudgets } from "@jive-sh/workflow-platform/worker/platform-client.js";
import { expect } from "bun:test";
import { Array, Option, Record, Schema } from "effect";

const Arguments = Schema.Record(Schema.String, Schema.Unknown);
const Call = Schema.fromJsonString(Schema.Struct({ path: Schema.String, args: Schema.Tuple([Arguments]) }));

export const DEPLOYMENT = "https://destination.convex.cloud";
export const TOKEN = "fixture-token";

/** The organization's `resourceCall`, as a test answers it: what the run's call was, and the connector's answer. */
export type ResourceCallAnswer = (args: Readonly<Record<string, unknown>>) => Promise<unknown>;

/**
 * The organization's deployment as a worker reaches it: it gives out `maybeClaim`, as JSON, answers each resource call
 * with `maybeResourceCall`, `budgets` with each workflow's `budgets`, and each call to a function in `refused` with that
 * error, and keeps every call.
 */
export const fakeDeployment = (
  maybeClaim: Option.Option<string>,
  answering: {
    readonly maybeResourceCall: Option.Option<ResourceCallAnswer>;
    readonly refused: Readonly<Record<string, string>>;
    readonly budgets: WorkflowBudgets;
  } = {
    maybeResourceCall: Option.none(),
    refused: {},
    budgets: [],
  },
) => {
  const { maybeResourceCall, refused, budgets } = answering;
  const calls: Array<typeof Call.Type> = [];
  const answers: Readonly<Record<string, string>> = {
    "workers:budgets": JSON.stringify(budgets),
    ...Option.match(maybeClaim, { onNone: () => ({}), onSome: (claim) => ({ "workers:take": claim }) }),
  };
  const request = Object.assign(
    async (...[url, ...options]: Parameters<typeof fetch>) => {
      const sent: RequestInit = Object.assign({}, ...options);
      expect(new URL(String(url)).origin).toBe(DEPLOYMENT);
      expect(Option.fromUndefinedOr(sent.redirect)).toEqual(Option.some("error"));
      const headers = new Headers(Option.getOrThrow(Option.fromUndefinedOr(sent.headers)));
      expect(Option.fromNullOr(headers.get("authorization"))).toEqual(Option.some(`Bearer ${TOKEN}`));
      const call = Schema.decodeUnknownSync(Call)(Option.getOrThrow(Option.fromNullishOr(sent.body)));
      calls.push(call);
      const json = { "content-type": "application/json" };
      const maybeRefusal = Record.get(refused, call.path);
      if (Option.isSome(maybeRefusal)) return new Response(JSON.stringify({ status: "error", errorMessage: maybeRefusal.value }), { headers: json });
      if (call.path === "workers:resourceCall" && Option.isSome(maybeResourceCall)) {
        const [args] = call.args;
        const answered = await maybeResourceCall.value(args).then(
          (value) => ({ status: "success", value }),
          (e: unknown) => ({ status: "error", errorMessage: e instanceof Error ? e.message : String(e) }),
        );
        return new Response(JSON.stringify(answered), { headers: json });
      }
      const value = Option.getOrElse(Record.get(answers, call.path), () => "null");
      return new Response(`{"status":"success","value":${value}}`, { headers: json });
    },
    { preconnect: fetch.preconnect },
  );
  return {
    request,
    paths: () => calls.map(({ path }) => path),
    /** What the worker sent to the function `path`: the first call to it. */
    sentTo: (path: string) =>
      Option.getOrThrow(
        Option.map(
          Array.findFirst(calls, (call) => call.path === path),
          ({ args: [given] }) => given,
        ),
      ),
    /** What the worker sent to the function `path`, every call to it in order. */
    allSentTo: (path: string) => calls.filter((call) => call.path === path).map(({ args: [given] }) => given),
  };
};
