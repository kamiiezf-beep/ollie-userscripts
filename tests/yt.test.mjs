// Loads youtube-transcript.user.js in a VM with a fake page and proves the
// parts that can be checked without YouTube: timestamp maths, the cue walker
// over a real get_transcript response shape, and all four output builders.
//
//   node userscripts/tests/yt.test.mjs
//
// The network paths (InnerTube, the panel) are not exercised here. What is
// exercised is everything downstream of "a response came back", which is where
// the silent breakage lives.

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import vm from "node:vm";

const here = dirname(fileURLToPath(import.meta.url));
const source = readFileSync(join(here, "..", "youtube-transcript.user.js"), "utf8");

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

/* ----- the fake page -----
   The pathname is deliberately not /watch, so boot() returns immediately and
   the script installs its handles without building any UI. */

const location = {
    href: "https://www.youtube.com/@somechannel",
    pathname: "/@somechannel",
    search: "",
};

const document = {
    readyState: "complete",
    documentElement: { innerHTML: "" },
    body: { appendChild() {}, removeChild() {} },
    addEventListener() {},
    getElementById() { return null; },
    querySelector() { return null; },
    querySelectorAll() { return []; },
    createElement() { return { style: { cssText: "" }, dataset: {}, children: [], appendChild() {} }; },
};

const window = {
    location,
    document,
    setTimeout,
    clearTimeout,
    console,
};

const sandbox = {
    window,
    document,
    location,
    console,
    setTimeout,
    clearTimeout,
    URLSearchParams,
    URL,
    Blob: class { constructor() {} },
    fetch: async () => { throw new Error("network disabled in tests"); },
};

vm.createContext(sandbox);
vm.runInContext(source, sandbox, { filename: "youtube-transcript.user.js" });

const api = sandbox.window.__ytgInternals;
truthy("the script installs its test handle", api);

/* ----- timestamps ----- */

console.log("\ntimestamps");
check("0:00", api.stampToSeconds("0:00"), 0);
check("0:07", api.stampToSeconds("0:07"), 7);
check("1:02:03", api.stampToSeconds("1:02:03"), 3723);
check("12:34", api.stampToSeconds("12:34"), 754);
check("whitespace survives", api.stampToSeconds("  2:15  "), 135);
check("garbage is -1", api.stampToSeconds("oops"), -1);
check("empty is -1", api.stampToSeconds(""), -1);
check("negative is -1", api.stampToSeconds("-1:00"), -1);

check("0 -> 0:00", api.secondsToStamp(0), "0:00");
check("7 -> 0:07", api.secondsToStamp(7), "0:07");
check("59 -> 0:59", api.secondsToStamp(59), "0:59");
check("60 -> 1:00", api.secondsToStamp(60), "1:00");
check("754 -> 12:34", api.secondsToStamp(754), "12:34");
check("3723 -> 1:02:03", api.secondsToStamp(3723), "1:02:03");
check("null -> 0:00", api.secondsToStamp(null), "0:00");
check("round trip 3599", api.stampToSeconds(api.secondsToStamp(3599)), 3599);
check("round trip 12345", api.stampToSeconds(api.secondsToStamp(12345)), 12345);

/* ----- the cue walker -----
   This is the shape get_transcript actually returns: an actions array, an
   updateEngagementPanelAction, a transcriptRenderer, and the segments buried
   three levels down. The walker must not depend on any of that nesting. */

function segment(startMs, text) {
    return {
        transcriptSegmentRenderer: {
            startMs: String(startMs),
            endMs: String(startMs + 2000),
            snippet: { runs: [{ text }] },
        },
    };
}

const response = {
    actions: [
        {
            updateEngagementPanelAction: {
                content: {
                    transcriptRenderer: {
                        content: {
                            transcriptSearchPanelRenderer: {
                                body: {
                                    transcriptSegmentListRenderer: {
                                        initialSegments: [
                                            segment(0, "the first thing said"),
                                            segment(4200, "and then a second"),
                                            segment(7400, "a third with, punctuation!"),
                                        ],
                                    },
                                },
                            },
                        },
                    },
                },
            },
        },
    ],
};

const cues = api.cuesFromTranscriptResponse(response);
check("three cues out", cues.length, 3);
check("first cue", cues[0], { start: 0, stamp: "0:00", text: "the first thing said" });
check("second cue", cues[1], { start: 4, stamp: "0:04", text: "and then a second" });
check("third cue", cues[2], { start: 7, stamp: "0:07", text: "a third with, punctuation!" });
check("sorted by start", cues.map(c => c.start), [0, 4, 7]);

