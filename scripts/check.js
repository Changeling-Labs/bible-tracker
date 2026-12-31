#!/usr/bin/env node
/* Smoke test for Bible Tracker — no dependencies, no build step.
 *
 *   node scripts/check.js
 *
 * Covers the things that are easy to break by accident:
 *   - seed.js still describes the whole Bible (66 books / 1,189 chapters / 74
 *     translations) and ships NO reading progress,
 *   - the service worker precaches everything the app needs, and every path it
 *     lists actually exists,
 *   - a fresh install boots completely empty (the whole point of the app),
 *   - a store saved by an older version still loads,
 *   - stats survive past the 500-event history cap, and
 *   - (with a mocked Supabase client) sync pulls/pushes correctly and the
 *     email-code sign-in sends the right payload.
 *
 * The app is loaded into a tiny DOM stub, so this runs in plain Node.
 */
"use strict";

var fs = require("fs");
var path = require("path");

var ROOT = path.dirname(__dirname);
var STORE_KEY = "bible-tracker-v1";

var checks = 0;
var failures = 0;
function ok(name, pass, detail) {
  checks++;
  if (pass) {
    console.log("  \u2713 " + name);
  } else {
    failures++;
    console.log("  \u2717 " + name + (detail ? "  \u2014 " + detail : ""));
  }
}
function eq(name, actual, expected) {
  ok(name, actual === expected, "expected " + JSON.stringify(expected) + ", got " + JSON.stringify(actual));
}
function section(title) {
  console.log("\n" + title);
}

function read(rel) {
  return fs.readFileSync(path.join(ROOT, rel), "utf8");
}

// ---------- seed.js ----------
function loadSeed() {
  var sandbox = {};
  new Function("window", read("seed.js"))(sandbox);
  return sandbox.BIBLE_SEED;
}

