import { describe, expect, it } from "vitest";
import {
  MICROPHONE_WORDS,
  PageSound,
  Resampler,
  SOUND_WORDS,
  icecastMeta,
  icecastStatusUrl,
  icyMeta,
  icyStreamTitle,
  id3Meta,
  interleaveSamples,
  microphoneErrorWords,
  soundErrorWords,
  soundMime,
  type SoundEnvironment,
  type SoundMicrophone,
  type SoundOwner,
  type SoundPlay,
  type SoundRecord,
  type SoundRecorded,
  type SoundReport,
  type SoundSamples,
} from "frameos-wasm";

// A scene's frameos.audio in the browser preview (docs/audio.md "The
// browser"): the runtime hands the page each sound as plain values, and the
// page plays them with an <audio> element and Web Audio
// (frameos/wasm/src/sound.ts). These hold the page's half to what the
// runtime asks, with a stand-in for the browser.

// ------------------------------------------------------------ the stand-in

class FakeParam {
  value = 0;
  setTargetAtTime(value: number) {
    this.value = value;
  }
  setValueAtTime(value: number) {
    this.value = value;
  }
}

class FakeNode {
  gain = new FakeParam();
  frequency = new FakeParam();
  Q = new FakeParam();
  type = "";
  fftSize = 2048;
  channelCount = 2;
  channelCountMode = "max";
  channelInterpretation = "speakers";
  to: FakeNode[] = [];
  constructor(public kind: string) {}
  connect(node: FakeNode) {
    this.to.push(node);
    return node;
  }
  disconnect() {
    this.to = [];
  }
  getFloatTimeDomainData(out: Float32Array) {
    for (let i = 0; i < out.length; i++) out[i] = i === out.length - 1 ? 0.5 : 0;
  }
}

class FakeContext {
  state = "running";
  /** A browser resumes a context only after a click or a key on the page. */
  allowed = true;
  sampleRate = 48000;
  currentTime = 0;
  destination = new FakeNode("destination");
  made: FakeNode[] = [];
  private node(kind: string) {
    const node = new FakeNode(kind);
    this.made.push(node);
    return node;
  }
  createMediaElementSource() {
    return this.node("source");
  }
  createGain() {
    return this.node("gain");
  }
  createChannelSplitter() {
    return this.node("split");
  }
  createChannelMerger() {
    return this.node("merge");
  }
  createAnalyser() {
    return this.node("analyser");
  }
  createBiquadFilter() {
    return this.node("biquad");
  }
  resume() {
    if (this.allowed) this.state = "running";
    return Promise.resolve();
  }
}

class FakeElement {
  src = "";
  crossOrigin: string | null = null;
  preload = "";
  loop = false;
  volume = 1;
  paused = true;
  currentTime = 0;
  duration = NaN;
  readyState = 0;
  error: { code: number } | null = null;
  played = 0;
  private listeners = new Map<string, Array<() => void>>();
  addEventListener(name: string, fn: () => void) {
    this.listeners.set(name, [...(this.listeners.get(name) ?? []), fn]);
  }
  emit(name: string) {
    for (const fn of this.listeners.get(name) ?? []) fn();
  }
  play() {
    this.paused = false;
    this.played++;
    return Promise.resolve();
  }
  pause() {
    this.paused = true;
  }
  load() {}
  removeAttribute(name: string) {
    if (name === "src") this.src = "";
  }
}

/** The microphone as the page opens it: each ask waits for the test to answer it. */
class FakeMicrophone {
  present: SoundMicrophone = { present: true, name: "This browser" };
  asks: Array<{
    heard: (left: Float32Array, right: Float32Array, rate: number) => void;
    open: () => void;
    refuse: (name: string) => void;
  }> = [];
  closed = 0;
  /** What the open microphone hears: a block at `rate`, the same on both sides. */
  hear(samples: number[], rate = 48000) {
    const block = new Float32Array(samples);
    this.asks.at(-1)!.heard(block, block, rate);
  }
}

