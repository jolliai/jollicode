/**
 * THE ORG AND COURSE BINDING FOR AN MCP CALL, CARRIED FROM THE CALLER TO THE TRANSPORT'S `fetch`.
 *
 * ⚠ ONE CONNECTION SERVES EVERY SESSION. The course server is connected once per instance and its
 * `fetch` is fixed at connect time, so nothing in the request it is handed says which conversation
 * asked. The caller supplies the session scope around each course listing and tool
 * call, and the `fetch` reads it back from async context.
 *
 * ⚠ PASS ONLY THE ORG AND BINDING. Every caller already holds the session it acts for, so it reads the
 * org off that session's binding itself; the `fetch` then needs no session read of its own, which
 * would be a database round trip on every request and a failure path with no right answer.
 *
 * ⚠ THE CALL HAS TO START INSIDE `run`. The SDK sends a request from the promise chain the call
 * begins, and every step from there to `fetch` is an await on that chain, so the context set here is
 * still current when the request goes out. Work the transport started earlier — the handshake, the
 * initial discovery, a stream opened at connect — runs outside any `run` and names no org.
 *
 * ⚠ SERVER-SIDE ONLY. `async_hooks` has no browser build, so this lives in this package rather than
 * next to `jolliMcpFetch` in core, which the app's bundle reaches through `core/jolli/sources`.
 */
import { AsyncLocalStorage } from "async_hooks"
import { courseBindingOf, type SessionLike } from "@opencode-ai/core/jolli/binding"
import type { JolliMcpScope } from "@opencode-ai/core/jolli/mcp"
import { parseCourseBinding } from "@opencode-ai/core/jolli/org-scoped-id"

// The assistant message identifies one model step. It is never sent as a header.
export type McpCall = JolliMcpScope & { readonly stepID?: string; readonly invalidBinding?: boolean }

const storage = new AsyncLocalStorage<McpCall>()

export const JolliMcpCall = {
  forSession(session: SessionLike, sessionID: string): McpCall {
    const raw = session.metadata?.["jolli"]
    if (!raw || typeof raw !== "object" || !("courseId" in raw || "assistantId" in raw)) return { org: undefined }
    const parsed = parseCourseBinding(courseBindingOf(session))
    if (!parsed) return { org: undefined, invalidBinding: true }
    const { org, courseId, assistantId } = parsed
    return { org, binding: { sessionID, courseId, assistantId } }
  },
  run<R>(call: McpCall, fn: () => R): R {
    return storage.run(call, fn)
  },
  /** The call in progress, or undefined outside any — never an error. */
  current(): McpCall | undefined {
    return storage.getStore()
  },
}
