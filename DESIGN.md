# DESIGN.md · Nodelift Migration Tools

Version 2 · 23 Dec 2026 · owner: Azzam (hfzhakim)

This file sets the visual direction for the Nodelift UI redesign. It replaces the earlier direction (paper and ink, Source Serif 4 and IBM Plex). Read it together with `Nodelift_UI_design_brief.md`. The brief says **what** each screen must do. This file says **how it looks and behaves**. If the two disagree, the brief wins on function and this file wins on looks.

Reference build (clickable, every page and state): https://claude.ai/artifact/J7oPvmZ8FdQrskFH9AdZF1
Its `styles.css` is the starting point for `web/src/styles.css`, and its `index.html` / `app.js` show the markup and behaviour of every component below.

---

## 0. Rules for the AI doing the redesign

1. Work in the existing stack: React 18 + Vite, one plain CSS file `web/src/styles.css`. No UI library, no CSS framework, no CSS-in-JS. Ask before adding any dependency.
2. Use the tokens in section 4 by name (`var(--ok)`, not `#16774A`). Never hard-code a colour in a component.
3. Keep every page, panel and action the app has today (brief, "Pages and navigation"). The redesign changes looks and layout, never what an action does.
4. Every screen ships all states in brief section "Required states". A screen with only the happy path is not done.
5. Every status has a text label. Colour and glyph repeat it. A grey-scale print must still read.
6. Every risky action says its consequence before the click, and the irreversible ones need a tick or a typed word.
7. No fake data in the product. Show real values or nothing. Placeholders say what they are.
8. Do one page per change, in this order: shell and tokens, Overview, Jobs, New migration, Import files, Connections, Toolkit, Storage, Worker, System, Guide. Check each against section 13 before the next.
9. Do not copy layouts from other products wholesale. Section 3 says what is borrowed and what is not.

---

## 1. Identity

**Feels like:** calm, exact, awake, trustworthy, built for the night shift.

**Must never feel like:** a marketing site, an AI product, a toy, a dark "hacker" console, or a wall of grey.

**Product name:** Nodelift Migration Tools. Wordmark is text only: "Nodelift" (Switzer 600) over "Migration Tools" plus the version in mono. No logo or app icon until one is designed and added here.

**Fixed text:** credit line "Tool idea by hfzhakim" in the rail footer and the sign-in card. Version always visible in the rail.

**Voice:** English, sentence case everywhere, short plain sentences. Say what happened and what to do next. Name the step, the VM and the host. No exclamation marks, no emoji, no em dashes, no "AI powered", "seamless", "powerful" or similar.

---

## 2. Keep or change

**Keep**
- The operations console structure: left rail, wizard, tables, logs, dialogs.
- The eight pages plus the Guide dialog, and the panels listed in the brief.
- The job step strip as the motif (section 7).
- Light and dark themes that follow the system setting.

**Change**
- New brand palette (section 4) with a full status colour system.
- New type: Switzer for UI, IBM Plex Mono for machine text. Serif is retired.
- New nav grouping and order (section 8).
- New home page: **Overview** (section 9.1). It is the default page after sign-in.
- Larger page headlines, a summary row of counts, tinted panels for "what to do next".

---

## 3. References

| Reference | Borrow | Do not borrow |
|---|---|---|
| Brand palette sheet (Vibrant Blue, Light Blue, Pure Black, Deep Navy) | The four brand colours, flat fields, big numerals | Construction-line artwork as a background |
| FleetFlow (fleetflow.beconfidency.agency) | One colour per status used the same everywhere; chips with a glyph and a label; the summary row of big numbers with a pill and a fact under each; a tinted panel that holds the next decision; white rounded main panel on a tinted canvas; sentence-case labels; tables with a status column | Purple accent, lime pills, "AI agent" panels and orbs, avatars and photos, truck imagery, maps, invented KPIs and deltas, uppercase tracked labels |
| Dribbble dashboard shots (dark rail with segmented progress) | Segmented progress blocks, rounded content area next to the rail | Upsell cards, decorative charts, stock portraits |

---

## 4. Tokens

### 4.1 Colour

Brand: Vibrant Blue `#2A3EF4`, Light Blue `#E4E5F2`, Pure Black `#000000`, Deep Navy `#0E0F28`.

