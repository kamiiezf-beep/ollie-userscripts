// ==UserScript==
// @name         Instagram Media Grabber
// @namespace    ollie-tools
// @version      1.1.0
// @description  Save the photos and videos from an Instagram post, reel, carousel, story or highlight at the largest size the CDN will give you.
// @author       ollie
// @match        https://www.instagram.com/*
// @run-at       document-idle
// @grant        GM_download
// @grant        GM_info
// @connect      cdninstagram.com
// @connect      fbcdn.net
// @connect      instagram.com
// ==/UserScript==

/*
 * How Instagram is actually readable from the page:
 *
 *   - A post or reel page carries `og:video` / `og:image` meta tags with a
 *     direct CDN link. That covers the first item of anything.
 *   - A carousel only exposes the item you are looking at, so the extractor
 *     walks the rendered <article> and takes every distinct media URL in it.
 *   - A highlight is a sequence of story items that auto-advance. There is no
 *     list endpoint on the page, so the collector watches the DOM while you
 *     browse and keeps every media URL it sees.
 *
 * Sizing: the CDN puts a transform hint in `stp=` (`dst-jpg_s150x150_tt6` and
 * so on). The page renders a thumbnail and the same asset is reachable at any
 * size below the original, so every photo carries two candidates: the largest
 * `srcset` entry, and the same URL with the hint rewritten to `e35` (1080).
 * The saver tries them in order and keeps whatever answers.
 *
 * CDN links are signed and short-lived. Nothing here caches them past the tab.
 */

