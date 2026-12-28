import { type AgentRunner as Agents, OutsideServiceUnavailable, type SelectedModel } from "@jive-sh/workflow-platform"
import { Cause, Effect, Exit, Layer, Option } from "effect"
import fs from "node:fs"
import path from "node:path"
import { type IRefinementMachine, RefinementMachine } from "../env"
import { skillRefinement } from "../generated/skillRefinement"
import { type IJev, Jev } from "../jev/interface"
import { AgentRunner, FileStore } from "../platform"
import { folderCache } from "../managed-worker"
import { SkillFiles, type SyncedSkills } from "../skills/skill-text"
import { SkillFilesLive, type PullWait } from "./skill-folder"
import type { RefinementFields } from "../task"

/**
 * The whole workflow in memory, for the tests: each step's own code runs on fakes of the services it declares, and the
 * compiled workflow's lines decide what comes next, as the platform does. Nothing here touches a deployment.
 */

export const RULE = "- Reply before any tool call."
export const BETTER = "- **Reply before any tool call.** BETTER-RULE"

/** The folder of the cache of the machine a test's steps run on, beside its skills folder (`setUp`), as `runItem` gives them. */
export const machineCacheFolder = (skillsRoot: string) => path.join(path.dirname(skillsRoot), "cache")
export const machineCache = (skillsRoot: string) => folderCache(machineCacheFolder(skillsRoot))

/** A skills folder with one skill, its cases and the skill that owns the process. */
export const setUp = (root: string, name: string) => {
  const skillsRoot = path.join(root, name, "skills")
  const skillDir = path.join(skillsRoot, "agentic-collaboration")
  const cases = path.join(skillDir, "evals", "cases")
  fs.mkdirSync(cases, { recursive: true })
  fs.mkdirSync(path.join(skillDir, "examples"), { recursive: true })
  fs.writeFileSync(path.join(skillDir, "SKILL.md"), `---\nname: agentic-collaboration\n---\n\n## 2. Replies\n${RULE}\n\n## 1. Feedback\n### Changing skills\n- Test before installing.\n`)
  fs.writeFileSync(path.join(skillDir, "history.md"), "# History\n")
  fs.mkdirSync(path.join(skillsRoot, "autonomous-skill-refinement"), { recursive: true })
  fs.writeFileSync(path.join(skillsRoot, "autonomous-skill-refinement", "SKILL.md"), "---\nname: autonomous-skill-refinement\n---\n\n## 3. What a good change is\n1. Improve the skills.\n")
  const action = { state_before: ["a thread is running"], wanted: "a reply first", went_wrong: "a tool call first" }
  fs.writeFileSync(path.join(cases, "case-01.json"), JSON.stringify({ id: "case-01", kind: "action", his_question: "status?", original_reply: "bad: ran a tool first", his_reaction: "reply first", action }))
  const intended = { facts: ["the build is green"], he_must_do: "nothing", intended_meaning: "the build is green" }
  fs.writeFileSync(path.join(cases, "case-02.json"), JSON.stringify({ id: "case-02", his_question: "is the build green?", original_reply: "bad: a wall of logs", his_reaction: "just tell me", intended }))
  fs.writeFileSync(path.join(cases, "good-01.json"), JSON.stringify({ id: "good-01", kind: "good", his_question: "is the build green?", original_reply: "GOOD: yes, green", his_reaction: "good", intended }))
  return { skillsRoot, skillFile: path.join(skillDir, "SKILL.md"), skillDir }
}

const POSITIVE = new Set(["meaning_match", "answer_first", "does_what_he_wanted"])
const NEGATIVE = new Set(["needs_history", "undefined_labels", "misleading_ambiguity", "too_long", "follow_up_needed", "adds_unasked", "keeps_what_he_rejected", "unstated_guess"])

/** Jev as the tests' fakes answer it: it places every item in section 2 and passes a reply that says GOOD. */
export const fakeJev = (input?: { readonly kept?: number; readonly calls?: string[] }): IJev => ({
  *ask(request) {
    const questions = request.questions as Record<string, { type: string }>
    const state = JSON.stringify(request.state)
    const good = state.includes("GOOD")
    input?.calls?.push(Object.keys(questions).join(","))
    const answers: Record<string, unknown> = {}
    for (const [key, question] of Object.entries(questions)) {
      if (key === "skill") answers[key] = { choice: "agentic-collaboration", confidence: 0.9, probabilities: { "agentic-collaboration": 0.9 } }
      else if (key === "contradicts") answers[key] = 0.1
      else if (key === "section") answers[key] = { choice: "agentic-collaboration § 2. Replies", confidence: 0.9, probabilities: { "agentic-collaboration § 2. Replies": 0.9, "agentic-collaboration § 1. Feedback › Changing skills": 0.1 } }
      else if (key === "kind") answers[key] = { choice: "repeat", confidence: 0.8, probabilities: {} }
      else if (key.startsWith("kept_")) answers[key] = input?.kept ?? 0.9
      else if (POSITIVE.has(key)) answers[key] = good ? 0.9 : 0.02
      else if (NEGATIVE.has(key)) answers[key] = good ? 0.1 : 0.9
      else if (question.type === "noul") answers[key] = 0.9
    }
    return { answers: answers as never, model: "jev-1.14.0", inputTokens: 100, outputTokens: 0 }
  },
})

