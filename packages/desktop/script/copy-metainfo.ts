import { Brand } from "@opencode/util/brand"
import { resolveIdentity } from "../src/main/identity"
import { resolveChannel } from "./utils"

const arg = process.argv[2]

const channel = arg === "dev" || arg === "beta" || arg === "prod" ? arg : resolveChannel()

const identity = resolveIdentity(channel, true)

const summary = Brand.tagline + (channel === "prod" ? "" : " (" + channel + ")")

const xml = `<?xml version="1.0" encoding="UTF-8"?>
<component type="desktop-application">
  <id>${identity.appID}</id>

  <metadata_license>CC0-1.0</metadata_license>
  <project_license>MIT</project_license>

  <name>${identity.appName}</name>
  <summary>${summary}</summary>

  <developer id="ai.jolli">
    <name>Jolli</name>
  </developer>

  <description>
    <p>
      ${Brand.name} is an AI coding agent for learning.
    </p>
  </description>

  <launchable type="desktop-id">${identity.appID}.desktop</launchable>

  <content_rating type="oars-1.1" />

  <url type="bugtracker">https://github.com/${Brand.org}/${Brand.bin}/issues</url>
  <url type="homepage">${Brand.url}</url>
  <url type="vcs-browser">https://github.com/${Brand.org}/${Brand.bin}</url>

  <screenshots>
    <screenshot type="default">
      <image>https://raw.githubusercontent.com/anomalyco/opencode/b75d4d1c5ec449585d515c756fc81f080a157a9a/packages/web/src/assets/lander/screenshot.png</image>
    </screenshot>
  </screenshots>
</component>
`

await Bun.write(`resources/${identity.appID}.metainfo.xml`, xml)

console.log(`Generated metainfo for ${channel} at resources/${identity.appID}.metainfo.xml`)
