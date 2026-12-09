import { expect, test } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { browser } from "../src/project"
import { mappings } from "../src/browser-sources"

test("maps mounted Vite sources using the application's URL prefix", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "idectl-mappings-"))
  try {
    browser("/repo", "/repo/editor", dir, "https://example.test/activepieces/")
    const files = fs.readdirSync(path.join(dir, ".idea/runConfigurations"))
    const xml = fs.readFileSync(path.join(dir, ".idea/runConfigurations", files[0]), "utf8")
    expect(xml).toContain('url="https://example.test/activepieces/src" local-file="/repo/editor/src"')
    expect(xml).toContain('url="https://example.test/activepieces/@fs//workspace" local-file="/repo"')
    expect(xml).not.toContain('url="https://example.test/src"')
    browser("/repo", "/repo/editor", dir, "https://example.test/activepieces")
    expect(fs.readFileSync(path.join(dir, ".idea/runConfigurations", files[0]), "utf8"))
      .toBe(xml.replace('uri="https://example.test/activepieces/"', 'uri="https://example.test/activepieces"'))
    browser("/repo", "/repo/app", dir, "https://example.test/")
    expect(fs.readFileSync(path.join(dir, ".idea/runConfigurations", files[0]), "utf8"))
      .toContain('url="https://example.test/src" local-file="/repo/app/src"')
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test("rejects exclusive Chrome attach before writing a browser configuration", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "idectl-attach-"))
  try {
    expect(() => browser("/repo", "/repo/app", dir, "https://example.test/", "http://127.0.0.1:9222"))
      .toThrow("exclusive debugger channel")
    expect(fs.readdirSync(dir)).toEqual([])
    browser("/repo", "/repo/app", dir, "https://example.test/")
    const file = fs.readdirSync(path.join(dir, ".idea/runConfigurations"))[0]
    expect(fs.readFileSync(path.join(dir, ".idea/runConfigurations", file), "utf8"))
      .toContain('type="JavascriptDebugType"')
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