function fakePage(
  options: { context?: FakeContext | null; origin?: string; protocol?: string; microphone?: FakeMicrophone } = {}
) {
  const context = options.context === undefined ? new FakeContext() : options.context;
  const microphone = options.microphone ?? new FakeMicrophone();
  const elements: FakeElement[] = [];
  const timers: Array<{ fn: () => void; ms: number }> = [];
  const gestures: Array<() => void> = [];
  const revoked: string[] = [];
  let now = 1000;
  let urls = 0;
  const env: SoundEnvironment = {
    createAudioContext: () => context as unknown as AudioContext,
    createElement: () => {
      const element = new FakeElement();
      elements.push(element);
      return element as unknown as HTMLAudioElement;
    },
    createObjectURL: () => `blob:sound-${++urls}`,
    revokeObjectURL: (url) => revoked.push(url),
    fetch: () => Promise.reject(new Error("no network here")),
    now: () => now,
    setTimeout: (fn, ms) => {
      timers.push({ fn, ms });
      return timers.length;
    },
    clearTimeout: () => undefined,
    onGesture: (fn) => gestures.push(fn),
    pageProtocol: () => options.protocol ?? "https:",
    pageOrigin: () => options.origin ?? "https://cloud.example",
    microphone: () => microphone.present,
    openMicrophone: (heard) =>
      new Promise((resolve, reject) => {
        microphone.asks.push({
          heard,
          open: () => resolve({ close: () => microphone.closed++ }),
          refuse: (name) => reject(Object.assign(new Error(name), { name })),
        });
      }),
  };
  return {
    sound: new PageSound(env),
    context,
    microphone,
    elements,
    timers,
    gestures,
    revoked,
    later(ms: number) {
      now += ms;
    },
  };
}

function owner() {
  const reports: Array<{ report: SoundReport; samples: SoundSamples[]; recorded: SoundRecorded[] }> = [];
  const wanted: string[] = [];
  const me: SoundOwner = {
    report: (report, samples, recorded = []) => reports.push({ report, samples, recorded }),
    wantFile: (path) => wanted.push(path),
  };
  return { me, reports, wanted };
}

const radio = (over: Partial<SoundPlay> = {}): SoundPlay => ({
  id: 1,
  key: "internet-radio/radio",
  src: "https://stream.example/radio.mp3",
  start: 0,
  loop: false,
  paused: false,
  analyse: false,
  gain: 0.8,
  preamp: 0,
  bands: [],
  left: 1,
  right: 1,
  ...over,
});

// ------------------------------------------------------------------ the tests

