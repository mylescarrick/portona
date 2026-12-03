import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import type { Tone } from "./format"
import { ICONS } from "./icons"

// The admin page's styled pieces, as view functions over any component's
// `h`. Their classes are the shadcn/ui (radix-nova) ones the React page used,
// so the page looks the same. Design: .agents/skills/designing-portona-ui.

// One child of an element: text, an element, or nothing.
export type Kid<M> = View.Children<M, never>[number]

export type IconName = keyof typeof ICONS

// A Lucide icon, inline. Icons are decoration: buttons carry their own label.
export const icon = <M>(h: Html.H<M>, name: IconName, ...cls: ReadonlyArray<string | false>) =>
  h.svg
    .class("lucide size-4 shrink-0", ...cls)
    .attrs({
      xmlns: "http://www.w3.org/2000/svg",
      viewBox: "0 0 24 24",
      fill: "none",
      stroke: "currentColor",
      "stroke-width": "2",
      "stroke-linecap": "round",
      "stroke-linejoin": "round",
      "aria-hidden": "true",
    })
    .children(
      ICONS[name].map(([tag, attrs]) =>
        tag === "circle"
          ? h.circle.attrs(attrs)
          : tag === "line"
            ? h.line.attrs(attrs)
            : tag === "polyline"
              ? h.polyline.attrs(attrs)
              : h.path.attrs(attrs),
      ),
    )

// Buttons: shadcn's variants and sizes. Each variant sets its own border
// colour, as there is no tailwind-merge to drop a conflicting one.
const buttonBase =
  "inline-flex shrink-0 items-center justify-center rounded-lg border bg-clip-padding text-sm font-medium whitespace-nowrap transition-all outline-none select-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 active:not-aria-[haspopup]:translate-y-px disabled:pointer-events-none disabled:opacity-50 [&_svg]:pointer-events-none [&_svg]:shrink-0"
const variants = {
  primary: "border-transparent bg-primary text-primary-foreground hover:bg-primary/80",
  outline:
    "border-border bg-background hover:bg-muted hover:text-foreground aria-expanded:bg-muted aria-expanded:text-foreground",
  ghost:
    "border-transparent hover:bg-muted hover:text-foreground aria-expanded:bg-muted aria-expanded:text-foreground",
  destructive:
    "border-transparent bg-destructive/10 text-destructive hover:bg-destructive/20 focus-visible:border-destructive/40 focus-visible:ring-destructive/20",
} as const
const sizes = {
  default: "h-8 gap-1.5 px-2.5",
  sm: "h-7 gap-1 rounded-[min(var(--radius-md),12px)] px-2.5 text-[0.8rem] [&_svg]:size-3.5",
  icon: "size-8",
  "icon-sm": "size-7 rounded-[min(var(--radius-md),12px)]",
} as const
export const button = (variant: keyof typeof variants, size: keyof typeof sizes = "default") =>
  `${buttonBase} ${variants[variant]} ${sizes[size]}`

export const card =
  "flex flex-col overflow-hidden rounded-xl bg-card text-sm text-card-foreground ring-1 ring-foreground/10"
export const input =
  "h-8 w-full min-w-0 rounded-lg border border-input bg-transparent px-2.5 py-1 text-base transition-colors outline-none placeholder:text-muted-foreground focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 disabled:pointer-events-none disabled:opacity-50 md:text-sm"
export const textarea =
  "flex field-sizing-content min-h-16 w-full rounded-lg border border-input bg-transparent px-2.5 py-2 text-base transition-colors outline-none placeholder:text-muted-foreground focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 md:text-sm"
export const label = "flex items-center gap-2 text-sm leading-none font-medium select-none"
export const headCell =
  "h-9 px-2 text-left align-middle font-mono text-[11px] font-normal tracking-wide whitespace-nowrap text-muted-foreground uppercase"
export const cell = "p-2 align-middle whitespace-nowrap"
export const row = "border-b transition-colors hover:bg-muted/50 last:border-b-0"
export const sectionLabel =
  "border-t bg-muted/40 px-5 py-2 font-mono text-[11px] tracking-wide text-muted-foreground uppercase"
