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
import { orgScopeHeaders, type OrgScope } from "./org-scoped-id"
import { isJolliOriginAllowed } from "./origin"

/** The server key the tenant's discovery answer uses, and so the prefix of every tool it contributes. */
export const JOLLI_MCP_SERVER = "jolliedu"

export type JolliMcpScope = {
  readonly org: OrgScope | undefined
  readonly binding?: { readonly sessionID: string; readonly courseId: number; readonly assistantId: number }
}

/** The session calls the fetch needs, as promises so this module does not depend on the runtime. */
export interface JolliMcpCredential {
  /** A usable access token, renewed first when it is close to expiry. */
  readonly token: () => Promise<string>
  /** Renew after the server refused `token`, answering with its replacement. */
  readonly refused: (token: string) => Promise<string>
}

/**
 * A `fetch` for the Jolliedu MCP transport that carries the current CLI credential.
 *
 * Any authorization header the entry was configured with is dropped on a Jolli origin, so exactly
 * one credential is ever sent there, whatever case a config wrote the header name in. Elsewhere the
 * request is passed through as configured and carries no Jolli credential.
 *
 * A request made in another org names that org, read through `scope` when the request goes out.
 * Its headers are set, not added, so a tenant header the entry was configured with is replaced
 * rather than sent alongside the target. A request made for no session — the handshake, the initial
 * discovery — or for one with no org names none and reaches the home org as before. The lookup is
 * required, not defaulted: a caller that left it out would still type-check and quietly send every
 * course call to the home org.
 *
 * ⚠ `scope` IS SYNCHRONOUS AND CANNOT FAIL. The caller names the org of the session it acts for —
 * read off a session it already holds — before the call starts, so there is no session read here
 * that could fail and leave the request with no right org to go to.
 *
 * ⚠ THE SAME ATTACH-RENEW-RETRY SHAPE AS THE MODEL PROVIDERS' `fetch` IN `plugin/jolli.ts`, KEPT
 * APART ON PURPOSE. That one sits on every model call, is handed a `Request` on some SDK paths and so
 * has to clone its body before the first send, and strips vendor key headers off foreign
 * destinations; the MCP transport only ever passes a URL and an init. Merging them would put every
 * model call's credential path behind a change made for this one. Discovery at config load is a
 * third copy for a different reason: it runs on Effect's HTTP client, not on `fetch`. A change to
 * the renewal rule — one retry, and only with a different token — has to be made in all three.
 */
export function jolliMcpFetch(
  credential: JolliMcpCredential,
  scope: () => JolliMcpScope | undefined,
  send: (input: string | URL, init?: RequestInit) => Promise<Response> = fetch,
) {
  return async function jolliMcpRequest(input: string | URL, init?: RequestInit): Promise<Response> {
    if (!isJolliOriginAllowed(input.toString())) return send(input, init)
    const { org, binding } = scope() ?? {}
    const headers = new Headers(init?.headers)
    // A configured header cannot stand in for a session binding.
    for (const name of ["x-jolli-conversation-id", "x-jolli-space-id", "x-jolli-assistant-id"]) headers.delete(name)
    if (binding) {
      headers.set("x-jolli-conversation-id", binding.sessionID)
      headers.set("x-jolli-space-id", String(binding.courseId))
      headers.set("x-jolli-assistant-id", String(binding.assistantId))
    }
    const token = await untilAborted(credential.token(), init?.signal)
    headers.set("authorization", `Bearer ${token}`)
    for (const [name, value] of Object.entries(orgScopeHeaders(org))) headers.set(name, value)
    const answer = await send(input, { ...init, headers })
    if (answer.status !== 401) return answer

    /**
     * ⚠ ONE RETRY, AND ONLY WITH A DIFFERENT TOKEN. A token revoked while still young is refused
     * long before it expires, and only a refusal reaches the renewal path. `refused` answers with
     * the token we sent when the backend could not be reached; re-sending that would just fail again.
     * A streamed body cannot be sent twice, so it gets the renewal but not the retry.
     */
    const renewed = await untilAborted(credential.refused(token), init?.signal).catch(() => undefined)
    // A cancelled request is answered by its cancellation, as `fetch` would, not by the refusal.
    if (init?.signal?.aborted) {
      await answer.body?.cancel()
      throw init.signal.reason
    }
    if (!renewed || renewed === token || init?.body instanceof ReadableStream) return answer
    // Nothing reads the refusal now that it is being replaced, and an abandoned body holds its connection open.
    await answer.body?.cancel()
    headers.set("authorization", `Bearer ${renewed}`)
    return send(input, { ...init, headers })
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
