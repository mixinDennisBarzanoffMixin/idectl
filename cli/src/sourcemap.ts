/** The few source-map operations a catch needs: which generated position runs a source line, and the reverse. */
export type SourceMap = { sources: string[]; sourcesContent?: (string | null)[]; mappings: string }

type Segment = { line: number; column: number; source: number; origin: number; name?: number }

const chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"
const digit = new Map([...chars].map((char, index) => [char, index]))

/** Base64 VLQ numbers of one mapping segment. */
function numbers(text: string) {
  const out: number[] = []
  let value = 0
  let shift = 0
  for (const char of text) {
    const part = digit.get(char)
    if (part === undefined) throw new Error("source map: invalid mapping character")
    value += (part & 31) * 2 ** shift
    if (part & 32) {
      shift += 5
      continue
    }
    out.push(value % 2 ? -(value - 1) / 2 : value / 2)
    value = 0
    shift = 0
  }
  return out
}

export function decode(map: SourceMap): Segment[] {
  const out: Segment[] = []
  const at = { source: 0, origin: 0, column: 0, name: 0 }
  map.mappings.split(";").forEach((row, line) => {
    const base = { column: 0 }
    for (const piece of row.split(",")) {
      if (!piece) continue
      const delta = numbers(piece)
      base.column += delta[0]
      if (delta.length < 4) continue
      at.source += delta[1]
      at.origin += delta[2]
      at.column += delta[3]
      if (delta.length > 4) at.name += delta[4]
      out.push({ line, column: base.column, source: at.source, origin: at.origin, ...(delta.length > 4 && { name: at.name }) })
    }
  })
  return out
}

/** The source map a transformed module carries in its last line, as Vite serves it. */
export function inline(code: string): SourceMap | undefined {
  const match = /\/\/# sourceMappingURL=data:application\/json;(?:charset=[^;]+;)?base64,([A-Za-z0-9+/=]+)\s*$/.exec(code)
  return match ? (JSON.parse(Buffer.from(match[1], "base64").toString("utf8")) as SourceMap) : undefined
}

/**
 * Where to stop for 1-based source LINE of SOURCE: the first generated position of the nearest line at or after it
 * that has code, like a debugger front end does. `line` is the source line it landed on.
 */
export function generated(map: SourceMap, source: number, line: number) {
  const rows = decode(map).filter((row) => row.source === source && row.origin >= line - 1)
  if (!rows.length) return undefined
  const best = Math.min(...rows.map((row) => row.origin))
  const first = rows.filter((row) => row.origin === best).sort((a, b) => a.line - b.line || a.column - b.column)[0]
  return { line: first.line, column: first.column, source: best + 1 }
}

/** The source line (1-based) and file index a generated 0-based position came from. */
export function original(rows: Segment[], line: number, column: number) {
  const before = rows.filter((row) => row.line === line && row.column <= column).sort((a, b) => b.column - a.column)[0]
  return before ? { source: before.source, line: before.origin + 1 } : undefined
}
