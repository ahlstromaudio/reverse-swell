// Runs against Luna.MockEngine: no LUNA needed. `npm test`.
// The mock has no audio engine, so bounces are faked with synthetic WAVs (see fakeIo); every
// other step (tracks, plugins, presets, uploads, clips) runs on the mock.
import { describe, expect, it } from 'vitest';
import { Luna } from '@uaudio/luna-builder-sdk';

globalThis.Luna = Luna; // audio.js and logic.js are classic scripts that read the Luna global
await import('../audio.js');
await import('../logic.js');
const A = globalThis.SwellAudio;
const L = globalThis.SwellLogic;

const SR = 48000;
const BEAT = Luna.TICKS_PER_BEAT;
const MAIN = '/sessions/abc/contexts/main';

/** A mono ramp 0..1 over `sec` seconds, so the direction of the audio is easy to check. */
const ramp = (sec, sr = SR) => {
  const n = Math.round(sec * sr);
  const ch = new Float32Array(n);
  for (let i = 0; i < n; i++) ch[i] = i / n;
  return { sampleRate: sr, channels: [ch] };
};

/** A fake effect print: the phrase at 0.5, then a tail decaying from 1 to 0. */
const print = (drySec, tailSec, sr = SR) => {
  const d = Math.round(drySec * sr);
  const t = Math.round(tailSec * sr);
  const ch = new Float32Array(d + t).fill(0.5);
  for (let i = 0; i < t; i++) ch[d + i] = 1 - i / t;
  return { sampleRate: sr, channels: [ch] };
};

async function connected() {
  const engine = new Luna.MockEngine();
  engine.addPlugin('com.uaudio.uadx.plate', { name: 'EMT 140 Plate Reverb', manufacturer: 'Universal Audio', categories: ['Reverb'] });
  engine.addPlugin('com.uaudio.uadx.galaxy', { name: 'Galaxy Tape Echo', manufacturer: 'Universal Audio', categories: ['Delay'] });
  engine.addPlugin('com.thirdparty.vst3.space', { name: 'Big Space', manufacturer: 'Other', categories: ['Fx'] });
  engine.addPlugin('com.uaudio.uadx.1176', { name: 'UA 1176', manufacturer: 'Universal Audio', categories: ['Compressor'] });
  engine.addSession('abc', { name: 'Demo', tracks: ['Vocal', 'Bass'] });
  await engine.settled();
  const luna = await Luna.connect({ port_: engine.port() });
  await luna.plugins.load();
  const session = await luna.session();
  await session.ready();
  await session.musical.ready();
  await Promise.all(session.tracks.items.map((t) => t.effects.load()));
  return { engine, luna, session };
}

const settle = async ({ engine, luna }) => {
  await engine.settled();
  await luna.settled();
};

/**
 * Fake bounces: the first returns the "dry" selection, the second the "wet" print with a
 * tail. Uploads go to the mock for real, and are kept so tests can decode what was sent.
 */
function fakeIo(session, { drySec, tailSec }) {
  const bounces = [];
  const uploads = [];
  return {
    bounces,
    uploads,
    async bounce(channelId, range, recordPoint) {
      bounces.push({ channelId, range, recordPoint });
      const audio = bounces.length === 1 ? ramp(drySec) : A.toStereo(print(drySec, tailSec));
      return { sourceUid: `b${bounces.length}`, bytes: A.encodeWav(audio) };
    },
    async upload(bytes, name) {
      uploads.push({ name, audio: A.parseWav(bytes) });
      const source = await session.uploadFile({ bytes, name });
      return source.id;
    },
  };
}

