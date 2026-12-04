// Loads instagram-media-grabber.user.js in a VM with a fake DOM and proves the
// parts that can be checked without a browser: URL rewriting, srcset picking,
// location parsing, dedupe and the candidate chain the saver walks.
//
//   node test/ig.test.mjs

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import vm from "node:vm";

const here = dirname(fileURLToPath(import.meta.url));
const source = readFileSync(join(here, "..", "instagram-media-grabber.user.js"), "utf8");

let failures = 0;
let checks = 0;

function check(label, actual, expected) {
  checks++;
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  if (!ok) {
    failures++;
    console.log(`  FAIL ${label}`);
    console.log(`       got      ${JSON.stringify(actual)}`);
    console.log(`       expected ${JSON.stringify(expected)}`);
  } else {
    console.log(`  ok   ${label}`);
  }
}

function truthy(label, value) {
  check(label, Boolean(value), true);
}

/* ----- the fake page ----- */

const location = {
  href: "https://www.instagram.com/p/ABC123xyz/",
  pathname: "/p/ABC123xyz/",
  search: "",
};

const document = {
  readyState: "complete",
  body: { appendChild() {}, removeChild() {} },
  addEventListener() {},
  getElementById() { return null; },
  querySelector() { return null; },
  querySelectorAll() { return []; },
  createElement(tag) {
    return {
      tagName: tag.toUpperCase(),
      style: { cssText: "" },
      dataset: {},
      children: [],
      textContent: "",
      appendChild(child) { this.children.push(child); },
      addEventListener() {},
      setAttribute() {},
      remove() {},
      click() {},
      getBoundingClientRect() { return { left: 0, top: 0, width: 220, height: 200 }; },
    };
  },
};

const store = new Map();
const sandbox = {
  console,
  location,
  document,
  localStorage: {
    getItem: (key) => (store.has(key) ? store.get(key) : null),
    setItem: (key, value) => store.set(key, String(value)),
  },
  MutationObserver: class {
    observe() {}
    disconnect() {}
  },
  // The userscript boots on a timer; keep the sandbox quiet so nothing runs.
  setInterval: () => 0,
  setTimeout: () => 0,
  clearInterval: () => {},
  clearTimeout: () => {},
  fetch: () => Promise.reject(new Error("network not available in the harness")),
  URL,
  Promise,
  JSON,
  Math,
  Object,
  String,
  Number,
  Array,
  RegExp,
  Error,
  parseInt,
  isNaN,
};

sandbox.window = sandbox;
sandbox.globalThis = sandbox;
sandbox.window.addEventListener = () => {};

/* ----- load it ----- */

console.log("=== the file loads ===");
try {
  vm.createContext(sandbox);
  vm.runInContext(source, sandbox, { filename: "instagram-media-grabber.user.js" });
  truthy("script evaluated without throwing", true);
} catch (error) {
  failures++;
  console.log(`  FAIL script threw: ${error.message}`);
}

const internals = sandbox.window.__igInternals;
if (!internals) {
  console.log("  FAIL internals were never exported");
  console.log(`\nfailures: ${failures + 1}`);
  process.exit(1);
}
truthy("internals exported", true);

/* ----- upsize ----- */

console.log("\n=== the CDN size hint is rewritten to full size ===");
const full = internals.FULL_SIZE_HINT;
check(
  "a thumbnail becomes e35",
  internals.upsize(
    "https://scontent-lhr8-1.cdninstagram.com/v/t51.2885-15/abc_n.jpg?stp=dst-jpg_s150x150_tt6&_nc_ht=x",
  ),
  `https://scontent-lhr8-1.cdninstagram.com/v/t51.2885-15/abc_n.jpg?stp=${full}&_nc_ht=x`,
);
check(
  "an already-full url is left alone",
  internals.upsize("https://x.cdninstagram.com/a.jpg?stp=" + full),
  "",
);
check(
  "a url with no hint is left alone",
  internals.upsize("https://x.cdninstagram.com/a.jpg?_nc_ht=y"),
  "",
);
check(
  "a video is never rewritten",
  internals.upsize("https://x.cdninstagram.com/a.mp4?stp=dst-jpg_s150x150"),
  "",
);
check(
  "an upper-case extension still counts",
  internals.upsize("https://x.cdninstagram.com/a.JPG?stp=dst-jpg_p1080x1080_tt6"),
  `https://x.cdninstagram.com/a.JPG?stp=${full}`,
);
check(
  "the hint is replaced in place, not appended",
  internals.upsize("https://x.cdninstagram.com/a.jpg?_nc_ht=z&stp=dst-jpg_s640x640_tt6"),
  `https://x.cdninstagram.com/a.jpg?_nc_ht=z&stp=${full}`,
);