export interface DraftOverrides {
  readonly candidates?: ReadonlyArray<{ readonly summary: string; readonly edits: ReadonlyArray<{ readonly find: string; readonly replace: string }> }>
  readonly example?: { readonly name: string; readonly text: string }
}

export const draftText = (overrides: DraftOverrides = {}): string =>
  JSON.stringify({
    candidates: overrides.candidates ?? [
      { summary: "makes the rule prominent", edits: [{ find: RULE, replace: BETTER }] },
      { summary: "edits text that is not there", edits: [{ find: "no such line", replace: "x" }] },
    ],
    history: '## Reply before any tool call\n2026-11-17: "reply first".',
    example: overrides.example ?? { name: "tool-call-before-reply.md", text: "# Tool call before the reply\n" },
    eval_case: { his_question: "status?", original_reply: "ran a tool", his_reaction: "reply first", state_before: ["a thread runs"], wanted: "a reply first", went_wrong: "a tool call first" },
  })

/** What a fake generative call answers; "LIMITED" is no subscription free, with the reset the machine's writer gives (`writerOn`). */
export type FakeWrite = (call: { readonly instructions: string; readonly prompt: string }) => string

/** The generative model as the tests answer it: candidate 1 makes a reply GOOD, the Opus judge passes GOOD. */
export const fakeWrite = (calls: string[] = []): FakeWrite => (call) => {
  if (call.prompt.startsWith("Grade what an agent decided")) {
    calls.push("judge")
    const good = call.prompt.includes("GOOD")
    return JSON.stringify({ does_what_he_wanted: good, adds_unasked: false, keeps_what_he_rejected: !good, unstated_guess: false, why: "fake" })
  }
  if (call.prompt.includes('Return only JSON: {"candidates"')) {
    calls.push("draft")
    return draftText()
  }
  calls.push("reply")
  return call.instructions.includes("BETTER-RULE") ? "GOOD reply first" : "bad: a tool call first"
}

const START: RefinementFields = {
  item: "2026-11-17T00-00-00-reply-first", machine: "testbox", round: 1, inputs: null, classified: null, chosenCases: null, draft: null,
  previousWhy: null, currentText: null, ranked: null, installed: null, earlierTries: false,
}

