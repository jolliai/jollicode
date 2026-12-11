import { expect, sourceURL, story } from "../../stories/playwright/story"

const modules = {
  actions: sourceURL(new URL("../../gui-plugins/src/jolli/actions.fixture.tsx", import.meta.url)),
  host: sourceURL(new URL("./plugin-host.fixture.tsx", import.meta.url)),
}

type ActionsHost = {
  ready(): boolean
  calls(): { dialogs: number; refusals: number; opened: string[]; failures: number }
  assignments(course: boolean): void
  refresh(account?: string): Promise<void>
  connect(connection: string | null): Promise<void>
  reconnect(online: boolean): Promise<void>
  connection(): string | null | undefined
  start(): void
  starting(): boolean
  ids(): string[]
  answer(index: number, status: "started" | "unreachable"): void
  unmount(): void
}

story(
  "a local assignment row opens while the assignment command blocks a remote course session",
  async ({ mount, page }) => {
    await mount("ui-line-comment--editor")

    const host = await page.evaluateHandle(async (modules) => {
      const [{ mountJolliActions }, { mountPlugins }] = await Promise.all([
        import(modules.actions),
        import(modules.host),
      ])

      return mountJolliActions(mountPlugins)
    }, modules)

    await expect.poll(() => host.evaluate((host: ActionsHost) => host.ready())).toBe(true)
    await host.evaluate((host: ActionsHost) => host.assignments(false))
    expect(await host.evaluate((host: ActionsHost) => host.calls())).toMatchObject({ dialogs: 1, refusals: 0 })
    await host.evaluate((host: ActionsHost) => host.assignments(true))
    expect(await host.evaluate((host: ActionsHost) => host.calls())).toMatchObject({ dialogs: 1, refusals: 1 })
    await page.getByRole("button", { name: "Binary trees" }).click()
    expect(await host.evaluate((host: ActionsHost) => host.calls())).toMatchObject({ dialogs: 2, refusals: 1 })
    await host.evaluate((host: ActionsHost) => host.unmount())
  },
)

story("Start keeps pending replies and retry IDs through catalog account refreshes", async ({ mount, page }) => {
  await mount("ui-line-comment--editor")

  const host = await page.evaluateHandle(async (modules) => {
    const [{ mountJolliActions }, { mountPlugins }] = await Promise.all([import(modules.actions), import(modules.host)])

    return mountJolliActions(mountPlugins)
  }, modules)

  await expect.poll(() => host.evaluate((host: ActionsHost) => host.ready())).toBe(true)
  await host.evaluate((host: ActionsHost) => host.start())
  await expect.poll(() => host.evaluate((host: ActionsHost) => host.ids().length)).toBe(1)
  const first = await host.evaluate((host: ActionsHost) => host.ids()[0])
  await host.evaluate((host: ActionsHost) => host.reconnect(false))
  expect(await host.evaluate((host: ActionsHost) => host.connection())).toBeUndefined()
  expect(await host.evaluate((host: ActionsHost) => host.starting())).toBe(true)
  await host.evaluate((host: ActionsHost) => host.reconnect(true))
  expect(await host.evaluate((host: ActionsHost) => host.connection())).toBe("credential-1")
  await host.evaluate((host: ActionsHost) => host.refresh("account-1"))
  expect(await host.evaluate((host: ActionsHost) => host.starting())).toBe(true)
  await host.evaluate((host: ActionsHost) => host.answer(0, "unreachable"))
  await expect.poll(() => host.evaluate((host: ActionsHost) => host.calls().failures)).toBe(1)
  await host.evaluate((host: ActionsHost) => host.refresh())
  await host.evaluate((host: ActionsHost) => host.start())
  await expect.poll(() => host.evaluate((host: ActionsHost) => host.ids())).toEqual([first, first])
  await host.evaluate((host: ActionsHost) => host.refresh("account-2"))
  await host.evaluate((host: ActionsHost) => host.answer(1, "started"))
  await expect.poll(() => host.evaluate((host: ActionsHost) => host.calls().opened)).toEqual([first])
  await host.evaluate((host: ActionsHost) => host.unmount())
})

story("a replaced sign-in retires an older pending Start reply", async ({ mount, page }) => {
  await mount("ui-line-comment--editor")

  const host = await page.evaluateHandle(async (modules) => {
    const [{ mountJolliActions }, { mountPlugins }] = await Promise.all([import(modules.actions), import(modules.host)])

    return mountJolliActions(mountPlugins)
  }, modules)

  await expect.poll(() => host.evaluate((host: ActionsHost) => host.ready())).toBe(true)
  await host.evaluate((host: ActionsHost) => host.start())
  await expect.poll(() => host.evaluate((host: ActionsHost) => host.ids().length)).toBe(1)
  await host.evaluate((host: ActionsHost) => host.connect("credential-2"))
  expect(await host.evaluate((host: ActionsHost) => host.starting())).toBe(false)
  await host.evaluate((host: ActionsHost) => host.start())
  await expect.poll(() => host.evaluate((host: ActionsHost) => host.ids().length)).toBe(2)
  const ids = await host.evaluate((host: ActionsHost) => host.ids())
  expect(ids[0]).not.toBe(ids[1])
  await host.evaluate((host: ActionsHost) => {
    host.answer(0, "started")
    host.answer(1, "started")
  })
  await expect.poll(() => host.evaluate((host: ActionsHost) => host.calls().opened)).toEqual([ids[1]])
  await host.evaluate((host: ActionsHost) => host.unmount())
})
