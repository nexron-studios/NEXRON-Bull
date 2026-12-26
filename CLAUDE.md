# Bull (repo NEXRON-Bull, folder nexron-bull)

Desktop app (Tauri 2 + Vue 3) that shows Claude Code sessions as a chat in tabs,
on this machine and later on other machines over SSH. Claude runs headless
(`claude -p` with stream-json); the Rust crate `agentd/` starts and drives it.

Plan and decisions: Obsidian vault, `Projects/NEXRON/Chat/NEXRON Chat.md` and
`Projects/NEXRON/Chat/NEXRON Chat Plan.md`.

## Start

- `npm run app:dev`: Tauri window, Vite on port **1460** (HMR 1461, `strictPort`).
- `npm test` (Vitest), `npm run test:rust` (agentd with the fake Claude),
  `npm run test:bridge` (phone bridge, after `npm ci` in `bridge/`), `npm run build`,
  `npm run format:check`.
- `npm run test:e2e`: marking an image (`e2e/markup.spec.ts`) and the layout test
  (`e2e/layout.spec.ts`) at 360, 390, 768, 1280 and 1800 px,
  Chromium and WebKit. It serves `dist/`, so run `npm run build` first (once per machine:
  `npx playwright install chromium webkit`). A browser tab shows only the token screen without the
  bridge, so `e2e/fixtures/fakeBridge.ts` stands in for it with the answers in
  `agentdAnswers.ts`; a screen that needs a new agentd op gets its answer there.
- Every change goes to `main` through a PR: `.github/workflows/ci.yml` runs the checks above, the
  layout test and the design gate (`.github/design-gate.mjs`; its page scan sees only the token
  screen, the other screens it checks from source; ignores with their reason in
  `.impeccable/config.json`). Merge only when it is green.
- `npm run app:build`: on macOS it then unregisters every Bull copy outside an Applications
  folder from LaunchServices (`scripts/forget-stale-bundles.mjs`). The DMG step leaves its
  temporary mount registered, so macOS could resolve Bull's bundle id to a vanished copy.

## Layout

- `agentd/`: library + binary with three modes: `serve` (background server that owns
  Claude), `connect` (relays stdin/stdout to it, starting it if needed) and `stdio` (one
  client on stdin/stdout; the integration tests use it).
- `src-tauri/`: Tauri shell. `agentd_request(line, machine)` goes to `agentd connect`: a
  local child process for this machine (`machine` empty), `ssh -T` for a machine from Bull's own
  list in `%USERPROFILE%\.nexron-chat\machines.json` (`src-tauri/src/machines.rs`, window event
  `agentd`). The first `list_machines` adopts the `~/.ssh/config` hosts that answer as Bull
  machines; after that `~/.ssh/config` only feeds the suggestions of the setup assistant
  (`src-tauri/src/machine_setup.rs`: `test_machine`, `install_agentd`). `build.rs` builds agentd
  (release) into `src-tauri/binaries/` as the sidecar (`bundle.externalBin`); tauri-build puts it next to the app exe.
- `src/`: Vue frontend.
- `bridge/`: the phone bridge (TypeScript on Node 22.6+, `node:test`, own `package.json`). A
  browser has no Tauri: `src/api/services/agentd.service.ts` picks its transport once
  (`tauriTransport` or the WebSocket in `bridge.service.ts`, same lines and connection ids;
  `bridge/src/protocol.ts` is shared as `@bridge/protocol`). What only the app window can do
  asks `isDesktopApp()` in `src/lib/platform.ts`. The bridge
  checks `Origin` and a device token (first message), runs one `agentd connect` per device and
  machine and kills it when the socket goes. Other machines are `BULL_BRIDGE_MACHINES` (ssh
  aliases, `alias:os` to name the system; `*` adds all of `machines.json` and follows it while
  running, `bridge/src/machines.ts`); without an os it takes the one in `machines.json`
  (by ssh host without a port, then by name; read at each connection), else Windows, and sends that system's line from `machine_os.rs`. Apps ask `tabs` (`running` only from an older agentd); the
  browser opens the tabs other apps started on every machine; the app window does too, for
  every machine in its list (`src/composables/useRemoteChats.ts`, attaching in `src/stores/chatAttach.ts`). Removing a
  tab in any app removes it everywhere: `close` (sent once the undo toast is gone) stops its Claude,
  agentd sends `closed` to every app, never starts that tab again and lists the last 200 removed in
  `tabs` (in memory) for an app that was away. Terminal, login and the machine
  settings are desktop only (`offeredSettingsSectionsOf`, `terminal.desktop_only`).

