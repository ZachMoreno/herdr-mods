// The macOS backend: MediaRemote through /usr/bin/perl (see nowplaying.m),
// plus AppleScript for the players that take it. Everything the mod knows
// about macOS lives in this folder; main.js only sees the backend shape
// documented there.

import { exec, appHome } from "herdr";

const HERE = "mods/music-remote/native/macos"; // under appHome()
const ART_DIR = "data/music-remote"; // under appHome(); image() paths are relative to it
const COMMAND_ID = { play: 0, pause: 1, toggle: 2, next: 4, previous: 5 }; // MRCommand

// MediaRemote only commands the elected app. These apps take the same commands
// over AppleScript whichever app is elected, so they always go that way.
const SCRIPTED = new Set(["com.apple.Music", "com.spotify.client"]);
// Rows of these apps switch the block on click. Podcasts has no AppleScript,
// so its controls still work only while it is elected.
const PICKABLE = new Set([...SCRIPTED, "com.apple.podcasts"]);
const VERB = { play: "play", pause: "pause", toggle: "playpause", next: "next track", previous: "previous track" };

function helper(...rest) {
  const home = appHome();
  return [`${home}/${HERE}/nowplaying.pl`, `${home}/${HERE}/bin/libnowplaying.dylib`, ...rest];
}

export default {
  // MediaRemote shows a pause about 100 ms after the player takes it.
  settleMs: 400,

  async get() {
    const r = await exec("/usr/bin/perl", helper("get", `${appHome()}/${ART_DIR}`));
    if (r.code !== 0) throw new Error(r.stderr.trim() || `exit ${r.code}`);
    const read = JSON.parse(r.stdout);
    for (const s of read.sessions) {
      if (SCRIPTED.has(s.bundle)) s.controllable = true;
      s.pickable = PICKABLE.has(s.bundle);
      if (s.art) s.art = `${ART_DIR}/${s.art}`;
    }
    return read;
  },

  async send(command, bundle) {
    // A denied Automation permission fails the script; MediaRemote still reaches the elected app.
    if (SCRIPTED.has(bundle)) {
      const r = await exec("/usr/bin/osascript", ["-e", `tell application id "${bundle}" to ${VERB[command]}`]);
      if (r.code === 0) return;
    }
    await exec("/usr/bin/perl", helper("send", String(COMMAND_ID[command]), ...(bundle ? [bundle] : [])));
  },

  // Music and Spotify have their own sound volume (0-100) over AppleScript;
  // everything else gets the system output volume. A muted output reads as 0,
  // and a device with no volume control (HDMI, some interfaces) has none.
  async getVolume(track) {
    if (SCRIPTED.has(track?.bundle)) {
      const r = await exec("/usr/bin/osascript", ["-e", `tell application id "${track.bundle}" to get sound volume`]);
      const own = Number(r.stdout.trim());
      if (r.code === 0 && r.stdout.trim() !== "" && Number.isFinite(own)) return { level: own / 100, scope: "player" };
    }
    const r = await exec("/usr/bin/osascript", ["-e", "get volume settings"]);
    const level = r.stdout.match(/output volume:(\d+)/);
    if (r.code !== 0 || !level) return null;
    return { level: /output muted:true/.test(r.stdout) ? 0 : Number(level[1]) / 100, scope: "system" };
  },

  // A level above zero also unmutes the output.
  async setVolume(track, level, scope) {
    const n = Math.round(level * 100);
    if (scope === "player" && SCRIPTED.has(track?.bundle)) {
      await exec("/usr/bin/osascript", ["-e", `tell application id "${track.bundle}" to set sound volume to ${n}`]);
    } else {
      await exec("/usr/bin/osascript", ["-e", `set volume output volume ${n}`, "-e", `set volume ${n > 0 ? "without" : "with"} output muted`]);
    }
  },

  async activate(track) {
    if (track?.bundle) await exec("/usr/bin/open", ["-b", track.bundle]);
  },
};
