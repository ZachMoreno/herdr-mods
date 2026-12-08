// Music Remote: a remote for whatever the system is playing (Apple Music,
// Spotify, YouTube in a browser, ...), not tied to any one player.
//
// The UI only knows the backend shape below. Each OS has its own backend under
// native/<platform>/backend.js, and nothing outside that folder knows the OS.
//   backend.get()                    -> { elected: bundle | null, sessions: Track[] }
//   backend.send(command, bundle)    command is one of COMMANDS
//   backend.activate(track)          brings the track's app to the front
//   backend.settleMs                 how long the OS takes to report a command
//   backend.getVolume(track)         -> { level: 0..1, scope: "player" | "system" } | null
//   backend.setVolume(track, level, scope)
//   Track = { title, artist, album, app, bundle, duration, elapsed, rate,
//             timestamp, art, id, controllable, pickable }
// bundle is the backend's stable key for an app (on macOS its bundle id).
// elected is the app the OS routes untargeted commands to, or null if the OS has none.
// timestamp is when elapsed was read, in Unix seconds. art is an image() path
// relative to appHome(), or empty. controllable is false for an app the OS lists
// but won't take commands for: its controls are dimmed. pickable marks the rows
// that switch the block on click. getVolume reads the track's player's own
// volume where the OS gives one, else the system output; a muted one reads 0.
// setVolume sets the same one, and a level above 0 unmutes it.
// The block shows current(): the session last cycled to or last started playing
// (shared PIN, so every copy agrees), else the elected one, else one that is playing.

import { View, div, image, svg } from "gpui-kit";
import { h_flex, v_flex, SliderState, Slider, SliderTrack, SliderIndicator, SliderThumb } from "gpui-base";
import { theme, window, layout, shared, setShared, props, nextCommand, openOverlay, closeOverlay } from "herdr";
import macos from "./native/macos/backend.js";
import windows from "./native/windows/backend.js";

const BACKENDS = { macos, windows };
// window() is live and has no platform yet while a cold-started window loads its mods.
const backendFor = (platform) => BACKENDS[platform] ?? null;
const MOD = "mods/music-remote";
const POLL_MS = 1500;
const COMMANDS = new Set(["play", "pause", "toggle", "next", "previous"]);
const VOLUME_POLL_MS = 3000;
const VOLUME_STEP = 0.05; // per hotkey press or wheel notch
const WHEEL_NOTCH_PX = 20; // pixel-precise wheels and trackpads add up to a notch
const VOLUME_PEEK_MS = 1500; // how long a key's volume change shows the slider
const PIN = "music-remote.pinned";
const LIST = "music-remote.list"; // the open list overlay's id, so a second press closes it
const MARQUEE_PX_PER_S = 30;
const MARQUEE_PAUSE_MS = 1500;
const ROW_PX = 40;

// The layout nodes from the root down to the first one matching `is`.
function trail(node, is, up = []) {
  if (!node) return null;
  if (is(node)) return [...up, node];
  for (const child of node.children ?? []) {
    const found = trail(child, is, [...up, node]);
    if (found) return found;
  }
  return null;
}

// The sidebar collapses to a rail by width (same rule as workspace-chrome).
const narrow = () => (trail(layout(), (n) => n.id === "sidebar")?.at(-1)?.size?.px ?? Infinity) < 160;

const sameTrack = (a, b) => a && b && a.title === b.title && a.artist === b.artist && a.bundle === b.bundle;

function position(track) {
  if (!track?.duration) return 0;
  const drift = track.timestamp ? (Date.now() / 1000 - track.timestamp) * (track.rate ?? 0) : 0;
  return Math.min(track.duration, Math.max(0, (track.elapsed ?? 0) + drift));
}

function clock(seconds) {
  const s = Math.floor(seconds);
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), r = String(s % 60).padStart(2, "0");
  return h ? `${h}:${String(m).padStart(2, "0")}:${r}` : `${m}:${r}`;
}

