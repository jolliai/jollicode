# O89 managed client reconnection

**TypeScript** suspends new managed SDK requests during policy verification; a request already
sent always runs to its response. The TUI keeps its client MCP connection when the URL, headers
and directory stay the same. A new PTY client affects future attachments.

**Rust** also revokes the client MCP connection, including its retries, when a managed
client starts verification. A successful check of the same address and credentials preserves
already attached terminals and requests already sent, which keep waiting for their response (a
shell command the server is still running is not reported as failed, so it is not retried twice).
Failure, cancellation or an endpoint change closes those sockets and fails those requests.
The event stream ends as soon as verification starts, even one that will succeed, so the
connection loop reconnects; its `server.connected` is what lets the TUI reattach a selected
terminal and reopen MCP even when the address is unchanged. Rust does not verify each request
while the event stream is down, as TypeScript does: only requests during a verification, or after
a failed one, are refused.

**Reason** Both socket clients run independently of HTTP. They can otherwise keep using a
connection or credentials after the launcher has stopped trusting the service.
