/** One feedback item through the whole workflow, on fakes of the services its steps declare. */
import { afterAll, expect, test } from "bun:test";
import { activityOfGraph, MODEL_BINDING_DEFAULTS, OutsideServiceUnavailable, selectModel, type SelectedModel } from "@jive-sh/workflow-platform";
import { Array, Effect, Option, Record } from "effect";
import fs from "node:fs";
import path from "node:path";
import { RefinementMachine } from "./env";
import { skillRefinement } from "./generated/skillRefinement";
import { managedWorkerServices } from "./managed-worker";
import { AgentRunner } from "./platform";
import { modelGroups } from "./refinement";
import { SkillSyncServiceFilesLive, type SkillSyncServiceRequest } from "./skills/skill-sync-service";
import { shaOf } from "./skills/skill-text";
import { fakeSkillSyncService } from "./testing/fake-skill-sync-service";
import {
  answering,
  BARE_SERVICES,
  BARE_WRITER,
  BETTER,
  draftText,
  Ended,
  failureOf,
  fakeJev,
  type FakeWrite,
  fakeWrite,
  machineCache,
  RULE,
  RUN,
  runItem,
  setUp,
  Stopped,
} from "./testing/harness";
import { SelectedWriter } from "./writer/impl";

const root = path.join(import.meta.dir, "../.synctest", `workflow-${Date.now().toString(36)}`);
afterAll(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

const SKILL = "agentic-collaboration";
const OWNER = "autonomous-skill-refinement";
const CASES = `${SKILL}/evals/cases`;
const isDraft = (call: Parameters<FakeWrite>[0]) => call.prompt.includes('Return only JSON: {"candidates"');
const isGrade = (call: Parameters<FakeWrite>[0]) => call.prompt.startsWith("Grade what an agent decided");
const countOf = (calls: ReadonlyArray<string>, kind: string) => calls.filter((call) => call === kind).length;
/** The synced skills as the service at `request` holds them, read from the machine whose skills folder this is. */
const servedBy = ({ skillsRoot, request }: { readonly skillsRoot: string; readonly request: SkillSyncServiceRequest }) =>
  Option.some(SkillSyncServiceFilesLive({ cache: machineCache(skillsRoot), request }));

test("activity distinguishes feedback, requeues and timer turns without changing runnable kinds", () => {
  const activity = activityOfGraph(skillRefinement.graph);
  expect(activity.inputs).toContainEqual(expect.objectContaining({ name: "event", resource: "skill-sync", eventTypes: ["feedback"] }));
  expect(activity.inputs).toContainEqual(expect.objectContaining({ id: "request", name: "enqueue" }));
  expect(activity.inputs).toContainEqual(expect.objectContaining({ name: "timer", schedule: "Every 5 minutes" }));
  for (const id of ["classify", "choose", "retire", "install"]) {
    expect(activity.steps).toContainEqual(
      expect.objectContaining({
        id,
        kind: "decision",
        modelGroup: "checking",
        models: [expect.objectContaining({ kind: "classification", name: "jev-latest" })],
      }),
    );
    expect(skillRefinement.graph.steps).toContainEqual(expect.objectContaining({ id, kind: "code" }));
  }
  expect(activity.steps).toContainEqual(expect.objectContaining({ id: "draft", title: "Propose skill edits" }));
  expect(activity.steps).toContainEqual(expect.objectContaining({ id: "judge", kind: "agent" }));
  expect(activity.steps).toContainEqual(expect.objectContaining({ id: "requeueDue", effects: [{ op: "enqueue", target: skillRefinement.name }] }));
  expect(activity.edges).toContainEqual(expect.objectContaining({ from: "judge", to: "draft", guard: "Try another draft" }));
});

test("one item is classified, drafted, A/B tested, judged and installed, its record kept", async () => {
  const { skillsRoot, skillFile, skillDir } = setUp(root, "installs");
  const calls: string[] = [];
  const done = await runItem({ ...RUN, skillsRoot, write: fakeWrite(calls) });
  expect(done.trace).toEqual(["calibrate", "classify", "draft", "choose", "retire", "ab", "judge", "install"]);
  expect(done.result).toEqual(Ended({ end: "installed" }));
  expect(JSON.parse(Option.getOrThrow(Record.get(done.task.files, "installed.json")))).toMatchObject({
    skills: [SKILL],
    authorizations: [],
    at: expect.any(String),
  });
  const skill = fs.readFileSync(skillFile, "utf8");
  expect(skill).toContain(BETTER);
  expect(fs.readFileSync(path.join(skillDir, "history.md"), "utf8")).toContain('"reply first"');
  expect(fs.existsSync(path.join(skillDir, "examples", "tool-call-before-reply.md"))).toBe(true);
  expect(fs.existsSync(path.join(skillDir, "evals", "cases", "case-03.json"))).toBe(true);
  // The record is the task's own, its files named within the synced skills, so it needs no particular machine.
  expect(done.fields["installed"]).toMatchObject({
    skill: SKILL,
    rebased: false,
    rule: "makes the rule prominent",
    files: [`${SKILL}/SKILL.md`, `${SKILL}/history.md`, `${SKILL}/examples/tool-call-before-reply.md`, `${CASES}/case-03.json`],
  });
  // Three chosen cases and the item's own, under the current text and the one candidate that applies, two samples each.
  expect(countOf(calls, "reply")).toBe(4 * 2 * 2);
  // Two action cases (case-01 and the item's own), two versions, two samples, and calibration's one grade of case-01's original.
  expect(countOf(calls, "judge")).toBe(2 * 2 * 2 + 1);
});

test("a judge that agrees with the graded replies less often than the Opus judge did ends the item before any item call", async () => {
  const { skillsRoot } = setUp(root, "uncalibrated");
  const calls: string[] = [];
  const done = await runItem({ ...RUN, skillsRoot, write: fakeWrite(calls), jev: answering(fakeJev(), () => 0.5) });
  expect(done.result).toEqual(Ended({ end: "judgeNotCalibrated" }));
  expect(done.trace).toEqual(["calibrate"]);
  expect(countOf(calls, "draft")).toBe(0);
});

test("an action judge that passes a rejected original ends the item before any item call", async () => {
  const { skillsRoot } = setUp(root, "lenient-judge");
  const calls: string[] = [];
  const lenient = { does_what_he_wanted: true, adds_unasked: false, keeps_what_he_rejected: false, unstated_guess: false, why: "lenient" };
  const write: FakeWrite = (call) => (isGrade(call) ? JSON.stringify(lenient) : fakeWrite(calls)(call));
  const done = await runItem({ ...RUN, skillsRoot, write });
  expect(done.result).toEqual(Ended({ end: "judgeNotCalibrated" }));
  expect(calls).toEqual([]);
});

test("with no winner, Draft writes again from why each reply failed, on the same case, and only the new candidates are written and judged", async () => {
  const { skillsRoot } = setUp(root, "second-round");
  const calls: string[] = [];
  const prompts: string[] = [];
  const write: FakeWrite = (call) => {
    if (!isDraft(call)) return fakeWrite(calls)(call);
    prompts.push(call.prompt);
    calls.push("draft");
    // The first round's candidates change nothing a reply sees; the second's make it GOOD.
    return prompts.length === 1
      ? draftText({ candidates: [{ summary: "a change that helps nothing", edits: [{ find: RULE, replace: `${RULE} Always.` }] }] })
      : JSON.stringify({ candidates: [{ summary: "makes the rule prominent", edits: [{ find: RULE, replace: BETTER }] }] });
  };
  const done = await runItem({ ...RUN, skillsRoot, write });
  expect(done.result).toEqual(Ended({ end: "installed" }));
  expect(done.trace).toEqual(["calibrate", "classify", "draft", "choose", "retire", "ab", "judge", "draft", "ab", "judge", "install"]);
  expect(prompts).toEqual([expect.any(String), expect.stringContaining("Why none of them won")]);
  expect(prompts).toEqual([expect.any(String), expect.stringContaining("a tool call first")]);
  // Round 2 writes only its own candidate; the current text's replies and verdicts come from round 1.
  expect(countOf(calls, "reply")).toBe(4 * 2 * 2 + 4 * 2 * 1);
});

test("a later draft that rewrites another section has cases chosen for every section so far", async () => {
  const { skillsRoot } = setUp(root, "more-sections");
  const always = { find: RULE, replace: `${RULE} Always.` };
  const tests = { find: "- Test before installing.", replace: "- Test before installing anything." };
  const concise = { skill: OWNER, find: "Improve the skills.", replace: "Improve the skills. Keep them concise." };
  const drafts = [
    draftText({ candidates: [{ summary: "a change that helps nothing", edits: [always, tests] }] }),
    JSON.stringify({ candidates: [{ summary: "makes the rule prominent", edits: [{ find: RULE, replace: BETTER }, concise] }] }),
  ];
  const write: FakeWrite = (call) => (isDraft(call) ? Option.getOrThrow(Option.fromUndefinedOr(drafts.shift())) : fakeWrite()(call));
  const done = await runItem({ ...RUN, skillsRoot, write });
  expect(done.result).toEqual(Ended({ end: "installed" }));
  const { entries } = JSON.parse(Option.getOrThrow(Record.get(done.task.files, "progress.json")));
  const first = [`${SKILL} § 2. Replies`, `${SKILL} § 1. Feedback › Changing skills`];
  expect(entries).toContainEqual({ key: "CHOOSE", value: expect.objectContaining({ sections: first }) });
  expect(entries).toContainEqual({ key: "CHOOSE", value: expect.objectContaining({ sections: [...first, `${OWNER} § 3. What a good change is`] }) });
});

test("a candidate that deletes a rule no synced skill states after it is never tested or installed, and the next Draft reads why", async () => {
  const { skillsRoot, skillFile } = setUp(root, "deletes-a-rule");
  const before = fs.readFileSync(skillFile, "utf8");
  const prompts: string[] = [];
  const write: FakeWrite = (call) => {
    if (isGrade(call)) return fakeWrite()(call);
    if (!isDraft(call)) return "a reply";
    prompts.push(call.prompt);
    return draftText({ candidates: [{ summary: "moves the rule to another skill", edits: [{ find: `${RULE}\n`, replace: "" }] }] });
  };
  // Jev finds the replacement no longer requires what it deleted.
  const jev = answering(fakeJev(), ({ key, answer }) => (key.startsWith("kept_") ? 0.1 : answer));
  const done = await runItem({ ...RUN, skillsRoot, write, jev });
  expect(done.result).toEqual(Ended({ end: "noCandidate" }));
  expect(done.trace).toEqual(["calibrate", "classify", "draft", "draft"]);
  expect(prompts).toEqual([expect.any(String), expect.stringContaining("it deletes a rule no synced skill states after it, which needs his yes")]);
  expect(fs.readFileSync(skillFile, "utf8")).toBe(before);
});

test("words the item doesn't hold authorize no deletion of a rule, whatever the judge answers", async () => {
  const { skillsRoot, skillFile } = setUp(root, "invented-quote");
  const before = fs.readFileSync(skillFile, "utf8");
  const draft = draftText({ candidates: [{ summary: "deletes the rule", edits: [{ find: `${RULE}\n`, replace: "" }] }] });
  const invented = draft.replace('"edits"', '"authorization_quotes":["never reply first"],"edits"');
  const jev = answering(fakeJev(), ({ key, answer }) => (key.startsWith("kept_") ? 0.1 : answer));
  const done = await runItem({ ...RUN, skillsRoot, jev, write: (call) => (isDraft(call) ? invented : fakeWrite()(call)) });
  expect(done.result).toEqual(Ended({ end: "noCandidate" }));
  expect(fs.readFileSync(skillFile, "utf8")).toBe(before);
});

test("a winner over a size limit fails before Install is handed to any worker", async () => {
  const { skillsRoot, skillFile } = setUp(root, "over-a-limit");
  const before = fs.readFileSync(skillFile, "utf8");
  const draft = draftText().replace('"history":"', () => `"history":"${"h".repeat(12_001)}`);
  const done = await runItem({ ...RUN, skillsRoot, write: (call) => (isDraft(call) ? draft : fakeWrite()(call)) });
  expect(done.at).toBe("judge");
  expect(failureOf(done)).toBe("its history entry is too long");
  expect(fs.readFileSync(skillFile, "utf8")).toBe(before);
});

test("an install that meets another edit each time gives up after three tries and overwrites none", async () => {
  const { skillsRoot } = setUp(root, "always-raced");
  const service = fakeSkillSyncService(skillsRoot);
  const file = `${SKILL}/SKILL.md`;
  let edits = 0;
  const raceNext = () => {
    service.beforeNextWrite(() => {
      service.edit(file, `${service.held(file)}- Edit ${++edits}.\n`);
      raceNext();
    });
  };
  const done = await runItem({
    ...RUN,
    skillsRoot,
    maybeSkillFiles: servedBy({ skillsRoot, request: service.request }),
    before: (step) => {
      if (step === "install") raceNext();
    },
  });
  expect(failureOf(done)).toBe(`skill ${SKILL} changed while the change was being made on it`);
  expect(edits).toBe(3);
  expect(service.held(file)).toEndWith("- Edit 1.\n- Edit 2.\n- Edit 3.\n");
  expect(service.held(file)).not.toContain(BETTER);
});

test("a step no subscription was free for fails as an outside failure with the reset the machine's writer gives, and the item keeps what it has", async () => {
  const { skillsRoot } = setUp(root, "limited");
  const done = await runItem({ ...RUN, skillsRoot, write: (call) => (isDraft(call) ? "LIMITED" : fakeWrite()(call)) });
  expect(done.at).toBe("draft");
  const failure = failureOf(done);
  expect(failure).toBeInstanceOf(OutsideServiceUnavailable);
  expect(failure).toMatchObject({ service: "claude", retryAt: Option.some(Date.parse("2026-12-02T06:00:00Z")) });
  expect(done.fields["classified"]).toMatchObject({ skill: SKILL });
});

test("an edit made to the skill after Draft, outside the lines the winner replaces, is kept: the winner installs on top of it", async () => {
  const { skillsRoot, skillFile } = setUp(root, "rebased");
  const done = await runItem({
    ...RUN,
    skillsRoot,
    before: (step) => {
      if (step === "ab")
        fs.writeFileSync(skillFile, fs.readFileSync(skillFile, "utf8").replace("- Test before installing.", "- Test before installing, on every machine."));
    },
  });
  expect(done.result).toEqual(Ended({ end: "installed" }));
  const skill = fs.readFileSync(skillFile, "utf8");
  expect(skill).toContain(BETTER);
  expect(skill).toContain("- Test before installing, on every machine.");
  expect(done.fields["installed"]).toMatchObject({ rebased: true });
});

test("an edit made to the skill after Draft, to the lines the winner replaces, is never overwritten", async () => {
  const { skillsRoot, skillFile } = setUp(root, "conflict");
  const theirs = "- Reply before any tool call, and before any skill read.";
  const done = await runItem({
    ...RUN,
    skillsRoot,
    before: (step) => {
      if (step === "install") fs.writeFileSync(skillFile, fs.readFileSync(skillFile, "utf8").replace(RULE, theirs));
    },
  });
  expect(done.result).toEqual(Ended({ end: "noLongerApplies" }));
  expect(fs.readFileSync(skillFile, "utf8")).toContain(theirs);
  expect(fs.readFileSync(skillFile, "utf8")).not.toContain(BETTER);
});

test("a candidate that leaves the item's own case failing never wins", async () => {
  const { skillsRoot, skillFile } = setUp(root, "own-case");
  const before = fs.readFileSync(skillFile, "utf8");
  const write: FakeWrite = (call) => {
    if (isDraft(call)) return draftText();
    if (!isGrade(call)) return "GOOD reply first";
    // The item's own case never passes, whatever is written.
    const own = call.prompt.includes("a thread runs");
    const good = !own && call.prompt.includes("GOOD");
    const why = own ? "still a tool call first" : "ok";
    return JSON.stringify({ does_what_he_wanted: good, adds_unasked: false, keeps_what_he_rejected: !good, unstated_guess: false, why });
  };
  const done = await runItem({ ...RUN, skillsRoot, write });
  expect(done.result).toEqual(Ended({ end: "noWinner" }));
  expect(done.fields["ranked"]).toMatchObject({ why: expect.stringContaining("no candidate passes the item's own case") });
  expect(fs.readFileSync(skillFile, "utf8")).toBe(before);
});

test.each([
  { tampered: "draft.json", at: "judge" },
  { tampered: "draft.json", at: "install" },
  { tampered: "judged.json", at: "install" },
])("an item whose $tampered isn't the one its steps recorded when $at runs installs nothing", async ({ tampered, at }) => {
  const { skillsRoot, skillFile } = setUp(root, `tampered-${tampered}-${at}`);
  const before = fs.readFileSync(skillFile, "utf8");
  const done = await runItem({
    ...RUN,
    skillsRoot,
    before: (step, files) => {
      if (step !== at) return;
      const recorded = Option.getOrThrow(Option.fromUndefinedOr(files.get(tampered)));
      files.set(tampered, recorded.replace(/}$/, ',"note":"changed after it was recorded"}'));
    },
  });
  expect(done.at).toBe(at);
  expect(String(failureOf(done))).toContain("isn't the one");
  expect(fs.readFileSync(skillFile, "utf8")).toBe(before);
});