## This machine and other machines

Claude outlives the app on every machine: `agentd serve` runs in the background (localhost
port 14620, token in `%USERPROFILE%\.nexron-chat\agentd-14620.token`), and the app reattaches
to running tabs on start and after a dropped connection. `connect` starts the server from its
own exe; on Windows through WMI, because Windows' OpenSSH ends every process the SSH session
started; on macOS and Linux in its own session (`setsid`). There the server first asks the
user's login shell for its PATH (`agentd/src/login_path.rs`), since neither `ssh -T` nor an app
opened from the Finder has it and `claude` would not be found. The server exits about 30 s after
the last tab there stopped and no app is connected; a bridge with push keeps one `connect` open on
every machine it knows, so there it stays up.

On this machine the app copies its sidecar to `%USERPROFILE%\.nexron-chat\agentd.exe`
(Mac: `~/.nexron-chat/agentd`) when it differs and starts `connect` from there
(`src-tauri/src/local_agentd.rs`), so a rebuild or an app update never hits the exe a running
server locks. While an older server still runs, the copy fails and the app keeps using it
(warning on stderr). The window swaps it by itself (`useAgentdRestart`, `local_restart.rs`): as
soon as no chat here works (3 s without a turn, question, background task, move or waiting
prompt), no `!` command, worktree or session change runs, no self-paced loop waits for its next
round and no other app has a chat on the server, it stops the idle chats' Claude, puts the new
agentd in place (Windows: the running exe moves aside to `agentd.old.exe`, since a running exe can
be renamed but not replaced), then kills the process on the server port. Whatever connects next
starts the new server, and the stopped chats resume there at once, which restores their scheduled
tasks; prompts and changes sent meanwhile wait and go out then (`chat.suspend`/`wake`,
`agentdService.holdLocalChanges`). If something holds it up, it tries again after 15 s, and after
a failed swap at growing intervals. A chat the phone steers over Remote Control is swapped like any
other (Jonas, 26.12.2026; it used to hold every update back): its new Claude joins claude.ai again
(`remoteControl.restore`), which the Claude app lists as a new session.

Claude itself runs from a copy as well (`agentd/src/claude_copy.rs`, Windows only): one per
version in `%USERPROFILE%\.nexron-chat\claude\<version>\`, so tabs never lock the installed
`claude.exe` and Claude Code updates keep working while Bull runs. A tab keeps its version until
it restarts; each start removes older copies no tab runs anymore. Tabs from a copy run with
`DISABLE_AUTOUPDATER=1`: the install updates from the terminal, never from a copy.
`AGENTD_CLAUDE` is used as it is, without a copy.

Other machines run Windows, macOS or Linux. The first ssh call of every check is `uname -sm`
(cmd and PowerShell fail it); `machines.json` keeps the result as `os` (`windows`, `macos`,
`linux`; missing counts as Windows), and `src-tauri/src/machine_os.rs` holds the line each
system gets: `cmd /d /c .nexron-chat\agentd.exe connect` on Windows, because the PowerShell
login shell passes only the first stdin line to a script; `sh -c '"$HOME/.nexron-chat/agentd"
connect'` elsewhere, whatever the login shell is.

On another machine, after changing `agentd/`, install it again: Settings › Machines › Check ›
"Install agentd again". It refuses while chats run there, stops the idle agentd, keeps the old
one as `agentd.old.exe` / `agentd.old` and checks `hello` afterwards. A Windows app copies its own
sidecar to a Windows machine; every other pairing has the machine download `agentd-<target>`
from the GitHub release of the app's own version (`curl` to a temporary name, then renamed), so
a Mac or Linux machine needs a released version. `powershell -File scripts/deploy-agentd.ps1
<host>` does the same from a fresh build (Windows) or from the file given as `-Binary` (macOS,
Linux; the app installs the release). It lands in `%USERPROFILE%\.nexron-chat\agentd.exe` or `~/.nexron-chat/agentd`.

## Staying awake and shutting down