describe('audio', () => {
  it('round-trips a 32-bit float WAV', () => {
    const audio = { sampleRate: 44100, channels: [new Float32Array([0, 0.5, -1, 0.25]), new Float32Array([1, -0.5, 0, 0.125])] };
    const back = A.parseWav(A.encodeWav(audio));
    expect(back.sampleRate).toBe(44100);
    expect(back.channels.map((c) => [...c])).toEqual(audio.channels.map((c) => [...c]));
  });

  it('reads 16 and 24-bit PCM', () => {
    const wav = (bits, samples) => {
      const w = bits / 8;
      const out = new Uint8Array(44 + samples.length * w);
      const v = new DataView(out.buffer);
      out.set([...'RIFF'].map((c) => c.charCodeAt(0)), 0);
      v.setUint32(4, 36 + samples.length * w, true);
      out.set([...'WAVEfmt '].map((c) => c.charCodeAt(0)), 8);
      v.setUint32(16, 16, true);
      v.setUint16(20, 1, true);
      v.setUint16(22, 1, true);
      v.setUint32(24, 48000, true);
      v.setUint32(28, 48000 * w, true);
      v.setUint16(32, w, true);
      v.setUint16(34, bits, true);
      out.set([...'data'].map((c) => c.charCodeAt(0)), 36);
      v.setUint32(40, samples.length * w, true);
      samples.forEach((s, i) => {
        const at = 44 + i * w;
        if (bits === 16) v.setInt16(at, s, true);
        else { v.setUint8(at, s & 0xff); v.setUint8(at + 1, (s >> 8) & 0xff); v.setInt8(at + 2, s >> 16); }
      });
      return out;
    };
    expect([...A.parseWav(wav(16, [16384, -32768])).channels[0]]).toEqual([0.5, -1]);
    expect([...A.parseWav(wav(24, [4194304, -8388608, -1])).channels[0]]).toEqual([0.5, -1, -1 / 8388608]);
    expect(() => A.parseWav(new Uint8Array(20))).toThrow('Not a WAV');
  });

  it('reverses, slices, fades and makes stereo', () => {
    const a = { sampleRate: 10, channels: [new Float32Array([1, 2, 3, 4, 5])] };
    expect([...A.reverse(a).channels[0]]).toEqual([5, 4, 3, 2, 1]);
    expect([...a.channels[0]]).toEqual([1, 2, 3, 4, 5]); // untouched
    expect([...A.slice(a, 1, 3).channels[0]]).toEqual([2, 3]);
    expect([...A.slice(a, -4, 99).channels[0]]).toEqual([1, 2, 3, 4, 5]);
    const s = A.toStereo(a);
    expect(s.channels.length).toBe(2);
    const f = A.fadeEdges({ sampleRate: 1000, channels: [new Float32Array(10).fill(1)] }, 2, 2);
    expect([...f.channels[0]]).toEqual([0, 0.5, 1, 1, 1, 1, 1, 1, 0.5, 0]);
  });
});

describe('choosing the effect', () => {
  it('sorts installed plugins into reverbs and delays, by category then name', async () => {
    const { luna } = await connected();
    const names = (kind) => L.pluginsOfKind(luna.plugins, kind).map((p) => p.name.value);
    expect(names('reverb')).toEqual(['Big Space', 'EMT 140 Plate Reverb']); // "Space" by name
    expect(names('delay')).toEqual(['Galaxy Tape Echo']);
    expect(names('all')).toHaveLength(4);
  });

  it('offers reverbs and delays already in the session, to reuse their settings', async () => {
    const ctx = await connected();
    const { session, luna } = ctx;
    await session.tracks.byId('Bass').insert('com.uaudio.uadx.1176');
    await session.tracks.byId('Vocal').insert('com.uaudio.uadx.galaxy');
    await settle(ctx);
    const found = L.sessionEffects(session, luna.plugins, 'all');
    expect(found.map((f) => [f.kind, f.channel.id, f.slot.id])).toEqual([['delay', 'Vocal', 'effect_0']]);
    expect(L.sessionEffects(session, luna.plugins, 'reverb')).toEqual([]);
  });
});