export const mono = "font-mono"

// Tabs: shadcn's list and triggers, active by the kit's `data-active`.
export const tabList =
  "inline-flex h-8 w-fit items-center justify-center rounded-lg bg-muted p-[3px] text-muted-foreground"
export const tab =
  "relative inline-flex h-[calc(100%-1px)] flex-1 items-center justify-center gap-1.5 rounded-md border border-transparent px-1.5 py-0.5 text-sm font-medium whitespace-nowrap text-foreground/60 transition-all hover:text-foreground focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50 data-active:bg-background data-active:text-foreground data-active:shadow-sm"

// Overlays: a dialog's backdrop and popup, and a menu.
export const backdrop =
  "fixed inset-0 isolate z-50 bg-black/10 supports-backdrop-filter:backdrop-blur-xs"
export const dialogPopup =
  "fixed top-1/2 left-1/2 z-50 grid w-full max-w-[calc(100%-2rem)] -translate-x-1/2 -translate-y-1/2 gap-4 rounded-xl bg-popover p-4 text-sm text-popover-foreground ring-1 ring-foreground/10 outline-none sm:max-w-sm"
export const alertPopup =
  "fixed top-1/2 left-1/2 z-50 grid w-full max-w-xs -translate-x-1/2 -translate-y-1/2 gap-4 rounded-xl bg-popover p-4 text-popover-foreground ring-1 ring-foreground/10 outline-none"
export const dialogFooter =
  "-mx-4 -mb-4 flex flex-col-reverse gap-2 rounded-b-xl border-t bg-muted/50 p-4 sm:flex-row sm:justify-end"
export const dialogTitle = "text-base leading-none font-medium"
export const dialogDescription = "text-sm text-muted-foreground"
// The kit's positioner is a manual popover: reset the browser's popover box.
export const menuPositioner = "m-0 overflow-visible border-0 bg-transparent p-0"
export const menuPopup =
  "z-50 min-w-32 overflow-hidden rounded-lg bg-popover p-1 text-popover-foreground shadow-md ring-1 ring-foreground/10 outline-none"
export const menuItem =
  "relative flex cursor-default items-center gap-1.5 rounded-md px-1.5 py-1 text-sm outline-hidden select-none data-highlighted:bg-accent data-highlighted:text-accent-foreground"

export const PageHeader = <M>(h: Html.H<M>, title: string, description: string) =>
  h.div(
    h.h1.class("text-xl font-medium").children(title),
    h.p.class("text-sm text-muted-foreground").children(description),
  )

export const IconTile = <M>(
  h: Html.H<M>,
  name: IconName,
  tone: "neutral" | "warning" = "neutral",
) =>
  h.span
    .class(
      "grid size-8 shrink-0 place-items-center rounded-lg",
      tone === "neutral" ? "bg-muted text-muted-foreground" : "bg-warning/10 text-warning",
    )
    .children(icon(h, name))

const TONES: Record<Tone, string> = {
  success: "bg-success",
  warning: "bg-warning",
  destructive: "bg-destructive",
  info: "bg-info",
}

export const StatusPill = <M>(h: Html.H<M>, tone: Tone, ...children: ReadonlyArray<Kid<M>>) =>
  h.span
    .class("inline-flex items-center gap-1.5 rounded-full bg-muted px-2 py-0.5 text-xs")
    .children(h.span.class("size-1.5 rounded-full", TONES[tone]), ...children)

// A muted strip along a card's foot: a note, or a call to act.
export const CardNote = <M>(h: Html.H<M>, ...children: ReadonlyArray<Kid<M>>) =>
  h.div
    .class("flex items-start gap-2 border-t bg-muted/40 px-5 py-3 text-sm text-muted-foreground")
    .children(...children)

// Shown on wide screens only, as the React page's `hidden sm:inline`.
export const wide = <M>(h: Html.H<M>, text: string) =>
  h.span.class("hidden sm:inline").children(text)
