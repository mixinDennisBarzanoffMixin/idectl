import { expect, test } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { prepare, scope } from "../src/project"
import { sources } from "../src/sources"
import { contents } from "../src/browser-sources"

test("indexes transitive workspace sources and terminates dependency cycles", () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "idectl-sources-")))
  const root = path.join(dir, "repo")
  try {
    for (const [name, dependency] of [["app", "support"], ["support", "protocol"], ["protocol", "app"]]) {
      const component = path.join(root, name)
      fs.mkdirSync(path.join(component, "src"), { recursive: true })
      fs.mkdirSync(path.join(component, "node_modules"))
      fs.writeFileSync(path.join(component, "package.json"), JSON.stringify({
        name, dependencies: { [dependency]: "workspace:*", external: "1.0.0" },
      }))
      fs.symlinkSync(path.join(root, dependency), path.join(component, "node_modules", dependency))
    }
    expect(sources(root, path.join(root, "app"))).toEqual([
      path.join(root, "app/src"), path.join(root, "protocol/src"), path.join(root, "support/src"),
    ])
    const project = scope(root, "app", dir)
    prepare(project)
    const module = fs.readFileSync(path.join(project.project, ".idea/source.iml"), "utf8")
    expect(module).toContain(path.join(root, "support/src"))
    expect(module).toContain(path.join(root, "protocol/src"))
    expect(module).not.toContain('content url="file://' + root + '"')
    fs.mkdirSync(path.join(root, "editor/src"), { recursive: true })
    fs.writeFileSync(path.join(root, "editor/package.json"), JSON.stringify({ name: "editor" }))
    expect(contents(root, path.join(root, "app"), [{ project: "editor", path: "/editor" }]))
      .toContain(path.join(root, "editor/src"))
    fs.unlinkSync(path.join(root, "support/node_modules/protocol"))
    expect(() => sources(root, path.join(root, "app"))).toThrow("ENOENT")
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