test("an install resumes after another worker lost the write response, without a second edit or case", async () => {
  const { skillsRoot } = setUp(root, "lost-write");
  const service = fakeSkillSyncService(skillsRoot);
  const maybeSkillFiles = servedBy({ skillsRoot, request: service.request });
  const ready = await runItem({ ...RUN, skillsRoot, maybeSkillFiles, maybeUntil: Option.some("judge") });
  expect(ready.result).toEqual(Stopped({ outcome: "winner" }));
  const resume = { ...RUN, skillsRoot, startAt: "install", fields: ready.fields, files: ready.task.files };
  let lost = false;
  const interrupted = await runItem({
    ...resume,
    maybeSkillFiles: servedBy({
      skillsRoot,
      request: async (...[at, ...options]) => {
        const response = await service.request(at, ...options);
        if (!lost && at === "/files") {
          lost = true;
          throw new Error("lost the write response");
        }
        return response;
      },
    }),
  });
  expect(String(failureOf(interrupted))).toContain("lost the write response");
  expect(service.held(`${SKILL}/SKILL.md`)).toContain(BETTER);
  for (let retry = 0; retry < 2; retry++) {
    const done = await runItem({ ...resume, maybeSkillFiles });
    expect(done.result).toEqual(Ended({ end: "installed" }));
  }
  expect(service.held(`${SKILL}/history.md`).split("## Reply before any tool call")).toHaveLength(2);
  expect(service.held(`${CASES}/case-03.json`)).toContain("reply first");
  expect(Object.keys(service.texts())).not.toContain(`${CASES}/case-04.json`);
});

