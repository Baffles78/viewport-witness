# Viewport Witness website design system

Version 1, 20 December 2026. Scope: the human pages, `/agents` (`agents.html`), `/quickstart`, `/samples/example/` and `/samples/release-demo/`. Machine surfaces stay as they are: `/` (JSON), `/samples/release-brief/` (plain text), `/llms.txt`, `/openapi.json`, `/skill.md`, `/mcp`.

Today `agents.html` uses slate and teal tokens (`#0f172a`, `#0f766e`, `#2dd4bf`), the stock Tailwind palette. This file replaces that look.

## Status, 22 December 2026

All four pages follow this file, and so does `/research/starter-templates` (a plain article, no strips): self-hosted Archivo and IBM Plex Mono, contact strips, stamps, install tabs, copy buttons and "You should see" output. The sample pages are generated: edit `examples/release-demo/index.template.html` (its style block also serves `/samples/example/`) or `scripts/generate-example-sample.mjs`, never `samples/`. The screenshots stay PNG because they are the report's own files and all six on `/agents` total about 165 KB.

The shared behaviour lives in `assets/site.js` (copy, tabs, counts) and is served by `src/api/routes/site-assets.ts`. `tests/public-pages.e2e.ts` holds the pages to axe, overflow and console checks at the three product viewports in both schemes, under the real nginx policy.

**Launch-check slot.** `agents.html` has a `launch-check:slot` comment after the price table. The link to `/launch-check` goes there, rendered only when `LAUNCH_CHECK_ENABLED` is on, with `data-event="cta_click" data-item="launch_check"`.

## Direction: The Contact Sheet

Viewport Witness takes pictures of a web page at three sizes and reports whether it passed the checks that were run. The site should look like a photographer's contact sheet on a light table: frames in a row, crop marks, findings circled in grease pencil, and a stamp at the end carrying the report's own verdict (the release demo reports FAIL and PASS). It is evidence, laid out for review.

Who it is for: developers who run AI coding agents (Claude Code, Codex, Cursor) and want a cheap check before merge, plus the agents themselves reading the machine routes. Humans skim; they want to see what a report looks like, what it costs, and how to call it, in under a minute.

Where the boldness goes: the **contact strip** in the hero, three real screenshots (phone portrait, phone landscape, desktop) of the release demo, with numbered findings circled and a FAIL stamp, next to the same page fixed with a PASS stamp. The stamp words always come from the report being shown. Everything else is quiet and laid out on a strict grid.

Mode by page: `/agents` persuades; `/quickstart` is for doing; the samples are the product itself on show, so the report leads and the page chrome stays small.

## Color

Contrast is WCAG 2.2, checked 20 Dec 2026.

| Token | Hex | Role | Checked pairs |
| --- | --- | --- | --- |
| `--table` | #e7eae8 | Page background (light table, cool grey-green) | |
| `--sheet` | #ffffff | Frames, panels, code surrounds | |
| `--ink` | #15191c | Text | 14.6:1 on table, 17.7:1 on sheet |
| `--ink-2` | #525c63 | Secondary text, captions | 5.7:1 on table, 6.8:1 on sheet |
| `--edge` | #6b757b | Frame edges, input and control borders | 4.7:1 on sheet, 3.9:1 on table (UI only) |
| `--grease` | #c8102e | FAIL verdicts, findings, errors | 5.9:1 on sheet, 4.9:1 on table; white on it 5.9:1 |
| `--pass` | #096b4a | PASS, success | 6.5:1 on sheet, 5.4:1 on table; white on it 6.5:1 |
| `--link` | #0067a3 | Links | 6.1:1 on sheet |
| `--crop` | #00a3b4 | Crop and registration marks only | decorative, never text |
| `--code` | #0e1113 | Code blocks, same in both schemes | |
| `--code-ink` | #e7eae8 | Text in code blocks, both schemes | 15.6:1 on code |
| `--on-primary` | #ffffff light / #15191c dark | Primary button label | 17.7:1 on light `--ink`; 14.6:1 on dark `--ink` |

Dark scheme (`prefers-color-scheme: dark`): `--table` #1c2124, `--sheet` #15191c, `--ink` #e7eae8, `--ink-2` #9aa5ab (7.0:1 on sheet), `--edge` #7c868c (4.8:1 on sheet, 4.4:1 on table), `--grease` #ff6b7d (6.4:1), `--pass` #4fd1a1 (9.2:1), `--link` #5fb0e8 (7.5:1). Screenshots keep a white frame in both schemes.

Rules:
- Red and green mean FAIL and PASS. They appear on findings and verdicts only, always with the word.
- No gradients, glows or shadows larger than a 1px frame lift.
- `color-scheme: light dark`. Forced colors: frames get `CanvasText` borders, stamps keep their words.

