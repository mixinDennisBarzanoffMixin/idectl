import { expect, test } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { browser } from "../src/project"
import { mappings } from "../src/browser-sources"

test("maps mounted Vite sources using the application's URL prefix", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "idectl-mappings-"))
  try {
    browser("/repo", "/repo/editor", dir, "https://example.test/activepieces/", "http://127.0.0.1:9222")
    const files = fs.readdirSync(path.join(dir, ".idea/runConfigurations"))
    const xml = fs.readFileSync(path.join(dir, ".idea/runConfigurations", files[0]), "utf8")
    expect(xml).toContain('url="https://example.test/activepieces/src" local-file="/repo/editor/src"')
    expect(xml).toContain('url="https://example.test/activepieces/@fs//workspace" local-file="/repo"')
    expect(xml).not.toContain('url="https://example.test/src"')
    browser("/repo", "/repo/editor", dir, "https://example.test/activepieces", "http://127.0.0.1:9222")
    expect(fs.readFileSync(path.join(dir, ".idea/runConfigurations", files[0]), "utf8")).toBe(xml)
    browser("/repo", "/repo/app", dir, "https://example.test/", "http://127.0.0.1:9222")
    expect(fs.readFileSync(path.join(dir, ".idea/runConfigurations", files[0]), "utf8"))
      .toContain('url="https://example.test/src" local-file="/repo/app/src"')
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test("maps an embedded app alongside its host without replacing the host sources", () => {
  const mapped = mappings("/repo", "/repo/app", "https://example.test/", [{ project: "editor", path: "/editor" }])
  expect(mapped).toContainEqual(["https://example.test/src", "/repo/app/src"])
  expect(mapped).toContainEqual(["https://example.test/editor/src", "/repo/editor/src"])
  expect(mapped).toContainEqual(["https://example.test/editor/@fs//workspace", "/repo"])
})