test("one candidate changes two skills and retires only the contradicted example before A/B", async () => {
  const { skillsRoot } = setUp(root, "two-skills");
  const service = fakeSkillSyncService(skillsRoot);
  const original = service.held(`${OWNER}/SKILL.md`);
  const edits = [
    { find: RULE, replace: BETTER },
    { skill: OWNER, find: "Improve the skills.", replace: "Improve the skills. Keep them concise." },
  ];
  const draft = draftText({ candidates: [{ summary: "two edits", edits }] });
  const isContradicted = (key: string, state: string) => key === "contradicts" && state.includes("a tool call first");
  const done = await runItem({
    ...RUN,
    skillsRoot,
    write: (call) => (isDraft(call) ? draft : fakeWrite()(call)),
    maybeSkillFiles: servedBy({ skillsRoot, request: service.request }),
    jev: answering(fakeJev(), ({ key, state, answer }) => (isContradicted(key, state) ? 0.95 : answer)),
  });
  expect(done.result).toEqual(Ended({ end: "installed" }));
  expect(service.held(`${OWNER}/SKILL.md`)).toBe(original.replace("Improve the skills.", "Improve the skills. Keep them concise."));
  expect(service.held(`${SKILL}/SKILL.md`)).toContain(BETTER);
  expect(service.held(`${SKILL}/evals/retired/case-01.json`)).toContain("reply first");
  expect(Object.keys(service.texts())).not.toContain(`${CASES}/case-01.json`);
  expect(done.fields["chosenCases"]).toEqual(["case-02", "good-01"]);
});

