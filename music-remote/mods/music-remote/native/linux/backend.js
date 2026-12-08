// The Linux backend: MPRIS over the session D-Bus, through busctl (systemd), so
// nothing needs installing. Everything the mod knows about Linux lives in this
// folder; main.js only sees the backend shape documented there.
// bundle is the player's MPRIS bus name (org.mpris.MediaPlayer2.<player>[.instanceN]).
// MPRIS has no elected player, so elected is always null.

import { exec, appHome } from "herdr";

const ART_DIR = "data/music-remote"; // under appHome(); image() paths are relative to it
const PREFIX = "org.mpris.MediaPlayer2.";
const PATH = "/org/mpris/MediaPlayer2";
const PLAYER = "org.mpris.MediaPlayer2.Player";
const METHOD = { play: "Play", pause: "Pause", toggle: "PlayPause", next: "Next", previous: "Previous" };

// Identity never changes for a bus name, so each is asked for once.
const names = new Map();
// artUrl -> image() path; a player writes a new file (or URL) for new artwork.
const arts = new Map();
// bus -> its last image() path, kept while its next picture is on the way
// (main.js keeps showing the last one for the same track).
const lastArt = new Map();

async function busctl(...args) {
  const r = await exec("busctl", ["--user", "--json=short", ...args], { timeout: 3000 });
  if (r.code !== 0) throw new Error(r.stderr.trim() || `busctl exit ${r.code}`);
  return r.stdout.trim().split("\n").filter(Boolean).map((line) => JSON.parse(line).data);
}

async function prop(bus, iface, name) {
  try {
    return (await busctl("get-property", bus, PATH, iface, name))[0];
  } catch {
    return undefined;
  }
}

const value = (meta, key) => meta?.[key]?.data;
const oneLine = (s) => String(s ?? "").replace(/\s+/g, " ").trim();

// Copies a file:// artwork into ART_DIR as <bus>-<content hash>.<ext>, since
// players write it to /tmp and image() reads under appHome(). Remote (http)
// artwork is left out: the mod makes no network requests.
async function artFor(bus, url) {
  if (!url?.startsWith("file://")) return "";
  if (arts.has(url)) return arts.get(url);
  const file = decodeURIComponent(url.slice("file://".length));
  const stem = bus.slice(PREFIX.length).replace(/[^A-Za-z0-9_]/g, "_");
  const script = `set -e
h=$(sha1sum "$1" | cut -c1-12)
# A player names its own artUrl: copy only an image, never any other file.
case $(file -b --mime-type "$1") in image/png) e=png ;; image/jpeg) e=jpg ;; *) exit 1 ;; esac
mkdir -p "$2"
[ -e "$2/$3-$h.$e" ] || cp "$1" "$2/$3-$h.$e"
echo "$3-$h.$e"`;
  const r = await exec("sh", ["-c", script, "sh", file, `${appHome()}/${ART_DIR}`, stem]);
  const art = r.code === 0 ? `${ART_DIR}/${r.stdout.trim()}` : "";
  if (art) arts.set(url, art);
  return art;
}

// Removes artwork no session shows any more.
async function prune(keep) {
  const dir = `${appHome()}/${ART_DIR}`;
  const r = await exec("sh", ["-c", 'ls -1 "$1" 2>/dev/null || true', "sh", dir]);
  const used = new Set(keep.map((a) => a.slice(ART_DIR.length + 1)));
  const stale = r.stdout.split("\n").filter((f) => f && !used.has(f));
  if (stale.length) await exec("rm", ["-f", ...stale.map((f) => `${dir}/${f}`)]);
  for (const [url, art] of arts) if (!keep.includes(art)) arts.delete(url);
}

async function read(bus) {
  const [status, meta, position, rate, canControl] = await Promise.all([
    prop(bus, PLAYER, "PlaybackStatus"),
    prop(bus, PLAYER, "Metadata"),
    prop(bus, PLAYER, "Position"),
    prop(bus, PLAYER, "Rate"),
    prop(bus, PLAYER, "CanControl"),
  ]);
  const title = oneLine(value(meta, "xesam:title"));
  if (!title) return null;
  if (!names.has(bus)) names.set(bus, oneLine(await prop(bus, "org.mpris.MediaPlayer2", "Identity")) || bus.slice(PREFIX.length));
  const length = Number(value(meta, "mpris:length"));
  const playing = status === "Playing";
  return {
    title,
    artist: oneLine((value(meta, "xesam:artist") ?? []).join(", ")),
    album: oneLine(value(meta, "xesam:album")),
    app: names.get(bus),
    bundle: bus,
    id: bus,
    duration: Number.isFinite(length) && length > 0 ? length / 1e6 : 0,
    elapsed: Number(position ?? 0) / 1e6,
    // Chrome reports Rate 0 while playing; trust PlaybackStatus.
    rate: playing ? Number(rate) || 1 : 0,
    timestamp: Date.now() / 1000,
    art: await artFor(bus, value(meta, "mpris:artUrl")),
    controllable: canControl !== false,
    pickable: true,
  };
}

export default {
  // MPRIS players report a play or pause within a few hundred ms.
  settleMs: 400,

  async get() {
    const [[all]] = await busctl("call", "org.freedesktop.DBus", "/org/freedesktop/DBus", "org.freedesktop.DBus", "ListNames");
    const buses = all.filter((n) => n.startsWith(PREFIX)).sort();
    const sessions = (await Promise.all(buses.map(read))).filter(Boolean);
    for (const bus of lastArt.keys()) if (!buses.includes(bus)) lastArt.delete(bus);
    for (const s of sessions) if (s.art) lastArt.set(s.bundle, s.art);
    await prune([...lastArt.values()]);
    return { elected: null, sessions };
  },

  async send(command, bundle) {
    if (!bundle) {
      const { sessions } = await this.get();
      bundle = (sessions.find((s) => s.rate > 0) ?? sessions[0])?.bundle;
      if (!bundle) return;
    }
    await exec("busctl", ["--user", "call", bundle, PATH, PLAYER, METHOD[command]]);
  },

  async activate(track) {
    if (track?.bundle) await exec("busctl", ["--user", "call", track.bundle, PATH, "org.mpris.MediaPlayer2", "Raise"]);
  },
};
