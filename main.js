// Reverse Swell: DOM wiring. Connects to LUNA, follows the focused session's selection, fills
// the effect pickers, and runs SwellLogic.prepare / render / cancel.

const $ = (id) => document.getElementById(id);
let luna;
let session;
let addOnId = SwellLogic.ADD_ON_ID;
let kind = 'reverb';
let job = null; // the prepared swell, while its temporary track exists
let busy = false;
let auditioning = false;
let sessionOffs = [];
let library; // saved Reverse Swell presets (SwellPresets.library)
let loaded = null; // the preset last loaded: { name, pluginId, presetUid, params }
let prefs; // this Add On's LUNA preference context: survives the window closing
let last = null; // the last swell placed, for Try Another: SwellLogic.render()'s record

const off = (list) => { for (const u of list.splice(0)) u(); };
const say = (text, isError = false) => {
  $('status').textContent = text;
  $('status').classList.toggle('err', isError);
  const m = /(\d+)%/.exec(text);
  $('progress').hidden = !m;
  if (m) $('progress').value = Number(m[1]) / 100;
};
const fail = (e) => { say(e?.message ?? String(e), true); };

// ---- Selection ----

function fmtTick(tick) {
  const bb = session.musical.timeline.barBeat(tick);
  return `${bb.bar}.${bb.beat}`;
}

function showSelection() {
  const el = $('sel');
  if (!session) { el.textContent = 'Open a session in LUNA.'; el.classList.add('warn'); return; }
  const sel = SwellLogic.selection(session);
  el.classList.toggle('warn', !!sel.error);
  if (sel.error) { el.textContent = sel.error; updateButtons(); return; }
  const tl = session.musical.timeline;
  const secs = tl.tempoLoaded ? (tl.seconds(sel.stop) - tl.seconds(sel.start)).toFixed(2) : '?';
  const name = session.tracks.byId(sel.trackId)?.name.value ?? sel.trackId;
  el.textContent = `${name} · bar ${fmtTick(sel.start)} → ${fmtTick(sel.stop)} (${secs} s)`;
  updateButtons();
}

// ---- Effect pickers ----

function fillPlugins() {
  const list = SwellLogic.pluginsOfKind(luna.plugins, kind);
  const keep = $('plugin').value;
  $('plugin').replaceChildren(...list.map((p) => new Option(`${p.name.value}${p.manufacturer ? ` · ${p.manufacturer}` : ''}`, p.id)));
  if (list.some((p) => p.id === keep)) $('plugin').value = keep;
  $('fx-hint').textContent = list.length ? '' : `No ${kind === 'all' ? '' : kind + ' '}plugins found. Try All.`;
  return fillPresets();
}

let presetQuery = 0;
async function fillPresets() {
  const pluginId = $('plugin').value;
  const box = $('preset');
  const ticket = ++presetQuery;
  box.replaceChildren(new Option('Default settings', ''));
  if (!pluginId) return;
  try {
    const rows = await luna.presets.query({ pluginId, limit: 500 });
    if (ticket !== presetQuery) return; // a newer pick replaced this one
    rows.sort((a, b) => Number(b.favorite) - Number(a.favorite) || a.name.localeCompare(b.name));
    box.replaceChildren(new Option('Default settings', ''), ...rows.map((r) => new Option(`${r.favorite ? '★ ' : ''}${r.name}`, r.uid)));
  } catch {
    /* presets are optional */
  }
}

let existing = [];
function fillExisting() {
  if (!session) return;
  existing = SwellLogic.sessionEffects(session, luna.plugins, kind);
  $('existing').replaceChildren(...existing.map((e, i) => new Option(e.label, String(i))));
  if ($('source').value === 'session') $('fx-hint').textContent = existing.length ? 'A copy is made, with its settings. The original is left alone.' : `No ${kind === 'all' ? 'reverbs or delays' : kind + 's'} on any insert in this session yet.`;
}

function showSource() {
  const fromSession = $('source').value === 'session';
  $('row-plugin').hidden = fromSession;
  $('row-preset').hidden = fromSession;
  $('row-existing').hidden = !fromSession;
  $('fx-hint').textContent = '';
  if (fromSession) fillExisting();
  else fillPlugins();
  updateButtons();
}