/* ----- srcset ----- */

console.log("\n=== srcset picks the widest entry ===");
function fakeImg(srcset, naturalWidth, src) {
  return {
    getAttribute: (name) => (name === "srcset" ? srcset : null),
    currentSrc: src || "",
    src: src || "",
    naturalWidth: naturalWidth || 0,
  };
}
check(
  "the 1080w entry wins over the 320w one",
  internals.srcsetLargest(
    fakeImg("https://x.cdninstagram.com/s.jpg 320w, https://x.cdninstagram.com/l.jpg 1080w"),
  ),
  "https://x.cdninstagram.com/l.jpg",
);
check(
  "a protocol-relative entry is made absolute",
  internals.srcsetLargest(fakeImg("//x.cdninstagram.com/p.jpg 640w")),
  "https://x.cdninstagram.com/p.jpg",
);
check("no srcset means no answer", internals.srcsetLargest(fakeImg("")), "");

/* ----- location ----- */

console.log("\n=== the shortcode comes off the path ===");
const pathCases = [
  ["/p/ABC123xyz/", "ABC123xyz"],
  ["/reel/Reel_99-x/", "Reel_99-x"],
  ["/reels/audio/12345/", "audio"],
  ["/stories/highlights/17900000000000000/", "17900000000000000"],
  ["/stories/someone/17900000000000001/", "someone"],
  ["/", "insta"],
];
for (const [path, expected] of pathCases) {
  location.pathname = path;
  check(`shortcode for ${path}`, internals.shortcode(), expected);
}
location.pathname = "/p/ABC123xyz/";

/* ----- usable ----- */

console.log("\n=== only signed CDN urls count ===");
truthy("cdninstagram is accepted", internals.usable("https://scontent.cdninstagram.com/a.jpg"));
truthy("fbcdn is accepted", internals.usable("https://scontent.xx.fbcdn.net/a.jpg"));
check("a data url is refused", internals.usable("data:image/jpeg;base64,AAAA"), false);
check("a plain http url is refused", internals.usable("http://x.cdninstagram.com/a.jpg"), false);
check("a third-party host is refused", internals.usable("https://example.com/a.jpg"), false);

/* ----- the candidate chain ----- */

console.log("\n=== every item carries a fallback chain ===");
const first = internals.add(
  "https://scontent.cdninstagram.com/v/t51.2885-15/photo_n.jpg?stp=dst-jpg_s320x320_tt6",
  "photo",
  "test",
);
truthy("a fresh cdn url is accepted", first);
const recorded = sandbox.window.__igGrab();
check("one item was recorded", recorded.length, 1);
check("the original url is first", recorded[0].candidates[0], recorded[0].url);
check(
  "the full-size rewrite is last",
  recorded[0].candidates[recorded[0].candidates.length - 1],
  `https://scontent.cdninstagram.com/v/t51.2885-15/photo_n.jpg?stp=${full}`,
);
check("kind defaults from the extension", recorded[0].kind, "photo");

console.log("\n=== duplicates are refused ===");
const duplicate = internals.add(
  "https://scontent.cdninstagram.com/v/t51.2885-15/photo_n.jpg?stp=dst-jpg_e35_tt6",
  "photo",
  "test",
);
check("the same photo at another size is a duplicate", duplicate, false);
check("the list did not grow", sandbox.window.__igGrab().length, 1);

console.log("\n=== videos sort themselves out ===");
truthy(
  "an mp4 is accepted",
  internals.add("https://scontent.cdninstagram.com/v/clip.mp4?efg=abc", null, "test"),
);
const withVideo = sandbox.window.__igGrab();
check("the mp4 is classed as video", withVideo[1].kind, "video");
check("the mp4 has a single candidate", withVideo[1].candidates.length, 1);

/* ----- slugs ----- */

console.log("\n=== filenames stay clean ===");
check("a normal handle passes through", internals.slug("Some.User_99"), "SomeUser_99");
check("spaces become dashes", internals.slug("a b  c"), "a-b-c");
check("path separators are dropped", internals.slug("../../etc/passwd"), "etcpasswd");
check("the length is capped", internals.slug("a".repeat(80), 10).length, 10);

console.log(`\nchecks: ${checks}   failures: ${failures}`);
process.exit(failures ? 1 : 0);
