type Line = { name: string; price: number }

/** The sum the browser catch test stops inside. */
export function total(lines: Line[], password: string) {
  let sum = 0
  for (const line of lines) {
    sum += line.price
  }
  const label = `${lines.length} lines`
  return { sum, label, ok: password.length > 0 }
}
