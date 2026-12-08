# Music Remote

A herdr-app sidebar block that controls what the system is playing, such as Apple Music, Spotify, or YouTube in a browser, on macOS, Windows and Linux. It shows artwork, title, artist, album and progress, with previous, play/pause and next buttons. A title or subtitle too long for the block scrolls. When several apps have a session, a list button or `cmd-alt-l` toggles a list of all of them. Clicking a row shows that session. On macOS only Music, Spotify and Podcasts rows do; other rows are read-only. The block shows the session that started playing last, and `cmd-alt-s` cycles through them.

## Install

```sh
./install.sh
```

On macOS this runs `mods/music-remote/native/macos/build.sh`, which builds `mods/music-remote/native/macos/bin/libnowplaying.dylib` with clang (arm64 + x86_64, needs the Xcode Command Line Tools). It then copies `mods/music-remote/` into herdr-app's mods folder, runs `herdr-app check`, and adds the mod's hotkeys to `keys.json`. herdr-app reloads the mod and the keys by itself.

On Windows, run it from Git Bash with `herdr-app` and Python (`python3` or `python`) on PATH. There is nothing to build: `mods/music-remote/native/windows/build.sh` only checks that Windows PowerShell 5.1 reaches GSMTC. Without rsync the copy is made with tar. There is no `install.ps1`, because Git Bash comes with Git for Windows.

On Linux there is nothing to build either: `mods/music-remote/native/linux/build.sh` only checks that `busctl` (systemd) reaches the session D-Bus. `install.sh` needs `herdr-app`, `python3` and `rsync` (or `tar`).

The mod uses the `main-music-remote` layout. It is a clone of `main` with a 132px `music-remote` block between `agents` and `sidebar-footer`. When `layouts/main-music-remote.json` is missing, `install.sh` makes it from herdr's `main.json` and, if the window is open, shows it. It never changes an existing one, since that copy may hold your own edits.

## Hotkeys

| Key | Command | Does |
|---|---|---|
| `cmd-alt-p` | `music-remote.toggle` | play or pause the shown session |
| `cmd-alt-.` | `music-remote.next` | next track |
| `cmd-alt-,` | `music-remote.previous` | previous track |
| `cmd-alt-s` | `music-remote.cycle` | show the next session |
| `cmd-alt-l` | `music-remote.sessions` | open the session list |

`music-remote.play` and `music-remote.pause` also exist, unbound.

The keys live in the `global` section of `$HERDR_APP_HOME/keys.json`, default `~/.config/herdr-app/keys.json`. `install.sh` adds only keys you have not bound. It skips a key bound to something else and an action that already has a key, and says so. It writes nothing when there is nothing to add, because any edit makes `keys.json` yours and herdr-app then stops adding its new default shortcuts on upgrade.

`cmd` is the platform key: Command on macOS, the Windows key on Windows, so `cmd-alt-p` is Win+Alt+P there. On Linux it is Super. A tiling window manager may take Super+Alt keys before Herdr sees them: Omarchy's Hyprland binds Super+Alt+S, Super+Alt+L and Super+Alt+comma. There, bind the five commands to `ctrl-alt-p`, `ctrl-alt-.`, `ctrl-alt-,`, `ctrl-alt-s` and `ctrl-alt-l` in `keys.json` before running `install.sh`, which then skips the defaults because each action already has a key.

The keys work while the herdr-app window has focus. For keys that work from any app, bind a shell command in Raycast or skhd, or any launcher on Windows:

```sh
herdr-app do music-remote.toggle
```

## Design

The mod itself is `mods/music-remote/`, which `install.sh` copies to `$HERDR_APP_HOME/mods/music-remote`. Paths below are relative to it. `install.sh` and `keys.json` sit beside `mods/`, so the installed copy has neither.

The UI knows one data shape. Each OS gets its own backend in `native/<platform>/`, and everything that knows the OS lives in that folder: the `backend.js` that `main.js` imports, its native helper, and the `build.sh` that `install.sh` runs. `main.js` picks the backend by `window().platform`. A backend exports:

