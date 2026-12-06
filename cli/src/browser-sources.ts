import path from "node:path"
import { cfg, type Mount } from "./config"
import { sources } from "./sources"

export function embedded(root: string, component: string) {
  if (!cfg.frontend || path.resolve(root, cfg.frontend.project) !== component) return []
  return cfg.frontend.mounts
}

export function contents(root: string, component: string, mounts: Mount[]) {
  return [...new Set([component, ...mounts.map((item) => path.resolve(root, item.project))]
    .flatMap((dir) => sources(root, dir)))]
}

export function mappings(root: string, component: string, url: string, mounts: Mount[]) {
  const page = new URL(url)
  const prefix = /\.html?$/.test(page.pathname) ? "" : page.pathname.replace(/\/+$/, "")
  return [
    { base: `${page.origin}${prefix}`, project: component },
    ...mounts.map((item) => ({ base: `${page.origin}${item.path}`, project: path.resolve(root, item.project) })),
  ].flatMap((item) => [
    [`${item.base}/src`, path.join(item.project, "src")],
    [`${item.base}/@fs//workspace`, root],
    [`${item.base}/@fs/workspace`, root],
    [`${item.base}/@fs/${root}`, root],
    [`${item.base}/@fs${root}`, root],
  ])
}
