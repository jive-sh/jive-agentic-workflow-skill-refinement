/**
 * Skill-sync's service in memory, for tests: its file index, content by hash, synced list and `PUT /files`, with the
 * real service's rules for a write that names the version it lands on (`ifHash`; skill-sync-service's `putFileIfHash`).
 */
import fs from "node:fs"
import path from "node:path"
import { isSkillName, shaOf } from "../skills/skill-text"
import type { SkillSyncServiceRequest } from "../skills/skill-sync-service"

export interface FakeSkillSyncService {
  readonly request: SkillSyncServiceRequest
  /** Each file's text now, by path within the synced skills; a deleted file is absent. */
  readonly text: (path: string) => string | undefined
  /** Writes a file as another machine would, edited at `editedAt` (unix ms; now by default), which may be before what the service holds. */
  readonly edit: (path: string, text: string, editedAt?: number) => void
  /** Runs once, just before the next write is decided: another machine's edit landing in between. */
  readonly beforeNextWrite: (run: () => void) => void
  /** Every request, as `<method> <path>`. */
  readonly requests: Array<string>
}

/** The service holding every file of `skillsRoot`'s skills, with `synced` (default: every skill there) on the synced list. */
export const fakeSkillSyncService = (input: { readonly skillsRoot: string; readonly synced?: ReadonlyArray<string>; readonly pageSize?: number }): FakeSkillSyncService => {
  const content = new Map<string, string>()
  const files = new Map<string, { hash: string | null; seq: number; editedAt: number; by: string }>()
  let seq = 0
  const set = (file: string, text: string | null, by: string, editedAt = Date.now()) => {
    const hash = text === null ? null : shaOf(text)
    if (text !== null && hash !== null) content.set(hash, text)
    files.set(file, { hash, seq: ++seq, editedAt, by })
  }
  for (const entry of fs.readdirSync(input.skillsRoot, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue
    const full = path.join(entry.parentPath, entry.name)
    set(path.relative(input.skillsRoot, full), fs.readFileSync(full, "utf8"), "testbox", fs.statSync(full).mtimeMs)
  }
  const synced = new Set(input.synced ?? fs.readdirSync(input.skillsRoot).filter((d) => fs.existsSync(path.join(input.skillsRoot, d, "SKILL.md"))))
  const pageSize = input.pageSize ?? 500
  const requests: Array<string> = []
  let pending: (() => void) | undefined
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })
  const request: SkillSyncServiceRequest = async (at, init) => {
    const url = new URL(at, "https://skill-sync.test")
    const method = init?.method ?? "GET"
    requests.push(`${method} ${url.pathname}`)
    if (method === "GET" && url.pathname === "/files") {
      const since = Number(url.searchParams.get("since") ?? 0)
      const page = [...files].filter(([, f]) => f.seq > since).sort((a, b) => a[1].seq - b[1].seq).slice(0, pageSize)
      return json({ cursor: page.length > 0 ? page[page.length - 1]![1].seq : since, files: page.map(([p, f]) => ({ path: p, hash: f.hash, editedAt: f.editedAt, updatedBy: f.by })) })
    }
    if (method === "PUT" && url.pathname.startsWith("/skills/")) {
      const name = decodeURIComponent(url.pathname.slice("/skills/".length))
      if (!isSkillName(name)) return json({ error: "invalid skill name" }, 400)
      const added = !synced.has(name)
      synced.add(name)
      return json({ added })
    }
    if (method === "GET" && url.pathname === "/skills") {
      return json({ skills: [...synced].map((name) => {
        const own = [...files].filter(([p, f]) => p.startsWith(`${name}/`) && f.hash !== null)
        const latest = own.reduce<(typeof own)[number] | undefined>((a, b) => (a === undefined || b[1].editedAt > a[1].editedAt ? b : a), undefined)
        return { name, files: own.length, editedAt: latest?.[1].editedAt ?? null, editedBy: latest?.[1].by ?? null }
      }) })
    }
    if (method === "GET" && url.pathname.startsWith("/content/")) {
      const text = content.get(url.pathname.slice("/content/".length))
      return text === undefined ? json({ error: "no such content" }, 404) : new Response(text)
    }
    if (method === "PUT" && url.pathname === "/files") {
      const body = JSON.parse(String(init?.body)) as { path: string; editedAt: number; hash: string | null; content: string | null; ifHash?: string | null }
      const text = body.content === null ? null : Buffer.from(body.content, "base64").toString("utf8")
      if (text !== null && shaOf(text) !== body.hash) return json({ error: "content does not match the hash it was sent under" }, 400)
      const run = pending
      pending = undefined
      run?.()
      const held = files.get(body.path)
      if (body.ifHash === undefined) {
        // The latest edit wins, as for every daemon's write.
        if (held !== undefined && body.editedAt <= held.editedAt) return json({ error: "a later edit is held", currentHash: held.hash, currentEditedAt: held.editedAt }, 409)
        set(body.path, text, "testbox", body.editedAt)
        return json({ ok: true })
      }
      if ((held?.hash ?? null) !== body.ifHash) return json({ error: "the file does not hold the version named", currentHash: held?.hash ?? null, currentEditedAt: held?.editedAt ?? 0 }, 409)
      set(body.path, text, "testbox", Math.max(body.editedAt, (held?.editedAt ?? 0) + 1))
      const skill = body.path.split("/")[0]!
      if (text === null && ![...files].some(([p, file]) => p.startsWith(`${skill}/`) && file.hash !== null)) synced.delete(skill)
      return json({ ok: true })
    }
    return json({ error: "not found" }, 404)
  }
  return {
    request,
    requests,
    beforeNextWrite: (run) => { pending = run },
    text: (file) => {
      const hash = files.get(file)?.hash
      return hash === null || hash === undefined ? undefined : content.get(hash)
    },
    edit: (file, text, editedAt = Date.now()) => set(file, text, "another-machine", editedAt),
  }
}
