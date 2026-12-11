import { expect, test } from "bun:test"
import { createGroupReadMarker } from "./read-marker"

test("a rejected read can retry the same sequence and only successful reads suppress later attempts", async () => {
  const calls: number[] = []
  const updates: string[] = []

  const mark = createGroupReadMarker(
    async (sequence) => {
      calls.push(sequence)

      if (calls.length === 1) throw new Error("offline")

      return true
    },
    () => updates.push("updated"),
  )

  await expect(mark(12)).rejects.toThrow("offline")
  expect(updates).toEqual([])
  await mark(12)
  await mark(12)
  await mark(10)
  expect(calls).toEqual([12, 12])
  expect(updates).toEqual(["updated"])
})

test("a refused read leaves the same sequence available for the next snapshot", async () => {
  const calls: number[] = []
  const updates: string[] = []

  const mark = createGroupReadMarker(
    async (sequence) => {
      calls.push(sequence)

      return calls.length > 1
    },
    () => updates.push("updated"),
  )

  await mark(7)
  expect(updates).toEqual([])
  await mark(7)
  expect(calls).toEqual([7, 7])
  expect(updates).toEqual(["updated"])
})

test("an older acknowledgement arriving last cannot lower the acknowledged sequence", async () => {
  const first = Promise.withResolvers<boolean>()
  const second = Promise.withResolvers<boolean>()
  const calls: number[] = []

  const mark = createGroupReadMarker(
    (sequence) => {
      calls.push(sequence)

      return sequence === 10 ? first.promise : second.promise
    },
    () => {},
  )

  const older = mark(10)
  const newer = mark(20)

  second.resolve(true)
  await newer
  first.resolve(true)
  await older
  await mark(15)
  expect(calls).toEqual([10, 20])
})