test("a missing handover file blocks the draft before any writer sees incomplete context", async () => {
  const { skillsRoot } = setUp(root, "incomplete-handover");
  const calls: string[] = [];
  const done = await runItem({ ...RUN, skillsRoot, fields: { ...RUN.fields, earlierTries: true }, write: fakeWrite(calls) });
  expect(done.at).toBe("draft");
  expect(String(failureOf(done))).toContain("earlier-tries.md");
  expect(calls).not.toContain("draft");
});

test("a temporary Skill Sync outage leaves the item retryable with the service's reason", async () => {
  const { skillsRoot } = setUp(root, "unavailable-skill-sync");
  const maybeSkillFiles = servedBy({ skillsRoot, request: async () => new Response("busy", { status: 503 }) });
  const failure = failureOf(await runItem({ ...RUN, skillsRoot, maybeSkillFiles }));
  expect(failure).toBeInstanceOf(OutsideServiceUnavailable);
  expect(failure).toMatchObject({ service: "skill-sync", reason: expect.stringContaining("HTTP 503") });
});

test("a concurrent edit to a candidate's example survives the installer's outer retry", async () => {
  const { skillsRoot } = setUp(root, "example-race");
  const service = fakeSkillSyncService(skillsRoot);
  const example = `${SKILL}/examples/existing.md`;
  service.edit(example, "original");
  const rewritten = `"examples":[{"skill":"${SKILL}","name":"existing.md","text":"the draft"}],"edits"`;
  const done = await runItem({
    ...RUN,
    skillsRoot,
    maybeSkillFiles: servedBy({ skillsRoot, request: service.request }),
    write: (call) => (isDraft(call) ? draftText().replace('"edits"', rewritten) : fakeWrite()(call)),
    before: (step) => {
      if (step === "install") service.beforeNextWrite(() => service.edit(example, "newer edit"));
    },
  });
  expect(String(failureOf(done))).toContain("changed after the winner was chosen");
  expect(service.held(example)).toBe("newer edit");
});

