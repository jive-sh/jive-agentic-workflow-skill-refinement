/**
 * Skill-sync's service in memory, for tests: its file index, content by hash, synced list and `PUT /files`, with the
 * real service's rules for a write that names the version it lands on (`ifHash`; skill-sync-service's `putFileIfHash`).
 */
import fs from "node:fs";
import path from "node:path";
import { Array, Equal, Option, Schema } from "effect";
import { isSkillName, shaOf } from "../skills/skill-text";
import type { SkillSyncServiceRequest } from "../skills/skill-sync-service";

/** The service's wire format, stated here again so that a mistake in the store's own can't hide: null for what isn't there. */
const Nullable = { text: Schema.OptionFromNullOr(Schema.String), number: Schema.OptionFromNullOr(Schema.Finite) };
const FileUpdate = Schema.fromJsonString(
  Schema.Struct({ path: Schema.String, editedAt: Schema.Finite, hash: Nullable.text, content: Nullable.text, ifHash: Nullable.text }),
);
const FilesPage = Schema.Struct({
  cursor: Schema.Finite,
  files: Schema.Array(Schema.Struct({ path: Schema.String, hash: Nullable.text, editedAt: Schema.Finite, updatedBy: Schema.String })),
});
const SkillsList = Schema.Struct({
  skills: Schema.Array(Schema.Struct({ name: Schema.String, files: Schema.Finite, editedAt: Nullable.number, editedBy: Nullable.text })),
});
const Conflict = Schema.Struct({ error: Schema.String, currentHash: Nullable.text, currentEditedAt: Schema.Finite });

const answer = <A, I>(schema: Schema.Codec<A, I>, body: A, status = 200) =>
  new Response(Schema.encodeSync(Schema.fromJsonString(schema))(body), { status, headers: { "content-type": "application/json" } });
const refusal = (error: string, status: number) => answer(Schema.Struct({ error: Schema.String }), { error }, status);

/** One file's row: a deleted file keeps it, with no hash. */
interface Row {
  readonly maybeHash: Option.Option<string>;
  readonly seq: number;
  readonly editedAt: number;
  readonly by: string;
}
/** Every skill of the folder synced, and more files a page than any test has. */
const SERVICE: { readonly maybeSynced: Option.Option<ReadonlyArray<string>>; readonly pageSize: number } = { maybeSynced: Option.none(), pageSize: 500 };