/** Runs one item through the workflow until it ends, or until `until` has run. */
export const runItem = async (input: {
  readonly skillsRoot: string
  readonly write: FakeWrite
  readonly modelChoice?: (step: string) => SelectedModel | undefined
  readonly agentRunner?: Agents.IAgentRunner
  readonly jev?: IJev
  readonly now?: () => number
  readonly machine?: Partial<IRefinementMachine>
  readonly syncedSkills?: SyncedSkills
  readonly pullWait?: PullWait
  /** The synced skills the steps read and install into; absent, the skills folder itself. */
  readonly skillFiles?: Layer.Layer<SkillFiles>
  readonly fields?: Partial<RefinementFields>
  readonly files?: Readonly<Record<string, string>>
  readonly startAt?: string
  readonly until?: string
  /** Runs before each step; a test changes the skill or a file here. */
  readonly before?: (step: string, store: Map<string, string>, files: ReadonlyArray<{ readonly name: string; readonly ref: string }>) => void
}) => {
  const store = new Map<string, string>()
  const files: Array<{ name: string; ref: string }> = []
  const put = (name: string, text: string) => {
    const ref = `file-${store.size}/${name}`
    store.set(ref, text)
    const at = files.findIndex((f) => f.name === name)
    if (at >= 0) files.splice(at, 1)
    files.push({ name, ref })
  }
  for (const [name, text] of Object.entries(input.files ?? { "item.md": 'His words: "reply first". What drew it: I ran a tool before replying.' })) put(name, text)
  const now = input.now ?? (() => Date.now() / 1000)
  const machine: IRefinementMachine = {
    cache: machineCache(input.skillsRoot),
    jevModel: "jev-latest",
    writerModel: "claude-opus-5-5",
    name: "testbox",
    now,
    baselines: { replies: [{ case: "case-02", pass: false }, { case: "good-01", pass: true }], actions: [{ case: "case-01", pass: false }] },
    ...input.machine,
  }
  const syncedSkills: SyncedSkills = input.syncedSkills ?? (async () =>
    ["agentic-collaboration", "autonomous-skill-refinement"].map((name) => ({ name, files: 9, editedAt: fs.statSync(path.join(input.skillsRoot, name, "SKILL.md")).mtimeMs, editedBy: "testbox" })))
  const services = Layer.mergeAll(
    Layer.succeed(RefinementMachine, machine),
    Layer.succeed(Jev, input.jev ?? fakeJev()),
    Layer.succeed(AgentRunner, input.agentRunner ?? {
      maybeForResource: Option.none(),
      *run(call: Agents.AgentRunInput) {
        const output = input.write({ instructions: Option.getOrElse(call.maybeInstructions, () => ""), prompt: call.prompt })
        if (output === "LIMITED") {
          const limited = new OutsideServiceUnavailable({ service: "claude", reason: "You've hit your weekly limit · resets Dec 2, 6am (UTC)", retryAt: Option.some(Date.parse("2026-12-02T06:00:00Z")) })
          return yield* Effect.fail({ _tag: "AgentRunFailed", cause: limited } as never)
        }
        return { output, agent: "claude", maybeUsage: Option.none(), transcript: { name: "t", ref: "t" }, stoppedAtTurnLimit: false, spend: { fresh: 3, cacheWrite: 0, cacheRead: 10, output: 5, requests: 1, costUsd: 0.01 } }
      },
    } as never),
    Layer.succeed(FileStore, {
      *write(file: { readonly name: string; readonly bytes: Uint8Array }) {
        put(file.name, new TextDecoder().decode(file.bytes))
        return files.find((f) => f.name === file.name)!
      },
      *read(file: { readonly ref: string }) {
        const text = store.get(file.ref)
        if (text === undefined) return yield* Effect.fail(`no file ${file.ref}`)
        return new TextEncoder().encode(text)
      },
    } as never),
    input.skillFiles ?? SkillFilesLive({ root: input.skillsRoot, syncedSkills, ...(input.pullWait === undefined ? {} : { pullWait: input.pullWait }) }),
  )
  let fields: RefinementFields = { ...START, ...input.fields }
  const trace: string[] = []
  const notes: string[] = []
  let at = input.startAt ?? "calibrate"
  for (let guard = 0; guard < 60; guard++) {
    trace.push(at)
    input.before?.(at, store, files)
    const step = (skillRefinement.runnableSteps as Record<string, { readonly run: (task: any) => Generator<any, any, any> }>)[at]!
    const exit = await Effect.runPromiseExit(Effect.provide(
      Effect.gen(() => step.run({ taskId: "t1", maybeModelChoice: Option.fromUndefinedOr(input.modelChoice?.(at)), fields, files: [...files], notes: notes.map((note) => ({ note })), lastFingerprint: Option.none(), resources: {} })),
      services,
    ) as Effect.Effect<{ readonly endState: string; readonly maybeFields: Option.Option<Partial<RefinementFields>>; readonly files: ReadonlyArray<{ readonly name: string; readonly bytes: Uint8Array }>; readonly maybeNote: Option.Option<string> }, unknown>)
    // A failed run stops here with what it failed with, as the worker reports it to the platform.
    if (Exit.isFailure(exit)) return { at, end: null, outcome: null, failure: Option.getOrUndefined(Cause.findErrorOption(exit.cause)), fields, files, trace, notes, store }
    const outcome = exit.value
    if (Option.isSome(outcome.maybeFields)) fields = { ...fields, ...outcome.maybeFields.value }
    for (const file of outcome.files) put(file.name, new TextDecoder().decode(file.bytes))
    if (Option.isSome(outcome.maybeNote)) notes.push(outcome.maybeNote.value)
    const done = (end: string | null) => ({ at, end, outcome: outcome.endState, failure: undefined, fields, files, trace, notes, store })
    if (input.until === at) return done(null)
    const line = skillRefinement.graph.lines.find((l) => "step" in l.from && l.from.step === at && l.from.endState === outcome.endState)
    if (line === undefined) throw new Error(`no line leaves ${at} at ${outcome.endState}`)
    if ("end" in line.to) return done(line.to.end)
    at = line.to.step
  }
  throw new Error("the item reached no end")
}