test("another item taking the next case number never overwrites it or strands the winner", async () => {
  const { skillsRoot } = setUp(root, "case-race");
  const service = fakeSkillSyncService(skillsRoot);
  const other = service.held(`${CASES}/case-02.json`).replace("case-02", "case-03");
  const done = await runItem({
    ...RUN,
    skillsRoot,
    maybeSkillFiles: servedBy({ skillsRoot, request: service.request }),
    before: (step) => {
      if (step === "install") service.edit(`${CASES}/case-03.json`, other);
    },
  });
  expect(done.result).toEqual(Ended({ end: "installed" }));
  expect(service.held(`${CASES}/case-03.json`)).toBe(other);
  expect(service.held(`${CASES}/case-04.json`)).toContain(String(done.fields["item"]));
});

const CHECKING = { ...modelGroups.checking.choices[0], connector: "Classifier" };
const WRITER = { ...modelGroups.drafting.choices[0], connector: "Writer" };

/** A worker whose only subscription free is the group's last, and everything asked of it. */
const fallbackWorker = async () => {
  const selected = Option.getOrThrow(
    selectModel({
      group: modelGroups.drafting,
      resolve: ({ resource }) => Option.some({ ...MODEL_BINDING_DEFAULTS, icon: "", connector: "Backup", available: resource === "writer4" }),
    }),
  );
  expect(selected.index).toBe(3);
  const choice = { resource: selected.resource, model: selected.model, connector: selected.connector };
  const requested: SelectedModel[] = [];
  const selections: Array<typeof SelectedWriter.Service> = [];
  const calls: string[] = [];
  const transcripts: string[] = [];
  const reply = fakeWrite(calls);
  const backend = {
    tool: "private-account",
    provider: "codex",
    model: choice.model,
    *write({ system, prompt }: { readonly system: string; readonly prompt: string }) {
      selections.push(Option.getOrThrow(yield* Effect.serviceOption(SelectedWriter)));
      const spend = { model: choice.model, inputTokens: 2, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 3, costUsd: 0 };
      return { text: reply({ instructions: system, prompt }), spend, maybeUsage: Option.none() };
    },
  };
  const writers = { run: <A, E, R>(use: (one: typeof backend) => Effect.Effect<A, E, R>) => use(backend) };
  const services = managedWorkerServices({
    ...BARE_SERVICES,
    jev: { ...BARE_SERVICES.jev, maybeConnector: Option.some(CHECKING.connector) },
    writer: {
      ...BARE_WRITER,
      selectionFor: (offered) => {
        requested.push(offered);
        const isOffered = offered.connector === choice.connector && offered.resource === choice.resource && offered.model === choice.model;
        return Option.liftPredicate(writers, () => isOffered);
      },
    },
    writeTranscript: async ({ name }) => {
      transcripts.push(name);
      return { name, ref: name };
    },
  });
  const { maybeBindings, runner } = await Effect.runPromise(
    Effect.gen(function* () {
      return { maybeBindings: (yield* RefinementMachine).maybeBindings, runner: yield* AgentRunner };
    }).pipe(Effect.provide(services)),
  );
  const bind = Option.getOrThrow(runner.maybeForResource);
  const boundRunner = bind({
    resource: choice.resource,
    maybeModel: Option.some(choice.model),
    binding: { provider: "agentic", type: "generative-inference", connection: "worker", instance: choice.model },
    resources: {
      *call() {
        return yield* Effect.die("Device offers do not authorize remote calls");
      },
    },
  });
  const decisions = skillRefinement.graph.steps.filter((step) => Option.contains(Option.fromUndefinedOr(step.modelGroup), "checking")).map((step) => step.id);
  /** Every claim names a model, as the organization's do. */
  const claimed: Omit<Parameters<typeof runItem>[0], "skillsRoot"> = {
    ...RUN,
    machine: (machine) => ({ ...machine, maybeBindings }),
    write: () => {
      throw new Error("Unexpected unbound writer");
    },
    maybeAgentRunner: Option.some(boundRunner),
    modelChoice: (step) => Option.some(decisions.includes(step) ? CHECKING : choice),
  };
  return { claimed, runner, writers, choice, requested, selections, calls, transcripts };
};

