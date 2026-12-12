import path from "node:path"

// Real smart-HTTP git transport on loopback; production URL validation has no fixture bypass.
export async function gitResponse(root: string, request: Request) {
  if (!/^basic /i.test(request.headers.get("authorization") ?? ""))
    return new Response(null, { status: 401, headers: { "www-authenticate": 'Basic realm="fixture"' } })
  const url = new URL(request.url)
  const child = Bun.spawn(["git", "http-backend"], {
    env: {
      ...process.env,
      GIT_PROJECT_ROOT: path.join(root, "git"),
      GIT_HTTP_EXPORT_ALL: "1",
      PATH_INFO: url.pathname,
      QUERY_STRING: url.search.slice(1),
      REQUEST_METHOD: request.method,
      CONTENT_TYPE: request.headers.get("content-type") ?? "",
      REMOTE_USER: "fixture",
    },
    stdin: new Uint8Array(await request.arrayBuffer()),
    stdout: "pipe",
    stderr: "pipe",
  })
  const [bytes, error, code] = await Promise.all([
    new Response(child.stdout).arrayBuffer(),
    new Response(child.stderr).text(),
    child.exited,
  ])
  if (code !== 0) throw new Error(`git http-backend failed: ${error}`)
  const buffer = Buffer.from(bytes)
  const end = buffer.indexOf("\r\n\r\n")
  if (end < 0) throw new Error("Missing git response headers")
  const headers = new Headers()
  const state = { status: 200 }
  buffer
    .subarray(0, end)
    .toString()
    .split("\r\n")
    .forEach((line) => {
      const index = line.indexOf(":")
      const key = line.slice(0, index)
      const value = line.slice(index + 1).trim()
      if (key.toLowerCase() === "status") {
        state.status = Number(value.split(" ")[0])
        return
      }
      headers.append(key, value)
    })
  return new Response(buffer.subarray(end + 4), { status: state.status, headers })
}
