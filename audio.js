// Reverse Swell: sample work the SDK does not do. LUNA has no "reverse clip" command, so the
// Add On reads the WAV a bounce wrote, flips the samples itself, and uploads a new WAV.
// Pure functions with no DOM and no LUNA, so tests exercise them directly.
//
// Audio is { sampleRate, channels: Float32Array[] } (one array per channel, equal lengths).

const WAVE_FORMAT_PCM = 1;
const WAVE_FORMAT_IEEE_FLOAT = 3;
const WAVE_FORMAT_EXTENSIBLE = 0xfffe;

const SwellAudio = {
  /** Frames in an audio buffer. */
  frames(audio) {
    return audio.channels[0]?.length ?? 0;
  },

  /** Seconds in an audio buffer. */
  seconds(audio) {
    return SwellAudio.frames(audio) / audio.sampleRate;
  },

  /**
   * Decode a RIFF WAV: 16, 24 or 32-bit PCM, or 32 or 64-bit float (LUNA bounces write 32-bit
   * float), plain or WAVE_FORMAT_EXTENSIBLE. Throws on anything else.
   */
  parseWav(input) {
    const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const tag = (at) => String.fromCharCode(bytes[at], bytes[at + 1], bytes[at + 2], bytes[at + 3]);
    if (bytes.length < 12 || tag(0) !== 'RIFF' || tag(8) !== 'WAVE') throw new Error('Not a WAV file');
    let fmt;
    let data;
    for (let at = 12; at + 8 <= bytes.length; ) {
      const id = tag(at);
      const size = view.getUint32(at + 4, true);
      const body = at + 8;
      if (id === 'fmt ') {
        let format = view.getUint16(body, true);
        if (format === WAVE_FORMAT_EXTENSIBLE && size >= 40) format = view.getUint16(body + 24, true);
        fmt = { format, channels: view.getUint16(body + 2, true), sampleRate: view.getUint32(body + 4, true), bits: view.getUint16(body + 14, true) };
      } else if (id === 'data') {
        data = { at: body, size: Math.min(size, bytes.length - body) };
      }
      at = body + size + (size & 1); // chunks are word aligned
    }
    if (!fmt || !data) throw new Error('WAV file has no fmt or data chunk');
    const { format, channels: count, sampleRate, bits } = fmt;
    const width = bits / 8;
    const read = {
      [`${WAVE_FORMAT_PCM}:16`]: (o) => view.getInt16(o, true) / 32768,
      [`${WAVE_FORMAT_PCM}:24`]: (o) => ((view.getUint8(o) | (view.getUint8(o + 1) << 8) | (view.getInt8(o + 2) << 16)) / 8388608),
      [`${WAVE_FORMAT_PCM}:32`]: (o) => view.getInt32(o, true) / 2147483648,
      [`${WAVE_FORMAT_IEEE_FLOAT}:32`]: (o) => view.getFloat32(o, true),
      [`${WAVE_FORMAT_IEEE_FLOAT}:64`]: (o) => view.getFloat64(o, true),
    }[`${format}:${bits}`];
    if (!read) throw new Error(`Unsupported WAV format ${format}, ${bits}-bit`);
    const frameBytes = width * count;
    const frames = Math.floor(data.size / frameBytes);
    const channels = Array.from({ length: count }, () => new Float32Array(frames));
    for (let f = 0; f < frames; f++) {
      const base = data.at + f * frameBytes;
      for (let c = 0; c < count; c++) channels[c][f] = read(base + c * width);
    }
    return { sampleRate, channels };
  },

  /** Encode as a 32-bit float WAV, the format LUNA itself bounces to. */
  encodeWav(audio) {
    const count = audio.channels.length;
    const frames = SwellAudio.frames(audio);
    const dataSize = frames * count * 4;
    const out = new Uint8Array(44 + dataSize);
    const view = new DataView(out.buffer);
    const put = (at, s) => { for (let i = 0; i < 4; i++) out[at + i] = s.charCodeAt(i); };
    put(0, 'RIFF');
    view.setUint32(4, 36 + dataSize, true);
    put(8, 'WAVE');
    put(12, 'fmt ');
    view.setUint32(16, 16, true);
    view.setUint16(20, WAVE_FORMAT_IEEE_FLOAT, true);
    view.setUint16(22, count, true);
    view.setUint32(24, audio.sampleRate, true);
    view.setUint32(28, audio.sampleRate * count * 4, true);
    view.setUint16(32, count * 4, true);
    view.setUint16(34, 32, true);
    put(36, 'data');
    view.setUint32(40, dataSize, true);
    let at = 44;
    for (let f = 0; f < frames; f++) {
      for (let c = 0; c < count; c++, at += 4) view.setFloat32(at, audio.channels[c][f], true);
    }
    return out;
  },

  /** The same audio played backwards. */
  reverse(audio) {
    return { sampleRate: audio.sampleRate, channels: audio.channels.map((ch) => ch.slice().reverse()) };
  },

  /** Frames [from, to) of the audio, clamped to its length. */
  slice(audio, from, to) {
    const n = SwellAudio.frames(audio);
    const a = Math.max(0, Math.min(n, Math.round(from)));
    const b = Math.max(a, Math.min(n, Math.round(to)));
    return { sampleRate: audio.sampleRate, channels: audio.channels.map((ch) => ch.slice(a, b)) };
  },

  /** Two channels: a mono buffer is copied to both sides, a stereo one is left as it is. */
  toStereo(audio) {
    if (audio.channels.length >= 2) return audio;
    const [mono] = audio.channels;
    return { sampleRate: audio.sampleRate, channels: [mono.slice(), mono.slice()] };
  },

  /** Linear fades over `inMs` at the start and `outMs` at the end, in place. Returns the audio. */
  fadeEdges(audio, inMs, outMs) {
    const n = SwellAudio.frames(audio);
    const fi = Math.min(n, Math.round((inMs / 1000) * audio.sampleRate));
    const fo = Math.min(n, Math.round((outMs / 1000) * audio.sampleRate));
    for (const ch of audio.channels) {
      for (let i = 0; i < fi; i++) ch[i] *= i / fi;
      for (let i = 0; i < fo; i++) ch[n - 1 - i] *= i / fo;
    }
    return audio;
  },

  /** Highest absolute sample, 0..1 (more when the float audio clips). */
  peak(audio) {
    let p = 0;
    for (const ch of audio.channels) for (const v of ch) p = Math.max(p, Math.abs(v));
    return p;
  },
};

globalThis.SwellAudio = SwellAudio;
