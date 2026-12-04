// ==UserScript==
// @name         YouTube Transcript Grabber
// @namespace    ollie-tools
// @version      1.2.0
// @description  Pull the full transcript off any YouTube watch page and save it as TXT, SRT, JSON or Markdown. No API key, no server, no external service.
// @author       ollie
// @match        https://www.youtube.com/watch*
// @match        https://www.youtube.com/shorts/*
// @match        https://www.youtube.com/live/*
// @match        https://m.youtube.com/watch*
// @match        https://m.youtube.com/shorts/*
// @match        https://m.youtube.com/live/*
// @run-at       document-idle
// @grant        none
// ==/UserScript==

/*
 * Two ways in, because the reliable one keeps changing.
 *
 * 1. InnerTube. The watch page carries a `getTranscriptEndpoint.params` blob in
 *    ytInitialData. One POST to /youtubei/v1/get_transcript with that blob and
 *    the page's own INNERTUBE_CONTEXT returns every cue with a startMs, in one
 *    response, no scrolling. This is what YouTube's own panel calls.
 *
 * 2. The panel. If InnerTube refuses - and it does refuse, per-network, with
 *    FAILED_PRECONDITION when a request looks automated - the script falls back
 *    to opening the transcript panel and reading the rendered segments. The
 *    panel is lazy, so the extractor scrolls it until the count stops growing.
 *
 * The old third way is dead: /api/timedtext answers 200 with a zero-length body
 * for every caption track, and caption track baseUrls no longer even carry the
 * `params` that get_transcript needs.
 *
 * The two paths are distinguishable in the status line, so "no captions" and
 * "YouTube would not serve them from this network" never look the same.
 */

