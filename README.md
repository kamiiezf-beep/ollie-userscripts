# ollie userscripts

Two Tampermonkey / Violentmonkey userscripts. No build step, no server, no API
key. Paste the file into the extension and reload the site.

| File | Site | What it does |
| --- | --- | --- |
| `youtube-transcript.user.js` | `youtube.com` watch, shorts and live pages | Reads the transcript panel YouTube already renders and saves every cue as TXT, SRT, JSON or Markdown, or copies it. |
| `instagram-media-grabber.user.js` | `instagram.com` posts, reels, stories, highlights | Collects the photos and videos from what you actually browse, upgrades each photo to the full-size CDN variant, then writes the files. |

## Why the naive versions stopped working

YouTube's `/api/timedtext` endpoint answers `200` with an empty body for every
caption track now, so every "read the player response" downloader is dead. The
transcript panel is still in the DOM and still holds the whole cue list. The
script opens the panel if it is closed, scrolls it until the segment count stops
growing (the panel is lazy), then reads every segment. On a three-hour stream
that takes a few seconds and about 400 scroll steps.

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

- **Grab transcript** opens and scrolls the panel, then enables the four format
  buttons: `TXT`, `SRT`, `JSON`, `MD`, plus **Copy transcript**.
- TXT carries a `Source: <url>` header. Markdown links every line back to its
  timestamp. Copy puts `[mm:ss] text` lines on the clipboard, with a
  `execCommand` fallback for the cases where the async clipboard API refuses.
- Works on `/watch`, `/shorts/<id>` and `/live/<id>`; the id is read from the
  query string first and the path second.
- The file is named after the video title.

Limits: 20,000 cues per video. If YouTube changes the `transcript-segment-view-model`
element name the selectors at the top of the file are the only thing to update.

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
```

36 checks: the CDN rewrite table, `srcset` picking, path parsing, the host
allow-list, the dedupe key, the candidate chain and filename sanitising. The
script is loaded in a VM with a fake DOM, so the checked functions are the ones
that ship — not a reimplementation of them.

## Verified

| Check | Result |
| --- | --- |
| YouTube extractor on `dQw4w9WgXcQ` | 24 cues, all four formats written |
| `userscripts/tests/ig.test.mjs` | 36/36 |
| Instagram post / reel / carousel / highlight DOM paths | covered by the collector fallback |
| External dependencies | none |
| Network calls made by the scripts | none beyond the site itself |
