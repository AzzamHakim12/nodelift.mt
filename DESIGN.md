# DESIGN.md: Nodelift Migration Tools

Direction from the owner (Azzam, 22 Oct 2026): keep the operations-console structure (sidebar, wizard,
tables, logs), and move the look toward a calm paper-and-ink feel: warm surfaces, near-black ink text,
hairlines instead of boxes and shadows, and a single accent. Inspired by editorial paper-and-ink
systems, not a copy of any brand: no third-party names, logos, proprietary fonts or brand colors
(in particular no Anthropic Serif/Sans, no clay-orange accent).

## Identity

- Product name: **Nodelift Migration Tools**. Text only, no logo or app icon.
- Credit line: "Tool idea by hfzhakim", shown in the sidebar footer and in About.
- Audience: infrastructure engineers moving VMs from VMware to KVM/HVM during maintenance windows.
- Personality: calm, precise, explicit about risk. Every state says what happened and what to do next.
- Language: English.

## Dials

`Dial: ENERGY 1 / RHYTHM 2 / MOTION 1`

## Palette

| Token | Light | Dark | Use |
|---|---|---|---|
| canvas | #F5F3ED | #141311 | page background (warm paper) |
| surface | #FDFCF9 | #1C1B18 | panels, tables, dialogs |
| surface-2 | #F0EDE5 | #24221F | table heads, log background, tags |
| rail | #1B1A17 | #0E0D0C | sidebar: the one inverted ink field |
| ink | #1B1A17 | #ECE8DF | text, primary button fill (light) |
| muted | #5C584F | #A9A498 | secondary text |
| line | #DCD8CD | #35332E | 1px hairlines |
| control | #8C877B | #716D63 | input and checkbox borders |
| accent | #1E5E69 | #86C5CF | current step, progress, links, focus |

Primary buttons are ink on paper (light) and paper on ink (dark), not the accent. The accent is kept for
"where you are" signals. Status colors (ok #2F6B3F, warn #875400, danger #A8321F and their dark
counterparts) are functional and always paired with a text label. All text pairs are at least 5.5:1.

## Typography

- **Source Serif 4** (SIL OFL 1.1): page titles, dialog titles and the help guide body. Serif means
  "read this".
- **IBM Plex Sans** (OFL): all UI text, labels, buttons, tables. Sans means "scan or act on this".
- **IBM Plex Mono** (OFL): host names, paths, IDs and logs.

All three are self-hosted so a worker without internet access renders the same.

## Shape and depth

Radius 6px on panels and dialogs, 4px on controls. No shadows except on dialogs. Structure comes from
hairlines and the surface/surface-2 tone step.

## Motif

The job pipeline strip: one segment per migration step, filled by status. Used in the wizard stepper,
the job list, the job detail, and the numbered stages of the review step.

## Components added in 0.5.0

- **Wordmark**: product name in Source Serif 4, version under it in Plex Mono. Shown in the rail, the mobile top
  bar and the sign-in card, so the running version is always visible.
- **Guide**: one dialog with eight sections (pipeline, reading the disk, work location, compression, which method
  when, Windows drivers, worker sizing, About). The body is set in the serif because it is reading material.
  Opened from "Guide" in the rail or mobile bar, and from a 24px "?" next to the setting it explains. On phones the
  section list becomes a select so every section stays reachable.
- **Credit**: "Tool idea by hfzhakim" in serif italic, rail footer and sign-in card.

## Components added in 0.6.0

- **Toolkit page**: tabs (underline in the accent, arrow keys move between them) over a form panel on the left and the run
  on the right. A run shows its counts, findings as status tags, the fixes the kit offers as checkboxes, and the full output.
  Fixes always go through a confirmation dialog.
- **HVM hosts** on Connections: the test result is a check list (sign-in, virsh, qemu-img, port forwarding), and the pinned
  host key is shown in mono.
- The job pipeline gains one segment, "Write data disks", "SATA + e1000" or both, skipped for single-disk VMs.

## Components added in 0.6.1 and 0.6.2

- **Instance names** (Review and run, stage 4): prefix and suffix side by side, then a table per VM (VMware name, an input
  whose placeholder is the cleaned name, the final name in mono). A wrong character turns the input border and the final cell
  to the bad colour with the reason as text, never colour alone. Below 560px each row becomes a small card.
- **Toolkit, Older Linux**: the third tab, the same form and run layout as the multi-disk check (one form component for both),
  Linux only, so the guest OS switch is hidden.

## Components added in 0.7.0

- **Kit and driver versions** (Worker page): upload row (file, optional version name, Upload), then two version lists side by
  side, kit and Windows drivers. Each version is a bordered row; the one in use carries the accent border and background plus
  an "In use" tag, so the state reads without colour too. Actions sit at the row's end: "Use this version", and "Remove" as a
  quiet button behind a confirmation. Below 760px the lists stack and actions move under the text.
- **Files in use**: a table that names what each file does and where it runs, not the file name, plus the version it comes from.
- **Toolkit run removal**: a quiet "Remove" beside each finished run (44px tall, labelled with the run for screen readers),
  and "Remove N finished" in the list header with a confirmation. Running runs have no remove button.

## Components added in 0.9.1

- **System page** (last item in the rail, it is maintenance, not daily work): "This version" facts, the Update panel, the
  update history table and the earlier versions table. Design read: an admin screen used a few times a year; the one decision
  is "install this bundle or not", so the focal point is the verified bundle: its version in the serif (release-note voice),
  one muted line with what is running now, size, build date and signing key, then the changelog lines as a list.
- **Update progress** reuses the pipeline strip motif: one segment per update step, the current one in the accent. While the
  service restarts the page keeps the last state and says it reconnects by itself.
- **Password confirm dialog**: risky actions (install, restore, remove saved credentials) ask for the admin password again,
  with the lock rule in the field hint. The main button stays disabled until something is typed.

## Appliance console (0.8.0)

The console on the appliance VM screen (tty1), built with urwid in the Linux text console.

- Design read: an appliance console for engineers in a server room, paper-and-ink in its ink form. Dial ENERGY 1 / RHYTHM 1 /
  MOTION 1; the only motion is the network revert countdown, which exists to tell time.
- Colours: the 16 console colour slots are loaded with the DESIGN.md tokens at start (ESC ] P), so the console shows the same
  canvas, ink, muted, accent and status colours as the web app. Ink (dark) is the default, paper (light) is a setting.
  Backgrounds use slots 0-7 only (VGA text mode limit). Contrast: text pairs 5.7:1 to 15.7:1 in both themes; the pending
  segment of the pipeline strip (control on canvas, 3.2:1) is a graphic, always next to the step name.
- Type: the console font is the kernel's bitmap font, so hierarchy comes from bold ink for titles and keys, muted labels in a
  fixed 18-column label column, and blank lines. No uppercase tracking.
- Structure: wordmark and host on one line, a hairline, the screen, a hairline, key hints and the credit line. Settings use a
  menu on the left, a hairline, and a description with current values on the right (the way an appliance console does),
  in Nodelift colours, not the ESXi yellow and grey, so the two are never mistaken for each other.
- Focal point per screen: the web address on the home screen (accent), the focused item everywhere else (accent background).
- Motif: the job pipeline strip, one block per step, for migrations running right now.
- Dialogs: thin line box with the title in the border, no shadow. Buttons are ink on surface-2; the focused one is canvas on
  accent. Arriving on a row of buttons always focuses the first (main) action.
- Status words (OK, WARN, FAIL, running, not synced) carry the meaning in text; colour only repeats it.