describe('selection and placement', () => {
  it('reads the range and track selected in LUNA', async () => {
    const ctx = await connected();
    const { engine, session } = ctx;
    expect(L.selection(session).error).toMatch(/Select a range/);
    engine.setValue(MAIN, 'selection_start', 8 * BEAT);
    engine.setValue(MAIN, 'selection_stop', 12 * BEAT);
    engine.setValue(MAIN, 'selection_tracks', ['Vocal']);
    await settle(ctx);
    expect(L.selection(session)).toEqual({ trackId: 'Vocal', start: 8 * BEAT, stop: 12 * BEAT });
  });

  it('lands each mode where the selection starts (120 BPM)', async () => {
    const { session } = await connected();
    const tl = session.musical.timeline;
    expect(tl.tempoAt(0)).toBe(120); // 1 beat = 0.5 s
    const sel = { start: 8 * BEAT, stop: 12 * BEAT }; // 4 s .. 6 s, a 2 s phrase
    const rendered = 2 + 1; // phrase + a 2-beat (1 s) tail

    // Classic, swell only: the 1 s reversed tail, ending at the phrase.
    expect(L.placement(tl, sel, { mode: 'classic', full: false }, rendered, 2)).toEqual({ startTick: 6 * BEAT, stopTick: 8 * BEAT, fromSec: 0, toSec: 1 });
    // Classic, full: the tail then the pre-echo under the phrase, to its end.
    expect(L.placement(tl, sel, { mode: 'classic', full: true }, rendered, 2)).toEqual({ startTick: 6 * BEAT, stopTick: 12 * BEAT, fromSec: 0, toSec: 3 });
    // Reversed phrase: all 3 s, ending at the phrase.
    expect(L.placement(tl, sel, { mode: 'reverse' }, rendered, 2)).toEqual({ startTick: 2 * BEAT, stopTick: 8 * BEAT, fromSec: 0, toSec: 3 });
  });

  it('trims a swell that would start before the session does', async () => {
    const { session } = await connected();
    const sel = { start: 2 * BEAT, stop: 6 * BEAT }; // starts at 1 s
    const where = L.placement(session.musical.timeline, sel, { mode: 'reverse' }, 3, 2);
    expect(where).toEqual({ startTick: 0, stopTick: 2 * BEAT, fromSec: 2, toSec: 3 });
  });
});

describe('making the swell', () => {
  async function selected(ctx) {
    ctx.engine.setValue(MAIN, 'selection_start', 8 * BEAT);
    ctx.engine.setValue(MAIN, 'selection_stop', 12 * BEAT);
    ctx.engine.setValue(MAIN, 'selection_tracks', ['Vocal']);
    await settle(ctx);
    return L.selection(ctx.session);
  }

  it('classic: reverses, adds the reverb on a temp track, prints, reverses back and places it', async () => {
    const ctx = await connected();
    const { session, engine } = ctx;
    const preset = engine.addPreset('com.uaudio.uadx.plate', 'Big Plate');
    const sel = await selected(ctx);
    const io = fakeIo(session, { drySec: 2, tailSec: 1 });

    const job = await L.prepare(session, io, { sel, mode: 'classic', effect: { pluginId: 'com.uaudio.uadx.plate', presetUid: preset, name: 'EMT 140 Plate Reverb' } });
    await settle(ctx);
    expect(io.bounces[0]).toEqual({ channelId: 'Vocal', range: { startTick: 8 * BEAT, stopTick: 12 * BEAT }, recordPoint: 'post_effects' });
    // The dry audio went up reversed and in stereo.
    const prep = io.uploads[0].audio;
    expect(prep.channels.length).toBe(2);
    expect(prep.channels[0][0]).toBeGreaterThan(0.99);
    expect(job.temp.name.value).toBe('Swell FX (temp)');
    expect(job.slot.pluginId.value).toBe('com.uaudio.uadx.plate');
    expect(job.slot.presetUid.value).toBe(preset);
    const tempClips = session.playlistFor(job.temp).clips.items;
    expect(tempClips.map((c) => [c.start.value, c.stop.value])).toEqual([[8 * BEAT, 12 * BEAT]]);

    const { track, clip, placement } = await L.render(session, io, job, { tailBeats: 2, entryWaitMs: 0 });
    await settle(ctx);
    // The print covers the phrase plus the 2-beat tail.
    expect(io.bounces[1].range).toEqual({ startTick: 8 * BEAT, stopTick: 14 * BEAT });
    expect(placement).toMatchObject({ startTick: 6 * BEAT, stopTick: 8 * BEAT });
    expect(track.name.value).toBe('Vocal Swell');
    expect([clip.start.value, clip.stop.value]).toEqual([6 * BEAT, 8 * BEAT]);
    expect(clip.name.value).toBe('Swell: Vocal (EMT 140 Plate Reverb)');
    // The swell is the print reversed: 1 s, rising toward the phrase.
    const swell = io.uploads[1].audio;
    expect(A.seconds(swell)).toBeCloseTo(1, 3);
    const ch = swell.channels[0];
    expect(ch[Math.round(SR * 0.9)]).toBeGreaterThan(ch[Math.round(SR * 0.1)]);
    // The temporary track is gone.
    // The temporary track is gone, and the Swell track sits right under Vocal.
    expect(session.tracksInOrder.map((t) => t.name.value)).toEqual(['Vocal', 'Vocal Swell', 'Bass']);
  });

  it('reversed-phrase mode with a delay copied from the session, onto an existing Swell track', async () => {
    const ctx = await connected();
    const { session } = ctx;
    const echo = await session.tracks.byId('Bass').insert('com.uaudio.uadx.galaxy');
    await session.newTrack({ name: 'Vocal Swell', stemFormat: 'stereo' });
    const sel = await selected(ctx);
    const io = fakeIo(session, { drySec: 2, tailSec: 2 });

    const job = await L.prepare(session, io, { sel, mode: 'reverse', effect: { copyFrom: echo } });
    // Not reversed before the effect in this mode.
    expect(io.uploads[0].audio.channels[0][0]).toBe(0);
    expect(job.slot.pluginId.value).toBe('com.uaudio.uadx.galaxy');
    expect(echo.pluginId.value).toBe('com.uaudio.uadx.galaxy'); // the original stays

    const { track, clip } = await L.render(session, io, job, { tailBeats: 4, entryWaitMs: 0 });
    await settle(ctx);
    expect(io.bounces[1].range).toEqual({ startTick: 8 * BEAT, stopTick: 16 * BEAT });
    // 2 s phrase + 2 s tail = 4 s = 8 beats, ending where the phrase starts.
    expect([clip.start.value, clip.stop.value]).toEqual([0, 8 * BEAT]);
    expect(session.tracks.items.filter((t) => t.name.value === 'Vocal Swell').map((t) => t.id)).toEqual([track.id]);
  });

  it('cancel throws the temporary track away', async () => {
    const ctx = await connected();
    const { session } = ctx;
    const sel = await selected(ctx);
    const job = await L.prepare(session, fakeIo(session, { drySec: 2, tailSec: 1 }), { sel, mode: 'classic', effect: { pluginId: 'com.uaudio.uadx.plate' } });
    expect(session.tracks.items).toHaveLength(3);
    await L.cancel(job);
    await L.cancel(job);
    await settle(ctx);
    expect(session.tracks.items.map((t) => t.name.value)).toEqual(['Vocal', 'Bass']);
  });
});

