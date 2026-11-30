// Draws the docs' box-and-arrow diagrams into an <svg>, with a wide layout at
// 600px and up and a tall one for phones. Styles are in styles/diagram.css.

type Box = [x: number, y: number, w: number, h: number]
type Group = [x: number, y: number, w: number, h: number, label: string]
export type Edge = {
  p: Array<[number, number]>
  l: string
  at: [number, number]
  a?: string
  hot?: 1
  dash?: 1
}
export type Layout = {
  W: number
  H: number
  groups: Array<Group>
  nodes: Record<string, Box>
  edges: Array<Edge>
  // Per-layout replacements for a node's name or subtitle.
  names?: Record<string, string>
  subs?: Record<string, string>
}
export type Diagram = {
  // Each node's name and subtitle.
  nodes: Record<string, [string, string]>
  hot: ReadonlySet<string>
  wide: Layout
  narrow: Layout
}

const NS = "http://www.w3.org/2000/svg"
const el = (tag: string, attrs: Record<string, string | number>, text?: string) => {
  const e = document.createElementNS(NS, tag)
  for (const k in attrs) e.setAttribute(k, String(attrs[k]))
  if (text != null) e.textContent = text
  return e
}

let markers = 0

const draw = (svg: SVGSVGElement, d: Diagram, lay: Layout) => {
  svg.replaceChildren()
  svg.setAttribute("viewBox", `0 0 ${lay.W} ${lay.H}`)
  svg.style.maxWidth = `${lay.W}px`
  // Marker ids are unique per drawing, so two diagrams on a page don't share them.
  const id = `diagram-${++markers}`
  const defs = el("defs", {})
  for (const [suffix, cls] of [
    ["a", "arrow"],
    ["ah", "arrow hot"],
  ] as const) {
    const m = el("marker", {
      id: `${id}-${suffix}`,
      viewBox: "0 0 8 8",
      refX: 7,
      refY: 4,
      markerWidth: 7,
      markerHeight: 7,
      markerUnits: "userSpaceOnUse",
      orient: "auto",
    })
    m.append(el("path", { d: "M0,0 L8,4 L0,8 z", class: cls }))
    defs.append(m)
  }
  svg.append(defs)
  for (const [gx, gy, gw, gh, gl] of lay.groups) {
    const g = el("g", { class: "group" })
    g.append(
      el("rect", { x: gx, y: gy, width: gw, height: gh, rx: 8 }),
      el("text", { x: gx + 8, y: gy + 14 }, gl),
    )
    svg.append(g)
  }
  for (const e of lay.edges) {
    svg.append(
      el("polyline", {
        class: ["edge", e.hot && "hot", e.dash && "dash"].filter(Boolean).join(" "),
        points: e.p.map((p) => p.join(",")).join(" "),
        "marker-end": `url(#${id}-${e.hot ? "ah" : "a"})`,
      }),
    )
  }
  for (const key in lay.nodes) {
    const [x, y, w, h] = lay.nodes[key]!
    const [name, sub] = d.nodes[key]!
    const n = el("g", { class: d.hot.has(key) ? "node hot" : "node" })
    n.append(el("rect", { x, y, width: w, height: h, rx: 6 }))
    n.append(el("text", { class: "name", x: x + 10, y: y + h / 2 - 3 }, lay.names?.[key] ?? name))
    n.append(el("text", { class: "sub", x: x + 10, y: y + h / 2 + 12 }, lay.subs?.[key] ?? sub))
    svg.append(n)
  }
  for (const e of lay.edges) {
    svg.append(
      el(
        "text",
        {
          class: e.hot ? "label hot" : "label",
          x: e.at[0],
          y: e.at[1],
          "text-anchor": e.a ?? "middle",
        },
        e.l,
      ),
    )
  }
}

// Draws the diagram into every svg the selector matches, redrawing when its
// container crosses 600px.
export const mount = (selector: string, d: Diagram) => {
  for (const svg of document.querySelectorAll<SVGSVGElement>(selector)) {
    let current: Layout | undefined
    new ResizeObserver(([entry]) => {
      const next = entry!.contentRect.width >= 600 ? d.wide : d.narrow
      if (next !== current) draw(svg, d, (current = next))
    }).observe(svg.parentElement!)
  }
}
