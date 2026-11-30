import { APICallError } from "ai"
import { STATUS_CODES } from "http"
import { iife } from "@/util/iife"
import type { ProviderV2 } from "@opencode-ai/core/provider"
import { isContextOverflow } from "@opencode-ai/llm"
import { Brand } from "@opencode-ai/core/brand"
import { EGRESS_HEADER } from "@opencode-ai/core/jolli/egress-step"
import { isJolliAuthOrProviderId, isJolliProviderId } from "@opencode-ai/core/jolli/gateway-config"
import { assignmentRefusalOf, refusalCodeOf, turnRefusalMessage } from "@opencode-ai/core/jolli/refusal"

export class HeaderTimeoutError extends Error {
  public override readonly name = "ProviderHeaderTimeoutError"

  constructor(public readonly ms: number) {
    super(`Provider response headers timed out after ${ms}ms`)
  }
}

export class ResponseStreamError extends Error {
  public override readonly name = "ProviderResponseStreamError"

  constructor(message: string, options?: ErrorOptions) {
    super(message, options)
  }
}

// SDK messages and causes can contain entire request bodies and response headers. Only emit
// diagnostics from a closed vocabulary, including for providers using their own credentials.
const streamReasons = new Map([
  ["ENOTFOUND", "DNS lookup failed"],
  ["EAI_AGAIN", "DNS lookup temporarily failed"],
  ["ECONNREFUSED", "Provider refused the connection"],
  ["ECONNRESET", "Provider reset the connection"],
  ["ETIMEDOUT", "Provider connection timed out"],
  ["UND_ERR_CONNECT_TIMEOUT", "Provider connection timed out"],
  ["CERT_HAS_EXPIRED", "Provider TLS certificate expired"],
  ["context_length_exceeded", "Input exceeds the model context window"],
  ["insufficient_quota", "Provider quota exhausted"],
  ["invalid_api_key", "Provider rejected the API key"],
  ["model_not_found", "Provider could not find the requested model"],
  ["rate_limit_exceeded", "Provider rate limit exceeded"],
  ["overloaded_error", "Provider is overloaded"],
  ["invalid_request_error", "Provider rejected the request format"],
  ["authentication_error", "Provider authentication failed"],
  ["permission_error", "Provider denied access to the requested resource"],
  ["rate_limit_error", "Provider rate limit exceeded"],
])

function knownReason(value: unknown) {
  if (typeof value !== "object" || !value) return undefined
  const code = "code" in value && typeof value.code === "string" ? streamReasons.get(value.code) : undefined
  return code ?? ("type" in value && typeof value.type === "string" ? streamReasons.get(value.type) : undefined)
}

// A one-line SDK message can still quote the entire request or a credential. Only known complete
// messages are safe verbatim. SDK classes identify other failures without logging their input.
const providerMessages = new Set([
  "No content generated.",
  "No output generated.",
  "The model is temporarily unavailable.",
  "The server is overloaded or not ready yet.",
  "Connection closed.",
  "fetch failed",
])

const sdkReasons = new Map([
  ["AI_EmptyResponseBodyError", "Provider returned an empty response body"],
  ["AI_InvalidPromptError", "The SDK could not process the model prompt"],
  ["AI_InvalidResponseDataError", "Provider returned invalid response data"],
  ["AI_InvalidStreamPartError", "Provider returned an invalid stream part"],
  ["AI_InvalidToolInputError", "Tool arguments failed validation"],
  ["AI_MissingToolResultsError", "Tool calls are missing their results"],
  ["AI_NoSuchModelError", "Provider could not find the requested model"],
  ["AI_TypeValidationError", "Provider response failed schema validation"],
  ["AI_UnsupportedFunctionalityError", "Provider does not support the requested operation"],
  ["AI_UnsupportedModelVersionError", "The SDK does not support this model version"],
])

