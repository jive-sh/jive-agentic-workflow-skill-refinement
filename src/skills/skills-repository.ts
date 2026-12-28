/**
 * THE SKILLS REPOSITORY AS A STEP RUN READS AND WRITES IT, through the git-host resource provider: the organization binds
 * the workflow's `skills` resource to one repository, whose top-level folders are the synced skills. A run reads the
 * default branch's head once and the whole tree at that commit once. Its writes go one at a time, each one commit: Install's
 * on the commit it read, so it never replaces anything committed since that read, and every other write on the head, so
 * it never replaces a change to a file it writes and never fails over a commit to other files. The credential beside the
 * skills on a machine is never part of the repository: no read answers it and no write names it.
 */
import { MAX_FIELDS_BYTES, OutsideServiceUnavailable, Resources } from "@jive-sh/workflow-platform";
import { Effect, Equal, Option, Result, Schema, Semaphore } from "effect";
import { HttpClient, HttpClientRequest } from "effect/http";
import { commitSourceArguments, type CommitSourceInput, gitHostClient, type RepositoryPin } from "jive-resource-provider-git-host";
import type { IMachineCache } from "../env";
import { SkillFilesError, type SkillFilesFailure, SkillFilesUnavailable } from "./skill-text";

/** The workflow's resource the organization binds to the skills repository (`resources` in `refinement/models.ts`). */
export const SKILLS_RESOURCE = "skills";

/** Paths beside the skills on a machine that hold a credential: never read from, listed in or written to the repository. */
export const CREDENTIAL_PATHS: ReadonlySet<string> = new Set(["autonomous-skill-refinement/typesafe-api-key"]);

/** How many times a write whose files still hold what it was built on is sent while other commits keep moving the branch. */
const FILE_COMMIT_TRIES = 3;

/** One commit of the default branch: the branch, the commit and every file's text by its path in the repository. */
export interface RepositoryTree {
  readonly branch: string;
  readonly commit: string;
  readonly files: ReadonlyMap<string, string>;
}

/** One file a commit writes, or deletes where it has no text. */
export interface FileChange {
  readonly path: string;
  readonly maybeText: Option.Option<string>;
}

export interface ISkillsRepository {
  /** The tree this run reads: the head it first read, or the commit its own last write made. */
  tree(): Effect.fn.Return<RepositoryTree, SkillFilesFailure>;
  /** The default branch's head read again now, and its tree, which this run reads from then on. */
  latest(): Effect.fn.Return<RepositoryTree, SkillFilesFailure>;
  /**
   * Writes `changes` in one commit on `on`, the tree the change was built on: false, and nothing written, when the branch
   * moved since. Refused, and nothing written, for a change naming a credential's path, one whose call would be over the
   * organization's cap, and one the host refuses, with the host's reason.
   */
  commit(input: {
    readonly on: RepositoryTree;
    readonly title: string;
    readonly changes: ReadonlyArray<FileChange>;
  }): Effect.fn.Return<boolean, SkillFilesFailure>;
  /**
   * Writes `changes` in one commit on the default branch's head, while every file they write or delete holds there what it
   * holds in `on`, the tree the change was built on: a commit to other files since `on` stays, under this one. False, and
   * nothing written, once one of those files changed since `on`. Refused as `commit` is.
   */
  commitIfFilesUnchanged(input: {
    readonly on: RepositoryTree;
    readonly title: string;
    readonly changes: ReadonlyArray<FileChange>;
  }): Effect.fn.Return<boolean, SkillFilesFailure>;
}

/** The tree this machine last downloaded, under its commit: a tree at a commit never changes, so it is served while its commit is the head. */
const KEPT_TREE = "skills-repository/tree.json";
const KeptTree = Schema.fromJsonString(Schema.Struct({ commit: Schema.String, files: Schema.Record(Schema.String, Schema.String) }));
const decodeKeptTree = Schema.decodeUnknownEffect(KeptTree);
const encodeKeptTree = Schema.encodeSync(KeptTree);

const unavailable = (reason: string) =>
  new SkillFilesUnavailable({ reason, cause: new OutsideServiceUnavailable({ service: "git-host", reason, retryAt: Option.none() }) });
const refused = (reason: string) => new SkillFilesError({ reason });
/** A call's arguments as the organization measures them: their JSON, in UTF-8 bytes. Pure. */
const bytesOf = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).byteLength;
const findText = (tree: RepositoryTree, path: string): Option.Option<string> => Option.fromUndefinedOr(tree.files.get(path));

/** Whether every file `changes` write or delete holds the same text in both trees, or is in neither. Pure. */
const isUnchangedBetween = (input: { readonly before: RepositoryTree; readonly after: RepositoryTree; readonly changes: ReadonlyArray<FileChange> }) =>
  input.changes.every(({ path }) => Equal.equals(findText(input.before, path), findText(input.after, path)));

