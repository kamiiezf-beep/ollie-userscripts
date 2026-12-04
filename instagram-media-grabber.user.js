// ==UserScript==
// @name         Instagram Media Grabber
// @namespace    ollie-tools
// @version      1.0.0
// @description  Save the photos and videos from an Instagram post, reel, carousel, story or highlight. Collects what you actually browse, then writes the files.
// @author       ollie
// @match        https://www.instagram.com/*
// @match        https://www.instagram.com/reel/*
// @match        https://www.instagram.com/reels/*
// @match        https://www.instagram.com/p/*
// @match        https://www.instagram.com/stories/*
// @run-at       document-idle
// @grant        GM_download
// @grant        GM_info
// @connect      *
// ==/UserScript==

/*
 * How Instagram is actually readable from the page:
 *
 *   - A post or reel page carries `og:video` / `og:image` meta tags with a
 *     direct CDN link. That covers the first item of anything.
 *   - A carousel only exposes the item you are looking at, so the extractor
 *     walks the rendered <article> and takes every distinct scontent URL in it.
 *   - A highlight is a sequence of story items that auto-advance. There is no
 *     list endpoint on the page, so the collector watches the DOM while you
 *     browse and keeps every media URL it sees.
 *
 * CDN links are signed and short-lived. Nothing here caches them past the tab.
 */