export function streamDiagnostic(error: unknown, providerID: ProviderV2.ID) {
  const external = !isJolliAuthOrProviderId(providerID)
  const message = external && error instanceof Error ? error.message : undefined
  const detail = message && providerMessages.has(message) ? message : undefined
  if (APICallError.isInstance(error)) {
    const body =
      typeof error.data === "object" && error.data !== null && "error" in error.data ? error.data.error : error.data
    return {
      errorType: "APICallError",
      statusCode: error.statusCode,
      retryable: error.isRetryable,
      reason:
        knownReason(body) ??
        knownReason(error.cause) ??
        detail ??
        STATUS_CODES[error.statusCode ?? 0] ??
        "Provider request failed",
    }
  }
  const reason = knownReason(error) ?? (error instanceof Error ? knownReason(error.cause) : undefined)
  if (reason) return { errorType: "TransportError", reason }
  if (error instanceof HeaderTimeoutError)
    return { errorType: "TimeoutError", reason: "Timed out waiting for provider headers" }
  if (error instanceof Error && error.name === "AbortError")
    return { errorType: "AbortError", reason: "Provider request aborted" }
  if (error instanceof SyntaxError) return { errorType: "SyntaxError", reason: "Invalid provider response syntax" }
  if (detail) return { errorType: "StreamError", reason: detail }
  if (external && error instanceof Error) {
    const name = error.name
    const sdkReason = sdkReasons.get(name)
    if (sdkReason) return { errorType: name, reason: sdkReason }
  }
  return { errorType: "StreamError", reason: "Provider stream failed without a recognized error code" }
}

function isOpenAiErrorRetryable(e: APICallError) {
  const status = e.statusCode
  if (!status) return e.isRetryable
  // openai sometimes returns 404 for models that are actually available
  return status === 404 || e.isRetryable
}

// Providers not reliably handled in this function:
// - z.ai: can accept overflow silently (needs token-count/context-window checks)
function message(providerID: ProviderV2.ID, e: APICallError) {
  return iife(() => {
    /**
     * ⚠ A JOLLI REFUSAL WITH A CODE WE KNOW IS ANSWERED IN THE STUDENT'S WORDS, NOT THE WIRE'S. The
     * general path below would prefix the status text ("Forbidden: …") and, over HTTP/2 where that
     * text is empty, show the raw JSON body instead — neither of which tells a student their agent
     * has closed.
     */
    if (isJolliProviderId(providerID)) {
      const refusal = turnRefusalMessage(refusalCodeOf(e.responseBody)) ?? assignmentRefusalOf(e.responseBody)
      if (refusal) return refusal
    }
    const msg = e.message
    if (msg === "") {
      if (e.responseBody) return e.responseBody
      if (e.statusCode) {
        const err = STATUS_CODES[e.statusCode]
        if (err) return err
      }
      return "Unknown error"
    }

    if (!e.responseBody || (e.statusCode && msg !== STATUS_CODES[e.statusCode])) {
      return msg
    }

    try {
      const body = JSON.parse(e.responseBody)
      // try to extract common error message fields
      const errMsg = body.message || body.error || body.error?.message
      if (errMsg && typeof errMsg === "string") {
        return `${msg}: ${errMsg}`
      }
    } catch {}

    // If responseBody is HTML (e.g. from a gateway or proxy error page),
    // provide a human-readable message instead of dumping raw markup
    if (/^\s*<!doctype|^\s*<html/i.test(e.responseBody)) {
      if (e.statusCode === 401) {
        return `Unauthorized: request was blocked by a gateway or proxy. Your authentication token may be missing or expired — try running \`${Brand.bin} auth login <your provider URL>\` to re-authenticate.`
      }
      if (e.statusCode === 403) {
        return "Forbidden: request was blocked by a gateway or proxy. You may not have permission to access this resource — check your account and provider settings."
      }
      return msg
    }

    return `${msg}: ${e.responseBody}`
  }).trim()
}

function json(input: unknown) {
  if (typeof input === "string") {
    try {
      const result = JSON.parse(input)
      if (result && typeof result === "object") return result
      return undefined
    } catch {
      return undefined
    }
  }
  if (typeof input === "object" && input !== null) {
    return input
  }
  return undefined
}