describe('where new tracks go', () => {
  async function threeTracks() {
    const engine = new Luna.MockEngine();
    engine.addPlugin('com.uaudio.uadx.plate', { name: 'EMT 140 Plate Reverb', categories: ['Reverb'] });
    engine.addSession('abc', { name: 'Demo', tracks: ['Drums', 'Vocal', 'Bass'] });
    await engine.settled();
    const luna = await Luna.connect({ port_: engine.port() });
    await luna.plugins.load();
    const session = await luna.session();
    await session.ready();
    await session.musical.ready();
    await Promise.all(session.tracks.items.map((t) => t.effects.load()));
    const ctx = { engine, luna, session };
    engine.setValue(MAIN, 'selection_start', 8 * BEAT);
    engine.setValue(MAIN, 'selection_stop', 12 * BEAT);
    engine.setValue(MAIN, 'selection_tracks', ['Vocal']);
    await settle(ctx);
    return ctx;
  }
  const order = (session) => session.tracksInOrder.map((t) => t.name.value);

  it('puts the temp track and the Swell track right under the selected track', async () => {
    const ctx = await threeTracks();
    const { session } = ctx;
    const io = fakeIo(session, { drySec: 2, tailSec: 1 });
    const job = await L.prepare(session, io, { sel: L.selection(session), mode: 'classic', effect: { pluginId: 'com.uaudio.uadx.plate' } });
    await settle(ctx);
    expect(order(session)).toEqual(['Drums', 'Vocal', 'Swell FX (temp)', 'Bass']);
    await L.render(session, io, job, { tailBeats: 2, entryWaitMs: 0 });
    await settle(ctx);
    expect(order(session)).toEqual(['Drums', 'Vocal', 'Vocal Swell', 'Bass']);
  });

  it('keeps new tracks in the selected track\'s folder', async () => {
    const ctx = await threeTracks();
    const { session } = ctx;
    const folder = await session.newFolder({ name: 'Vox', mode: 'container' });
    await session.moveToFolder([session.tracks.byId('Vocal')], folder);
    await settle(ctx);
    const io = fakeIo(session, { drySec: 2, tailSec: 1 });
    const job = await L.prepare(session, io, { sel: L.selection(session), mode: 'classic', effect: { pluginId: 'com.uaudio.uadx.plate' } });
    await settle(ctx);
    expect(job.temp.folderUid.value).toBe(folder.id);
    const { track } = await L.render(session, io, job, { tailBeats: 2, entryWaitMs: 0 });
    await settle(ctx);
    expect(track.folderUid.value).toBe(folder.id);
    const inOrder = session.channelsInOrder.map((c) => c.name.value);
    expect(inOrder.indexOf('Vocal Swell')).toBe(inOrder.indexOf('Vocal') + 1);
  });
});

