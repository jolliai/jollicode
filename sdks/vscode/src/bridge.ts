import { randomBytes, timingSafeEqual } from "node:crypto"
import { createServer } from "node:http"
import { WebSocket, WebSocketServer } from "ws"

export type FileMention = { filePath: string; lineStart?: number; lineEnd?: number }
const maxPendingMentions = 32

/** Each terminal gets a private editor connection. It can append file references, never submit or execute. */
export async function createBridge() {
  const token = randomBytes(32).toString("hex")
  const credential = Buffer.from(token)
  const server = createServer((_request, response) => response.writeHead(404).end())
  const sockets = new WebSocketServer({ noServer: true, maxPayload: 16_384 })
  const ready = new Set<WebSocket>()
  const pending: FileMention[] = []
  server.on("upgrade", (request, socket, head) => {
    const value = request.headers["x-claude-code-ide-authorization"]
    const provided = typeof value === "string" ? Buffer.from(value) : undefined
    if (
      request.headers.origin ||
      !provided ||
      provided.length !== credential.length ||
      !timingSafeEqual(provided, credential)
    ) {
      socket.end("HTTP/1.1 403 Forbidden\r\n\r\n")
      return
    }
    sockets.handleUpgrade(request, socket, head, (client) => sockets.emit("connection", client))
  })
  const send = (socket: WebSocket, mention: FileMention) =>
    socket.send(
      JSON.stringify({
        jsonrpc: "2.0",
        method: "at_mentioned",
        params: mention,
      }),
    )
  sockets.on("connection", (socket) => {
    socket.on("error", () => socket.close())
    socket.on("close", () => ready.delete(socket))
    socket.on("message", (data) => {
      const message: unknown = (() => {
        try {
          return JSON.parse(data.toString())
        } catch {
          return undefined
        }
      })()
      if (!message || typeof message !== "object" || !("method" in message)) return
      if (message.method === "initialize" && "id" in message)
        socket.send(
          JSON.stringify({
            jsonrpc: "2.0",
            id: message.id,
            result: { protocolVersion: "2025-11-25", serverInfo: { name: "Jolli Code VS Code", version: "1" } },
          }),
        )
      if (message.method !== "notifications/initialized") return
      ready.add(socket)
      pending.splice(0).forEach((mention) => send(socket, mention))
    })
  })
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject)
    server.listen(0, "127.0.0.1", resolve)
  })
  const address = server.address()
  if (!address || typeof address === "string") throw new Error("Could not bind the editor connection")
  return {
    port: address.port,
    token,
    append(mention: FileMention) {
      const socket = [...ready].find((client) => client.readyState === WebSocket.OPEN)
      if (!socket) {
        if (pending.length === maxPendingMentions) pending.shift()
        pending.push(mention)
        return
      }
      send(socket, mention)
    },
    dispose() {
      pending.length = 0
      sockets.clients.forEach((socket) => socket.terminate())
      sockets.close()
      server.close()
    },
  }
}
