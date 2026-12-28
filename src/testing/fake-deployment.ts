import { expect } from "bun:test";
import { Array, Option, Record, Schema } from "effect";

const Arguments = Schema.Record(Schema.String, Schema.Unknown);
const Call = Schema.fromJsonString(Schema.Struct({ path: Schema.String, args: Schema.Tuple([Arguments]) }));

export const DEPLOYMENT = "https://destination.convex.cloud";
export const TOKEN = "fixture-token";

/**
 * The organization's deployment as a worker reaches it: it gives out `maybeClaim`, as JSON, keeps every call, and answers
 * each call to a function in `refused` with that error.
 */
export const fakeDeployment = (maybeClaim: Option.Option<string>, refused: Readonly<Record<string, string>> = {}) => {
  const calls: Array<typeof Call.Type> = [];
  const answers: Readonly<Record<string, string>> = {
    "workers:budgets": "[]",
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
      const answer = Option.match(Record.get(refused, call.path), {
        onNone: () => `{"status":"success","value":${Option.getOrElse(Record.get(answers, call.path), () => "null")}}`,
        onSome: (errorMessage) => JSON.stringify({ status: "error", errorMessage }),
      });
      return new Response(answer, { headers: { "content-type": "application/json" } });
    },
    { preconnect: fetch.preconnect },
  );
  return {
    request,
    paths: () => calls.map(({ path }) => path),
    /** What the worker sent to the function `path`. */
    sentTo: (path: string) =>
      Option.getOrThrow(
        Option.map(
          Array.findFirst(calls, (call) => call.path === path),
          ({ args: [given] }) => given,
        ),
      ),
  };
};