describe('presets', () => {
  /** An in-memory stand-in for a preference context. */
  const memoryStore = () => {
    const data = new Map();
    return { data, get: async (k) => structuredClone(data.get(k)), set: async (k, v) => void data.set(k, structuredClone(v)) };
  };

  it('saves the plugin, its LUNA preset, its parameters and the swell options, and brings them back', async () => {
    const ctx = await connected();
    const { session, engine } = ctx;
    const big = engine.addPreset('com.uaudio.uadx.plate', 'Big Plate');
    ctx.engine.setValue(MAIN, 'selection_start', 8 * BEAT);
    ctx.engine.setValue(MAIN, 'selection_stop', 12 * BEAT);
    ctx.engine.setValue(MAIN, 'selection_tracks', ['Vocal']);
    await settle(ctx);
    const sel = L.selection(session);

    // Set up a swell and tweak the plugin, as the user would in its window.
    const io = fakeIo(session, { drySec: 2, tailSec: 1 });
    const job = await L.prepare(session, io, { sel, mode: 'classic', effect: { pluginId: 'com.uaudio.uadx.plate', presetUid: big } });
    await job.slot.controls.load();
    await job.slot.controls.get('input').value.set(0.8);
    await settle(ctx);

    const P = globalThis.SwellPresets;
    const lib = P.library(memoryStore());
    const preset = await P.capture(job.slot, { name: 'Vocal plate swell', swell: { mode: 'classic', tailBeats: 8, full: true, kind: 'reverb' } });
    expect(preset).toMatchObject({ pluginId: 'com.uaudio.uadx.plate', presetUid: big, presetName: 'Big Plate', params: { input: 0.8 }, swell: { tailBeats: 8, full: true } });
    expect(preset.params).not.toHaveProperty('bypass');
    const id = await lib.save(preset);
    await L.cancel(job);

    // Saving the same name again replaces it rather than adding a second.
    await lib.save({ ...preset, name: 'vocal plate swell' });
    expect(await lib.list()).toEqual([{ id, name: 'vocal plate swell', pluginName: preset.pluginName }]);

    // Load it into a new swell: the plugin comes back on its preset with the tweak.
    const saved = await lib.get(id);
    const job2 = await L.prepare(session, fakeIo(session, { drySec: 2, tailSec: 1 }), { sel, mode: saved.swell.mode, effect: { pluginId: saved.pluginId, presetUid: saved.presetUid, params: saved.params } });
    await settle(ctx);
    expect(job2.slot.pluginId.value).toBe('com.uaudio.uadx.plate');
    expect(job2.slot.presetUid.value).toBe(big);
    expect(job2.slot.controls.get('input').value.value).toBe(0.8);
    await L.cancel(job2);

    await lib.remove(id);
    expect(await lib.list()).toEqual([]);
    expect(await lib.get(id)).toBeUndefined();
  });

  it('skips saved parameters the plugin no longer has', async () => {
    const ctx = await connected();
    const slot = await ctx.session.tracks.byId('Bass').insert('com.uaudio.uadx.plate');
    const result = await globalThis.SwellPresets.apply(slot, { input: 0.25, gone: 1 });
    await settle(ctx);
    expect(result).toEqual({ applied: 1, missing: ['gone'] });
    expect(slot.controls.get('input').value.value).toBe(0.25);
  });

  it('keeps presets in a LUNA preference context, so every session sees them', async () => {
    const { luna } = await connected();
    const lib = globalThis.SwellPresets.library(luna.preferences.context(globalThis.SwellPresets.PREFS));
    const id = await lib.save({ name: 'Dub throw', pluginId: 'com.uaudio.uadx.galaxy', pluginName: 'Galaxy Tape Echo', params: { input: 0.3 }, swell: { mode: 'reverse', tailBeats: 4 } });
    const again = globalThis.SwellPresets.library(luna.preferences.context(globalThis.SwellPresets.PREFS));
    expect((await again.list()).map((p) => p.name)).toEqual(['Dub throw']);
    expect((await again.get(id)).params).toEqual({ input: 0.3 });
  });
});

