import { describe, expect, test } from "bun:test"
import { OpenCode } from "@opencode/client/promise"
import { Schema } from "effect"
import { createGroupFeedQueue } from "./feed"

describe("group chat subscription", () => {
  test("a failed unwatch does not prevent watching the next chat on the same stream", async () => {
    const first = "school:course:first"
    const second = "school:course:second"
    let current = first
    const initial = Promise.withResolvers<void>()
    const changed = Promise.withResolvers<void>()
    const watched: { chatID: string; active: boolean }[] = []

    const fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init)
      const path = new URL(request.url).pathname

      if (path.endsWith("/event")) {
        const event = JSON.stringify({ type: "server.connected", data: { stream: "one" } })

        return new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new TextEncoder().encode(`data: ${event}\n\n`))
            },
          }),
          { headers: { "Content-Type": "text/event-stream" } },
        )
      }

      if (path.endsWith("/watch")) {
        const chatID = decodeURIComponent(path.split("/").at(-2) ?? "")
        const body = Schema.decodeUnknownSync(Schema.Struct({ active: Schema.Boolean }))(await request.json())
        watched.push({ chatID, active: body.active })

        if (!body.active) throw new Error("Previous chat is unavailable")
      }

      return Response.json({ status: "ok" })
    }

    const client = OpenCode.make({ baseUrl: "http://127.0.0.1:4096", fetch: Object.assign(fetch, { preconnect() {} }) })
    const controller = new AbortController()
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(2500)])
    let select: (() => void) | undefined

    const running = createGroupFeedQueue()({
      client,
      signal,
      current: () => current,
      selectWatch: (watch) => {
        select = watch
      },
      list: () => undefined,
      refresh: () => (current === first ? initial.resolve() : changed.resolve()),
      reset: () => undefined,
      revoked: () => undefined,
      connection: () => undefined,
      answer: () => undefined,
      watching: () => undefined,
      watched: () => undefined,
    })

    try {
      await Promise.race([initial.promise, running])
      expect(select).toBeDefined()
      current = second
      select?.()
      await Promise.race([changed.promise, running])
      expect(watched).toEqual([
        { chatID: first, active: true },
        { chatID: first, active: false },
        { chatID: second, active: true },
      ])
    } finally {
      controller.abort()
      await running
    }
  })

  test("releases a late subscription before a new page subscribes to the shared stream", async () => {
    const subscribed = Promise.withResolvers<void>()
    const admit = Promise.withResolvers<void>()
    const watched = Promise.withResolvers<void>()
    const selected = "school:course:second"
    const calls: string[] = []

    const fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input))
      const operation = url.pathname.split("/").at(-1) ?? ""

      if (operation === "event") {
        const event = JSON.stringify({ type: "server.connected", data: { stream: "shared" } })

        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode(`data: ${event}\n\n`))
          },
        })

        return new Response(stream, { headers: { "Content-Type": "text/event-stream" } })
      }

      calls.push(operation)

      if (operation === "subscribe" && calls.length === 1) {
        subscribed.resolve()
        await admit.promise
      }

      if (operation === "watch" && url.pathname.includes(encodeURIComponent(selected))) watched.resolve()

      return Response.json({ status: "ok", input: init?.method })
    }

    const client = OpenCode.make({ baseUrl: "http://127.0.0.1:4096", fetch: Object.assign(fetch, { preconnect() {} }) })
    const queue = createGroupFeedQueue()

    const input = {
      client,
      current: () => selected,
      selectWatch: () => undefined,
      list: () => undefined,
      refresh: () => undefined,
      reset: () => undefined,
      revoked: () => undefined,
      connection: () => undefined,
      answer: () => undefined,
      watching: () => undefined,
      watched: () => undefined,
    }

    const one = new AbortController()
    const two = new AbortController()
    const first = queue({ ...input, signal: one.signal })

    await subscribed.promise
    one.abort()
    const second = queue({ ...input, signal: two.signal })

    try {
      admit.resolve()
      await watched.promise
      expect(calls).toEqual(["subscribe", "unsubscribe", "subscribe", "watch"])
    } finally {
      two.abort()
      await Promise.all([first, second])
    }
  })
})
