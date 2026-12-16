<div align="center">

# Root Timer

**A turn timer for the board game _Root_, with banked time that rolls over.**

### [▶&nbsp; Play it at roottimer.com](https://roottimer.com/)

Free · no sign-up · works offline · install it to your phone's home screen

<br>

<picture>
  <source media="(prefers-color-scheme: light)" srcset="docs/screenshots/screens-light.webp">
  <img alt="Four screens from Root Timer: choosing expansions, drafting factions and turn order, setting the timer, and a turn in progress." src="docs/screenshots/screens-dark.webp" width="100%">
</picture>

</div>

---

## Why

Root is a brilliant game that can drag. Some factions take ten seconds a turn, others take ten
minutes, and nobody likes being the one to say "hurry up". Root Timer gives every player the same
allowance each turn and lets them **keep whatever they don't use**, so a quick Marquise turn buys
time for a big Eyrie turn later. When someone's bank hits zero, the phone says so instead of you.

## Features

| | |
|---|---|
| ⏳ **Banked time** | Each turn adds the allowance to that player's bank. Finish early and the rest rolls over. |
| 🛑 **Hard stop at zero** | The clock locks, the screen goes red and an alarm sounds. The table can grant extra time, and it's recorded. |
| 🦊 **Every faction** | Every faction from the base game and the Riverfolk, Underworld, Marauder and Homeland expansions, each in its own colour. Untick an expansion and its factions leave the draft. |
| 🔀 **Turn order first** | Drag players into order, use the arrow keys, or shuffle. Whoever is on top goes first. |
| ⏸️ **Pause and undo** | Pause for a rules question. Undo the last END TURN if someone tapped too soon. |
| 📊 **End-of-game stats** | Rounds, total time, and per player: turns, time used, average, longest turn, times at zero. Copy it as text to share. |
| 🔒 **Can't lose time** | The clock runs on timestamps, so a locked phone, a backgrounded tab or a reload never gains or loses a second. |
| 📴 **Private and offline** | No accounts, no analytics, no network calls. Everything stays in your browser. |

## Play

Open **[roottimer.com](https://roottimer.com/)** on the phone that will sit on the table.

To get a full-screen app icon: in Safari tap **Share → Add to Home Screen**, or in Chrome tap
**⋮ → Add to Home screen**.

## Run it yourself

It's a static site with **no build step and no dependencies**: plain HTML, CSS and ES modules.

```sh
git clone https://github.com/anth-ny1/root-time-tracker.git
cd root-time-tracker
make serve
```

`make serve` prints a localhost URL and your computer's address on the local network. Open the
second one on a phone on the same Wi-Fi.

> [!NOTE]
> Over plain HTTP on a LAN address the browser doesn't allow the Screen Wake Lock API, so the
> screen may sleep during a long turn. Timing is unaffected. Serve it over HTTPS to keep the
> screen awake.

## How it's built

```
index.html              markup for every screen and overlay
styles.css              the whole design system: torn-paper shapes, stone buttons, light and dark
manifest.webmanifest    home-screen install metadata
js/engine.js            pure, DOM-free state machine and time arithmetic
js/factions.js          faction data and colours
js/storage.js           localStorage persistence with schema versioning
js/ui.js                all DOM rendering
js/audio.js             WebAudio alert tones and vibration
js/app.js               controller: events, tick loop, effects, wake lock
art/factions/           faction portraits, plus head crops for the small badges
fonts/                  bundled open-licensed fonts and their licences
tests/                  node:test suite for the engine
infra/                  AWS CDK stack that deploys the site to S3
docs/                   requirements, implementation plan, design reviews
```

Dependencies only point one way: `factions → engine → storage / ui → app`. The engine never
touches the DOM or reads the clock. The current time is passed into every function, and it
returns a new state plus a list of effects (play a sound, vibrate) for the app to carry out. That
keeps all the timing rules in one testable place, and the UI never calculates time itself.

### Tests

```sh
make test    # or: npm test. Engine only, no browser needed.
```

Alongside the unit tests there's a seeded property test that plays randomized multi-round games
and checks after **every** state change that `banked + used == granted`. If any sequence of taps
could create or lose time, that test fails.

<details>
<summary><strong>Deploying</strong> (for maintainers)</summary>

<br>

The live site is served from an S3 bucket called `roottimer.com`. The bucket and its DNS are
**not** managed by this repo. The CDK stack in `infra/` looks the bucket up by name and only
uploads files into it, with the right cache headers and in the right order. It can't rename,
replace or delete the hosting.

```sh
make install     # once: installs the CDK toolchain into infra/node_modules
make check       # are the credentials valid, and can they see the bucket?
make bootstrap   # once per AWS account and region
make diff        # preview what would change
make deploy      # upload
```

Options work with any target, for example `make deploy PROFILE=home REGION=us-east-1`.

- **Cache headers.** Art and fonts only change when their filename does, so they're cached for a
  year (`immutable`). `index.html`, the CSS and the JS never change name, so they go up as
  `no-cache, must-revalidate`. The web manifest is uploaded separately so it gets the
  `application/manifest+json` type iOS needs before it will treat the site as installable.
- **Upload order.** Assets first, entry points last, so someone loading the page mid-deploy never
  gets new HTML pointing at files that haven't arrived yet.
- **Pruning.** The asset pass deletes files that no longer exist locally. If anything else writes
  to the bucket, turn it off with `make deploy PRUNE=false`.
- **CloudFront.** Pass `DISTRIBUTION_ID=E123ABC` to invalidate `/*` after the last pass.
  `make check` confirms the id is visible to your credentials before any CDK runs, because a bad
  id fails at the very end and rolls the whole stack back.

`docs/`, `tests/`, `infra/`, the Makefile, the README and dotfiles never reach the bucket.
`make synth` prints the template without uploading anything.

</details>

## Fonts

Root's printed components use Luminari, Mrs Eaves Small Caps and Baskerville. Those are
commercial fonts and can't be shipped here, so each `@font-face` tries the installed font first
with `local()` and otherwise falls back to open-licensed lookalikes bundled in `fonts/`: Almendra
for titles, Libre Baskerville for body text, and a small-caps face for headers. The countdown and
other numbers use a tabular monospace font so the digits don't jump around.

## Credits

Root Timer is an unofficial fan project and is not affiliated with or endorsed by Leder Games.
_Root_ is designed by Cole Wehrle and published by [Leder Games](https://ledergames.com/). The
faction artwork is by Kyle Ferrin and belongs to its owners.