describe('Try Another (SDK 3.1.3 undo history)', () => {
  async function swelled(ctx, { swellEntry = true } = {}) {
    const { engine, session } = ctx;
    engine.setValue(MAIN, 'selection_start', 8 * BEAT);
    engine.setValue(MAIN, 'selection_stop', 12 * BEAT);
    engine.setValue(MAIN, 'selection_tracks', ['Vocal']);
    const earlier = engine.addUndoEntry('abc', 'Earlier edit');
    await settle(ctx);
    const io = fakeIo(session, { drySec: 2, tailSec: 1 });
    const job = await L.prepare(session, io, { sel: L.selection(session), mode: 'classic', effect: { pluginId: 'com.uaudio.uadx.plate' } });
    // The mock lists undo entries but does not record one per edit; LUNA does.
    if (swellEntry) engine.addUndoEntry('abc', 'Insert Clip');
    await settle(ctx);
    const out = await L.render(session, io, job, { tailBeats: 2, entryWaitMs: 0 });
    await settle(ctx);
    return { ...out, earlier, job };
  }

  it('notes the undo entries before the swell was set up and after it was placed', async () => {
    const ctx = await connected();
    const { record, earlier, clip, track } = await swelled(ctx);
    expect(record).toMatchObject({ sessionUid: 'abc', beforeUid: earlier, clipId: clip.id, swellTrackId: track.id, createdTrack: true });
    expect(record.afterUid).toBe(ctx.session.undoUid.value);
    expect(record.afterUid).not.toBe(earlier);
    expect(L.tryAnotherProblem(ctx.session, record)).toBe('');
  });

  it('undoes back to before the swell: its clip and the Swell track it made go', async () => {
    const ctx = await connected();
    const { session } = ctx;
    const { record } = await swelled(ctx);
    await L.undoLast(session, record);
    await settle(ctx);
    expect(session.undoUid.value).toBe(record.beforeUid);
    expect(session.tracks.items.map((t) => t.name.value)).toEqual(['Vocal', 'Bass']);
    expect(L.tryAnotherProblem(session, record)).toMatch(/edited after/);
  });

  it('keeps a Swell track that was there before, with its other swells', async () => {
    const ctx = await connected();
    const { session } = ctx;
    const [existing] = await session.newTrack({ name: 'Vocal Swell', stemFormat: 'stereo' });
    await session.insertClip({ trackUid: existing.id, sourceUid: (await session.uploadFile({ bytes: A.encodeWav(ramp(1)), name: 'old.wav' })).id, startTick: 0, stopTick: BEAT, sourceStartNs: 0, sourceStopNs: 1e9, name: 'older swell' });
    await settle(ctx);
    const { record } = await swelled(ctx);
    expect(record.createdTrack).toBe(false);
    await L.undoLast(session, record);
    await settle(ctx);
    const lane = session.playlistFor(session.tracks.byId(existing.id));
    await lane.clips.load();
    expect(lane.clips.items.map((c) => c.name.value)).toEqual(['older swell']);
  });

  it('is off once something else was edited after the swell', async () => {
    const ctx = await connected();
    const { record } = await swelled(ctx);
    ctx.engine.addUndoEntry('abc', 'Volume Change');
    await settle(ctx);
    expect(L.tryAnotherProblem(ctx.session, record)).toMatch(/edited after/);
    await expect(L.undoLast(ctx.session, record)).rejects.toThrow(/edited after/);
    expect(ctx.session.tracks.byId(record.swellTrackId)).toBeDefined();
    expect(L.tryAnotherProblem(ctx.session, null)).toMatch(/Make a swell first/);
  });
});

