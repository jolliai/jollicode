import type { JSHandle, Page } from "@playwright/test"
import { expect, sourceURL, story } from "../../stories/playwright/story"

const modules = {
  share: sourceURL(new URL("../../gui-plugins/src/jolli/share-to-group.fixture.tsx", import.meta.url)),
  host: sourceURL(new URL("./plugin-host.fixture.tsx", import.meta.url)),
}

const CHAT = "school:math:chat1"

type ShareHost = {
  calls(): { openTask: number; reads: number; posts: string[]; withdrawals: number }
  cards(): string[]
  dropNextPost(): void
  refuseNextWithdraw(): void
  refuseNextRead(): void
  holdStorage(): void
  releaseStorage(): void
  holdReads(): void
  releaseReads(): void
  handIn(handedIn: boolean): void
  refresh(): void
  unnameChat(): void
  open(id: string): void
  unmount(): void
}

async function mountShare(page: Page) {
  // SAFETY: the fixture module's `mountShareToGroup` returns the host `ShareHost` describes.
  return page.evaluateHandle(
    async ({ modules }) => {
      const [{ mountShareToGroup }, { mountPlugins }] = await Promise.all([import(modules.share), import(modules.host)])

      return mountShareToGroup(mountPlugins)
    },
    { modules },
  ) as Promise<JSHandle<ShareHost>>
}

const calls = (host: JSHandle<ShareHost>) => host.evaluate((host) => host.calls())

/** Shares the session from its Share band, confirming in the dialog the band opens. */
async function share(page: Page, label = "Share") {
  const band = page.getByRole("region", { name: "Share with group" })
  await band.getByRole("button", { name: label, exact: true }).click()
  const dialog = page.getByRole("dialog")
  await expect(dialog.getByText("Share this session with Proof group?")).toBeVisible()
  await expect(dialog.getByText("Everyone in Proof group (Ada, Sam)", { exact: false })).toBeVisible()
  await dialog.getByRole("button", { name: "Share", exact: true }).click()
  await expect(dialog).toHaveCount(0)
}

story(
  "a session is shared once: the task chat opens first, a retry after no answer reuses its request, and Share stays off until a read names the card",
  async ({ mount, page }) => {
    await mount("ui-line-comment--editor")
    const host = await mountShare(page)
    const fixture = page.getByTestId("share-to-group")
    const band = fixture.getByRole("region", { name: "Share with group" })
    const toasts = fixture.getByRole("list", { name: "Toasts" })
    await expect(band.getByText("Proof group", { exact: true })).toBeVisible()
    await expect(band.getByText("Ada, Sam", { exact: true })).toBeVisible()

    // The gateway writes the card, but its answer never arrives.
    await host.evaluate((host) => host.dropNextPost())
    await share(page)
    await expect(toasts).toContainText("This session could not be shared. Try again.")
    await expect(band.getByRole("button", { name: "Share", exact: true })).toBeEnabled()

    // The read after the post is slow: the card this window posted keeps Share off meanwhile.
    await host.evaluate((host) => host.holdReads())
    await share(page)
    await expect(toasts).toContainText("Shared with Proof group")
    await expect(band.getByText("Shared with your group")).toBeVisible()
    await expect(band.getByRole("button", { name: "Open group chat" })).toBeVisible()
    await expect(band.getByRole("button", { name: "Share", exact: true })).toHaveCount(0)

    const after = await calls(host)
    expect(after.posts).toHaveLength(2)
    expect(after.posts[1]).toBe(after.posts[0])
    expect(await host.evaluate((host) => host.cards())).toEqual(["live"])

    // A read that names the card live takes over, and says the same.
    await host.evaluate((host) => host.releaseReads())
    await expect.poll(async () => (await calls(host)).reads).toBeGreaterThan(after.reads)
    await expect(band.getByText("Shared with your group")).toBeVisible()

    await band.getByRole("button", { name: "Open group chat" }).click()
    await expect(fixture.getByLabel("Current page")).toHaveText(CHAT)
    await host.evaluate((host) => host.unmount())
  },
)

story(
  "Share waits for the kept request ids to load, so it can reuse the one another window keeps",
  async ({ mount, page }) => {
    await mount("ui-line-comment--editor")
    const host = await mountShare(page)
    const band = page.getByTestId("share-to-group").getByRole("region", { name: "Share with group" })
    await expect(band.getByRole("button", { name: "Share", exact: true })).toBeEnabled()

    await host.evaluate((host) => host.holdStorage())
    await expect(band.getByRole("button", { name: "Share", exact: true })).toBeDisabled()

    await host.evaluate((host) => host.releaseStorage())
    await share(page)
    await expect(band.getByText("Shared with your group")).toBeVisible()
    expect((await calls(host)).posts).toHaveLength(1)
    await host.evaluate((host) => host.unmount())
  },
)