macOS and Windows (`agentd/src/power.rs`, header button `PowerMenu`; each system's calls in
`agentd/src/power/`). agentd holds `caffeinate -i` (Windows: `SetThreadExecutionState`) while
any Claude on this computer works, in Bull or in a terminal (Claude's own `sessions/<pid>.json`; its background agents by their transcripts), and
lets go once all are finished or wait for the user. A terminal session only counts while agentd
runs: it exits with Bull closed, no chat left and nothing working. "Shut down when everything is finished" is
armed once and kept in memory only: after a quiet minute a system dialog counts down 60 seconds,
then System Events shuts down. Windows sends the dialog to the user's session
(`WTSSendMessageW`), because an agentd started over SSH runs in session 0 where nobody sees a
window, then runs `shutdown /s /t 0` without force. On a Mac, arming asks System Events for something harmless first, so the
Automation prompt comes while the user is there; it needs the usage text in `Info.plist` and the
entitlement. **Tests set `AGENTD_OSASCRIPT` (Windows: `AGENTD_SHUTDOWN`) to a
stand-in**, or they would shut down the computer.

## Dropping files

The window takes drops natively (`dragDropEnabled` is on, Tauri's default), so a dropped file
arrives with its path (`useFileDrop`, `useDroppedPaths`, `src-tauri/src/dropped_files.rs`): images
are read by path and attached, every other file lands in the prompt as its path, and for a chat on
an SSH machine it is first copied to `~/.nexron-chat/dropped/<id>/` there. The price on Windows:
WebView2 gets no HTML5 drag and drop any more, so text dragged into the composer does not drop.
The sortable lists are unaffected, they run SortableJS in fallback mode (`useDragOptions`). A
browser (phone, PWA) still uses HTML5 drops and gets file contents only, so there only images go in.

## Releases

`.github/workflows/release-windows.yml` runs on every pushed tag `v*` (or by hand with a tag): it
builds the Windows installer `NEXRON-Bull_<v>_x64-setup.exe` and its `.sig` and attaches them to
that tag's release, so a release needs no Windows PC. `npm run release:windows` (`-- --dry-run`
only lists) builds and attaches the same files from a Windows PC, but only for a tag the workflow
did not build: it is outside the workflows' lock, and two builds uploading at once can leave an
installer next to the other build's signature. `npm run app:build` alone builds without uploading.
`.github/workflows/release-unix.yml` runs on every pushed tag `v*` (or by hand with a tag): it
builds the universal macOS `.dmg` (ad-hoc signed, not notarised), the signed updater tarball
`NEXRON-Bull_<v>_universal.app.tar.gz` and `agentd-<target>` for Linux
(musl, x86_64 and aarch64), macOS and Windows, and attaches them to that tag's release, drafting
one if there is none. The tag must equal the version in `tauri.conf.json`. It runs `tauri build`
itself, not `app:build`: the LaunchServices clean-up is for a Mac that keeps its build, and a
runner is thrown away afterwards.
Unix machines download `agentd-<target>` of their app's version, so only tags from after the
macOS/Linux support build a usable one, and Mac/Linux installs fail until that release exists
and is **published**: GitHub serves no files of a draft under `releases/download/<tag>/`, so the
workflow's draft 404s for every machine until it is published.

App updates: installed copies read `latest.json` from the newest **published** release
(`releases/latest/download/`), so publishing is what ships an update; a draft stays invisible.
`scripts/write-update-manifest.mjs <tag>` writes it from the release's signed assets; both release
paths run it, and `update-manifest.yml` rewrites it when a release is published, so it always
lists both systems. If a system is still missing then (`--require-every-system`), that run fails
with an error naming it: installed copies there get an error instead of an update until the
installer is attached, and `release:windows` rewrites the manifest itself. Tauri signs with the key in `~/.tauri/bull-updater.key` (no password;
`BULL_UPDATER_KEY_PATH` picks another file), on GitHub the secret `TAURI_SIGNING_PRIVATE_KEY`.
Keep a backup of that key: without it no installed copy can ever update again; the public half is
in `tauri.conf.json`.

## Deviations from the house rules

- No axios and no `apiClient`: the app has no HTTP backend. All access goes
  through `invoke('agentd_request')` and the `agentd` event, wrapped in
  `src/api/services/`. Errors go through `handleError` in `src/lib/error.ts`.
- No Sentry: the app has a single user. `app.config.errorHandler` is set.
- Tokens are the Agent Dashboard palette ("Night Desk"), not a tweakcn theme,
  so both tools look like one family. `.dark` holds them unchanged; `:root` holds a light
  set for the same names. The theme follows the system until picked (`useThemeToggle`,
  header button); `index.html` sets `.dark` before first paint.
- The opener capability allows every `https://`, `http://` and `mailto:` link, a wildcard
  scope against `tauri/rust-side.md` (20.11.2026: "alle Links sollen gehen"). Links in
  Claude's answers, sources and terminal output point anywhere, so no fixed list fits; the
  opener only hands them to the system browser or mail app. Other schemes (`file:`, custom
  protocols) stay blocked.
- Bull's decoration stays as a deliberate exception to `frontend/anti-slop.md` (Jonas,
  13.12.2026, each one decided on its own): the Clawd empty state (blue glow, dot raster, prompt
  line, looping GIF), the light from above in the chat background, the glow of the cards and the
  sheen on the effort badge. They are Bull's character; a detector finding against them is
  ignored with this line as reason.

