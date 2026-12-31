import type { LLMRequest } from "@opencode/ai/effect"
import { ruleTextsOf } from "@opencode/jolli/egress-data-rules"
import { outletOf } from "@opencode/jolli/egress-outlets"
import type { CompiledRules } from "@opencode/jolli/egress-rules"
import { matchSecrets, scanSecretSource } from "@opencode/jolli/egress-secrets"
import type { SupportedProtocol } from "@opencode/jolli/gateway-config"
import { isRecord } from "@opencode/util/record"
import { Option } from "effect"
import { SessionFeedback } from "../../session/feedback.js"
import { SessionRemovedMedia } from "../../session/removed-media.js"
import type { PermissionConstraints } from "../../permission/constraints.js"

const maxText = 32 * 1024
const maxParts = 128
const decodeUTF8 = Option.liftThrowable((bytes: Uint8Array) => new TextDecoder("utf-8", { fatal: true }).decode(bytes))

export type Execution =
  | { readonly messageID: string; readonly callID: string; readonly text: string }
  | { readonly jobID: string; readonly text: string }

export function backgroundExecution(text: string) {
  const jobID = /^<background-result kind="codemode" id="([^"]+)" /.exec(text)?.[1]
  if (jobID) return { jobID, text }
}

export interface Evidence {
  readonly executions?: readonly Execution[]
  readonly student: ReadonlyArray<string>
  readonly sources: ReadonlyArray<string>
  readonly incomplete: boolean
  /** A script's output is known, but not everything its agent() children read. */
  readonly untraced?: boolean
  /** A tool returned a PDF or image. The model saw its content, which is not checked. */
  readonly media?: boolean
  /** The request left such a file out, but an earlier one may have shown it. */
  readonly removedMedia?: boolean
  /** Results of the web search tool, whose addresses stay available after such a file. */
  readonly web?: ReadonlyArray<string>
  readonly checkpoint?: boolean
  readonly returned?: ReadonlyArray<ReturnedEvidence>
}

export interface ReturnedEvidence {
  readonly execution?: boolean
  readonly expected?: number
  readonly incomplete?: boolean
  readonly media?: boolean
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
  readonly cmd?: boolean
  /** The address of a plain GET, with the one that redirected to it. */
  readonly address?: { readonly url: string; readonly redirectedFrom?: string }
  /** What a web search asks for. */
  readonly query?: string
}

export type Scan = "matched" | "matched-incomplete" | "no-match-in-request" | "not-outlet" | "unchecked"

/** A text marker can identify an incomplete source. Native report records establish its authority. */
export const isSubagentReport = (text: string) => text.startsWith('<background-result kind="subagent"')

function captureText(bounded = true) {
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
      if (typeof text !== "string" || (bounded && (size + text.length > maxText || parts.length >= maxParts))) {
        incomplete = true
        return
      }
      size += text.length
      // Own the small copy even if the parser sliced it from a large message or screenshot.
      parts.push(bounded ? Buffer.from(text, "utf16le").toString("utf16le") : text)
    },
  }
}

/** As in v1, scan the tool's accompanying text and leave the content of images and PDFs unread. */
export function binaryMedia(mime: string) {
  return mime.startsWith("image/") || mime === "application/pdf"
}

function mediaBlock(block: unknown) {
  if (!isRecord(block)) return false
  if (block.type === "input_image" || block.type === "image_url") {
    const url = isRecord(block.image_url) ? block.image_url.url : block.image_url
    return typeof url === "string" && url.startsWith("data:image/")
  }
  if (block.type === "input_file" || block.type === "file") {
    const file = isRecord(block.file) ? block.file : block
    return typeof file.file_data === "string" && file.file_data.startsWith("data:application/pdf;base64,")
  }
  if ((block.type === "image" || block.type === "document") && isRecord(block.source))
    return (
      block.source.type === "base64" &&
      typeof block.source.media_type === "string" &&
      binaryMedia(block.source.media_type) &&
      typeof block.source.data === "string"
    )
  const data = block.inlineData
  return (
    isRecord(data) && typeof data.mimeType === "string" && binaryMedia(data.mimeType) && typeof data.data === "string"
  )
}