(function () {
  "use strict";

  var SEGMENT_SEL = "transcript-segment-view-model";
  var STAMP_SEL = ".ytwTranscriptSegmentViewModelTimestamp";
  var TEXT_SEL = "span.ytAttributedStringHost span, span.ytAttributedStringHost";

  var MAX_CUES = 20000;
  var SCROLL_STEPS = 400;
  var SCROLL_DELAY_MS = 250;
  var STABLE_ROUNDS = 4;
  var OPEN_TIMEOUT_MS = 12000;

  var state = {
    busy: false,
    cues: [],
    title: "",
    videoId: "",
    source: "",
    captionTracks: -1
  };

  function sleep(ms) {
    return new Promise(function (r) { setTimeout(r, ms); });
  }

  function stampToSeconds(stamp) {
    var parts = String(stamp).trim().split(":");
    var nums = parts.map(function (p) { return parseInt(p, 10); });
    if (nums.some(function (n) { return !isFinite(n) || n < 0; })) return -1;
    if (nums.length === 3) return nums[0] * 3600 + nums[1] * 60 + nums[2];
    if (nums.length === 2) return nums[0] * 60 + nums[1];
    if (nums.length === 1) return nums[0];
    return -1;
  }

  function secondsToStamp(sec) {
    var s = Math.max(0, Math.floor(sec || 0));
    var h = Math.floor(s / 3600);
    var m = Math.floor((s % 3600) / 60);
    var r = s % 60;
    var pad = function (n) { return n < 10 ? "0" + n : String(n); };
    return h > 0 ? h + ":" + pad(m) + ":" + pad(r) : m + ":" + pad(r);
  }

  function videoId() {
    try {
      var fromQuery = new URLSearchParams(location.search).get("v");
      if (fromQuery) return fromQuery;
      var fromPath = /^\/(?:shorts|live|embed)\/([A-Za-z0-9_-]{6,})/.exec(location.pathname);
      return fromPath ? fromPath[1] : "";
    } catch (e) {
      var m = /[?&]v=([^&]+)/.exec(location.search);
      return m ? m[1] : "";
    }
  }

  function videoTitle() {
    var candidates = [
      "h1.ytd-watch-metadata yt-formatted-string",
      "h1#title yt-formatted-string",
      "h1.ytd-watch-metadata",
      "h1.title yt-formatted-string",
      "h1"
    ];
    for (var i = 0; i < candidates.length; i++) {
      var el = document.querySelector(candidates[i]);
      if (el && el.textContent.trim()) return el.textContent.trim();
    }
    return document.title.replace(/\s*-\s*YouTube\s*$/, "").trim();
  }

  function safeFileName(name) {
    var cleaned = String(name || "transcript")
      .replace(/[\\/:*?"<>|\u0000-\u001f]/g, " ")
      .replace(/\s+/g, " ")
      .trim();
    // Windows refuses a name that ends in a dot or a space, and a leading dot
    // hides the file on every other platform. Both ends get stripped.
    cleaned = cleaned.replace(/^[.\s]+/, "").replace(/[.\s]+$/, "");
    if (cleaned.length > 120) cleaned = cleaned.slice(0, 120).replace(/[.\s]+$/, "");
    return cleaned || "transcript";
  }

  function setStatus(text) {
    var el = document.getElementById("ytg-status");
    if (el) el.textContent = text;
  }

  // ----------------------------------------------------------------------- //
  // fast path: InnerTube
  // ----------------------------------------------------------------------- //

  function ytcfg() {
    try {
      if (window.ytcfg && typeof window.ytcfg.get === "function") return window.ytcfg;
    } catch (e) { /* not there yet */ }
    return null;
  }

  // The params blob sits on the transcript engagement panel descriptor. Walk
  // the live page data rather than regexing the HTML, so a rename of the
  // surrounding keys does not silently stop matching.
  function findTranscriptParams() {
    var found = null;

    function walk(node, depth) {
      if (found || !node || typeof node !== "object" || depth > 40) return;
      if (Array.isArray(node)) {
        for (var i = 0; i < node.length && !found; i++) walk(node[i], depth + 1);
        return;
      }
      var endpoint = node.getTranscriptEndpoint;
      if (endpoint && typeof endpoint.params === "string" && endpoint.params.length > 8) {
        found = endpoint.params;
        return;
      }
      var keys = Object.keys(node);
      for (var k = 0; k < keys.length && !found; k++) {
        var value = node[keys[k]];
        if (value && typeof value === "object") walk(value, depth + 1);
      }
    }

    try { walk(window.ytInitialData, 0); } catch (e) { /* fall through */ }

    if (!found) {
      // ytInitialData is not always exposed any more; the panel descriptor is
      // also inlined in the document's own script payloads.
      var html = document.documentElement.innerHTML;
      var m = /"getTranscriptEndpoint":\s*\{\s*"params":\s*"([^"]{8,})"/.exec(html);
      if (m) found = m[1];
    }
    return found;
  }

  function countCaptionTracks() {
    var player = null;
    try { player = window.ytInitialPlayerResponse; } catch (e) { player = null; }
    if (player) {
      var tracks = (player.captions || {}).playerCaptionsTracklistRenderer;
      if (tracks && tracks.captionTracks) return tracks.captionTracks.length;
      return 0;
    }
    return -1;
  }

  function contextForRequest(cfg) {
    var ctx = null;
    try { ctx = cfg.get("INNERTUBE_CONTEXT"); } catch (e) { ctx = null; }
    if (ctx && ctx.client) return ctx;
    return {
      client: {
        clientName: "WEB",
        clientVersion: (function () {
          try { return cfg.get("INNERTUBE_CLIENT_VERSION") || "2.20260101.00.00"; }
          catch (e) { return "2.20260101.00.00"; }
        })(),
        hl: "en",
        gl: "US"
      }
    };
  }

  // Pull cues out of a get_transcript response. The shape is a panel renderer
  // tree full of transcriptSegmentRenderer nodes; nothing else in it matters.
  function cuesFromTranscriptResponse(json) {
    var cues = [];
    var seen = Object.create(null);

    function walk(node, depth) {
      if (!node || typeof node !== "object" || depth > 60) return;
      if (Array.isArray(node)) {
        for (var i = 0; i < node.length; i++) walk(node[i], depth + 1);
        return;
      }
      var seg = node.transcriptSegmentRenderer;
      if (seg) {
        var text = "";
        var runs = (seg.snippet && seg.snippet.runs) || [];
        for (var r = 0; r < runs.length; r++) text += runs[r].text || "";
        if (!text && seg.snippet && typeof seg.snippet.simpleText === "string") {
          text = seg.snippet.simpleText;
        }
        text = String(text).replace(/\s+/g, " ").trim();
        var startMs = Number(seg.startMs);
        if (text && isFinite(startMs)) {
          var sec = Math.round(startMs / 1000);
          var key = sec + "\u0000" + text;
          if (!seen[key]) {
            seen[key] = 1;
            cues.push({ start: sec, stamp: secondsToStamp(sec), text: text });
          }
        }
      }
      var keys = Object.keys(node);
      for (var k = 0; k < keys.length; k++) {
        var value = node[keys[k]];
        if (value && typeof value === "object") walk(value, depth + 1);
      }
    }

    walk(json, 0);
    cues.sort(function (a, b) { return a.start - b.start; });
    if (cues.length > MAX_CUES) cues = cues.slice(0, MAX_CUES);
    return cues;
  }

  async function viaInnerTube() {
    var cfg = ytcfg();
    if (!cfg) return { cues: [], reason: "no ytcfg" };

    var params = findTranscriptParams();
    if (!params) return { cues: [], reason: "no params" };

    var key = "";
    try { key = cfg.get("INNERTUBE_API_KEY") || ""; } catch (e) { key = ""; }
    var id = videoId();
    var url = "/youtubei/v1/get_transcript" + (key ? "?key=" + encodeURIComponent(key) + "&prettyPrint=false" : "?prettyPrint=false");

    var response;
    try {
      response = await fetch(url, {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ context: contextForRequest(cfg), params: params })
      });
    } catch (e) {
      return { cues: [], reason: "network" };
    }

    if (!response.ok) return { cues: [], reason: "HTTP " + response.status };

    var json;
    try { json = await response.json(); }
    catch (e) { return { cues: [], reason: "unparsable" }; }

    var cues = cuesFromTranscriptResponse(json);
    if (!cues.length) return { cues: [], reason: "empty response" };
    return { cues: cues, reason: "ok", id: id };
  }

  // ----------------------------------------------------------------------- //
  // fallback: the rendered panel
  // ----------------------------------------------------------------------- //

  function panelOpen() {
    return document.querySelector(SEGMENT_SEL) !== null;
  }

  function visible(el) {
    if (!el) return false;
    var box = el.getBoundingClientRect();
    return box.width > 0 && box.height > 0;
  }

  function transcriptButton() {
    // Prefer an explicit label. The plain innerText match picks up the hidden
    // copy inside a collapsed description renderer, and clicking a zero-height
    // button does nothing at all - which is how this shipped reporting "no
    // transcript" on videos that have one.
    var all = document.querySelectorAll("button, ytd-button-renderer, yt-button-shape");
    var fallback = null;
    for (var i = 0; i < all.length; i++) {
      var el = all[i];
      var aria = (el.getAttribute("aria-label") || "").trim();
      var text = (el.innerText || el.textContent || "").trim();
      var matches = /^show transcript$/i.test(aria) || /^show transcript$/i.test(text) ||
        /show transcript/i.test(aria);
      if (!matches) continue;
      if (visible(el)) return el;
      if (!fallback) fallback = el;
    }
    return fallback;
  }

  function expandDescription() {
    var expand = document.querySelector("tp-yt-paper-button#expand") || document.querySelector("#expand");
    if (!expand) return false;
    expand.click();
    return true;
  }

  async function openTranscriptPanel() {
    if (panelOpen()) return true;

    // The button only exists once the description is expanded.
    if (expandDescription()) await sleep(700);

    var target = transcriptButton();
    if (!target) {
      // Some layouts keep it behind "...more".
      var more = document.querySelector("ytd-text-inline-expander #expand, ytd-text-inline-expander tp-yt-paper-button#expand");
      if (more) {
        more.click();
        await sleep(500);
        target = transcriptButton();
      }
    }
    if (!target) return false;

    target.click();

    var deadline = Date.now() + OPEN_TIMEOUT_MS;
    while (Date.now() < deadline) {
      if (panelOpen()) return true;
      await sleep(200);
    }
    return panelOpen();
  }

  function findScrollContainer(node) {
    var el = node;
    while (el && el !== document.body) {
      if (el.scrollHeight > el.clientHeight + 20) return el;
      el = el.parentElement;
    }
    return null;
  }

  function parseSegments() {
    var nodes = document.querySelectorAll(SEGMENT_SEL);
    var out = [];
    var seen = Object.create(null);
    for (var i = 0; i < nodes.length; i++) {
      var node = nodes[i];
      var stampEl = node.querySelector(STAMP_SEL);
      var textEl = node.querySelector(TEXT_SEL);
      var stamp = stampEl ? stampEl.textContent.trim() : "";
      var text = textEl ? textEl.textContent.trim() : "";
      if (!text) {
        var raw = (node.textContent || "").replace(stamp, "").trim();
        if (raw) text = raw;
      }
      text = text.replace(/\s+/g, " ").trim();
      if (!text) continue;
      var sec = stampToSeconds(stamp);
      if (sec < 0) continue;
      var key = sec + "\u0000" + text;
      if (seen[key]) continue;
      seen[key] = 1;
      out.push({ start: sec, stamp: secondsToStamp(sec), text: text });
      if (out.length >= MAX_CUES) break;
    }
    out.sort(function (a, b) { return a.start - b.start; });
    return out;
  }

  async function loadAllSegments() {
    var first = document.querySelector(SEGMENT_SEL);
    if (!first) return [];
    var scroller = findScrollContainer(first);
    if (scroller) scroller.scrollTop = 0;
    await sleep(SCROLL_DELAY_MS);

    var lastCount = -1;
    var stable = 0;
    var cues = [];

    for (var step = 0; step < SCROLL_STEPS; step++) {
      cues = parseSegments();
      if (cues.length >= MAX_CUES) break;

      var node = document.querySelector(SEGMENT_SEL);
      scroller = node ? findScrollContainer(node) : null;

      if (cues.length === lastCount) {
        stable++;
      } else {
        stable = 0;
        lastCount = cues.length;
      }

      var atBottom = !scroller || (scroller.scrollTop + scroller.clientHeight >= scroller.scrollHeight - 8);
      if (stable >= STABLE_ROUNDS && atBottom) break;

      if (scroller) {
        var before = scroller.scrollTop;
        scroller.scrollTop = before + Math.max(120, Math.floor(scroller.clientHeight * 0.8));
        if (scroller.scrollTop === before && stable >= 1) {
          scroller.scrollTop = scroller.scrollHeight;
        }
      } else {
        window.scrollBy(0, 600);
      }

      if (step % 4 === 0 && cues.length) {
        setStatus("Reading transcript\u2026 " + cues.length + " lines");
      }
      await sleep(SCROLL_DELAY_MS);
    }

    return parseSegments();
  }

  // ----------------------------------------------------------------------- //
  // output
  // ----------------------------------------------------------------------- //

  function buildTxt(cues) {
    return cues.map(function (c) { return "[" + c.stamp + "] " + c.text; }).join("\n") + "\n";
  }

  function buildMarkdown(cues, title, id) {
    var head = "# " + title + "\n\n" +
      "Source: https://www.youtube.com/watch?v=" + id + "\n\n" +
      "---\n\n";
    return head + cues.map(function (c) {
      return "- **[" + c.stamp + "](https://www.youtube.com/watch?v=" + id + "&t=" + c.start + "s)** " + c.text;
    }).join("\n") + "\n";
  }

  function srtTime(sec) {
    var ms = Math.max(0, Math.round(sec * 1000));
    var h = Math.floor(ms / 3600000);
    var m = Math.floor((ms % 3600000) / 60000);
    var s = Math.floor((ms % 60000) / 1000);
    var r = ms % 1000;
    var pad = function (n, w) { var v = String(n); while (v.length < w) v = "0" + v; return v; };
    return pad(h, 2) + ":" + pad(m, 2) + ":" + pad(s, 2) + "," + pad(r, 3);
  }

  function buildSrt(cues) {
    var lines = [];
    for (var i = 0; i < cues.length; i++) {
      var start = cues[i].start;
      var end = i + 1 < cues.length ? cues[i + 1].start : start + 4;
      if (end <= start) end = start + 1;
      lines.push(String(i + 1));
      lines.push(srtTime(start) + " --> " + srtTime(end));
      lines.push(cues[i].text);
      lines.push("");
    }
    return lines.join("\n");
  }

  function buildJson(cues, title, id, source) {
    return JSON.stringify({
      videoId: id,
      title: title,
      url: "https://www.youtube.com/watch?v=" + id,
      source: source || "unknown",
      extractedAt: new Date().toISOString(),
      cueCount: cues.length,
      cues: cues.map(function (c) { return { start: c.start, end: null, time: c.stamp, text: c.text }; })
    }, null, 2) + "\n";
  }

  function download(name, mime, body) {
    var blob = new Blob([body], { type: mime + ";charset=utf-8" });
    var url = URL.createObjectURL(blob);
    var a = document.createElement("a");
    a.href = url;
    a.download = name;
    a.style.display = "none";
    document.body.appendChild(a);
    a.click();
    setTimeout(function () {
      URL.revokeObjectURL(url);
      a.remove();
    }, 4000);
  }

  function buildPanel() {
    if (document.getElementById("ytg-panel")) return;

    var wrap = document.createElement("div");
    wrap.id = "ytg-panel";
    wrap.style.cssText = [
      "position:fixed", "right:18px", "bottom:18px", "z-index:2147483000",
      "background:#0f0f0f", "color:#f1f1f1", "border:1px solid #303030",
      "border-radius:10px", "padding:10px", "width:220px",
      "font:13px/1.35 Roboto,Arial,sans-serif", "box-shadow:0 6px 24px rgba(0,0,0,.55)"
    ].join(";");

    var head = document.createElement("div");
    head.textContent = "Transcript";
    head.style.cssText = "font-weight:600;margin-bottom:6px;letter-spacing:.02em";

    var status = document.createElement("div");
    status.id = "ytg-status";
    status.textContent = "Ready.";
    status.style.cssText = "color:#aaa;margin-bottom:8px;min-height:32px";

    var run = document.createElement("button");
    run.id = "ytg-run";
    run.textContent = "Grab transcript";
    run.style.cssText = [
      "width:100%", "padding:8px", "border:0", "border-radius:6px",
      "background:#f1f1f1", "color:#0f0f0f", "font-weight:600", "cursor:pointer"
    ].join(";");

    var formats = document.createElement("div");
    formats.id = "ytg-formats";
    formats.style.cssText = "display:none;gap:6px;margin-top:8px;grid-template-columns:1fr 1fr";

    [["TXT", "txt"], ["SRT", "srt"], ["JSON", "json"], ["MD", "md"]].forEach(function (pair) {
      var b = document.createElement("button");
      b.textContent = pair[0];
      b.dataset.fmt = pair[1];
      b.style.cssText = [
        "padding:6px", "border:1px solid #303030", "border-radius:6px",
        "background:#1f1f1f", "color:#f1f1f1", "cursor:pointer"
      ].join(";");
      formats.appendChild(b);
    });

    wrap.appendChild(head);
    wrap.appendChild(status);
    wrap.appendChild(run);
    wrap.appendChild(formats);

    var copy = document.createElement("button");
    copy.id = "ytg-copy";
    copy.textContent = "Copy transcript";
    copy.style.cssText = [
      "display:none", "width:100%", "margin-top:8px", "padding:6px",
      "border:1px solid #303030", "border-radius:6px",
      "background:#1f1f1f", "color:#f1f1f1", "cursor:pointer"
    ].join(";");
    copy.addEventListener("click", copyAll);
    wrap.appendChild(copy);

    document.body.appendChild(wrap);

    run.addEventListener("click", runExtraction);

    formats.addEventListener("click", function (ev) {
      var btn = ev.target.closest("button[data-fmt]");
      if (!btn) return;
      save(btn.dataset.fmt);
    });
  }

  // Clipboard without a userscript grant: navigator.clipboard on a secure page,
  // with the textarea trick for the cases where the async API refuses focus.
  function copyAll() {
    var cues = state.cues;
    if (!cues.length) {
      setStatus("Nothing extracted yet.");
      return;
    }
    var text = cues.map(function (c) { return "[" + c.stamp + "] " + c.text; }).join("\n");
    function done() { setStatus("Copied " + cues.length + " lines to the clipboard."); }
    function fallback() {
      var area = document.createElement("textarea");
      area.value = text;
      area.style.cssText = "position:fixed;left:-9999px;top:0";
      document.body.appendChild(area);
      area.select();
      var ok = false;
      try { ok = document.execCommand("copy"); } catch (e) { ok = false; }
      document.body.removeChild(area);
      if (ok) done();
      else setStatus("The browser refused the clipboard. Use a format button instead.");
    }
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(done, fallback);
    } else {
      fallback();
    }
  }

  function save(fmt) {
    var cues = state.cues;
    if (!cues.length) {
      setStatus("Nothing extracted yet.");
      return;
    }
    var base = safeFileName(state.title);
    if (state.videoId) base += " [" + state.videoId + "]";

    if (fmt === "txt") download(base + ".txt", "text/plain", buildTxt(cues));
    else if (fmt === "srt") download(base + ".srt", "application/x-subrip", buildSrt(cues));
    else if (fmt === "json") download(base + ".json", "application/json", buildJson(cues, state.title, state.videoId, state.source));
    else if (fmt === "md") download(base + ".md", "text/markdown", buildMarkdown(cues, state.title, state.videoId));

    setStatus("Saved " + cues.length + " lines as " + fmt.toUpperCase() + ".");
  }

  function reveal() {
    var formats = document.getElementById("ytg-formats");
    if (formats) formats.style.display = "grid";
    var copy = document.getElementById("ytg-copy");
    if (copy) copy.style.display = "block";
  }

  async function runExtraction() {
    if (state.busy) return [];
    state.busy = true;

    var run = document.getElementById("ytg-run");
    var formats = document.getElementById("ytg-formats");
    if (run) run.disabled = true;
    if (formats) formats.style.display = "none";

    try {
      state.videoId = videoId();
      state.title = videoTitle();
      state.captionTracks = countCaptionTracks();

      // 1. InnerTube, one request, no scrolling.
      setStatus("Asking YouTube for the transcript\u2026");
      var fast = await viaInnerTube();
      if (fast.cues.length) {
        state.cues = fast.cues;
        state.source = "innertube";
        setStatus(fast.cues.length + " lines via InnerTube, up to " + fast.cues[fast.cues.length - 1].stamp + ".");
        reveal();
        return fast.cues;
      }

      // 2. The panel.
      setStatus("Opening the transcript panel\u2026");
      var opened = await openTranscriptPanel();
      if (!opened) {
        var tracks = countCaptionTracks();
        if (tracks === 0) {
          setStatus("This video has no captions at all. Nothing to pull.");
        } else if (tracks > 0) {
          setStatus("YouTube has " + tracks + " caption track(s) but would not open the panel. Reload and try again.");
        } else {
          setStatus("Could not open the transcript panel. Reload and try again.");
        }
        return [];
      }

      setStatus("Reading segments\u2026");
      var cues = await loadAllSegments();
      state.cues = cues;

      if (!cues.length) {
        setStatus("The panel opened but stayed empty (YouTube " + fast.reason + "). Reload and try again.");
        return [];
      }

      state.source = "panel";
      setStatus(cues.length + " lines via the panel, up to " + cues[cues.length - 1].stamp + ".");
      reveal();
      return cues;
    } catch (err) {
      setStatus("Failed: " + (err && err.message ? err.message : String(err)));
      return [];
    } finally {
      state.busy = false;
      if (run) run.disabled = false;
    }
  }

  // Console handle: await __ytTranscript() resolves to the cue array.
  window.__ytTranscript = async function () {
    return await runExtraction();
  };

  // Test handle: pure functions, no DOM, so a harness can drive them.
  window.__ytgInternals = {
    stampToSeconds: stampToSeconds,
    secondsToStamp: secondsToStamp,
    cuesFromTranscriptResponse: cuesFromTranscriptResponse,
    srtTime: srtTime,
    buildSrt: buildSrt,
    buildTxt: buildTxt,
    buildMarkdown: buildMarkdown,
    buildJson: buildJson,
    safeFileName: safeFileName
  };

  function boot() {
    if (!/^\/(watch|shorts|live)/.test(location.pathname)) return;
    buildPanel();
    state.cues = [];
    state.title = "";
    state.videoId = "";
    state.source = "";
    state.captionTracks = -1;
    setStatus("Ready.");
    var formats = document.getElementById("ytg-formats");
    if (formats) formats.style.display = "none";
    var copy = document.getElementById("ytg-copy");
    if (copy) copy.style.display = "none";
  }

  document.addEventListener("yt-navigate-finish", function () {
    setTimeout(boot, 500);
  });

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", function () { setTimeout(boot, 800); });
  } else {
    setTimeout(boot, 800);
  }
})();
