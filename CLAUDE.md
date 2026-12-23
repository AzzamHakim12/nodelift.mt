# Working on Nodelift Migration Tools

Read this first in every new session. Then read `docs/ROADMAP.md` (what is next),
`docs/DECISIONS.md` (why things are the way they are) and the latest entries of `docs/HISTORY.md`
(what was asked and decided) before proposing changes.

**Keep the docs current.** At the end of every session or batch, or when Azzam says "update
history": add a short entry to `docs/HISTORY.md` (questions, lab findings, decisions), update
`docs/ROADMAP.md` and `docs/DECISIONS.md` where something changed, and commit them with the work.
Never put credentials, passwords or customer data in these files.

## The owner and how he works

- Owner: Azzam (Hafizulhaq Azzamul Hakim), HPE infrastructure engineer. Credit line in the app and
  docs: "Tool idea by hfzhakim". Keep it.
- He writes in casual Indonesian. Answer in Indonesian. Code, UI text, logs and docs stay in English.
- **Ask before executing.** Standing rule: never change code, build, package or push without his
  explicit go-ahead. Propose first (what, why, which files), then wait.
- A message that starts with **"ask"** or **"just ask"** wants an explanation only. Do not edit
  anything, even if the message also describes a change.
- No em dashes anywhere (UI, docs, replies). Use a colon, a comma or two sentences.
- antislop: mode **during** (session override he set). Load the antislop core plus the ui,
  copywriting and human skills for UI work, and end UI work with the Delivery Gate report.
- Windows steps for Azzam always come as one `.ps1` file run with a single
  `powershell -ExecutionPolicy Bypass -File ...` line, never as a block to paste (pasted blocks arrived out of order).
  The script waits for downloads, checks hashes, stops on any mismatch and asks y/n before deleting files or creating
  a release.
- Weekly usage limits are tight. Work in batches (see ROADMAP), finish each batch with a usable
  package, and keep replies short.

## Naming

- Product name: **Nodelift Migration Tools** (short: Nodelift, NMT). Internal names stay
  `vme-migrator`: package name, service name, `/opt/vme-migrator`, `/var/lib/vme-migrator`, env vars.
- Instance names: letters, digits and `-` only (see `server/src/naming.ts`, shared with web).

## Layout

```
server/          Node 22, Express, TypeScript, socket.io, ssh2 (see README "Code layout")
web/             React + Vite, styles in web/src/styles.css, follows DESIGN.md
precheck-kit/    guest scripts (bash 3.2 safe for old Linux), Windows PowerShell precheck
appliance/       OVA build (debootstrap Ubuntu 24.04) and the urwid console (DESIGN.md colours)
deploy/          systemd unit and env example
install.sh       installer and upgrader (--appliance for the OVA build)
DESIGN.md        design rules (version 2): brand blue, status colours, Switzer + IBM Plex Mono
```

`precheck-kit/virtio-win-guest-tools.exe` (about 30 MB) is **not in git**. It is attached to the
GitHub release of each version (Azzam uploads it). Before building a package, ask him for it or
for the previous `vme-migrator-<version>.tar.gz`, and put it in `precheck-kit/`.
VDDK is never shipped (licence).

## Build, run, test

```bash
npm ci
npm run build                  # web then server
npm run mock                   # demo mode with simulated vCenter, VME and HVM (VMM_MOCK=1)
npm run typecheck -w server
# console preview without an appliance (needs python3-urwid):
PYTHONPATH=appliance/rootfs/usr/lib/nodelift/console python3 -m nodelift_console --demo [--fresh]
bash -n precheck-kit/*.sh      # and keep the legacy script bash 3.2 compatible
```

`npm test` runs the regression tests in `server/test/` (node:test, against the built server); add one with
each bug fix. Beyond that, test in mock mode through the API and the UI, and say plainly what could only be tested
with mocks. Anything that talks to a real vCenter, VME or HVM host needs Azzam's lab.

## Release

1. Bump the version in `package.json`, `server/package.json`, `web/package.json` and the README
   top line, add a `CHANGELOG.md` entry, update `docs/ROADMAP.md`.
2. Build and test as above.
2a. A change that touches connections to real hosts (vCenter, ESXi, VME, HVM, SSH, WinRM) ships first as a release
   candidate `.nlu`, built as plain `x.y.z` (the update compare ignores `-rcN`; see DECISIONS 0.9.12). Azzam installs it on the lab worker, runs Test in Connections and one job, and only
   after his OK is the version pushed, released and the appliance images built. Session tests alone are not enough
   for these changes (0.9.10 broke every pinned connection after the first one; the tests never connected twice).
3. Commit, then package with `scripts/package.sh` (git HEAD plus
   `precheck-kit/virtio-win-guest-tools.exe` plus a MANIFEST, into `dist-package/vme-migrator-<version>.tar.gz`).
   Send it to Azzam.
   Also build the update bundle: `scripts/build-update.sh` (unsigned, from git HEAD). Azzam signs it on his machine
   with `node scripts/sign-update.mjs <file.nlu> <his>.key`; the private key never comes into a session.
4. Commit and push to `main` (only after he agrees). Claude sessions cannot push tags or create
   GitHub releases (refused by the session's GitHub access); Azzam creates the tag and release on
   GitHub and attaches the package.
