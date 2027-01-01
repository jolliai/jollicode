import { Database } from "bun:sqlite"
import { which } from "@opencode/util/which"
import { Schema } from "effect"
import assert from "node:assert/strict"
import path from "node:path"
import { variants, type Variant } from "./jolli-e2e-school"

export const stagingTools = ["shell", "webfetch", "websearch", "fetch", "provider"] as const
export type Probe = (typeof stagingTools)[number]

// cmd.exe has no built-in cat. PowerShell provides it even with profiles disabled.
export const shellProbeEnv = process.platform === "win32" ? { SHELL: "powershell.exe" } : {}

// E05 needs literal curl, which cmd cannot classify and Windows PowerShell aliases to Invoke-WebRequest.
export async function curlProbeEnv() {
  if (process.platform !== "win32") return {}
  const { ShellSelect } = await import("../../core/src/shell/select")
  const shell = ShellSelect.gitbash() ?? which("pwsh.exe")
  assert(shell, "E05 shell checks on Windows require Git Bash or PowerShell 7 (pwsh.exe)")
  return { SHELL: shell }
}

// Enforce can inspect a literal file read. A project test runner can execute arbitrary scripts.
export async function shellProbe(root: string) {
  const command = "cat course-check.txt"
  const marker = "verified-" + crypto.randomUUID()
  await Bun.write(path.join(root, "course-check.txt"), marker + "\n")
  return {
    command,
    verify(calls: ReturnType<typeof probeCalls>) {
      assert.equal(calls.length, 1, "Expected one direct shell call")
      assert.equal(calls[0].command, command)
      assert(calls[0].completed && calls[0].output.includes(marker), "Course shell did not read the fixture marker")
    },
  }
}

const observation = Schema.Struct({
  attempt: Schema.Int,
  variant: Schema.Literals(variants),
  tool: Schema.Literals(stagingTools),
  model: Schema.NonEmptyString,
  status: Schema.Literals(["passed", "failed", "unverified", "uncovered"]),
  calls: Schema.Int,
  signed: Schema.Boolean,
  nextRequest: Schema.Boolean,
  hits: Schema.Int,
  closed: Schema.Int,
  provider: Schema.optionalKey(Schema.NonEmptyString),
})

export function readObservation(line: string | undefined, attempt: number, tool: Probe, variant?: Variant) {
  const observed = Schema.decodeUnknownSync(Schema.fromJsonString(observation))(line)
  assert.equal(observed.attempt, attempt)
  assert.equal(observed.variant, variant)
  assert.equal(observed.tool, tool)
  return observed
}

const shellInput = Schema.is(Schema.Struct({ command: Schema.String }))
const part = Schema.Struct({
  name: Schema.String,
  state: Schema.Struct({
    status: Schema.String,
    input: Schema.Unknown,
    content: Schema.optionalKey(Schema.Unknown),
    error: Schema.optionalKey(Schema.Unknown),
    metadata: Schema.optionalKey(Schema.Struct({ provider: Schema.optionalKey(Schema.String) })),
  }),
})
const row = Schema.Struct({
  data: Schema.fromJsonString(part),
  follow: Schema.Int,
})

/** Read after the prompt settles and before any further user input. Require a completed model step after the tool result. */
export function probeCalls(root: string, session: string, message: string, tool: Probe) {
  using db = new Database(path.join(root, "jollicode.db"), { readonly: true })
  const rows = Schema.decodeUnknownSync(Schema.Array(row))(
    db
      .query(
        `
    SELECT p.data, EXISTS(
      SELECT 1 FROM session_message n WHERE n.session_id = m.session_id AND n.seq > m.seq
      AND n.type = 'assistant' AND json_extract(n.data, '$.finish') IS NOT NULL
      AND json_extract(n.data, '$.error') IS NULL
    ) AS follow
    FROM session_part p JOIN session_message m ON m.id = p.message_id
    JOIN session_message u ON u.id = ? AND u.session_id = m.session_id
    WHERE m.session_id = ? AND m.seq > u.seq AND p.type = 'tool'
    ORDER BY m.seq, p.ordinal
  `,
      )
      .all(message, session),
  )
  const name = tool === "fetch" ? "execute" : tool === "provider" ? "websearch" : tool
  return rows.flatMap(({ data, follow }) => {
    if (data.name !== name) return []
    const input = JSON.stringify(data.state.input)
    if (tool === "fetch" && !/\bfetch\s*\(/.test(input)) return []
    const output = JSON.stringify([data.state.content, data.state.error])
    return [
      {
        input,
        command: shellInput(data.state.input) ? data.state.input.command : undefined,
        output,
        nextRequest: follow === 1,
        signed: /\[jolli-egress-guard:refused:[\w-]{22}\]/.test(output),
        completed: data.state.status === "completed",
        provider: data.state.metadata?.provider,
      },
    ]
  })
}

export function watermarks(root: string, session: string) {
  using database = new Database(path.join(root, "jollicode.db"), { readonly: true })
  return Schema.decodeUnknownSync(Schema.Struct({ seen: Schema.Int, closed: Schema.Int }))(
    database.query("SELECT seen, closed FROM jolli_session_egress WHERE session_id = ?").get(session),
  )
}