```
get()                 -> { elected: bundle | null, sessions: Track[] }
send(command, bundle)    command: play | pause | toggle | next | previous
activate(track)          brings the track's app to the front
settleMs                 how long the OS takes to report a command
Track = { title, artist, album, app, bundle, duration, elapsed, rate, timestamp, art, id, controllable, pickable }
```

- `bundle` is the backend's stable key for an app. On macOS it is the bundle id. `elected` is the app the OS sends untargeted commands to, or null where the OS has no such app.
- `timestamp` is when `elapsed` was read, in Unix seconds. `art` is an `image()` path relative to `appHome()`, or empty.
- `controllable` is false for an app the OS lists but won't take commands from. `pickable` marks the list rows that switch the block on click.

- The block shows `current()`: the pinned session, else the elected one, else one that is playing, else the first.
- The pin is `shared("music-remote.pinned")`, a bundle id. The block and the list popup are two copies of the mod, and shared state keeps them in agreement. A session that starts playing becomes the pick by itself, so the block follows whatever you just started. A pin set by `cycle` holds until another session starts. When the picked app's session goes away, the pick is cleared.
- Every control goes to the shown session's bundle.
- Play/pause sends `play` or `pause`, whichever the button shows, never a blind toggle. The block learns of a pause made in the player only at the next poll, and a toggle sent before then would start playback while the block flipped to paused.
- The list popup is the same mod opened with `props: { view: "sessions" }`. It polls the backend itself. Only the sidebar copy reads `nextCommand()`, so a key never acts twice.
- The marquee measures the clip box and the unwrapped text with `on_size_change`, since gpui-kit has no text measuring. Text wider than its box rests 1.5 s at its start, glides to its end at a constant 30 px/s through a native `.transition("left")`, rests again and glides back. A timer only turns it around, once per leg. The first build used `.loop("left")` with ease-in-out: its peak speed was about three times the average and its ends crawled a pixel at a time, which read as stutter.
- `cmd-alt-l` opens the list as the same popup the list button opens, placed where the list button sits. That spot is computed from the layout's block sizes and the viewport.
- macOS uses MediaRemote, in `native/macos/`. Windows uses GSMTC, in `native/windows/`. Linux uses MPRIS, in `native/linux/`.
- We build our own helper instead of requiring `brew install media-control`, so the mod has no package dependency.
- The Spotify Web API was rejected. Since February 2026 its dev-mode rules cap an app at 5 users, and both the owner and the controlling user need Premium.

## How the macOS backend works

- Since macOS 15.4, MediaRemote checks entitlements. A normally compiled binary gets empty data.
- `/usr/bin/perl` is entitled. `native/macos/nowplaying.pl` loads our dylib into it through DynaLoader and calls `nowplaying_main`. The technique comes from ungive/mediaremote-adapter.
- `get [art-dir]` lists clients with `MRMediaRemoteGetNowPlayingClients` and reads each one with `MRMediaRemoteGetNowPlayingInfoForPlayer` on a path from `MRNowPlayingPlayerPathCreate`. A client without a title is left out. `elected` is the bundle of `MRMediaRemoteGetNowPlayingApplicationPID`.
- Artwork is one file per session, `<bundle>-<content hash>.jpg|png`. A new picture is a new path, so `image()` never shows a stale cache. After each `get`, files no session uses are removed, except a session's last one while its next picture is still on the way.
- `send <command-id> [bundle]` sends 0 play, 1 pause, 2 toggle, 4 next, 5 previous. With a bundle it uses `MRMediaRemoteSendCommandToPlayer` on that app's active player path. Without one it uses `MRMediaRemoteSendCommand`, which goes to the elected app.
- Music and Spotify skip MediaRemote for commands. `backend.js` sends them `osascript -e 'tell application id "<bundle>" to playpause'` (or `play`, `pause`, `next track`, `previous track`) and marks them controllable, because AppleScript reaches them whichever app is elected. If the script fails, such as when the person denied Automation access, the send falls back to MediaRemote.
- Verified on macOS 27.2: reading with Apple Music, Spotify and Chrome, targeted control with Apple Music, and AppleScript control of Music and Spotify while another app is elected. Podcasts: picked from the list, dimmed while not elected, and paused and resumed through MediaRemote while elected.

