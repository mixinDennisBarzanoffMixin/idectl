import { expect, spyOn, test } from "bun:test"
import { keep } from "../src/keep"

test("discovery timeouts do not terminate the IDE supervisor", async () => {
  const stop = new Error("stop test")
  const calls = { value: 0 }
  const sleep = spyOn(Bun, "sleep").mockImplementationOnce(async () => {}).mockRejectedValueOnce(stop)
  const log = spyOn(process.stderr, "write").mockReturnValue(true)
  try {
    await expect(keep("webstorm", async () => {
      if (calls.value++ === 0) throw new Error("discovery deadline")
      return [{ id: "webstorm", name: "WebStorm", port: 29193, url: "http://127.0.0.1:29193", tools: [] }]
    })).rejects.toBe(stop)
    expect(calls.value).toBe(2)
    expect(log).toHaveBeenCalledWith(expect.stringContaining("discover webstorm: Error: discovery deadline"))
  } finally {
    sleep.mockRestore()
    log.mockRestore()
  }
})
