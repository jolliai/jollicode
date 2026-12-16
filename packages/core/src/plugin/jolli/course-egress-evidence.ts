import { ruleTextsOf } from "@opencode/jolli/egress-data-rules"
import { outletOf } from "@opencode/jolli/egress-outlets"
import type { CompiledRules } from "@opencode/jolli/egress-rules"
import { matchSecrets, scanSecretSource } from "@opencode/jolli/egress-secrets"
import type { SupportedProtocol } from "@opencode/jolli/gateway-config"
import { isRecord } from "@opencode/util/record"
import { Option } from "effect"
import type { PermissionConstraints } from "../../permission/constraints.js"

const maxText = 32 * 1024
const maxParts = 128
const decodeUTF8 = Option.liftThrowable((bytes: Uint8Array) => new TextDecoder("utf-8", { fatal: true }).decode(bytes))

export interface Evidence {
  readonly student: ReadonlyArray<string>
  readonly sources: ReadonlyArray<string>
  readonly incomplete: boolean
  readonly returned?: ReadonlyArray<ReturnedEvidence>
}

export interface ReturnedEvidence {
  readonly text: string
  readonly student: ReadonlyArray<string>
  readonly tools: ReadonlyArray<string>
  readonly returned?: ReadonlyArray<ReturnedEvidence>
}

export interface Payload {
  readonly tool: "bash" | "fetch"
  readonly parts: ReadonlyArray<string>
  readonly incomplete: boolean
  /** The working directory the model gave a shell call, checked with its command as engine 9 does. */
  readonly workdir?: string
}

export type Scan = "matched" | "matched-incomplete" | "no-match-in-request" | "not-outlet" | "unchecked"

/** A text marker can identify an incomplete source. Native report records establish its authority. */
export const isSubagentReport = (text: string) => text.startsWith('<background-result kind="subagent"')

function captureText() {
  const parts: string[] = []
  let size = 0
  let incomplete = false
  return {
    parts,
    get incomplete() {
      return incomplete
    },
    omit() {
      incomplete = true
    },
    add(text: unknown) {
      if (text === "") return
      if (typeof text !== "string" || size + text.length > maxText || parts.length >= maxParts) {
        incomplete = true
        return
      }
      size += text.length
      // Own the small copy even if the parser sliced it from a large message or screenshot.
      parts.push(Buffer.from(text, "utf16le").toString("utf16le"))
    },
  }
}

/** Keep only bounded text present in the accepted wire request and the verified student exemptions. */
export function requestEvidence(
  protocol: SupportedProtocol,
  body: Readonly<Record<string, unknown>>,
  declared: {
    readonly student: ReadonlyArray<string>
    readonly agent: ReadonlyArray<string>
    readonly template?: ReadonlyArray<string>
  },
  inherited: boolean,
): Evidence | undefined {
  // Student exemptions cannot be inferred from a child or fork's partial lineage.
  if (inherited || body.previous_response_id || body.conversation) return
  const student = captureText()
  for (const value of declared.student) student.add(value)
  if (student.incomplete) return

  const sources = captureText()
  for (const value of declared.agent) sources.add(value)
  for (const value of declared.template ?? []) sources.add(value)
  const addResult = (content: unknown) => {
    if (!Array.isArray(content)) return sources.add(content)
    const blocks = captureText()
    for (const block of content) {
      if (isRecord(block) && (block.type === "text" || block.type === "input_text")) {
        blocks.add(block.text)
        continue
      }
      blocks.omit()
    }
    if (!blocks.incomplete) return sources.add(blocks.parts.join(""))
    sources.omit()
    for (const text of blocks.parts) sources.add(text)
  }
  const messages = protocol === "openai" ? body.input : protocol === "google" ? body.contents : body.messages
  if (!Array.isArray(messages)) return
  for (const entry of messages) {
    if (!isRecord(entry)) continue
    if (protocol === "openai") {
      if (entry.type === "function_call_output") addResult(entry.output)
      if (entry.type === "custom_tool_call_output" || entry.type === "compaction" || entry.type === "item_reference")
        sources.omit()
      continue
    }
    if (protocol === "openai-compatible") {
      if (entry.role === "tool") addResult(entry.content)
      continue
    }
    const parts = protocol === "google" ? entry.parts : entry.content
    if (!Array.isArray(parts)) continue
    for (const part of parts) {
      if (!isRecord(part)) continue
      if (protocol === "anthropic" && part.type === "tool_result") addResult(part.content)
      if (protocol === "google" && isRecord(part.functionResponse)) {
        const result = part.functionResponse
        if (result.parts !== undefined) sources.omit()
        if (isRecord(result.response)) {
          if (Object.keys(result.response).some((key) => key !== "name" && key !== "content")) sources.omit()
          addResult(result.response.content)
          continue
        }
        addResult(result.response)
      }
    }
  }
  return {
    student: student.parts,
    sources: sources.parts,
    incomplete: sources.incomplete || declared.agent.some(isSubagentReport),
  }
}