(function () {
  "use strict";

  var MAX_ITEMS = 400;
  var CDN_HOSTS = /(cdninstagram\.com|fbcdn\.net)/;

  var state = {
    seen: Object.create(null),
    items: [],
    collecting: false,
    observer: null,
  };

  function shortcode() {
    var match = location.pathname.match(/\/(p|reel|reels|tv)\/([A-Za-z0-9_-]+)/);
    if (match) return match[2];
    var story = location.pathname.match(/\/stories\/(highlights\/)?([A-Za-z0-9_-]+)/);
    if (story) return story[2];
    return "insta";
  }

  function isVideo(url) {
    return /\.mp4(\?|$)/i.test(url) || /video/i.test(url);
  }

  function absolute(url) {
    if (!url) return "";
    if (url.startsWith("https://")) return url;
    if (url.startsWith("//")) return "https:" + url;
    return "";
  }

  function usable(url) {
    if (!url) return false;
    if (!url.startsWith("https://")) return false;
    if (url.startsWith("data:")) return false;
    if (!CDN_HOSTS.test(url)) return false;
    return true;
  }

  function add(url, kind, source) {
    var clean = absolute(url);
    if (!usable(clean)) return false;
    var key = clean.split("?")[0];
    if (state.seen[key]) return false;
    if (state.items.length >= MAX_ITEMS) return false;
    state.seen[key] = true;
    state.items.push({ url: clean, key: key, kind: kind, source: source });
    return true;
  }

  function metaContent(property) {
    var el = document.querySelector('meta[property="' + property + '"]');
    if (!el) return "";
    return el.getAttribute("content") || "";
  }

  function fromMeta() {
    var added = 0;
    var video = metaContent("og:video") || metaContent("og:video:secure_url");
    if (video && add(video, "video", "og:video")) added++;

    var image = metaContent("og:image");
    if (image && add(image, "photo", "og:image")) added++;

    return added;
  }

  function fromDom() {
    var added = 0;
    var root = document.querySelector("article") || document.querySelector("main") || document.body;

    var videos = root.querySelectorAll("video");
    for (var i = 0; i < videos.length; i++) {
      var src = videos[i].currentSrc || videos[i].src;
      if (src && add(src, "video", "dom")) added++;
    }

    var images = root.querySelectorAll("img");
    var best = Object.create(null);
    for (var j = 0; j < images.length; j++) {
      var img = images[j];
      var url = img.currentSrc || img.src;
      if (!usable(absolute(url))) continue;
      var base = url.split("?")[0];
      var width = img.naturalWidth || 0;
      if (!best[base] || best[base].width < width) best[base] = { url: url, width: width };
    }
    for (var key in best) {
      if (add(best[key].url, "photo", "dom")) added++;
    }

    return added;
  }

  function scrapeNow() {
    return fromMeta() + fromDom();
  }

  /* ----- collector for stories and highlights ----- */

  function startCollector() {
    if (state.collecting) return false;
    state.collecting = true;
    scrapeNow();

    state.observer = new MutationObserver(function () {
      if (!state.collecting) return;
      fromDom();
      update();
    });
    state.observer.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["src"],
    });
    return true;
  }

  function stopCollector() {
    state.collecting = false;
    if (state.observer) {
      state.observer.disconnect();
      state.observer = null;
    }
  }

  /* ----- saving ----- */

  function extensionFor(item) {
    return item.kind === "video" ? "mp4" : "jpg";
  }

  function filenameFor(item, index) {
    var stamp = String(index + 1).padStart(2, "0");
    return "instagram_" + shortcode() + "_" + stamp + "." + extensionFor(item);
  }

  function saveWithGM(item, name) {
    return new Promise(function (resolve, reject) {
      if (typeof GM_download !== "function") {
        reject(new Error("GM_download unavailable"));
        return;
      }
      GM_download({
        url: item.url,
        name: name,
        saveAs: false,
        onload: function () { resolve(); },
        onerror: function (err) { reject(new Error((err && err.error) || "download failed")); },
        ontimeout: function () { reject(new Error("timed out")); },
      });
    });
  }

  function saveWithTab(item) {
    var a = document.createElement("a");
    a.href = item.url;
    a.target = "_blank";
    a.rel = "noopener";
    a.click();
  }

  async function saveAll() {
    if (!state.items.length) {
      setStatus("Nothing collected yet.");
      return;
    }

    var ok = 0;
    var failed = 0;

    for (var i = 0; i < state.items.length; i++) {
      var item = state.items[i];
      setStatus("Saving " + (i + 1) + " of " + state.items.length + "…");
      try {
        await saveWithGM(item, filenameFor(item, i));
        ok++;
      } catch (err) {
        saveWithTab(item);
        failed++;
        await new Promise(function (r) { setTimeout(r, 400); });
      }
    }

    setStatus(
      ok + " saved" + (failed ? ", " + failed + " opened in tabs (CORS)" : "") + "."
    );
  }

  /* ----- ui ----- */

  function setStatus(text) {
    var el = document.getElementById("igdl-status");
    if (el) el.textContent = text;
  }

  function update() {
    var count = document.getElementById("igdl-count");
    if (count) count.textContent = state.items.length + " found";
    var arm = document.getElementById("igdl-arm");
    if (arm) {
      arm.textContent = state.collecting ? "Stop collector" : "Collect while browsing";
      arm.style.background = state.collecting ? "#8a2a2a" : "#1f1f1f";
    }
  }

  function buildPanel() {
    if (document.getElementById("igdl-panel")) return;

    var wrap = document.createElement("div");
    wrap.id = "igdl-panel";
    wrap.style.cssText = [
      "position:fixed", "right:16px", "bottom:16px", "z-index:2147483000",
      "width:214px", "background:#121212", "color:#f2f2f2",
      "border:1px solid #2f2f2f", "border-radius:10px", "padding:10px",
      "font:13px/1.35 -apple-system,Segoe UI,Roboto,Arial,sans-serif",
      "box-shadow:0 6px 22px rgba(0,0,0,.5)"
    ].join(";");

    var head = document.createElement("div");
    head.style.cssText = "display:flex;justify-content:space-between;align-items:center;margin-bottom:8px;font-weight:600";
    head.innerHTML = "<span>Media grabber</span>";
    var count = document.createElement("span");
    count.id = "igdl-count";
    count.style.cssText = "font-weight:400;color:#999;font-size:11px";
    count.textContent = "0 found";
    head.appendChild(count);

    var status = document.createElement("div");
    status.id = "igdl-status";
    status.textContent = "Ready.";
    status.style.cssText = "color:#9a9a9a;font-size:11px;margin-bottom:8px;min-height:28px";

    function makeButton(text, id, onClick) {
      var b = document.createElement("button");
      b.id = id;
      b.textContent = text;
      b.style.cssText = [
        "display:block", "width:100%", "margin-top:6px", "padding:7px",
        "border:1px solid #2f2f2f", "border-radius:6px", "background:#1f1f1f",
        "color:#f2f2f2", "font:inherit", "cursor:pointer"
      ].join(";");
      b.addEventListener("click", onClick);
      return b;
    }

    var grab = makeButton("Grab this page", "igdl-grab", function () {
      var n = scrapeNow();
      update();
      setStatus(n ? n + " new item(s) this page." : "No new media on this view.");
    });

    var arm = makeButton("Collect while browsing", "igdl-arm", function () {
      if (state.collecting) {
        stopCollector();
        setStatus("Collector stopped.");
      } else {
        startCollector();
        setStatus("Collecting. Open the highlight and let it play.");
      }
      update();
    });

    var save = makeButton("Save all", "igdl-save", saveAll);
    save.style.background = "#f2f2f2";
    save.style.color = "#121212";
    save.style.fontWeight = "600";

    var clear = makeButton("Clear list", "igdl-clear", function () {
      state.items = [];
      state.seen = Object.create(null);
      update();
      setStatus("List cleared.");
    });

    wrap.appendChild(head);
    wrap.appendChild(status);
    wrap.appendChild(grab);
    wrap.appendChild(arm);
    wrap.appendChild(save);
    wrap.appendChild(clear);
    document.body.appendChild(wrap);

    update();
  }

  function boot() {
    buildPanel();
    scrapeNow();
    update();
  }

  document.addEventListener("DOMContentLoaded", function () { setTimeout(boot, 900); });
  if (document.readyState !== "loading") setTimeout(boot, 900);

  window.addEventListener("popstate", function () { setTimeout(boot, 700); });

  // Instagram is a single-page app; it swaps content without a navigation event
  // we can hook, so re-scrape whenever the URL actually changes.
  var lastHref = location.href;
  setInterval(function () {
    if (location.href === lastHref) return;
    lastHref = location.href;
    setTimeout(boot, 800);
  }, 700);

  window.__igGrab = function () {
    return state.items.slice();
  };
})();