export default class MusicRemote extends View {
  init(_props, cx) {
    this.listing = props()?.view === "sessions"; // this copy is the session list overlay
    this.sessions = [];
    this.elected = null;
    this.widths = new Map(); // element id -> laid-out width, for the marquee
    this.scrolls = new Map(); // marquee id -> { text, overflow, end, task }
    this.error = null;
    this.loading = true;
    this.settled = 0; // reads that start before this time are dropped
    this.refresh(cx);
    cx.timer.every(POLL_MS, (cx) => this.refresh(cx));
    if (this.listing) return;
    this.volume = null; // { level, scope, bundle }: what the slider shows
    this.unmuted = 0.5; // the level a mute click goes back to
    this.wheel = 0;
    this.volumeSettled = 0; // volume reads that start before this time are dropped
    this.volumeSlider = SliderState.new({ min: 0, max: 100, step: 1, value: 0 });
    // set_value() also fires "change": only a value the script didn't set is a drag.
    this.volumeSlider.on("change", (value) => { if (Number(value) !== this.sliderSet) this.dragging = true; });
    this.volumeSlider.on("release", (value, cx) => {
      this.dragging = false;
      this.sliderSet = Number(value);
      this.setVolume(Number(value) / 100, cx);
    });
    cx.timer.every(VOLUME_POLL_MS, (cx) => this.readVolume(cx));
    // Moves the progress bar between polls; nothing to redraw while paused.
    cx.timer.every(1000, (cx) => { if (this.current()?.rate) cx.notify(); });
    // keys.json and `herdr-app do music-remote.<command>` reach every copy of
    // the mod; only the sidebar block answers, so a key never acts twice.
    cx.spawn(async (cx) => {
      for (;;) {
        this.hotkey(await nextCommand(), cx);
        cx.notify();
      }
    });
  }

  current() {
    const find = (bundle) => bundle && this.sessions.find((s) => s.bundle === bundle);
    return find(shared(PIN)) ?? find(this.elected) ?? this.sessions.find((s) => s.rate > 0) ?? this.sessions[0] ?? null;
  }

  refresh(cx) {
    const backend = backendFor(window()?.platform);
    if (this.busy || !backend) return;
    this.busy = true;
    cx.spawn(async (cx) => {
      try {
        const asked = Date.now();
        const { elected, sessions } = await backend.get();
        if (asked < this.settled) return;
        const last = new Map(this.sessions.map((s) => [s.bundle, s]));
        // Artwork lands a second or two after a track change: keep the last
        // picture while it's the same track, rather than flashing the placeholder.
        for (const s of sessions) {
          const before = last.get(s.bundle);
          if (!s.art && sameTrack(s, before)) s.art = before.art;
        }
        // A session that starts playing takes over the block.
        // The first read has nothing to compare with, so it starts nothing.
        const started = this.loading ? null : sessions.find((s) => s.rate > 0 && !(last.get(s.bundle)?.rate > 0));
        this.sessions = sessions;
        this.elected = elected;
        this.error = null;
        const pinned = shared(PIN);
        if (started && !this.listing && started.bundle !== pinned) setShared(PIN, started.bundle);
        else if (pinned && !sessions.some((s) => s.bundle === pinned)) setShared(PIN, null);
        if (!this.listing && this.current()?.bundle !== this.volume?.bundle) this.readVolume(cx);
      } catch (e) {
        this.error = String(e?.message ?? e);
      } finally {
        this.busy = false;
        this.loading = false;
        cx.notify();
      }
    });
  }

  hotkey(name, cx) {
    if (COMMANDS.has(name)) this.command(name, cx);
    else if (name === "volume-up") this.stepVolume(1, cx);
    else if (name === "volume-down") this.stepVolume(-1, cx);
    else if (name === "mute") this.toggleMute(cx);
    else if (name === "cycle") this.cycle();
    else if (name === "sessions") this.toggleSessions(this.listAnchor());
  }