// Runs are split mid-sentence by YouTube whenever a word is styled or linked.
const split = api.cuesFromTranscriptResponse({
    transcriptSegmentRenderer: undefined,
    wrapper: {
        transcriptSegmentRenderer: {
            startMs: "90000",
            snippet: { runs: [{ text: "one " }, { text: "two " }, { text: "three" }] },
        },
    },
});
check("runs are joined", split[0] && split[0].text, "one two three");
check("ms rounded to seconds", split[0] && split[0].start, 90);
check("stamp for 90s", split[0] && split[0].stamp, "1:30");

// simpleText instead of runs, which some locales get.
const simple = api.cuesFromTranscriptResponse({
    transcriptSegmentRenderer: { startMs: "1000", snippet: { simpleText: "plain text cue" } },
});
check("simpleText handled", simple[0] && simple[0].text, "plain text cue");

// Duplicates - YouTube repeats a cue across the two panel representations.
const dupes = api.cuesFromTranscriptResponse({
    a: { transcriptSegmentRenderer: { startMs: "5000", snippet: { simpleText: "same" } } },
    b: { transcriptSegmentRenderer: { startMs: "5000", snippet: { simpleText: "same" } } },
});
check("duplicates collapse", dupes.length, 1);

// Whitespace and empty segments.
const messy = api.cuesFromTranscriptResponse({
    list: [
        { transcriptSegmentRenderer: { startMs: "0", snippet: { simpleText: "   " } } },
        { transcriptSegmentRenderer: { startMs: "1000", snippet: { simpleText: "  padded   out  " } } },
    ],
});
check("blank cues dropped", messy.length, 1);
check("whitespace collapsed", messy[0].text, "padded out");

check("null response is empty", api.cuesFromTranscriptResponse(null).length, 0);
check("empty object is empty", api.cuesFromTranscriptResponse({}).length, 0);
check("string response is empty", api.cuesFromTranscriptResponse("nope").length, 0);

// Depth guard: a self-referencing structure must not hang.
const loop = { transcriptSegmentRenderer: { startMs: "0", snippet: { simpleText: "x" } } };
loop.self = loop;
truthy("cyclic structure terminates", api.cuesFromTranscriptResponse(loop).length >= 1);

/* ----- output builders ----- */

console.log("\noutput formats");
const sample = [
    { start: 0, stamp: "0:00", text: "first line" },
    { start: 4, stamp: "0:04", text: "second line" },
];

check("txt",
    api.buildTxt(sample),
    "[0:00] first line\n[0:04] second line\n");

const srt = api.buildSrt(sample);
check("srt indexes from 1",
    srt.split("\n").slice(0, 4),
    ["1", "00:00:00,000 --> 00:00:04,000", "first line", ""]);
truthy("srt has both cues", srt.includes("second line"));
truthy("srt ends with a blank line", srt.endsWith("\n"));
truthy("srt last cue gets a synthetic end",
    /00:00:04,000 --> 00:00:08,000/.test(srt));

check("srt time 0", api.srtTime(0), "00:00:00,000");
check("srt time 61.5", api.srtTime(61.5), "00:01:01,500");
check("srt time 3723.007", api.srtTime(3723.007), "01:02:03,007");

const md = api.buildMarkdown(sample, "A Title", "abcdefghijk");
truthy("md has the heading", md.startsWith("# A Title\n"));
truthy("md has the source line", md.includes("Source: https://www.youtube.com/watch?v=abcdefghijk"));
truthy("md links the timestamp",
    md.includes("** [0:00](".replace(" ", "")) || md.includes("[0:00](https://www.youtube.com/watch?v=abcdefghijk&t=0s)"));
truthy("md carries the text", md.includes("first line"));

const json = JSON.parse(api.buildJson(sample, "A Title", "abcdefghijk", "innertube"));
check("json videoId", json.videoId, "abcdefghijk");
check("json title", json.title, "A Title");
check("json source", json.source, "innertube");
check("json cueCount", json.cueCount, 2);
check("json cue shape", json.cues[0], { start: 0, end: null, time: "0:00", text: "first line" });
truthy("json has an extractedAt", typeof json.extractedAt === "string" && json.extractedAt.includes("T"));

/* ----- filenames ----- */

console.log("\nfilenames");
check("plain", api.safeFileName("A Normal Title"), "A Normal Title");
check("colons and slashes", api.safeFileName('TED: "how/why"'), "TED how why");
check("collapses whitespace", api.safeFileName("a    b"), "a b");
check("trims dots", api.safeFileName("...end..."), "end");
check("empty becomes transcript", api.safeFileName(""), "transcript");
check("null becomes transcript", api.safeFileName(null), "transcript");
check("no control characters", /[\u0000-\u001f]/.test(api.safeFileName("a\u0001b")), false);
truthy("length is capped", api.safeFileName("x".repeat(500)).length <= 120);

/* ----- result ----- */

console.log("");
console.log(`checks: ${checks}   failures: ${failures}`);
if (failures) process.exit(1);