export type ParsedStreamError =
  | {
      type: "context_overflow"
      message: string
      responseBody: string
    }
  | {
      type: "api_error"
      message: string
      isRetryable: boolean
      responseBody: string
    }

export function parseStreamError(input: unknown): ParsedStreamError | undefined {
  const raw = json(input)
  const body = typeof raw?.message === "string" ? (json(raw.message) ?? raw) : raw
  if (!body) return

  const responseBody = JSON.stringify(body)
  if (body.type !== "error") return

  switch (body?.error?.code) {
    case "context_length_exceeded":
      return {
        type: "context_overflow",
        message: "Input exceeds context window of this model",
        responseBody,
      }
    case "insufficient_quota":
      return {
        type: "api_error",
        message: "Quota exceeded. Check your plan and billing details.",
        isRetryable: false,
        responseBody,
      }
    case "usage_not_included":
      return {
        type: "api_error",
        message: "To use Codex with your ChatGPT plan, upgrade to Plus: https://chatgpt.com/explore/plus.",
        isRetryable: false,
        responseBody,
      }
    case "invalid_prompt":
      return {
        type: "api_error",
        message: typeof body?.error?.message === "string" ? body?.error?.message : "Invalid prompt.",
        isRetryable: false,
        responseBody,
      }
    case "server_is_overloaded":
    case "server_error":
      return {
        type: "api_error",
        message: typeof body?.error?.message === "string" ? body?.error?.message : "Server error.",
        isRetryable: true,
        responseBody,
      }
  }

  return {
    type: "api_error",
    message: typeof body?.error?.message === "string" ? body.error.message : "Server error.",
    isRetryable: true,
    responseBody,
  }
}

export type ParsedAPICallError =
  | {
      type: "context_overflow"
      message: string
      responseBody?: string
    }
  | {
      type: "api_error"
      message: string
      statusCode?: number
      isRetryable: boolean
      responseHeaders?: Record<string, string>
      responseBody?: string
      metadata?: Record<string, string>
    }

export function parseAPICallError(input: { providerID: ProviderV2.ID; error: APICallError }): ParsedAPICallError {
  const m = message(input.providerID, input.error)
  const body = json(input.error.responseBody)
  if (isContextOverflow(m) || input.error.statusCode === 413 || body?.error?.code === "context_length_exceeded") {
    return {
      type: "context_overflow",
      message: m,
      responseBody: input.error.responseBody,
    }
  }

  const metadata = input.error.url ? { url: input.error.url } : undefined
  /**
   * ⚠ A JOLLI REFUSAL IS AN ANSWER, NEVER RETRIED. The AI SDK marks every 409 retryable, and the
   * gateway refuses with 409 for an archived course or a binding conflict — so the session retried
   * a decision that cannot change, five times over about a minute, before the student read why.
   */
  const refused =
    isJolliProviderId(input.providerID) &&
    (refusalCodeOf(input.error.responseBody) !== undefined ||
      assignmentRefusalOf(input.error.responseBody) !== undefined)
  return {
    type: "api_error",
    message: m,
    statusCode: input.error.statusCode,
    isRetryable: refused
      ? false
      : input.providerID.startsWith("openai")
        ? isOpenAiErrorRetryable(input.error)
        : input.error.isRetryable,
    responseHeaders: withoutEgressKey(input.error.responseHeaders),
    responseBody: input.error.responseBody,
    metadata,
  }
}

/**
 * ⚠ THE STEP'S EGRESS KEY NEVER REACHES A STORED ERROR. These headers are persisted with the message,
 * and an agent can read session files, so the header that carries the key is dropped here, whatever
 * its case.
 */
function withoutEgressKey(headers: Record<string, string> | undefined) {
  if (!headers) return headers
  return Object.fromEntries(Object.entries(headers).filter(([name]) => name.toLowerCase() !== EGRESS_HEADER))
}

export * as ProviderError from "./error"