  // Where the list button sits in the window, so the hotkey opens the list
  // where a click on that button would. Undefined falls back to the pointer.
  listAnchor() {
    const path = trail(layout(), (n) => n.content?.mod === "music-remote");
    if (!path || path.length < 3 || !this.viewport) return undefined;
    const [row, side, block] = path.slice(-3);
    const { width, height } = this.viewport;
    const below = side.children.slice(side.children.indexOf(block)).reduce((sum, c) => sum + (c.size?.px ?? 0), 0);
    const right = row.children?.[0] === side ? side.size?.px ?? 0 : width;
    return { x: right - 30, y: height - below + (block.size?.px ?? 0) - 20 };
  }

  toggleSessions(at) {
    const open = shared(LIST);
    if (open) {
      closeOverlay(open);
      setShared(LIST, null);
      return;
    }
    const height = 12 + 28 + Math.max(1, this.sessions.length) * ROW_PX;
    setShared(LIST, openOverlay({ mod: "music-remote", props: { view: "sessions" }, kind: "popup", at, width: 260, height }));
  }

  // Esc or a click beside the list closes it without a press here.
  async close() {
    if (this.listing && shared(LIST) === props().overlay) setShared(LIST, null);
  }

  pick(bundle) {
    setShared(PIN, bundle);
    closeOverlay(props().overlay);
  }

  cycle() {
    if (this.sessions.length < 2) return;
    const at = this.sessions.indexOf(this.current());
    setShared(PIN, this.sessions[(at + 1) % this.sessions.length].bundle);
  }

  command(name, cx) {
    const backend = backendFor(window()?.platform);
    const target = this.current();
    if (!backend || target?.controllable === false) return;
    // Toggle does what the button shows. A blind toggle on a block that hasn't
    // seen a pause made in the player yet would start playback instead.
    if (target && name === "toggle") name = target.rate ? "pause" : "play";
    // A read that started before the player caught up would undo the flip below.
    this.settled = Infinity;
    // Answer the click at once; the next read confirms it.
    if (target && (name === "play" || name === "pause")) {
      const playing = name === "play";
      const flipped = { ...target, elapsed: position(target), timestamp: Date.now() / 1000, rate: playing ? 1 : 0 };
      this.sessions = this.sessions.map((s) => (s === target ? flipped : s));
      cx.notify();
    }
    cx.spawn(async (cx) => {
      try {
        await backend.send(name, target?.bundle);
      } finally {
        this.settled = Date.now() + backend.settleMs;
        cx.timer.after(backend.settleMs, (cx) => this.refresh(cx));
      }
    });
  }

  readVolume(cx) {
    const backend = backendFor(window()?.platform);
    if (!backend?.getVolume || this.volumeBusy || this.volumeSending || this.dragging) return;
    const track = this.current();
    this.volumeBusy = true;
    cx.spawn(async (cx) => {
      try {
        const asked = Date.now();
        const read = await backend.getVolume(track);
        if (asked < this.volumeSettled || this.volumeSending || this.dragging) return;
        this.volume = read ? { ...read, bundle: track?.bundle } : null;
        if (read) {
          this.showLevel(read.level);
          if (read.level > 0) this.unmuted = read.level;
        }
      } catch {
        this.volume = null; // no volume on this setup: the control hides
      } finally {
        this.volumeBusy = false;
        cx.notify();
      }
    });
  }

  showLevel(level) {
    this.sliderSet = Math.round(level * 100);
    this.volumeSlider.set_value(this.sliderSet);
  }

