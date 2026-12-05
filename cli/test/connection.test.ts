import { expect, test } from "bun:test"
import { connected } from "../src/adapters/connection"

const status = {
  user_daemon: { status: "Connected", kubernetes_context: "local", namespace: "dev", mapped_namespaces: ["dev"] },
  root_daemon: { running: true },
  traffic_manager: { version: "2.33.0" },
}

test("only a healthy connection to the selected environment can be reused", () => {
  expect(connected(status, "local", "dev")).toBe(true)
  expect(connected({ user_daemon: { status: "Not connected" } }, "local", "dev")).toBe(false)
  expect(() => connected({ error: "status failed" }, "local", "dev")).toThrow("no user daemon status")
  expect(() => connected(status, "other", "dev")).toThrow("connection preserved")
  expect(() => connected(status, "local", "other")).toThrow("connection preserved")
  expect(() => connected({ ...status, root_daemon: { running: false } }, "local", "dev")).toThrow("without a ready root daemon")
  expect(() => connected({ ...status, traffic_manager: {} }, "local", "dev")).toThrow("without a ready root daemon")
  expect(() => connected({ ...status, root_daemon: { running: true, dns: { error: "unavailable" } } }, "local", "dev")).toThrow("DNS is not ready")
  expect(() => connected({ ...status, user_daemon: { ...status.user_daemon, mapped_namespaces: [] } }, "local", "dev")).toThrow("no mapping")
})
