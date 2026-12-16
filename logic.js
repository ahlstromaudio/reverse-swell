// Reverse Swell: engine logic with no DOM, so tests can run it against Luna.MockEngine.
//
// What it does, on the audio selected in LUNA:
//   1. Bounce the selected track over the selection (post-inserts, pre-fader).
//   2. "Classic" mode reverses that audio first; "Reversed phrase" mode does not.
//   3. Put it on a temporary stereo track with the chosen reverb or delay: a fresh plugin
//      (optionally on a preset) or a copy of one already in the session, with its settings.
//      The user can open the plugin's window and audition before rendering.
//   4. Bounce the temporary track over the selection plus a tempo-synced tail, reverse the
//      result, and place it on a "Swell" track so it lands exactly where the selection starts.
//
// Classic is the studio trick: reverse, add reverb, reverse back, so the effect swells up
// into the phrase, which still plays forwards. LUNA has no reverse command, so the Add On
// flips the samples itself (audio.js) and uploads the new file.

const ADD_ON_ID = 'com.connor.reverse-swell';
const NS = 1e9;

/** The temporary track an effect is printed on. One left in a session is from an interrupted run. */
const TEMP_NAME = 'Swell FX (temp)';

const REVERB = /reverb|verb\b|plate|hall\b|chamber|spring|room\b|ambien|space/i;
const DELAY = /delay|echo|tape ?echo|ping ?pong/i;