describe("the preview's sound", () => {
  it("plays a stream through its equalizer, balance and gain as the runtime worked them out", () => {
    const page = fakePage();
    const { me } = owner();
    const bands = [
      { hz: 60, q: 1.41, db: 6 },
      { hz: 170, q: 1.41, db: -3 },
    ];
    // preamp -6 dB, as the runtime hands it: a gain.
    page.sound.play(me, [radio({ bands, preamp: 0.5012, left: 1, right: 0.5 })]);
    const element = page.elements[0]!;
    expect(element.src).toBe("https://stream.example/radio.mp3");
    // Asked with CORS so the graph may read it, and nothing sent with it.
    expect(element.crossOrigin).toBe("anonymous");
    expect(element.played).toBe(1);
    const made = page.context!.made;
    const filters = made.filter((node) => node.kind === "biquad");
    expect(filters.map((f) => [f.type, f.frequency.value, f.Q.value, f.gain.value])).toEqual([
      ["peaking", 60, 1.41, 6],
      ["peaking", 170, 1.41, -3],
    ]);
    const gains = made.filter((node) => node.kind === "gain").map((node) => node.gain.value);
    // preamp, left, right, the gain: the runtime's numbers.
    expect(gains).toEqual([0.5012, 1, 0.5, 0.8]);
    element.emit("playing");
    expect(page.sound.reportFor(me).players[0]).toMatchObject({ id: 1, state: "playing" });
  });

  it("waits for a click, and says so, where the browser plays nothing yet", () => {
    const context = new FakeContext();
    context.state = "suspended";
    context.allowed = false;
    const page = fakePage({ context });
    const { me } = owner();
    page.sound.play(me, [radio()]);
    const report = page.sound.reportFor(me);
    expect(report.waiting).toBe(true);
    expect(report.players[0]!.note).toBe(SOUND_WORDS.waiting);
    expect(page.gestures).toHaveLength(1);
    context.allowed = true;
    page.gestures[0]!();
    expect(context.state).toBe("running");
    expect(page.sound.reportFor(me).players[0]!.note).toBeUndefined();
  });

  it("plays a stream whose server sends no CORS headers straight out, and says what it lacks", () => {
    const page = fakePage();
    const { me } = owner();
    page.sound.play(me, [radio({ gain: 0.5, left: 1, right: 0.4 })]);
    const first = page.elements[0]!;
    first.error = { code: 4 };
    first.emit("error");
    const second = page.elements[1]!;
    expect(second.src).toBe("https://stream.example/radio.mp3");
    expect(second.crossOrigin).toBeNull();
    // Its gain alone, the louder side's.
    expect(second.volume).toBeCloseTo(0.5, 6);
    expect(page.sound.reportFor(me).players[0]).toMatchObject({ state: "loading", note: SOUND_WORDS.plain });
  });

  it("refuses the page's own server and says why a stream failed", () => {
    const page = fakePage();
    const { me } = owner();
    page.sound.play(me, [radio({ src: "https://cloud.example/api/frames/1/image" })]);
    expect(page.elements[0]!.src).toBe("");
    expect(page.sound.reportFor(me).players[0]).toMatchObject({ state: "error", error: SOUND_WORDS.ownServer });
    expect(soundErrorWords(4, "http://radio.example/live", "https:")).toBe(SOUND_WORDS.mixed);
    expect(soundErrorWords(2, "https://radio.example/live", "https:")).toBe(SOUND_WORDS.network);
    expect(soundErrorWords(4, "https://radio.example/live", "https:")).toBe(SOUND_WORDS.unsupported);
  });

  it("goes on playing through a preview made again, and stops when none takes it", () => {
    const page = fakePage();
    const before = owner();
    const after = owner();
    page.sound.play(before.me, [radio()]);
    const element = page.elements[0]!;
    element.emit("playing");
    page.sound.release(before.me);
    // The editor's new preview plays the same key and src: the same element.
    page.sound.play(after.me, [radio({ id: 7 })]);
    expect(page.elements).toHaveLength(1);
    expect(page.sound.reportFor(after.me).players).toEqual([expect.objectContaining({ id: 7, state: "playing" })]);
    // Released again and not taken in 2 s: it stops.
    page.sound.release(after.me);
    page.later(2500);
    page.sound.tick();
    expect(element.src).toBe("");
    expect(page.sound.reportFor(after.me).players).toEqual([]);
  });

  it("plays a file of the preview's assets from its bytes, and asks for them again when it let them go", () => {
    const page = fakePage();
    const { me, wanted } = owner();
    const song = radio({ key: "mixtape/player", src: "/srv/assets/music/a.mp3", file: "10:1" });
    page.sound.play(me, [song]);
    expect(wanted).toEqual(["/srv/assets/music/a.mp3"]);
    expect(page.elements[0]!.src).toBe("");
    const tag = id3Tag([
      ["TIT2", "Test tone"],
      ["TPE1", "FrameOS"],
    ]);
    page.sound.play(me, [song], [{ path: "/srv/assets/music/a.mp3", signature: "10:1", data: tag }]);
    expect(page.elements[0]!.src).toBe("blob:sound-1");
    expect(page.sound.reportFor(me).players[0]!.meta).toEqual({ title: "Test tone", artist: "FrameOS" });
    // No sound plays it any more: its bytes go.
    page.sound.play(me, []);
    expect(page.revoked).toEqual(["blob:sound-1"]);
  });

  it("hands the runtime what was heard of a sound whose bars are asked, as much as played since", () => {
    const page = fakePage();
    const { me, reports } = owner();
    page.sound.play(me, [radio({ analyse: true })]);
    page.elements[0]!.emit("playing");
    page.sound.tick();
    page.later(33);
    page.sound.tick();
    const samples = reports[1]!.samples[0]!;
    expect(samples.id).toBe(1);
    // 33 ms at 48 kHz.
    expect(samples.frames).toBe(1584);
    const pcm = new Int16Array(samples.data);
    expect(pcm.length).toBe(1584 * 2);
    expect(pcm[pcm.length - 2]).toBe(Math.round(0.5 * 32767));
    // About 30 a second while bars are asked.
    expect(page.timers.at(-1)?.ms).toBeLessThanOrEqual(34);
  });
});

