import { expect, test } from "bun:test"
import { forward } from "../src/adapters/forward"

const pod = (ports: { name: string; containerPort: number }[]) => ({
  spec: { template: { metadata: { labels: { app: "server" } }, spec: { containers: [{ name: "server", ports }] } } },
})
const services = (ports: number[]) => ({ items: [{ spec: { selector: { app: "server" }, ports: ports.map((targetPort) => ({ targetPort })) } }] })

test("replace maps HTTP to the IDE port and preserves the probe", () => {
  expect(forward(pod([{ name: "http", containerPort: 3000 }, { name: "probe", containerPort: 18082 }]), "server", 18083, services([3000, 18082])))
    .toEqual(["--port", "18083:3000", "--port", "18082:18082"])
})

test("replace keeps canonical pool and worker port forwarding", () => {
  expect(forward(pod([{ name: "mtls", containerPort: 9443 }, { name: "probe", containerPort: 8080 }]), "server", 8080, services([9443]))).toEqual([])
  expect(forward(pod([{ name: "health", containerPort: 3001 }]), "server", 3001, services([3001]))).toEqual([])
})

test("replace does not map a probe without a Service", () => {
  expect(forward(pod([{ name: "http", containerPort: 3000 }, { name: "probe", containerPort: 18082 }]), "server", 18083, services([3000])))
    .toEqual(["--port", "18083:3000"])
})

test("replace refuses missing, ambiguous or overlapping ports", () => {
  expect(() => forward({}, "server", 18083, services([]))).toThrow()
  expect(() => forward(pod([{ name: "probe", containerPort: 8080 }]), "server", 18083, services([]))).toThrow()
  expect(() => forward(pod([{ name: "http", containerPort: 3000 }, { name: "probe", containerPort: 18083 }]), "server", 18083, services([3000, 18083]))).toThrow()
})
