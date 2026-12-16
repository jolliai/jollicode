import { Option, Schema } from "effect"
import { createKeyed } from "@opencode/plugin/gui"
import { createSignal, onCleanup } from "solid-js"
import { uuid } from "@opencode/util/uuid"
import { wait } from "./files"
import { voiceWav } from "./voice-wav"

const Transcription = Schema.decodeUnknownOption(Schema.Struct({ text: Schema.String }))

type Mode = "idle" | "requesting" | "recording" | "transcribing" | "playing"

export function createGroupVoice(input: {
  readonly request: (suffix: string, init: RequestInit) => Promise<Response>
  readonly locale: () => string
  /** Whether the chat takes messages now. Capture stops when it does not; a clip already recorded still transcribes. */
  readonly canDictate: () => boolean
  readonly append: (text: string) => void
  readonly onFailure: () => void
}) {
  const [mode, setMode] = createSignal<Mode>("idle")
  const [playing, setPlaying] = createSignal<number>()
  let activity: { session: string; controller: AbortController } | undefined

  let recorder:
    | {
        readonly media: MediaStream
        readonly context: AudioContext
        readonly processor: ScriptProcessorNode
        readonly chunks: Float32Array[]
        readonly run: ReturnType<typeof begin>
      }
    | undefined

  let timer: ReturnType<typeof setTimeout> | undefined

  const stop = () => {
    const old = activity

    activity = undefined
    clearTimeout(timer)
    old?.controller.abort()
    void closeRecorder()
    setMode("idle")
    setPlaying(undefined)

    if (old) {
      void input
        .request("/session", {
          method: "DELETE",
          headers: { "X-Voice-Session": old.session },
          signal: AbortSignal.timeout(5000),
        })
        .then(
          (response) => response.body?.cancel(),
          () => undefined,
        )
        .catch(() => undefined)
    }
  }

  onCleanup(stop)
  // The server checks access again for a recording already waiting for its transcript.
  createKeyed(() => !input.canDictate() && (mode() === "requesting" || mode() === "recording"), stop)

  const begin = (next: Mode) => {
    if (activity) stop()
    const session = uuid()
    const controller = new AbortController()
    const signal = controller.signal

    const headers = {
      "X-Voice-Session": session,
      "X-Voice-Locale": input.locale().toLowerCase().startsWith("es") ? "es" : "en",
      "X-Request-Id": uuid(),
    }

    activity = { session, controller }
    setMode(next)

    return { signal, headers }
  }

  const record = async () => {
    if (!input.canDictate()) return
    const run = begin("requesting")
    const media = await navigator.mediaDevices?.getUserMedia({ audio: true, video: false }).catch(() => undefined)

    if (run.signal.aborted || !media) {
      media?.getTracks().forEach((track) => track.stop())

      if (!run.signal.aborted) {
        input.onFailure()
        stop()
      }

      return
    }

    try {
      const context = new AudioContext({ sampleRate: 16_000 })
      const processor = context.createScriptProcessor(4096, 1, 1)
      const chunks: Float32Array[] = []

      recorder = { media, context, processor, chunks, run }
      processor.onaudioprocess = (event) => chunks.push(new Float32Array(event.inputBuffer.getChannelData(0)))
      context.createMediaStreamSource(media).connect(processor)
      processor.connect(context.destination)
      await context.resume()

      if (run.signal.aborted) return
      setMode("recording")
      timer = setTimeout(() => void finish(), 110_000)
    } catch {
      media.getTracks().forEach((track) => track.stop())

      if (!run.signal.aborted) {
        input.onFailure()
        stop()
      }
    }
  }

  const closeRecorder = async () => {
    const current = recorder

    recorder = undefined

    if (!current) return
    current.processor.onaudioprocess = null
    current.processor.disconnect()
    current.media.getTracks().forEach((track) => track.stop())
    await current.context.close().catch(() => undefined)
  }

  const finish = async () => {
    const current = recorder

    if (mode() !== "recording" || !current) return

    if (!input.canDictate()) return stop()
    clearTimeout(timer)
    setMode("transcribing")
    await closeRecorder()

    if (current.run.signal.aborted) return

    await transcribe(voiceWav(current.chunks, current.context.sampleRate), current.run).catch(() => {
      if (!current.run.signal.aborted) input.onFailure()
    })

    if (!current.run.signal.aborted) stop()
  }

  const transcribe = async (audio: Blob, run: ReturnType<typeof begin>) => {
    if (audio.size <= 44) throw new Error("No recording")
    const signal = AbortSignal.any([run.signal, AbortSignal.timeout(150_000)])

    let response = await input.request("/transcription", {
      method: "POST",
      headers: { ...run.headers, "Content-Type": "audio/wav" },
      body: audio,
      signal,
    })

    while (response.status === 202 && !signal.aborted) {
      const retryAfter = Number(response.headers.get("Retry-After")) || 1

      await response.body?.cancel()
      await wait(Math.min(5000, Math.max(500, retryAfter * 1000)), signal)
      signal.throwIfAborted()
      response = await input.request(`/transcription/${encodeURIComponent(run.headers["X-Request-Id"])}`, {
        headers: run.headers,
        signal,
      })
    }

    if (!response.ok) {
      await response.body?.cancel()
      throw new Error("Transcription failed")
    }

    const answer = Option.getOrUndefined(Transcription(await response.json()))

    signal.throwIfAborted()

    if (!answer) throw new Error("Invalid transcription")

    if (answer.text.trim()) input.append(answer.text.trim())
  }

  const play = async (messageId: number) => {
    const run = begin("playing")

    setPlaying(messageId)
    let version: string | undefined
    let count = 1

    for (let segment = 0; segment < count && !run.signal.aborted; segment++) {
      const response = await input
        .request("/read-aloud", {
          method: "POST",
          headers: { ...run.headers, "Content-Type": "application/json" },
          body: JSON.stringify({ messageId, segment, narrationVersion: version }),
          signal: AbortSignal.any([run.signal, AbortSignal.timeout(60_000)]),
        })
        .catch(() => undefined)

      if (run.signal.aborted) break

      if (!response?.ok) {
        await response?.body?.cancel()
        input.onFailure()
        break
      }

      if (segment === 0) {
        version = response.headers.get("X-Voice-Narration-Version") ?? undefined
        count = Number(response.headers.get("X-Voice-Segment-Count"))

        if (!version || !Number.isSafeInteger(count) || count < 1 || count > 500) {
          await response.body?.cancel()
          input.onFailure()
          break
        }
      }

      const blob = await response.blob().catch(() => undefined)

      if (run.signal.aborted) break

      if (!blob || !(await playSegment(blob, run.signal))) {
        if (!run.signal.aborted) input.onFailure()
        break
      }
    }

    if (!run.signal.aborted) stop()
  }

  return { mode, playing, record, finish, play, stop }
}

async function playSegment(blob: Blob, signal: AbortSignal) {
  const url = URL.createObjectURL(blob)
  const player = new Audio(url)

  try {
    return await new Promise<boolean>((resolve) => {
      const finish = (played: boolean) => {
        signal.removeEventListener("abort", cancel)
        player.onended = null
        player.onerror = null
        resolve(played)
      }

      const cancel = () => finish(false)

      if (signal.aborted) return cancel()
      signal.addEventListener("abort", cancel, { once: true })
      player.onended = () => finish(true)
      player.onerror = () => finish(false)
      void player.play().catch(() => finish(false))
    })
  } finally {
    player.pause()
    player.removeAttribute("src")
    URL.revokeObjectURL(url)
  }
}