describe('a run cut off by the window closing', () => {
  async function prepared() {
    const ctx = await connected();
    ctx.engine.setValue(MAIN, 'selection_start', 8 * BEAT);
    ctx.engine.setValue(MAIN, 'selection_stop', 12 * BEAT);
    ctx.engine.setValue(MAIN, 'selection_tracks', ['Vocal']);
    await settle(ctx);
    const io = fakeIo(ctx.session, { drySec: 2, tailSec: 1 });
    const job = await L.prepare(ctx.session, io, { sel: L.selection(ctx.session), mode: 'classic', effect: { pluginId: 'com.uaudio.uadx.plate' } });
    await settle(ctx);
    return { ...ctx, io, job };
  }

  it('finds the temporary track an interrupted run left behind', async () => {
    const ctx = await prepared();
    expect(L.leftovers(ctx.session).map((t) => t.id)).toEqual([ctx.job.temp.id]);
  });

  it('keeps the prepared job as plain data and picks it up again, ready to render', async () => {
    const ctx = await prepared();
    const saved = JSON.parse(JSON.stringify(L.jobRecord(ctx.job, ctx.session)));
    const job = await L.resumeJob(ctx.session, saved);
    expect(job.temp.id).toBe(ctx.job.temp.id);
    expect(job.slot.pluginId.value).toBe('com.uaudio.uadx.plate');
    expect(job).toMatchObject({ sel: ctx.job.sel, mode: 'classic', drySec: ctx.job.drySec, prepUid: ctx.job.prepUid });
    const { clip } = await L.render(ctx.session, ctx.io, job, { tailBeats: 2, entryWaitMs: 0 });
    await settle(ctx);
    expect([clip.start.value, clip.stop.value]).toEqual([6 * BEAT, 8 * BEAT]);
    expect(L.leftovers(ctx.session)).toEqual([]);
  });

  it('does not pick up a job from another session or whose track is gone', async () => {
    const ctx = await prepared();
    const saved = L.jobRecord(ctx.job, ctx.session);
    expect(await L.resumeJob(ctx.session, { ...saved, sessionUid: 'other' })).toBeUndefined();
    await L.cancel(ctx.job);
    await settle(ctx);
    expect(await L.resumeJob(ctx.session, saved)).toBeUndefined();
  });

  it('cleans up leftover temporary tracks', async () => {
    const ctx = await prepared();
    expect(await L.cleanUp(ctx.session)).toBe(1);
    await settle(ctx);
    expect(L.leftovers(ctx.session)).toEqual([]);
    expect(ctx.session.tracks.items.map((t) => t.name.value)).toEqual(['Vocal', 'Bass']);
  });
});