## How the Windows backend works

- `native/windows/nowplaying.ps1` runs in Windows PowerShell 5.1 (`powershell.exe`), which ships with Windows and reaches WinRT. PowerShell 7 cannot. It reads `GlobalSystemMediaTransportControlsSessionManager`.
- `bundle` is the session's `SourceAppUserModelId` (AUMID), such as `Chrome` or `SpotifyAB.SpotifyMusic_zpdnekdrzrea0!Spotify`. `elected` is the AUMID of `GetCurrentSession()`. A session without a title is left out, and a second session of the same app is dropped, because the mod keys sessions by app.
- `app` is the Start menu name: `AppInfo.GetFromAppUserModelId` for packaged apps, the `shell:AppsFolder` item for the rest. That lookup is the slowest part of a read, so `backend.js` asks for each AUMID once and passes the known ones back.
- `elapsed`, `duration` and `timestamp` come from `GetTimelineProperties()`: `Position`, `EndTime - StartTime`, and `LastUpdatedTime` in Unix seconds. `rate` is the playback rate while `PlaybackStatus` is Playing, else 0.
- Artwork is the thumbnail, written as `<AUMID>-<content hash>.png|jpg` with the same naming and pruning as macOS. Dashes and characters a file name can't hold become `_` in the AUMID part.
- `send <command> [aumid]` calls `TryPlayAsync`, `TryPauseAsync`, `TryTogglePlayPauseAsync`, `TrySkipNextAsync` or `TrySkipPreviousAsync` on that app's session, or on the current one without an AUMID. It exits 4 when there is no such session. GSMTC takes a command for any session, so every session is `controllable` and `pickable`.
- `activate` runs `explorer shell:AppsFolder\<AUMID>`.
- Output is ASCII JSON: every non-ASCII character is a `\u` escape, so the console code page can't mangle titles.
- A read takes about 400 ms, mostly PowerShell starting, against the 1500 ms poll. herdr-app starts it without a console window.
- `settleMs` is 800. GSMTC reports a play or pause from Chrome about 35 ms after the command, and from Spotify 700 to 860 ms after.
- Verified on Windows 11 (26200) with Chrome and Spotify: reading, toggle both ways, next, previous, cycle and the list popup, all through `herdr-app do`.

## How the Linux backend works