  // Sends one level at a time; a level asked for meanwhile replaces any
  // waiting one, so a drag or a fast wheel sends only where it ends up.
  setVolume(level, cx) {
    const backend = backendFor(window()?.platform);
    if (!backend?.setVolume || !this.volume) return;
    level = Math.round(Math.min(1, Math.max(0, level)) * 100) / 100;
    this.volume = { ...this.volume, level };
    this.showLevel(level);
    if (level > 0) this.unmuted = level;
    cx.notify();
    this.volumeNext = level;
    if (this.volumeSending) return;
    this.volumeSending = true;
    const track = this.current();
    const scope = this.volume.scope;
    cx.spawn(async (cx) => {
      try {
        while (this.volumeNext != null) {
          const next = this.volumeNext;
          this.volumeNext = null;
          await backend.setVolume(track, next, scope);
        }
      } finally {
        this.volumeSending = false;
        this.volumeSettled = Date.now();
        cx.timer.after(500, (cx) => this.readVolume(cx));
      }
    });
  }

  stepVolume(direction, cx) {
    if (!this.volume) return;
    this.setVolume(this.volume.level + direction * VOLUME_STEP, cx);
    this.peekVolume(cx);
  }

  toggleMute(cx) {
    if (!this.volume) return;
    this.setVolume(this.volume.level > 0 ? 0 : this.unmuted || 0.5, cx);
    this.peekVolume(cx);
  }

  // The slider shows while the pointer is on the volume, during a drag, and
  // for a moment after a key or the wheel changes the level.
  peekVolume(cx) {
    this.volumePeek?.cancel();
    this.peeking = true;
    this.volumePeek = cx.timer.after(VOLUME_PEEK_MS, (cx) => { this.peeking = false; cx.notify(); });
    cx.notify();
  }

  onWheel(event, cx) {
    const lines = event.delta_lines?.y;
    this.wheel += lines != null ? lines * WHEEL_NOTCH_PX : event.delta.y;
    const notches = Math.trunc(this.wheel / WHEEL_NOTCH_PX);
    if (!notches) return;
    this.wheel -= notches * WHEEL_NOTCH_PX;
    this.stepVolume(notches, cx);
  }

  // The speaker and a slider, left of the transport buttons. The slider takes
  // what room the centered buttons leave; too little, and only the speaker shows.
  volumeControl() {
    const t = theme();
    const level = this.volume.level;
    // The row is the sidebar less 12px padding a side; the transport buttons
    // take 108px in its middle (26 + 28 + 26 and two 14px gaps).
    const sidebar = trail(layout(), (n) => n.id === "sidebar")?.at(-1)?.size?.px ?? 0;
    // Room left of the buttons, less a 12px gap; the speaker takes 24px, and
    // the knob hangs 5px past the slider's end at full volume.
    const room = (sidebar - 24 - 108) / 2 - 12;
    const slider = Math.min(72, Math.floor(room - 24 - 5));
    const who = this.volume.scope === "player" ? this.current()?.app || "player" : "system";
    const shown = this.volumeHover || this.dragging || this.peeking;
    return h_flex().id("volume").absolute().left(0).h(26).gap(2).items_center()
      .on_hover((hovered, cx) => { this.volumeHover = hovered; cx.notify(); })
      .on_scroll_wheel((e, cx) => this.onWheel(e, cx))
      .child(div().id("mute").size(22).flex_none().flex().items_center().justify_center().rounded_full()
        .text_color(t.muted).cursor_pointer().hover((s) => s.bg(t.hover).text_color(t.foreground))
        .tooltip(`${Math.round(level * 100)}% (${who} volume)`)
        .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
        .on_click((_e, cx) => this.toggleMute(cx))
        .child(svg(`${MOD}/icons/${level > 0 ? "volume" : "volume-x"}.svg`).size(13)))
      .when(shown && slider >= 24, (el) => el.child(Slider.new(this.volumeSlider)
        .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
        .child(SliderTrack.new(this.volumeSlider).flex().items_center().h(20).w(slider).cursor_pointer()
          .child(SliderIndicator.new(this.volumeSlider).relative().w_full().h(3).rounded(2).bg(t.border)
            .range_style((fill) => fill.rounded(2).bg(t.muted))
            .child(SliderThumb.new(this.volumeSlider).id("volume-thumb").size(9).rounded(5).bg(t.foreground).ml(-4).mt(-3))))));
  }

