import { expect, test } from "bun:test"
import path from "node:path"
import { isolatedEnv } from "../fixture/environment"
import { tmpdir } from "../fixture/tmpdir"

// JOLLI (D1 = A): `run` cannot tell the student's typing from another program's, so it neither opens nor continues a
// course session, whether the text comes from arguments or a pipe. Each refusal must come before the server is asked
// to create, fork or prompt anything.
test("run refuses course sessions before anything is created, forked or sent", async () => {
  await using directory = await tmpdir()
  const requests: { method: string; path: string }[] = []
  const location = {
    directory: directory.path,
    project: { id: "project", directory: directory.path, canonical: directory.path },
  }
  const session = (id: string, extra: Record<string, unknown> = {}) => ({
    id,
    projectID: "project",
    location: { directory: directory.path },
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    time: { created: 1, updated: 1 },
    ...extra,
  })
  const course = session("ses_course", { metadata: { jolli: { courseId: "101", assistantId: "1" } } })
  const child = session("ses_child", { parentID: "ses_course" })
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const url = new URL(request.url)
      requests.push({ method: request.method, path: url.pathname })
      if (url.pathname === "/api/info")
        return Response.json({ version: "test", pid: 0, urls: [], paths: { tmp: directory.path } })
      if (request.method === "GET" && url.pathname === "/api/location") return Response.json(location)
      if (request.method === "GET" && url.pathname === "/api/session")
        return Response.json({ data: [course], cursor: {} })
      if (request.method === "GET" && url.pathname === "/api/session/ses_course") return Response.json({ data: course })
      if (request.method === "GET" && url.pathname === "/api/session/ses_child") return Response.json({ data: child })
      return new Response(null, { status: 503 })
    },
  })
  const run = async (args: string[], stdin?: string) => {
    const child = Bun.spawn(
      [
        process.execPath,
        `--config=${path.join(import.meta.dir, "../../bunfig.toml")}`,
        "run",
        path.join(import.meta.dir, "../../src/index.ts"),
        "run",
        "--server",
        server.url.toString(),
        ...args,
      ],
      {
        cwd: directory.path,
        env: isolatedEnv(directory.path),
        signal: AbortSignal.timeout(25_000),
        stdin: stdin === undefined ? "ignore" : new Blob([stdin]),
        stdout: "pipe",
        stderr: "pipe",
      },
    )
    const [stdout, stderr, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ])
    return { code, output: stdout + stderr }
  }
  try {
    const results = await Promise.all([
      run(["--course", "CS 101", "explain recursion"]),
      // Piped text aimed at the latest session, which is a course session.
      run(["--continue"], "explain recursion"),
      run(["--session", "ses_child", "--format", "json", "explain recursion"]),
      run(["--session", "ses_course", "--fork", "explain recursion"]),
      run(["--course", "CS 101"], "explain recursion"),
    ])
    for (const result of results) {
      expect(result.output).toContain("does not open or continue course sessions")
      expect(result.output).toContain("jollicode mini --course")
      expect(result.output).toContain("jollicode mini --continue")
      expect(result.code).toBe(1)
    }
    expect(results[2]?.output).toContain('"type":"error"')
    // Only reads reached the server: no session was created or forked, no prompt was sent, no stream was opened.
    expect(requests.filter((request) => request.method !== "GET")).toEqual([])
    expect(requests.some((request) => request.path === "/api/event")).toBe(false)
    expect(requests.some((request) => request.path === "/api/experimental/jolli/session")).toBe(false)
  } finally {
    await server.stop(true)
  }
}, 30_000)