test("a comparison without a model choice names none and still meters every reply", async () => {
  const { skillsRoot } = setUp(root, "legacy-comparison");
  const ready = await runItem({ ...RUN, skillsRoot, maybeUntil: Option.some("retire") });
  expect(ready.result).toEqual(Stopped({ outcome: "retired" }));
  const { runner, writers, selections, calls, transcripts } = await fallbackWorker();
  const done = await runItem({
    ...RUN,
    skillsRoot,
    machine: (machine) => ({ ...machine, maybeWriters: Option.some(writers) }),
    startAt: "ab",
    maybeUntil: Option.some("ab"),
    fields: ready.fields,
    files: ready.task.files,
    maybeAgentRunner: Option.some(runner),
  });
  expect(done.result).toEqual(Stopped({ outcome: "written" }));
  expect(calls.length).toBeGreaterThan(0);
  expect(selections).toHaveLength(calls.length);
  for (const selected of selections) expect(selected.maybeChoice).toEqual(Option.none());
  expect(transcripts).toHaveLength(calls.length);
});

test("a fallback claim uses only the offered connector for drafts, comparisons and action grades", async () => {
  const { skillsRoot } = setUp(root, "selected-writer");
  const { claimed, choice, requested, selections, calls, transcripts } = await fallbackWorker();
  const done = await runItem({ ...claimed, skillsRoot });
  expect(done.result).toEqual(Ended({ end: "installed" }));
  expect(requested).toEqual([choice, choice, choice, choice]);
  expect(selections).toHaveLength(calls.length);
  for (const selected of selections) expect(selected.maybeChoice).toEqual(Option.some(choice));
  expect(new Set(calls)).toEqual(new Set(["draft", "reply", "judge"]));
  expect(transcripts.length).toBe(calls.length);
  expect(done.task.notes.join(" ")).not.toContain("private-account");
  expect(Object.values(done.task.files).join(" ")).not.toContain("private-account");
});