  measure(id, part, text) {
    return (size, cx) => {
      const width = Math.round(size.width);
      if (this.widths.get(`${id}-${part}`) === width) return;
      this.widths.set(`${id}-${part}`, width);
      this.scrollFor(id, text, cx);
      cx.notify();
    };
  }

  // Each leg glides at a constant speed, then rests at that end so its start
  // or end can be read. The movement is a native transition; the timer only
  // turns it around, once per leg.
  scrollFor(id, text, cx) {
    const overflow = (this.widths.get(`${id}-text`) ?? 0) - (this.widths.get(`${id}-box`) ?? Infinity);
    const last = this.scrolls.get(id);
    if (last?.text === text && last.overflow === overflow) return;
    last?.task?.cancel();
    const scroll = { text, overflow, end: false, task: null };
    this.scrolls.set(id, scroll);
    if (overflow <= 1) return;
    const leg = (overflow * 1000) / MARQUEE_PX_PER_S;
    const turn = (cx) => {
      scroll.end = !scroll.end;
      cx.notify();
      scroll.task = cx.timer.after(leg + MARQUEE_PAUSE_MS, turn);
    };
    scroll.task = cx.timer.after(MARQUEE_PAUSE_MS, turn);
  }

  // gpui-kit has no text measuring, so the clip box and the unwrapped text
  // report their laid-out widths.
  marquee(id, text, style) {
    const scroll = this.scrolls.get(id);
    const moving = scroll?.text === text && scroll.overflow > 1;
    const label = style(div().id(`${id}-text`).flex_none().whitespace_nowrap().relative())
      .on_size_change(this.measure(id, "text", text))
      .when(moving, (el) => el
        .transition("left", { duration: (scroll.overflow * 1000) / MARQUEE_PX_PER_S, easing: "linear" })
        .left(scroll.end ? -scroll.overflow : 0))
      .child(text);
    return h_flex().id(`${id}-box`).w_full().min_w(0).overflow_hidden()
      .on_size_change(this.measure(id, "box", text))
      .child(label);
  }

  button(id, icon, size, action) {
    const t = theme();
    const enabled = this.current()?.controllable !== false;
    return div().id(id).size(size + 12).flex_none().flex().items_center().justify_center().rounded_full()
      .when(enabled, (el) => el.text_color(t.muted).cursor_pointer().hover((s) => s.bg(t.hover).text_color(t.foreground))
        .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
        .on_click((_e, cx) => this.command(action, cx)))
      .when(!enabled, (el) => el.text_color(t.dim).opacity(0.4))
      .child(svg(`${MOD}/icons/${icon}.svg`).size(size));
  }

  sessionsButton() {
    const t = theme();
    return h_flex().id("sessions").absolute().right(0).h(26).px(6).gap(4).items_center().rounded(6)
      .text_size(11).text_color(t.dim).cursor_pointer().hover((s) => s.bg(t.hover).text_color(t.foreground))
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click(() => this.toggleSessions())
      .child(svg(`${MOD}/icons/list.svg`).size(13))
      .child(div().child(String(this.sessions.length)));
  }

  cover(track, size) {
    const t = theme();
    return div().size(size).flex_none().rounded(size > 30 ? 6 : 4).overflow_hidden().bg(t.hover)
      .flex().items_center().justify_center().text_color(t.dim)
      .child(track?.art ? image(track.art).size(size) : svg(`${MOD}/icons/music.svg`).size(size * 0.45));
  }

  artwork(size) {
    const track = this.current();
    return div().id("art").flex_none()
      .when(Boolean(track?.bundle), (el) => el.cursor_pointer()
        .on_click((_e, cx) => cx.spawn(async () => { await backendFor(window()?.platform)?.activate(track); })))
      .child(this.cover(track, size));
  }

