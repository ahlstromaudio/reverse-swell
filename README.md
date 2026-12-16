# Reverse Swell

Select some audio in LUNA, and Reverse Swell turns it into a reverse reverb or reverse delay
swell that rises into it, using a reverb or delay you own, with your settings.

1. Select a range on an audio track in LUNA (a vocal phrase, a snare hit, a guitar chord).
2. Pick **Reverb**, **Delay** or **All**, then either a new instance of a plugin (optionally on
   one of its presets) or a copy of one already on an insert in the session, settings and all.
3. Pick the style and the tail length, then **Set up swell**. A temporary "Swell FX (temp)"
   track appears right under the selected track with the audio and the plugin, and the
   plugin's window opens. Tweak it; **Audition** plays the print (soloed, before it is reversed).
4. **Render swell**. The swell lands on a "<track> Swell" track (for example "Lead Vocal
   Swell") right under the source track, ending exactly where the selection starts, and the
   temporary track is removed. **Cancel** removes it without rendering. New tracks stay in the
   source track's folder. A track's later swells go on its existing Swell track, wherever you
   moved it. Keep the window open while it renders: closing it stops the render.
5. **Try Another**: pick a different reverb, delay or preset and click Try Another. The old
   swell is removed, then the new effect is set up over the same audio on a fresh temporary
   track and its window opens. Tweak and audition it, then **Render swell**: the new swell goes
   where the old one was, on the same Swell track (made again under the source track if the
   old swell had made it).
6. **Undo All** removes the last swell in one click, with its Swell track if the swell made it
   (and nothing else is on it), a swell being set up, and any leftover temporary track.

Removing a swell (Undo All, or Try Another's first step) is one step back through LUNA's undo
history while the swell is the newest edit. Once you have edited something else, LUNA's undo
can't skip over your edit, so the swell is deleted instead, as one new undo step, and your edits
stay.

## v0.5

- **Undo All** (above).
- **Try Another** reworked: it no longer renders straight away with the preset or the plugin's
  defaults. It removes the old swell, sets up the new effect, opens its plugin window, and waits
  for Render swell, which puts the new swell in the old one's place.
- The last swell's record lives in the session's own storage
  (`com.connor.reverse-swell.last`, outside the undo history), so each session remembers its
  own swell across the window closing.

## v0.4 (LUNA Builder SDK 3.1.3, LUNA 3.1.3)

- **Try Another** (above), with `session.undoHistory` and `session.undoTo()`: the history is
  read before the swell is set up and after it is placed. The undo takes away the swell clip,
  a Swell track it made (an existing one stays, with its other swells) and the temporary
  track's steps. The bounced and uploaded files stay in the session (LUNA can't delete a
  source); unused-media cleanup can remove them. The last swell is remembered in LUNA's
  preferences, so Try Another still works after the window is closed and opened again.
- **A window closed mid-swell**: LUNA 3.1.3 unloads a closed Add On window at once, which stops
  a render in progress. The job is kept in LUNA's preferences while it runs; when the window
  opens again and finds the "Swell FX (temp)" track, it offers **Resume** (the effect is still
  set up: render again) or **Remove it**. A "Keep this window open" note shows while rendering.
  `unload_on_close` stays `true`: keeping a closed page running just to finish a render would
  leave a hidden page holding memory, and a resumable job covers it.
- No plugin is ever swapped in an occupied slot (LUNA 3.1.3 can crash on that): the effect
  always goes into an empty slot on a new temporary track.
- Manifest: `sdk_version` and `min_luna_version` 3.1.3; the unused `engines` field is gone.

## Tutorial

The first time Reverse Swell opens on a computer, a short tutorial points at each part of the
window. The **?** button in the title bar shows it again. "Seen" is kept in LUNA's preferences
(context `com.connor.reverse-swell`, key `tutorialSeen`), next to the presets.

## Presets

A preset keeps the plugin, its settings, and the swell options (effect type, style, tail,
pre-echo), so a favourite swell is one pick away in any session.

- **Save**: after **Set up swell** (and tweaking the plugin), or with an insert already in the
  session picked under *Use*, type a name and press **Save preset** (or Enter). Saving with the
  name of an existing preset replaces it.
- **Load**: pick it in the Presets menu. The plugin, its LUNA preset and the swell options are
  selected; the saved settings are written onto the plugin when you press **Set up swell**.
  Picking a different plugin or LUNA preset by hand drops the saved settings.
- **Delete** removes the selected preset.

Presets are kept in a LUNA preference context (`com.connor.reverse-swell`), so they are there in
every session and survive restarts. LUNA doesn't let an Add On read a plugin's whole internal
state, so a preset stores what the SDK can read back: the plugin, the LUNA preset it was on
(if any), and the value of every parameter the plugin exposes to automation. That covers
almost every reverb and delay; something a plugin doesn't expose as a parameter (a loaded
impulse response file, say) won't be restored.

