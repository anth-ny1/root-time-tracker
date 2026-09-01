# Root Turn Timer

A per-turn time tracker for the board game **Root**. Static site — no build step, no
dependencies, no network. Everything runs in the browser and saves to `localStorage`.

## How it works

- **2–6 seats**, each identified by a Root faction (correct box colors) plus an optional nickname.
- **Expansion filter** on the entry page: uncheck a box and its factions leave the draft.
- **Banked time.** Each seat gets the per-turn allotment at the start of *their* turn, added to
  whatever they didn't spend last time. Finish early and the remainder rolls over.
- **Hard stop at zero.** The clock locks, the whole screen goes red, an alarm sounds. The turn
  can only be ended — or the table can grant extra time, which is logged in the stats.
- **Turn order** is the seat list itself — drag a seat, nudge it with the arrow keys, or shuffle.
  Whoever ends up on top goes first.
- **Pause** for rules lookups; **undo** the last turn transition (the time already spent stays
  spent — undo restores the seat exactly as it was at the moment END TURN was tapped).
- **Round tracker** and an end-of-game tally: turns, time used, average, times hit zero, extra
  granted, bank left, longest turn.
- Survives a reload or a locked phone: the clock keeps running on wall-clock timestamps, and a
  gap of more than a minute offers a "ran X while closed — Restore" banner.

## Run it on your phone

```sh
make serve
```

That starts a local server and prints both the localhost URL and your Mac's address on the
Wi-Fi. Open the second one on your phone (same network). In Safari, tap Share →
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
js/engine.js            pure, DOM-free state machine and time arithmetic
js/factions.js          faction data and the accessible color palette
js/storage.js           localStorage persistence with schema versioning
js/ui.js                all DOM rendering
js/audio.js             WebAudio alert tones + vibration
js/app.js               controller: events, tick loop, effects, wake lock
art/factions/           the fourteen faction portraits, plus head crops for badges
fonts/                  bundled open-licensed fallbacks and their licences
tests/                  106 node:test unit tests for the engine
docs/                   requirements, implementation plan, review reports
infra/                  AWS CDK stack that deploys this directory to S3
Makefile                serve, test, deploy
```

## Tests

```sh
make test         # 106 tests, engine only — no browser needed
```

The suite includes a seeded conservation-law property test: over randomized multi-round games it
asserts after *every* transition that banked + used time exactly equals granted time, so no path
through the state machine can quietly create or destroy time.

## Deploy

The live site is `roottimer.com`, served from an S3 bucket of the same name. That
bucket and its DNS already exist and are **not** managed here — the CDK stack in `infra/`
imports it by name and does one job: put the right files in it, with the right cache
headers, in the right order. Nothing it does can rename, replace or delete the hosting.

```sh
make install     # once: pulls the CDK toolchain into infra/node_modules
make check       # are the credentials real, and can they see the bucket?
make bootstrap   # once per AWS account+region: CDK's own staging bucket
make diff        # what would change
make deploy      # upload
```

Options compose on any target: `make deploy PROFILE=home REGION=us-east-1`.

**Cache headers.** Art and fonts change only when their filename does, so they go up as
`max-age=31536000, immutable`. `index.html`, the CSS and the JS keep the same names
forever, so they go up as `no-cache, must-revalidate` — otherwise a deploy would simply
never reach anyone still holding a cached copy. The web manifest is uploaded on its own so
it can be typed `application/manifest+json`; the wrong type is enough to stop iOS treating
the site as installable.

**Upload order.** Assets first, entry points last. A visitor who loads the page mid-deploy
gets old HTML with old assets, never new HTML pointing at files that have not landed yet.

**Pruning.** The asset pass syncs with `--delete`, so a renamed asset does not leave its
old copy in the bucket forever. If anything else ever writes into that bucket, turn it off:
`make deploy PRUNE=false`.

**CloudFront.** `roottimer.com` resolves to CloudFront IPs, so there is a CDN in front of the
bucket — but the deploying account could not see a distribution for it. Without an id nothing is
invalidated: new uploads carry `no-cache, must-revalidate`, so once objects have been through one
deploy the edge revalidates per request, but anything still holding pre-deploy headers can sit in
the edge cache for up to CloudFront's default TTL.

If you do have a distribution, pass its id and the stack invalidates `/*` at the end of the last
pass: `make deploy DISTRIBUTION_ID=E123ABC`. Find it with:

```sh
aws cloudfront list-distributions \
  --query "DistributionList.Items[].{Id:Id,Aliases:Aliases.Items}" --output table
```

`make check` verifies the id is visible to your credentials *before* any CDK runs. That gate
exists because an id the deploy role cannot see fails at the very last step and rolls the whole
stack back — two seconds of preflight instead of a five-minute rollback.

Only these files go up — `docs/`, `tests/`, `infra/`, the Makefile, the READMEs and every
dotfile stay out of the bucket. `make synth` prints the template without uploading
anything, and the staged bundle under `infra/cdk.out/` is exactly what would be sent.

## Fonts

Root uses Luminari (titles), Mrs Eaves Small Caps (headers) and Baskerville 10 Pro (body).
All three are commercial and cannot be redistributed here, so each `@font-face` tries the real
face via `local()` first — on your Mac, Luminari and Baskerville are already installed, so the
site renders in the genuine faces. Everywhere else (your phone) it falls back to bundled
open-licensed lookalikes in `fonts/`: Almendra for titles, Libre Baskerville for body, and a
real small-caps face for headers. The countdown and every scannable digit stay in tabular mono
by design.
