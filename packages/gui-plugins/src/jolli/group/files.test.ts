import { expect, jest, test } from "bun:test"
import { uploadAttachment } from "./files"

const flush = () => new Promise<void>((resolve) => setImmediate(resolve))

test("a temporary status failure retries, then a definitive refusal ends processing", async () => {
  jest.useFakeTimers()
  const controller = new AbortController()
  let calls = 0
  let finished = false

  const upload = uploadAttachment({
    file: new File(["course notes"], "notes.txt"),
    signal: controller.signal,
    upload: async () => Response.json({ id: 4, state: "pending" }),
    status: async () => {
      calls += 1

      return calls === 1 ? undefined : null
    },
  }).then((value) => {
    finished = true

    return value
  })

  try {
    await flush()
    jest.advanceTimersByTime(1500)
    await flush()
    expect(calls).toBe(1)
    expect(finished).toBe(false)
    jest.advanceTimersByTime(1500)
    await flush()
    expect(calls).toBe(2)
    expect(finished).toBe(true)
    expect(await upload).toBeUndefined()
  } finally {
    controller.abort()
    await upload
    jest.useRealTimers()
  }
})