Styles:

- **Classic** (the studio trick): the audio is reversed, run through the effect, and the result
  reversed back, so the reverb or echoes swell *up into* the phrase, which still plays forwards.
  By default only the swell is placed, before the phrase; tick **Keep the pre-echo under the
  phrase too** to also keep the reversed effect that plays under the phrase.
- **Reversed phrase**: the audio runs through the effect as it is, and the whole print (phrase
  plus tail) is reversed and placed leading into the selection.

Tail lengths are in beats, so they follow the session's tempo. The swell is placed by seconds
through the tempo map, so it plays unstretched.

## How it works, and its limits

LUNA has no "reverse clip" command, and an Add On can't process audio in LUNA's engine. So
Reverse Swell uses LUNA's own bounce for the effect, then reads the WAV the bounce wrote
(`luna.gui.serveMediaFile`), flips the samples itself (`audio.js`), and uploads the result as a
new file (`session.uploadFile`). Each swell adds a few files to the session; LUNA's unused-media
cleanup can remove the temporary ones later.

- The selection is bounced post-inserts, pre-fader, so the track's own plugins are in the swell.
- Undo: the clip placement is one undo step, but the bounces, uploads and temporary track are
  separate steps. Delete the clip, or Cmd+Z a few times.
- Placing new tracks under the source track is a separate undo step (LUNA's track reorder).
- 33 tests run against the SDK's mock LUNA (`npm test`). Reverbs or delays from other makers
  that LUNA doesn't tag as such show up under All.

Built with `@uaudio/luna-builder-sdk` 3.1.3.

| File | Purpose |
|---|---|
| `manifest.json` | What LUNA reads: id, name, window size, entry page. |
| `index.html` | The page. Loads the SDK bundle, then `audio.js`, `logic.js`, `main.js`. |
| `audio.js` | WAV decode and encode, reverse, slice, fades. No DOM, no LUNA. |
| `logic.js` | Selection, effect lists, placement maths, and the prepare, render and cancel steps. |
| `main.js` | DOM wiring: connect, follow the session's selection, fill the pickers, run the steps. |
| `vendor/luna.global.js` | The SDK as a script-tag bundle (`globalThis.Luna`). Refreshed by `ua-builder pack`. |
| `tokens.css` | Colors and type from the LUNA UI Kit's list-window pattern. |
| `tests/` | Vitest against the mock engine, plus a probe fixture. |

```sh
npm install
npm test                  # against the mock engine
npx ua-builder serve      # http://localhost:8790/ ; LUNA must be running to see live data
npx ua-builder probe http://localhost:8790/ --mock tests/mock-fixture.js --screenshot shot.png
npx ua-builder install    # link into LUNA's Add Ons folder; appears in the Add Ons menu
npx ua-builder pack       # .lunaaddon file for distribution
```

If `npx ua-builder` fails with "Permission denied", the SDK's `cli.js` lost its executable bit
in transit (zip extractions drop it). Run `node node_modules/.bin/ua-builder doctor` once and
the CLI restores its own bit.

The manifest id (`com.connor.reverse-swell`) must stay as it is or be changed in `logic.js`
too: LUNA only serves the bounced file back to the Add On that asks with its own id. The page
also reads its id from LUNA at start-up when it can.