// ---------- minimal DOM ----------
// ---------- tiny HTML parser for the stub DOM ----------
// Lets the test reach into rendered markup (chapter buttons, bulk-mark buttons)
// the way a real browser would, instead of only elements with an id.
function parseAttrs(str) {
  var attrs = {};
  var re = /(\w[\w-]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g;
  var m;
  while ((m = re.exec(str))) {
    var k = m[1];
    var v = m[2] !== undefined ? m[2] : (m[3] !== undefined ? m[3] : (m[4] !== undefined ? m[4] : ""));
    attrs[k] = v;
  }
  return attrs;
}
function parseTags(html) {
  var tags = [];
  if (!html) return tags;
  var re = /<([a-zA-Z]+)([^>]*)>/g;
  var m;
  while ((m = re.exec(html))) {
    var attrs = parseAttrs(m[2]);
    var classes = attrs["class"] ? String(attrs["class"]).split(/\s+/) : [];
    tags.push({ tag: m[1], attrs: attrs, classes: classes });
  }
  return tags;
}
function matchesSelector(tag, sel) {
  sel = String(sel).trim();
  if (!sel) return false;
  var parts = sel.split(/\s+/);
  if (parts.length > 1) return false;
  var s = parts[0];
  if (s.charAt(0) === ".") return tag.classes.indexOf(s.slice(1)) !== -1;
  if (s.charAt(0) === "[" && s.charAt(s.length - 1) === "]") {
    var inner = s.slice(1, -1);
    var eqi = inner.indexOf("=");
    var attr, val, hasVal;
    if (eqi === -1) { attr = inner; hasVal = false; }
    else { attr = inner.slice(0, eqi); val = inner.slice(eqi + 1); hasVal = true;
      if (val.charAt(0) === '"' && val.charAt(val.length - 1) === '"') val = val.slice(1, -1);
    }
    if (!hasVal) return Object.prototype.hasOwnProperty.call(tag.attrs, attr);
    return tag.attrs[attr] === val;
  }
  return tag.tag === s;
}

function queryAll(el, sel) {
  var parsed = parseTags(el.innerHTML);
  var out = [];
  parsed.forEach(function (t) {
    if (!matchesSelector(t, sel)) return;
    var stub = makeElement(t.attrs.id || "");
    Object.keys(t.attrs).forEach(function (k) { stub.dataset[k] = t.attrs[k]; });
    stub.getAttribute = function (k) { return Object.prototype.hasOwnProperty.call(t.attrs, k) ? t.attrs[k] : null; };
    stub.setAttribute = function (k, v) { t.attrs[k] = v; };
    stub.classList.contains = function (c) { return t.classes.indexOf(c) !== -1; };
    stub.click = function (ev) { (stub._handlers.click || []).forEach(function (fn) { fn(ev || {}); }); };
    out.push(stub);
  });
  return out;
}

function makeElement(id) {
  var handlers = {};
  var el = {
    id: id,
    style: { setProperty: function () {}, width: "" },
    classList: { add: function () {}, remove: function () {}, toggle: function () {}, contains: function () { return false; } },
    options: [],
    dataset: {},
    children: [],
    files: [],
    hidden: false,
    checked: false,
    disabled: false,
    value: "",
    textContent: "",
    innerHTML: "",
    _handlers: handlers,
    addEventListener: function (type, fn) { (handlers[type] = handlers[type] || []).push(fn); },
    removeEventListener: function () {},
    setAttribute: function () {},
    getAttribute: function () { return ""; },
    appendChild: function (child) { el.children.push(child); },
    focus: function () {},
    click: function () { (handlers.click || []).forEach(function (fn) { fn(); }); },
    remove: function () {},
    scrollIntoView: function () {},
    querySelector: function (sel) { var r = queryAll(el, sel); return r.length ? r[0] : null; },
    querySelectorAll: function (sel) { return queryAll(el, sel); }
  };
  return el;
}
function makeDom() {
  var els = {};
  return {
    body: makeElement("body"),
    _els: els,
    getElementById: function (id) { return (els[id] = els[id] || makeElement(id)); },
    querySelector: function () { return null; },
    querySelectorAll: function () { return []; },
    createElement: function (tag) { return makeElement(tag); },
    addEventListener: function () {}
  };
}

// Boot app.js against a fake store. Returns the DOM plus a view of what the app saved.
function boot(store, opts) {
  opts = opts || {};
  var appSrc = read("app.js");
  var doc = makeDom();
  var kv = new Map();
  if (store) kv.set(STORE_KEY, JSON.stringify(store));
  var storage = {
    getItem: function (k) { return kv.has(k) ? kv.get(k) : null; },
    setItem: function (k, v) { kv.set(k, String(v)); },
    removeItem: function (k) { kv.delete(k); }
  };
  var location = { origin: "https://example.test", protocol: "https:", host: "example.test", pathname: "/index.html", search: "", hash: "", href: "https://example.test/index.html" };
  var win = { BIBLE_SEED: SEED, __BT_TEST: true, location: location };
  if (opts.supabase) win.supabase = opts.supabase;
  var fn = new Function(
    "window", "document", "localStorage", "location", "CSS",
    "setInterval", "clearInterval", "Notification", appSrc
  );
  fn(win, doc, storage, location, { escape: function (s) { return s; } },
     function () { return 0; }, function () {}, undefined);
  return {
    doc: doc,
    state: function () { return kv.has(STORE_KEY) ? JSON.parse(kv.get(STORE_KEY)) : null; },
    text: function (id) { return doc.getElementById(id).textContent; },
    html: function (id) { return doc.getElementById(id).innerHTML; },
    click: function (id, ev) {
      var el = doc.getElementById(id);
      var handlers = el._handlers.click;
      if (!handlers || !handlers.length) throw new Error("no click handler on #" + id);
      handlers[0](ev || {});
    },
    gridEl: doc.getElementById("bookGrid"),
    __bt: win.__bt
  };
}

function localDayKey(ts) {
  var d = new Date(ts);
  return d.getFullYear() + "-" + (d.getMonth() + 1) + "-" + d.getDate();
}

// A day's events, newest last, so nothing lands in the future.
function historyFor(days, perDay) {
  var hist = [];
  var noon = new Date();
  noon.setHours(12, 0, 0, 0);
  for (var d = days - 1; d >= 0; d--) {
    var base = d === 0 ? Date.now() : noon.getTime() - d * 864e5;
    for (var i = 0; i < perDay; i++) {
      hist.push({ b: "Psalms", c: (i % 100) + 1, ts: base - (perDay - i) * 60000, on: true });
    }
  }
  hist.sort(function (a, b) { return b.ts - a.ts; });
  return hist;
}

var SEED = loadSeed();

// ---------- 1. seed data ----------
section("seed.js");
eq("66 books", SEED.books.length, 66);
eq("74 translations", SEED.translations.length, 74);
var countsOK = SEED.books.every(function (b) { return Number.isInteger(b.chapters) && b.chapters > 0; });
var chapters = SEED.books.reduce(function (n, b) { return n + (Number.isInteger(b.chapters) ? b.chapters : 0); }, 0);
ok("1,189 chapters", countsOK && chapters === 1189, countsOK ? "sum = " + chapters : "some books have no chapter count");
ok("default translation exists", SEED.translations.some(function (t) { return t.abbr === SEED.defaultTranslationAbbr; }), SEED.defaultTranslationAbbr);
ok("book names are unique", new Set(SEED.books.map(function (b) { return b.name; })).size === SEED.books.length);
ok("every book has a name, testament and chapter count",
  SEED.books.every(function (b) {
    return typeof b.name === "string" && b.name &&
      (b.testament === "Old Testament" || b.testament === "New Testament") &&
      Number.isInteger(b.chapters) && b.chapters > 0;
  }));
// The whole point of the current design: no personal progress ships with the app.
ok("seed carries no per-chapter read flags",
  SEED.books.every(function (b) { return !Array.isArray(b.chapters); }),
  "chapters must be a count, not an array of booleans");
ok("no read flags anywhere in seed.js", !/\btrue\b|\bfalse\b/.test(read("seed.js").replace(/"exportedFrom":"[^"]*"/g, "")));
ok("extract.py writes counts, not flags", /"chapters": count/.test(read("scripts/extract.py")));

// ---------- 2. service worker precache ----------
section("sw.js");
var sw = read("sw.js");
var assets = (sw.match(/var ASSETS = \[([\s\S]*?)\];/) || [])[1];
ok("ASSETS list found", !!assets);
var paths = (assets || "").match(/"\.\/[^"]*"/g) || [];
ok("ASSETS has entries", paths.length > 0);
var missing = paths.map(function (p) { return p.slice(1, -1); }).filter(function (p) {
  var target = p === "./" ? "index.html" : p;
  return !fs.existsSync(path.join(ROOT, target));
});
eq("every precached path exists", missing.join(", "), "");
eq("cache name is versioned", /var CACHE = "bible-tracker-v\d+";/.test(sw), true);
["index.html", "styles.css", "app.js", "seed.js"].forEach(function (f) {
  ok("precaches " + f, paths.indexOf('"./' + f + '"') !== -1);
});
ok("store key matched by this test", read("app.js").indexOf('"' + STORE_KEY + '"') !== -1, STORE_KEY);

// ---------- 3. a fresh install is empty ----------
section("fresh install");
var fresh = boot(null);
eq("no chapters marked read", fresh.text("chaptersRead"), "0");
eq("total chapters shown", fresh.text("chaptersTotal"), "1,189");
eq("overall progress", fresh.text("overallPct"), "0%");
eq("books finished", fresh.text("booksDone"), "0 / 66");
ok("hero welcomes a new reader", fresh.html("heroSection").indexOf("Start here") !== -1);
ok("hero states the empty totals", fresh.html("heroSection").indexOf("0 of 1,189") !== -1);
ok("hero lists each stream's starting chapter", ["Genesis 1", "Matthew 1", "Job 1"].every(function (t) {
  return fresh.html("heroSection").indexOf(t) !== -1;
}));
ok("the separate Today's streams card is gone", read("index.html").indexOf("streamCard") === -1);
ok("no recently-read block before anything is read", fresh.html("heroSection").indexOf("Recently read") === -1);
ok("no chapter rendered as read", fresh.html("bookGrid").indexOf("chapter read") === -1);
ok("nothing written to the store yet", fresh.state() === null);
ok("backup hint for a new reader", fresh.text("backupStatus").indexOf("Nothing logged yet") === 0, fresh.text("backupStatus"));

// ---------- 4. logging writes the permanent tallies ----------
section("logging a chapter");
var markErr = null;
try { fresh.click("heroMark0"); } catch (e) { markErr = e.message; }
ok("hero offers a chapter to mark", !markErr, markErr);
if (!markErr) {
  var logged = fresh.state();
  var today = localDayKey(Date.now());
  eq("chapter saved as read", JSON.stringify(logged.read.Genesis.slice(0, 2)), JSON.stringify([true, false]));
  eq("history gets one event", logged.history.length, 1);
  eq("daily tally records today", logged.days[today], 1);
  ok("book recency recorded", typeof logged.bookLast.Genesis === "number" && logged.bookLast.Genesis > 0);
  eq("streak starts at one day", fresh.text("streak"), "1 day");
  ok("hero follows the read", fresh.html("heroSection").indexOf("Genesis 2") !== -1, fresh.html("heroSection").slice(0, 80));
  eq("the stream just read from is flagged continuing", (fresh.html("heroSection").match(/stream-flag/g) || []).length, 1);
  ok("recently read shows the book just started", fresh.html("heroSection").indexOf('data-resume="Genesis"') !== -1);
}

// ---------- 5. stores from older versions still load ----------
section("existing store from an older version");
var legacyRead = {};
legacyRead.Genesis = SEED.books[0].chapters;
legacyRead["2 John"] = 1;
var legacyArr = {};
legacyArr.Genesis = new Array(50).fill(false).map(function (_, i) { return i < 3; });
legacyArr["2 John"] = [true];
var legacy = boot({
  read: legacyArr,
  history: [
    { b: "Genesis", c: 1, ts: Date.now() - 864e5, on: true },
    { b: "Genesis", c: 2, ts: Date.now() - 2 * 3600e3, on: true },
    { b: "Genesis", c: 3, ts: Date.now(), on: true }
  ],
  translation: "ESV",
  plan: { target: null },
  notes: { "Genesis|1": { t: "note", s: true, u: Date.now() } },
  notif: { enabled: false, time: "08:00", last: "" },
  savedAt: Date.now() - 864e5
});
eq("progress preserved", legacy.text("chaptersRead"), "4");
ok("translation preserved", legacy.html("translationSelect").indexOf('value="ESV" selected') !== -1, legacy.html("translationSelect").slice(0, 80));
eq("streak rebuilt from the old event log", legacy.text("streak"), "2 days");
ok("notes preserved", legacy.html("bookGrid").indexOf("Notes (1)") !== -1, legacy.html("bookGrid").indexOf("Notes") === -1 ? "notes button not rendered" : "");
legacy.click("heroMark0"); // any save writes the derived tallies
var legacySave = legacy.state();
eq("tallies derived on save", Object.keys(legacySave.days).length, 2);
eq("old stores default to three streams", legacySave.readingMode, "streams");
ok("today's counts derived", legacySave.days[localDayKey(Date.now())] >= 3, JSON.stringify(legacySave.days));

// ---------- 6. stats survive past the history cap ----------
section("more than " + 500 + " logged events");
var DAYS = 175, PER_DAY = 4;
var busy = boot({ read: {}, history: historyFor(DAYS, PER_DAY), translation: "NKJV", plan: { target: null }, notes: {}, notif: { enabled: false, time: "08:00", last: "" }, savedAt: Date.now() });
var streakDays = parseInt(busy.text("streak"), 10);
ok("streak covers the whole run (" + streakDays + " days)", streakDays >= DAYS - 1, "expected ~" + DAYS);
ok("best streak matches", busy.text("streakLabel").indexOf("best " + streakDays) !== -1, busy.text("streakLabel"));
ok("heatmap keeps the early weeks", busy.text("recentHint").indexOf(DAYS + " reading days") === 0, busy.text("recentHint"));
var sb = busy.html("streakBlock");
ok("heatmap labels weekdays and months", sb.indexOf('class="hm-dow"') !== -1 && sb.indexOf('class="hm-month"') !== -1);
ok("heatmap legend defines the green levels", sb.indexOf("Chapters per day") !== -1 && (sb.match(/hm-swatch l/g) || []).length === 4);
ok("chart has a labelled y axis and gridlines", sb.indexOf('class="cum-y"') !== -1 && (sb.match(/cum-grid/g) || []).length >= 3);
ok("chart has date ticks on the x axis", (sb.match(/<span style="left:/g) || []).length >= 2);
ok("chart caption names the totals", sb.indexOf("700 chapters over 175 reading days") !== -1);
var emptyCells = (busy.html("streakBlock").match(/day-cell l0/g) || []).length;
ok("only the pre-reading days are blank (" + emptyCells + ")", emptyCells <= 7, "a 26-week grid is 182 cells");
var busyErr = null;
try { busy.click("heroMark0"); } catch (e) { busyErr = e.message; }
ok("chapter marked after the cap", !busyErr, busyErr); // marking trims the event log — the tallies must survive
if (!busyErr) {
  var busySave = busy.state();
  eq("event log capped", busySave.history.length, 500);
  ok("reading days kept after the cap", Object.keys(busySave.days).length >= DAYS, Object.keys(busySave.days).length + " days");
  ok("totals still intact", Object.keys(busySave.days).reduce(function (n, k) { return n + busySave.days[k]; }, 0) >= DAYS * PER_DAY, "sum of day counts");
  ok("chart covers every reading day", busy.html("streakBlock").indexOf(DAYS + " reading days") !== -1);
}

// A gap between reading days must draw flat (a cumulative step), not a slow
// ramp across the days off.
section("cumulative chart with gaps");
var noonToday = new Date();
noonToday.setHours(12, 0, 0, 0);
var sparseDays = {};
sparseDays[localDayKey(noonToday.getTime() - 10 * 864e5)] = 5;
sparseDays[localDayKey(noonToday.getTime() - 2 * 864e5)] = 3;
var sparse = boot({ read: {}, history: [], days: sparseDays, bookLast: {}, translation: "NKJV", plan: { target: null }, notes: {}, notif: { enabled: false, time: "08:00", last: "" }, savedAt: Date.now() });
var sparseBlock = sparse.html("streakBlock");
var sparseLine = (sparseBlock.match(/class="cum-line" d="([^"]+)"/) || [])[1] || "";
// M + two vertical jumps (2 L each) + closing horizontal to today = 5 L commands
// for 2 reading days; straight lines between reading days would only use 3.
var segs = sparseLine.split(" L").length - 1;
ok("two reading days make a stepped line (" + segs + " segments)", segs === 5, sparseLine.slice(0, 120));
ok("caption counts both readings", sparseBlock.indexOf("8 chapters over 2 reading days") !== -1);

// ---------- 7. bulk marking + undo ----------
section("bulk marking");
var bulk = boot(null);

function findRest(b, name) {
  var out = null;
  b.gridEl.querySelectorAll("[data-mark-rest]").forEach(function (btn) {
    if (btn.getAttribute("data-mark-rest") === name) out = btn;
  });
  return out;
}
var genRest = findRest(bulk, "Genesis");
ok("Genesis offers 'mark all left'", !!genRest, "no mark-all button for an unread book");

// Bulk-mark every remaining chapter in Genesis via the exposed mutation.
var n = bulk.__bt.bulkApply("Genesis", (function () {
  var arr = bulk.state() ? null : null;
  var out = []; for (var i = 1; i <= 50; i++) out.push(i); return out;
})(), true);
// Only the unread ones count.
var bulkState = bulk.state();
eq("bulk marks every chapter", bulkState.read.Genesis.reduce(function (n, x) { return n + (x ? 1 : 0); }, 0), 50);
eq("bulk reports the count", n, 50);
eq("day tally grows by the count", bulkState.days[localDayKey(Date.now())], 50);
ok("undo toast appears", bulk.doc.getElementById("undoToast").hidden === false);
// Undo restores everything.
bulk.__bt.undoBulk();
var undone = bulk.state();
eq("undo restores the read array", undone.read.Genesis.reduce(function (n, x) { return n + (x ? 1 : 0); }, 0), 0);
ok("undo clears the day tally", undone.days[localDayKey(Date.now())] === undefined, JSON.stringify(undone.days));
ok("undo hides the toast", bulk.doc.getElementById("undoToast").hidden === true);

// A fully read book offers no bulk button.
var full = boot(null);
var g = findRest(full, "Genesis");
if (g) g.click(); // mark all (via UI is not wired to handlers in the stub, so use __bt)
// Re-mark via __bt to make it complete, then re-render by toggling a filter? render happens inside bulkApply.
full.__bt.bulkApply("Genesis", (function(){var o=[];for(var i=1;i<=50;i++)o.push(i);return o;})(), true);
ok("no 'mark all left' on a complete book", findRest(full, "Genesis") === null);

// Undo a bulk action that changed nothing is a no-op.
var noop = boot(null);
var noopErr = null;
try { noop.__bt.undoBulk(); } catch (e) { noopErr = e.message; }
ok("undo with no pending action is harmless", !noopErr, noopErr);

// Bulk marking a book that is already complete changes nothing.
var already = boot(null);
already.__bt.bulkApply("Genesis", (function(){var o=[];for(var i=1;i<=50;i++)o.push(i);return o;})(), true);
var r2 = already.__bt.bulkApply("Genesis", (function(){var o=[];for(var i=1;i<=50;i++)o.push(i);return o;})(), true);
eq("bulk on a complete book changes nothing", r2, 0);

// Shift-click range logic mirrors a toggle: marking 2..5 of Exodus.
var range = boot(null);
range.__bt.logAndToggle("Exodus", 2, true); // anchor + mark
// Simulate the range computation the UI does.
var chapters = []; for (var c = 2; c <= 5; c++) chapters.push(c);
var rn = range.__bt.bulkApply("Exodus", chapters, false);
// Exodus 2 was read; range takes the opposite of the clicked chapter's prior state (unread -> ... )
// Here we explicitly unmark 2..5; verify 2 becomes unread and others untouched.
var rs = range.state();
ok("range unmarks chapter 2", rs.read.Exodus[1] === false);
ok("range leaves chapter 1 unread", rs.read.Exodus[0] === false);
// Re-mark via a fresh range to confirm marking works.
var range2 = boot(null);
range2.__bt.bulkApply("Exodus", [2,3,4,5], true);
var rs2 = range2.state();
ok("range marks 2", rs2.read.Exodus[1] === true);
ok("range marks 3", rs2.read.Exodus[2] === true);
ok("range marks 4", rs2.read.Exodus[3] === true);
ok("range marks 5", rs2.read.Exodus[4] === true);
ok("range leaves 1 unread", rs2.read.Exodus[0] === false);
ok("range leaves 6 unread", rs2.read.Exodus[5] === false);

// Undo restores after a range mark.
range2.__bt.undoBulk();
ok("range undo restores chapter 2", range2.state().read.Exodus[1] === false);

// ---------- 7b. hero streams are mutually exclusive ----------
section("up-next streams");
var WISDOM = ["Job", "Psalms", "Proverbs", "Ecclesiastes", "Song of Solomon"];
function readMapExcept(unread) {
  var read = {};
  SEED.books.forEach(function (b) {
    read[b.name] = [];
    for (var i = 1; i <= b.chapters; i++) read[b.name].push(!(unread[0] === b.name && unread[1] === i));
  });
  return read;
}
// Everything read except Psalm 150: it must be offered by exactly one stream,
// and the Old Testament stream (which no longer owns the wisdom books) must
// report itself complete rather than serving a Psalm.
var oneLeft = boot({ read: readMapExcept(["Psalms", 150]), history: [], translation: "NKJV", plan: { target: null }, notes: {}, notif: { enabled: false, time: "08:00", last: "" }, savedAt: Date.now() });
var oneHtml = oneLeft.html("heroSection");
eq("a leftover Psalm is offered by one stream, not two", (oneHtml.match(/pick-title">Psalms 150/g) || []).length, 1);
eq("only the wisdom stream is still open", (oneHtml.match(/Stream complete/g) || []).length, 2);
// All wisdom read, nothing else: the OT stream must start at Genesis 1 (not
// Job) and the wisdom stream retires itself instead of borrowing from OT.
var wisdomOnly = {};
SEED.books.forEach(function (b) { wisdomOnly[b.name] = new Array(b.chapters).fill(WISDOM.indexOf(b.name) !== -1); });
var wBoot = boot({ read: wisdomOnly, history: [], translation: "NKJV", plan: { target: null }, notes: {}, notif: { enabled: false, time: "08:00", last: "" }, savedAt: Date.now() });
var wHtml = wBoot.html("heroSection");
ok("OT stream starts at Genesis when wisdom is done", wHtml.indexOf("Genesis 1") !== -1);
eq("wisdom stream retires instead of pulling another book", (wHtml.match(/Stream complete/g) || []).length, 1);
ok("no wisdom book leaks into the OT stream", wHtml.indexOf("Job 1") === -1 && wHtml.indexOf("Psalms 1") === -1 && wHtml.indexOf("Proverbs 1") === -1);
// Fresh tracker: the three lanes start at Genesis 1, Matthew 1 and Job 1.
var freshStreams = boot(null).html("heroSection");
ok("fresh OT stream starts at Genesis 1", freshStreams.indexOf("Genesis 1") !== -1);
ok("fresh NT stream starts at Matthew 1", freshStreams.indexOf("Matthew 1") !== -1);
ok("fresh wisdom stream starts at Job 1", freshStreams.indexOf("Job 1") !== -1);
// Mid-book: the stream you were last reading is flagged "continuing" and the
// other two streams stay visible beside it.
var midMatt = {};
SEED.books.forEach(function (b) { midMatt[b.name] = new Array(b.chapters).fill(false); });
for (var mc = 0; mc < 7; mc++) midMatt.Matthew[mc] = true;
var mBoot = boot({ read: midMatt, history: [], bookLast: { Matthew: Date.now() }, translation: "NKJV", plan: { target: null }, notes: {}, notif: { enabled: false, time: "08:00", last: "" }, savedAt: Date.now() });
var mHtml = mBoot.html("heroSection");
ok("NT stream picks up at Matthew 8", mHtml.indexOf("Matthew 8") !== -1);
eq("exactly one stream is flagged continuing", (mHtml.match(/stream-flag/g) || []).length, 1);
ok("continuing flag sits on the New Testament pick", /pick current"><div class="pick-head"><span class="pick-stream">New Testament/.test(mHtml), mHtml.slice(0, 300));
ok("the other two streams are still suggested", mHtml.indexOf("Genesis 1") !== -1 && mHtml.indexOf("Job 1") !== -1);
// Recently read: at most three in-progress books, newest first, with a label
// saying what the chips are for.
var fiveRead = {}, fiveLast = {};
SEED.books.forEach(function (b) { fiveRead[b.name] = new Array(b.chapters).fill(false); });
["Genesis", "Exodus", "Leviticus", "Numbers", "Deuteronomy"].forEach(function (n, i) {
  fiveRead[n][0] = true;
  fiveLast[n] = Date.now() - i * 3600e3;
});
var fiveBoot = boot({ read: fiveRead, history: [], bookLast: fiveLast, translation: "NKJV", plan: { target: null }, notes: {}, notif: { enabled: false, time: "08:00", last: "" }, savedAt: Date.now() });
var fHtml = fiveBoot.html("heroSection");
eq("recently read shows at most three books", (fHtml.match(/data-resume=/g) || []).length, 3);
ok("most recently read books come first",
  fHtml.indexOf('data-resume="Genesis"') !== -1 &&
  fHtml.indexOf('data-resume="Genesis"') < fHtml.indexOf('data-resume="Exodus"') &&
  fHtml.indexOf('data-resume="Exodus"') < fHtml.indexOf('data-resume="Leviticus"'));
ok("older in-progress books stay out of the chips", fHtml.indexOf('data-resume="Deuteronomy"') === -1 && fHtml.indexOf('data-resume="Numbers"') === -1);
ok("chips are labelled with what they are", fHtml.indexOf("Recently read") !== -1 && fHtml.indexOf("pick up where you left off") !== -1 && fHtml.indexOf("next") !== -1);

// The finish-by-date "today's portion" uses the same three streams: one
// chapter from each in turn, rather than a run of chapters in Bible order.
function planTarget(days) {
  var d = new Date(); d.setHours(12, 0, 0, 0); d.setDate(d.getDate() + days);
  var mm = d.getMonth() + 1, dd = d.getDate();
  return d.getFullYear() + "-" + (mm < 10 ? "0" : "") + mm + "-" + (dd < 10 ? "0" : "") + dd;
}
function portionNames(app) {
  var out = [];
  app.html("planCard").replace(/data-portion-book="([^"]+)" data-portion-ch="(\d+)"/g, function (m, b, c) {
    out.push(b + " " + c); return m;
  });
  return out.join(", ");
}
function portionBoot(read, days) {
  return boot({ read: read, history: [], translation: "NKJV", plan: { target: planTarget(days) }, notes: {}, notif: { enabled: false, time: "08:00", last: "" }, savedAt: Date.now() });
}
var allUnread = {};
SEED.books.forEach(function (b) { allUnread[b.name] = new Array(b.chapters).fill(false); });
// 1,189 chapters over 300 days = 4/day -> OT, NT, wisdom, then OT again.
var pFresh = portionBoot(allUnread, 300);
eq("portion interleaves the three streams", portionNames(pFresh), "Genesis 1, Matthew 1, Job 1, Genesis 2");
// Wisdom finished: it drops out and the other two share the four slots.
var pWisdom = portionBoot(wisdomOnly, 300);
eq("finished stream drops out of the portion", portionNames(pWisdom), "Genesis 1, Matthew 1, Genesis 2, Matthew 2");
// OT-proper finished: only NT and wisdom remain.
var noOt = {}, otNames = {};
SEED.books.forEach(function (b) {
  if (b.testament === "Old Testament" && WISDOM.indexOf(b.name) === -1) otNames[b.name] = true;
});
SEED.books.forEach(function (b) { noOt[b.name] = new Array(b.chapters).fill(!!otNames[b.name]); });
eq("portion skips a completed OT stream", portionNames(portionBoot(noOt, 100)), "Matthew 1, Job 1, Matthew 2, Job 2, Matthew 3, Job 3");
// One chapter left: the portion is just that chapter.
var pOne = boot({ read: readMapExcept(["Psalms", 150]), history: [], translation: "NKJV", plan: { target: planTarget(300) }, notes: {}, notif: { enabled: false, time: "08:00", last: "" }, savedAt: Date.now() });
eq("a lone leftover is the whole portion", portionNames(pOne), "Psalms 150");

// ---------- 7c. single-book focus mode ----------
section("single-book focus");
function focusStore(extra) {
  var base = { history: [], translation: "NKJV", plan: { target: null }, notes: {}, notif: { enabled: false, time: "08:00", last: "" }, savedAt: Date.now() };
  Object.keys(extra || {}).forEach(function (k) { base[k] = extra[k]; });
  return base;
}
function allFalse() {
  var read = {};
  SEED.books.forEach(function (b) { read[b.name] = new Array(b.chapters).fill(false); });
  return read;
}
// Turning the setting on from a brand-new tracker pins Genesis and swaps the
// three-stream triptych for the single-book hero.
var focusFresh = boot(null);
focusFresh.click("planModeBook");
var ff = focusFresh.state();
eq("toggle saves single-book mode", ff.readingMode, "book");
eq("fresh single-book focus starts at Genesis", ff.focusBook, "Genesis");
var ffHtml = focusFresh.html("heroSection");
ok("hero is single-book focus, not streams", ffHtml.indexOf("Single book focus") !== -1 && ffHtml.indexOf("hero-picks") === -1);
ok("hero shows the book and where you left off", ffHtml.indexOf("Genesis") !== -1 && ffHtml.indexOf('<span class="focus-num">1</span>') !== -1);
ok("hero shows what kind of book it is", ffHtml.indexOf("Old Testament · Pentateuch") !== -1);
ok("hero has a progress bar and a chapter per square", ffHtml.indexOf("focus-bar") !== -1 && (ffHtml.match(/class="focus-ch[ "]/g) || []).length === 50);
focusFresh.click("heroMark0");
ok("marking read advances the focused book", focusFresh.state().read.Genesis[0] === true && focusFresh.html("heroSection").indexOf('<span class="focus-num">2</span>') !== -1);

// Auto-pick follows real progress, not the most recent look-up: 5 chapters of
// Genesis beats a single chapter of Matthew even though Matthew was read later.
var autoRead = allFalse();
for (var ac = 0; ac < 5; ac++) autoRead.Genesis[ac] = true;
autoRead.Matthew[0] = true;
var autoApp = boot(focusStore({
  read: autoRead,
  bookLast: { Genesis: Date.now() - 864e5, Matthew: Date.now() },
  readingMode: "book"
}));
var autoHtml = autoApp.html("heroSection");
ok("auto focus follows real progress, not the latest lookup",
  autoHtml.indexOf('<span class="focus-num">6</span>') !== -1 && autoHtml.indexOf('<span class="focus-num">2</span>') === -1, autoHtml.slice(0, 200));
// A one-off look-up in another book must not steal the hero; it shows up as a
// "switch focus" chip instead.
autoApp.__bt.logAndToggle("John", 3, true);
var afterLookup = autoApp.html("heroSection");
ok("random lookup does not steal focus", afterLookup.indexOf('<span class="focus-num">6</span>') !== -1 && autoApp.state().focusBook == null);
ok("lookup book appears as a switch-focus chip", afterLookup.indexOf('data-focus-book="John"') !== -1);
autoApp.click("focusChipJohn"); // John is the most recently touched
eq("chip switches focus", autoApp.state().focusBook, "John");
ok("hero follows the switched book", autoApp.html("heroSection").indexOf("John") !== -1);
ok("the previous focus is one chip away", autoApp.html("heroSection").indexOf('data-focus-book="Genesis"') !== -1);
autoApp.click("focusChipGenesis"); // the way back to the book actually being read
eq("chip switches back to the main book", autoApp.state().focusBook, "Genesis");
autoApp.click("planModeStreams");
eq("toggle back to streams saves the mode", autoApp.state().readingMode, "streams");
ok("streams hero is the triptych again", autoApp.html("heroSection").indexOf("hero-picks") !== -1);

// Completing the focused book celebrates it and offers the next unread book.
var doneRead = allFalse();
for (var gc = 0; gc < SEED.books[0].chapters; gc++) doneRead.Genesis[gc] = true;
var doneApp = boot(focusStore({
  read: doneRead, bookLast: { Genesis: Date.now() }, readingMode: "book", focusBook: "Genesis"
}));
var doneHtml = doneApp.html("heroSection");
ok("completed focus book celebrates and suggests the next book",
  doneHtml.indexOf("Genesis complete") !== -1 && doneHtml.indexOf("Exodus 1") !== -1 && doneHtml.indexOf('id="heroNextBook"') !== -1);
doneApp.click("heroNextBook");
eq("start next book switches focus", doneApp.state().focusBook, "Exodus");
ok("hero is now Exodus 1", doneApp.html("heroSection").indexOf('Exodus <span class="focus-num">1</span>') !== -1);

// The finish-by-date portion follows the same mode: one book in order, then
// the next, instead of one chapter per stream.
var pBook = boot(focusStore({
  read: allFalse(), readingMode: "book", focusBook: "Genesis", plan: { target: planTarget(300) }
}));
eq("single-book portion reads straight through the book", portionNames(pBook), "Genesis 1, Genesis 2, Genesis 3, Genesis 4");
ok("plan copy says it reads in order", pBook.html("planCard").indexOf("reading order") !== -1);
var genReadMap = allFalse();
SEED.books.forEach(function (b) { if (b.name === "Genesis") genReadMap[b.name] = new Array(b.chapters).fill(true); });
var pAfter = boot(focusStore({
  read: genReadMap, readingMode: "book", focusBook: "Genesis", plan: { target: planTarget(300) }
}));
eq("portion continues into the next book after finishing", portionNames(pAfter), "Exodus 1, Exodus 2, Exodus 3, Exodus 4");

// ---------- 8. cloud sync (mocked) ----------
// A minimal stand-in for the Supabase client: just enough auth + table
// chaining for syncNow / sendMagicLink / verifyEmailCode to run for real.
function makeSupabaseMock(cfg) {
  cfg = cfg || {};
  var calls = { signInWithOtp: [], verifyOtp: [], upsert: [], delete: 0, getSession: 0, auth: 0 };
  var authCb = null;
  var session = cfg.session === undefined ? null : cfg.session;
  var remoteRow = cfg.remoteRow || null;
  var pullError = cfg.pullError || null;
  var pushError = cfg.pushError || null;
  var deleteError = cfg.deleteError || null;
  var signInError = cfg.signInError || null;
  var verifyResult = cfg.verifyResult || { data: { session: session }, error: null };

  function builder() {
    var kind = "select";
    var q = {
      select: function () { return q; },
      delete: function () { kind = "delete"; calls.delete++; return q; },
      eq: function () { return q; },
      upsert: function (payload, opts) { calls.upsert.push({ payload: payload, opts: opts }); return Promise.resolve({ error: pushError }); },
      then: function (resolve) {
        if (kind === "delete") return resolve({ data: null, error: deleteError });
        resolve(pullError ? { data: null, error: pullError } : { data: remoteRow ? [remoteRow] : [], error: null });
      }
    };
    return q;
  }

  var client = {
    auth: {
      getSession: function () { calls.getSession++; return Promise.resolve({ data: { session: session }, error: null }); },
      onAuthStateChange: function (cb) { calls.auth++; authCb = cb; return { data: { subscription: { unsubscribe: function () {} } } }; },
      signInWithOtp: function (args) { calls.signInWithOtp.push(args); return Promise.resolve({ data: { user: null, session: null }, error: signInError }); },
      verifyOtp: function (args) { calls.verifyOtp.push(args); return Promise.resolve(verifyResult); },
      signOut: function () { session = null; return Promise.resolve({ error: null }); },
      _emit: function (event, s) { if (authCb) authCb(event, s || session); }
    },
    from: function () { return builder(); }
  };
  return { calls: calls, client: client, factory: function () { return client; } };
}

var TEST_SESSION = { user: { id: "user-1", email: "test@example.com" } };
var HOUR = 3600e3;

function cloudPayload(genesisRead, savedAt) {
  var read = {};
  SEED.books.forEach(function (b) { read[b.name] = new Array(b.chapters).fill(false); });
  if (genesisRead) read.Genesis[0] = true;
  return {
    read: read, history: [], days: {}, bookLast: {}, translation: "NKJV",
    plan: { target: null }, notes: {},
    notif: { enabled: false, time: "08:00", last: "" },
    savedAt: savedAt === undefined ? 1000 : savedAt
  };
}

function bootSync(store, cfg) {
  var mock = makeSupabaseMock(cfg);
  var app = boot(store, { supabase: { createClient: mock.factory } });
  return { app: app, mock: mock };
}

(async function () {
  section("cloud sync (mocked)");
  try {
    // A fresh, empty instance pulls the cloud copy even if its local clock
    // claims to be newer (the empty-instance guard).
    var remoteOld = { updated_at: new Date(Date.now() - HOUR).toISOString(), payload: cloudPayload(true, Date.now() - HOUR) };
    var fresh = bootSync(cloudPayload(false, Date.now() + 60000), { session: TEST_SESSION, remoteRow: remoteOld });
    await fresh.app.__bt.syncNow();
    ok("fresh instance pulls the cloud copy", fresh.app.state().read.Genesis[0] === true);
    eq("fresh instance pushes once after pulling", fresh.mock.calls.upsert.length, 1);

    // A newer remote row wins over older local progress.
    var remoteNew = { updated_at: new Date().toISOString(), payload: cloudPayload(true, Date.now()) };
    var newer = bootSync(cloudPayload(false, 1000), { session: TEST_SESSION, remoteRow: remoteNew });
    await newer.app.__bt.syncNow();
    ok("newer remote wins", newer.app.state().read.Genesis[0] === true);

    // Newer local progress is kept and pushed.
    var remoteOlder = { updated_at: new Date(Date.now() - HOUR).toISOString(), payload: cloudPayload(false, Date.now() - HOUR) };
    var local = bootSync(cloudPayload(true, Date.now() + 60000), { session: TEST_SESSION, remoteRow: remoteOlder });
    await local.app.__bt.syncNow();
    ok("newer local progress is kept", local.app.state().read.Genesis[0] === true);
    eq("push carries the local edit", local.mock.calls.upsert[0].payload.payload.read.Genesis[0], true);

    // Pull failures surface and are recorded.
    var broken = bootSync(cloudPayload(false), { session: TEST_SESSION, pullError: { message: "boom" } });
    var pullErr = null;
    try { await broken.app.__bt.syncNow(); } catch (e) { pullErr = e; }
    ok("pull failure is thrown", !!pullErr && /sync pull failed/.test(pullErr.message));
    ok("pull failure is recorded", /sync pull failed/.test(broken.app.__bt.kvGet("lastError", "")));

    // Sign-in validation + redirect target.
    var auth = bootSync(null, {});
    var badEmail = null;
    try { await auth.app.__bt.sendMagicLink("nope"); } catch (e) { badEmail = e; }
    ok("invalid email is rejected", !!badEmail && /does not look valid/.test(badEmail.message));
    await auth.app.__bt.sendMagicLink("  Foo@Example.COM ");
    eq("email is normalized", auth.mock.calls.signInWithOtp[0].email, "foo@example.com");
    eq("redirect targets the app directory", auth.mock.calls.signInWithOtp[0].options.emailRedirectTo, "https://example.test/");

    // Code verification maps to verifyOtp({ type: "email" }).
    var verifier = bootSync(null, { verifyResult: { data: { session: TEST_SESSION }, error: null } });
    var shortCode = null;
    try { await verifier.app.__bt.verifyEmailCode("a@b.co", "123"); } catch (e) { shortCode = e; }
    ok("too-short code is rejected client-side", !!shortCode && /6/.test(shortCode.message));
    ok("valid code verifies", (await verifier.app.__bt.verifyEmailCode("a@b.co", "123456")) === true);
    eq("verifyOtp type is email", verifier.mock.calls.verifyOtp[0].type, "email");
    eq("verifyOtp receives the code", verifier.mock.calls.verifyOtp[0].token, "123456");

    // Expired/invalid codes explain the fix.
    var expired = bootSync(null, { verifyResult: { data: null, error: { message: "Token has expired or is invalid" } } });
    var expiredErr = null;
    try { await expired.app.__bt.verifyEmailCode("a@b.co", "123456"); } catch (e) { expiredErr = e; }
    ok("expired code explains the fix", !!expiredErr && /Request a fresh code/.test(expiredErr.message));

    // The auth-state listener is wired up.
    ok("auth state changes are observed", verifier.mock.calls.auth >= 1);
  } catch (e) {
    failures++;
    console.log("  \u2717 cloud sync tests crashed \u2014 " + (e && e.message ? e.message : e));
  }

  // ---------- share summary ----------
  section("share summary");
  var shareFresh = boot(null);
  eq("fresh install shares the getting-started line",
     shareFresh.__bt.shareSummary(),
     "I'm reading through the Bible with Bible Tracker \u2014 1,189 chapters to go.");

  var shareRead = {};
  SEED.books.forEach(function (b) {
    shareRead[b.name] = [];
    for (var ci = 1; ci <= b.chapters; ci++) shareRead[b.name].push(b.name === "Genesis");
  });
  var shareDays = {};
  shareDays[localDayKey(Date.now())] = 3;
  shareDays[localDayKey(Date.now() - 864e5)] = 3;
  var shared = boot({ read: shareRead, history: [], days: shareDays, bookLast: {}, translation: "NKJV",
     plan: { target: null }, notes: {}, notif: { enabled: false, time: "08:00", last: "" }, savedAt: Date.now() });
  eq("share text reports chapters, books and the streak",
     shared.__bt.shareSummary(),
     "My Bible reading: 50 of 1,189 chapters (4.2%), 1 book finished, 2-day streak.");
  ok("share button has a live region for the copy fallback",
     read("index.html").indexOf('id="shareBtn"') !== -1 && read("index.html").indexOf('id="shareNote"') !== -1);

  // ---------- summary ----------
  console.log("\n" + (failures ? "\u2717 " + failures + " of " + checks + " checks failed" : "\u2713 all " + checks + " checks passed"));
  process.exit(failures ? 1 : 0);
})();