const SwellLogic = {
  ADD_ON_ID,
  TEMP_NAME,

  /** Tail lengths offered, in beats (quarter notes, tempo synced). */
  TAILS: [
    { beats: 1, label: '1 beat' },
    { beats: 2, label: '2 beats' },
    { beats: 4, label: '1 bar (4 beats)' },
    { beats: 8, label: '2 bars' },
    { beats: 16, label: '4 bars' },
  ],

  /**
   * 'reverb', 'delay' or undefined for a plugin, from LUNA's categories first and its name
   * second. Category names are matched loosely: plugin makers spell them differently.
   */
  kindOf(plugin) {
    const cats = (plugin.categories ?? []).join(' ');
    if (REVERB.test(cats)) return 'reverb';
    if (DELAY.test(cats)) return 'delay';
    const name = `${plugin.name?.value ?? ''} ${(plugin.manifest?.value?.short_names ?? []).join(' ')}`;
    if (DELAY.test(name)) return 'delay';
    if (REVERB.test(name)) return 'reverb';
    return undefined;
  },

  /** Installed plugins of a kind ('reverb' | 'delay' | 'all'), by name. */
  pluginsOfKind(plugins, kind) {
    return plugins.items
      .filter((p) => p.installed.value !== false)
      .filter((p) => kind === 'all' || SwellLogic.kindOf(p) === kind)
      .sort((a, b) => (a.name.value ?? '').localeCompare(b.name.value ?? ''));
  },

  /**
   * Reverbs and delays already on inserts in this session, so the user can reuse one with
   * the settings they dialled in: [{ channel, slot, label, kind }].
   */
  sessionEffects(session, catalog, kind) {
    const out = [];
    for (const channel of [...session.tracks.items, ...session.buses.items]) {
      for (const slot of channel.loadedEffects) {
        const plugin = catalog.byId(slot.pluginId.value ?? '');
        const k = plugin ? SwellLogic.kindOf(plugin) : undefined;
        if (!k || (kind !== 'all' && k !== kind)) continue;
        const name = slot.pluginName.value || plugin?.name.value || slot.pluginId.value;
        const preset = slot.presetName.value ? ` · ${slot.presetName.value}` : '';
        out.push({ channel, slot, kind: k, label: `${channel.name.value ?? channel.id}: ${name}${preset}` });
      }
    }
    return out;
  },

  /** What is selected in LUNA: { trackId, start, stop } in ticks, or a reason it can't be used. */
  selection(session) {
    const ctx = session.context;
    const start = ctx.selectionStart.value;
    const stop = ctx.selectionStop.value;
    const tracks = ctx.selectionTracks.value ?? [];
    const trackId = tracks.find((id) => session.tracks.byId(id)) ?? session.focusedTrack.value?.id;
    if (start == null || stop == null || stop <= start) return { error: 'Select a range of audio in LUNA first.' };
    if (!trackId) return { error: 'Select the audio track to swell.' };
    const track = session.tracks.byId(trackId);
    if (track?.trackType?.value && track.trackType.value !== 'audio') return { error: `"${track.name.value}" is not an audio track.` };
    return { trackId, start, stop };
  },

  /** The tick the tail ends on: `beats` quarter notes after the selection's end. */
  tailEndTick(sel, beats) {
    return sel.stop + beats * Luna.TICKS_PER_BEAT;
  },

  /**
   * Where the finished swell goes, from the rendered (already reversed) audio's length.
   * Placement is in seconds through the tempo map, so the clip plays unstretched.
   *
   *   classic, swell only: the reversed tail alone, ending where the selection starts.
   *   classic, full:       the tail plus the pre-echo under the phrase, ending at its end.
   *   reversed phrase:     the whole reversed phrase and tail, ending where the selection starts.
   *
   * Returns { startTick, stopTick, fromSec, toSec }: the clip on the timeline and the part
   * of the reversed file it plays. A swell that would start before the session start is
   * trimmed at the front.
   */
  placement(timeline, sel, { mode, full }, renderedSec, drySec) {
    const selStartSec = timeline.seconds(sel.start);
    const tailSec = Math.max(0, renderedSec - drySec);
    let fromSec = 0;
    let toSec;
    let startSec;
    if (mode === 'classic') {
      toSec = full ? renderedSec : tailSec;
      startSec = selStartSec - tailSec;
    } else {
      toSec = renderedSec;
      startSec = selStartSec - renderedSec;
    }
    if (startSec < 0) {
      fromSec = -startSec;
      startSec = 0;
    }
    const startTick = Math.round(timeline.tickAtSeconds(startSec));
    const stopTick = Math.round(timeline.tickAtSeconds(startSec + (toSec - fromSec)));
    return { startTick, stopTick, fromSec, toSec };
  },

  /** A name for the clip: "Swell: Lead Vocal (EMT 140)". */
  clipName(trackName, effectName, mode) {
    return `${mode === 'classic' ? 'Swell' : 'Rev'}: ${trackName}${effectName ? ` (${effectName})` : ''}`;
  },

  // ---- I/O: bouncing to bytes and uploading. Tests replace these with fakes. ----

  /** Real I/O against LUNA: bounce a channel and read back the WAV it wrote. */
  lunaIo(luna, session, addOnId = ADD_ON_ID) {
    return {
      async bounce(channelId, range, recordPoint, onProgress) {
        const { render, fileUids } = await session.bounce({ channelUids: [channelId], range, recordPoint, name: 'Reverse Swell' });
        const off = onProgress ? render.progress.onChange(() => onProgress(render.progress.value ?? 0)) : undefined;
        try {
          await render.done();
        } finally {
          off?.();
        }
        const source = await SwellLogic.waitForSource(session, fileUids[0]);
        const path = (await source.filePath()) ?? session.sourcePath(source);
        if (!path) throw new Error('LUNA did not say where the bounce was written.');
        const url = await luna.gui.serveMediaFile(addOnId, path);
        const res = await fetch(url);
        if (!res.ok) throw new Error(`Could not read the bounce (${res.status}).`);
        return { sourceUid: source.id, bytes: new Uint8Array(await res.arrayBuffer()) };
      },
      async upload(bytes, name) {
        const source = await session.uploadFile({ bytes, name });
        return source.id;
      },
    };
  },

  /** Wait for a bounced file to be listed among the session's sources. */
  async waitForSource(session, uid, timeoutMs = 30_000) {
    const sources = session.sources;
    if (!sources) throw new Error('The session has no file list yet.');
    await sources.load();
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const found = sources.byId(uid);
      if (found) return found;
      if (Date.now() > deadline) throw new Error('The bounce never showed up in the session.');
      await sources.reload();
      if (!sources.byId(uid)) await new Promise((r) => setTimeout(r, 100));
    }
  },

  // ---- The two steps the UI runs: prepare, then render (or cancel). ----

  /**
   * Step 1. Bounce the selection, reverse it for classic mode, and set up the temporary track
   * with the effect. Returns the job to pass to render() or cancel().
   *
   * effect: { pluginId, presetUid?, name? } for a fresh plugin, or { copyFrom: Effect, name? } to
   * reuse one. `name` labels the clip when LUNA has not named the slot.
   */
  async prepare(session, io, { sel, mode, effect, onStatus = () => {} }) {
    const track = session.tracks.byId(sel.trackId);
    if (!track) throw new Error('The selected track is gone.');
    const range = { startTick: sel.start, stopTick: sel.stop };
    // Where LUNA's undo history stands before this swell, for Try Another.
    await session.undoHistory?.load().catch(() => undefined);
    const beforeUid = SwellLogic.undoPoint(session);

    onStatus('Bouncing the selection…');
    const dry = await io.bounce(track.id, range, 'post_effects', (p) => onStatus(`Bouncing the selection… ${Math.round(p * 100)}%`));
    let audio = SwellAudio.toStereo(SwellAudio.parseWav(dry.bytes));
    const drySec = SwellAudio.seconds(audio);
    if (mode === 'classic') audio = SwellAudio.reverse(audio);
    const prepUid = await io.upload(SwellAudio.encodeWav(audio), `${track.name.value ?? 'Audio'} ${mode === 'classic' ? 'reversed' : 'dry'}.wav`);

    onStatus('Setting up the effect…');
    const temp = await SwellLogic.newTrackUnder(session, track, { name: TEMP_NAME, stemFormat: 'stereo', makeNameUnique: true });
    try {
      await session.insertClip({ trackUid: temp.id, sourceUid: prepUid, startTick: sel.start, stopTick: sel.stop, sourceStartNs: 0, sourceStopNs: Math.round(drySec * NS), name: 'Swell source' });
      await temp.effects.load();
      let slot;
      if (effect.copyFrom) {
        slot = temp.effectSlots.find((s) => s.isEmpty);
        await effect.copyFrom.copyTo(slot);
      } else {
        slot = await temp.insert(effect.pluginId, effect.presetUid ? { presetUid: effect.presetUid } : undefined);
        if (!slot) throw new Error('Could not load the plugin.');
        if (effect.params) {
          onStatus('Restoring the plugin settings…');
          await SwellPresets.apply(slot, effect.params);
        }
      }
      onStatus('');
      return { sel, mode, drySec, temp, slot, trackId: track.id, trackName: track.name.value ?? '', effectName: slot.pluginName.value || effect.name || '', prepUid, beforeUid };
    } catch (e) {
      await temp.delete().catch(() => undefined);
      throw e;
    }
  },

  /**
   * Step 2. Print the temporary track with its tail, reverse it, and place the swell on a
   * "Swell" track. Removes the temporary track. Returns { track, clip, placement }.
   */
  async render(session, io, job, { tailBeats, full = false, onStatus = () => {}, entryWaitMs = 2000 }) {
    // Try Another: the new swell goes on the track the old one was on, if it is still there.
    const keepOn = job.replaces?.swellTrackId ? session.tracks.byId(job.replaces.swellTrackId) : undefined;
    const { sel, mode, temp, slot } = job;
    if (slot.editorOpen?.value) await slot.closeEditor({ wait: false }).catch(() => undefined);
    const tailEnd = SwellLogic.tailEndTick(sel, tailBeats);

    onStatus('Printing the effect…');
    const wet = await io.bounce(temp.id, { startTick: sel.start, stopTick: tailEnd }, 'post_effects', (p) => onStatus(`Printing the effect… ${Math.round(p * 100)}%`));
    const printed = SwellAudio.parseWav(wet.bytes);
    const reversed = SwellAudio.reverse(printed);
    const renderedSec = SwellAudio.seconds(reversed);
    const where = SwellLogic.placement(session.musical.timeline, sel, { mode, full }, renderedSec, job.drySec);
    const sr = reversed.sampleRate;
    const piece = SwellAudio.slice(reversed, where.fromSec * sr, where.toSec * sr);
    SwellAudio.fadeEdges(piece, 5, mode === 'classic' && !full ? 3 : 10);

    onStatus('Placing the swell…');
    const name = SwellLogic.clipName(job.trackName, job.effectName, mode);
    const swellUid = await io.upload(SwellAudio.encodeWav(piece), `${name}.wav`);
    const source = session.tracks.byId(job.trackId) ?? { id: job.trackId, name: { value: job.trackName } };
    const createdTrack = !keepOn && !session.tracks.items.some((t) => t.name.value === SwellLogic.swellTrackName(source.name?.value));
    const target = keepOn ?? await SwellLogic.swellTrack(session, source);
    const clip = await session.insertClip({
      trackUid: target.id,
      sourceUid: swellUid,
      startTick: where.startTick,
      stopTick: where.stopTick,
      sourceStartNs: 0,
      sourceStopNs: Math.round(SwellAudio.seconds(piece) * NS),
      name,
    });
    await SwellLogic.cancel(job);
    onStatus('');
    // LUNA records each edit's undo entry as it lands; let the last one show before reading it.
    const beforeUid = job.beforeUid ?? Luna.UNDO_ORIGIN_UID;
    await Luna.settle(() => SwellLogic.undoPoint(session) !== beforeUid, 'undo entry', { timeoutMs: entryWaitMs }).catch(() => undefined);
    if (entryWaitMs) await new Promise((r) => setTimeout(r, 150));
    const record = {
      sessionUid: session.id,
      beforeUid,
      afterUid: SwellLogic.undoPoint(session),
      clipId: clip.id,
      swellTrackId: target.id,
      createdTrack,
      sel: job.sel,
      trackId: job.trackId,
      effectName: job.effectName,
    };
    return { track: target, clip, placement: where, record };
  },

  // ---- Try Another (SDK 3.1.3: session.undoHistory and session.undoTo) ----

  /** The current undo entry: the one the next undo would undo, or the origin when there is none. */
  undoPoint(session) {
    return session.undoUid?.value ?? Luna.UNDO_ORIGIN_UID;
  },

  /**
   * Why Try Another can't swap the last swell now, or '' when it can: only while the newest
   * undo entry is still the swell's own, so it never undoes something the user did since.
   */
  tryAnotherProblem(session, record) {
    if (!record || !session || record.sessionUid !== session.id) return 'Make a swell first.';
    if (SwellLogic.undoPoint(session) !== record.afterUid) return 'Something was edited after the last swell, so Try Another is off (it would undo that too). Set up a new swell instead.';
    const history = session.undoHistory;
    if (record.beforeUid !== Luna.UNDO_ORIGIN_UID && history?.items.length && !history.byId(record.beforeUid)) {
      return "LUNA's undo history no longer goes back to before the last swell.";
    }
    return '';
  },

  /**
   * Undo the last swell in one step back through LUNA's history (`session.undoTo`), to the
   * entry just before it was set up: its clip, a Swell track it made, and the temporary track's
   * steps all go. The files it uploaded stay in the session (LUNA can't delete a source). If
   * the clip, or a Swell track it made that is now empty, is still listed, it is deleted.
   */
  async undoLast(session, record) {
    const why = SwellLogic.tryAnotherProblem(session, record);
    if (why) throw new Error(why);
    await session.undoTo(record.beforeUid);
    const lane = () => { const t = session.tracks.byId(record.swellTrackId); return t && session.playlistFor(t); };
    const clipLeft = () => lane()?.clips.byId(record.clipId);
    await Luna.settle(() => !clipLeft(), 'swell undone', {
      timeoutMs: 3000,
      refresh: async () => { await session.tracks.reload(); await lane()?.clips.reload(); },
    }).catch(() => undefined);
    const clip = clipLeft();
    if (clip) await clip.delete();
    const track = session.tracks.byId(record.swellTrackId);
    if (record.createdTrack && track) {
      const l = session.playlistFor(track);
      await l?.clips.load();
      if (!l || l.clips.items.length === 0) await track.delete();
    }
  },

  // ---- A run cut off by the window closing (LUNA 3.1.3 unloads a closed window) ----

  /** Temporary tracks left in the session by a swell that never finished. */
  leftovers(session) {
    return session.tracks.items.filter((t) => (t.name.value ?? '').startsWith(TEMP_NAME));
  },

  /** A prepared job as plain data, kept in a preference so a reopened window can pick it up. */
  jobRecord(job, session) {
    return {
      sessionUid: session.id,
      tempId: job.temp.id,
      sel: job.sel,
      mode: job.mode,
      drySec: job.drySec,
      trackId: job.trackId,
      trackName: job.trackName,
      effectName: job.effectName,
      prepUid: job.prepUid,
      beforeUid: job.beforeUid,
      replaces: job.replaces,
    };
  },

  /**
   * The job a kept record describes, if its temporary track is still here with its effect:
   * ready to render again. `undefined` when it can't be picked up.
   */
  async resumeJob(session, rec) {
    if (!rec || rec.sessionUid !== session.id) return undefined;
    const temp = session.tracks.byId(rec.tempId);
    if (!temp) return undefined;
    await temp.effects.load();
    const slot = temp.loadedEffects[0];
    if (!slot) return undefined;
    const { tempId, sessionUid, ...rest } = rec;
    return { ...rest, temp, slot };
  },

  // ---- Removing the last swell: Undo All, and the first step of Try Another ----

  /** The last swell's clip, if it is still on its track. */
  swellClip(session, record) {
    const track = record && session.tracks.byId(record.swellTrackId);
    return track && session.playlistFor(track)?.clips.byId(record.clipId);
  },

  /**
   * Remove the last swell. While it is still the newest thing in LUNA's undo history this is
   * one step back through it (`undoTo`), which also takes back its Swell track (if it made one)
   * and its temporary track's steps. Once something else was edited, LUNA's undo can't skip
   * over that, so the swell is deleted as a new edit, one undo step, and later edits stay: its
   * Swell track if the swell made it and holds nothing else, else just its clip. Resolves to
   * 'undone', 'deleted' or 'gone' (nothing left to remove).
   */
  async removeLast(session, record, { deadlineMs = 10_000 } = {}) {
    if (!record || record.sessionUid !== session.id) return 'gone';
    const clip = SwellLogic.swellClip(session, record);
    if (!clip) return 'gone';
    if (!SwellLogic.tryAnotherProblem(session, record)) {
      await SwellLogic.undoLast(session, record);
      return 'undone';
    }
    const track = session.tracks.byId(record.swellTrackId);
    const lane = session.playlistFor(track);
    await lane.clips.load();
    const alone = record.createdTrack && lane.clips.items.every((c) => c.id === record.clipId);
    await SwellLogic.withDeadline(session, 'removing the swell', () => (alone ? track.delete() : clip.delete()), deadlineMs);
    return 'deleted';
  },

  /** Why Undo All has nothing to do, or '' when it has. */
  undoAllProblem(session, record, job) {
    if (!session) return 'Open a session in LUNA.';
    if (job || SwellLogic.leftovers(session).length) return '';
    if (!record || record.sessionUid !== session.id) return 'Nothing to undo: make a swell first.';
    if (!SwellLogic.swellClip(session, record)) return 'The last swell is already gone.';
    return '';
  },

  /**
   * Undo All: remove everything the Add On did for its most recent swell: a swell being set up
   * (its temporary track), the last placed swell (see removeLast), and any temporary track an
   * interrupted run left. Resolves to { swell: 'undone' | 'deleted' | 'gone', temps: n }.
   */
  async undoAll(session, record, job) {
    const why = SwellLogic.undoAllProblem(session, record, job);
    if (why) throw new Error(why);
    const jobTemp = job?.temp?.id;
    if (job) await SwellLogic.cancel(job);
    const swell = await SwellLogic.removeLast(session, record);
    const temps = await SwellLogic.cleanUp(session, SwellLogic.leftovers(session).filter((t) => t.id !== jobTemp));
    return { swell, temps };
  },

  /** Run one edit, giving up past `deadlineMs`, then ending any transaction it left open. */
  async withDeadline(session, what, fn, deadlineMs) {
    let timer;
    try {
      return await Promise.race([
        fn(),
        new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`LUNA did not answer within ${deadlineMs / 1000} s while ${what}, so it was stopped.`)), deadlineMs); }),
      ]);
    } catch (e) {
      await session.abortTransaction().catch(() => undefined);
      throw e;
    } finally {
      clearTimeout(timer);
    }
  },

  // ---- The last swell's record, kept in the session (survives the window closing) ----

  MEMORY: 'com.connor.reverse-swell.last',

  /** Keep `value` (or null to forget) in the session's storage, outside the undo history. */
  async remember(session, value) {
    const store = session.storage.context(SwellLogic.MEMORY);
    await store.load();
    const has = (store.records.value ?? []).includes('last');
    if (value == null) { if (has) await store.remove('last'); return; }
    if (has) await store.set('last', 'value', value);
    else await store.add('last', 'value', value);
  },

  async recall(session) {
    const store = session.storage.context(SwellLogic.MEMORY);
    await store.load();
    if (!(store.records.value ?? []).includes('last')) return undefined;
    return store.value('last', 'value').value ?? undefined;
  },

  /** Delete leftover temporary tracks. Resolves to how many went. */
  async cleanUp(session, tracks = SwellLogic.leftovers(session)) {
    let n = 0;
    for (const t of tracks) {
      if (t.disposed || !session.tracks.byId(t.id)) continue;
      await t.delete();
      n++;
    }
    return n;
  },

  /** The name of the track a source track's swells go on: "Lead Vocal Swell". */
  swellTrackName(trackName) {
    return `${trackName || 'Audio'} Swell`;
  },

  /**
   * The track a source track's swells go on: its existing "<name> Swell" track, else a new
   * stereo one placed right under the source track, so each swell sits next to its phrase.
   */
  async swellTrack(session, source) {
    const name = SwellLogic.swellTrackName(source.name?.value);
    const existing = session.tracks.items.find((t) => t.name.value === name);
    if (existing) return existing;
    return SwellLogic.newTrackUnder(session, source, { name, stemFormat: 'stereo' });
  },

  /**
   * Make a track and move it to just under `anchor`, in the same folder, instead of the end
   * of the session. If LUNA refuses the move the track is still made, at the end.
   */
  async newTrackUnder(session, anchor, options) {
    const folderUid = anchor?.folderUid?.value ?? undefined;
    const [made] = await session.newTrack({ ...options, ...(folderUid ? { folderUid } : {}) });
    if (anchor?.id && session.tracks.byId(anchor.id)) {
      await session.reorder([made], { after: anchor.id }).catch(() => undefined);
    }
    return made;
  },

  /** Throw the temporary track away. Safe to call twice. */
  async cancel(job) {
    if (!job?.temp || job.temp.disposed) return;
    if (job.slot?.editorOpen?.value) await job.slot.closeEditor({ wait: false }).catch(() => undefined);
    await job.temp.delete();
  },
};