## Type

| Role | Font | Size (mobile → desktop) | Notes |
| --- | --- | --- | --- |
| Display (h1) | Archivo 800, width 112 (expanded) | `clamp(2.25rem, 6.5vw, 4.25rem)`, line-height 1.02 | Plain statement of what it does |
| h2 | Archivo 700, width 100 | `clamp(1.5rem, 3.4vw, 2.25rem)` | |
| h3 | Archivo 600 | 1.1875rem | Sentence case |
| Body | Archivo 400 | 1.0625rem, line-height 1.55 | Max 68ch |
| Stamps | Archivo 800, width 125, uppercase | 1.5rem to 3rem | Only the verdict word from the report (PASS or FAIL) |
| Evidence | IBM Plex Mono 400/500 | 0.875rem to 0.9375rem | Viewport sizes (`375x812`), selectors, axe rule IDs, timings, prices in USDC, commands |

- Archivo (variable width and weight) and IBM Plex Mono are SIL OFL; self-host woff2 subsets. Preload Archivo only.
- Define a measured fallback `@font-face` (`size-adjust`, `ascent-override`, `descent-override`) and verify with a blocked-font test; `font-size-adjust: from-font` on body helps but isn't enough alone; `text-wrap: balance` on headings. Sizes in `rem`.
- Mono only where the text is machine output or something to copy.

## Spacing

8px base, widening steps: `--s-1: 4px`, `--s-2: 8px`, `--s-3: 16px`, `--s-4: 24px`, `--s-5: 40px`, `--s-6: 64px`, `--s-7: 104px`.

- Frame gutters `--s-3`; section gaps `--s-6` mobile, `--s-7` desktop.
- Radii: frames 2px (photo prints), buttons 6px, stamps 4px.

## Layout

- Mobile first. Validate every page at the product's own three viewports from `VIEWPORTS` in `src/types.ts`: phone portrait 375x812, phone landscape 812x375, desktop 1440x900. Add 768px as an extra layout breakpoint for tablets; it doesn't replace any of the three. Frame captions show whatever size the report actually used. Max width 1200px.
- **Contact strip.** Three frames in a row on desktop, sized to their real aspect ratios so they line up on the bottom edge. On phones they become a native horizontal scroll-snap strip with visible frame numbers, which works with no script. Next/previous buttons are added by script only when scripting is allowed; until then, frame numbers are in-page links (`#frame-1` …) that jump to each frame.
- `/agents` order: hero (h1, one sentence, contact strip, "Run your first check" + "See a real report") → the fixed run with its PASS stamp → what the agent reads (a shortened report) → choose a tool by intent (a table of the six tools: what it answers, price, when to use it) → how paying works → install for Claude Code / Codex / Cursor (tabs) and a prompt to paste → machine-readable discovery links → footer.
- `/quickstart`: numbered steps (it is a real sequence), each with one command block and the expected output under it.
- Samples: the report fills the page. A slim header names the sample and links back to `/agents`.
- Text is left-aligned. Frames align to a 12-column grid with crop marks at the corners.

## Components

**Frame.** White sheet, 1px `--edge` border, 2px radius, small crop marks in `--crop` at the corners (CSS, decorative). Caption below in mono: viewport name and size.

**Finding marker.** A grease-pencil circle (SVG stroke, slightly irregular, `--grease`) around the problem area, with a numbered pin. Numbers match the findings list next to the strip. Under the image, the list gives each finding in plain words plus the rule ID in mono.

**Verdict stamp.** Rectangle with a 3px border, Archivo expanded uppercase, PASS in `--pass` or FAIL in `--grease`, tilted -4 degrees. Exactly one per report, never decorative. Nearby copy says PASS means the checks that ran found no blocking issue, not that the release is safe in every respect.

**Tool table.** Real `<table>`: tool, what it answers, price (mono, USDC), when to use it. `get_report` shown as free.

**Command block.** `--code` background, `--code-ink` text, Plex Mono, copy button with a visible label and an `aria-live="polite"` "Copied" message. Focus on controls inside the block uses a 2px `--code-ink` outline (15.6:1 on `--code`). Expected output shown in a lighter block below, labelled "You should see".

**Buttons.** Primary: `--ink` fill, `--on-primary` text, 44px min height, 6px radius. Secondary: 1px `--ink` border. Labels say the action: "Run the free preview", "Copy install command".

**Install tabs.** Native tab pattern (`role="tablist"`, arrow-key navigation) for Claude Code / Codex / Cursor. Without JavaScript they fall back to three stacked, headed sections.

## Content Security Policy