/** Retain the accepted request's text by reference. Only outgoing payloads use the payload limits. */
export function requestEvidence(
  protocol: SupportedProtocol,
  body: Readonly<Record<string, unknown>>,
  declared: {
    readonly student: ReadonlyArray<string>
    readonly agent: ReadonlyArray<string>
    readonly template?: ReadonlyArray<string>
  },
  prepared: LLMRequest["messages"] = [],
  system: LLMRequest["system"] = [],
): Evidence | undefined {
  if (body.previous_response_id || body.conversation) return
  const sources = captureText(false)
  const web: string[] = []
  let checkpoint = false
  let media = false
  let removedMedia = false
  for (const value of declared.agent) sources.add(value)
  for (const value of declared.template ?? []) sources.add(value)
  const addResult = (content: unknown) => {
    if (!Array.isArray(content)) return sources.add(content)
    const blocks = captureText(false)
    for (const block of content) {
      if (isRecord(block) && (block.type === "text" || block.type === "input_text")) {
        blocks.add(block.text)
        continue
      }
      if (mediaBlock(block)) {
        media = true
        continue
      }
      blocks.omit()
    }
    if (blocks.incomplete) sources.omit()
    if (blocks.parts.length > 1) sources.add(blocks.parts.join(""))
    for (const text of blocks.parts) sources.add(text)
  }
  const messages = protocol === "openai" ? body.input : protocol === "google" ? body.contents : body.messages
  if (!Array.isArray(messages)) return
  for (const entry of messages) {
    if (!isRecord(entry)) continue
    if (protocol === "openai") {
      if (entry.type === "function_call_output" || entry.type === "custom_tool_call_output") addResult(entry.output)
      if (entry.type === "compaction") checkpoint = true
      if (entry.type === "item_reference") sources.omit()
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
        if (result.parts !== undefined) addResult(result.parts)
        if (isRecord(result.response)) {
          if (Object.keys(result.response).some((key) => key !== "name" && key !== "content")) sources.omit()
          addResult(result.response.content)
          continue
        }
        addResult(result.response)
      }
    }
  }
  // The instructions a session starts with, such as the project's AGENTS.md. Some protocols send an update to them
  // under its own role instead of as text the agent declares.
  //
  // Known gap (JOLLI-3716): only this request's system prompt is read. The model may have repeated a secret from an
  // earlier one in an answer. Once the agent or its prompt changes, or instructions that changed are folded in by a
  // fork, a compaction or a revert, no source holds that secret, and a direct call can send its bare value.
  for (const part of system) sources.add(part.text)
  for (const message of prepared)
    if (message.role === "system") for (const part of message.content) if (part.type === "text") sources.add(part.text)
  const executions: Execution[] = []
  // An earlier request may have shown an attachment whose data has since been lost. Some protocols join a message's
  // texts, so this reads them before they are encoded.
  let untraced = prepared.some(
    (message) =>
      message.role === "user" &&
      message.content.some((part) => part.type === "text" && SessionRemovedMedia.isLostText(part.text)),
  )
  for (const text of declared.agent) {
    const call = backgroundExecution(text)
    if (call) executions.push(call)
  }
  const sent = new Set(sources.parts)
  // Consecutive tool messages share the preceding assistant until the next non-tool message.
  prepared.reduce<string | undefined>((assistantID, message) => {
    if (message.role !== "tool") return message.role === "assistant" ? message.id : undefined
    for (const part of message.content) {
      const blocks = part.result.type === "content" ? part.result.value : undefined
      const texts = blocks
        ? blocks.flatMap((block) => (block.type === "text" ? [block.text] : []))
        : [SessionFeedback.resultText(part) ?? ""]
      // Some protocols move a tool's files out of its result and into a user message.
      if (blocks?.some((block) => block.type !== "text")) media = true
      if (texts.some(SessionRemovedMedia.isRemoved)) removedMedia = true
      if (part.name === "websearch" && part.result.type !== "error") web.push(...texts)
      if (part.name !== "execute") continue
      const encoded = blocks && (protocol === "google" || protocol === "openai-compatible") ? [texts.join("\n")] : texts
      for (const text of encoded) {
        if (!text) continue
        if (!assistantID || !sent.has(text)) {
          untraced = true
          continue
        }
        executions.push({ messageID: assistantID, callID: part.id, text })
      }
    }
    return assistantID
  }, undefined)
  return {
    executions,
    student: declared.student,
    sources: sources.parts,
    incomplete: sources.incomplete,
    untraced,
    media,
    removedMedia,
    web,
    ...(checkpoint && { checkpoint }),
  }
}