test.each([
  { name: "the same subscription reuses", connectors: ["First", "First"], replies: 4 * 2 * 2 + 4 * 2 },
  { name: "another subscription writes again", connectors: ["First", "Second"], replies: 4 * 2 * 2 * 2 },
])("a second round on $name the current text's replies", async ({ name, connectors, replies }) => {
  const { skillsRoot } = setUp(root, `rounds on ${name}`);
  const calls: string[] = [];
  const helpsNothing = draftText({ candidates: [{ summary: "a change that helps nothing", edits: [{ find: RULE, replace: `${RULE} Always.` }] }] });
  const backend = {
    tool: "private-account",
    provider: "claude",
    model: WRITER.model,
    *write() {
      return yield* Effect.die("every call goes through the agent runner");
    },
  };
  const writers = { run: <A, E, R>(use: (one: typeof backend) => Effect.Effect<A, E, R>) => use(backend) };
  let round = 0;
  const done = await runItem({
    ...RUN,
    skillsRoot,
    write: (call) => (isDraft(call) && round === 0 ? helpsNothing : fakeWrite(calls)(call)),
    machine: (machine) => ({
      ...machine,
      maybeBindings: Option.some({ selectionFor: () => Option.some(writers), maybeJevConnector: Option.some(CHECKING.connector) }),
    }),
    modelChoice: (step) => {
      if (["classify", "choose", "retire", "install"].includes(step)) return Option.some(CHECKING);
      const connector = Option.getOrThrow(Array.get(connectors, step === "ab" ? round++ : Math.max(0, round - 1)));
      return Option.some({ ...WRITER, connector });
    },
  });
  expect(done.result).toEqual(Ended({ end: "installed" }));
  expect(countOf(calls, "reply")).toBe(replies);
});