- `native/linux/backend.js` talks MPRIS on the session D-Bus through `busctl --user --json=short`, which ships with systemd. There is no helper and no package dependency (`playerctl` is not needed).
- `bundle` is the player's bus name, such as `org.mpris.MediaPlayer2.spotify` or `org.mpris.MediaPlayer2.chromium.instance3359077`. `get` lists names with `ListNames`, keeps the `org.mpris.MediaPlayer2.*` ones, sorted, and reads `PlaybackStatus`, `Metadata`, `Position`, `Rate` and `CanControl` from each. A player without a title is left out. `app` is the player's `Identity`, asked once per bus name.
- MPRIS has no elected player, so `elected` is always null and the block falls back to the session that started playing last, else one that is playing.
- `rate` comes from `PlaybackStatus`: `Rate` while `Playing` (1 when the player reports 0, as Chrome does), else 0. `elapsed` is `Position`, `duration` is `mpris:length`, both from microseconds. Whitespace in titles (newlines in a tweet's text) is folded to single spaces.
- Artwork: a `file://` `mpris:artUrl` (Chrome and Firefox write one under `/tmp`) is copied to `data/music-remote/<player>-<content hash>.png|jpg`, the type taken from `file --mime-type`. An `http(s)` URL, such as Spotify's, is left out, because the mod makes no network requests; the block shows the music note instead. Pruning keeps each live player's last picture, as on macOS.
- `send` calls `Play`, `Pause`, `PlayPause`, `Next` or `Previous` on `org.mpris.MediaPlayer2.Player`; without a bundle it goes to the playing player, else the first. MPRIS takes a command for any player, so every session is `pickable`, and `controllable` follows `CanControl`.
- `activate` calls `Raise` on `org.mpris.MediaPlayer2`. Chrome does not implement it.
- `getVolume(track)` and `setVolume(track, level, scope)` are ready for a volume control, which `main.js` does not have yet; nothing calls them. They use the player's MPRIS `Volume` when `busctl introspect` lists it as a writable property (mpv, Spotify), else the system output through `wpctl` (PipeWire), or `pactl` (PulseAudio) where there is no `wpctl`. Chrome answers a Get of `Volume` with 1 and takes a Set without error but ignores it, and its introspection lists no properties, so it gets the system output. A muted sink reads 0; a level above 0 unmutes it. Verified on Omarchy through a build with a volume control: system output with Chrome, and player volume with mpv (`mpv-mpris`).
- `settleMs` is 400.
- Verified on Omarchy (Arch Linux, Hyprland) with Chrome: reading (artwork, title, artist, progress), and `herdr-app do music-remote.toggle` pausing and resuming. `install.sh` ran on a home that already had the layout and Ctrl+Alt keys. Not yet tried there: next and previous, several players at once (the list and `cycle`), Spotify, and the narrow sidebar.

## Gotchas

- herdr-app does not render `svg()` icons from a symlinked mod folder. `image()` files under `data/` work either way. That is why `install.sh` copies the mod.
- Artwork arrives 1 to 2 seconds after a track change. The mod keeps the session's last picture while it is the same track.
- MediaRemote lists every app with a session, including paused ones, and keeps the last active app elected while it is paused.
- Only an active player path takes a targeted command. A paused browser tab is listed with full info, but a command sent to its path, its app or its client object reaches the elected player instead. The backend refuses that send (exit 4). `get` marks each session `controllable` when it has an active player, and the block dims the controls of one that isn't, so a press and a hotkey do nothing. Clicking the artwork still opens that app. In practice the active player is always the elected app alone. A Chrome tab that keeps playing after Music is started and paused stays listed but uncontrollable, and Music stays elected while paused. The election moves only when an app starts playing. `MRMediaRemoteSetNowPlayingPlayer` returns no error and changes nothing, and `MRMediaRemoteSetNowPlayingClientForOrigin` answers "Operation not permitted" from perl, so the mod cannot pick the elected app. A browser tab paused through MediaRemote can drop out of the list entirely, with no path left to resume it.
- The first AppleScript command to each app makes macOS ask whether Herdr may control it. Until the person answers, that `osascript` waits and the press does nothing. A command that starts playback, such as `play` or `playpause` on a paused app, also moves the election to that app. `pause` does not.
- Spotify starts playing on `next track` even while paused.
- A live stream reports an infinite duration. JSON cannot carry it, so `get` drops any non-finite number and the block shows no progress bar for that session.
- Sessions keep MediaRemote's client order, and `cycle` follows it.
- On macOS, Option changes the character a key types. `herdr-app do` proves each command, but not that `cmd-alt-.` and `cmd-alt-,` match a real press on every keyboard layout.
- On Windows the hotkeys are Win+Alt combinations, and Windows reserves some of them. Real key presses have not been tried there.
- On Windows, GSMTC's current session did not follow playback: with Chrome playing, Spotify stayed `elected` while paused. The block still follows whatever started playing last.
- Spotify on Windows starts playing as soon as it is launched. In a podcast, `previous` returns to the last episode at the position it was left.

## Verify

Use the `verify-music-remote` skill in `.claude/skills/verify-music-remote/`. It drives the real media sessions, so it records each session's state before it starts and restores it afterward.
