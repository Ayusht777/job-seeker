# DESIGN.md — Geist for the Operate dashboard

The visual language of **Job Search Control** is Vercel's **Geist**: near-monochrome,
hairline-flat surfaces, a binary weight system, tight negative tracking, and one
high-contrast hero surface. Blue is a signal, not a theme. Nothing glows, nothing
blurs, nothing stripes.

Stylesheet: [`geist.css`](geist.css). Tokens below are the source of truth; the
stylesheet also keeps the legacy variable names (`--surface`, `--ink-2`, `--grid`,
`--s1`…) because `index.html` injects chart colours inline as `var(--s1)`.

---

## 1. Color

Two modes, identical structure. Every text/background pair listed passes
**WCAG AA (≥ 4.5:1)**; values marked *decorative* are never used for text.

### Light

| Token | Hex | Role | Contrast on canvas |
| --- | --- | --- | --- |
| `--canvas` | `#fafafa` | App background | — |
| `--elevated` | `#ffffff` | Cards, sidebar, dialogs | — |
| `--subtle` | `#f5f5f5` | Inputs-as-chips, table head, toolbars | — |
| `--inset` | `#f0f0f0` | Progress track, count pills | — |
| `--ink` | `#171717` | Headings, primary text | 17.2:1 |
| `--body` | `#4d4d4d` | Paragraphs, labels, chart labels | 8.1:1 |
| `--mute` | `#666666` | Metadata, captions, placeholders, `.muted` | 5.7:1 on white, 5.3:1 on `--subtle` |
| `--faint` | `#737373` | Decorative hairlines, large numerals — never body copy | 4.7:1 |
| `--hairline` | `#ebebeb` | All 1px borders, card outlines | — |
| `--hairline-soft` | `#f2f2f2` | Inner row separators, empty-chart fill | — |
| `--hairline-strong` | `#dcdcdc` | Chart baselines, radio rings | — |
| `--primary` / `--on-primary` | `#171717` / `#ffffff` | Primary buttons, user chat bubble | 17.2:1 |
| `--link` | `#0060d0` | Text links (AA-safe Vercel blue) | 5.9:1 |
| `--accent` | `#0070f3` | **Vercel Blue** — fills, active dot, focus | 4.6:1 with white |
| `--accent-ink` | `#0059c9` | Accent *text* on `--accent-soft` | 5.9:1 |
| `--accent-soft` | `#e8f2ff` | Active nav, selected chips, AI-free highlights | — |
| `--error` / `--error-ink` | `#ee0000` / `#d40000` | Destructive fill / destructive text | 5.5:1 |
| `--warning` | `#f5a623` | Waiting banners, meters (never text) | — |
| `--success` / `--success-ink` | `#0ca30c` / `#006300` | Dots / success text | 7.6:1 |
| `--ai` / `--ai-soft` | `#6f4fd8` / `#f1ecff` | AI tags, AI button, assistant bubble | 5.6:1 |

Data series: `--s1 #0070f3`, `--s2 #eb6834`, `--s3 #1baf7a`.
Sequential: `--seq-1 #9ec6ff` → `--seq-5 #003f8f`.

Mesh stops (marketing blooms only, never text): `#007cf0`, `#00dfd8`,
`#7928ca`, `#ff0080`, `#ff4d4d`, `#f9cb28`.

### Dark (OS preference, or `data-theme="dark"`)

| Token | Hex | Note |
| --- | --- | --- |
| `--canvas` | `#0a0a0a` | |
| `--elevated` | `#111111` | |
| `--subtle` | `#161616` | |
| `--inset` | `#1f1f1f` | |
| `--ink` | `#ededed` | 16.1:1 on `#111` |
| `--body` | `#a1a1a1` | 7.3:1 |
| `--mute` | `#999999` | 6.6:1 |
| `--faint` | `#8a8a8a` | 5.5:1 |
| `--hairline` / `--hairline-soft` | `#262626` / `#171717` | |
| `--primary` / `--on-primary` | `#ededed` / `#0a0a0a` | inverted |
| `--link` / `--accent` | `#3291ff` | 6.0:1 on `#111` |
| `--accent-ink` | `#7cc0ff` | on `#12263d` = 8.0:1 |
| `--error` / `--error-ink` | `#ff4d4f` / `#ff6b6b` | 5.8:1 |
| `--success` | `#34d159` | |
| `--ai` / `--ai-soft` | `#a58cff` / `#241c3d` | 5.6:1 |