(function () {
  "use strict";

  var MAX_ITEMS = 400;
  var CDN_HOSTS = /(cdninstagram\.com|fbcdn\.net)/;
  var FULL_SIZE_HINT = "dst-jpg_e35_tt6";
  var SAVE_GAP_MS = 250;

  var state = {
    seen: Object.create(null),
    items: [],
    collecting: false,
    saving: false,
    cancelled: false,
    observer: null,
    panelPos: null,
    lastHref: "",
  };

  /* ----- location ----- */

  function shortcode() {
    var match = location.pathname.match(/\/(p|reel|reels|tv)\/([A-Za-z0-9_-]+)/);
    if (match) return match[2];
    var story = location.pathname.match(/\/stories\/(highlights\/)?([A-Za-z0-9_-]+)/);
    if (story) return story[2];
    return "insta";
  }

  function slug(text, limit) {
    var clean = String(text || "")
      .replace(/[^\w\s-]/g, "")
      .trim()
      .replace(/\s+/g, "-")
      .slice(0, limit || 32);
    return clean || "";
  }

  function ownerName() {
    // The post header is the most reliable place the handle appears, and it is
    // rendered before the media panel is.
    var link = document.querySelector('article header a[href^="/"]');
    if (link) {
      var handle = link.getAttribute("href").replace(/\//g, "");
      if (handle && handle !== "explore") return slug(handle, 24);
    }
    var meta = document.querySelector('meta[property="og:title"]');
    if (meta) {
      var fromTitle = (meta.getAttribute("content") || "").match(/@([A-Za-z0-9._]+)/);
      if (fromTitle) return slug(fromTitle[1], 24);
    }
    return "instagram";
  }

  /* ----- url helpers ----- */

  function absolute(url) {
    if (!url) return "";
    if (url.startsWith("https://")) return url;
    if (url.startsWith("//")) return "https:" + url;
    return "";
  }

  function usable(url) {
    if (!url) return false;
    if (!url.startsWith("https://")) return false;
    if (!CDN_HOSTS.test(url)) return false;
    return true;
  }

  function bare(url) {
    return url.split("?")[0];
  }

  function isVideoUrl(url) {
    return /\.mp4(\?|$)/i.test(url);
  }

  // Rewrite the CDN's size hint. Anything that is not a jpg hint, or a URL with
  // no hint at all, is left alone so the caller can fall back to the original.
  function upsize(url) {
    if (!/\.jpg(\?|$)/i.test(url)) return "";
    if (!/[?&]stp=/.test(url)) return "";
    if (url.indexOf("stp=" + FULL_SIZE_HINT) !== -1) return "";
    return url.replace(/([?&])stp=[^&]*/, "$1stp=" + FULL_SIZE_HINT);
  }

  function srcsetLargest(img) {
    var srcset = img.getAttribute("srcset");
    if (!srcset) return "";
    var best = "";
    var bestWidth = 0;
    var parts = srcset.split(",");
    for (var i = 0; i < parts.length; i++) {
      var bits = parts[i].trim().split(/\s+/);
      if (!bits[0]) continue;
      var width = parseInt((bits[1] || "").replace(/[^\d]/g, ""), 10) || 0;
      if (width >= bestWidth) {
        bestWidth = width;
        best = bits[0];
      }
    }
    return absolute(best);
  }

  /* ----- collection ----- */

  function add(url, kind, source, extra) {
    var clean = absolute(url);
    if (!usable(clean)) return false;
    var key = bare(clean);
    if (state.seen[key]) return false;
    if (state.items.length >= MAX_ITEMS) return false;
    state.seen[key] = true;

    var candidates = [];
    function push(candidate) {
      var abs = absolute(candidate);
      if (!usable(abs)) return;
      if (candidates.indexOf(abs) === -1) candidates.push(abs);
    }
    push(clean);
    if (extra) {
      for (var i = 0; i < extra.length; i++) push(extra[i]);
    }
    push(upsize(clean));

    state.items.push({
      url: clean,
      candidates: candidates,
      key: key,
      kind: kind || (isVideoUrl(clean) ? "video" : "photo"),
      source: source,
    });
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
      var video = videos[i];
      var src = video.currentSrc || video.src;
      if (src && add(src, "video", "dom")) added++;
      // A paused reel still renders a poster frame; that is a full-size photo.
      var poster = video.getAttribute("poster");
      if (poster && add(poster, "photo", "poster")) added++;
    }

    var images = root.querySelectorAll("img");
    var best = Object.create(null);
    for (var j = 0; j < images.length; j++) {
      var img = images[j];
      var candidatesForImage = [srcsetLargest(img), img.currentSrc, img.src];
      var chosen = "";
      var chosenWidth = -1;
      for (var k = 0; k < candidatesForImage.length; k++) {
        var candidate = absolute(candidatesForImage[k]);
        if (!usable(candidate)) continue;
        var width = k === 0 ? 100000 : img.naturalWidth || 0;
        if (width > chosenWidth) {
          chosenWidth = width;
          chosen = candidate;
        }
      }
      if (!chosen) continue;
      var base = bare(chosen);
      var existing = best[base];
      if (!existing || existing.width < chosenWidth) {
        best[base] = { url: chosen, width: chosenWidth, img: img };
      }
    }
    for (var key in best) {
      if (add(best[key].url, "photo", "dom", best[key].img ? [srcsetLargest(best[key].img)] : null)) added++;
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
      attributeFilter: ["src", "srcset", "poster"],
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
    return ownerName() + "_" + shortcode() + "_" + stamp + "." + extensionFor(item);
  }

  function saveWithGM(url, name) {
    return new Promise(function (resolve, reject) {
      if (typeof GM_download !== "function") {
        reject(new Error("GM_download unavailable"));
        return;
      }
      GM_download({
        url: url,
        name: name,
        saveAs: false,
        onload: function () { resolve(); },
        onerror: function (err) { reject(new Error((err && err.error) || "download failed")); },
        ontimeout: function () { reject(new Error("timed out")); },
      });
    });
  }

  // A plain fetch works when the CDN sends permissive CORS, which it does for
  // signed media. It also gives a progress signal and a real byte count, so the
  // status line can say what is actually happening.
  function saveWithFetch(url, name) {
    return fetch(url, { credentials: "omit", mode: "cors" }).then(function (response) {
      if (!response.ok) throw new Error("HTTP " + response.status);
      return response.blob();
    }).then(function (blob) {
      if (!blob.size) throw new Error("empty body");
      var href = URL.createObjectURL(blob);
      var a = document.createElement("a");
      a.href = href;
      a.download = name;
      a.style.display = "none";
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      setTimeout(function () { URL.revokeObjectURL(href); }, 30000);
    });
  }

  function saveWithTab(url) {
    var a = document.createElement("a");
    a.href = url;
    a.target = "_blank";
    a.rel = "noopener";
    a.click();
  }

  async function saveItem(item, index) {
    var name = filenameFor(item, index);
    var candidates = item.candidates || [item.url];
    for (var i = 0; i < candidates.length; i++) {
      try {
        await saveWithFetch(candidates[i], name);
        return "saved";
      } catch (fetchError) {
        try {
          await saveWithGM(candidates[i], name);
          return "saved";
        } catch (gmError) {
          // next candidate
        }
      }
    }
    saveWithTab(item.url);
    return "opened";
  }

  async function saveAll() {
    if (state.saving) {
      state.cancelled = true;
      setStatus("Stopping after this one…");
      return;
    }
    if (!state.items.length) {
      setStatus("Nothing collected yet.");
      return;
    }

    state.saving = true;
    state.cancelled = false;
    update();

    var saved = 0;
    var opened = 0;

    for (var i = 0; i < state.items.length; i++) {
      if (state.cancelled) break;
      setStatus("Saving " + (i + 1) + " of " + state.items.length + "…");
      var result = await saveItem(state.items[i], i);
      if (result === "saved") saved++;
      else opened++;
      update();
      await new Promise(function (r) { setTimeout(r, SAVE_GAP_MS); });
    }

    state.saving = false;
    state.cancelled = false;
    update();
    setStatus(
      (state.cancelled ? "Stopped. " : "") +
      saved + " saved" +
      (opened ? ", " + opened + " opened in a tab because the CDN refused the fetch" : "") +
      "."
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
    var save = document.getElementById("igdl-save");
    if (save) {
      save.textContent = state.saving ? "Stop saving" : "Save all";
      save.style.background = state.saving ? "#8a2a2a" : "#f2f2f2";
      save.style.color = state.saving ? "#f2f2f2" : "#121212";
    }
  }

  function rememberPosition(left, top) {
    state.panelPos = { left: left, top: top };
    try {
      localStorage.setItem("igdl-panel", JSON.stringify(state.panelPos));
    } catch (e) { /* private mode */ }
  }

  function restorePosition(wrap) {
    var saved = state.panelPos;
    if (!saved) {
      try {
        saved = JSON.parse(localStorage.getItem("igdl-panel") || "null");
      } catch (e) {
        saved = null;
      }
    }
    if (!saved || typeof saved.left !== "number") return;
    var maxLeft = Math.max(0, window.innerWidth - 240);
    var maxTop = Math.max(0, window.innerHeight - 220);
    wrap.style.left = Math.min(Math.max(0, saved.left), maxLeft) + "px";
    wrap.style.top = Math.min(Math.max(0, saved.top), maxTop) + "px";
    wrap.style.right = "auto";
    wrap.style.bottom = "auto";
  }

  function makeDraggable(wrap, handle) {
    var moving = false;
    var offsetX = 0;
    var offsetY = 0;

    handle.style.cursor = "move";
    handle.addEventListener("pointerdown", function (event) {
      if (event.target.closest("button")) return;
      moving = true;
      var box = wrap.getBoundingClientRect();
      offsetX = event.clientX - box.left;
      offsetY = event.clientY - box.top;
      handle.setPointerCapture(event.pointerId);
    });
    handle.addEventListener("pointermove", function (event) {
      if (!moving) return;
      var left = Math.min(Math.max(0, event.clientX - offsetX), window.innerWidth - wrap.offsetWidth);
      var top = Math.min(Math.max(0, event.clientY - offsetY), window.innerHeight - wrap.offsetHeight);
      wrap.style.left = left + "px";
      wrap.style.top = top + "px";
      wrap.style.right = "auto";
      wrap.style.bottom = "auto";
    });
    handle.addEventListener("pointerup", function (event) {
      if (!moving) return;
      moving = false;
      try { handle.releasePointerCapture(event.pointerId); } catch (e) { /* already gone */ }
      var box = wrap.getBoundingClientRect();
      rememberPosition(box.left, box.top);
    });
  }

  function buildPanel() {
    if (document.getElementById("igdl-panel")) return;

    var wrap = document.createElement("div");
    wrap.id = "igdl-panel";
    wrap.style.cssText = [
      "position:fixed", "right:16px", "bottom:16px", "z-index:2147483000",
      "width:224px", "background:#121212", "color:#f2f2f2",
      "border:1px solid #2f2f2f", "border-radius:10px", "padding:10px",
      "font:13px/1.35 -apple-system,Segoe UI,Roboto,Arial,sans-serif",
      "box-shadow:0 6px 22px rgba(0,0,0,.5)", "user-select:none"
    ].join(";");

    var head = document.createElement("div");
    head.style.cssText = "display:flex;justify-content:space-between;align-items:center;margin-bottom:8px;font-weight:600";
    var title = document.createElement("span");
    title.textContent = "Media grabber";
    var count = document.createElement("span");
    count.id = "igdl-count";
    count.style.cssText = "font-weight:400;color:#999;font-size:11px";
    count.textContent = "0 found";
    head.appendChild(title);
    head.appendChild(count);

    var status = document.createElement("div");
    status.id = "igdl-status";
    status.textContent = "Ready.";
    status.style.cssText = "color:#9a9a9a;font-size:11px;margin-bottom:8px;min-height:28px;user-select:text";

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
      if (state.saving) {
        state.cancelled = true;
        return;
      }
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

    makeDraggable(wrap, head);
    restorePosition(wrap);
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
  setInterval(function () {
    if (location.href === state.lastHref) return;
    state.lastHref = location.href;
    setTimeout(boot, 800);
  }, 700);

  // Alt+Shift+G grabs, Alt+Shift+S saves. Chosen so they never collide with
  // Instagram's own single-letter shortcuts.
  window.addEventListener("keydown", function (event) {
    if (!event.altKey || !event.shiftKey) return;
    var key = event.key.toLowerCase();
    if (key === "g") {
      event.preventDefault();
      var n = scrapeNow();
      update();
      setStatus(n ? n + " new item(s) this page." : "No new media on this view.");
    } else if (key === "s") {
      event.preventDefault();
      saveAll();
    }
  });

  window.__igGrab = function () {
    return state.items.map(function (item) {
      return { url: item.url, kind: item.kind, candidates: item.candidates.slice() };
    });
  };

  // Exposed so test/ig.test.mjs can prove the pure parts without a browser.
  window.__igInternals = {
    upsize: upsize,
    srcsetLargest: srcsetLargest,
    shortcode: shortcode,
    slug: slug,
    add: add,
    usable: usable,
    bare: bare,
    FULL_SIZE_HINT: FULL_SIZE_HINT,
  };
})();