  sessionRow(track, selected) {
    const t = theme();
    const playing = Boolean(track.rate);
    return h_flex().id(`session-${track.bundle}`).h(ROW_PX).flex_none().px(6).gap(8).items_center().rounded(6)
      .when(selected, (el) => el.bg(t.selected))
      .when(Boolean(track.pickable), (el) => el.cursor_pointer().hover((s) => s.bg(t.hover))
        .on_click(() => this.pick(track.bundle)))
      .child(this.cover(track, 28))
      .child(v_flex().flex_1().min_w(0)
        .child(div().text_size(12).font_medium().text_color(t.foreground).truncate().child(track.title))
        .child(div().text_size(11).text_color(t.muted).truncate().child(track.app || track.bundle)))
      .child(svg(`${MOD}/icons/${playing ? "play" : "pause"}.svg`).size(10).flex_none()
        .text_color(playing ? t.accent : t.dim));
  }

  renderSessions() {
    const t = theme();
    const current = this.current();
    const note = this.error ?? (this.loading ? "" : "Nothing playing");
    return v_flex().size_full().p(6)
      .child(div().h(28).flex_none().px(6).flex().items_center().text_size(11).text_color(t.dim).child("Music Remote"))
      .children(this.sessions.map((s) => this.sessionRow(s, s === current)))
      .when(!this.sessions.length, (el) => el.child(div().px(6).text_size(12).text_color(t.dim).child(note)));
  }

  message(text) {
    const t = theme();
    return h_flex().size_full().bg(t.chrome).border_t(1).border_color(t.border).px(12).gap(8).items_center()
      .text_size(12).text_color(t.dim)
      .child(svg(`${MOD}/icons/music.svg`).size(14).flex_none())
      .when(!narrow(), (el) => el.child(div().flex_1().min_w(0).truncate().child(text)));
  }

  render() {
    const t = theme();
    if (this.listing) return this.renderSessions();
    this.viewport = globalThis.window.viewport_size();
    const platform = window()?.platform;
    if (platform && !backendFor(platform)) return this.message(`Music Remote has no backend for ${platform} yet`);
    if (this.error) return this.message(`Music Remote: ${this.error}`);
    const track = this.current();
    if (!track) return this.message(this.loading ? "" : "Nothing playing");

    const playing = Boolean(track.rate);
    const toggle = this.button("toggle", playing ? "pause" : "play", 16, "toggle");

    if (narrow()) {
      return v_flex().size_full().bg(t.chrome).border_t(1).border_color(t.border).py(8).gap(6).items_center()
        .child(this.artwork(36)).child(toggle);
    }

    const at = position(track);
    const pct = track.duration ? `${((at / track.duration) * 100).toFixed(2)}%` : "0%";
    const subtitle = [track.artist, track.album].filter(Boolean).join(" — ") || track.app || "";

    return v_flex().size_full().bg(t.chrome).border_t(1).border_color(t.border).px(12).pt(10).pb(6).gap(8)
      .child(h_flex().gap(10).items_center()
        .child(this.artwork(44))
        .child(v_flex().flex_1().min_w(0).gap(2)
          .child(this.marquee("title", track.title, (el) => el.text_size(13).font_medium().text_color(t.foreground)))
          .child(this.marquee("subtitle", subtitle, (el) => el.text_size(12).text_color(t.muted)))))
      .when(Boolean(track.duration), (el) => el.child(v_flex().gap(3)
        .child(div().h(3).w_full().rounded(2).bg(t.border).overflow_hidden()
          .child(div().h_full().w(pct).rounded(2).bg(t.accent)))
        .child(h_flex().justify_between().text_size(10).text_color(t.dim)
          .child(div().child(clock(at))).child(div().child(clock(track.duration))))))
      .child(h_flex().relative().justify_center().items_center().gap(14)
        .child(this.button("previous", "skip-back", 14, "previous"))
        .child(toggle)
        .child(this.button("next", "skip-forward", 14, "next"))
        .when(Boolean(this.volume), (el) => el.child(this.volumeControl()))
        .when(this.sessions.length > 1, (el) => el.child(this.sessionsButton())));
  }
}