Rules:

- Text never sits on a **pure accent fill** unless the fill is `--primary`,
  `--ai` (with `--on-ai`), or `--accent` ≥ 18px. `--accent` is for fills,
  indicators, 1px focus rings, and single-word emphasis — not body copy.
- `--mute` is the floor for readable text. `--faint` is placeholder-only.
- Never place `--ink` text directly on a mesh bloom without the card's
  `--elevated` base underneath it.

---

## 2. Typography

```
--font-sans: "Geist Sans", "Geist", "Inter", -apple-system, BlinkMacSystemFont,
             "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif;
--font-mono: "Geist Mono", "JetBrains Mono", ui-monospace, SFMono-Regular,
             "SF Mono", Menlo, Consolas, "Liberation Mono", monospace;
```

Offline-safe: no `@import`, no blocking webfont request. If Geist is installed
locally (`Geist Sans`, `Geist Mono`) it is used; otherwise Inter, then the
platform UI font. The layout must not depend on Geist being present.

| Role | Spec |
| --- | --- |
| Body | 14px / 1.5, weight **400**, `--ink` |
| `h1` | 32px / 1.1, weight **600**, `letter-spacing: -0.04em` (−1.28px), `--ink` |
| `h2` | 16px / 1.3, weight **600**, `letter-spacing: -0.4px` |
| `h3` | 15px, weight **600**, `-0.2px` |
| `.lead` | 14.5px / 1.55, weight 400, `--body`, max 680px |
| `.small` | 12.5px, `--mute` where standalone |
| `.eyebrow`, `.nav-group` | **Geist Mono**, 11px, uppercase, `+0.08em`, weight **500**, `--mute` |
| `th` | Mono 11px uppercase, `+0.06em`, weight 500, `--mute` |
| Buttons / labels / `.chip` | weight **500** |
| Numerals | `font-variant-numeric: tabular-nums` in stats, scores, tables |

The system is **binary**: 600 for headings, 500 for anything interactive or
label-like, 400 for prose. No 550/620/650 intermediates.

Negative tracking is a correction for size, not decoration: only `h1`, `h2`,
`.stat .value`, and `.status-card .headline` carry it.

---

## 3. Shape & depth

| Radius | Applied to |
| --- | --- |
| `6px` | `input`, `select`, `textarea`, `.btn`, `.seg`, `.subtabs`, `.search`, `.pick` |
| `12px` | `.card`, `.codeblock`, `.table-wrap`, `.profile-view`, `.text-preview`, chat bubbles |
| `16px` | `dialog` |
| `999px` | `.pill`, `.tag`, `.chip`, `.pill-btn`, `.sl-bar`, `.dot` |

Depth is **flat by default**:

- **Level 0** — 1px `--hairline` + `--shadow-whisper: 0 1px 1px rgba(0,0,0,.04)`.
  Every card, table wrapper, code block.
- **Level 1** — `.btn` hover / segmented-control thumb: hairline-strong border,
  no lift beyond 1px translate on `:active`.
- **Level 2** — floating only: `.drawer` (`--shadow-float`) and `dialog`
  (`--shadow-dialog`), plus `.scrim` behind them.

Forbidden: drop-shadow stacks beyond two layers, `backdrop-filter` glass,
gradient borders, inset highlights other than a single 1px top sheen on the hero.

---

## 4. Hero status card (`.status-card`)

The one expressive surface. It is **not** a flat blue block.

