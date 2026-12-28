/**
 * JEV, TypeSafe AI's classification model: text plus typed questions in, a typed answer with its probabilities out. It
 * writes no text. Every classify, rank, route and judge step of this workflow asks Jev; only steps that must write text
 * call a generative model (`writer/`).
 *
 * The HTTP contract is TypeSafe's (https://docs.typesafe.ai/api/system-one.md): `POST /v1/systemone` with `model`, `state`
 * and `questions` keyed by our own names; each answer comes back under its question's key.
 */
import type { OutsideServiceUnavailable } from "./failure";
import { Context, Data, type Effect, Option, Predicate, Record, Schema } from "effect";

/** A yes-or-no question: its answer is the probability of yes. */
export interface YesNoQuestion {
  readonly type: "noul";
  /** The question, or an object of its parts (TypeSafe reads any fields: a question and a focus). */
  readonly instructions: string | Readonly<Record<string, string>>;
}

/** A question with named options, each with what it means. */
export interface ChoiceQuestion<Label extends string = string> {
  readonly type: "choice";
  readonly instructions: string;
  readonly criteria: Readonly<Record<Label, string>>;
}

export type JevQuestion = YesNoQuestion | ChoiceQuestion;

export interface ChoiceAnswer<Label extends string = string> {
  readonly choice: Label;
  readonly confidence: number;
  readonly probabilities: Readonly<Record<Label, number>>;
}

/** What one question gets back: the probability of yes, or the chosen option. */
export type AnswerOf<Q> = Q extends ChoiceQuestion<infer L> ? ChoiceAnswer<L> : Q extends YesNoQuestion ? number : never;

type Questions = Readonly<Record<string, JevQuestion>>;
/** Every question's answer, under the question's key. */
export type AnswersTo<Q extends Questions> = { readonly [K in keyof Q]: AnswerOf<Q[K]> };

export interface JevAnswers<Q extends Questions> {
  readonly answers: AnswersTo<Q>;
  /** The versioned model that answered, which may differ from the alias asked for. */
  readonly model: string;
  readonly inputTokens: number;
  readonly outputTokens: number;
}

const isChoiceAnswer = Schema.is(
  Schema.Struct({ choice: Schema.String, confidence: Schema.Finite, probabilities: Schema.Record(Schema.String, Schema.Finite) }),
);
/** Whether `answer` answers `question`: a probability, or one of the options it names. */
const isAnswered = ({ question, answer }: { readonly question: JevQuestion; readonly answer: unknown }): boolean =>
  question.type === "noul" ? Predicate.isNumber(answer) : isChoiceAnswer(answer) && Object.hasOwn(question.criteria, answer.choice);

/** The keys of the questions that `answers` leaves without an answer in the question's own form. */
export const unanswered = (questions: Questions, answers: object): ReadonlyArray<string> =>
  Object.entries(questions).flatMap(([key, question]) =>
    Option.exists(Record.get<string, unknown>({ ...answers }, key), (answer) => isAnswered({ question, answer })) ? [] : [key],
  );
export const answersEvery = <Q extends Questions>(questions: Q, answers: object): answers is AnswersTo<Q> => unanswered(questions, answers).length === 0;

export class JevError extends Data.TaggedError("JevError")<{ readonly reason: string }> {}

export interface IJev {
  /**
   * Asks every question about one `state` in one request; Jev evaluates them in parallel. Fails with
   * `OutsideServiceUnavailable` where Jev could not answer at all (unreachable, a 408, 429 or 5xx, or the model asked for
   * unknown to it, as on 2026-11-26), which the workflow platform counts as no try; with `JevError` for any other failure.
   */
  readonly ask: <Q extends Questions>(input: {
    readonly state: unknown;
    readonly questions: Q;
  }) => Effect.fn.Return<JevAnswers<Q>, JevError | OutsideServiceUnavailable>;
}

export class Jev extends Context.Service<Jev, IJev>()("Jev") {}