export function outletPayload(input: PermissionConstraints.Input): Payload | undefined {
  const data = input.execution
  const text = captureText()
  if (data?.type === "shell") {
    if (!/(?:^|[\\/])(?:bash|sh|dash)(?:\.exe)?$/i.test(data.program)) return
    text.add(data.command)
    // A partial command cannot establish whether it has an outlet.
    if (text.incomplete) return
    return {
      tool: "bash",
      parts: text.parts,
      incomplete: false,
      ...(data.workdir === undefined ? {} : { workdir: data.workdir }),
    }
  }
  if (data?.type === "fetch") {
    if (data.bodyOmitted) text.omit()
    text.add(data.url)
    text.add(data.method)
    for (const [name, value] of data.headers) {
      text.add(name)
      text.add(value)
    }
    if (data.file) text.omit()
    if (data.body) text.add(data.body.byteLength <= maxText ? Option.getOrUndefined(decodeUTF8(data.body)) : undefined)
    return { tool: "fetch", parts: text.parts, incomplete: text.incomplete }
  }
  if (input.action !== "webfetch" && input.action !== "websearch") return
  for (const resource of input.resources) text.add(resource)
  return { tool: "fetch", parts: text.parts, incomplete: text.incomplete }
}

export function scan(evidence: Evidence | undefined, payload: Payload | undefined, rules: CompiledRules): Scan {
  if (!payload) return "unchecked"
  const shell =
    payload.tool === "bash"
      ? outletOf("bash", { command: payload.parts[0] ?? "", workdir: payload.workdir }, rules)
      : undefined
  if (payload.tool === "bash" && !shell) return "not-outlet"
  if (!evidence) return "unchecked"

  const returned = evidence.returned ?? []
  const verified = new Set(returned.map((source) => source.text))
  const sources = evidence.sources
    .filter((text) => !verified.has(text))
    .map((text, index) => ({
      id: `source-${index}`,
      ...scanSecretSource(text, evidence.student, rules),
    }))
  for (const [index, report] of returned.entries()) {
    sources.push({ id: `report-${index}`, ...scanReturn(report, evidence.student, rules) })
  }
  // Returned text is checked for observed values while delegated history and inherited exemptions remain partial.
  const incomplete =
    evidence.incomplete || returned.length > 0 || payload.incomplete || sources.some((source) => source.incomplete)
  // Incomplete sources can still prove a match of a value that was observed in full.
  const values = sources.flatMap((source) =>
    source.values.size === 0 ? [] : [{ id: source.id, values: source.values }],
  )
  const results =
    values.length === 0
      ? []
      : payload.parts.map((part) => matchSecrets(part, values, rules, payload.tool, shell?.shell))
  if (results.some((result) => result.matched)) return incomplete ? "matched-incomplete" : "matched"
  // Engine 9 does not read the arguments of an opaque shell command: without a match in its text it stays unchecked.
  if (results.some((result) => result.unchecked)) return "unchecked"
  return incomplete ? "unchecked" : "no-match-in-request"
}

/**
 * The texts a call's data rules match, as the gateway reads them: a readable shell command's words joined by spaces, or
 * a fetch's parts, each with the decoded forms of its addresses. Otherwise why there are none: the call is no outlet,
 * it is a shell command the engine cannot read (never refused for a data rule; the gateway records it), or not all of
 * its text is known. Matching an unreadable command's raw text instead would let a data rule refuse what the gateway
 * allows; the session gate already refuses every shell command in a course session, so nothing leaves unchecked.
 */
export function dataRuleTexts(
  payload: Payload | undefined,
  rules: CompiledRules,
): ReadonlyArray<string> | "not-outlet" | "unreadable" | "unchecked" {
  if (!payload) return "unreadable"
  if (payload.tool === "bash") {
    const outlet = outletOf("bash", { command: payload.parts[0] ?? "", workdir: payload.workdir }, rules)
    if (!outlet) return "not-outlet"
    if (!outlet.shell || outlet.shell.opaque) return "unreadable"
    const text = outlet.shell.words.join(" ")
    return text === "" ? "unchecked" : ruleTextsOf(text)
  }
  if (payload.incomplete || payload.parts.length === 0) return "unchecked"
  return payload.parts.flatMap(ruleTextsOf)
}

function scanReturn(
  report: ReturnedEvidence,
  parentStudent: ReadonlyArray<string>,
  rules: CompiledRules,
): ReturnType<typeof scanSecretSource> {
  const student = [...parentStudent, ...report.student]
  const inherited = new Set(report.tools.flatMap((text) => [...scanSecretSource(text, student, rules).values]))
  for (const child of report.returned ?? []) {
    for (const value of scanReturn(child, student, rules).values) inherited.add(value)
  }
  // Each return must carry the value up its own link before the next link can inherit it.
  return scanSecretSource(report.text, student, rules, inherited)
}
