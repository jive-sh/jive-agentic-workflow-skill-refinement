/**
 * A git host in memory, for tests, holding one repository whose default branch's head is the skills folder `skillsRoot`:
 * the provider's `repositories` functions a step calls through `Resources`, with their real rules (a commit only on the
 * head it names, a deletion of a path the head lacks refused, the GitHub connector's limits on a commit and the
 * organization's refusal of a call whose arguments are over its cap), and the archive its `archiveLink` addresses, as a
 * gzipped tarball. A file the test writes in the folder is another machine's commit; a commit is written to the folder.
 */
import { MAX_FIELDS_BYTES, Resources } from "@jive-sh/workflow-platform";
import { Effect, Layer, Option, Record, Schema } from "effect";
import { FetchHttpClient } from "effect/http";
import fs from "node:fs";
import path from "node:path";
import { shaOf } from "../skills/skill-text";

/** The repository's lasting ids, which a commit's pin must name. */
export const REPOSITORY = { id: "acme/skills", repositoryImmutableId: "1296269", ownerImmutableId: "583231" } as const;
const ARCHIVE_HOST = "https://codeload.test";
const ARCHIVE_LINK_MS = 5 * 60_000;

const Pin = Schema.Struct({ repositoryImmutableId: Schema.String, ownerImmutableId: Schema.String });
const decodeHeadArgs = Schema.decodeUnknownSync(Schema.Struct({ pin: Schema.optionalKey(Pin) }), { onExcessProperty: "error" });
const decodeArchiveArgs = Schema.decodeUnknownSync(Schema.Struct({ ref: Schema.String, pin: Schema.optionalKey(Pin) }), { onExcessProperty: "error" });
const decodeCommitArgs = Schema.decodeUnknownSync(
  Schema.Struct({
    ...Pin.fields,
    branch: Schema.String,
    expectedHead: Schema.String,
    title: Schema.String,
    files: Schema.Array(Schema.Struct({ path: Schema.String, contents: Schema.String })),
    deletions: Schema.optionalKey(Schema.Array(Schema.Struct({ path: Schema.String }))),
  }),
  { onExcessProperty: "error" },
);

type Files = ReadonlyMap<string, string>;

/** Every file under `root` by its path there; a name starting with a dot is a file of the test's own. */
const filesIn = (root: string): Files =>
  new Map(
    fs
      .readdirSync(root, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => path.relative(root, path.join(entry.parentPath, entry.name)))
      .filter((name) => !name.split(path.sep).some((part) => part.startsWith(".")))
      .sort()
      .map((name) => [name.split(path.sep).join("/"), fs.readFileSync(path.join(root, name), "utf8")]),
  );
const isSame = (a: Files, b: Files) => a.size === b.size && [...a].every(([file, text]) => Option.contains(Option.fromUndefinedOr(b.get(file)), text));