/** The service holding every file of `skillsRoot`'s skills, with `maybeSynced` (every skill there, for none) on the synced list. */
export const fakeSkillSyncService = (skillsRoot: string, { maybeSynced, pageSize }: typeof SERVICE = SERVICE) => {
  const content = new Map<string, string>();
  const files = new Map<string, Row>();
  let seq = 0;
  const set = ({ file, maybeText, by, editedAt }: { file: string; maybeText: Option.Option<string>; by: string; editedAt: number }) => {
    for (const text of Option.toArray(maybeText)) content.set(shaOf(text), text);
    files.set(file, { maybeHash: Option.map(maybeText, shaOf), seq: ++seq, editedAt, by });
  };
  // Sorted, since a disk lists a folder in an order of its own and each file's place here decides its cursor.
  for (const file of fs.readdirSync(skillsRoot, { recursive: true, encoding: "utf8" }).sort()) {
    const full = path.join(skillsRoot, file);
    if (!fs.statSync(full).isFile()) continue;
    const maybeText = Option.some(fs.readFileSync(full, "utf8"));
    set({ file, maybeText, by: "testbox", editedAt: fs.statSync(full).mtimeMs });
  }
  const inFolder = () =>
    fs
      .readdirSync(skillsRoot)
      .sort()
      .filter((d) => fs.existsSync(path.join(skillsRoot, d, "SKILL.md")));
  const synced = new Set(Option.getOrElse(maybeSynced, inFolder));
  /** Every request, as `<method> <path>`. */
  const requests: Array<string> = [];
  let pending = () => {};
  /** Each file held now, with its text. */
  const texts = () =>
    [...files].flatMap(([file, { maybeHash }]) =>
      Option.toArray(
        Option.map(
          Option.flatMap(maybeHash, (hash) => Option.fromUndefinedOr(content.get(hash))),
          (text) => [file, text] as const,
        ),
      ),
    );
  const findText = (file: string) => Option.fromUndefinedOr(new Map(texts()).get(file));

  const filesPage = (since: number) => {
    const page = [...files]
      .filter(([, row]) => row.seq > since)
      .sort(([, a], [, b]) => a.seq - b.seq)
      .slice(0, pageSize);
    return answer(FilesPage, {
      cursor: Option.match(Array.last(page), { onNone: () => since, onSome: ([, last]) => last.seq }),
      files: page.map(([file, { maybeHash, editedAt, by }]) => ({ path: file, hash: maybeHash, editedAt, updatedBy: by })),
    });
  };
  const skillsList = () =>
    answer(SkillsList, {
      skills: [...synced].map((name) => {
        const own = [...files].filter(([file, { maybeHash }]) => file.startsWith(`${name}/`) && Option.isSome(maybeHash)).map(([, row]) => row);
        // The first of the rows edited last.
        const maybeLatest = Array.head(own.filter((row) => own.every((other) => other.editedAt <= row.editedAt)));
        return {
          name,
          files: own.length,
          editedAt: Option.map(maybeLatest, ({ editedAt }) => editedAt),
          editedBy: Option.map(maybeLatest, ({ by }) => by),
        };
      }),
    });
  const putFile = (body: string) => {
    const update = Schema.decodeUnknownSync(FileUpdate)(body);
    const maybeText = Option.map(update.content, (encoded) => Buffer.from(encoded, "base64").toString("utf8"));
    if (Option.isSome(maybeText) && !Equal.equals(Option.map(maybeText, shaOf), update.hash))
      return refusal("content does not match the hash it was sent under", 400);
    const run = pending;
    pending = () => {};
    run();
    const maybeHeld = Option.fromUndefinedOr(files.get(update.path));
    const maybeCurrentHash = Option.flatMap(maybeHeld, ({ maybeHash }) => maybeHash);
    const currentEditedAt = Option.match(maybeHeld, { onNone: () => 0, onSome: ({ editedAt }) => editedAt });
    if (!Equal.equals(maybeCurrentHash, update.ifHash))
      return answer(Conflict, { error: "the file does not hold the version named", currentHash: maybeCurrentHash, currentEditedAt }, 409);
    set({ file: update.path, maybeText, by: "testbox", editedAt: Math.max(update.editedAt, currentEditedAt + 1) });
    // A skill with no file left is taken off the list.
    for (const skill of synced) if (update.path.startsWith(`${skill}/`) && !texts().some(([file]) => file.startsWith(`${skill}/`))) synced.delete(skill);
    return answer(Schema.Struct({ ok: Schema.Boolean }), { ok: true });
  };

  const request: SkillSyncServiceRequest = async (at, init) => {
    const url = new URL(at, "https://skill-sync.test");
    const method = Option.getOrElse(Option.fromUndefinedOr(init.method), () => "GET");
    const asked = `${method} ${url.pathname}`;
    requests.push(asked);
    if (asked === "GET /files") return filesPage(Number(Option.getOrElse(Option.fromNullOr(url.searchParams.get("since")), () => "0")));
    if (asked === "GET /skills") return skillsList();
    if (asked === "PUT /files") return putFile(String(Option.getOrThrow(Option.fromNullishOr(init.body))));
    if (asked.startsWith("PUT /skills/")) {
      const name = decodeURIComponent(url.pathname.slice("/skills/".length));
      if (!isSkillName(name)) return refusal("invalid skill name", 400);
      const added = !synced.has(name);
      synced.add(name);
      return answer(Schema.Struct({ added: Schema.Boolean }), { added });
    }
    if (asked.startsWith("GET /content/")) {
      const maybeText = Option.fromUndefinedOr(content.get(url.pathname.slice("/content/".length)));
      return Option.match(maybeText, { onNone: () => refusal("no such content", 404), onSome: (text) => new Response(text) });
    }
    return refusal("not found", 404);
  };
  return {
    request,
    requests,
    /** Runs once, just before the next write is decided: another machine's edit landing in between. */
    beforeNextWrite: (run: () => void) => {
      pending = run;
    },
    /** Whether the service holds a file now, by its path within the synced skills. */
    holds: (file: string) => Option.isSome(findText(file)),
    /** The text of a file it holds. */
    held: (file: string) => Option.getOrThrowWith(findText(file), () => new Error(`the service holds no ${file}`)),
    /** Every file's text now, by path, in the order of their paths. */
    texts: () => Object.fromEntries(texts().sort(([a], [b]) => (a < b ? -1 : 1))),
    /** Writes a file as another machine would, edited at `editedAt` (unix ms), which may be before what the service holds. */
    edit: (file: string, text: string, editedAt = Date.now()) => set({ file, maybeText: Option.some(text), by: "another-machine", editedAt }),
    /** Deletes a file as another machine would: the service keeps its row, with no hash, under a new cursor. */
    remove: (file: string) => set({ file, maybeText: Option.none(), by: "another-machine", editedAt: Date.now() }),
  };
};
export type FakeSkillSyncService = ReturnType<typeof fakeSkillSyncService>;