function setKind(k) {
  kind = k;
  for (const id of ['reverb', 'delay', 'all']) $(`k-${id}`).setAttribute('aria-pressed', String(id === k));
  if ($('source').value === 'session') fillExisting();
  else fillPlugins();
  updateButtons();
}

function chosenEffect() {
  if ($('source').value === 'session') {
    const e = existing[Number($('existing').value)];
    return e ? { copyFrom: e.slot, name: e.slot.pluginName.value || luna.plugins.byId(e.slot.pluginId.value)?.name.value } : undefined;
  }
  const pluginId = $('plugin').value;
  if (!pluginId) return undefined;
  const params = loaded && loaded.pluginId === pluginId ? loaded.params : undefined;
  return { pluginId, presetUid: $('preset').value || undefined, params, name: luna.plugins.byId(pluginId)?.name.value };
}

// ---- Reverse Swell presets ----

/** The plugin a preset would be saved from: the swell's effect, or the chosen session insert. */
function captureSlot() {
  if (job) return job.slot;
  if ($('source').value === 'session') return existing[Number($('existing').value)]?.slot;
  return undefined;
}

const swellOptions = () => ({ mode: $('mode').value, tailBeats: Number($('tail').value), full: $('full').checked, kind });

async function refreshPresetList(selectId = $('rs-preset').value) {
  if (!library) return;
  const rows = await library.list();
  $('rs-preset').replaceChildren(new Option('No preset', ''), ...rows.map((r) => new Option(`${r.name} · ${r.pluginName}`, r.id)));
  $('rs-preset').value = rows.some((r) => r.id === selectId) ? selectId : '';
  updateButtons();
}

async function loadPreset(id) {
  if (!id) { loaded = null; $('rs-hint').textContent = ''; updateButtons(); return; }
  const p = await library.get(id);
  if (!p) throw new Error('That preset is gone.');
  const plugin = luna.plugins.byId(p.pluginId);
  if (!plugin || plugin.installed.value === false) throw new Error(`"${p.name}" uses ${p.pluginName}, which isn't installed.`);
  // The effect: a new instance of the saved plugin, under the type it belongs to.
  $('source').value = 'new';
  showSource();
  kind = SwellLogic.kindOf(plugin) ?? 'all';
  if (p.swell?.kind && SwellLogic.pluginsOfKind(luna.plugins, p.swell.kind).some((x) => x.id === p.pluginId)) kind = p.swell.kind;
  for (const k of ['reverb', 'delay', 'all']) $(`k-${k}`).setAttribute('aria-pressed', String(k === kind));
  const list = SwellLogic.pluginsOfKind(luna.plugins, kind);
  $('plugin').replaceChildren(...list.map((x) => new Option(`${x.name.value}${x.manufacturer ? ` · ${x.manufacturer}` : ''}`, x.id)));
  $('plugin').value = p.pluginId;
  $('fx-hint').textContent = '';
  await fillPresets();
  const box = $('preset');
  box.value = p.presetUid && [...box.options].some((o) => o.value === p.presetUid) ? p.presetUid : '';
  // The swell options.
  if (p.swell?.mode) $('mode').value = p.swell.mode;
  if (p.swell?.tailBeats && [...$('tail').options].some((o) => o.value === String(p.swell.tailBeats))) $('tail').value = String(p.swell.tailBeats);
  $('full').checked = !!p.swell?.full;
  loaded = { name: p.name, pluginId: p.pluginId, presetUid: p.presetUid, params: p.params ?? {} };
  const n = Object.keys(loaded.params).length;
  $('rs-hint').textContent = `Loaded "${p.name}": ${p.pluginName}${p.presetName ? ` (${p.presetName})` : ''}, ${n} setting${n === 1 ? '' : 's'} applied on Set up swell.`;
  $('rs-name').value = p.name;
  updateButtons();
}

