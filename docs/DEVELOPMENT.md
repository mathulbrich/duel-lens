# Duel Lens

A Chrome extension: press **Alt+Shift+Y**, point at any Yu-Gi-Oh! card on screen (a YouTube duel, a stream, a screenshot, a deck list) for a quick preview, click it or draw a box around it, and read the card right there; scan mode stays open until you leave it. Everything runs on your computer. An optional AI check sends the crop to Claude only when the match is unsure and you've turned it on.

- Design study (mockups and research): https://claude.ai/artifact/GyYh8rePhF38biGVKLz3cP
- Spec: `docs/superpowers/specs/2026-09-28-duel-lens-design.md`
- Plan: `docs/superpowers/plans/2026-09-28-duel-lens-v1.md`

## Install (personal use)

```bash
npm install
# the build needs both models in extension/models/ (see "Models"): dinov2-small-duel-v3b.q8.onnx and detector/card-detector.onnx
node build.mjs                  # builds dist/ (node build.mjs --no-detector: without the card detector, drag only)
```

1. Open `chrome://extensions` and turn on **Developer mode**.
2. Click **Load unpacked** and pick the `dist/` folder.
3. Pin the Duel Lens icon if you like.
4. Optional: change the shortcuts at `chrome://extensions/shortcuts`.

After rebuilding, click the reload icon on the extension's card in `chrome://extensions`.

**Firefox** (140 or later): `node build.mjs --target firefox` builds `dist-firefox/`. Open `about:debugging`, then **This Firefox**, **Load Temporary Add-on…**, and pick `dist-firefox/manifest.json` (it stays until Firefox restarts). See "Firefox" below for what differs.

**Opera** and **Edge** load Chrome's `dist/` as it is (Developer mode, **Load unpacked**). Only Opera's store needs its own build, `node build.mjs --target opera` (`dist-opera/`): see "Opera" below.

## Use it