describe("what a sound says of itself in the preview", () => {
  it("reads a radio's song from its ICY metadata", async () => {
    const metaint = 16;
    const block = new TextEncoder().encode("StreamTitle='Carly Simon - Why';");
    const padded = new Uint8Array(Math.ceil(block.length / 16) * 16);
    padded.set(block);
    const body = new Uint8Array(metaint + 1 + padded.length + 8);
    body[metaint] = padded.length / 16;
    body.set(padded, metaint + 1);
    const response = new Response(body, {
      headers: {
        "content-type": "audio/mpeg",
        "icy-name": "Heart 80s",
        "icy-genre": "Pop/Rock",
        "icy-br": "128",
        "icy-metaint": String(metaint),
        "ice-audio-info": "ice-samplerate=44100;ice-bitrate=128;ice-channels=2",
      },
    });
    expect(await icyMeta(response)).toEqual({
      name: "Heart 80s",
      genre: "Pop/Rock",
      codec: "mp3",
      bitrate: 128,
      rate: 44100,
      channels: 2,
      stream: "Carly Simon - Why",
    });
    expect(icyStreamTitle(new TextEncoder().encode("StreamTitle='';StreamUrl='';"))).toBe("");
  });

  it("reads a station's Icecast status page, and an MP3's ID3 tags", () => {
    expect(icecastStatusUrl("https://radio.example:8443/live.mp3?x=1")).toBe("https://radio.example:8443/status-json.xsl");
    expect(icecastStatusUrl("ftp://radio.example/live")).toBeNull();
    const status = {
      icestats: {
        source: [
          { listenurl: "http://radio.example:8000/other", title: "Other" },
          { listenurl: "http://radio.example:8000/live.mp3", server_name: "Night Harbor FM", title: "Tide Pools - Slow Water" },
        ],
      },
    };
    expect(icecastMeta(status, "https://radio.example/live.mp3")).toMatchObject({
      name: "Night Harbor FM",
      stream: "Tide Pools - Slow Water",
    });
    expect(id3Meta(new ArrayBuffer(4))).toBeNull();
    expect(id3Meta(id3Tag([["TALB", "Tapes"], ["TCON", "(17)"]]))).toEqual({ album: "Tapes", genre: "17" });
  });

  it("knows a file's type by its name and hands samples over as stereo s16", () => {
    expect(soundMime("/srv/assets/a.MP3")).toBe("audio/mpeg");
    expect(soundMime("/srv/assets/a.opus")).toBe("audio/ogg");
    expect(soundMime("/srv/assets/a")).toBe("");
    const pcm = interleaveSamples(new Float32Array([0, 0.5, 2]), new Float32Array([0, -0.5, -2]), 2);
    expect(Array.from(pcm)).toEqual([16384, -16383, 32767, -32767]);
  });
});