function savePreset() {
  return guarded(async () => {
    const slot = captureSlot();
    if (!slot) throw new Error('Set up a swell (or pick an insert already in the session) to save its plugin.');
    const name = $('rs-name').value.trim();
    if (!name) { $('rs-name').focus(); throw new Error('Type a name for the preset.'); }
    const preset = await SwellPresets.capture(slot, { name, swell: swellOptions(), pluginName: luna.plugins.byId(slot.pluginId.value)?.name.value });
    const id = await library.save(preset);
    loaded = { name: preset.name, pluginId: preset.pluginId, presetUid: preset.presetUid, params: preset.params };
    await refreshPresetList(id);
    const n = Object.keys(preset.params).length;
    $('rs-hint').textContent = `Saved "${preset.name}": ${preset.pluginName}${preset.presetName ? ` (${preset.presetName})` : ''} with ${n} setting${n === 1 ? '' : 's'}.`;
    say('Preset saved.');
  });
}

function deletePreset() {
  const id = $('rs-preset').value;
  if (!id) return;
  return guarded(async () => {
    const name = $('rs-preset').selectedOptions[0]?.textContent ?? 'preset';
    await library.remove(id);
    loaded = null;
    await refreshPresetList('');
    $('rs-hint').textContent = `Deleted ${name}.`;
  });
}

// ---- Buttons ----

function updateButtons() {
  const sel = session ? SwellLogic.selection(session) : { error: true };
  $('idle-actions').hidden = !!job;
  $('job-actions').hidden = !job;
  $('prepare').disabled = busy || !!sel.error || !chosenEffect();
  const showAgain = !!last && !!session && last.sessionUid === session.id && !job;
  $('again').hidden = !showAgain;
  $('again-hint').hidden = !showAgain;
  if (showAgain) {
    $('again').disabled = busy || !chosenEffect();
    $('again').title = 'Remove the last swell and set it up again with the effect chosen above';
  }
  const undoWhy = SwellLogic.undoAllProblem(session, last, job);
  $('undo-all').disabled = busy || !!undoWhy;
  $('undo-all').title = undoWhy || 'Remove the last swell, and a Swell track it made, and any temporary track';
  for (const id of ['open', 'audition', 'render', 'cancel']) $(id).disabled = busy;
  $('row-full').hidden = $('mode').value !== 'classic';
  for (const id of ['k-reverb', 'k-delay', 'k-all', 'source', 'plugin', 'preset', 'existing', 'mode', 'rs-preset']) $(id).disabled = busy || !!job;
  $('rs-delete').disabled = busy || !!job || !$('rs-preset').value;
  $('rs-save').disabled = busy || !library || !captureSlot();
}

async function guarded(fn) {
  if (busy) return;
  busy = true;
  updateButtons();
  try {
    await fn();
  } catch (e) {
    fail(e);
  } finally {
    busy = false;
    updateButtons();
  }
}

const io = () => SwellLogic.lunaIo(luna, session, addOnId);

/**
 * Keep what is under way in LUNA's preferences: LUNA 3.1.3 unloads a closed window at once,
 * so a reopened window finds the temporary track and can pick the job up (see checkLeftovers).
 */
const keepRun = (stage) => prefs?.set('run', stage && job ? { stage, ...SwellLogic.jobRecord(job, session) } : null).catch(() => undefined);
const keepLast = (record) => { last = record; updateButtons(); return SwellLogic.remember(session, record).catch(() => undefined); };

/** Show the keep-open note while LUNA renders: a closed window's page is gone, and its render with it. */
async function rendering(fn) {
  $('keep-open').hidden = false;
  try { return await fn(); } finally { $('keep-open').hidden = true; }
}

/** Set up a swell over `sel` with the chosen effect (its plugin window is opened by the caller). */
async function setUp(sel, effect, replaces) {
  job = await rendering(() => SwellLogic.prepare(session, io(), { sel, mode: $('mode').value, effect, onStatus: say }));
  if (replaces) job.replaces = replaces;
  await keepRun('ready');
}

