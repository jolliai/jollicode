import type { SupportedProtocol } from "@opencode/jolli/gateway-config"
import { isRecord } from "@opencode/util/record"
import { Option, Schema } from "effect"

const decode = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)))
const minimumInlineBytes = 256 * 1024
const mediaFields: Record<SupportedProtocol, ReadonlySet<string>> = {
  anthropic: new Set(["messages[].content[].source.data", "messages[].content[].content[].source.data"]),
  openai: new Set([
    "input[].content[].image_url",
    "input[].content[].file_data",
    "input[].output[].image_url",
    "input[].output[].file_data",
  ]),
  "openai-compatible": new Set([
    "messages[].content[].image_url.url",
    "messages[].content[].input_audio.data",
    "messages[].content[].file.file_data",
  ]),
  google: new Set([
    "contents[].parts[].inlineData.data",
    "contents[].parts[].functionResponse.parts[].inlineData.data",
  ]),
}

export function courseWireUserText(protocol: SupportedProtocol, body: Readonly<Record<string, unknown>>) {
  const input = protocol === "openai" ? body.input : protocol === "google" ? body.contents : body.messages
  if (!Array.isArray(input)) return
  const tag = protocol === "openai" ? "input_text" : "text"
  return input.flatMap((entry) => {
    if (!isRecord(entry) || entry.role !== "user") return []
    const content = protocol === "google" ? entry.parts : entry.content
    if (typeof content === "string") return [content]
    if (!Array.isArray(content)) return []
    return content.flatMap((part) =>
      isRecord(part) && typeof part.text === "string" && (protocol === "google" || part.type === tag)
        ? [part.text]
        : [],
    )
  })
}

const whitespace = (byte: number) => byte === 32 || byte === 9 || byte === 10 || byte === 13
const fieldName = /^[\w]+$/
const inlinePrefix = /^data:[\w.+/-]+;base64,$/
const base64 = new Uint8Array(256)
for (const char of "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/=") base64[char.charCodeAt(0)] = 1

/** Verify only against the bytes being sent. Large base64 values in native media slots are opaque to the text checks. */
export function courseWireJson(protocol: SupportedProtocol, body: Uint8Array) {
  const bytes = Buffer.from(body.buffer, body.byteOffset, body.byteLength)
  const text =
    bytes.length < minimumInlineBytes ? bytes.toString("utf8") : withoutInlineMedia(bytes, mediaFields[protocol])
  return Option.getOrUndefined(decode(text))
}

/**
 * Replace only the insides of quoted media values in the verification copy. A native JSON decoder still validates
 * everything outside those spans. The request body itself and the textual slots are never rewritten.
 */
