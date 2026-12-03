import type { OpenCodeClient } from "@opencode/client"
import assert from "node:assert/strict"
import { stripVTControlCharacters } from "node:util"

/** Real terminal input against the compiled CLI; the service and TLS fixture remain local. */
export async function verifyRemoteLogin(input: {
  binary: string
  environment: Record<string, string | undefined>
  root: string
  serverURL: string
  password: string
  client: OpenCodeClient
  ca: string
  diagnostics: string[]
}) {
  const remote = new URL(input.serverURL)
  // Exercise remote-host classification without exposing the isolated service to the network.
  remote.hostname = "jolli-local.me"
  const args = [input.binary, "auth", "login", "jolli", "--method", "oauth", "--server", remote.href]
  const environment = {
    ...input.environment,
    JOLLICODE_PASSWORD: input.password,
    BROWSER: "true",
    TERM: "xterm-256color",
  }
  const noninteractive = Bun.spawn(args, {
    cwd: input.root,
    env: environment,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    signal: AbortSignal.timeout(45_000),
  })
  const [stdout, stderr, code] = await Promise.all([
    new Response(noninteractive.stdout).text(),
    new Response(noninteractive.stderr).text(),
    noninteractive.exited,
  ])
  input.diagnostics.push(stdout, stderr)
  assert.equal(code, 1, "non-interactive remote login did not fail")
  assert(
    stripVTControlCharacters(stdout + stderr).includes(
      "Remote browser login requires an interactive terminal to paste the full callback URL",
    ),
    "remote login did not explain how to complete authorization without a TTY",
  )

  // Bun.Terminal is a POSIX API; native Windows terminal acceptance remains a separate product check.
  if (process.platform === "win32") return { terminal: false }
  const privateValues: string[] = []
  const terminals: ReturnType<typeof terminal>[] = []
  try {
    const interactive = terminal()
    terminals.push(interactive)
    const authorization = await authorizationURL(interactive)
    await until(() => interactive.output().includes("paste the URL it was redirected to"), "terminal paste prompt")
    const browser = await fetch(authorization, { redirect: "manual", tls: { ca: input.ca } })
    const callback = browser.headers.get("location")
    assert(callback, "terminal fixture authorization returned no callback URL")
    privateValues.push(callback)
    const wrong = new URL(callback)
    wrong.searchParams.set("state", "incorrect-terminal-state")
    privateValues.push(wrong.href)
    interactive.terminal.write(wrong.href + "\r")
    await until(
      () => interactive.output().includes("This URL belongs to a different sign-in"),
      "wrong-state terminal feedback",
    )
    assert.equal(interactive.process.exitCode, null, "a rejected paste terminated the login")
    interactive.terminal.write(callback + "\r")
    assert.equal(await interactive.process.exited, 0, "complete callback URL entered in a real terminal failed")
    assert(interactive.output().includes("Connected to Jolli"), "terminal login did not report success")

    const before = await connection()
    const cancelled = terminal()
    terminals.push(cancelled)
    const pending = await authorizationURL(cancelled)
    await until(() => cancelled.output().includes("paste the URL it was redirected to"), "cancellable paste prompt")
    const listener = new URL(pending).searchParams.get("cli_callback")
    assert(listener, "cancelled terminal attempt did not expose its callback listener")
    cancelled.terminal.write("\x03")
    assert.equal(await cancelled.process.exited, 130, "Ctrl+C did not cancel the terminal login")
    assert.deepEqual(await connection(), before, "cancelled terminal login changed the selected credential")
    await until(
      async () =>
        fetch(listener, { signal: AbortSignal.timeout(500) })
          .then(() => false)
          .catch(() => true),
      "cancelled callback listener cleanup",
    )
    return { terminal: true }
  } finally {
    for (const child of terminals) {
      if (child.process.exitCode === null) child.process.kill()
      await child.process.exited
      child.terminal.close()
      input.diagnostics.push(
        privateValues.reduce((output, value) => output.replaceAll(value, "[callback URL]"), child.output()),
      )
    }
  }

  function terminal() {
    const state = { output: "" }
    const decoder = new TextDecoder()
    const child = Bun.spawn(args, {
      cwd: input.root,
      env: environment,
      signal: AbortSignal.timeout(45_000),
      terminal: {
        cols: 200,
        rows: 40,
        data: (_, bytes) => {
          state.output += decoder.decode(bytes, { stream: true })
        },
      },
    })
    assert(child.terminal, "compiled login did not get a pseudo-terminal")
    return {
      process: child,
      terminal: child.terminal,
      output: () => stripVTControlCharacters(state.output),
    }
  }

  async function authorizationURL(child: ReturnType<typeof terminal>) {
    return until(() => {
      const match = child.output().match(/https:\/\/jolli-local\.me:\d+\/login\?[^\s│]+/)
      if (match) return match[0]
      assert.equal(child.process.exitCode, null, "terminal login exited before publishing its authorization URL")
    }, "terminal authorization URL")
  }

  async function connection() {
    return (await input.client.integration.get({ integrationID: "jolli", location: { directory: input.root } })).data
      .connections
  }
}

async function until<A>(read: () => A | Promise<A>, label: string): Promise<NonNullable<A>> {
  const deadline = Date.now() + 30_000
  while (Date.now() < deadline) {
    const result = await read()
    if (result) return result
    await Bun.sleep(25)
  }
  throw new Error(`Timed out waiting for ${label}`)
}