nginx (`deploy/nginx/qa.honeygate.app.conf`) sends one policy to `/agents`, `/quickstart` and `/samples/{example,release-demo}/` only. It allows inline styles, fonts, images and external scripts from this origin, the Google Analytics 4 sources with one hashed inline bootstrap, and the Cloudflare beacon. Every other route keeps `default-src 'none'`; `tests/ga4.test.ts` checks both.

- Google Analytics 4 is the one owner-approved third-party script. It loads async just before `</body>` only while `GA4_MEASUREMENT_ID` (`src/public.ts`) is set, so it adds no render-blocking resource or layout shift. Its inline bootstrap text is fixed (`src/ga4.ts`); changing it changes the CSP hash.
- Page script goes in `assets/site.js`, never inline. Pages must still work without it: stacked install sections, selectable commands, system fonts.

## Counting the path to a paid check

`assets/site.js` sends these to Google Analytics when its tag is present (live host, no `?tracking` opt-out). `content_type` is the page path and `content_id` the fixed label, both standard GA4 dimensions.

| Event | Sent when | `content_id` |
| --- | --- | --- |
| `cta_click` | A link with `data-event="cta_click"` is clicked | `hero_quickstart`, `hero_sample`, `pay_quickstart`, `payment_guide`, ... |
| `pricing_view` | The price table comes into view | `tools` |
| `install_copy` | An MCP install command is copied | `claude_code`, `codex`, `cursor` |
| `command_copy` | A quickstart command or the agent prompt is copied | `doctor`, `preview`, `pay`, `compare`, `agent_prompt` |
| `pay_step_view` | Step 3 of the quickstart comes into view | `pay` |

What happens after the copy (MCP connect, first call, payment attempt, paid job) is counted on the server: see `demand.agentFunnel` in `docs/AGENT-DISCOVERY-AUDIT-20261221.md`. Never send typed, copied or selected text.

## Motion

- The one orchestrated moment: on load, the grease-pencil circles draw around each finding (stroke-dashoffset, 600ms each, staggered), then the FAIL stamp lands (scale 1.08 to 1, 180ms). The frames themselves are visible at first paint and never animated, since one of them may be the LCP element. Opted in under `prefers-reduced-motion: no-preference`; otherwise circles and stamp are already drawn.
- Elsewhere: tab switch and copy confirmation only, 150ms, with any movement opted in under `no-preference` (color changes stay).
- No looping animation, no scroll-triggered fades, no typing effect on commands.

## Imagery

- Real captures only, made by Viewport Witness itself from `examples/release-demo/broken.html` and `fixed.html`. Regenerate them when the product's output changes; label them as sample pages.
- No illustrations, robots, eyes, magnifying glasses, or AI sparkle icons.
- Formats: AVIF/WebP via `<picture>`, explicit `width`/`height`. Measure the LCP element at 375x812 and 1440x900; give `fetchpriority="high"` to that frame only if a frame is the LCP (the h1 may be on phones); other visible frames load normally; samples below the fold use `loading="lazy"`.

## Never do

- Slate-and-teal Tailwind defaults, dark navy with a glowing accent, or purple gradients.
- Inter, Roboto, Geist, Space Grotesk.
- Mock browser windows with three colored dots, or fake terminal chrome.
- Robot, eye or "AI magic" imagery. The product is a camera and a checklist.
- Identical feature cards in a grid. The tools are a table.
- Claims without evidence: no "catches every bug", no invented customer counts. Show a real report instead.
- A PASS/FAIL stamp used as decoration or on anything that isn't a verdict.
- Long all-caps labels. The only capitals are the stamp words.
- A stamp word the report didn't produce (no BLOCK if the report says FAIL), or a PASS presented as a safety guarantee.
- Breaking the machine routes: `/` stays JSON, the release brief stays `text/plain`.

## Performance and accessibility budget

The product checks other people's pages for these things, so its own pages must pass them, and the refresh should be verified with Viewport Witness itself at 375x812, 812x375 and 1440x900.

Targets at the 75th percentile, mid-range phone on 4G:
- LCP under 2.0s on the measured LCP element; each contact-strip frame under 90 KB AVIF.
- INP under 150ms. No client framework on these pages; tabs and copy buttons are small vanilla scripts.
- CLS under 0.05: frames reserve their aspect ratio; font fallbacks metric-matched.
- Page weight under 400 KB on `/agents` including images.

Accessibility (WCAG 2.2 AA), zero axe-core violations on `wcag2a`, `wcag2aa`, `wcag21aa`:
- Contrast per the table above. Focus: 2px `--ink` outline, 2px offset (white on dark); on the always-dark command block, `--code-ink`.
- Targets at least 44x44px.
- Every screenshot has alt text naming the page and viewport; the findings list carries the meaning in text, so the circles are decorative (`aria-hidden`).
- One h1 per page, landmarks, skip link, `lang="en"`.
