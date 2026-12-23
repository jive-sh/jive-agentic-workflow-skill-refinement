import { AgentRunner, FileStore } from "./platform"
import { Effect } from "effect"
import { type WrittenReply } from "./ab"
import { opusGrade } from "./calibrate"
import { DRAFT_ROUNDS, roundFile } from "./draft-prompts"
import { RefinementMachine, jsonFile, readJson } from "./env"
import { actionPasses, type ActionVerdict, judgeOf, judgeQuestions, judgeState, REPLY_CRITERIA, verdictOf } from "./evals/cases"
import { Jev } from "./jev/interface"
import { askJev, guarded, JevSpend, RETRIES, step } from "./steps-shared"
import { shaOf } from "./skills/skill-text"

const WRITERS_AT_ONCE = 4

/** One reply's verdict, by its case kind's judge, as the round's file keeps it. */
export type Judged = { readonly caseId: string; readonly version: number; readonly sample: number; readonly pass: boolean; readonly score: number }
  & ({ readonly judge: "opus"; readonly verdict: ActionVerdict } | { readonly judge: "jev"; readonly answers: Readonly<Record<string, number>> })

/** Why each failing reply failed: the Opus judge's sentence, or the reply criteria Jev failed it on. Pure. */
export const failureReasons = (judged: ReadonlyArray<
  { readonly caseId: string; readonly version: number; readonly sample: number; readonly pass: boolean }
  & ({ readonly judge: "opus"; readonly verdict: ActionVerdict } | { readonly judge: "jev"; readonly answers: unknown })
>): ReadonlyArray<string> => judged.filter((j) => !j.pass).map((j) => {
  const failed = j.judge === "opus"
    ? j.verdict.why
    : `failed ${Object.entries(REPLY_CRITERIA).filter(([k, c]) => { const yes = (j.answers as Record<string, number>)[k] ?? 0; return (c.passesWhen === "yes" ? yes : 1 - yes) < 0.5 }).map(([k]) => k).join(", ")}`
  return `${j.caseId} ${j.version === 0 ? "current" : `candidate ${j.version}`} sample ${j.sample}: ${failed}`
})

/** Each version's passes, the cases it loses that the current text wins, and the winner. Pure. */
export const rank = (judged: ReadonlyArray<{ readonly caseId: string; readonly version: number; readonly pass: boolean; readonly score: number }>) => {
  const versions = [...new Set(judged.map((j) => j.version))].sort((a, b) => a - b)
  const caseIds = [...new Set(judged.map((j) => j.caseId))]
  const passesCase = (version: number, caseId: string) => {
    const samples = judged.filter((j) => j.version === version && j.caseId === caseId)
    return samples.filter((s) => s.pass).length * 2 > samples.length
  }
  const rows = versions.map((v) => ({
    version: v === 0 ? "current" : `candidate ${v}`,
    passes: caseIds.filter((c) => passesCase(v, c)).length,
    of: caseIds.length,
    score: judged.filter((j) => j.version === v).reduce((s, j) => s + j.score, 0),
    losesTo: v === 0 ? [] : caseIds.filter((c) => passesCase(0, c) && !passesCase(v, c)),
  }))
  const ownCase = caseIds.find((c) => c.startsWith("this item"))
  const eligible = versions.filter((v) => v !== 0 && rows[versions.indexOf(v)]!.losesTo.length === 0 && (ownCase === undefined || passesCase(v, ownCase)))
  const best = eligible.sort((a, b) => rows[versions.indexOf(b)]!.passes - rows[versions.indexOf(a)]!.passes || rows[versions.indexOf(b)]!.score - rows[versions.indexOf(a)]!.score)[0]
  const why = best === undefined
    ? `no candidate passes the item's own case without failing a case the current text passes (${rows.map((r) => `${r.version}: ${r.passes}/${r.of}`).join(", ")})`
    : `candidate ${best} passes ${rows[versions.indexOf(best)]!.passes} of ${caseIds.length} cases, the current text ${rows[0]!.passes}`
  return { rows, winner: best ?? null, why }
}

/**
 * Judge: each reply goes to its case kind's judge (an action case to the Opus judge, a reply case to Jev); the candidates
 * are ranked by passes. With no winner a second round drafts again, reading why each reply failed; the last round ends the
 * item. An earlier round's verdicts on the current text's replies stand: those replies are the same ones.
 */
export const judge = step.agent({
  activity: {
    title: "Judge the replies",
    description: "Compare Jev’s verdicts and the generative action grades to rank the candidates.",
    question: "Did a candidate win?",
  },
  endStates: ["winner", "draftAgain", "noWinner", "failed"],
  access: { services: [AgentRunner, Jev, FileStore, RefinementMachine] },
  retries: RETRIES,
  run: function* (task) {
    return yield* guarded(function* () {
      const round = task.fields.round
      const drafted = task.fields.draft
      if (drafted === null) return yield* Effect.fail("Draft has not run on this item")
      const written = yield* readJson<ReadonlyArray<WrittenReply>>(task.files, roundFile("replies", round))
      const spend = new JevSpend()
      const kept = task.fields.currentText
      const reuse = kept !== null && kept.sha === drafted.draftedOn
      const reused: ReadonlyArray<Judged> = reuse && kept !== null ? (yield* readJson<{ readonly judged: ReadonlyArray<Judged> }>(task.files, kept.verdicts)).judged.filter((j) => j.version === 0) : []
      const fresh: ReadonlyArray<Judged> = yield* Effect.forEach(written.filter((w) => reused.length === 0 || w.version !== 0), (w) => Effect.gen(function* (): Effect.fn.Return<Judged, unknown, AgentRunner | Jev> {
        if (judgeOf(w.case) === "opus") {
          const verdict = yield* opusGrade({ c: w.case, reply: w.reply })
          const pass = actionPasses(verdict)
          return { caseId: w.case.id, version: w.version, sample: w.sample, judge: "opus", verdict, pass, score: pass ? 1 : 0 }
        }
        const asked = yield* askJev(spend, { state: judgeState(w.case, w.reply), questions: judgeQuestions() })
        const answers = asked.answers as Readonly<Record<string, number>>
        return { caseId: w.case.id, version: w.version, sample: w.sample, judge: "jev", answers, ...verdictOf(answers) }
      }), { concurrency: WRITERS_AT_ONCE })
      const judged = [...reused, ...fresh]
      const ranked = rank(judged)
      const fileName = roundFile("judged", round)
      const file = jsonFile(fileName, { judged, ranked })
      const sha = shaOf(new TextDecoder().decode(file.bytes))
      const failures = failureReasons(judged)
      const why = ranked.winner === null && failures.length > 0 ? `${ranked.why}. Why replies failed: ${failures.join(" | ")}` : ranked.why
      const record = { file: fileName, sha, winner: ranked.winner, why }
      // The current text's replies and verdicts, kept for the next round when the same text is drafted on again.
      const currentText = { sha: drafted.draftedOn, replies: roundFile("replies", round), verdicts: fileName }
      const note = [why, spend.line].filter(Boolean).join("; ").slice(0, 4000)
      if (ranked.winner !== null) return { endState: "winner" as const, files: [file], fields: { ranked: record }, note }
      const last = round >= DRAFT_ROUNDS
      return {
        endState: last ? ("noWinner" as const) : ("draftAgain" as const),
        files: [file],
        fields: { ranked: record, previousWhy: why, currentText, ...(last ? {} : { round: round + 1 }) },
        note,
      }
    })
  },
})