- Base: `--elevated` (#ffffff / #111111) so all text keeps its contrast.
- Bloom: five low-alpha radial stops from the Vercel mesh — cyan → blue →
  violet → magenta → amber — anchored top-right and bottom-right, fading to
  transparent by ~60%. Light alphas `.14/.12/.10/.07/.10`, dark `.16/.12/.14/.10/.07`
  (dark is held low so it reads as a tint, not a spotlight).
- Text: `--ink` headline (22px, 600, −0.02em), `--body` detail, `--mute`
  uppercase mono eyebrow.
- Run rows (`.status-card .run-row`): opaque `--subtle` fill + `--hairline-soft`
  border + `--ink` text, radius 6px. Never translucent white-on-color — that is
  what broke 4.5:1 before.
- The action button inside a run row is a normal elevated `.btn`.
- `.status-card .run-row .dot` uses `--accent` (a live signal, not white).

---

## 5. Component notes

- **Sidebar** — 232px, `--elevated`, 1px `--hairline` right border. Section names
  are mono eyebrows. Active item: `--accent-soft` + `--accent-ink`; counts are
  mono pills on `--inset`.
- **Buttons** — 6px, 500 weight, hairline border, `--elevated` fill. `.primary`
  is ink/white (inverted in dark). `.ai` is violet with `--on-ai`. `.ghost` is
  borderless. `.danger` is text-only until hover.
- **Tags** — 999px, 11.5px/600, tinted pairs defined as `--tag-*-bg/-fg` tokens
  (no `color-mix` on text, so contrast is fixed per theme).
- **Tables** — sticky mono uppercase head on `--subtle`, 1px `--hairline-soft`
  row rules, `--row-hover` on hover. Inside a card the scroll region is a pair of
  rules, not a second card (`.card > .table-wrap`). Under 640px each row becomes
  a stacked card and regains its location/date columns.
- **Charts** — flat bars, 2–3px radius, `--s1` default; gridlines are
  `--hairline-soft`. `.empty-chart` is a clean `--subtle` panel with a single
  dashed `--hairline-strong` border. No stripes, no textures, no hatching.
- **Progress** (`.progress`) — 3px `--inset` track, `--accent` fill, indeterminate
  slide. Decorative only; the drawer's text state carries the meaning.
- **Drawer / dialog** — the only floating surfaces. 16px dialog, hairline border,
  scrim `rgba(23,23,23,.32)` (light) / `rgba(0,0,0,.6)` (dark).
- **Empty states** — 48px circle icon on `--subtle`, `--ink` title, `--mute` body.
  One line of instruction, one action at most.
- **Focus** — `2px solid var(--accent)` with 2px offset, always visible; never
  `outline: none` without a replacement ring.

---

## 6. Motion

120ms for color/border, 150ms for transforms, 250ms for the drawer, 400ms for
chart width/height (`cubic-bezier(.2,.7,.3,1)`). The only loops are the live
`.dot.busy` ping and the `.progress` slide — both stop under
`prefers-reduced-motion: reduce`.

---

## 7. Accessibility checklist

1. Body copy ≥ 4.5:1 in both modes (`--body`, `--mute`, `--faint` verified).
2. Never white text on `--accent` below 18px.
3. Meaning is never carried by hue alone — tags pair a tint with a word
   ("Applied", "Waiting", "Failed").
4. `:focus-visible` is 2px Vercel blue, offset 2px, on every interactive element.
5. Charts keep values as text (`.hbar .val`, `.col .v`, legends with counts).
6. Hit targets: `.btn.sm` is ≥ 28px tall; icon-only buttons carry `aria-label`.

---

## 8. Detector notes

`impeccable detect` on this stylesheet leaves two warnings, both deliberate:

- **`overused-font`** — Geist is the brief. It is the system's whole premise, and
  it degrades safely to Inter/system sans when it is not installed.
- **`nested-cards`** — the `.empty-chart` panel sits inside a card by design: a
  dashed `--hairline-strong` boundary is how an empty chart announces itself
  without shouting. It carries no shadow and no second elevation level.

Everything else is clean: no `repeating-linear-gradient` stripes, no gradient
text (`background-clip: text`), no `backdrop-filter` glass, no neon-on-dark
palette, no spotlight halo, and no WCAG AA failures in either mode.