// ---- Presets: an effect plus its settings, and the swell options, kept across sessions. ----
//
// LUNA has no call to read a plugin's whole state, so a preset keeps what the SDK can read
// back: the plugin, the LUNA preset it was on (if any), and the value of every parameter the
// plugin exposes. Loading inserts the plugin on that preset, then writes the parameters on
// top. Presets live in a LUNA preference context, so they are there in every session.

const PREFS = 'com.connor.reverse-swell';

const SwellPresets = {
  PREFS,

  /** The value of every parameter the plugin in `slot` exposes, by control id, bypass left out. */
  async readParams(slot) {
    await slot.controls.load();
    const bypass = slot.bypassControl?.value;
    const params = {};
    for (const c of slot.params) {
      if (c.id === bypass) continue;
      const v = c.value.value;
      if (typeof v === 'number' && Number.isFinite(v)) params[c.id] = v;
    }
    return params;
  },

  /**
   * Write saved parameter values onto the plugin in `slot`. Parameters the plugin no longer
   * has are skipped. Resolves to { applied, missing }.
   */
  async apply(slot, params) {
    await slot.controls.load();
    const byId = new Map(slot.params.map((c) => [c.id, c]));
    let applied = 0;
    const missing = [];
    const writes = [];
    for (const [id, v] of Object.entries(params ?? {})) {
      const c = byId.get(id);
      if (!c) { missing.push(id); continue; }
      applied++;
      if (c.value.value !== v) writes.push(c.value.set(v));
    }
    await Promise.all(writes);
    return { applied, missing };
  },

  /**
   * Everything a preset holds, read from a loaded effect slot and the swell options:
   * { name, pluginId, pluginName, presetUid, presetName, params, swell }.
   */
  async capture(slot, { name, swell, pluginName }) {
    const pluginId = slot.pluginId.value;
    if (!pluginId) throw new Error('There is no plugin to save.');
    return {
      name: String(name).trim(),
      pluginId,
      pluginName: slot.pluginName.value || pluginName || pluginId,
      presetUid: slot.presetUid?.value || undefined,
      presetName: slot.presetName?.value || undefined,
      params: await SwellPresets.readParams(slot),
      swell: { ...swell },
    };
  },

  /**
   * The preset library, over a key/value store with async get(key) and set(key, value)
   * (luna.preferences.context in LUNA). One key lists the presets; each has a key of its own.
   */
  library(store) {
    const key = (id) => `preset.${id}`;
    const index = async () => (await store.get('presets')) ?? [];
    return {
      /** [{ id, name, pluginName }], by name. */
      async list() {
        return [...(await index())].sort((a, b) => a.name.localeCompare(b.name));
      },
      async get(id) {
        return (await store.get(key(id))) ?? undefined;
      },
      /** Save a preset; one with the same name (any case) is replaced. Resolves to its id. */
      async save(preset) {
        if (!preset.name) throw new Error('Give the preset a name.');
        const list = await index();
        const same = list.find((p) => p.name.toLowerCase() === preset.name.toLowerCase());
        const id = same?.id ?? `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
        await store.set(key(id), { ...preset, id, savedAt: new Date().toISOString() });
        const entry = { id, name: preset.name, pluginName: preset.pluginName };
        await store.set('presets', same ? list.map((p) => (p.id === id ? entry : p)) : [...list, entry]);
        return id;
      },
      async remove(id) {
        await store.set('presets', (await index()).filter((p) => p.id !== id));
        await store.set(key(id), null);
      },
    };
  },
};

globalThis.SwellLogic = SwellLogic;
globalThis.SwellPresets = SwellPresets;