// Freeze the round-one records independently of the current progress writer. The 0.8.0 worker
// persisted its own writer label on AB and had no model choice in the task or the progress file.
test.each([
  { from: "classify", outcome: "classified", next: "draft" },
  { from: "draft", outcome: "drafted", next: "choose" },
  { from: "draft", outcome: "draftAgain", next: "draft" },
  { from: "choose", outcome: "chosen", next: "retire" },
  { from: "retire", outcome: "retired", next: "ab" },
  { from: "ab", outcome: "written", next: "judge" },
])("a 0.8.0 checkpoint after $from reports $outcome resumes at $next with a newly selected writer", async ({ from, outcome, next }) => {
  const { skillsRoot, skillFile } = setUp(root, "upgrade-" + outcome);
  const item = "legacy-feedback";
  const classified = {
    skill: SKILL,
    section: `${SKILL} § 2. Replies`,
    sectionConfidence: 0.9,
    kind: "repeat",
    kindConfidence: 0.8,
    jevModel: "jev-1.14.0",
  };
  const draftedOn = shaOf(fs.readFileSync(skillFile, "utf8"));
  const applies = outcome !== "draftAgain";
  const candidate = { summary: "makes the rule prominent", applies, why: applies ? "applies" : "no match" };
  const draft = { skill: classified.skill, draftedOn, file: "draft.json", candidates: [candidate] };
  const draftBytes = draftText({ candidates: [{ summary: candidate.summary, edits: [{ find: applies ? RULE : "no match", replace: BETTER }] }] });
  const cases = ["case-01"];
  const calibration = {
    fingerprint: "legacy",
    agreed: 2,
    graded: 2,
    opusAgreed: 2,
    opusGraded: 2,
    actionAgreed: 0,
    actionGraded: 0,
    actionBaselineAgreed: 1,
    actionBaselineGraded: 1,
    usable: true,
    file: "judge-calibration/legacy.json",
  };
  const records = [
    { key: "CALIBRATE", value: calibration },
    { key: "CLASSIFY", value: classified },
    { key: "DRAFT", value: { ...draft, costUsd: 0.01 } },
    { key: "CHOOSE", value: { cases, considered: 3, sections: [classified.section] } },
    { key: "RETIRE", value: { kept: cases, retired: [], quote: "reply first" } },
    { key: "AB", value: { file: "replies.json", replies: 8, costUsd: 0.08, writer: "legacy", reused: false, currentKey: "old" } },
  ];
  const entries = records.slice(0, records.findIndex((record) => record.key === from.toUpperCase()) + 1);
  const progress = JSON.stringify({ entries });
  const action = { state_before: ["a thread runs"], wanted: "a reply first", went_wrong: "a tool call first" };
  const replies = ["case-01", `this item (${item})`].flatMap((id) =>
    [0, 1].flatMap((version) =>
      [0, 1].map((sample) => ({
        case: { id, kind: "action", his_question: "status?", original_reply: "ran a tool", his_reaction: "reply first", action },
        version,
        sample,
        reply: version === 1 ? "GOOD reply first" : "bad: a tool call first",
        costUsd: 0.01,
      })),
    ),
  );
  const files = {
    "item.md": "reply first",
    "progress.json": progress,
    ...(from === "classify" ? {} : { "draft.json": draftBytes }),
    ...(from === "ab" ? { "replies.json": JSON.stringify(replies) } : {}),
  };
  const fields = {
    item,
    machine: "legacy-device",
    round: 1,
    inputs: shaOf("inputs"),
    classified,
    progressSha: shaOf(progress),
    ...(from === "classify" ? {} : { draft: { ...draft, sha: shaOf(draftBytes) } }),
    ...(["classify", "draft"].includes(from) ? {} : { chosenCases: cases }),
  };
  const maybeLine = Array.findFirst(skillRefinement.graph.lines, ({ id }) => id === `step.${from}.${outcome}>step.${next}`);
  expect(Option.map(maybeLine, ({ to }) => to)).toEqual(Option.some({ step: next }));
  const { claimed, calls } = await fallbackWorker();
  const resumed = { ...claimed, skillsRoot, startAt: next, fields, files };
  const changed = await runItem({ ...resumed, files: { ...files, "progress.json": progress + " " } });
  expect(failureOf(changed)).toBe("The step records changed after the last claim");
  expect(calls).toEqual([]);
  const done = await runItem(resumed);
  expect(done.result).toEqual(Ended({ end: "installed" }));
  expect(done.fields["round"]).toBe(applies ? 1 : 2);
  expect(countOf(calls, "draft")).toBe(next === "draft" ? 1 : 0);
  expect(calls.includes("reply")).toBe(next !== "judge");
  expect(fs.readFileSync(skillFile, "utf8")).toContain(BETTER);
});

test.each([
  { name: "no model", maybeChoice: Option.none() },
  { name: "the classifier for a writing step", maybeChoice: Option.some(CHECKING) },
  { name: "a writer that is no longer bound", maybeChoice: Option.some(WRITER) },
  { name: "a model outside the group", maybeChoice: Option.some({ ...WRITER, model: "wrong" }) },
])("a claim with $name parks before any call or skill edit", async ({ name, maybeChoice }) => {
  const { skillsRoot, skillFile } = setUp(root, `stale-binding ${name}`);
  const original = fs.readFileSync(skillFile, "utf8");
  const calls: string[] = [];
  const done = await runItem({
    ...RUN,
    skillsRoot,
    write: fakeWrite(calls),
    jev: fakeJev(calls),
    machine: (machine) => ({
      ...machine,
      maybeBindings: Option.some({ selectionFor: () => Option.none(), maybeJevConnector: Option.some(CHECKING.connector) }),
    }),
    modelChoice: () => maybeChoice,
  });
  expect(failureOf(done)).toBeInstanceOf(OutsideServiceUnavailable);
  expect(done.trace).toEqual(["calibrate"]);
  expect(Object.keys(done.task.files)).toEqual(["item.md"]);
  expect(calls).toEqual([]);
  expect(fs.readFileSync(skillFile, "utf8")).toBe(original);
});
