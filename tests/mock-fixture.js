// For `ua-builder probe --mock tests/mock-fixture.js`: a demo session with reverbs, delays,
// presets, a delay already on an insert, and a selection on the vocal.
globalThis.LunaMockSetup = (engine) => {
  const B = 96e9; // ticks per beat
  engine.addPlugin('com.uaudio.uadx.plate', { name: 'EMT 140 Plate Reverb', manufacturer: 'Universal Audio', categories: ['Reverb'] });
  engine.addPlugin('com.uaudio.uadx.lexicon', { name: 'Lexicon 224', manufacturer: 'Universal Audio', categories: ['Reverb'] });
  engine.addPlugin('com.uaudio.uadx.galaxy', { name: 'Galaxy Tape Echo', manufacturer: 'Universal Audio', categories: ['Delay'] });
  engine.addPlugin('com.uaudio.uadx.ep34', { name: 'EP-34 Tape Echo', manufacturer: 'Universal Audio', categories: ['Delay'] });
  engine.addPlugin('com.uaudio.uadx.1176', { name: 'UA 1176', manufacturer: 'Universal Audio', categories: ['Compressor'] });
  engine.addPreset('com.uaudio.uadx.plate', 'Big Plate', { favorite: true });
  engine.addPreset('com.uaudio.uadx.plate', 'Vocal Plate');
  engine.addPreset('com.uaudio.uadx.plate', 'Short Snare');
  engine.addSession('abc', { name: 'Demo Mix', tracks: ['Lead Vocal', 'Guitar', 'Drums'] });
  const fx = '/sessions/abc/tracks/Guitar/effects/effect_0';
  engine.setValue(fx, 'plugin_id', 'com.uaudio.uadx.galaxy');
  engine.setValue(fx, 'plugin_error', null);
  engine.setValue(fx, 'preset_name', 'Dub Echo');
  const ctx = '/sessions/abc/contexts/main';
  engine.setValue(ctx, 'selection_start', 16 * B);
  engine.setValue(ctx, 'selection_stop', 22 * B);
  engine.setValue(ctx, 'selection_tracks', ['Lead Vocal']);
  engine.setValue(ctx, 'last_selected_track', 'Lead Vocal');
};
