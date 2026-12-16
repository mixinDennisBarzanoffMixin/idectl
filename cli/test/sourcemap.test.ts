import { expect, test } from "bun:test"
import path from "node:path"
import { decode, generated, inline, original } from "../src/sourcemap"

const file = path.resolve(import.meta.dir, "../../example/web/src/total.ts")

/** The module as a dev server sends it: transformed, with its source map inline. */
async function served() {
  const built = await Bun.build({ entrypoints: [file], sourcemap: "inline", target: "browser", minify: false })
  return built.outputs[0].text()
}

test("a source line maps to the generated line that runs it, and back", async () => {
  const code = await served()
  const map = inline(code)
  expect(map?.sources.map((row) => path.basename(row))).toContain("total.ts")
  const index = map!.sources.findIndex((row) => path.basename(row) === "total.ts")
  const source = (await Bun.file(file).text()).split("\n")
  const want = source.findIndex((row) => row.includes("sum += line.price")) + 1
  const spot = generated(map!, index, want)!
  expect(spot.source).toBe(want)
  expect(code.split("\n")[spot.line]).toContain("sum += line.price")
  expect(original(decode(map!), spot.line, spot.column)).toEqual({ source: index, line: want })
})

test("a line without code lands on the next line that has some", async () => {
  const map = inline(await served())!
  const index = map.sources.findIndex((row) => path.basename(row) === "total.ts")
  const source = (await Bun.file(file).text()).split("\n")
  const blank = source.findIndex((row) => row.startsWith("/** The sum")) + 1
  const spot = generated(map, index, blank)!
  expect(spot.source).toBeGreaterThan(blank)
  expect(source[spot.source - 1]).toContain("function total")
  expect(generated(map, index, source.length + 50)).toBeUndefined()
})

test("a module with no inline map has none", () => {
  expect(inline("export const a = 1\n")).toBeUndefined()
})