story(
  "Open group chat asks the gateway for the task chat when the task read names none, as for a course in the student's own org",
  async ({ mount, page }) => {
    await mount("ui-line-comment--editor")
    const host = await mountShare(page)
    const fixture = page.getByTestId("share-to-group")
    const band = fixture.getByRole("region", { name: "Share with group" })
    await host.evaluate((host) => host.unnameChat())
    await share(page)
    await expect(band.getByText("Shared with your group")).toBeVisible()

    // A read that names the card live lets the posted card go; the read names no chat.
    const shared = await calls(host)
    await host.evaluate((host) => host.refresh())
    await expect.poll(async () => (await calls(host)).reads).toBeGreaterThan(shared.reads)
    await expect(band.getByText("Shared with your group")).toBeVisible()

    await band.getByRole("button", { name: "Open group chat" }).click()
    await expect(fixture.getByLabel("Current page")).toHaveText(CHAT)
    expect((await calls(host)).openTask).toBe(shared.openTask + 1)
    await host.evaluate((host) => host.unmount())
  },
)

story(
  "the sharer's card opens read only from the chat, a refused read keeps the chat, and a withdrawal the gateway refuses says why",
  async ({ mount, page }) => {
    await mount("ui-line-comment--editor")
    const host = await mountShare(page)
    const fixture = page.getByTestId("share-to-group")
    const toasts = fixture.getByRole("list", { name: "Toasts" })
    await share(page)
    await toasts.getByRole("button", { name: "Open group chat" }).click()

    const card = fixture.getByRole("region", { name: "Coding session" })
    await expect(card).toContainText("Live")
    await expect(card).toContainText("Messages: 4")
    // A long title wraps inside the card instead of widening it.
    expect(await card.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true)

    await card.getByRole("button", { name: "Open", exact: true }).click()
    const dialog = page.getByRole("dialog")
    await expect(dialog.getByText("Ada’s coding session")).toBeVisible()
    await expect(dialog).toContainText("Read only")
    await expect(dialog).toContainText("Start from a single vertex.")
    await expect(dialog).toContainText("Proof tutor")
    await page.keyboard.press("Escape")
    await expect(dialog).toHaveCount(0)

    await host.evaluate((host) => host.refuseNextRead())
    await card.getByRole("button", { name: "Open", exact: true }).click()
    await expect(dialog).toContainText("This session can no longer be read here.")
    await page.keyboard.press("Escape")
    await expect(fixture.getByRole("heading", { name: "Proof group · First proof" })).toBeVisible()

    await host.evaluate((host) => host.refuseNextWithdraw())
    await card.getByRole("button", { name: "Withdraw", exact: true }).click()
    await expect(dialog.getByText("Withdraw this shared session?")).toBeVisible()
    await dialog.getByRole("button", { name: "Withdraw", exact: true }).click()
    await expect(toasts).toContainText(
      "Only the person who shared this session can withdraw it, while they are in the group and before it is handed in.",
    )
    await expect(card).toContainText("Live")

    await card.getByRole("button", { name: "Withdraw", exact: true }).click()
    await dialog.getByRole("button", { name: "Withdraw", exact: true }).click()
    await expect(fixture.getByText("Shared a coding session, then withdrew it")).toBeVisible()
    expect((await calls(host)).withdrawals).toBe(2)
    // The session's Share band reads its task again: nothing shares it now.
    await expect(
      fixture.getByRole("region", { name: "Share with group" }).getByRole("button", { name: "Share", exact: true }),
    ).toBeVisible()
    await host.evaluate((host) => host.unmount())
  },
)

story(
  "a hand-in freezes the card as of then and locks Withdraw away, and a reopened task can be shared again",
  async ({ mount, page }) => {
    await mount("ui-line-comment--editor")
    const host = await mountShare(page)
    const fixture = page.getByTestId("share-to-group")
    const band = fixture.getByRole("region", { name: "Share with group" })
    await share(page)
    await band.getByRole("button", { name: "Open group chat" }).click()
    const card = fixture.getByRole("region", { name: "Coding session" })
    await expect(card.getByRole("button", { name: "Withdraw", exact: true })).toBeVisible()

    await host.evaluate((host) => {
      host.handIn(true)
      host.refresh()
    })
    await expect(card).toContainText("As of")
    await expect(card).not.toContainText("Live")
    await expect(card.getByRole("button", { name: "Withdraw", exact: true })).toHaveCount(0)
    await expect(card.getByRole("button", { name: "Open", exact: true })).toBeVisible()
    // A task handed in is not shared into its chat any more.
    await expect(band).toHaveCount(0)

    await host.evaluate((host) => {
      host.handIn(false)
      host.refresh()
    })
    await expect(band).toContainText("Shared as of")
    await expect(band).toContainText("Share again to add what you wrote since.")
    await share(page, "Share again")
    await expect(band.getByText("Shared with your group")).toBeVisible()
    expect(await host.evaluate((host) => host.cards())).toEqual(["frozen", "live"])
    await host.evaluate((host) => host.unmount())
  },
)