/**
 * Why a commit may not be sent, if it may not: a credential's path, or arguments over the organization's cap on a resource
 * call, named with their size. `arguments` are the call's `args` exactly as they are sent. `workers:resourceCall` refuses
 * a call whose `args`, as JSON in UTF-8, are over `MAX_FIELDS_BYTES` by throwing, which reaches a step as the same
 * `ResourceCallFailed` an unreachable organization does, and a step takes that as an outside failure and tries again
 * without end; so the commit is measured before it is sent. The connector's own limits on a commit are the connector's:
 * it refuses a commit over them with its reason. Pure.
 */
export const findCommitRefusal = (input: {
  readonly changes: ReadonlyArray<FileChange>;
  readonly arguments: Readonly<Record<string, unknown>>;
}): Option.Option<string> => {
  const argumentBytes = bytesOf(input.arguments);
  const checks = [
    ...input.changes.map(({ path }) => ({
      isMet: !CREDENTIAL_PATHS.has(path),
      refusal: `${path} holds a credential and is never part of the skills repository: no change may write or delete it`,
    })),
    {
      isMet: argumentBytes <= MAX_FIELDS_BYTES,
      refusal: `the commit's arguments are ${argumentBytes} bytes, over the ${MAX_FIELDS_BYTES} the organization takes in one resource call`,
    },
  ];
  return Option.map(Option.fromUndefinedOr(checks.find(({ isMet }) => !isMet)), ({ refusal }) => refusal);
};

/** Every file of a downloaded tarball by its path in the repository: the archive's top folder is dropped, and every credential left out. */
const filesOfArchive = (bytes: ArrayBuffer) =>
  Effect.tryPromise({
    try: async () => {
      const files = new Map<string, string>();
      for (const [name, file] of await new Bun.Archive(bytes).files()) {
        const path = name.split("/").slice(1).join("/");
        if (path === "" || CREDENTIAL_PATHS.has(path)) continue;
        files.set(path, await file.text());
      }
      return files;
    },
    catch: (e) => refused(`the skills repository's archive could not be read: ${e instanceof Error ? e.message : String(e)}`),
  });

export class SkillsRepository implements ISkillsRepository {
  private maybeTree: Option.Option<RepositoryTree> = Option.none();
  private maybePin: Option.Option<RepositoryPin> = Option.none();
  /** One write of the run at a time, so each is sent on the commit the one before it made. */
  private readonly writes = Semaphore.makeUnsafe(1);
  private readonly repository: ReturnType<typeof gitHostClient<Resources.ResourceCallFailed>>;

  constructor(
    calls: Resources.IResources,
    private readonly http: HttpClient.HttpClient,
    private readonly cache: IMachineCache,
  ) {
    this.repository = gitHostClient(calls, SKILLS_RESOURCE);
  }

  /**
   * A provider call's answer. A call that failed is an outside failure, with what failed as the failing side gave it: the
   * platform gives a step one failure for an organization that refused the call and one it could not reach.
   */
  private *answered<A>(what: string, call: () => Effect.fn.Return<A, Resources.ResourceCallFailed | { readonly _tag: "InvalidGitHostAnswer" }>) {
    return yield* Effect.mapError(Effect.gen(call), (e) =>
      e._tag === "ResourceCallFailed" ? unavailable(`${what}: ${e.message}`) : refused(`${what}: ${e._tag}`),
    );
  }

  *tree(): Effect.fn.Return<RepositoryTree, SkillFilesFailure> {
    return Option.isSome(this.maybeTree) ? this.maybeTree.value : yield* this.latest();
  }

  *latest(): Effect.fn.Return<RepositoryTree, SkillFilesFailure> {
    const head = yield* this.answered("the skills repository's head could not be read", () => this.repository.defaultBranchHead(Option.none()));
    if (head.status !== "found")
      return yield* Effect.fail(refused(head.status === "missing" ? "the skills repository has no default branch head" : head.reason));
    if (Option.exists(this.maybeTree, ({ commit }) => commit === head.headCommit)) return Option.getOrThrow(this.maybeTree);
    const tree = { branch: head.branch, commit: head.headCommit, files: yield* this.filesAt(head.headCommit) };
    this.maybeTree = Option.some(tree);
    return tree;
  }

  /** The tree at `commit`: this machine's copy when it holds that commit's, or else the archive the provider issues for it. */
  private *filesAt(commit: string): Effect.fn.Return<ReadonlyMap<string, string>, SkillFilesFailure> {
    const maybeKept = yield* this.cache.read(KEPT_TREE);
    if (Option.isSome(maybeKept)) {
      const decoded = yield* Effect.result(decodeKeptTree(maybeKept.value));
      if (Result.isSuccess(decoded) && decoded.success.commit === commit) {
        return new Map(Object.entries(decoded.success.files).filter(([path]) => !CREDENTIAL_PATHS.has(path)));
      }
    }
    const link = yield* this.answered(`the tree at ${commit} could not be asked for`, () => this.repository.archiveLink(commit, Option.none()));
    if (link.status !== "issued")
      return yield* Effect.fail(refused(link.status === "missing" ? `the skills repository has no tree at ${commit}` : link.reason));
    // The address lets anyone download the tree, so no failure names it.
    const what = `the tree at ${commit} could not be downloaded`;
    const response = yield* Effect.mapError(this.http.execute(HttpClientRequest.get(link.url)), (e) => unavailable(`${what}: ${e.reason._tag}`));
    if (response.status !== 200) return yield* Effect.fail(unavailable(`${what}: HTTP ${response.status}`));
    const bytes = yield* Effect.mapError(response.arrayBuffer, (e) => unavailable(`${what}: ${e.reason._tag}`));
    const files = yield* filesOfArchive(bytes);
    yield* this.cache.write({ key: KEPT_TREE, text: encodeKeptTree({ commit, files: Object.fromEntries(files) }) });
    return files;
  }

