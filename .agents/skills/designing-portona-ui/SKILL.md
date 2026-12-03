---
name: designing-portona-ui
description: "Portona's visual design language: a calm, neutral, dense dashboard built with shadcn/ui (radix-nova), Tailwind CSS v4 and Lucide icons, modelled on reference.png. Use when building, restyling or reviewing any Portona page or component, such as the admin pages."
---

# Portona UI design

`reference.png` in this directory is the design reference: a light, near-monochrome API dashboard. Open it with view_media before designing a new screen. Match its feel, not its content; Portona's screens show bundles, secrets, keys and audit rows.

## Stack

- Effect UI (`effect/ui`, public preview, in `effect` 4.2.0), rendered in the browser only. The admin page lives in `portona/ui/`: `app.ts` (root component and shell), `pages.ts` (pages as view functions of the root's `h`), `forms.ts` (each form a component in a kit `Dialog`), `data.ts` (Queries and Commands) and `view.ts` (the styled pieces). Read `node_modules/effect/ai-docs/src/90_ui/` for the framework's own guide.
- Kit components (`effect/ui/kit`) for behaviour that's easy to get wrong: `Dialog`, `AlertDialog`, `Menu` and `Tabs`. They are headless: draw each part with an `h` builder carrying the classes, and keep `open` in the Model. Give every kit instance a `key` when a view holds more than one, and handle every event its `onEmit` record names. Native `<form>`, `<input>`, `<select>`, `<textarea>` and checkboxes are enough for fields, and keep the browser's `required` and `pattern` checks.
- The look is shadcn/ui's radix-nova, carried over as class strings in `ui/view.ts` (`button(variant, size)`, `card`, `input`, `headCell`, `tab`, `dialogPopup` and the rest). Reuse them; don't restate a variant's classes in a page. There is no tailwind-merge, so a variant sets its own border colour rather than overriding a base one. `portona/src/components/ui` holds the old React components until React leaves the Worker; don't use them.
- Tailwind CSS v4. Theme tokens live in `portona/src/styles.css`, which `ui/styles.css` imports; there is no `tailwind.config`. Use token classes (`bg-card`, `text-muted-foreground`, `border-border`) rather than raw palette colours such as `zinc-500`.
- Icons: Lucide shapes in `ui/icons.ts`, drawn inline by `icon(h, name)` from `ui/view.ts`. Add a shape there, copied from lucide.dev, when a page needs one.
- Fonts: Geist for text and Geist Mono for machine values, both self-hosted through `@fontsource-variable`.

## Palette

Rams/Braun colours, defined as tokens in `portona/src/styles.css`: charcoal `#221f1a` for text, Braun orange `#cc461a` as `primary` (the one main button per view, as in outlearn), `brand` and `warning`, and signal red `#c02820` as `destructive`. The greys come from the same family but are lifted and desaturated (`background #fcfbf9`, `muted #f1f0ec`, `border #e3e1dc`, `muted-foreground #67655f`), so surfaces read off-white, not beige. Keep it that way: when adding a grey, stay close to neutral rather than reaching for the warmer originals (`#f2efe9`, `#e9e5dc`). `success` (`#3d7a4f`) and `info` (`#36679a`) are muted to sit beside them.

## Principles

- **Neutral first, colour means something.** Surfaces, text and controls are greys, off-white and charcoal. Colour appears only as a signal: `success` for ok and good trends, `warning` for attention, `destructive` for failures and deletion, `info` for progress. The exceptions are the primary button and the `bg-brand` logo tile in the sidebar. Never use colour for decoration.
- **Quiet type.** Body text is `text-sm`. Titles are `font-medium`, never bold: page title `text-xl font-medium`, card titles `text-sm font-medium`. Secondary lines are `text-sm text-muted-foreground` directly under the line they describe.
- **Mono for machine values.** Secret names, key ids, versions, durations, timestamps, thread ids and table column headers use `font-mono`. Numbers that line up use `tabular-nums`.
- **Light borders, almost no shadow.** Cards are white with a 1px `border` and `rounded-xl`. Only buttons, segmented-control thumbs and floating layers (dialogs, menus, tooltips) get `shadow-xs` or more.
- **Dense but airy.** Small text, generous padding: cards `p-5`/`p-6`, table rows about `h-14` with two-line cells, `gap-4` to `gap-6` between cards.
- **Never display a secret value.** Value inputs are `type="password"` with `autocomplete="off"`, no screen echoes one back, and the value stays `Schema.Redacted` in the form's Model and messages.

## Layout

- **App shell:** the page background is `bg-muted/60`. A left sidebar (about `w-60`) sits directly on it, with no border. The main area is a white panel inset from the edges (`m-2 rounded-2xl border bg-background`) that scrolls on its own.
- **Sidebar:** product name at the top with its icon tile, then a nav list. Each item is an icon (`size-4 text-muted-foreground`) and a `text-sm` label in a `h-8 rounded-lg px-2` row. The active item is `bg-background shadow-xs` with a `font-medium` label. Group labels are `text-xs text-muted-foreground`. Secondary links (docs, help) sit at the bottom; the signed-in identity goes there too.
- **Top bar:** inside the panel, `h-14 border-b px-6`. A breadcrumb on the left, with muted `/` separators and the current page in `text-foreground`. Actions on the right: icon buttons (`variant="outline" size="icon"`), then one primary button with a leading `Plus` icon for the page's main create action.
- **Page header:** title and a one-line muted description on the left. Page-level controls, such as a segmented time range, sit on the right.

## Components

- **Stat strip:** one card split into equal cells by vertical borders (`grid sm:grid-cols-4 divide-x`). Each cell has a muted label, a value in `text-3xl font-medium tabular-nums`, and an optional trend line: `ArrowUpRight` or `ArrowDownRight` at `size-3.5`, coloured by whether the change is good. An attention message spans the bottom of the card, separated by `border-t` and `bg-muted/40`: an `Info` or `TriangleAlert` icon, the sentence, and an outline action button on the right.
- **Card with a table:** the header row holds a title and muted subtitle on the left, and search or outline actions on the right. The table fills the card edge to edge. The header row is `bg-muted/40`, and its cells are `font-mono text-[11px] uppercase tracking-wide text-muted-foreground`. Rows are separated by `border-b`. The first cell shows an icon tile, then a two-line label: the name, and a muted detail line under it. Row actions are right-aligned `variant="outline" size="sm"` buttons.
- **Icon tile:** `size-8 rounded-lg` with a tinted background and the icon in its colour, such as `bg-info/10 text-info`. Use the neutral `bg-muted text-muted-foreground` unless the colour carries meaning.
- **Status pill:** a rounded-full `bg-muted` pill with a `size-1.5 rounded-full` dot in the status colour and a `text-xs` label, such as "Current key" or "Older key".
- **"New" or notice badge:** a small `text-xs` label in the accent colour on a 10% tint of it (`bg-warning/10 text-warning`).
- **Segmented control:** the kit's `Tabs`, drawn with `tabList` and `tab` from `ui/view.ts`. The track is `bg-muted`, and the active thumb is white with `shadow-xs`. Use it for filters and ranges with two to five options.
- **Progress bar:** `h-1.5 rounded-full bg-muted` track with an `bg-info` fill, or `bg-warning` above about 85%.
- **Charts:** grey bars (`bg-muted-foreground/20`), with the highlighted bar `bg-foreground`. Tooltips are `bg-foreground text-background` with mono text. Axis labels are mono and muted.
- **Buttons:** one primary (`default`, Braun orange) per view, for the main create action. Everything else is `outline`, or `ghost` for icon-only actions in dense rows. Destructive actions confirm through the kit's `AlertDialog`, never `window.confirm`.
- **Empty states:** a single muted sentence inside the card, plus the action that fills it.

## Check your work

Build with `bun run --cwd portona build`, serve it with `bun run preview:admin`, and render every changed state in a browser at 2x and compare it with `reference.png`: the neutral palette, the font weights, the mono values, the border weight, and colour used only for status.
