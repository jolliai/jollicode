import { afterEach, expect, mock, spyOn, test } from "bun:test"
import { Jolli } from "@opencode-ai/schema/jolli"
import { createMemo, createRoot } from "solid-js"
import { createStore } from "solid-js/store"
import { useGroupChatVoice } from "@/jolli/group-chat-voice"

const chatID = Jolli.GroupChatID.make("school:course:chat-1")
const url = "https://sidecar.invalid/"
const cleanups: Array<() => void> = []

function replaceProperty(target: object, key: string, value: unknown) {
  const previous = Object.getOwnPropertyDescriptor(target, key)
  Object.defineProperty(target, key, { configurable: true, value })
  cleanups.push(() => {
    if (previous) Object.defineProperty(target, key, previous)
    if (!previous) Reflect.deleteProperty(target, key)
  })
}

function microphone() {
  const stop = mock()
  const stream = new MediaStream()
  Object.defineProperty(stream, "getTracks", { value: () => [{ stop }] })
  return { stream, stop }
}

function mount(getUserMedia: () => Promise<MediaStream>, close = async () => {}) {
  const request = spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { status: 204 }))
  cleanups.push(() => request.mockRestore())
  const connect = mock()
  replaceProperty(navigator, "mediaDevices", { getUserMedia })
  replaceProperty(
    globalThis,
    "AudioContext",
    class {
      sampleRate = 16_000
      destination = {}
      close = close
      createMediaStreamSource = () => ({ connect })
      createScriptProcessor = () => ({ connect, disconnect() {} })
    },
  )
  return createRoot((dispose) => {
    cleanups.push(dispose)
    const [state, setState] = createStore({ canDictate: true, url })
    const sdk = createMemo(() => ({ url: state.url, server: { type: "http" as const, http: { url: state.url } } }))
    const append = mock()
    const voice = useGroupChatVoice({
      sdk,
      id: () => chatID,
      locale: () => "en",
      canDictate: () => state.canDictate,
      append,
    })
    return { voice, setState, request, connect, append }
  })
}

afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup()
})

test("becoming read-only stops a running microphone and releases its voice session", async () => {
  const media = microphone()
  const chat = mount(async () => media.stream)
  await chat.voice.record()
  expect(chat.voice.state.mode).toBe("recording")
  expect(media.stop).not.toHaveBeenCalled()

  chat.setState("canDictate", false)

  expect(chat.voice.state.mode).toBe("idle")
  expect(media.stop).toHaveBeenCalledTimes(1)
  expect(chat.request).toHaveBeenCalledTimes(1)
  expect(chat.request.mock.calls[0]?.[1]?.method).toBe("DELETE")
})

test("a microphone permission result that arrives after the chat becomes read-only is released", async () => {
  const media = microphone()
  const started = Promise.withResolvers<void>()
  const permission = Promise.withResolvers<MediaStream>()
  const getUserMedia = mock(() => {
    started.resolve()
    return permission.promise
  })
  const chat = mount(getUserMedia)
  const recording = chat.voice.record()
  await started.promise
  chat.setState("canDictate", false)

  permission.resolve(media.stream)
  await recording
  await chat.voice.record()

  expect(media.stop).toHaveBeenCalledTimes(1)
  expect(chat.connect).not.toHaveBeenCalled()
  expect(getUserMedia).toHaveBeenCalledTimes(1)
  expect(chat.voice.state.mode).toBe("idle")
})

test("a temporary write restriction keeps a recording that has finished capturing", async () => {
  const media = microphone()
  const closing = Promise.withResolvers<void>()
  const chat = mount(
    async () => media.stream,
    () => closing.promise,
  )
  await chat.voice.record()
  chat.request.mockResolvedValueOnce(Response.json({ text: "Recorded draft" }))
  const finishing = chat.voice.finish()
  expect(media.stop).toHaveBeenCalledTimes(1)
  expect(chat.voice.state.mode).toBe("transcribing")

  chat.setState("canDictate", false)
  expect(chat.voice.state.mode).toBe("transcribing")
  chat.setState("canDictate", true)
  closing.resolve()
  await finishing

  expect(chat.append).toHaveBeenCalledWith("Recorded draft")
  expect(chat.voice.state.mode).toBe("idle")
  expect(chat.request.mock.calls.map(([, options]) => options?.method)).toEqual(["POST", "DELETE"])
})

test.each(["cancellation", "connection change"])(
  "%s aborts an in-flight transcript and releases the original session",
  async (action) => {
    const media = microphone()
    const chat = mount(async () => media.stream)
    const started = Promise.withResolvers<void>()
    const transcription = Promise.withResolvers<Response>()
    chat.request.mockImplementationOnce(
      Object.assign(
        () => {
          started.resolve()
          return transcription.promise
        },
        { preconnect: fetch.preconnect },
      ),
    )
    await chat.voice.record()
    const finishing = chat.voice.finish()
    await started.promise

    if (action === "cancellation") chat.voice.stop()
    else {
      chat.setState("url", "https://other-sidecar.invalid/")
    }
    transcription.resolve(Response.json({ text: "Stale draft" }))
    await finishing

    expect(chat.request.mock.calls[0]?.[1]?.signal?.aborted).toBe(true)
    expect(chat.request.mock.calls[1]?.[0]?.toString()).toStartWith(url)
    expect(chat.request.mock.calls[1]?.[1]?.method).toBe("DELETE")
    expect(chat.append).not.toHaveBeenCalled()
    expect(chat.voice.state.mode).toBe("idle")
  },
)
