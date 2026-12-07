import { expect, test } from "bun:test"
import type { ModelKey, ModelSelection } from "@/providers/models/selection"
import { allowedModelSelection } from "./selection"

// SAFETY: allowedModelSelection reads only a model's id and provider id.
const model = (providerID: string, id: string) =>
  ({ id, provider: { id: providerID } }) as NonNullable<ReturnType<ModelSelection["current"]>>

const selection = (all: ReturnType<typeof model>[], picked: (ModelKey | undefined)[]) =>
  ({
    ready: Object.assign(() => true, { promise: undefined }),
    key: () => undefined,
    current: () => undefined,
    recent: () => all,
    favorite: { list: () => all, toggle() {} },
    list: () => all,
    cycle(_direction: 1 | -1) {},
    set: (item: ModelKey | undefined) => void picked.push(item),
    visible: () => true,
    setVisibility() {},
    variant: {
      configured: () => undefined,
      current: () => undefined,
      list: () => [],
      set() {},
      cycle() {},
    },
  }) satisfies ModelSelection

test("a composer whose models are narrowed neither lists nor picks the others", () => {
  const picked: (ModelKey | undefined)[] = []
  const all = [model("school-anthropic", "sonnet"), model("openai", "gpt"), model("school-openai", "mini")]

  const source = {
    ...selection(all, picked),
    recent: () => [all[1], undefined, all[0]],
    favorite: { list: () => [all[1], all[2]], toggle() {} },
  } satisfies ModelSelection

  const narrowed = allowedModelSelection(
    source,
    (item) => item.providerID.startsWith("school-"),
    () => undefined,
  )

  expect(narrowed.list().map((item) => item.id)).toEqual(["sonnet", "mini"])
  expect(narrowed.recent().map((item) => item?.id)).toEqual(["sonnet"])
  expect(narrowed.favorite.list().map((item) => item.id)).toEqual(["mini"])

  narrowed.set({ providerID: "openai", modelID: "gpt" })
  narrowed.set({ providerID: "school-openai", modelID: "mini" })
  // Clearing the pick always goes through: it returns the draft to its default.
  narrowed.set(undefined)

  expect(picked).toEqual([{ providerID: "school-openai", modelID: "mini" }, undefined])
})

test("a narrowed composer offers only the speeds and recent models it allows", () => {
  const picked: (ModelKey | undefined)[] = []
  const speeds: (string | undefined)[] = []
  const all = [model("school-anthropic", "sonnet"), model("openai", "gpt"), model("school-openai", "mini")]

  const source = {
    ...selection(all, picked),
    key: () => ({ providerID: "school-anthropic", modelID: "sonnet" }),
    standard: () => all[0],
    favorite: { list: () => [], toggle() {} },
    speed: {
      list: () => [
        { id: "fast", faster: true },
        { id: "turbo", faster: true },
      ],
      current: () => undefined,
      set: (speed: string | undefined) => void speeds.push(speed),
      cycle() {},
    },
  } satisfies ModelSelection

  // The fast speed runs as a school model; turbo as one the course does not grant.
  const narrowed = allowedModelSelection(
    source,
    (item) => item.providerID.startsWith("school-"),
    (_, speed) =>
      speed === "turbo"
        ? { providerID: "openai", modelID: "turbo" }
        : { providerID: "school-anthropic", modelID: `sonnet-${speed}` },
  )

  expect(narrowed.speed?.list().map((speed) => speed.id)).toEqual(["fast"])
  narrowed.speed?.set("turbo")
  narrowed.speed?.cycle()
  narrowed.cycle(1)

  expect(speeds).toEqual(["fast"])
  expect(picked).toEqual([{ providerID: "school-openai", modelID: "mini" }])
})
