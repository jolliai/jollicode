import { expect, test } from "bun:test"
import { closeReferenceTab, openReferenceTab, type ReferenceTab } from "./reference-tabs"

test("selecting an already open source reuses its tab and closing it selects the adjacent source", () => {
  const one: ReferenceTab = { key: "one", title: "One", reference: { kind: "material", materialId: 625 } }
  const two: ReferenceTab = { key: "two", title: "Two", reference: { kind: "material", materialId: 626 } }
  const first = openReferenceTab({ tabs: [], generation: 0 }, one)
  const both = openReferenceTab(openReferenceTab(first, two), one)
  const remaining = closeReferenceTab(both, "one")

  expect(both).toEqual({ tabs: [one, two], active: "one", generation: 3 })
  expect(remaining).toEqual({ tabs: [two], active: "two", generation: 3 })
  expect(closeReferenceTab(remaining, "two").active).toBeUndefined()
})
