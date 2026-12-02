import { expect, test } from "bun:test"
import {
  JOLLI_PROVIDER_IDS,
  isJolliProviderId,
  isJolliAuthOrProviderId,
  isJolliConnected,
  isSupportedProtocol,
  providerIdFor,
} from "../src/gateway-config.js"

test("protocol provider identity and connection checks preserve the gateway namespace", () => {
  expect(JOLLI_PROVIDER_IDS).toEqual(["jolli-anthropic", "jolli-openai", "jolli-google", "jolli-openai-compatible"])
  expect(isJolliProviderId("jolli-openai")).toBe(true)
  expect(isJolliProviderId("jolli")).toBe(false)
  expect(isJolliAuthOrProviderId("jolli")).toBe(true)
  expect(isJolliAuthOrProviderId("openai")).toBe(false)
  expect(isJolliConnected(["openai", "jolli-google"])).toBe(true)
  expect(isJolliConnected(["jolli", "openai"])).toBe(false)
  expect(providerIdFor("openai", "school")).toBe("school-openai")
  expect(isJolliProviderId("school-openai", "school")).toBe(true)
  expect(isSupportedProtocol("openai-compatible")).toBe(true)
  expect(isSupportedProtocol("unsupported")).toBe(false)
})
