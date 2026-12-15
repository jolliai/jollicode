import { expect, test } from "bun:test"
import { ServerProcess } from "../src/server-process"

// JOLLI: the Jolli startup options a CLI service freezes (managed launcher, decision Q2/Q3; Desktop gateway pin, D2).
test("marks a managed launcher's service and keeps release locked in every mode", () => {
  for (const mode of ["default", "service", "stdio"] as const) {
    expect(ServerProcess.jolliOptions({ mode, managed: true, release: true })).toEqual({
      mode: "cli",
      release: true,
      managed: true,
    })
    expect(ServerProcess.jolliOptions({ mode, managed: false, release: false })).toEqual({
      mode: "cli",
      release: false,
    })
  }
})

test("takes a gateway pin only from Desktop's background service argument, and only the one built in", () => {
  const builtPin = "https://gw.example"
  // Compared as normalized pins: case, a default port and a trailing slash do not tell two apart.
  expect(
    ServerProcess.jolliOptions({
      mode: "service",
      managed: false,
      release: true,
      gatewayURL: "https://gw.example/t",
      builtPin: "https://GW.example:443/t/",
    }),
  ).toEqual({ mode: "cli", release: true, gatewayURL: "https://gw.example/t" })
  // A runtime variable from the student's shell is never a source: only the argument Desktop passes counts.
  process.env.JOLLICODE_GATEWAY_URL = "https://shell.example"
  try {
    expect(ServerProcess.jolliOptions({ mode: "service", managed: false, release: true })).toEqual({
      mode: "cli",
      release: true,
    })
  } finally {
    delete process.env.JOLLICODE_GATEWAY_URL
  }
  expect(
    ServerProcess.jolliOptions({
      mode: "service",
      managed: false,
      release: true,
      gatewayURL: "https://gw.example/",
      builtPin,
    }),
  ).toEqual({ mode: "cli", release: true, gatewayURL: "https://gw.example" })
  // Any process can start `serve --service`: a CLI built without that pin, such as the official one, refuses it.
  for (const pin of [undefined, "", "https://other.example"])
    expect(
      ServerProcess.jolliOptions({
        mode: "service",
        managed: false,
        release: true,
        gatewayURL: "https://gw.example",
        builtPin: pin,
      }),
    ).toBeInstanceOf(Error)
  // Foreground and stdio servers (the CLI entry, run, ACP, SDK) never carry one; a managed service ignores it.
  for (const input of [
    { mode: "default", managed: false },
    { mode: "stdio", managed: false },
    { mode: "service", managed: true },
  ] as const)
    expect(
      ServerProcess.jolliOptions({ ...input, release: true, gatewayURL: "https://gw.example", builtPin }),
    ).not.toHaveProperty("gatewayURL")
  // The same spelling rules as every pin: an empty one, an empty query or fragment, whitespace and `\` included.
  for (const gatewayURL of [
    "",
    "ftp://gw.example",
    "https://user:pw@gw.example",
    "https://gw.example/?a=1",
    "https://gw.example/?",
    "https://gw.example/#",
    " https://gw.example",
    "https://gw.example\\api",
    "x",
  ])
    expect(
      ServerProcess.jolliOptions({ mode: "service", managed: false, release: true, gatewayURL, builtPin }),
    ).toBeInstanceOf(Error)
})
