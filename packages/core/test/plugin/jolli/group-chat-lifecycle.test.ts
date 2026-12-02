import { expect, spyOn, test } from "bun:test"
import { Effect } from "effect"
import { JolliGroupChat } from "../../../src/plugin/jolli/group-chat.js"

test("reads the viewer when the host uses numeric timer handles", async () => {
  const send = Object.assign(async () => Response.json({ userId: 1 }), { preconnect: fetch.preconnect })
  const group = JolliGroupChat.make({ send, readCatalog: async () => undefined })
  const request = { origin: "https://school.jolli.ai", token: "fixture-token", identity: "student-a" }
  const pending = (() => {
    // SAFETY: Model a host that returns a numeric timer ID. Restore the timer before awaiting the response.
    using timer = spyOn(globalThis, "setTimeout").mockReturnValue(0 as unknown as ReturnType<typeof setTimeout>)
    const viewer = group.groupViewer(request)
    expect(timer).toHaveBeenCalledTimes(1)
    return viewer
  })()
  expect(await pending).toBe(1)
})

test("an account reset prevents a late profile answer from repopulating shared state", async () => {
  const arrived = Promise.withResolvers<void>()
  const reply = Promise.withResolvers<Response>()
  let requests = 0
  const send = Object.assign(
    async () => {
      requests++
      if (requests > 1) return Response.json({ userId: 2 })
      arrived.resolve()
      return reply.promise
    },
    { preconnect: fetch.preconnect },
  )
  const group = JolliGroupChat.make({ send, readCatalog: async () => undefined })
  const request = { origin: "https://school.jolli.ai", token: "fixture-token", identity: "student-a" }
  const pending = group.groupViewer(request)
  await arrived.promise
  group.reset()
  reply.resolve(Response.json({ userId: 1 }))
  expect(await pending).toBe(1)
  expect(await group.groupViewer(request)).toBe(2)
  expect(await group.groupViewer(request)).toBe(2)
  expect(requests).toBe(2)
})

test("a late course environment cannot undo the global cache reset", async () => {
  const arrived = Promise.withResolvers<void>()
  const reply = Promise.withResolvers<Response>()
  const home = { tenantSlug: "school", orgSlug: "course" }
  let requests = 0
  const send = Object.assign(
    async () => {
      requests++
      if (requests > 1) return Response.json({ home, courses: [{ id: 8, org: home }] })
      arrived.resolve()
      return reply.promise
    },
    { preconnect: fetch.preconnect },
  )
  const group = JolliGroupChat.make({ send, readCatalog: async () => undefined })
  const request = { origin: "https://school.jolli.ai", token: "fixture-token", identity: "student-a" }
  const pending = group.groupEnvironment(request)
  await arrived.promise
  group.reset()
  reply.resolve(Response.json({ home, courses: [{ id: 7, org: home }] }))
  expect((await pending).courses[0]?.id).toBe(7)
  expect((await group.groupEnvironment(request)).courses[0]?.id).toBe(8)
  expect((await group.groupEnvironment(request)).courses[0]?.id).toBe(8)
  expect(requests).toBe(2)
})

test("a list started before an account reset cannot cache tenant switches or purge offline copies", async () => {
  const arrived = Promise.withResolvers<void>()
  const oldCourses = Promise.withResolvers<Response>()
  const home = { tenantSlug: "school", orgSlug: "course" }
  const courses = [{ id: 7, org: home }]
  const switchReads: (string | null)[] = []
  const send = Object.assign(
    async (request: string | URL | Request, options?: RequestInit) => {
      const path = new URL(request instanceof Request ? request.url : request).pathname
      const auth = new Headers(options?.headers).get("authorization")
      const old = auth === "Bearer old-token"
      if (path === "/api/me/courses") {
        if (!old) return Response.json({ home, courses })
        arrived.resolve()
        return oldCourses.promise
      }
      if (path === "/api/auth/session-config") {
        switchReads.push(auth)
        return Response.json({ groupChatsEnabled: !old })
      }
      return Response.json({ convos: [], unavailable: [] })
    },
    { preconnect: fetch.preconnect },
  )
  const group = JolliGroupChat.make({ send, readCatalog: async () => undefined })
  const request = { origin: "https://school.jolli.ai", token: "old-token", identity: "student-a" }
  const pending = Effect.runPromise(group.listChats(request, [{ id: "7" }]))
  await arrived.promise
  group.reset()
  oldCourses.resolve(Response.json({ home, courses }))
  expect((await pending).complete).toBe(false)

  const current = await Effect.runPromise(group.listChats({ ...request, token: "new-token" }, [{ id: "7" }]))
  expect(current.complete).toBe(true)
  expect(current.enabledCourseIds).toEqual(["7"])
  expect(switchReads).toEqual(["Bearer new-token"])
})