/** An ID3v2.3 tag of text frames, Latin-1. */
function id3Tag(frames: Array<[string, string]>): ArrayBuffer {
  const parts: number[] = [];
  for (const [id, text] of frames) {
    const bytes = [0, ...Array.from(new TextEncoder().encode(text))];
    const size = bytes.length;
    parts.push(...Array.from(id).map((c) => c.charCodeAt(0)), (size >>> 24) & 255, (size >>> 16) & 255, (size >>> 8) & 255, size & 255, 0, 0, ...bytes);
  }
  const size = parts.length;
  const header = [0x49, 0x44, 0x33, 3, 0, 0, (size >> 21) & 127, (size >> 14) & 127, (size >> 7) & 127, size & 127];
  return new Uint8Array([...header, ...parts]).buffer;
}

// ------------------------------------------------------------ the microphone

const memo = (over: Partial<SoundRecord> = {}): SoundRecord => ({
  id: 5,
  rate: 16000,
  channels: 1,
  paused: false,
  ...over,
});

/** Lets the page's promise callbacks run. */
const settled = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("the preview's microphone", () => {
  it("tells a preview once that it may record, with nothing playing", () => {
    const page = fakePage();
    const { me, reports } = owner();
    page.sound.play(me, []);
    expect(page.timers).toHaveLength(1);
    page.timers[0]!.fn();
    expect(reports).toHaveLength(1);
    expect(reports[0]!.report.microphone).toEqual({ present: true, name: "This browser" });
    // Told, and nothing plays or records: no more reports.
    expect(page.timers).toHaveLength(1);
    expect(page.microphone.asks).toHaveLength(0);
  });

  it("listens while a recording runs, and hands over what it heard at the recording's rate", async () => {
    const page = fakePage();
    const { me, reports } = owner();
    page.sound.play(me, [], [], [memo()]);
    expect(page.microphone.asks).toHaveLength(1);
    page.sound.tick();
    expect(reports.at(-1)!.report.records).toEqual([{ id: 5, opened: false }]);
    page.microphone.asks[0]!.open();
    await settled();
    expect(page.sound.listening).toBe(true);
    // 4800 frames at 48 kHz: 1600 at 16 kHz, a third as many.
    page.microphone.hear(new Array(4800).fill(0.5));
    page.sound.tick();
    const last = reports.at(-1)!;
    expect(last.report.records).toEqual([{ id: 5, opened: true }]);
    expect(last.recorded).toHaveLength(1);
    expect(last.recorded[0]!.id).toBe(5);
    expect(last.recorded[0]!.frames).toBe(1600);
    const pcm = new Int16Array(last.recorded[0]!.data);
    expect(pcm.length).toBe(1600);
    expect(pcm[0]).toBe(Math.round(0.5 * 32767));
    // Handed over once.
    page.sound.tick();
    expect(reports.at(-1)!.recorded).toEqual([]);
    // Paused, nothing is kept.
    page.sound.play(me, [], [], [memo({ paused: true })]);
    page.microphone.hear(new Array(4800).fill(0.5));
    page.sound.tick();
    expect(reports.at(-1)!.recorded).toEqual([]);
    // Ended: the microphone closes, and the browser's mark with it.
    page.sound.play(me, [], [], []);
    expect(page.microphone.closed).toBe(1);
    expect(page.sound.listening).toBe(false);
  });

  it("two channels stay two", async () => {
    const page = fakePage();
    const { me, reports } = owner();
    page.sound.play(me, [], [], [memo({ rate: 48000, channels: 2 })]);
    page.microphone.asks[0]!.open();
    await settled();
    page.microphone.hear([0.25, 0.25, 0.25, 0.25]);
    page.sound.tick();
    const recorded = reports.at(-1)!.recorded[0]!;
    expect(recorded.frames).toBe(4);
    expect(new Int16Array(recorded.data)).toHaveLength(8);
  });

  it("a recording the browser was not allowed ends with words that say so", async () => {
    const page = fakePage();
    const { me, reports } = owner();
    page.sound.play(me, [], [], [memo()]);
    page.microphone.asks[0]!.refuse("NotAllowedError");
    await settled();
    page.sound.tick();
    expect(reports.at(-1)!.report.records).toEqual([{ id: 5, opened: false, error: MICROPHONE_WORDS.refused }]);
    // The runtime ends it: no microphone is asked for again.
    page.sound.play(me, [], [], []);
    expect(page.microphone.asks).toHaveLength(1);
    // A new one asks again.
    page.sound.play(me, [], [], [memo({ id: 6 })]);
    expect(page.microphone.asks).toHaveLength(2);
  });

  it("a page that may not ask lists no microphone and opens none", () => {
    const microphone = new FakeMicrophone();
    microphone.present = { present: false, name: "" };
    const page = fakePage({ microphone });
    const { me, reports } = owner();
    page.sound.play(me, [], [], [memo()]);
    page.sound.tick();
    expect(reports.at(-1)!.report.microphone).toEqual({ present: false, name: "" });
    expect(reports.at(-1)!.report.records).toEqual([{ id: 5, opened: false, error: MICROPHONE_WORDS.insecure }]);
    expect(microphone.asks).toHaveLength(0);
  });

  it("a preview that goes ends its recordings, and the microphone closes", async () => {
    const page = fakePage();
    const { me } = owner();
    page.sound.play(me, [], [], [memo()]);
    page.microphone.asks[0]!.open();
    await settled();
    page.sound.release(me);
    expect(page.microphone.closed).toBe(1);
  });

  it("says why the microphone did not open", () => {
    expect(microphoneErrorWords({ name: "NotAllowedError" })).toBe(MICROPHONE_WORDS.refused);
    expect(microphoneErrorWords({ name: "NotFoundError" })).toBe(MICROPHONE_WORDS.none);
    expect(microphoneErrorWords({ name: "NotReadableError" })).toBe(MICROPHONE_WORDS.busy);
    expect(microphoneErrorWords({ name: "SecurityError" })).toBe(MICROPHONE_WORDS.insecure);
    expect(microphoneErrorWords({ name: "Odd", message: "no" })).toBe(`${MICROPHONE_WORDS.other}: no`);
  });
});