| Token | Light | Dark | Use |
|---|---|---|---|
| `--canvas` | `#E4E5F2` | `#000000` | Page background behind the rail and panel |
| `--panel` | `#FFFFFF` | `#0E0F28` | Main content panel, dialogs, inputs |
| `--card` | `#F3F4F9` | `#171A3C` | Cards, tables, list groups inside the panel |
| `--card-2` | `#E9EAF4` | `#20244D` | Hover rows, meter tracks, neutral chips |
| `--ink` | `#0E0F28` | `#E4E5F2` | Body text, headings |
| `--muted` | `#585A73` | `#A3A6C4` | Secondary text, labels |
| `--line` | `#D6D8E8` | `#2C3060` | Dividers, table rules (decorative, not for controls) |
| `--control` | `#7A7D9C` | `#6B6F9E` | Borders of buttons, inputs, checkboxes (3:1 or more) |
| `--accent` | `#2A3EF4` | `#8F9BFF` | Primary buttons, links, focus ring, Running |
| `--on-accent` | `#FFFFFF` | `#0E0F28` | Text on accent |
| `--accent-tint` | `#E6E8FE` | `#252B66` | Running chip background, selected option |
| `--panel-blue` | `#E6E8FE` | `#1C2150` | Tinted "next decision" panels |
| `--ok` / `--ok-tint` | `#16774A` / `#E3F3EA` | `#5FD39A` / `#143A2E` | Done, Test passed, Ready, Mounted |
| `--warn` / `--warn-tint` | `#8A5300` / `#FCF1DC` | `#F2B456` / `#3D2E12` | Warning, Paused, Getting full, Rolled back |
| `--danger` / `--danger-tint` | `#B4231F` / `#FBECEB` | `#FF8A80` / `#47191F` | Failed, error, Not mounted, destructive buttons |

Why the dark accent is lighter: `#2A3EF4` on Deep Navy is only 2.8:1, so dark mode uses `#8F9BFF` (7.4:1) with navy text on accent buttons.

**Colour rules**
- Outside neutrals there are only four colours: brand blue plus three status colours. Each keeps one meaning on every page.
- Blue means "running" or "act here". Green means "done / passed". Amber means "look at this". Red means "failed / will destroy".
- Status colour goes on chips, step segments, meters, dots and tinted cards. It never fills large page areas except the tint of a card that is about that status.
- No gradients, glows, glass or shadows. Depth comes from the canvas, panel and card steps.

**Measured contrast (WCAG 2.2 AA):** every text pair is 4.5:1 or more. Lowest pairs: ok on ok-tint 4.97, ok on panel-blue 4.60, muted on canvas 5.37, accent on accent-tint 5.60. Control borders 3.2 to 3.9.

**Appliance console (16-colour terminal):** accent = bright blue, ok = green, warn = yellow, danger = red, muted = bright black, ink = white on black. Use the same status words as the web UI.

### 4.2 Type

