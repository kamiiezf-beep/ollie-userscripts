// ==UserScript==
// @name         YouTube Transcript Grabber
// @namespace    ollie-tools
// @version      1.1.0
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
 * Why this exists: YouTube's /api/timedtext endpoint now answers 200 with an
 * empty body for every caption track, so every crawl-the-player-response
 * downloader is dead. The transcript panel YouTube itself renders still holds
 * the full cue list in the DOM. This reads that panel, opens it when it is
 * closed, and pulls every segment out.
 *
 * The panel is lazy: it only renders the segments that are near the viewport,
 * so the extractor scrolls it to the bottom until the segment count stops
 * growing. On a 3-hour stream that takes a few seconds.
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

  var state = { busy: false, cues: [], title: "", videoId: "" };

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
    if (cleaned.length > 120) cleaned = cleaned.slice(0, 120).trim();
    return cleaned || "transcript";
  }

  function panelOpen() {
    return document.querySelector(SEGMENT_SEL) !== null;
  }

  function setStatus(text) {
    var el = document.getElementById("ytg-status");
    if (el) el.textContent = text;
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

  async function openTranscriptPanel() {
    if (panelOpen()) return true;

    var expand = document.querySelector("tp-yt-paper-button#expand") || document.querySelector("#expand");
    if (expand) {
      expand.click();
      await sleep(600);
    }

    var buttons = document.querySelectorAll("button, ytd-button-renderer");
    var target = null;
    for (var i = 0; i < buttons.length; i++) {
      var label = (buttons[i].innerText || buttons[i].textContent || "").trim();
      if (/^show transcript$/i.test(label) || /show transcript/i.test(label)) {
        target = buttons[i];
        break;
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
        setStatus("Reading transcript… " + cues.length + " lines");
      }
      await sleep(SCROLL_DELAY_MS);
    }

    return parseSegments();
  }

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

  function buildJson(cues, title, id) {
    return JSON.stringify({
      videoId: id,
      title: title,
      url: "https://www.youtube.com/watch?v=" + id,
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
    }    var base = safeFileName(state.title);
    if (state.videoId) base += " [" + state.videoId + "]";

    if (fmt === "txt") download(base + ".txt", "text/plain", buildTxt(cues));
    else if (fmt === "srt") download(base + ".srt", "application/x-subrip", buildSrt(cues));
    else if (fmt === "json") download(base + ".json", "application/json", buildJson(cues, state.title, state.videoId));
    else if (fmt === "md") download(base + ".md", "text/markdown", buildMarkdown(cues, state.title, state.videoId));

    setStatus("Saved " + cues.length + " lines as " + fmt.toUpperCase() + ".");
  }

  async function runExtraction() {
    if (state.busy) return;
    state.busy = true;

    var run = document.getElementById("ytg-run");
    var formats = document.getElementById("ytg-formats");
    if (run) run.disabled = true;
    if (formats) formats.style.display = "none";

    try {
      state.videoId = videoId();
      state.title = videoTitle();

      setStatus("Opening the transcript panel…");
      var opened = await openTranscriptPanel();
      if (!opened) {
        setStatus("This video has no transcript. Nothing to pull.");
        return;
      }

      setStatus("Reading segments…");
      var cues = await loadAllSegments();
      state.cues = cues;

      if (!cues.length) {
        setStatus("The panel opened but no captions came out. Try again in a moment.");
        return;
      }

      var span = cues[cues.length - 1].stamp;
      setStatus(cues.length + " lines, up to " + span + ".");
      if (formats) formats.style.display = "grid";
      var copy = document.getElementById("ytg-copy");
      if (copy) copy.style.display = "block";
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

  function boot() {
    if (!/^\/(watch|shorts|live)/.test(location.pathname)) return;
    buildPanel();
    state.cues = [];
    state.title = "";
    state.videoId = "";
    setStatus("Ready.");
    var formats = document.getElementById("ytg-formats");
    if (formats) formats.style.display = "none";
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
