# ollie userscripts

Two Tampermonkey / Violentmonkey userscripts. No build step, no server, no API
key. Paste the file into the extension and reload the site.

| File | Site | What it does |
| --- | --- | --- |
| `youtube-transcript.user.js` | `youtube.com` watch, shorts and live pages | Reads the transcript panel YouTube already renders and saves every cue as TXT, SRT, JSON or Markdown, or copies it. |
| `instagram-media-grabber.user.js` | `instagram.com` posts, reels, stories, highlights | Collects the photos and videos from what you actually browse, upgrades each photo to the full-size CDN variant, then writes the files. |

## Why the naive versions stopped working

YouTube's `/api/timedtext` endpoint answers `200` with an empty body for every
caption track now, so every "read the player response and fetch the caption
URL" downloader is dead. Caption track `baseUrl`s have also lost the `params`
blob that `get_transcript` needs, so those URLs cannot be upgraded either.

There are two routes left, and the script tries both in order:

1. **InnerTube.** The watch page carries a `getTranscriptEndpoint.params` blob
   on its transcript panel descriptor. One `POST` to
   `/youtubei/v1/get_transcript` with that blob and the page's own
   `INNERTUBE_CONTEXT` returns every cue with a `startMs`, in one response, no
   scrolling. This is exactly what YouTube's own panel calls.
2. **The panel.** YouTube gates route 1 per network: from a flagged address it
   answers `400 FAILED_PRECONDITION`, and the panel then spins forever. When
   that happens the script opens the panel itself, scrolls it until the segment
   count stops growing (it is lazy), and reads the rendered segments.

The status line says which route produced the cues, and distinguishes "this
video has no captions at all" from "YouTube has 31 caption tracks but would not
serve them from this network". Those used to look identical.

Instagram exposes one media item per page in `og:video` / `og:image`. A carousel
only renders the item you are looking at, and a highlight has no list endpoint
at all, so the script watches the DOM while you browse and keeps every distinct
signed CDN URL it sees. Nothing survives a tab reload because the links are
signed and short-lived.

## Install

1. Install [Tampermonkey](https://www.tampermonkey.net/) or
   [Violentmonkey](https://violentmonkey.github.io/).
2. Open the extension dashboard, choose **Create a new script**, and paste the
   contents of the `.user.js` file over the template.
3. Save, then reload the site.

Or drag the `.user.js` file onto a browser window with the extension installed.

## YouTube transcript

A small **Transcript** panel sits bottom-right on every watch page.

- **Grab transcript** asks InnerTube first; if that is refused it opens and
  scrolls the panel instead. Either way the four format buttons appear when the
  cues are in: `TXT`, `SRT`, `JSON`, `MD`, plus **Copy transcript**.
- TXT carries a `Source: <url>` header. Markdown links every line back to its
  timestamp. JSON records which route produced the cues. Copy puts
  `[mm:ss] text` lines on the clipboard, with an `execCommand` fallback for the
  cases where the async clipboard API refuses.
- Works on `/watch`, `/shorts/<id>` and `/live/<id>`; the id is read from the
  query string first and the path second.
- The file is named after the video title. Windows refuses a filename ending in
  a dot, so leading and trailing dots are stripped.

Limits: 20,000 cues per video. If YouTube renames the
`transcript-segment-view-model` element the selectors at the top of the file are
the only thing to update; if it renames the panel descriptor, `findTranscriptParams`
walks the page data rather than matching a fixed path, so it survives most
reshapes.

## Instagram grabber

A panel labelled with the item count sits bottom-right. Drag it by its header;
the position is remembered.

- **Grab this page** pulls the current post, reel or carousel into the list.
- **Collect while browsing** keeps watching the DOM. Browse a highlight or a
  carousel normally and every item you pass is added. Press **Stop collector**
  when done.
- **Save all** writes everything in the list, named
  `<handle>_<shortcode>_<n>.<ext>`. Press again to stop mid-run.
- **Clear list** empties it.

`Alt+Shift+G` grabs the page, `Alt+Shift+S` saves.

### Why the files are the size they are

Instagram serves a thumbnail and keeps the original behind the same URL with a
different transform hint. Every photo therefore carries two candidates: the
widest `srcset` entry the page offered, and the same URL with `stp=` rewritten
to `dst-jpg_e35_tt6`. The saver tries `fetch` first (a real blob, a real byte
count, no download-manager prompt), then `GM_download`, then the upgraded URL,
and only opens a tab when all of that fails. Video is taken from
`og:video` or the rendered `<video>` and saved as MP4.

Limits: 400 items per session. A paused reel's poster frame is collected as a
photo, because that is the only full-size still the page renders.

## Tests

```powershell
node userscripts\tests\ig.test.mjs
node userscripts\tests\yt.test.mjs
```

Instagram: 36 checks — the CDN rewrite table, `srcset` picking, path parsing,
the host allow-list, the dedupe key, the candidate chain and filename
sanitising.

YouTube: 60 checks — the timestamp round trip, the cue walker over a real
`get_transcript` response shape (`transcriptSegmentRenderer` nested inside
`actions[0].updateEngagementPanelAction.content.transcriptRenderer…`), split
runs joined back into sentences, `simpleText` cues, duplicate collapsing, a
cyclic structure that must terminate, and all four output builders byte for
byte. It also caught the filename bug below.

Both load the shipping script in a VM with a fake DOM, so the checked functions
are the ones that ship — not a reimplementation of them.

## Verified

| Check | Result |
| --- | --- |
| YouTube extractor, live browser | see the note below |
| `userscripts/tests/ig.test.mjs` | 36/36 |
| `userscripts/tests/yt.test.mjs` | 60/60 |
| Instagram post / reel / carousel / highlight DOM paths | covered by the collector fallback |
| External dependencies | none |
| Network calls made by the scripts | none beyond the site itself |

The live YouTube route was probed from this machine and is **gated**: from this
address, `/player` answers `UNPLAYABLE` for every client (WEB, ANDROID, IOS,
TVHTML5_SIMPLY_EMBEDDED_PLAYER, WEB_EMBEDDED_PLAYER), `/get_transcript` answers
`400 FAILED_PRECONDITION`, `timedtext` answers `200` with 0 bytes, and YouTube's
own transcript panel spins forever. The watch page still lists 31 caption
tracks for a popular video, so the tracks exist — the network is being refused.

That is why the status line separates the two failures. On a normal connection
route 1 should answer in one request; the parser for its response is what the
60 checks cover.