## Brand

Outside the app the product is called **NEXRON-Bull** (`productName`, window title, Start menu,
taskbar, installer and macOS app name, PWA `name`; Jonas, 27.11.2026, like NEXRON-Manta). Inside it,
the wordmark and headings keep the animal, **Bull**. The bundle id stays `com.nexron.chat` and the data
folder `~/.nexron-chat`: changing either would orphan settings, tokens and the updater. Releases up to
0.7.30 installed as `Bull`. On Windows `productName` names the install folder, so NEXRON-Bull lands
in `%LOCALAPPDATA%\NEXRON-Bull` and its installer silently uninstalls `%LOCALAPPDATA%\Bull`
(`src-tauri/windows/installer-hooks.nsh`; silent keeps the app data). On macOS the updater swaps
the new app into the running bundle's path, so an updated `/Applications/Bull.app` keeps its file
name and only calls itself NEXRON-Bull; installing the DMG on top would add a second copy.

`public/favicon.svg` is the one source of the bull: favicon, header mark (`BrandBullLogo`),
README banner (`docs/brand/banner.json` points at it), Tauri icons and PWA icons (on a dark
rounded tile like NEXRON-Manta's, built by the script). After
changing it, run `npm run icons` and
`uv run --with fonttools --with brotli docs/brand/generate_readme_banner.py docs/brand/banner.json`.
Eye and cheek line are holes of one `fill-rule="evenodd"` path (masks get lost in Figma), so
both must stay inside the head outline: a hole that crosses it paints blue outside the bull.
The wordmark font `src/assets/fonts/climate-crisis-latin-400.woff2` is shared with the banner.
The viewBox is optically centred: halfway between the bull's bounding box and its centre of mass
(the heavy head sits low, the thin horn high), so it lines up with the wordmark and in the icons.

The browser tab is installable as a PWA (`public/site.webmanifest`, `public/sw.js`). In a
browser it reaches `agentd` through the bridge only (README, "Bull on the phone"); Vite proxies
`/ws` to `BULL_BRIDGE_URL` (default `ws://127.0.0.1:3060`).

The phone's copy runs on nexron-server (`https://bull.nexron-studios.com`, tailnet only) and does
not update itself. **After every merge to `main`, bring it up to date** (Jonas, 26.12.2026; it had
gone two weeks stale):
`ssh nexron-server "powershell -NoProfile -ExecutionPolicy Bypass -File nexron-bull\bridge\deploy\update-web-app.ps1"`.
The script pulls the server's clone, builds it into the folder Caddy serves and restarts the
bridge only when `bridge/` changed. The server sleeps from 22:00 to 07:00: if it does not answer,
say so in the report instead of waiting. A change in `agentd/` reaches the server only through
"Install agentd again" or `scripts/deploy-agentd.ps1`, and only while no chat runs there.

## shadcn-vue CLI

Run it with `< /dev/null` (it otherwise waits on a hidden prompt). Every `add`
rewrites `src/styles/main.css`: it puts back a Google Fonts `@import` and appends
a second `@theme inline` / `@layer base` block. Remove both afterwards; fonts are
self-hosted and the theme lives in `tokens.css`. Generated components import
`cn` from the `cn` package; that is fine. They also carry `dark:` classes: strip
them, a component reads tokens and never branches on the theme.

Component prefix: Nch