describe('Undo All, and Try Another setting up the new effect', () => {
  async function swelled(ctx) {
    const { engine, session } = ctx;
    engine.setValue(MAIN, 'selection_start', 8 * BEAT);
    engine.setValue(MAIN, 'selection_stop', 12 * BEAT);
    engine.setValue(MAIN, 'selection_tracks', ['Vocal']);
    engine.addUndoEntry('abc', 'Earlier edit');
    await settle(ctx);
    const io = fakeIo(session, { drySec: 2, tailSec: 1 });
    const job = await L.prepare(session, io, { sel: L.selection(session), mode: 'classic', effect: { pluginId: 'com.uaudio.uadx.plate' } });
    engine.addUndoEntry('abc', 'Insert Clip'); // the entry LUNA records; the mock does not
    await settle(ctx);
    const out = await L.render(session, io, job, { tailBeats: 2, entryWaitMs: 0 });
    await settle(ctx);
    return { ...out, io };
  }
  const names = (session) => session.tracks.items.map((t) => t.name.value);

  it('steps back through the undo history while the swell is the newest edit', async () => {
    const ctx = await connected();
    const { record } = await swelled(ctx);
    expect(L.undoAllProblem(ctx.session, record)).toBe('');
    expect(await L.undoAll(ctx.session, record)).toEqual({ swell: 'undone', temps: 0 });
    await settle(ctx);
    expect(ctx.session.undoUid.value).toBe(record.beforeUid);
    expect(names(ctx.session)).toEqual(['Vocal', 'Bass']);
    expect(L.undoAllProblem(ctx.session, record)).toMatch(/already gone/);
  });

  it('after a later edit, deletes the Swell track it made (and nothing else) without undoing', async () => {
    const ctx = await connected();
    const { record } = await swelled(ctx);
    const later = ctx.engine.addUndoEntry('abc', 'Volume Change');
    await settle(ctx);
    expect(await L.removeLast(ctx.session, record)).toBe('deleted');
    await settle(ctx);
    expect(names(ctx.session)).toEqual(['Vocal', 'Bass']);
    expect(ctx.session.undoUid.value).toBe(later);
  });

  it('after a later edit, deletes only the clip from a Swell track with other swells on it', async () => {
    const ctx = await connected();
    const { record, track } = await swelled(ctx);
    const src = await ctx.session.uploadFile({ bytes: A.encodeWav(ramp(1)), name: 'mine.wav' });
    await ctx.session.insertClip({ trackUid: track.id, sourceUid: src.id, startTick: 20 * BEAT, stopTick: 21 * BEAT, sourceStartNs: 0, sourceStopNs: 1e9, name: 'kept' });
    ctx.engine.addUndoEntry('abc', 'Insert Clip'); // the user's own edit since the swell
    await settle(ctx);
    expect(await L.removeLast(ctx.session, record)).toBe('deleted');
    await settle(ctx);
    const lane = ctx.session.playlistFor(ctx.session.tracks.byId(track.id));
    await lane.clips.load();
    expect(lane.clips.items.map((c) => c.name.value)).toEqual(['kept']);
  });

  it('also removes a swell being set up and leftover temporary tracks', async () => {
    const ctx = await connected();
    const { session, engine } = ctx;
    engine.setValue(MAIN, 'selection_start', 8 * BEAT);
    engine.setValue(MAIN, 'selection_stop', 12 * BEAT);
    engine.setValue(MAIN, 'selection_tracks', ['Vocal']);
    await settle(ctx);
    expect(L.undoAllProblem(session, null, null)).toMatch(/Nothing to undo/);
    const io = fakeIo(session, { drySec: 2, tailSec: 1 });
    const job = await L.prepare(session, io, { sel: L.selection(session), mode: 'classic', effect: { pluginId: 'com.uaudio.uadx.plate' } });
    await session.newTrack({ name: 'Swell FX (temp) 2' }); // left by an earlier run
    await settle(ctx);
    expect(L.undoAllProblem(session, null, job)).toBe('');
    expect(await L.undoAll(session, null, job)).toEqual({ swell: 'gone', temps: 1 });
    await settle(ctx);
    expect(names(session)).toEqual(['Vocal', 'Bass']);
  });

  it('Try Another: the new effect is set up on a fresh temp track, then lands where the old swell was', async () => {
    const ctx = await connected();
    const { session } = ctx;
    const { record, clip: old, track } = await swelled(ctx);
    await track.name.set('My Swells'); // renamed by the user: still the same track
    await settle(ctx);
    expect(await L.removeLast(session, record)).toBe('undone');
    await settle(ctx);
    // undoTo would take the Swell track the swell made; in the mock it stays, renamed. Both work:
    const keep = session.tracks.byId(record.swellTrackId) ? record.swellTrackId : undefined;
    const io = fakeIo(session, { drySec: 2, tailSec: 1 });
    const job = await L.prepare(session, io, { sel: record.sel, mode: 'classic', effect: { pluginId: 'com.uaudio.uadx.galaxy' } });
    if (keep) job.replaces = { swellTrackId: keep };
    await settle(ctx);
    // A fresh temp track with the new plugin in its first, empty slot: no plugin swapped in place.
    expect(job.temp.id).not.toBe(record.swellTrackId);
    expect(job.slot.pluginId.value).toBe('com.uaudio.uadx.galaxy');
    expect(L.jobRecord(job, session).replaces).toEqual(job.replaces);
    const { clip, track: on } = await L.render(session, io, job, { tailBeats: 2, entryWaitMs: 0 });
    await settle(ctx);
    expect([clip.start.value, clip.stop.value]).toEqual([old.start.value ?? 6 * BEAT, old.stop.value ?? 8 * BEAT]);
    if (keep) expect(on.id).toBe(keep);
    else expect(on.name.value).toBe('Vocal Swell');
  });

  it('keeps the last swell in the session, outside the undo history', async () => {
    const ctx = await connected();
    const before = ctx.session.undoUid.value;
    await L.remember(ctx.session, { clipId: 'c1' });
    await settle(ctx);
    expect(await L.recall(ctx.session)).toEqual({ clipId: 'c1' });
    expect(ctx.session.undoUid.value).toBe(before);
    await L.remember(ctx.session, null);
    expect(await L.recall(ctx.session)).toBeUndefined();
  });
});