| Action | How |
|---|---|
| Scan a card | **Alt+Shift+Y** (or click the toolbar icon). The frame freezes and, after a moment ("Finding cards…"), every card on it gets a thin gold outline, and a bar at the top of the viewport counts them ("Duel Lens · N cards · Esc to exit", with a ✕). Point at a card to light it up, click it to read it. A tilted or sideways card is outlined as it lies, so there is nothing to frame. |
| Read the next card | Scan mode stays open after a read: the frozen frame, every outline and the bar stay, and the card just read is marked as the current one. Click another outline (or drag, or set two corners) and its popover replaces the first. Every read goes to the history. |
| Preview on hover | Options → **Show card details**: **Full details on hover** (the default), **Quick preview on hover** or **Click**. With Quick preview on hover, resting the pointer on an outline for about 250 ms, or focusing it, shows a compact preview beside it: the name, the type line, ATK/DEF and the banlist and Genesys chips, no picture and no buttons ("Not sure: <name>", "Low match: click for options", "No match: click to try" when unsure). Esc hides it; the pointer can move onto it; a click opens the full popover. **Full details on hover** shows the whole card instead, kept out of the history until you click (Copy and YGOPRODeck only; a click on it pins the card). A preview records nothing: no history entry, no correction, never the AI. **Click** shows no preview. |
| Find a card by name | **Alt+Shift+F** (Mac ⌥⇧F) or the toolbar icon's right-click menu (**Find a card by name…**, the `contextMenus` permission) opens the side panel on its search box: 2+ letters search the local card list, no network. In scan mode, the bar's **Find card** button or **/** opens a search panel; the card picked shows in the popover as "Found by name". A lookup isn't added to the history, except when a scan matched nothing and the user picks a card with **Find card**: that is saved as a corrected read. |
| Report a wrong read | **Report issue** in the popover (on a wrong, unsure or unmatched card) lists what would be sent, and sends nothing before **Send report**. It becomes a public GitHub issue through the report relay (see "Report relay"). Firefox needs **Allow card reports** in Options → **Card reports** first. |
| Scan by drawing a box | Drag a box around the card instead; the artwork alone is enough. Or click two opposite corners: a click beside the cards (where there's nothing to pick) sets the first corner, and the next click, anywhere, finishes the box. Dragging always works: before the outlines appear, over an outline, and for a card that has none. While a popover is open, a click on an empty area only closes it (no corner). |
| Pick a card from the keyboard | **Tab** / **Shift+Tab** or the arrow keys step through the outlined cards; the one in focus shows its preview (Quick or Full details on hover); **Enter** reads it. |
| Close a card | **Esc**, the popover's **×** ("Close card details") or a click on an empty area of the frozen frame closes the popover; the outlines stay, and focus goes back to that card's outline. With a first corner set (above), **Esc** or a click back on that corner drops the corner first. |
| Leave scan mode | **Esc** with no popover open, the bar's **✕** ("Exit Duel Lens"), a right-click on the frozen frame, or the shortcut or toolbar icon again (no new capture). **Space** or **K** resumes the video: it leaves and plays the videos Duel Lens paused. A resize (other than the side panel opening after S) or a fullscreen change leaves too. |
| Other matches | **←** / **→**, or click a "Not it?" chip |
| Copy the card text | **C** |
| Keep the card in the side panel | **S**, or **Alt+Shift+U** to open the panel. Scan mode stays open: the page's resize as the panel opens after S doesn't count as a reason to leave. With the panel open, every read card becomes its card; a preview doesn't |
| AI check (optional) | Options → turn on the AI check and paste your Claude API key. "Ask AI" then appears in the popover when a match is unsure (never in a preview). |

While scan mode is open, Duel Lens takes its keys from the page (a capture-phase listener, `src/content/keys.ts`), so YouTube doesn't toggle captions, seek or change its layout underneath. Space and K, YouTube's play/pause keys, leave scan mode and resume the video; YouTube never sees them, so it doesn't toggle playback a second time.

Any video playing on the page pauses for as long as scan mode is open (the frozen frame is a picture of the moment you pressed the shortcut) and plays again when you leave, unless you had already paused it yourself: Duel Lens resumes only the videos it paused. The frozen frame stays up for the whole session, so no click reaches the page underneath.

The outlines come from Duel Lens's own card detector, which finds every face-up card on the frozen frame in one pass. Face-down cards, piles and sleeves are not outlined: there is nothing to read on them. A card it misses can still be dragged. A build made with `--no-detector` has no outlines: the hint says "Drag a box around a card", and you drag as before.

## How it works

- **Background service worker** (`src/background`): the shortcut grants `activeTab`. The worker first sends `prepare-capture`: the content script hides its UI and answers `{ ok: true }`, or, while scan mode is open, leaves it and answers `{ ok: true, closed: true }`, and then nothing is captured (so the shortcut and the toolbar icon toggle scan mode off). Otherwise the worker takes a screenshot of the tab, injects the content script, sends `begin-selection` with the screenshot and `reveal` (`Settings.display.reveal`: `'hover'` by default, or `'click'`), and routes messages. A `recognize` with `record: false` is a hover peek: the answer comes back without a history entry (no `entry`), and with no correction, no saved crops, no image prefetch and never the AI. It also keeps:
  - the card data (IndexedDB, re-checked weekly; its Genesys points daily, from the Genesys list alone)
  - the card image cache
  - scan history
  - the AI client
- **Content script** (`src/content`): a frozen-frame selection layer and the popover. They live in a closed shadow root in the browser's top layer, so they also show over fullscreen video. When the box is over a `<video>`, the crop comes from the video frame at native resolution.
  - **Scan mode** lasts from the shortcut until the user leaves: the frozen frame, the outlines and the bar stay mounted, and each read (a click, Enter, a drag, two corners) goes `selecting → scanning → result`, back to `selecting` when its popover closes. Leaving (Esc with nothing else open, the bar's ✕, a right-click, Space or K, the shortcut again, a resize or a fullscreen change; not the resize of the side panel opening after S) unmounts it all and resumes only the videos Duel Lens paused (`playback.ts`).
  - **Hover previews** (`reveal: 'hover'`): the pointer resting on an outline for about 250 ms, or focus on it, sends one peek at a time (the latest wins; one that comes back after the pointer moved on is dropped) and caches its answer per outline for the session. The compact preview follows WCAG 1.4.13: Esc dismisses it, the pointer can move onto it, and it stays until the pointer or focus leaves. A click on a previewed card shows the cached answer at once and sends `recognize` with `record: true` in the background for its history entry, which is attached when it comes.
  - **Reading the whole board** (`src/content/board.ts`): **B**, or the bar's "Read all cards", reads every
    outlined card in reading order, one at a time, through the same hover-peek path (`recognize` with
    `record: false`); a card already peeked or clicked isn't read again. Esc or the bar's **Stop** ends the
    run early and sends nothing. When it finishes, `show-board` opens the side panel (before any await, in
    the same gesture as `show-in-panel`) and saves `{ cards, at }` to `chrome.storage.session`: each card's
    id, `side` (`near`/`far`, by its centre against the middle of the biggest video frame holding it, or
    the frozen viewport) and `state` (`sure`/`low`/`not-sure`). The board is never written to history. The
    side panel's **Board** view lists the cards by player; a row opens that card's details, with a button
    back to the board.
- **Offscreen document** (`src/offscreen`), one queued scan at a time:
  1. Find the card. The card detector (the one that outlines the cards for click to scan) looks at the crop; the engine takes the card inside your box, or the one you clicked, preferring a face-up card over a face-down one, and straightens it by its 4 corners, so a card seen by a tilted camera comes out square. Its outline is first fitted to the card's edges (`src/offscreen/detector/refine.ts`), and the card is also straightened from that outline's box and from the box grown by 8%. When the detector finds no card there, or the build has none (`--no-detector`), the engine reads your box as drawn. A click also searches its own crop again (`CLICK_REDETECT` in `engine.ts`): a card found there replaces the outline only when it holds the clicked point, overlaps the outline by IoU 0.5 or more and lies more than 20° apart from it, and the crop doesn't also show the outline's own card. That reads the top card of a stack whose single outline came out tilted the wrong way. For a drag, a weak detection that fits your box much better than the card picked (`COVERED`) caps the answer at "Not sure": the box was drawn around a card lying under another (`.superpowers/sdd/2026-09-28-duel-lens-v1/click-stack-report.md`).
  2. Cut out the artwork: the straightened card's art box, in each view, when the detector found a face-up card; otherwise your box as a whole card or the artwork alone (a face-down pick is read both ways, and the model decides). Upside-down readings are tried only when the upright ones aren't sure.
  3. Embed the artwork with ONNX Runtime Web: on WebGPU when the browser has an adapter (about 2× faster
     for both the embedder and the card detector), WASM otherwise or whenever WebGPU fails to load, create
     a session or run (`src/offscreen/web-runtime.ts`, `createModelSession`). WASM takes over for good once
     it does; nothing new leaves the browser either way.
  4. Search the bundled int8 index of about 15k artworks (YGOPRODeck's, plus Konami's for the artworks YGOPRODeck lacks: see "Data").
- **Live check** (`src/content/live/`, spec `docs/superpowers/specs/2026-10-30-live-log-design.md`): the popup's switch (`live.check`) asks once for the optional `<all_urls>` host permission; the content script then reads the card under a resting pointer on any page.
  - **In a video** the Live loop (`controller.ts`) watches a tiny grey thumbnail about 5 times a second (`gate.ts`) and, when the picture changes or settles or the pointer rests on a spot not searched lately, sends one `live-analyze` request: the frame (JPEG, up to 1920 px), the cards already known (`skip`), the pointer, and the Speed. The offscreen document (`handler.ts` `analyzeFrame`) decodes it once, finds the cards, looks closer around the pointer when no card it found is there (`zoomArea`: a quarter of the frame at the screenshot's scale), and reads up to `TRACK.readsPerCycle` of them cut from that frame, the pointed one first, within `LIVE.readBudgetMs`. The tracker (`tracker.ts`) follows each card across frames, and votes (`vote.ts`) list it after two agreeing reads (one sure read shows its box).
  - **Speed** (`shared/live.ts` `LIVE_EFFORTS`): Light reads with the Light model (`light`, see "Models") and finds the cards with the frame's long side at 800 px (`detectSide`; 1280 otherwise); Best reads every view of a card at once (`thorough`) at a faster pace.
  - **In a picture** (`pictures.ts`) a resting pointer reads the card under it from the image's own pixels, or from a screenshot of the visible tab when the page won't let it (`live-check-shot`).
  - The models load when the switch goes on and stay loaded while it is on (`warm-live`, the keep-loaded alarm); the label says **getting ready** until they are (`live-warm-state`).
- **Models:** only our own. The embedding model is `dinov2-small-duel-v3b` (25.7 MB, 8-bit weights), our fine-tune of DINOv2 ViT-S/14 for duel video, set in `src/shared/models.ts`; the card detector is `card-detector` (6.2 MB), on a MobileNetV3-Large backbone, in `src/offscreen/detector/` (see "Models"). An earlier prototype used a third-party AGPL detector and classifier; it was replaced by our own models on 2026-09-29, and none of its code or models is in this repository. OpenCV.js, which looked for a dragged card's outline until our detector took over, was removed the same day, with 17.7 MB of `offscreen.js`.

## Models

The extension ships two models, both our own: one embedding model and the card detector.

The embedding model is `DEFAULT_MODEL_ID` in `src/shared/models.ts` (`build.mjs` copies only that model and its index): **`dinov2-small-duel-v3b`**, `extension/models/dinov2-small-duel-v3b.q8.onnx` (25.7 MB), the default since 2026-09-30. It replaced `dinov2-small-duel` (`extension/models/dinov2-small-duel.q8.onnx`, SHA-256 `02d9720530ff488397ad7db66423199dbd7a406b264b866eb695cdc59c638bee`), which stays registered and committed.

- **Provenance:** trained locally by [`tools/train`](../tools/train/README.md), from `facebook/dinov2-small`, in two stages.
  - `dinov2-small-duel` (run r2): each artwork's synthetic duel-video renderings are pulled onto its clean embedding. Cards released in 2026 and a random 5% of older ones were held out of training, and it finds them as well as the rest, so a new card needs only its index vector, never retraining.
  - `dinov2-small-duel-v3b` (runs r6-real and r6-real-b): `dinov2-small-duel` further fine-tuned on real card crops from 51 public tournament videos (15,167 card tracks, 68,632 crops, 2026-09-30), next to the synthetic renderings, with `dinov2-small-duel` as a frozen teacher on clean artwork. The crops are cards only: each is one card cut tightly from a frame, the frames themselves were never saved, and crops showing people were removed. The recipe and its numbers: `.superpowers/sdd/2026-09-28-duel-lens-v1/overnight-plan.md` and `overnight-p5-report.md`. The crops stay on the machine that made them (`data/overnight/`, not in git).
- **Licence:** Apache-2.0, like its base model.
- **In git:** unlike every other model, `.gitignore` re-includes this exact file (`extension/models/dinov2-small-duel-v3b.q8.onnx`), so it's meant to be committed with the source, not left for each clone to supply. Its index (`extension/data/index-dinov2-small-duel-v3b.*`) is committed too, and matches only this exact file: SHA-256 `4be9cf627538cbf5a352872670404cf81fca93ddcee7e039bfb5a110035936c9`.
- **Live check's Light model:** `dinov2-small-duel-v3b-light` (`LIGHT_MODEL_ID`), `extension/models/dinov2-small-duel-v3b-light.q8.onnx` (13.3 MB), ships with it (`build.mjs`) for Live check's Light speed. A student of v3b (6 of its 12 blocks, 168 px input resized inside the graph; `tools/train` run `s1-light`, `--depth 6 --size 168` distilled from `r6-real-b` epoch 1), 3.3x faster on WASM. It searches v3b's index (`indexOf`), so it has none of its own. Committed (`.gitignore` re-includes it), SHA-256 `b82ad6b73f4965f5fbe5aa850de7a5e78f8819348b15b02402d2cdbc112e497c`, pinned in `tools/release.mjs` too.

Until that commit exists (or on a clone made before it), get the model one of two ways:

1. **Copy it** (a minute) from a machine that has it into `extension/models/dinov2-small-duel-v3b.q8.onnx`, and check it with `shasum -a 256` against the value above.
2. **Rebuild it** with `tools/train`: follow [its README](../tools/train/README.md). It needs an Apple Silicon Mac (training runs on MPS) and Python 3.13, and takes about 3 hours: the data below (about 45 minutes, mostly artworks), then preparation, about 2 hours of training (`train.py --minutes 100`), export and quantisation. That rebuilds `dinov2-small-duel`; `dinov2-small-duel-v3b`'s second stage also needs the real card crops, which aren't in git, so a clone can't rebuild it exactly. A retrained model is a different model, so rebuild its index (below) and recalibrate its thresholds on the real test set (the method is in the comment by its thresholds in `models.ts`).

**The card detector,** `extension/models/detector/card-detector.onnx` (6.2 MB): it finds every card on a screenshot, each card's 4 corners (a keystone quad under a tilted camera) and whether it lies face up or face down.

- **Provenance:** trained locally by [`tools/train-detector`](../tools/train-detector/README.md), on synthetic duel-stream frames only (rendered from the card images and artworks under `data/`; no video frame). The network is a CenterNet-style oriented-box detector of our own design on a MobileNetV3-Large backbone, fine-tuned from `timm/mobilenetv3_large_100.ra_in1k` (pretrained on ImageNet-1k, whose images have their own research terms). The detector's report: `.superpowers/sdd/2026-09-28-duel-lens-v1/detector-report.md`.
- **Licence:** Apache-2.0, like its backbone's weights (THIRD_PARTY_NOTICES.md, 2.2).
- **In git:** unlike the other models it is kept with the source (`.gitignore` re-includes it), SHA-256 `0684357405a6467bbfedad98736521a04266917b3927a877af547d6eb5d07dba`. `node build.mjs` stops when it is missing (`--no-detector` builds without it: no click to scan), and `npm run release` refuses a build without it.
- **Rebuild it** with `tools/train-detector`: follow [its README](../tools/train-detector/README.md) ("Pipeline"; about 2.5 hours of training on an Apple Silicon Mac), then `final-eval.sh` installs it. The extension keeps its detections at confidence 0.4 or above (`CARD_DETECTOR.minConfidence`, `src/offscreen/detector/spec.ts`).

The embedding model's thresholds (`score` / `margin` / `floor`) are calibrated on real footage. Don't let `tools/benchmark.ts --apply` or `--write` overwrite them: the benchmark calibrates on synthetic `video`, which is too easy for this model to separate right answers from wrong ones.

The other entries in `MODELS` are benchmark candidates that don't ship: `dinov3-small-q4` (the previous default, Meta's DINOv3 licence), `dinov3-small`, `dinov2-small`, `dinov2-small-q4`, `mobileclip-s0` (research-only licence) and `mobilenetv3-large`. Fetch them with `npx tsx tools/fetch-models.ts --models <id>` (needs Python with the `onnx` package). `benchmark.ts --apply <report>` rewrites their thresholds; afterwards set `dinov3-small-q4`'s `floor` back to `0.5`, which was lowered by hand so that low-quality video shows "Not sure" with alternatives instead of "nothing found".

## Data

The card data (`extension/data/cards.json`) and the default model's index (`extension/data/index-dinov2-small-duel-v3b.*`) are already built. To rebuild them:

```bash
npx tsx tools/fetch-cards.ts                     # YGOPRODeck card data (seconds)
npx tsx tools/fetch-artworks.ts                  # ~15k artwork crops into data/artworks (~30–45 min, resumable)
npx tsx tools/fetch-card-back.ts                 # the card back, from Yugipedia
npx tsx tools/build-index.ts --model dinov2-small-duel-v3b   # needs the model (see "Models"); ~8 min
```

`fetch-cards.ts` also merges in each card's Genesys points (YGOPRODeck's `format=genesys` list). To refresh only the points, and keep the card list in step with the committed index, run `npx tsx tools/fetch-cards.ts --merge-genesys`.

The index leaves out YGOPRODeck's placeholder artworks (the card back, served as a new card's art until the real one is uploaded). The extension's self-updating index adds those cards once their art is up. `fetch-artworks.ts` keeps a placeholder (card-back) picture it has saved like any other file, so a refresh after YGOPRODeck uploads the real art must first delete those files: today `data/artworks/100460050.jpg` (Ghostrick Lich) and `data/artworks/100460054.jpg` (Ghostrick Art).

**Artworks YGOPRODeck lacks.** Some cards have more official artworks than YGOPRODeck has images (Artemis, the Magistus Moon Maiden's second artwork, Ash Blossom's third…). Both committed indexes (`dinov2-small-duel-v3b` and `dinov2-small-duel`) also hold vectors of those artworks, computed from Konami's own card renders as mirrored by ygoresources (`data/raw/ygoresources-artworks-manifest.json`). Build time only: the renders stay in `data/alt-artworks/` (not in git), no picture ships, and the extension never contacts ygoresources. At runtime a match on one of them shows the card's own YGOPRODeck image (`src/shared/alt-artwork.ts`).

```bash
npx tsx tools/fetch-alt-artworks.ts               # Konami's renders into data/alt-artworks (1 request/s, ~12 min, resumable; --all: OCG-only artworks too)
npx tsx tools/add-alt-artworks.ts --models dinov2-small-duel-v3b,dinov2-small-duel   # decides which are missing, appends them to both indexes
```

- **Which cards:** those whose Konami artworks (Rush Duel prints aside) outnumber their YGOPRODeck images. By default only the artworks printed in the TCG are fetched. The renders are the clean Neuron ones, never the watermarked "SAMPLE" copies; the English render first, else the Japanese one of the same artwork.
- **Which artworks are missing** is decided by similarity, not by artwork number: each render's art box is cut as `fetch-artworks.ts` cuts a full card image, embedded, and compared with its card's YGOPRODeck vectors (with the default model). An artwork at cosine 0.95 or more to one of them is that image: covered. Below that, a YGOPRODeck image covers only the one Konami artwork closest to it, at 0.85 or more (the same image, scanned differently or rendered with a blank Pendulum box): the card's other versions of it, such as a TCG print with an edited detail or a recoloured print, are prints YGOPRODeck lacks. Then:
  - **Near-duplicates within a card:** missing artworks of one card linked at 0.95 or more, directly or through another, keep one per group (the lowest artwork number).
  - **Shared with another card:** a missing artwork at 0.95 or more to another card's YGOPRODeck image is left out.
  - **Look-alikes across cards:** missing artworks of different cards at 0.95 or more to each other stop the run, unless `LOOKALIKES_KEPT` in `tools/add-alt-artworks.ts` lists their cards, with why. Keeping only one of such a group would make the other cards' prints read as it, confidently. Today it lists one group: the TCG prints of Spirit Message "I", "N", "A", "L" and Destiny Board.
  - The decisions and every score go to `data/alt-artworks/report.json`.
- **The extras** come after every YGOPRODeck entry, with synthetic image ids (`-(konamiId × 100 + artwork)`: negative, so never a YGOPRODeck id) and their provenance in the `.meta.json` (`source: "konami"`, `konamiId`, `artwork`; the summary in `altArtworks`). The tool keeps every other vector and entry byte for byte (it prints the hashes), and `builtAt` and `dbVersion` too. It prints the extras it adds and removes against each index, and a run with nothing new changes no byte.
- **Missing renders stop it.** When an artwork in scope has no usable render (not fetched, or not a whole card), or an index holds extras outside the run's scope (made with `--all`), `add-alt-artworks.ts` writes nothing and exits 1. `--allow-missing` writes anyway, without those extras.
- **The manifest** (`data/raw/ygoresources-artworks-manifest.json`, 21.5 MB) is ygoresources' index of Konami's card renders, `https://artworks.ygoresources.com/manifest.json`. It is keyed by Konami card id, then artwork number, with the render paths per language. The copy in `data/raw/` was downloaded on 2026-09-28 (the server's Last-Modified: 2026-09-28 09:01 GMT). To refresh it, download it once, then run both commands:

  ```bash
  curl -fsS -A 'DuelLens/0.1 (personal project; +https://github.com/mathulbrich/duel-lens)' \
    -o data/raw/ygoresources-artworks-manifest.json.part https://artworks.ygoresources.com/manifest.json \
    && mv data/raw/ygoresources-artworks-manifest.json.part data/raw/ygoresources-artworks-manifest.json
  ```
- **Refresh the extras** (a new manifest, new cards): run both commands again. The fetch skips the renders it has; `add-alt-artworks.ts` replaces the extras. The committed-index test (`tools/lib/alt-artworks.test.ts`) pins their count: update it with the refresh, on purpose.
- **After a full `build-index.ts` rebuild,** run `add-alt-artworks.ts` again: `build-index.ts` writes YGOPRODeck's artworks only, and warns when the index it overwrites held extras.
- **The self-updating index** only ever asks about and downloads YGOPRODeck ids; it keeps the extras, and never fetches them.

**Extended-art ("overframe") faces.** Some prints spread the full illustration across the whole card, with no
frame around the art. `tools/overframe/list-ea-prints.ts` lists every extended-art print from Yugipedia's set
lists, and `tools/overframe/fetch-ea-art.ts` downloads each one's face (the illustration alone, without the
card's name, stars or text box) from ygoresources, one request a second, per the `yugioh-artworks/artworks-index`
README's "individual card artworks on demand" option. The result is `data/overframe/ea-cards.json` (one record
per print, with an `id` once the card is in `cards.json` and an `artFile`), with the faces themselves in
`data/overframe/art/<id>.png` (not in git). `tools/build-index.ts --ea FILE` (the default when
`data/overframe/ea-cards.json` exists; `--no-ea` leaves them out) cuts each face the same art-box window the
extension cuts from a straightened card and adds it to the index, tagged `print: 'ea'`
(`src/shared/index-format.ts`); the card finder scores it like any other vector of that card. `tools/train/
eval-gate.ts --index-dir DIR` reads a trial index built this way instead of `extension/data`'s, and
`--detector FILE` swaps in a candidate card detector for the same gate. For training: the detector's generator
(`tools/train-detector/scene.py`) draws a share of face-up cards from a real extended-art face instead of a
synthetic rendering (the `extended_art` kind; `--ea-p` / `DL_EA_P`, default 0.06), and a share of those with
the text box left blank and the top washed out (`DL_EA_BLANK_P`, default 0.35) to match how a foil overframe
print often reads on a low-quality stream; the embedder's generator (`tools/train/synth.py`) takes the same
idea through its mix keys `ea` and `eaBlank`.

**Real test set.** Real frames from nine productions judge every recogniser: YCS Paris 2026 (two streams), World Championship 2026, WCQ Stuttgart 2026, Team Solemn Circus locals, the Houston regional (and a 720p rendition), YCS Columbus, a hand-held deck-profile close-up and DarkLaw locals (an oblique camera). They are local only, like all of `data/`: the frames are in `data/debug/frames/`, the labels in `data/realset/` (formats in [`tools/realset/README.md`](../tools/realset/README.md)):
- `set.json`: 120 labelled cards (80 identified by a person, 40 pseudo-labelled by that earlier prototype's classifier and checked against the artwork);
- `excluded.json`: 32 detections left out (hands, sleeves, cards too small to identify);
- `negatives.json`: 70 boxes around things that are not a face-up card (deck piles, sleeves, empty zones, artwork printed on the mat).

```bash
npx tsx tools/eval-real.ts --recognizer engine --negatives data/realset/negatives.json   # the extension's engine, with its card detector
npx tsx tools/eval-real.ts --recognizer engine --no-detector --negatives data/realset/negatives.json   # as a --no-detector build
npx tsx tools/train/eval-synth.ts --models dinov2-small-duel --n 300      # synthetic levels, seen vs unseen cards
npx tsx tools/benchmark.ts --n 1000 --seed 1 --web                        # every candidate model, synthetic levels
```

`eval-real.ts` reports each production and each label source separately, and writes `data/realset/results-engine-<model>.json`. Add `--raw` to record every row's scores before any threshold, for calibration, `--thorough` to read every view at once (Live's Best), and `--model-file <onnx>` to try another build of `--model`'s network (a `tools/train` candidate) with that model's index and thresholds.

Data sources and their rules:
- **YGOPRODeck API:** at most 20 requests per second (the tools use 8). Download the data and images once and keep them.
- **Yugipedia:** at most 1 request per second, with a descriptive User-Agent.
- **ygoresources** (a fan site that mirrors Konami's official card data and card renders): build time only, at most 1 request per second, one at a time, with a descriptive User-Agent; download each render once and keep it.

## Tests

```bash
npm test                          # unit tests (Vitest)
npm run typecheck                 # type check (a fresh clone needs only npm ci)
npm run typecheck:e2e             # the E2E harness and browser-driving tools (needs npm install in test/e2e/)
npx tsx test/e2e/run.ts           # end-to-end: headless Chrome for Testing + the extension on a board of real cards
```

The end-to-end harness builds `dist-e2e/`, a test-only build that adds the `<all_urls>` permission because automation can't press the shortcut. It has its own Puppeteer install in `test/e2e/` (run `npm install` there once) and needs the card images in `test/fixtures/cards/`. Set `DUEL_LENS_E2E_DIST=<dir>` to build and load that build from `<dir>` instead of `dist-e2e/`, so a run doesn't clobber another one already using the default folder.

**Click to scan:** `npx tsx test/e2e/run.ts --click` clicks each fixture card's outline instead of dragging, and `--real --click` clicks the centre of every real-set box (a click that lands on no outline is a miss for a card and a pass for a negative). Both report shortcut → outlines and click → popover times. `--fake-detect` feeds fake outlines, to test the click UI on its own. A build without a card detector (`--no-detector`) makes them print SKIPPED and exit 0.

**Live on a hand of cards:** `npx tsx test/e2e/hand-timing.ts --ext ours --youtube` (`COMPARE_EFFORT=light|balanced|best`) plays a user-given YouTube duel, rests the pointer on each of 5 hand cards for 6 s and reports how soon each card's box showed, any wrong one, and Live's trail (every detection and read, with its timings). `test/e2e/low-end/run.sh mid hand` runs it on a weak computer.

**A slow computer:** `test/e2e/low-end/run.sh low` runs the real-set clicks (Chrome's and Opera's builds) and the Firefox E2E in a Docker container with 2 cores, a CPU quota, 4 GB and no GPU, and reports the timings and peak memory. Profiles, method and findings: `test/e2e/low-end/README.md`.

**Scan mode and hover previews:** the board run also drives the session flows. Scan mode staying open: a click on one card shows its popover, a click on a second card replaces it, Esc closes the popover, a second Esc leaves, and the video plays again. A hover preview: the preview shows, the pointer moves onto it, Esc hides it, a hover shows it again, and a click pins the card, after which the history holds exactly one entry. The **Click** setting: no preview shows. The same a11y checks (focus, no shadow-root leak) run on each.

**Card text language (needs the network):** `npx tsx test/e2e/card-language.ts [fr ja …]` picks each language in Options' real select, which downloads its pack from YGOPRODeck (`cardinfo.php?language=<code>`), reports the time and the size on the wire, boxes Dark Magician and checks the popover's translated name (with its `lang`) and English subtitle (screenshots `test/e2e/out/card-language-<lang>.png`), then picks English again and checks the pack is removed. It isn't part of `run.ts`, which needs no network for card text. The packs live in their own IndexedDB database, `duel-lens-card-text` (`src/background/card-text.ts`); the language list, sizes and the feature's UI strings are in `src/shared/card-languages.ts`.

**The crop build's image mode:** `npx tsx test/e2e/run.ts --store-images` builds and drives the crop build (`build.mjs --no-remote-images`) on the board: each popover must show the user's own crop, the service worker must request nothing from `images.ygoprodeck.com`, and every scan must keep its small picture for the side panel.

**Retina/HiDPI:** `--dpr=N` (the board only) runs the browser at devicePixelRatio N, checked on the first card, so the capture → outline → crop chain is tested at scale too.

**Real footage:** `npx tsx test/e2e/run.ts --real [--limit N] [--only cards|negatives] [--compare FILE|none]` shows each frame of the real test set (see "Data") at 1:1 and devicePixelRatio 1, drags the extension's selection over every box, and reads the popover. A card passes when the popover's top card is right (sure or "Not sure") and no sure answer is wrong; a negative passes unless the popover is sure of a card. It compares each row with `tools/eval-real.ts`'s results file (default `data/realset/results-engine-<DEFAULT_MODEL_ID>.json`, today `results-engine-dinov2-small-duel-v3b.json`, so run the engine eval first) and writes `test/e2e/out/real-results.json`.

**Firefox:** `npm run e2e:firefox` (`test/e2e/firefox.ts`) builds `dist-firefox-e2e/` and drives Firefox over WebDriver BiDi (Puppeteer's own, from `test/e2e/node_modules`; `FIREFOX_BIN` picks the Firefox, else `/Applications/Firefox.app` or `firefox` on the PATH). It scans the board's 8 cards by drag and by click, checks H1, checks that S on a popover opens the panel's popup window, then the idle checks with Firefox's real 30 s timeout: the event page is suspended once scan mode is closed and the next scan still reads its card; it is not suspended while scan mode is open (the keep-alive). It writes the latency to `test/e2e/out/firefox-report.json`. Options: `--headful` (a visible window, the only place Firefox offers a WebGPU adapter: the embedder then runs on WebGPU, the "mixed" setup), `--skip-idle` (about 80 s faster), `--idle-ms N`, `--soak N` (a self-updating-index run of N artworks left alone, to check that Firefox doesn't cut it off), `--no-build`. `DUEL_LENS_E2E_DIST` works as for `run.ts`. BiDi can't reach moz-extension:// pages, so an E2E-only content script on the board (`src/background/e2e-bridge.ts`) relays the test's calls to the event page's debug hook.

**Opera:** `DUEL_LENS_E2E_TARGET=opera npx tsx test/e2e/run.ts [--click]` runs the same board test on the Opera build (`build.mjs --e2e --target opera`, into `dist-opera-e2e/`), in Chrome for Testing: Opera is Chromium, and what differs is the packaging, which this checks end to end. The offscreen document's DuelLens messages, each packed file's decode time included, print as `[offscreen]`. `DUEL_LENS_E2E_DIST` works as usual.

## Firefox

`node build.mjs --target firefox` (`__DUEL_LENS_FIREFOX__`) builds the same sources with these differences, all in `build.mjs` `firefoxManifest` and behind the flag:
- **The engine:** Firefox has no `chrome.offscreen`. Its MV3 background is an event page with a DOM, so the engine runs there: `engine.js` (`src/offscreen/in-page.ts`), imported at the first engine request (`src/background/offscreen-client.ts` `toEngine`). `src/offscreen/engine-handler.ts` builds the same handler for both.
- **Execution providers (decision D-FF1):** the embedder on WebGPU when Firefox offers an adapter, otherwise WASM; the card detector always on WASM, which is faster there (62 against 292 ms a screenshot). The native-frame run is then skipped, as on any WASM detector. Firefox can't make an extension page cross-origin isolated, so WASM runs one thread. Gate: `BROWSER_ORT_BROWSER=firefox npx tsx src/offscreen/__measure__/webgpu-parity.ts` (cosine ≥ 0.9995 on 200 crops), and `tools/eval-real.ts` through `webgpu-hooks.mjs` with `BROWSER_ORT_BROWSER=firefox BROWSER_ORT_DETECTOR=node`.
- **The keep-alive (D-FF3):** Firefox suspends an idle event page after 30 s, and the engine with it. While scan mode is open, the content script pings every 20 s (`src/content/keep-alive.ts`, `src/shared/keep-alive.ts`), so a slow user doesn't pay a cold reload. Only then.
- **The side panel** is Firefox's sidebar (`sidebar_action`). Firefox opens it only from a user action: the open-panel shortcut works; S, "Keep in side panel" and B open the popup window instead (`src/background/panel.ts`).
- **Manifest:** an event page (`background.scripts`), no `offscreen` or `sidePanel` permission, none of the keys Firefox warns about (`cross_origin_*`, `use_dynamic_url`), the add-on id `duel-lens@mathulbrich.github.io`, Firefox 140 or later, and the data-collection declaration (D-FF4): none required, `websiteContent` optional for the AI check, which Options requests with `api.anthropic.com` (`src/shared/hosts.ts` `askAiPermissions`).
- **No `storage.local.setAccessLevel`:** content scripts can read `storage.local` in Firefox, which is why the API key and the history live in IndexedDB in every browser (D-FF2).

**Release:** `npm run release -- --firefox` writes the XPI and the source zip for AMO, after checking that Firefox loads the build with 0 warnings and that the source zip rebuilds it byte for byte. `store/firefox.md` has the submission steps, the reviewer notes and the manual checks to do before each release: the shortcut, the toolbar button, Alt+Shift+U, S, the sidebar's width, idle, and the AI check's permission prompt.

## Opera

addons.opera.com refused 0.9.3's zip: "Invalid type on file: data/index-dinov2-small-duel-v3b.bin". Opera publishes no list of allowed types and appears to judge a file by its content too, so every raw binary file would fail the same way. `node build.mjs --target opera` (`__DUEL_LENS_OPERA__`) builds Chrome's extension with these differences:
- **Packed files:** each `.bin`, `.onnx` and `.wasm` (the artwork index, both models, ONNX Runtime's WASM and WebGPU runtimes) ships as base64 text in 76-character lines, `<file>.b64.txt`, and `packed-assets.json` lists every original's size and SHA-256 (`build.mjs` `packBinaryFiles`). JS, JSON, HTML, CSS, PNG and the woff2 fonts are unchanged.
- **The offscreen document** is `src/offscreen/opera.ts`: Chrome's (`index.ts`) with `packedFetch` (`src/offscreen/packed-assets.ts`) in front of `fetch`. A request for an original file answers with its bytes, decoded (`Uint8Array.fromBase64`, else `atob`) and checked against the list's size and SHA-256; a mismatch rejects the fetch with "… is corrupted", so the engine fails loudly rather than run another model. The index and model loaders (`engine-handler.ts`, `web-runtime.ts`) and ONNX Runtime's own fetch of its `.wasm` (served as `application/wasm`, so `instantiateStreaming` still compiles it) read the bytes unchanged. ONNX Runtime 1.30 also takes `env.wasm.wasmBinary` (the WASM and the WebGPU build alike), but that needs the bytes before the first session: both runtimes (41 MB) decoded at every engine start, or code in `web-runtime.ts` that would change Chrome's bundle. Through `fetch`, only the runtime in use is decoded, when it is used.
- **Nothing else changes:** the other bundles never import `opera.ts` or `packed-assets.ts` (esbuild keeps an `if (false)` statement in its output, so the flag alone would have changed them), and the Chrome, Edge and Firefox builds are byte for byte what they were. `tools/release.test.ts` builds both and checks that every Opera file but `offscreen.js` is Chrome's, and that each packed file decodes to Chrome's.
- **Cost:** decoding and hashing everything the engine loads takes about 0.16 s at its first load (Chrome for Testing on an Apple M-series Mac: index 17 ms, embedder 69 ms, detector 16 ms, WebGPU runtime 60 ms or WASM runtime 31 ms), about 0.1 s more for the whole warm-up. The decoded bytes aren't kept. The zip is 56.6 MB against 46.4 MB (0.9.3), since base64 deflates less well than the binaries.

**Release:** `npm run release -- --opera` runs tsc, Vitest and the E2E test on the Opera build, builds `release/build-opera/` and writes `release/duel-lens-<version>-opera.zip`. `verifyBuild` (`target: 'opera'`) refuses any raw `.bin`, `.onnx` or `.wasm`, decodes every packed file strictly and checks it against `packed-assets.json`, checks the models' pins (`MODEL_SHA256`) on the decoded bytes, and checks that `offscreen.js` bundles `packed-assets.ts`; it also refuses packed files in any other build. Its size budget warns for this build (118.6 MB unpacked, two files over 30 MB): expected. `store/opera.md` has the upload steps.

## Report relay

**Report issue** posts to `relay/`, a Cloudflare Worker (free plan) that opens a GitHub issue in `mathulbrich/duel-lens` as the "Duel Lens Reports" GitHub App, so users need no GitHub account. The extension's side is `src/background/report.ts` and `src/content/report-panel.tsx`; its address is `REPORT_RELAY_URL` in `src/shared/hosts.ts`. `relay/README.md` has the threat model (the key's scope, rate limits and the daily cap, content checks, how to take an image down), the one-time setup and how to deploy. The relay's tests (`relay/src/**/*.test.ts`) run in the main Vitest (`npm test`, or `npx vitest run relay`). The relay is not part of any extension build.

## Glare harvest

`tools/glare/` collects real examples of cards washed out by glare, for a glare test set. `harvest.ts` scores duel frames already on this machine (read only, never online) with the card detector and the engine, and keeps what could be glare under `data/debug/glare/harvest/` (gitignored); `metrics.ts` has the glare metrics and score, `sheet.ts` draws a contact sheet of a harvest file. Usage, options and the pipeline are in the header comment of `tools/glare/harvest.ts`.

## GitHub release

A release zip is built by GitHub from its tag: pushing `v<version>` runs `.github/workflows/release.yml`, which builds the zip, attests its provenance and drafts the release. The steps (tag, compare the SHA-256, publish) are in `docs/release/packaging.md`, "GitHub release", and in `docs/release/RELEASE-CHECKLIST.md`.

## Interface languages

Every string the interface shows comes from `chrome.i18n` through `t()` in `src/shared/i18n.ts` (the content script, the extension pages and the service worker alike); `tRich()` in `src/shared/i18n-rich.tsx` puts a component (keycaps, a link, an icon) into a message's placeholder, and `withKeys()` draws the key names a sentence mentions (Esc, Space, K…) as keycaps. English, `extension/_locales/en/messages.json`, is the default locale and the source; the other locales are `de`, `es`, `fr`, `it`, `ja`, `ko`, `pt_BR` and `zh_CN` (`UI_LOCALES`). Card data and the legal pages (privacy policy, licences) stay in English and never go through `t()`.

To add or change a string:

1. Add it to `en/messages.json` with a `description` that says where it shows and what each placeholder holds. Write a whole sentence: put links, bold words and keycaps in it as `$placeholders$` (rendered with `tRich()`), never as English glue around separate keys. A plural is two keys, `…_one` and `…_other`, and the code picks one.
2. Use it as a literal key: `t('my_key', value)`. The type check rejects a key `en` doesn't have, and the tests throw on one at run time (`test/setup-i18n.ts` resolves every key from `en`, so English expectations hold).
3. Add the same key, with the same placeholders, to every other `_locales/<locale>/messages.json`. A changed English message needs its translations redone too.
4. Run `npx vitest run src/shared/i18n.test.tsx`. It fails when a locale file has a key too many or too few, or other placeholders than `en`; when an `en` key isn't used in `src/` or the manifest; when the code asks for a key `en` lacks; or when a language's store description (`extDescription`) is over 132 characters. A locale whose file doesn't exist yet is skipped.

**Interface language** (Options; `Settings.display.uiLanguage`, `src/shared/ui-language.ts`): `'auto'` leaves `chrome.i18n` (the browser's language); any other locale's catalog is read from `_locales/<locale>/messages.json`, merged over English, and handed to `setUiMessages()`, which `t()` and `uiLang()` then read first. Each extension page's `index.tsx` loads it before importing the page (`main.tsx`) and reloads the page when the setting changes; the service worker loads it at start and on a change (`src/background/ui-language.ts`), remakes the icon's menu, and gives the words to the page's script (in `live-check-state`'s answer, and in a `ui-language` message to every tab), which can read neither the settings nor the extension's files. So **code that runs in the page's script or the service worker must not call `t()` while its module loads**: a word built then would stay in the browser's language. Use a getter (`get scanning() { return t('…'); }`), a function, or call `t()` where the word is shown; `src/content/ui-language.test.tsx` checks the existing ones.

Dates and numbers follow the interface's language too (`formatDate`, `formatNumber`, `uiLang()`), and each page's `<html lang>` and the overlay's root carry it, while card names and text carry the card's own language (`en` unless a card text language pack translated it). The bundled fonts are Latin subsets, so Japanese, Korean and Chinese text falls back to the system's fonts. `tools/release.mjs` checks that every `_locales/` file parses, that the manifest's `__MSG_…__` keys exist in `en` and that each language's description fits the Web Store.

To see another language: Chrome uses its own UI language, and on macOS it ignores `--lang`, so the E2E harness also passes `-AppleLanguages (<lang>)`. `DUEL_LENS_E2E_LANG=de` makes the harness launch Chrome in German (`test/e2e/harness.ts`, `langArgs`); without it, every E2E run is in English, which its checks expect.

## Before publishing to the Chrome Web Store

- **Licences:** the shipped embedder (`dinov2-small-duel-v3b`) is Apache-2.0, from `facebook/dinov2-small`, and the card detector is Apache-2.0, from timm's MobileNetV3-Large weights: include the licence and the attributions (`THIRD_PARTY_NOTICES.md` does, and every build carries it). The other candidate models (DINOv3 under Meta's licence, research-only MobileCLIP) don't ship, and neither does OpenCV.js or the earlier prototype's AGPL code or models (`npm run release` refuses a build with any).
- **Images:** DONE (decision D2, 2026-09-29). Every build, the store build included, fetches YGOPRODeck's official card images and artwork from the user's own browser — once per image, then cached — rather than re-hosting them. The manifest asks for host access to `images.ygoprodeck.com`, since it sends no CORS headers. `node build.mjs --no-remote-images` builds the older, text-only crop variant instead (the user's own selection as the picture, no host permission), kept as a one-flag rollback.
- **Test build:** remove the E2E-only `<all_urls>` build. The store build asks for `activeTab` plus the `images.ygoprodeck.com` host permission at install, as a plain `node build.mjs` produces today; `<all_urls>` is optional, asked for only when the user turns Live check on (listed in `store/privacy-practices.md`).

Yu-Gi-Oh! card names, text and images belong to Konami. This is an unofficial personal project.