function withoutInlineMedia(bytes: Buffer, media: ReadonlySet<string>) {
  const pieces: string[] = []
  let kept = 0
  let cursor = 0

  const skipWhitespace = () => {
    while (whitespace(bytes[cursor])) cursor++
  }
  const endOfString = (start: number) => {
    let end = bytes.indexOf(34, start)
    while (end !== -1) {
      let before = end - 1
      while (before >= start && bytes[before] === 92) before--
      if ((end - 1 - before) % 2 === 0) return end
      end = bytes.indexOf(34, end + 1)
    }
    return -1
  }
  const inlineDataStart = (start: number, end: number) => {
    let data = start
    if (bytes.compare(dataURL, 0, dataURL.length, start, start + dataURL.length) === 0) {
      const comma = bytes.indexOf(44, start)
      if (comma < start || comma >= end || comma - start > 128) return undefined
      if (!inlinePrefix.test(bytes.toString("utf8", start, comma + 1))) return undefined
      data = comma + 1
    }
    for (let offset = data; offset < end; offset++) {
      if (base64[bytes[offset]] === 0) return undefined
    }
    return data
  }
  const visit = (path: string | undefined, depth: number): boolean => {
    if (depth > 64) return false
    skipWhitespace()
    const token = bytes[cursor++]
    if (token === 34) {
      const start = cursor
      const end = endOfString(start)
      if (end < 0) return false
      const data =
        end - start >= minimumInlineBytes && path !== undefined && media.has(path)
          ? inlineDataStart(start, end)
          : undefined
      if (data !== undefined) {
        // Preserve MIME prefixes on tool media so the text check can still recognize the attachment.
        const toolMedia = path === "input[].output[].image_url" || path?.endsWith(".file_data")
        pieces.push(bytes.toString("utf8", kept, toolMedia ? data : start))
        kept = end
      }
      cursor = end + 1
      return true
    }
    if (token !== 91 && token !== 123) {
      while (cursor < bytes.length) {
        const byte = bytes[cursor]
        if (byte === 44 || byte === 93 || byte === 125 || whitespace(byte)) break
        cursor++
      }
      return token !== undefined
    }
    const close = token === 91 ? 93 : 125
    skipWhitespace()
    if (bytes[cursor] === close) {
      cursor++
      return true
    }
    while (cursor < bytes.length) {
      let child = path === undefined ? undefined : path + "[]"
      if (token === 123) {
        if (bytes[cursor++] !== 34) return false
        const start = cursor
        const end = endOfString(start)
        if (end < 0) return false
        const key = end - start <= 32 ? bytes.toString("utf8", start, end) : ""
        child = path === undefined || !fieldName.test(key) ? undefined : path ? path + "." + key : key
        cursor = end + 1
        skipWhitespace()
        if (bytes[cursor++] !== 58) return false
      }
      if (!visit(child, depth + 1)) return false
      skipWhitespace()
      const separator = bytes[cursor++]
      if (separator === close) return true
      if (separator !== 44) return false
      skipWhitespace()
    }
    return false
  }

  if (!visit("", 0) || kept === 0) return bytes.toString("utf8")
  pieces.push(bytes.toString("utf8", kept))
  return pieces.join("")
}

const dataURL = Buffer.from("data:")

/** Read only declarations the provider received. Protocol lowering can discard local output
 * schemas, rewrite parameters, or move declarations into a message. */
export function courseWireTools(protocol: SupportedProtocol, body: Readonly<Record<string, unknown>>) {
  const definitions: string[][] = []
  let incomplete = false
  function list(value: unknown, visit: (item: unknown) => void) {
    if (!Array.isArray(value)) {
      incomplete = true
      return
    }
    value.forEach(visit)
  }
  function namespace(value: Record<string, unknown>) {
    const { tools, ...metadata } = value
    list(tools, add)
    return metadata
  }
  function add(value: unknown) {
    if (!isRecord(value)) {
      incomplete = true
      return
    }
    const texts = new Set<string>()
    function collect(item: unknown) {
      if (typeof item === "string") texts.add(item)
      if (Array.isArray(item)) item.forEach(collect)
      if (isRecord(item)) {
        for (const [key, child] of Object.entries(item)) {
          texts.add(key)
          collect(child)
        }
      }
    }
    // Assignment rules need adjacent keys and values in structured examples. Keep decoded
    // strings too, since JSON escapes can change the text inside descriptions or grammars.
    const declaration = protocol === "openai" && value.type === "namespace" ? namespace(value) : value
    texts.add(JSON.stringify(declaration))
    collect(declaration)
    definitions.push([...texts])
    if (typeof value.name !== "string" && !(protocol === "openai" && value.type === "image_generation"))
      incomplete = true
  }
  if (body.tools !== undefined) {
    list(body.tools, (tool) => {
      if (protocol === "google") return list(isRecord(tool) ? tool.functionDeclarations : undefined, add)
      if (protocol === "openai-compatible") return add(isRecord(tool) ? (tool.function ?? tool.custom) : undefined)
      add(tool)
    })
  }
  if (protocol === "openai" && Array.isArray(body.input)) {
    for (const item of body.input) {
      if (isRecord(item) && item.type === "additional_tools") list(item.tools, add)
    }
  }
  if (protocol === "anthropic" && Array.isArray(body.messages)) {
    for (const message of body.messages) {
      if (!isRecord(message) || message.role !== "system" || !Array.isArray(message.content)) continue
      for (const block of message.content) {
        if (isRecord(block) && block.type === "tool_addition")
          add(isRecord(block.tool) ? block.tool.definition : undefined)
      }
    }
  }
  return { definitions, incomplete }
}