export const fakeGitHost = (skillsRoot: string) => {
  const commits = new Map<string, Files>();
  let head = "";
  /** Every function called, in order; a commit's with its title. */
  const calls: Array<string> = [];
  /** Each archive downloaded, by its commit. */
  const downloads: Array<string> = [];
  /** The size of each commit's arguments the organization took, as it measures them. */
  const argumentBytes: Array<number> = [];
  const links = new Map<string, { readonly ref: string; readonly expiresAt: number }>();
  let pending = () => {};
  let everyCommit = () => {};
  let isAnswerLost = false;
  /** Why every call gets no answer, as when the organization's server can't be reached. */
  let maybeNoAnswer: Option.Option<string> = Option.none();
  /** What every call is refused with, by the refuser's tag and words. */
  let maybeRefusal: Option.Option<{ readonly tag: string; readonly message: string }> = Option.none();
  let maybeDownloadFailure: Option.Option<"refused" | "unreachable"> = Option.none();

  /** A commit's id names its parent and its tree, as git's does: the same id is never a different tree. */
  const record = (files: Files) => {
    head = shaOf(`${head}\n${JSON.stringify([...files])}`).slice(0, 40);
    commits.set(head, files);
  };
  const headFiles = () => Option.getOrThrow(Option.fromUndefinedOr(commits.get(head)));
  /** The folder as another machine left it: a new commit when it differs from the head. */
  const pull = () => {
    const now = filesIn(skillsRoot);
    if (!isSame(now, headFiles())) record(now);
  };
  /** The head written to the folder, as a pull of it on this machine would. */
  const checkOut = () => {
    const files = headFiles();
    for (const [file] of filesIn(skillsRoot)) {
      if (files.has(file)) continue;
      fs.rmSync(path.join(skillsRoot, file));
      for (let dir = path.dirname(path.join(skillsRoot, file)); dir !== skillsRoot && fs.readdirSync(dir).length === 0; dir = path.dirname(dir))
        fs.rmdirSync(dir);
    }
    for (const [file, text] of files) {
      const full = path.join(skillsRoot, file);
      if (fs.existsSync(full) && fs.readFileSync(full, "utf8") === text) continue;
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, text);
    }
  };
  record(filesIn(skillsRoot));

  const pinMatches = (pin: typeof Pin.Type) =>
    pin.repositoryImmutableId === REPOSITORY.repositoryImmutableId && pin.ownerImmutableId === REPOSITORY.ownerImmutableId;

  /** What the GitHub connector refuses a commit for, as its `validChanges` does. */
  const commitRefusal = (args: ReturnType<typeof decodeCommitArgs>): Option.Option<string> => {
    const deletions = Option.getOrElse(Option.fromUndefinedOr(args.deletions), () => []);
    const changes = [...args.files, ...deletions];
    const paths = changes.map(({ path: file }) => file);
    if (changes.length === 0 || changes.length > 32) return Option.some("a commit holds 1 to 32 changes");
    if (
      new Set(paths).size !== paths.length ||
      paths.some((file) => file.length > 512 || file.split("/").some((part) => part === "" || part === "." || part === ".."))
    )
      return Option.some("a path is invalid or named twice");
    if (args.files.reduce((n, { contents }) => n + contents.length, 0) > 1_000_000) return Option.some("the files are over 1,000,000 base64 characters");
    if (deletions.some(({ path: file }) => !headFiles().has(file))) return Option.some("a deletion names a path the branch doesn't have at expectedHead");
    return Option.none();
  };

  const commitSource = (args: ReturnType<typeof decodeCommitArgs>) => {
    if (!pinMatches(args)) return { status: "missing" };
    pull();
    const run = pending;
    pending = () => {};
    run();
    everyCommit();
    pull();
    if (args.branch !== "main" || args.expectedHead !== head) return { status: "conflict" };
    const maybeRefusal = commitRefusal(args);
    if (Option.isSome(maybeRefusal)) return { status: "refused", reason: maybeRefusal.value };
    const files = new Map(headFiles());
    for (const { path: file, contents } of args.files) files.set(file, Buffer.from(contents, "base64").toString("utf8"));
    for (const { path: file } of Option.getOrElse(Option.fromUndefinedOr(args.deletions), () => [])) files.delete(file);
    record(files);
    checkOut();
    return { status: "committed", commit: head };
  };

  const answer = (input: Parameters<Resources.IResources["call"]>[0]): unknown => {
    if (input.resource !== "skills" || input.module !== "repositories") throw new Error(`no such resource function ${input.resource} ${input.module}`);
    if (Record.has(input.args, "id")) throw new Error("a step's call names no repository: the organization adds the bound id");
    switch (input.function) {
      case "get":
        if (Object.keys(input.args).length > 0) throw new Error("get takes no arguments of the step's");
        return {
          status: "found",
          resource: {
            id: REPOSITORY.id,
            immutableId: REPOSITORY.repositoryImmutableId,
            ownerImmutableId: REPOSITORY.ownerImmutableId,
            organization: "acme",
            name: "skills",
            visibility: "private",
            defaultBranch: "main",
            protected: true,
            url: "https://github.test/acme/skills",
          },
        };
      case "defaultBranchHead": {
        decodeHeadArgs(input.args);
        pull();
        return { status: "found", branch: "main", headCommit: head };
      }
      case "archiveLink": {
        const { ref } = decodeArchiveArgs(input.args);
        if (!commits.has(ref)) return { status: "missing" };
        const token = shaOf(`link ${links.size}`).slice(0, 12);
        links.set(token, { ref, expiresAt: Date.now() + ARCHIVE_LINK_MS });
        return { status: "issued", url: `${ARCHIVE_HOST}/${REPOSITORY.id}/legacy.tar.gz/${ref}?token=${token}`, expiresAt: Date.now() + ARCHIVE_LINK_MS };
      }
      case "commitSource":
        return commitSource(decodeCommitArgs(input.args));
      default:
        throw new Error(`no such function ${input.function}`);
    }
  };

  /** The connector's answer to a call the organization took, or a throw for one that got no answer. */
  const call = (input: Parameters<Resources.IResources["call"]>[0], bytes: number): unknown => {
    if (Option.isSome(maybeNoAnswer)) throw new Error(maybeNoAnswer.value);
    if (input.function === "commitSource") argumentBytes.push(bytes);
    const answered = answer(input);
    if (input.function === "commitSource" && isAnswerLost) {
      isAnswerLost = false;
      throw new Error("lost the answer");
    }
    return answered;
  };

  /**
   * The organization's `resourceCall` and the connector behind it: a refusal, as the platform gives it
   * (`ResourceCallRefused`), for a call refused for what it asks, then the call, which fails with `ResourceCallFailed`
   * where it gets no answer.
   */
  const resources: Resources.IResources = {
    *call(input) {
      // A host over a network answers after whatever else was waiting has run, so a run's calls in flight interleave.
      yield* Effect.yieldNow;
      calls.push(input.function === "commitSource" ? `commitSource ${String(input.args["title"])}` : input.function);
      const refused = (refusal: { readonly tag: string; readonly message: string }) =>
        new Resources.ResourceCallRefused({ resource: input.resource, call: `${input.module}.${input.function}`, refusal });
      if (Option.isSome(maybeRefusal)) return yield* Effect.fail(refused(maybeRefusal.value));
      // As `workers:resourceCall` measures and refuses (`refuseOver`, `@jive-sh/workflow-platform` 8.0.0's worker access).
      const bytes = new TextEncoder().encode(JSON.stringify(input.args)).byteLength;
      if (bytes > MAX_FIELDS_BYTES) return yield* Effect.fail(refused({ tag: "WorkerRequestTooLarge", message: "the call's arguments is too large" }));
      return yield* Effect.try({
        try: () => call(input, bytes),
        catch: (cause) => new Resources.ResourceCallFailed({ resource: input.resource, call: `${input.module}.${input.function}`, cause }),
      });
    },
  };

  /** The archive host: the tree at a link's commit, under the top folder GitHub gives it, while the link lasts. */
  const fetchArchive = Object.assign(
    async (...[url]: Parameters<typeof fetch>) => {
      const target = new URL(url instanceof Request ? url.url : String(url));
      // A failed fetch names the address it was sent to, as Bun's does.
      if (Option.contains(maybeDownloadFailure, "unreachable")) throw new TypeError(`Unable to connect to ${target.href}`);
      if (Option.contains(maybeDownloadFailure, "refused")) return new Response("forbidden", { status: 403 });
      const maybeLink = Option.flatMap(Option.fromNullOr(target.searchParams.get("token")), (token) => Option.fromUndefinedOr(links.get(token)));
      if (target.origin !== ARCHIVE_HOST || Option.isNone(maybeLink) || maybeLink.value.expiresAt < Date.now())
        return new Response("forbidden", { status: 403 });
      const { ref } = maybeLink.value;
      downloads.push(ref);
      const files = Option.getOrThrow(Option.fromUndefinedOr(commits.get(ref)));
      const top = `acme-skills-${ref.slice(0, 7)}`;
      const tarball = await new Bun.Archive(Object.fromEntries([...files].map(([file, text]) => [`${top}/${file}`, text])), { compress: "gzip" }).bytes();
      return new Response(tarball);
    },
    { preconnect: fetch.preconnect },
  );

  return {
    resources,
    /** What a step needs to reach the repository: the platform's `Resources` and the fetch its archive downloads go through. */
    layer: Layer.mergeAll(Layer.succeed(Resources.Resources, resources), Layer.succeed(FetchHttpClient.Fetch, fetchArchive)),
    fetch: fetchArchive,
    calls,
    downloads,
    argumentBytes,
    head: () => head,
    /** Runs once, just before the next commit is decided: another machine's commit landing in between. */
    beforeNextCommit: (run: () => void) => {
      pending = run;
    },
    /** Runs just before every commit is decided: another machine committing each time. */
    beforeEveryCommit: (run: () => void) => {
      everyCommit = run;
    },
    /** The next commit lands, but its answer never reaches the step. */
    loseNextCommitAnswer: () => {
      isAnswerLost = true;
    },
    /** Every call gets no answer, as when the organization's server can't be reached. */
    goDown: () => {
      maybeNoAnswer = Option.some("the organization's server is unreachable");
    },
    /** Every call is refused with `refusal`, as when the organization or the worker refuses it for what it asks. */
    refuseEveryCall: (refusal: { readonly tag: string; readonly message: string }) => {
      maybeRefusal = Option.some(refusal);
    },
    /** Every download of a tree fails: the archive host refuses it, or can't be reached. */
    failDownloads: (failure: "refused" | "unreachable") => {
      maybeDownloadFailure = Option.some(failure);
    },
    /** Whether the head holds a file, by its path in the repository. */
    holds: (file: string) => {
      pull();
      return headFiles().has(file);
    },
    /** The text of a file the head holds. */
    held: (file: string) => {
      pull();
      return Option.getOrThrowWith(Option.fromUndefinedOr(headFiles().get(file)), () => new Error(`the head holds no ${file}`));
    },
    /** Every file of the head, by path, in the order of their paths. */
    texts: () => {
      pull();
      return Object.fromEntries([...headFiles()].sort(([a], [b]) => (a < b ? -1 : 1)));
    },
    /** Commits a file as another machine would. */
    edit: (file: string, text: string) => {
      const full = path.join(skillsRoot, file);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, text);
      pull();
    },
    /** Commits a file's deletion as another machine would. */
    remove: (file: string) => {
      fs.rmSync(path.join(skillsRoot, file));
      pull();
    },
  };
};
export type FakeGitHost = ReturnType<typeof fakeGitHost>;