  /** The repository's lasting ids, which a commit's grant is pinned to: read once a run, on its first write. */
  private *pin(): Effect.fn.Return<RepositoryPin, SkillFilesFailure> {
    if (Option.isSome(this.maybePin)) return this.maybePin.value;
    const found = yield* this.answered("the skills repository could not be read", () => this.repository.get());
    if (found.status !== "found")
      return yield* Effect.fail(refused(found.status === "missing" ? "the skills repository the organization bound is missing" : found.reason));
    const pin = { repositoryImmutableId: found.resource.immutableId, ownerImmutableId: found.resource.ownerImmutableId };
    this.maybePin = Option.some(pin);
    return pin;
  }

  *commit(input: {
    readonly on: RepositoryTree;
    readonly title: string;
    readonly changes: ReadonlyArray<FileChange>;
  }): Effect.fn.Return<boolean, SkillFilesFailure> {
    return yield* this.writes.withPermit(Effect.gen(() => this.send(input)));
  }

  *commitIfFilesUnchanged(input: {
    readonly on: RepositoryTree;
    readonly title: string;
    readonly changes: ReadonlyArray<FileChange>;
  }): Effect.fn.Return<boolean, SkillFilesFailure> {
    return yield* this.writes.withPermit(Effect.gen(() => this.sendOnHead(input)));
  }

  /** `send` on the newest tree this run holds, and after each conflict on the head read again, while `on`'s files hold there. */
  private *sendOnHead(input: {
    readonly on: RepositoryTree;
    readonly title: string;
    readonly changes: ReadonlyArray<FileChange>;
  }): Effect.fn.Return<boolean, SkillFilesFailure> {
    // The run's own earlier writes moved its tree past `on`; a commit of anyone else's shows as a conflict.
    let head = yield* this.tree();
    for (let tries = 1; ; tries++) {
      if (!isUnchangedBetween({ before: input.on, after: head, changes: input.changes })) return false;
      if (yield* this.send({ ...input, on: head })) return true;
      if (tries === FILE_COMMIT_TRIES) {
        return yield* Effect.fail(unavailable(`${input.title} could not be committed: the default branch moved on each of ${FILE_COMMIT_TRIES} tries`));
      }
      head = yield* this.latest();
    }
  }

  /** One `commitSource` of `changes` on `on`: false, and nothing written, when the branch's head is no longer `on`. */
  private *send(input: {
    readonly on: RepositoryTree;
    readonly title: string;
    readonly changes: ReadonlyArray<FileChange>;
  }): Effect.fn.Return<boolean, SkillFilesFailure> {
    const { on, title, changes } = input;
    if (changes.length === 0) return true;
    const encoder = new TextEncoder();
    const commitOn = (pin: RepositoryPin): CommitSourceInput => ({
      pin,
      branch: on.branch,
      expectedHead: on.commit,
      title,
      files: changes.flatMap(({ path, maybeText }) => Option.toArray(Option.map(maybeText, (text) => ({ path, bytes: encoder.encode(text) })))),
      deletions: changes.filter(({ maybeText }) => Option.isNone(maybeText)).map(({ path }) => ({ path })),
    });
    const sent = commitOn(yield* this.pin());
    // Checked on the arguments exactly as they would be sent.
    const maybeRefusal = findCommitRefusal({ changes, arguments: commitSourceArguments(sent) });
    if (Option.isSome(maybeRefusal)) return yield* Effect.fail(refused(maybeRefusal.value));
    const answer = yield* this.answered(`${title} could not be committed`, () => this.repository.commitSource(sent));
    if (answer.status === "conflict") {
      // Whatever this run read is older than the branch now: the next read is of the head.
      this.maybeTree = Option.none();
      return false;
    }
    if (answer.status !== "committed")
      return yield* Effect.fail(refused(answer.status === "missing" ? "the skills repository the organization bound is missing" : answer.reason));
    const files = new Map(on.files);
    for (const { path, maybeText } of changes) {
      if (Option.isSome(maybeText)) files.set(path, maybeText.value);
      else files.delete(path);
    }
    // The new commit's parent is `on`, so its tree is `on`'s with these changes.
    this.maybeTree = Option.some({ branch: on.branch, commit: answer.commit, files });
    return true;
  }
}