function prepare() {
  return guarded(async () => {
    const sel = SwellLogic.selection(session);
    if (sel.error) throw new Error(sel.error);
    await setUp(sel, chosenEffect());
    if (!$('rs-name').value.trim()) $('rs-name').value = job.effectName;
    $('foot').textContent = 'Tweak the plugin in its window (Audition to hear the print), then Render swell.';
    await job.slot.openEditor().catch(() => undefined);
    say('Ready. Adjust the plugin, then Render swell.');
  });
}

async function renderJob() {
  await keepRun('render');
  const { clip, record } = await rendering(() => SwellLogic.render(session, io(), job, { tailBeats: Number($('tail').value), full: $('full').checked, onStatus: say }));
  job = null;
  await keepRun(null);
  await keepLast(record);
  return clip;
}

function render() {
  return guarded(async () => {
    await stopAudition();
    const clip = await renderJob();
    $('foot').textContent = 'Done. Not quite it? Pick another effect and Try Another. Cmd+Z in LUNA undoes the swell too.';
    say(`Placed "${clip.name.value ?? 'swell'}" on the Swell track.`);
    await session.context.reveal(clip.start.value ?? 0).catch(() => undefined);
  });
}

/**
 * Swap the last swell for one with the effect now chosen. The old swell goes first (one step
 * back through LUNA's undo history, or deleted if you edited since), then the new effect is set
 * up over the same audio as usual and its plugin window opens, to tweak and audition. Render
 * swell then puts it where the old one was, on the same Swell track.
 */
function tryAnother() {
  return guarded(async () => {
    const effect = chosenEffect();
    if (!effect) throw new Error('Pick an effect first.');
    const old = last;
    say('Removing the last swell…');
    await SwellLogic.removeLast(session, old);
    await keepLast(null);
    const swellTrackId = session.tracks.byId(old.swellTrackId) ? old.swellTrackId : undefined;
    await setUp(old.sel, effect, swellTrackId ? { swellTrackId } : undefined);
    $('foot').textContent = 'Tweak the new effect in its window (Audition to hear it), then Render swell: it goes where the old swell was.';
    await job.slot.openEditor().catch(() => undefined);
    say('Old swell removed. Adjust the new effect, then Render swell.');
  });
}

/** Remove everything Reverse Swell did for its most recent swell. */
function undoAll() {
  return guarded(async () => {
    await stopAudition();
    const { swell, temps } = await SwellLogic.undoAll(session, last, job);
    job = null;
    await keepRun(null);
    await keepLast(null);
    $('leftover').hidden = true;
    const parts = [];
    if (swell === 'undone') parts.push('Undid the last swell');
    else if (swell === 'deleted') parts.push('Removed the last swell (your edits since then are kept)');
    if (temps) parts.push(temps === 1 ? 'removed a temporary track' : `removed ${temps} temporary tracks`);
    say(parts.length ? `${parts.join(', and ')}.` : 'Cancelled the swell being set up.');
    $('foot').textContent = 'Select audio in LUNA, pick an effect, then Set up swell. Tweak the plugin, then Render.';
  });
}

function cancel() {
  return guarded(async () => {
    await stopAudition();
    await SwellLogic.cancel(job);
    job = null;
    await keepRun(null);
    say('Cancelled.');
  });
}

// ---- A swell cut off by the window closing ----

/**
 * A temporary track left in the session means a swell never finished: the window was closed
 * while it was set up or rendering (LUNA 3.1.3 unloads a closed window, and a render stops
 * with it). Offer to pick it up again, when its job was kept, or to remove it.
 */
