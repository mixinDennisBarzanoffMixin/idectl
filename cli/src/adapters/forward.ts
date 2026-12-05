import { object } from "../core"

export function forward(value: unknown, name: string | undefined, port: number, services: unknown) {
  if (!name || !object(value) || !object(value.spec) || !object(value.spec.template) ||
      !object(value.spec.template.spec) || !Array.isArray(value.spec.template.spec.containers))
    throw new Error("Replace requires a named workload container")
  const found = value.spec.template.spec.containers.filter(object).filter((row) => row.name === name)
  if (found.length !== 1 || !Array.isArray(found[0].ports))
    throw new Error("Replace container must declare its ports")
  const rows = found[0].ports.filter(object)
  if (!rows.length || rows.length !== found[0].ports.length || !rows.every((row) =>
      typeof row.containerPort === "number" && Number.isInteger(row.containerPort) && row.containerPort > 0 && row.containerPort <= 65535))
    throw new Error("Replace container ports are invalid")
  const http = rows.filter((row) => row.name === "http")
  if (!http.length) {
    if (!rows.some((row) => row.containerPort === port))
      throw new Error("Replace needs an HTTP port to map the configured local port")
    return []
  }
  if (http.length !== 1) throw new Error("Replace requires exactly one HTTP port")
  if (!object(value.spec.template.metadata) || !object(value.spec.template.metadata.labels) || !object(services) || !Array.isArray(services.items))
    throw new Error("Replace needs workload labels and Services")
  const labels = value.spec.template.metadata.labels
  const bindings = services.items.filter(object).flatMap((row) => {
    if (!object(row.spec) || !object(row.spec.selector) || !Array.isArray(row.spec.ports)) return []
    const selector = Object.entries(row.spec.selector)
    if (!selector.length || !selector.every(([key, value]) => labels[key] === value)) return []
    return row.spec.ports.filter(object)
  })
  const exposed = rows.filter((row) => bindings.some((binding) => binding.targetPort === row.name || binding.targetPort === row.containerPort))
  if (!exposed.includes(http[0])) throw new Error("Replace HTTP port must be exposed by a Service")
  const targets = exposed.map((row) => row.name === "http" ? port : row.containerPort)
  if (new Set(targets).size !== targets.length) throw new Error("Replace local ports overlap")
  return exposed.flatMap((row, index) => ["--port", `${targets[index]}:${row.containerPort}`])
}
