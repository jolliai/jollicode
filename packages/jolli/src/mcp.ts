/**
 * THE JOLLIEDU COURSE-CHAT MCP SERVER, AND THE CREDENTIAL IT IS REACHED WITH.
 *
 * ⚠ THE TOKEN IS ATTACHED TO EACH REQUEST, NEVER WRITTEN INTO CONFIG. The CLI JWT rotates, and a
 * copy stitched into the discovered entry's headers was frozen at config load: once it aged out
 * every course tool answered 401 until the process restarted. It also made the credential part of
 * the resolved config, which `GET /config` and `debug config` print verbatim. Reading it from the
 * session at request time, as the model providers' `fetch` does, fixes both.
 *
 * ⚠ THE DESTINATION IS CHECKED BEFORE THE CREDENTIAL IS ATTACHED. A coursework repository can
 * declare its own `mcp.jolliedu`, and discovery replaces it only when discovery succeeds, so the
 * name alone says nothing about where a request is going. The student's token only goes to a Jolli
 * origin — the same allowlist sign-in and the gateway requests are held to.
 */
import { orgScopeHeaders, type OrgScope } from "./org-scoped-id.js"
import { isJolliOriginAllowed } from "./origin.js"

/** The server key the tenant's discovery answer uses, and so the prefix of every tool it contributes. */
export const JOLLI_MCP_SERVER = "jolliedu"

export interface JolliMcpScope {
  readonly org: OrgScope | undefined
  readonly binding?: { readonly sessionID: string; readonly courseId: number; readonly assistantId: number }
}

export interface JolliMcpAccess {
  readonly token: string
  /** Identifies this sign-in across token rotations. */
  readonly identity: string
  /** The home routing hint for a path-based deployment, supplied by the host. */
  readonly tenantSlug?: string
}

/** The credential capabilities the host supplies to the transport. */
export interface JolliMcpCredential {
  /** The active sign-in's access and routing, renewed first when its token is close to expiry. */
  readonly request: () => Promise<JolliMcpAccess>
  /** Renew the refused sign-in, failing if it is no longer active. */
  readonly refused: (previous: JolliMcpAccess) => Promise<JolliMcpAccess>
}

/**
 * A `fetch` for the Jolliedu MCP transport that carries the current CLI credential.
 *
 * Any authorization header the entry was configured with is dropped on a Jolli origin, so exactly
 * one credential is ever sent there, whatever case a config wrote the header name in. Elsewhere the
 * request is passed through as configured and carries no Jolli credential.
 *
 * Session-scoped connector listings and calls use the course org and session identifiers supplied
 * by `scope`. Handshakes, shared listings and other unscoped requests use only the active credential's
 * home tenant hint. The gateway remains responsible for authorizing the destination scope.
 *
 * ⚠ `scope` IS SYNCHRONOUS AND CANNOT FAIL. The caller names the org of the session it acts for —
 * read off a session it already holds — before the call starts, so there is no session read here
 * that could fail and leave the request with no right org to go to.
 *
 * Renew at most once after a refusal. The retry keeps the original route and requires a different
 * token from the same sign-in.
 */
export function jolliMcpFetch(
  credential: JolliMcpCredential,
  scope: () => JolliMcpScope | undefined,
  send: (input: string | URL, init?: RequestInit) => Promise<Response>,
) {
  return async function jolliMcpRequest(input: string | URL, init?: RequestInit): Promise<Response> {
    if (!isJolliOriginAllowed(input.toString())) return send(input, init)
    const target = scope()
    const scopedHeaders = orgScopeHeaders(target?.org)
    const headers = new Headers(init?.headers)
    for (const name of ["x-jolli-conversation-id", "x-jolli-space-id", "x-jolli-assistant-id"]) headers.delete(name)
    if (target?.binding) {
      headers.set("x-jolli-conversation-id", target.binding.sessionID)
      headers.set("x-jolli-space-id", String(target.binding.courseId))
      headers.set("x-jolli-assistant-id", String(target.binding.assistantId))
    }
    headers.delete("x-jolli-org-scope")
    headers.delete("x-tenant-slug")
    headers.delete("x-org-slug")
    const access = { ...(await untilAborted(credential.request(), init?.signal)) }
    headers.set("authorization", `Bearer ${access.token}`)
    if (access.tenantSlug) headers.set("x-tenant-slug", access.tenantSlug)
    for (const [name, value] of Object.entries(scopedHeaders)) headers.set(name, value)
    const answer = await send(input, { ...init, headers })
    if (answer.status !== 401) return answer

    /**
     * ⚠ ONE RETRY, AND ONLY WITH A DIFFERENT TOKEN. A token revoked while still young is refused
     * long before it expires, and only a refusal reaches the renewal path. `refused` answers with
     * the token we sent when the backend could not be reached; re-sending that would just fail again.
     * A streamed body cannot be sent twice, so it gets the renewal but not the retry.
     */
    const renewed = await untilAborted(credential.refused(access), init?.signal).catch(() => undefined)
    // A cancelled request is answered by its cancellation, as `fetch` would, not by the refusal.
    if (init?.signal?.aborted) {
      await answer.body?.cancel()
      throw init.signal.reason
    }
    if (
      !renewed ||
      renewed.identity !== access.identity ||
      renewed.tenantSlug !== access.tenantSlug ||
      renewed.token === access.token ||
      init?.body instanceof ReadableStream
    )
      return answer
    // Nothing reads the refusal now that it is being replaced, and an abandoned body holds its connection open.
    await answer.body?.cancel()
    const retryHeaders = new Headers(headers)
    retryHeaders.set("authorization", `Bearer ${renewed.token}`)
    return send(input, { ...init, headers: retryHeaders })
  }
}

/**
 * The credential's answer, or the request's cancellation if that comes first.
 *
 * ⚠ A CANCELLED CALL MUST NOT WAIT ON A RENEWAL. Renewing can hold a file lock and then an exchange
 * with the backend for tens of seconds, and the request that asked for the token was abandoned the
 * moment its signal fired. The renewal itself carries on — other requests share it — only this
 * request stops waiting for it.
 */
function untilAborted<T>(work: Promise<T>, signal: AbortSignal | null | undefined): Promise<T> {
  if (!signal) return work
  if (signal.aborted) return Promise.reject(signal.reason)
  const { promise, reject } = Promise.withResolvers<never>()
  const onAbort = () => reject(signal.reason)
  signal.addEventListener("abort", onAbort, { once: true })
  return Promise.race([work, promise]).finally(() => signal.removeEventListener("abort", onAbort))
}
