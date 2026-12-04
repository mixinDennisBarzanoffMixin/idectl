import fs from "node:fs"
import path from "node:path"

/** Index linked workspace sources so browser sourcemaps bind to local files, rather than remote scripts. */
export function sources(root: string, component: string) {
  const seen = new Set<string>()
  function visit(dir: string) {
    const real = fs.realpathSync(dir)
    if (seen.has(real)) return
    if (!real.startsWith(`${root}${path.sep}`)) throw new Error(`Workspace source is outside the checkout: ${real}`)
    seen.add(real)
    const file = path.join(real, "package.json")
    const pkg = JSON.parse(fs.readFileSync(file, "utf8")) as {
      dependencies?: Record<string, string>
      devDependencies?: Record<string, string>
    }
    Object.entries({ ...pkg.dependencies, ...pkg.devDependencies })
      .filter(([, version]) => version.startsWith("workspace:"))
      .forEach(([name]) => visit(path.join(real, "node_modules", name)))
  }
  visit(component)
  return [...seen].map((dir) => fs.existsSync(path.join(dir, "src")) ? path.join(dir, "src") : dir).sort()
}