export function outletPayload(input: PermissionConstraints.Input): Payload | undefined {
  const data = input.execution
  const text = captureText()
  if (data?.type === "shell") {
    if (!/(?:^|[\\/])(?:bash|sh|dash|zsh|ksh|pwsh|powershell|cmd)(?:\.exe)?$/i.test(data.program)) return
    text.add(data.command)
    // A partial command cannot establish whether it has an outlet.
    if (text.incomplete) return
    return {
      tool: "bash",
      cmd: /(?:^|[\\/])cmd(?:\.exe)?$/i.test(data.program),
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
    const plain =
      data.method === "GET" && data.headers.length === 0 && !data.body && !data.bodyOmitted && data.file === undefined
    return {
      tool: "fetch",
      parts: text.parts,
      incomplete: text.incomplete,
      ...(plain && { address: { url: data.url, redirectedFrom: data.redirectedFrom } }),
    }
  }
  if (input.action !== "webfetch" && input.action !== "websearch") return
  for (const resource of input.resources) text.add(resource)
  return {
    tool: "fetch",
    parts: text.parts,
    incomplete: text.incomplete,
    ...(data?.type === "websearch" && { query: data.query }),
  }
}

/** Keep the extracted values and whether all linked results could be verified. */
export function scanSources(evidence: Evidence, rules: CompiledRules) {
  const returned = evidence.returned ?? []
  const verified = new Set(returned.map((source) => source.text))
  const sources = evidence.sources
    .filter((text) => !verified.has(text))
    .map((text, index) => ({
      id: `source-${index}`,
      ...scanSecretSource(text, evidence.student, rules),
    }))
  const reports = returned.map((report) => ({
    ...scanReturn(report, evidence.student, rules),
    execution: report.execution === true,
  }))
  for (const [index, report] of reports.entries())
    sources.push({
      id: `report-${index}`,
      values: report.values,
      incomplete: report.incomplete || (!report.execution && report.untraced),
    })
  // Only a verified chain can establish which values a subagent returned.
  const incomplete =
    evidence.incomplete ||
    evidence.checkpoint ||
    evidence.sources.some((text) => isSubagentReport(text) && !verified.has(text)) ||
    sources.some((source) => source.incomplete)
  // Incomplete sources can still prove a match of a value that was observed in full.
  const values = sources.flatMap((source) =>
    source.values.size === 0 ? [] : [{ id: source.id, values: source.values }],
  )
  const untraced = evidence.untraced === true || reports.some((report) => report.execution && report.untraced)
  return {
    values,
    /** Values that refuse a call without proving that it carries a protected one; see `scanDelegated`. */
    prompted: [] as typeof values,
    incomplete,
    untraced,
    media: evidence.media === true || reports.some((report) => !report.execution && report.media),
    /** The request itself holds no such file: a script's child read it, or it was left out. Counts where `untraced` does. */
    absentMedia: evidence.removedMedia === true || reports.some((report) => report.execution && report.media),
    written: { student: evidence.student, web: evidence.web ?? [] },
  }
}

/**
 * Adds what other sessions that share the project's files have read: subagents, and the session a fork came from. The
 * request itself shows none of it, so what cannot be checked counts where `untraced` does.
 *
 * The parent wrote a subagent's prompt, so a value there may be one it made up. It may also be one that a script read
 * and never showed the parent. Such a value refuses the call without closing the outlets.
 */
export function scanDelegated(
  step: ReturnType<typeof scanSources>,
  delegated: ReadonlyArray<
    Pick<Evidence, "student" | "sources" | "incomplete" | "media"> & { readonly prompts?: ReadonlyArray<string> }
  >,
  rules: CompiledRules,
): ReturnType<typeof scanSources> {
  const read = (texts: (child: (typeof delegated)[number]) => ReadonlyArray<string>) =>
    delegated.flatMap((child, index) => {
      const student = [...step.written.student, ...child.student]
      return texts(child).map((text) => ({ id: `subagent-${index}`, ...scanSecretSource(text, student, rules) }))
    })
  const sources = read((child) => child.sources)
  const prompts = read((child) => child.prompts ?? [])
  // As in `scanSources`, a source with too many values still proves a match of those it lists.
  const values = (found: typeof sources) =>
    found.flatMap((source) => (source.values.size === 0 ? [] : [{ id: source.id, values: source.values }]))
  return {
    ...step,
    values: [...step.values, ...values(sources)],
    prompted: values(prompts),
    untraced:
      step.untraced ||
      delegated.some((child) => child.incomplete) ||
      [...sources, ...prompts].some((source) => source.incomplete),
    absentMedia: step.absentMedia || delegated.some((child) => child.media),
  }
}

/** `allowUntraced` is for the one outlet that was already open after a script; see `builtIn`. */
export function scan(
  evidence: Evidence | ReturnType<typeof scanSources> | undefined,
  payload: Payload | undefined,
  rules: CompiledRules,
  allowUntraced = false,
): Scan {
  if (!payload) return "unchecked"
  const shell =
    payload.tool === "bash"
      ? outletOf("bash", { command: payload.parts[0] ?? "", workdir: payload.workdir }, rules, { cmd: payload.cmd })
      : undefined
  if (payload.tool === "bash" && !shell) return "not-outlet"
  if (!evidence) return "unchecked"

  const checked = "values" in evidence ? evidence : scanSources(evidence, rules)
  const incomplete = checked.incomplete || payload.incomplete || (!allowUntraced && checked.untraced)
  const match = (values: typeof checked.values) =>
    values.length === 0
      ? []
      : payload.parts.map((part) => matchSecrets(part, values, rules, payload.tool, shell?.shell))
  const results = match(checked.values)
  if (results.some((result) => result.matched)) return incomplete ? "matched-incomplete" : "matched"
  // Engine 9 does not read the arguments of an opaque shell command: without a match in its text it stays unchecked.
  if (shell?.shell?.opaque || results.some((result) => result.unchecked)) return "unchecked"
  if (match(checked.prompted).some((result) => result.matched || result.unchecked)) return "unchecked"
  return incomplete ? "unchecked" : "no-match-in-request"
}

/**
 * The texts a call's data rules match, as the gateway reads them: a readable shell command's words joined by spaces, or
 * a fetch's parts, each with the decoded forms of its addresses. Otherwise why there are none: the call is no outlet,
 * it is a shell command the engine cannot read (never refused for a data rule; the gateway records it), or not all of
 * its text is known. Matching an unreadable command's raw text instead would let a data rule refuse what the gateway
 * allows. Built-in rules still decide how to handle commands the parser cannot classify.
 */
export function dataRuleTexts(
  payload: Payload | undefined,
  rules: CompiledRules,
): ReadonlyArray<string> | "not-outlet" | "unreadable" | "unchecked" {
  if (!payload) return "unreadable"
  if (payload.tool === "bash") {
    const outlet = outletOf("bash", { command: payload.parts[0] ?? "", workdir: payload.workdir }, rules, {
      cmd: payload.cmd,
    })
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
): ReturnType<typeof scanSecretSource> & { readonly untraced: boolean; readonly media: boolean } {
  const student = [...parentStudent, ...report.student]
  const toolSources = report.tools.map((text) => scanSecretSource(text, student, rules))
  const children = (report.returned ?? []).map((child) => scanReturn(child, student, rules))
  const sources = [...toolSources, ...children]
  const inherited = new Set(sources.flatMap((source) => [...source.values]))
  // Each return must carry the value up its own link before the next link can inherit it.
  const result = scanSecretSource(report.text, student, rules, inherited)
  return {
    ...result,
    untraced:
      report.incomplete === true ||
      (report.expected !== undefined &&
        report.expected !== (report.returned ?? []).filter((item) => !item.execution).length) ||
      sources.some((source) => source.incomplete) ||
      children.some((child) => child.untraced),
    media: report.media === true || children.some((child) => child.media),
  }
}