describe("what the microphone heard, at a recording's rate", () => {
  const ramp = (n: number) => Float32Array.from({ length: n }, (_, i) => i / n);

  it("fewer: each the mean of the samples it stands for", () => {
    const resampler = new Resampler(48000, 16000, 1);
    const block = new Float32Array([0.3, 0.6, 0.9, 0, 0, 0]);
    expect(Array.from(resampler.push(block, block))).toEqual([Math.round(0.6 * 32767), 0]);
  });

  it("as many over a whole second, whatever the blocks", () => {
    for (const [from, to] of [
      [48000, 16000],
      [44100, 16000],
      [44100, 48000],
      [16000, 44100],
      [48000, 48000],
    ] as const) {
      const resampler = new Resampler(from, to, 1);
      let frames = 0;
      for (let at = 0; at < from; at += 4096) {
        const block = ramp(Math.min(4096, from - at));
        frames += resampler.push(block, block).length;
      }
      expect(Math.abs(frames - to), `${from} to ${to}`).toBeLessThanOrEqual(1);
    }
  });

  it("more: the line between two samples", () => {
    const resampler = new Resampler(16000, 32000, 1);
    const block = new Float32Array([0.5, 0.5, 1, 1]);
    // From the sample before the first block (silence), every half step.
    expect(Array.from(resampler.push(block, block))).toEqual(
      [0, 0.25, 0.5, 0.5, 0.5, 0.75, 1, 1].map((v) => Math.round(v * 32767))
    );
  });

  it("one channel of two is their mean; two stay apart", () => {
    const left = new Float32Array([1, 1, 1]);
    const right = new Float32Array([0, 0, 0]);
    expect(Array.from(new Resampler(48000, 16000, 1).push(left, right))).toEqual([Math.round(0.5 * 32767)]);
    expect(Array.from(new Resampler(48000, 16000, 2).push(left, right))).toEqual([32767, 0]);
  });
});