async function checkLeftovers() {
  const left = SwellLogic.leftovers(session);
  const run = await prefs?.get('run').catch(() => undefined);
  if (!left.length) {
    $('leftover').hidden = true;
    if (run) await prefs.set('run', null).catch(() => undefined);
    return;
  }
  const resumable = run && left.some((t) => t.id === run.tempId) ? await SwellLogic.resumeJob(session, run).catch(() => undefined) : undefined;
  $('leftover-text').textContent = resumable
    ? (run.stage === 'render'
      ? 'The window closed while a swell was rendering, which stops the render. Its effect is still set up: resume to render it again.'
      : 'The window closed while a swell was set up. Its effect is still on the temporary track.')
    : `"${left[0].name.value}" is left over from a swell that didn't finish.`;
  $('resume').hidden = !resumable;
  $('resume').onclick = () => guarded(async () => {
    job = resumable;
    $('leftover').hidden = true;
    await keepRun('ready');
    $('foot').textContent = 'Picked up where it stopped. Tweak the plugin, then Render swell.';
    say('Ready. Adjust the plugin, then Render swell.');
  });
  $('clean').onclick = () => guarded(async () => {
    const n = await SwellLogic.cleanUp(session, left);
    await prefs?.set('run', null).catch(() => undefined);
    $('leftover').hidden = true;
    say(n === 1 ? 'Removed the leftover temporary track.' : `Removed ${n} leftover temporary tracks.`);
  });
  $('leftover').hidden = false;
}

async function stopAudition() {
  if (!auditioning || !job) return;
  auditioning = false;
  $('audition').setAttribute('aria-pressed', 'false');
  await session.transport.stop().catch(() => undefined);
  await job.temp.solo.value.set(0).catch(() => undefined);
}

async function toggleAudition() {
  if (!job) return;
  if (auditioning) return stopAudition();
  auditioning = true;
  $('audition').setAttribute('aria-pressed', 'true');
  try {
    await job.temp.solo.value.set(1);
    await session.transport.seek(job.sel.start);
    await session.transport.play();
    say('Auditioning the print (before it is reversed). Press Audition again to stop.');
  } catch (e) {
    auditioning = false;
    fail(e);
  }
}

// ---- Session ----

async function bindSession() {
  off(sessionOffs);
  if (job) { await SwellLogic.cancel(job).catch(() => undefined); job = null; }
  session = luna.sessions.current();
  if (!session) { showSelection(); updateButtons(); return; }
  await session.ready();
  await session.musical.ready();
  await session.contexts.load();
  const ctx = session.context;
  for (const prop of [ctx.selectionStart, ctx.selectionStop, ctx.selectionTracks, session.focusedTrack]) {
    sessionOffs.push(prop.onChange(showSelection));
  }
  sessionOffs.push(session.musical.timeline.onChange(showSelection));
  sessionOffs.push(session.tracks.onChange(() => { showSelection(); if ($('source').value === 'session') fillExisting(); }));
  await Promise.all([...session.tracks.items, ...session.buses.items].map((c) => c.effects.load()));
  await session.undoHistory.load().catch(() => undefined);
  sessionOffs.push(session.undoUid.onChange(updateButtons));
  const saved = await SwellLogic.recall(session).catch(() => undefined);
  last = saved?.sessionUid === session.id ? saved : null;
  showSelection();
  showSource();
  await checkLeftovers();
}

function wire() {
  const tail = $('tail');
  for (const t of SwellLogic.TAILS) tail.append(new Option(t.label, String(t.beats)));
  tail.value = '4';
  $('k-reverb').onclick = () => setKind('reverb');
  $('k-delay').onclick = () => setKind('delay');
  $('k-all').onclick = () => setKind('all');
  $('source').onchange = showSource;
  $('plugin').onchange = () => { void fillPresets(); updateButtons(); };
  $('preset').onchange = () => { loaded = null; updateButtons(); }; // a LUNA preset picked by hand wins over a loaded one
  $('rs-preset').onchange = () => guarded(() => loadPreset($('rs-preset').value));
  $('rs-save').onclick = savePreset;
  $('rs-delete').onclick = deletePreset;
  $('rs-name').onkeydown = (e) => { if (e.key === 'Enter') savePreset(); };
  $('existing').onchange = updateButtons;
  $('mode').onchange = updateButtons;
  $('prepare').onclick = prepare;
  $('render').onclick = render;
  $('cancel').onclick = cancel;
  $('again').onclick = tryAnother;
  $('undo-all').onclick = undoAll;
  $('open').onclick = () => job && job.slot.openEditor().catch(fail);
  $('audition').onclick = toggleAudition;
  // Best effort: don't leave the temporary track behind if the window closes mid-job. LUNA
  // 3.1.3 may remove the page before this runs; then checkLeftovers() offers it next time.
  window.addEventListener('pagehide', () => { if (job && !busy) void SwellLogic.cancel(job); });
}

