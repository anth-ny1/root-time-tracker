# Root Turn Timer

A per-turn time tracker for the board game **Root**. Static site — no build step, no
dependencies, no network. Everything runs in the browser and saves to `localStorage`.

## How it works

- **2–6 seats**, each identified by a Root faction (correct box colors) or a typed name + color.
- **Banked time.** Each seat gets the per-turn allotment at the start of *their* turn, added to
  whatever they didn't spend last time. Finish early and the remainder rolls over.
- **Hard stop at zero.** The clock locks, the whole screen goes red, an alarm sounds. The turn
  can only be ended — or the table can grant extra time, which is logged in the stats.
- **Turn order and first player** can each be set by hand or shuffled.
- **Pause** for rules lookups; **undo** the last turn transition (the time already spent stays
  spent — undo restores the seat exactly as it was at the moment END TURN was tapped).
- **Round tracker** and an end-of-game tally: turns, time used, average, times hit zero, extra
  granted, bank left, longest turn.
- Survives a reload or a locked phone: the clock keeps running on wall-clock timestamps, and a
  gap of more than a minute offers a "ran X while closed — Restore" banner.

## Run it on your phone

On your Mac, in Terminal:

```sh
cd ~/Documents/Root_Time_Tracker
python3 -m http.server 8000
```

Then find your Mac's address on the Wi-Fi:

```sh
ipconfig getifaddr en0
```

Open `http://<that address>:8000` on your phone (same Wi-Fi). In Safari, tap Share →
**Add to Home Screen** for a full-screen icon.

Serving over plain HTTP on a LAN IP means the browser is not in a "secure context", so the
Screen Wake Lock API is unavailable and the screen can sleep on its own. Timing is unaffected —
the app accounts by timestamp, so a sleeping screen never gains or loses time. If you want the
wake lock, serve over HTTPS or host it somewhere with a certificate.

## Layout

```
index.html              markup for all screens and overlays
styles.css              the whole design system
manifest.webmanifest    home-screen install metadata
icon.svg icon-192.png icon-512.png
js/engine.js            pure, DOM-free state machine and time arithmetic
js/factions.js          faction data and the accessible color palette
js/storage.js           localStorage persistence with schema versioning
js/ui.js                all DOM rendering
js/audio.js             WebAudio alert tones + vibration
js/app.js               controller: events, tick loop, effects, wake lock
tests/                  90 node:test unit tests for the engine
docs/                   requirements, implementation plan, review reports
```

## Tests

```sh
npm test          # 90 tests, engine only — no browser needed
```

The suite includes a seeded conservation-law property test: over randomized multi-round games it
asserts after *every* transition that banked + used time exactly equals granted time, so no path
through the state machine can quietly create or destroy time.

## Fonts

Root uses Luminari (titles), Mrs Eaves Small Caps (headers) and Baskerville 10 Pro (body).
All three are commercial and cannot be redistributed here, so each `@font-face` tries the real
face via `local()` first — on your Mac, Luminari and Baskerville are already installed, so the
site renders in the genuine faces. Everywhere else (your phone) it falls back to bundled
open-licensed lookalikes in `fonts/`: Almendra for titles, Libre Baskerville for body, and a
real small-caps face for headers. The countdown and every scannable digit stay in tabular mono
by design.