| Font | Licence | Use | Self-host from |
|---|---|---|---|
| Switzer 400, 500, 600 | Indian Type Foundry, distributed free on Fontshare (ITF Free Font License). **Check the licence text allows bundling in an appliance before release.** | All UI text | woff2 files in `web/src/fonts/` (the draft uses the files from npm `@carrot-kpi/switzer-font`) |
| IBM Plex Mono 400, 500 | SIL Open Font License 1.1 | Hostnames, IPs, paths, fingerprints, versions, log lines, commands | `@fontsource/ibm-plex-mono` (already the project's way) |

No CDN, no remote font. `font-display: swap`. Turn on tabular numbers for the whole UI: `font-feature-settings: "tnum" 1`.

| Role | Size / line-height | Weight | Tracking |
|---|---|---|---|
| Page headline (`.headline`) | `clamp(28px, 3.4vw, 44px)` / 1.08 | 500 | -0.03em |
| Summary number (`.kpi-num strong`) | 44px (34px under 560px) / 1 | 500 | -0.04em |
| Panel title (`.blue-head h2`, dialog title) | 20px | 600 | -0.02em |
| Section title (`.sec-title h2`) | 17px | 600 | -0.01em |
| Item name (job, VM) | 16px | 600 | -0.01em |
| Body | 15px / 1.5 | 400 | 0 |
| Secondary, table header, label | 13px | 400 to 600 | 0 |
| Chip | 12px | 600 | 0 |
| Mono | 0.92em of its context, logs 12.5px / 1.6 | 400 to 500 | 0 |
| Guide reading text | 16px / 1.65, max 62ch | 400 | 0 |

Never use uppercase with wide tracking. Never set body text under 13px.

### 4.3 Space, shape, depth

- Spacing scale: `--s1` 4, `--s2` 8, `--s3` 12, `--s4` 16, `--s5` 24, `--s6` 32, `--s7` 48 px. Between sections 32, inside cards 16 to 24, between related lines 4 to 8.
- Radius: panel 20, card 14, control 10, chip 6, step segment 6 (4 on phones). Pills only for the small count badges and log level toggles.
- Borders: 1px `--control` on interactive controls, 1px `--line` for dividers. Cards have no border.
- Shadows: none.
- Density: compact in tables and lists (12px cell padding), roomy around headlines and panels.
- Tap targets 44px minimum (buttons, inputs, tabs, nav rows 40px with spacing).

---

## 5. Dials

**ENERGY 2 / RHYTHM 2 / MOTION 1**

- ENERGY 2: one large headline and one strong colour moment per screen (usually the failed job or the primary button). Everything else is quiet.
- RHYTHM 2: pages share a head, then mix full-width panels, two-column splits and tables. No page is a grid of identical cards.
- MOTION 1: motion only shows progress or time (running segment fill, countdown). Hover and press states are instant. All motion stops under `prefers-reduced-motion`.

---

## 6. Status system

One table drives chips, segments, dots and log lines.

| Meaning | Labels used | Token | Glyph |
|---|---|---|---|
| Running / in progress | Running, Syncing, Uploading, Hashing, Testing..., starting, running | accent | ● |
| Done / passed | Done, Test passed, Ready, Mounted, Saved, pass, done | ok | ✓ |
| Attention | Warning, warn, Paused, Unfinished (can resume), Getting full, Rolled back, Needs VM settings | warn | ▲ |
| Failed / destructive | Failed, error, fail, Not mounted, Problem, Certificate changed, Almost full | danger | ✕ |
| Waiting / neutral | Queued, pending, Not checked, Not integrated, idle, Cancelled | muted on card-2 | ○ |
| Skipped | skipped, "Not for imported files" | muted, dashed border | – |

Job statuses: Queued, Running, Syncing (a warm job between syncs, since 0.10.0), Done, Failed, Cancelled. Step statuses: pending, running, done, skipped, failed, warning. Log levels: info, warn, error. Keep these exact words.

---

## 7. Motif: the step strip

Ten segments in a row, one per job step, in the order of the brief: Preflight, Precheck VirtIO, Shut down source, Download (named Attach disk, Prepare stream or Read mount), Convert, Upload image, Provision, HVM host (named Write data disks or SATA + e1000 when it applies), VME agent, Clean up.

| Segment state | Look |
|---|---|
| done | solid `--ok` |
| running with % | `--accent` border, fill width = % |
| running without % | `--accent` striped fill, legend says "No % for this step" |
| failed | solid `--danger` with a white "!" |
| warning | solid `--warn` |
| skipped | dashed `--control` border, empty |
| pending | `--control` border, empty |

Under the strip, a legend line: left "Step 5 of 10 · Convert 42% · 61 MB/s", right the time left or the reason. Each segment has a `title` and screen-reader text "Convert, running, 42 percent".

Sizes: 22px tall in cards and job detail, 10px in the job list, 18px on phones. Use the same strip on Overview, Jobs list, Jobs detail and the failed-job card.

---

## 8. Shell and navigation

**Desktop (over 900px):** rail 232px on `--canvas`, main panel `--panel` with 20px radius, 12px gap to the window edge.

**Rail, top to bottom:** wordmark and version · nav groups · footer (signed-in user as initials, Guide button, credit line).

**Nav groups and order**

| Group | Pages |
|---|---|
| Migrate | Overview, New migration, Jobs |
| Get ready | Toolkit, Import files, Connections |
| Appliance | Storage, Worker, System |

- Current page: panel-white row, weight 600, small blue square before the label. The marker is shape plus weight, not colour alone.
- Count badges: red for "needs action" (Overview: failed jobs, Connections: failing tests), neutral for open jobs on Jobs. Hide when zero.
- **Phone (900px and under):** top bar with wordmark and a "Menu" button. Menu opens the rail as a left sheet (dialog), Escape closes it, choosing a page closes it, focus returns to the Menu button.

**Page head (every page):** optional meta line (13px muted, for time, worker, step), headline, optional lede (max 64ch), primary action on the right. One headline per page.

**Disconnected banner:** amber banner at the top of the panel on every page: "Connection to the worker lost at 10:43:20. Showing the last state. Reconnecting in 5 s." with "Reconnect now". The page keeps its last data.

---

## 9. Pages

Panels and fields come from the brief. Layout below is the design.

### 9.1 Overview (new, home)
1. Head: meta "Wed 23 Dec · 10:43 · worker nodelift-wk01". Headline in two lines: what needs the user ("1 job needs you.") then the rest in muted. Primary "Start a migration".
2. Summary row: four columns divided by thin lines: Needs action, Running, Queued, Done today. Each: label, big number, a status chip with the most useful fact (failed step, current %, next up, IP ready), and the VM names under it. Counts come from real job data.
3. Failed-job card (one per failed job, newest first), `--danger-tint`: chip "Failed" + step + time, VM name, plain reason, step strip, facts (converted files, source VM, instance in VME). Right side: choices as white rows, each with the action name, what it does, and its button. Resume is primary when converted files exist. Power on source VM asks with a tick. Retry says if it creates a second instance. Footer: "Open job and log" and "Delete job".
4. Two columns: Running jobs (card per job with strip, warnings as amber chip plus text) and a side column with Queued and Done today (copyable instance name and IP).
5. Blue panel "Before the next batch": connection checks (HVM hosts show the four checks as mini chips) and worker space (work folder meter, job slots). A chip in the corner sums up failing checks.
- Empty: "No jobs yet" with the two connections needed and links to Connections and Import files.

### 9.2 New migration
- Stepper: four equal columns, a 4px top bar each: blue for current, green for done, line colour for later. Label "Step 1" plus the step name. Steps can be clicked back, and forward only through validation.
- Two columns: form on the left, sticky blue "This batch" summary on the right (source, VMs, target, read method, what happens to the source VM, run mode chip, jobs to create as a big number). It updates on every change.
- Source: radio cards. A source that cannot be used is shown dashed and disabled with the reason ("its certificate changed. Trust the new one in Connections first."). VM table with search, checkbox, name (truncate with title for 80-char names), power chip, OS, vCPU, RAM, disks. VMs already in a job are disabled with a chip saying why.
- VME target: cloud, group, plan; vCPU and RAM as radio cards (match source / set for all); network mapping table, one row per source network. An unmapped network blocks Next with an inline error.
- Transfer: for a vCenter or ESXi source, "Migration type" first as radio cards (Cold, Warm) with "Sync every" under Warm (0.10.0). Warm disables Stream and Export with the reason.
- Transfer: read methods as radio cards, each saying if it is available and why not. Work location as radio cards with free space.
- Review and run: the four stages as numbered rows (navy circle numbers): precheck with guest accounts, source shutdown choice with consequence, disk and drivers, instance names (editable). Run mode: Dry run / Real run. The primary button names the result: "Start dry run (2 jobs)" or "Start 2 jobs". Real run opens a dialog listing the VMs that will be shut down, with a tick to confirm.
- Imported files: precheck and shutdown show "Not for imported files", transfer says the file is read in place.

### 9.3 Jobs
- Filter tabs with counts (All, Running, Failed, Queued, Done; Syncing and Cancelled when any). Failed count is red. Search by VM name.
- Split: job list (cards with name, chip, mini strip, one status line) on the left, detail on the right. Under 1100px the detail goes below and selecting a job scrolls to it.
- Detail: chip, run mode, created time, VM name, size line, actions for the status (Running: Cancel job; Failed: Resume, Power on source VM, Retry, Delete; Queued: Remove from queue; Done: Delete). Failed shows a red banner with the reason and what Resume and Retry do. Done shows three copy boxes: instance name, IP, instance ID.
- Warm job (0.10.0): a blue panel above the strip holds the next decision: last copy, next sync, number of copies (three white boxes), the last sync error as an amber notice, "Cut over now" (primary, opens a dialog with the four steps and a tick) and "Sync now", then the copies as a table (time, copy, data, took). After the cutover the panel keeps the table. Cancel between syncs asks first and says the source keeps running.
- Then the strip, facts grid (source, target, transfer, started, instance, IPs), steps as a vertical timeline (dot, name, detail line, chip), and the log.
- Log: mono, time / level / message columns, warn and error rows tinted, level toggles (info, warn, error) as pressed buttons, "Copy log". Must stay fast with thousands of lines (render only what is visible, follow the end while running).

### 9.4 Toolkit
- Blue panel "Precheck by address": address, guest account, Run. Result list: each finding is a white row with a status chip (Pass, Warn, Fail, Not integrated), the check name, detail, and a fix button when one is offered. Fixes always ask first and say what changes in the guest.
- "Other checks and fixes": one card per tool from the brief (Multi-disk check, Older Linux, VME agents, SLES 11 convert). Each opens a small dialog for the address.
- Runs table: time, tool, target (mono), result chip.

### 9.5 Import files
- Two columns: Upload (dashed drop zone with "Choose a file", then a card listing uploads with meter, bytes of total, speed, status chip and Pause / Continue) and Shares (list with protocol, source path and mount path in mono, Mounted / Not mounted with the reason, "Add share").
- Library table: file, kind, where, size, what was read from the OVF, status, action. A lone VMDK gets "Set VM settings" (OS, firmware, vCPU, RAM). Details dialog shows SHA-256 in mono.

### 9.6 Connections
- A changed certificate shows a red card above the sources table: what it means, pinned and offered fingerprints in mono, "Trust new certificate" (dialog with a tick: "I compared this fingerprint with the host console").
- VMware sources table: name, kind, user, pinned certificate, last test chip, Test.
- Two columns: VME Manager card (host, user, certificate, clouds and networks found, Test) and Guest accounts list (name, OS, user, Saved).
- HVM hosts: one card each with host key and the four checks as chips; a failing host card is red-tinted and says how to fix it.
- End of the project: red outlined zone at the bottom; the dialog lists what is removed and needs the word "remove" typed.

### 9.7 Storage
- Source datastores table with a used meter per row: green under 70%, amber 70 to 89%, red 90% and over, always with the % and a chip ("Room to spare", "Getting full", "Almost full").
- Two columns: Work folder (path, free, meter, what uses the space per job) and Temporary vdisk (state, size, datastore, Attach with a confirm).
- Migration leftovers: checkbox table, "Clean up selected" disabled until something is selected; the dialog lists the items and warns when one is needed for Resume.

### 9.8 Worker
- Two columns: Seen from sources (list) and Tool readiness (grid of checks with chips).
- Disks attached to the worker table; disks left by a failed job get an amber chip and Detach (confirm).
- Two columns: Job limits form (number inputs with their range under them, inline validation, "Save limits", saved message) and Precheck kit and Windows drivers (versions with chips, "Replace with a file").

### 9.9 System
- Two columns: Update (dashed zone "Choose bundle"; after a bundle is chosen: version, size, build date, signing key, "Signature valid" chip, changes, a banner about running jobs and the restart, "Install") and This version (big version number, build and install dates, signing key).
- Install shows progress with the update statuses (idle, starting, running, done, failed, rolled-back). During the restart the Disconnected banner shows.
- Updates on this machine table (date, from, to, result chip, note), Earlier versions (Restore with a confirm), Web address and certificate (copy address, replace certificate), Settings file (mono block without secrets, "Copy settings").

### 9.10 Guide (dialog)
- 860px wide: section list on the left (on phones a horizontal row), reading text on the right, 16px Switzer at 1.65, max 62ch. Eight sections. A "?" next to a setting opens the Guide at its section.

---

## 10. States per screen

Follow the brief's "Required states" table. Design rules:

| State | Pattern |
|---|---|
| Empty | `state-box` on `--card`: title saying why it is empty, one sentence, the one action that fills it |
| Loading | A text line naming what is being read ("Reading VMs from vcenter01.lab.local...") plus a few quiet skeleton blocks. Never a spinner alone |
| Error | `state-box` on `--danger-tint` with `role="alert"`: what happened in plain words, what to do, "Try again" |
| Running | Chip, step, %, and the line "Jobs keep running on the worker. You can close this page and come back." |
| Done | Copy boxes for the values the user needs next |
| Failed | Failed card or banner: step, reason, each action with its consequence |
| Needs confirmation | Dialog: title as a question naming the target, list of what changes, tick or typed word for risky actions, the confirm button names the action |
| Disconnected | Amber banner, last data kept, countdown and "Reconnect now" |
| Not available here | Option shown disabled and dashed, with the reason in place |

Long content: names up to 80 characters truncate with a tooltip in lists and wrap in headings; logs of thousands of lines; 50 jobs in the list; 20 VMs selected in the wizard (the summary lists them, scrolls past 8).

---

## 11. Components

Class names below are from the reference build. Keep the names so the CSS can be reused.

- **Buttons** `.btn`: 44px, radius 10, 1px `--control` border on `--panel`. `.primary` accent fill. `.danger` red fill for destructive confirms only. `.small` 36px for rows and cards. Hover: card background (or brightness for primary). Press: 1px down. Disabled: 45% opacity and `not-allowed` cursor. `.btn-text` for low-weight actions (Delete job, Guide), `.btn-text.danger` in red.
- **Chip** `.chip.{running|done|warn|failed|queued|skipped|plain}`: 12px 600, radius 6, tint background, glyph from section 6, label always.
- **Count badge** `.count.{danger|plain}`: pill, 12px 600.
- **Summary row** `.kpis` > `.kpi`: label, `.kpi-num` (number + chip), `.kpi-sub`. Four columns, two under 1100px.
- **Card** `.card` (`.white`, `.danger`, `.warn`), **Blue panel** `.blue-panel` with `.blue-head` (title, sentence, chip on the right). Cards inside a blue panel are white.
- **Failed-job card** `.action-card` with `.choices` > `.choice` rows.
- **Step strip** `.strip` + `.strip-legend` (section 7). **Timeline** `.timeline` with `.dot.{done|running|failed|warning|skipped}`.
- **Tables** `.table-wrap` > `table`: header 13px muted, rows 12px padding, hover `--card-2`, numbers right-aligned and no-wrap. Under 720px tables with class `.stack` turn each row into label / value lines (`data-l` holds the label).
- **Meter** `.meter` (`.warn`, `.danger`, `.run`): 10px, radius 4, number always printed next to it.
- **Tabs** `.tab` with `aria-selected`, underline in ink, count badge.
- **Radio cards** `.option`: selected = accent border on accent tint; disabled = dashed on card with the reason as the small text.
- **Stepper** `.stepper`, **Wizard** `.wizard` (form + 320px sticky summary).
- **Forms** `.field` with visible label, `.input` 44px (16px font on phones), help text under, `.err` in red under the field and `aria-invalid` on the input.
- **Log** `.log` > `.log-line.{info|warn|error}` and `.toggle` buttons with `aria-pressed`.
- **Drop zone** `.dropzone` (dashed `--control`, accent tint while dragging) with a real file input.
- **Copy button** `.copy`: says "Copied" for 1.6 s; if the clipboard is refused it says "Select and copy".
- **Dialog** native `<dialog>` with `showModal()`, closes on Escape, scrim `--scrim`. Consent box `.consent` on `--warn-tint`.
- **Danger zone** `.danger-zone`: 1.5px red outline, red title.
- **Banner** `.banner` (amber default, `.info` blue, `.ok` green).

---

## 12. Accessibility and behaviour

- Text 4.5:1, large text and controls 3:1, both themes.
- Visible focus ring: 2px `--focus` outline, 2px offset, on every focusable element. Never remove it.
- Everything works by keyboard in visual order. Dialogs trap focus and close with Escape; focus returns to the button that opened them.
- Native elements: `<a href>` for navigation, `<button>` for actions, `<label>` for every field. Icon-only buttons need `aria-label`.
- `cursor: pointer` on enabled controls, `not-allowed` on disabled ones.
- Status never by colour alone (label plus glyph). Step segments and log rows carry screen-reader text.
- Works at 200% zoom and at 390px with no horizontal page scroll. Breakpoints: 560, 720, 900, 1100.
- `lang="en"`, one `h1` per page, no skipped heading levels, landmarks (`nav`, `main`).
- Motion off under `prefers-reduced-motion`.
- No CDN, web fonts from the bundle only, no remote images.

---

## 13. Acceptance per screen

A screen is done when:
- [ ] Its task from the brief's "User tasks" table can be done without the Guide.
- [ ] It uses only tokens from section 4 and components from section 11.
- [ ] Every state from section 10 it can reach is built and reachable.
- [ ] Every status has a label and glyph; a grey-scale print still reads.
- [ ] Risky actions say their consequence before the click and ask with a tick or typed word.
- [ ] It fits the longest sample data (80-char VM name, failed job, 50 jobs, thousands of log lines).
- [ ] It works at 1366 x 768 and 390 px, light and dark, by keyboard only.
- [ ] Product name, version and "Tool idea by hfzhakim" are present.
- [ ] No new dependency was added without agreement.

---

## 14. Do not

- Gradients, glow, glassmorphism, drop shadows, background grids or patterns.
- Purple, lime or any colour outside section 4.
- Sparkle, robot, magic or "AI" icons; emoji in UI text; decorative arrows on buttons.
- Uppercase labels with wide tracking; serif in the app UI.
- Identical card grids used as decoration; charts that answer no question; invented numbers, deltas or testimonials.
- Avatars or photos of people (use initials).
- Colour as the only signal; removing the focus ring; spinners without text.