async function connect() {
  for (;;) {
    try {
      luna = await Luna.connect();
      break;
    } catch (e) {
      $('sel').textContent = e instanceof Luna.NotRunning ? 'waiting for LUNA…' : e.message;
      await new Promise((r) => setTimeout(r, 1500));
    }
  }
  Luna.bindShortcuts(luna);
  prefs = luna.preferences.context(SwellPresets.PREFS);
  void help.firstRun(prefs).catch(() => undefined);
  const me = await luna.gui.thisInstance().catch(() => undefined);
  if (me?.addOnId) addOnId = me.addOnId;
  await luna.plugins.load();
  library = SwellPresets.library(luna.preferences.context(SwellPresets.PREFS));
  await refreshPresetList().catch(fail);
  await luna.sessions.ready();
  luna.sessions.focused.onChange(() => bindSession().catch(fail));
  luna.status.onChange(() => { if (luna.status.value === 'disconnected') say('reconnecting…'); });
  await bindSession();
}

// ---- Tutorial ----

const TOUR_STEPS = [
  {
    title: 'Welcome to Reverse Swell',
    body: '<p>Reverse Swell prints your audio through your own reverb or delay, reverses it, and lines it up so the swell rises into the phrase.</p><p>This quick tour shows each part of the window. It takes about a minute.</p>',
  },
  {
    title: 'Select the audio',
    target: '#sel',
    body: '<p>In LUNA, select the phrase or hit you want to swell into, on one track. The range shows here.</p><p>The swell ends where your selection starts.</p>',
  },
  {
    title: 'Choose an effect',
    target: 'section[aria-labelledby="h-fx"]',
    body: '<p>Pick <b>Reverb</b> or <b>Delay</b> (or <b>All</b> for plugins LUNA doesn\'t tag), then a plugin and one of its presets.</p><p>Or choose <b>One already in this session</b> to copy an insert you\'ve already dialed in. The original is left alone.</p>',
  },
  {
    title: 'Shape the swell',
    target: 'section[aria-labelledby="h-shape"]',
    body: '<p><b>Classic</b> reverses the audio, runs it through the effect, and flips it back, so the effect swells into the phrase.</p><p><b>Reversed phrase</b> leads in with the phrase itself played backwards. <b>Tail</b> sets how long the swell is, in beats.</p>',
  },
  {
    title: 'Set up, tweak, render',
    target: ['#idle-actions', '#job-actions'],
    body: '<p><b>Set up swell</b> puts the effect on a temporary track and opens its window. Adjust it, and use <b>Audition</b> to hear the print.</p><p>Then <b>Render swell</b> places it on a Swell track under yours. <b>Cancel</b> removes the temporary track. Keep this window open while it renders.</p>',
  },
  {
    title: 'Try Another',
    target: ['#again', '#idle-actions'],
    body: '<p>After a swell is placed, pick a different reverb, delay or preset and click <b>Try Another</b>. It removes the last swell and sets up the new effect over the same audio, with its window open to tweak and audition.</p><p>Then <b>Render swell</b> puts it where the old one was.</p>',
  },
  {
    title: 'Undo All',
    target: ['#undo-all', '#idle-actions'],
    body: '<p><b>Undo All</b> removes the last swell in one click, with the Swell track if the swell made it, and any leftover temporary track.</p><p>If you edited something else since, only the swell goes, and your edits stay.</p>',
  },
  {
    title: 'Save presets',
    target: 'section[aria-labelledby="h-presets"]',
    body: '<p>Like a setting? Name it and click <b>Save preset</b>. It keeps the plugin, its settings and the swell options, for any session on this computer.</p>',
  },
  {
    title: 'That\'s it',
    target: '#help',
    body: '<p>Click <b>?</b> any time to see this tour again. Cmd+Z in LUNA undoes a rendered swell.</p>',
  },
];

const help = AddOnTour.setup({ name: SwellPresets.PREFS, steps: TOUR_STEPS, icon: 'icon.png', button: $('help') });

wire();
connect().catch(fail);
