/* Bible Tracker — zero-dependency app. State persists in localStorage. */
(function () {
  "use strict";

  var SEED = window.BIBLE_SEED;
  if (!SEED) {
    document.body.innerHTML = "<p style='padding:40px'>Missing seed.js — run <code>python3 scripts/extract.py</code> first.</p>";
    return;
  }

  var STORE_KEY = "bible-tracker-v1";
  var APP_VERSION = "1.1.18";
  var SYNC_CONFIG = {
    url: "https://yzvgkyljkcksbjufneuh.supabase.co",
    key: "sb_publishable_FUpaVGdWuIw-5_eoJeaccw_BOYk8lrk",
    table: "sync_rows",
    domain: "state",
    externalId: "default",
    storageKey: "bible-tracker-sync-auth"
  };
  var SYNC_KV_PREFIX = "bt-sync-";

  // Bible.com book codes — same mapping as the original spreadsheet formula:
  // first 3 letters (spaces removed, uppercased), with these exceptions.
  var CODE_EXCEPTIONS = {
    "Ezekiel": "EZK", "Joel": "JOL", "Song of Solomon": "SNG", "Nahum": "NAM",
    "Mark": "MRK", "John": "JHN", "Philippians": "PHP", "Philemon": "PHM",
    "James": "JAS", "1 John": "1JN", "2 John": "2JN", "3 John": "3JN"
  };
  function bibleCode(name) {
    if (CODE_EXCEPTIONS[name]) return CODE_EXCEPTIONS[name];
    return name.replace(/ /g, "").slice(0, 3).toUpperCase();
  }

  // ---------- State ----------
  // Every install starts empty: seed.js only carries structure (book list +
  // chapter counts), never reading progress. Reads are whatever you log here.
  function chapterCount(b) {
    if (typeof b.chapters === "number") return b.chapters;
    return b.chapters ? b.chapters.length : 0;
  }
  function emptyRead() {
    var read = {};
    SEED.books.forEach(function (b) {
      var arr = [];
      for (var i = 0, n = chapterCount(b); i < n; i++) arr.push(false);
      read[b.name] = arr;
    });
    return read;
  }
  // The event log is only the "recently read" list, so it stays capped. All the
  // long-range stats (streak, best streak, heatmap, pace) read `days` / `bookLast`
  // instead, which never get trimmed — otherwise a 1,189-chapter tracker would
  // silently lose its history once you logged more than the cap.
  var HISTORY_CAP = 500;
  var DAY_KEY_RE = /^\d{4}-\d{1,2}-\d{1,2}$/;

  function defaultState() {
    return {
      read: emptyRead(),
      history: [],
      days: {},       // "y-m-d" -> chapters marked that day, kept forever
      bookLast: {},   // book name -> when its most recent chapter was marked
      translation: SEED.defaultTranslationAbbr,
      plan: { target: null },
      readingMode: "streams", // "streams" = OT / NT / Wisdom picks; "book" = single-book focus
      focusBook: null,        // pinned book in single-book mode (null = pick automatically)
      notes: {},
      notif: { enabled: false, time: "08:00", last: "" },
      lastExport: 0,
      savedAt: 0
    };
  }
  // Storage health: catches private windows / blocked storage instead of failing silently.
  var storeOK = true;
  (function () {
    try {
      localStorage.setItem("__bt_probe", "1");
      if (localStorage.getItem("__bt_probe") !== "1") storeOK = false;
      localStorage.removeItem("__bt_probe");
    } catch (e) { storeOK = false; }
  })();
  function validTranslation(ab) {
    for (var i = 0; i < SEED.translations.length; i++) {
      if (SEED.translations[i].abbr === ab) return true;
    }
    return false;
  }
  function validDayCounts(obj, out) {
    if (!obj || typeof obj !== "object") return out;
    Object.keys(obj).forEach(function (k) {
      var v = Math.floor(+obj[k]);
      if (DAY_KEY_RE.test(k) && v > 0 && v <= 1189) out[k] = v;
    });
    return out;
  }
  function validLastReads(obj) {
    var out = {};
    if (!obj || typeof obj !== "object") return out;
    var known = {};
    SEED.books.forEach(function (b) { known[b.name] = true; });
    Object.keys(obj).forEach(function (k) {
      if (!known[k]) return; // ignore book names this seed doesn't have
      if (+obj[k] > 0) out[k] = +obj[k];
    });
    return out;
  }
  function cleanHistory(arr) {
    if (!Array.isArray(arr)) return [];
    return arr.filter(function (h) {
      return h && typeof h.b === "string" && +h.c > 0 && +h.ts > 0;
    }).map(function (h) {
      return { b: h.b, c: Math.floor(+h.c), ts: +h.ts, on: !!h.on };
    });
  }
  // Older saves only had the event log. Rebuild the permanent tallies from it
  // before that log gets trimmed, so stats never lose data.
  function talliesFromHistory(hist) {
    var t = { days: {}, bookLast: {} };
    hist.forEach(function (h) {
      if (!h.on) return;
      var k = dayKey(h.ts);
      t.days[k] = (t.days[k] || 0) + 1;
      if (!t.bookLast[h.b] || h.ts > t.bookLast[h.b]) t.bookLast[h.b] = h.ts;
    });
    return t;
  }
  function loadState() {
    try {
      var raw = localStorage.getItem(STORE_KEY);
      if (!raw) return defaultState();
      var s = JSON.parse(raw);
      var st = defaultState();
      if (s.read) {
        Object.keys(st.read).forEach(function (name) {
          if (Array.isArray(s.read[name]) && s.read[name].length === st.read[name].length) {
            st.read[name] = s.read[name].map(Boolean);
          }
        });
      }
      var hist = cleanHistory(s.history);
      if (hist.length) st.history = hist.slice(0, HISTORY_CAP);
      if (s.days) validDayCounts(s.days, st.days);
      if (s.bookLast) st.bookLast = validLastReads(s.bookLast);
      if (!s.days || !s.bookLast) {
        var derived = talliesFromHistory(hist); // pre-tally save: rebuild from the log
        if (!s.days) st.days = derived.days;
        if (!s.bookLast) st.bookLast = derived.bookLast;
      }
      if (+s.lastExport) st.lastExport = +s.lastExport;
      if (typeof s.translation === "string" && validTranslation(s.translation)) st.translation = s.translation;
      if (s.plan && (s.plan.target === null || typeof s.plan.target === "string")) {
        st.plan = { target: s.plan.target || null };
      }
      if (s.notes && typeof s.notes === "object") {
        Object.keys(s.notes).forEach(function (k) {
          var n = s.notes[k];
          if (n && typeof n.t === "string") st.notes[k] = { t: n.t.slice(0, 2000), s: !!n.s, u: +n.u || 0 };
        });
      }
      if (s.notif && typeof s.notif === "object") {
        if (typeof s.notif.time === "string" && /^\d\d:\d\d/.test(s.notif.time)) st.notif.time = s.notif.time;
        if (typeof s.notif.last === "string") st.notif.last = s.notif.last;
        st.notif.enabled = !!s.notif.enabled;
      }
      if (+s.savedAt) st.savedAt = +s.savedAt;
      if (s.readingMode === "book" || s.readingMode === "streams") st.readingMode = s.readingMode;
      if (typeof s.focusBook === "string" && bookByName(s.focusBook)) st.focusBook = s.focusBook;
      return st;
    } catch (e) { return defaultState(); }
  }
  var state = loadState();
  function save() {
    state.savedAt = Date.now();
    try {
      localStorage.setItem(STORE_KEY, JSON.stringify(state));
    } catch (e) {
      storeOK = false;
      renderStoreBanner();
    }
    scheduleAutoSync();
  }
  function kvGet(k, fallback) {
    try { var v = localStorage.getItem(SYNC_KV_PREFIX + k); return v === null ? fallback : JSON.parse(v); } catch (e) { return fallback; }
  }
  function kvSet(k, v) {
    try { localStorage.setItem(SYNC_KV_PREFIX + k, JSON.stringify(v)); } catch (e) {}
  }
  function supabaseClient() {
    if (window.__btSupabase) return window.__btSupabase;
    var factory = window.supabase && window.supabase.createClient;
    if (typeof factory !== "function") throw new Error("Supabase library not loaded — reload the page");
    var c = factory(SYNC_CONFIG.url, SYNC_CONFIG.key, {
      auth: { autoRefreshToken: true, persistSession: true, detectSessionInUrl: true, storageKey: SYNC_CONFIG.storageKey }
    });
    // Magic-link sign-in is detected asynchronously while the client boots, so
    // a one-shot getSession() can land before it. Re-render whenever auth
    // state changes so the UI reflects a link just clicked.
    try {
      c.auth.onAuthStateChange(function (event) {
        if (event === "SIGNED_IN" || event === "SIGNED_OUT" || event === "TOKEN_REFRESHED" || event === "USER_UPDATED") {
          renderSyncStatus();
          if (event === "SIGNED_IN" && kvGet("enabled", false)) scheduleAutoSync();
        }
      });
    } catch (e) {}
    window.__btSupabase = c;
    return c;
  }
  // Supabase leaves error details in the URL hash when a magic link is bad
  // (expired, already used, wrong redirect). Surface them instead of silently
  // rendering "Not signed in".
  function authUrlError() {
    try {
      var hash = String(window.location.hash || "").replace(/^#/, "");
      if (!hash) return null;
      var params = {};
      hash.split("&").forEach(function (pair) {
        var i = pair.indexOf("=");
        if (i === -1) return;
        params[decodeURIComponent(pair.slice(0, i))] = decodeURIComponent(pair.slice(i + 1).replace(/\+/g, " "));
      });
      if (params.error_description) return params.error_description;
      if (params.error) return params.error + (params.error_code ? " (" + params.error_code + ")" : "");
    } catch (e) {}
    return null;
  }
  // Newer, scanner-proof magic links put a one-time token hash in the query
  // string (?token_hash=...&type=email) instead of routing through Supabase's
  // /verify endpoint. We exchange it here in JS, so email link scanners that
  // fetch the URL do not consume the token before the user clicks.
  function handleEmailTokenHash() {
    try {
      if (!window.location || typeof window.URLSearchParams !== "function") return Promise.resolve(null);
      var params = new window.URLSearchParams(window.location.search || "");
      var tokenHash = params.get("token_hash");
      var type = params.get("type");
      if (!tokenHash || !type) return Promise.resolve(null);
      var strip = function () {
        try {
          var rest = String(window.location.search || "").replace(/^\?/, "").split("&").filter(function (pair) {
            return pair && pair.indexOf("token_hash=") !== 0 && pair.indexOf("type=") !== 0;
          }).join("&");
          history.replaceState(history.state, "", window.location.pathname + (rest ? "?" + rest : "") + window.location.hash);
        } catch (e) {}
      };
      return supabaseClient().auth.verifyOtp({ token_hash: tokenHash, type: type }).then(function (r) {
        strip();
        if (r && r.error) throw r.error;
        return (r && r.data && r.data.session) || null;
      }, function (err) {
        strip();
        throw err;
      });
    } catch (e) {
      return Promise.reject(e);
    }
  }
  function getSession() {
    try { return supabaseClient().auth.getSession().then(function (r) { return (r && r.data && r.data.session) || null; }); }
    catch (e) { return Promise.resolve(null); }
  }
  var autoSyncTimer = null;
  function scheduleAutoSync() {
    if (autoSyncTimer) clearTimeout(autoSyncTimer);
    autoSyncTimer = setTimeout(function () { autoSyncTimer = null; autoSyncIfEligible(); }, 2500);
  }
  function autoSyncIfEligible() {
    try {
      if (typeof navigator !== "undefined" && navigator.onLine === false) return;
      if (!kvGet("enabled", false)) return;
      getSession().then(function (session) {
        if (!session) return;
        syncNow().catch(function (err) { console.warn("auto sync failed", err); });
      }).catch(function () {});
    } catch (e) {}
  }
  function loadStateFromObject(obj) {
    // Reuse loadState logic by stringifying into localStorage? Simpler: parse manually.
    var st = defaultState();
    if (!obj || typeof obj !== "object") return st;
    if (obj.read) {
      Object.keys(st.read).forEach(function (name) {
        if (Array.isArray(obj.read[name]) && obj.read[name].length === st.read[name].length) {
          st.read[name] = obj.read[name].map(Boolean);
        }
      });
    }
    var hist = cleanHistory(obj.history);
    if (hist.length) st.history = hist.slice(0, HISTORY_CAP);
    if (obj.days) validDayCounts(obj.days, st.days);
    if (obj.bookLast) st.bookLast = validLastReads(obj.bookLast);
    if ((!obj.days || !obj.bookLast) && hist.length) {
      var derived = talliesFromHistory(hist);
      if (!obj.days) st.days = derived.days;
      if (!obj.bookLast) st.bookLast = derived.bookLast;
    }
    if (typeof obj.translation === "string" && validTranslation(obj.translation)) st.translation = obj.translation;
    if (obj.plan && (obj.plan.target === null || typeof obj.plan.target === "string")) st.plan = { target: obj.plan.target || null };
    if (obj.notes && typeof obj.notes === "object") {
      Object.keys(obj.notes).forEach(function (k) {
        var n = obj.notes[k];
        if (n && typeof n.t === "string") st.notes[k] = { t: n.t.slice(0, 2000), s: !!n.s, u: +n.u || 0 };
      });
    }
    if (obj.notif && typeof obj.notif === "object") {
      if (typeof obj.notif.time === "string" && /^\d\d:\d\d/.test(obj.notif.time)) st.notif.time = obj.notif.time;
      st.notif.enabled = !!obj.notif.enabled;
      if (typeof obj.notif.last === "string") st.notif.last = obj.notif.last;
    }
    if (+obj.savedAt) st.savedAt = +obj.savedAt;
    if (!st.savedAt) st.savedAt = Date.now();
    if (obj.readingMode === "book" || obj.readingMode === "streams") st.readingMode = obj.readingMode;
    if (typeof obj.focusBook === "string" && bookByName(obj.focusBook)) st.focusBook = obj.focusBook;
    return st;
  }
  // True once this device has logged anything. A brand-new install (Safari
  // web app, new phone) starts empty; syncing must pull the cloud copy rather
  // than push that emptiness over it, even if it was opened later.
  function localHasProgress() {
    try {
      if ((state.history && state.history.length) || (state.days && Object.keys(state.days).length) || (state.notes && Object.keys(state.notes).length)) return true;
      var names = Object.keys(state.read || {});
      for (var i = 0; i < names.length; i++) {
        var arr = state.read[names[i]];
        if (arr && arr.some(Boolean)) return true;
      }
    } catch (e) {}
    return false;
  }
  async function syncNow() {
    try {
      var session = await getSession();
      if (!session) throw new Error("Sign in first.");
    var userId = session.user.id;
    // Pull remote first to avoid clobbering newer data.
    var pullRes = await supabaseClient().from(SYNC_CONFIG.table).select("*")
      .eq("domain", SYNC_CONFIG.domain).eq("external_id", SYNC_CONFIG.externalId);
    if (pullRes.error) throw new Error("sync pull failed: " + pullRes.error.message);
    var rows = pullRes.data || [];
    var row = rows.length ? rows[0] : null;
    if (row && row.updated_at) {
      var remoteMs = Date.parse(row.updated_at);
      var localMs = state.savedAt || 0;
      if (Number.isFinite(remoteMs) && (remoteMs > localMs || !localHasProgress())) {
        state = loadStateFromObject(row.payload);
        try { localStorage.setItem(STORE_KEY, JSON.stringify(state)); } catch (e) {}
        render();
      }
    }
    // Push local state.
    var updatedAt = new Date(state.savedAt || Date.now()).toISOString();
    var up = await supabaseClient().from(SYNC_CONFIG.table).upsert({
      user_id: userId,
      domain: SYNC_CONFIG.domain,
      external_id: SYNC_CONFIG.externalId,
      payload: state,
      updated_at: updatedAt,
      deleted_at: null
    }, { onConflict: "user_id,domain,external_id" });
    if (up.error) throw new Error("sync push failed: " + up.error.message);
    kvSet("lastSyncAt", new Date().toISOString());
    kvSet("lastError", null);
    kvSet("enabled", true);
    renderSyncStatus();
    return { ok: true };
    } catch (err) {
      var msg = err && err.message ? err.message : String(err);
      kvSet("lastError", msg);
      renderSyncStatus();
      throw err;
    }
  }
  async function sendMagicLink(email) {
    var clean = String(email || "").trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(clean)) throw new Error("That email does not look valid.");
    // Always land back on the app directory, not a filename: Supabase only
    // accepts redirect URLs that match the allowlist exactly. Visiting
    // /bible-tracker/index.html must still produce /bible-tracker/ so the
    // magic link is accepted.
    var redirectTo = window.location.origin + window.location.pathname.replace(/[^/]*$/, "");
    var r = await supabaseClient().auth.signInWithOtp({ email: clean, options: { emailRedirectTo: redirectTo } });
    if (r.error) throw new Error(r.error.message);
    return clean;
  }
  // Verify the sign-in code from the same email. Unlike the link, this runs in
  // whichever context the app is installed in (Safari tab, Dock web app,
  // iPhone home-screen app), which each have their own storage.
  async function verifyEmailCode(email, code) {
    var clean = String(email || "").trim().toLowerCase();
    var token = String(code || "").replace(/\D/g, "");
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(clean)) throw new Error("Enter the email you requested the code for.");
    // OTP length is a Supabase setting (6–10 digits), not always 6. Accept a
    // range and let the server be the authority.
    if (!/^\d{6,10}$/.test(token)) throw new Error("Enter the code from the email (6–10 digits).");
    var r = await supabaseClient().auth.verifyOtp({ email: clean, token: token, type: "email" });
    if (r.error) {
      var msg = r.error.message || "Could not verify that code.";
      if (/expired|invalid/i.test(msg)) {
        throw new Error(msg.replace(/\.$/, "") + ". Request a fresh code and use only the code in the newest email — don't click its link, as that can consume the code.");
      }
      throw new Error(msg);
    }
    kvSet("lastError", null);
    return true;
  }
  async function signOutSync() {
    var r = await supabaseClient().auth.signOut();
    if (r.error) throw new Error(r.error.message);
  }
  async function resetCloudToLocal() {
    var session = await getSession();
    if (!session) throw new Error("Sign in first.");
    var del = await supabaseClient().from(SYNC_CONFIG.table).delete()
      .eq("domain", SYNC_CONFIG.domain).eq("external_id", SYNC_CONFIG.externalId);
    if (del.error) throw new Error(del.error.message);
    kvSet("lastPushAt", null);
    await syncNow();
  }
  function renderSyncStatus() {
    var el = document.getElementById("syncStatus");
    var detail = document.getElementById("syncDetail");
    if (!el) return;
    getSession().then(function (session) {
      var signedIn = !!session;
      el.textContent = signedIn
        ? "Signed in as " + (session.user.email || session.user.id)
        : "Not signed in.";
      if (el.classList && el.classList.toggle) el.classList.toggle("signed-in", signedIn);
      // Signed in: hide the email/magic-link controls. Signed out: hide the
      // sync/sign-out actions that would only fail.
      var signinRow = document.getElementById("syncSigninRow");
      if (signinRow) signinRow.hidden = signedIn;
      var actionsRow = document.getElementById("syncActionsRow");
      if (actionsRow) actionsRow.hidden = !signedIn;
      var autoRow = document.getElementById("syncAutoRow");
      if (autoRow) autoRow.hidden = !signedIn;
      var resetBtn = document.getElementById("syncResetCloud");
      if (resetBtn) resetBtn.hidden = !signedIn;
      var intro = document.getElementById("syncIntro");
      if (intro) intro.textContent = signedIn
        ? "Progress syncs across your devices while you're signed in. It still saves locally and works offline."
        : "Sign in to sync progress across devices. We'll email you a sign-in code — it works here, even in the installed app.";
      var lastSyncAt = kvGet("lastSyncAt", null);
      var lastError = kvGet("lastError", null);
      // A successful sign-in should not keep showing an old magic-link failure.
      if (signedIn && lastError && String(lastError).indexOf("Magic link failed") === 0) {
        lastError = null;
        kvSet("lastError", null);
      }
      var auto = kvGet("enabled", false);
      var autoBox = document.getElementById("syncAuto");
      if (autoBox) autoBox.checked = !!auto;
      if (detail) {
        var parts = [];
        if (lastSyncAt) parts.push("Last sync " + relTime(Date.parse(lastSyncAt)));
        if (lastError) parts.push("Error: " + lastError);
        if (!parts.length && signedIn) parts.push("No sync yet.");
        detail.textContent = parts.join(" · ");
      }
    }).catch(function () {});
  }
  function renderVersionStatus() {
    var el = document.getElementById("versionStatus");
    if (!el) return;
    var text = "Version " + APP_VERSION;
    if ("serviceWorker" in navigator) {
      navigator.serviceWorker.getRegistration().then(function (reg) {
        if (!reg) { if (el) el.textContent = text + " · service worker not registered"; return; }
        if (reg.waiting) {
          el.innerHTML = text + " · <strong>a new version is ready</strong> — " +
            '<button class="btn primary small" id="versionReload">Reload</button>';
          var btn = document.getElementById("versionReload");
          if (btn) btn.addEventListener("click", function () { location.reload(); });
        } else {
          el.textContent = text + " · up to date";
        }
      }).catch(function () { el.textContent = text; });
    } else {
      el.textContent = text;
    }
  }
  function noteKey(book, ch) { return book + "|" + ch; }

  function translation() {
    var found = null;
    SEED.translations.forEach(function (t) { if (t.abbr === state.translation) found = t; });
    if (!found) {
      SEED.translations.forEach(function (t) { if (t.abbr === SEED.defaultTranslationAbbr) found = t; });
    }
    return found || SEED.translations[0];
  }
  function chapterUrl(book, ch) {
    var tr = translation();
    return "https://www.bible.com/bible/" + tr.id + "/" + bibleCode(book) + "." + ch + "." + tr.abbr;
  }

  // ---------- Derived data ----------
  function bookStats(name) {
    var arr = state.read[name];
    var total = arr.length;
    var readCount = 0, firstUnread = -1;
    for (var i = 0; i < total; i++) {
      if (arr[i]) readCount++;
      else if (firstUnread === -1) firstUnread = i + 1;
    }
    return { total: total, read: readCount, pct: total ? readCount / total : 0, next: firstUnread };
  }
  function totals(testament) {
    var read = 0, total = 0;
    SEED.books.forEach(function (b) {
      if (testament && b.testament !== testament) return;
      var s = bookStats(b.name);
      read += s.read; total += s.total;
    });
    return { read: read, total: total, pct: total ? read / total : 0 };
  }

  // ---------- Share ----------
  // A short, honest progress line for the phone share sheet (or the clipboard
  // on desktop). Built from the same derived tallies the dashboard shows:
  // counts only, never notes or anything else private.
  function shareSummary() {
    var t = totals();
    if (!t.read) {
      return "I'm reading through the Bible with Bible Tracker — " + t.total.toLocaleString() + " chapters to go.";
    }
    var done = SEED.books.filter(function (b) { return bookStats(b.name).pct === 1; }).length;
    var bits = [t.read.toLocaleString() + " of " + t.total.toLocaleString() + " chapters (" + fmtPct(t.pct) + ")"];
    if (done > 0) bits.push(done + (done === 1 ? " book" : " books") + " finished");
    var st = streak();
    if (st > 0) bits.push(st + "-day streak");
    return "My Bible reading: " + bits.join(", ") + ".";
  }

  function shareProgress() {
    var text = shareSummary();
    var url = "https://changelinglabs.com/bible-tracker/";
    var note = $("shareNote");
    function say(msg) { if (note) note.textContent = msg; }
    var nav = (typeof navigator !== "undefined" && navigator) ? navigator : null;
    if (nav && typeof nav.share === "function") {
      try {
        nav.share({ title: "Bible Tracker", text: text, url: url }).then(function () { say(""); }, function () {});
        return;
      } catch (e) {}
    }
    if (nav && nav.clipboard && typeof nav.clipboard.writeText === "function") {
      nav.clipboard.writeText(text + " " + url).then(function () { say("Copied to clipboard ✓"); }, function () {
        if (typeof window !== "undefined" && window.prompt) window.prompt("Copy your progress:", text + " " + url);
      });
      return;
    }
    if (typeof window !== "undefined" && window.prompt) window.prompt("Copy your progress:", text + " " + url);
  }

  function inProgressBooks() {
    return SEED.books.filter(function (b) {
      var s = bookStats(b.name);
      return s.pct > 0 && s.pct < 1;
    }).sort(function (a, b) {
      // Most recently worked on first, then whichever is furthest along.
      var la = state.bookLast[a.name] || 0, lb = state.bookLast[b.name] || 0;
      if (la !== lb) return lb - la;
      return bookStats(b.name).pct - bookStats(a.name).pct;
    });
  }
  // The three daily streams, in display order. Each owns a mutually exclusive
  // pool: the wisdom books are not part of the Old Testament stream, so no
  // chapter is ever offered by two streams at once.
  function streamPools() {
    var ot = [], nt = [];
    SEED.books.forEach(function (b) {
      if (b.testament !== "Old Testament") nt.push(b.name);
      else if (WISDOM_BOOKS.indexOf(b.name) === -1) ot.push(b.name);
    });
    return [
      { name: "Old Testament", sub: "Law, history, prophets", pool: ot },
      { name: "New Testament", sub: "Gospels, letters, Revelation", pool: nt },
      { name: "Psalms & Wisdom", sub: "Job · Psalms · Proverbs · Ecclesiastes · Song", pool: WISDOM_BOOKS }
    ];
  }
  // Unread chapters of one stream's pool, in that stream's reading order.
  function streamQueue(pool) {
    var out = [];
    pool.forEach(function (name) {
      var arr = state.read[name];
      if (!arr) return;
      for (var i = 0; i < arr.length; i++) {
        if (!arr[i]) out.push({ book: name, chapter: i + 1 });
      }
    });
    return out;
  }
  // Today's portion: one chapter at a time from each open stream in turn,
  // cycling until the day's quota is filled. An exhausted stream drops out
  // and the remaining streams take the spare slots.
  function streamPortion(perDay) {
    var queues = streamPools().map(function (s) { return streamQueue(s.pool); });
    var taken = queues.map(function () { return 0; });
    var out = [], added = true;
    while (out.length < perDay && added) {
      added = false;
      for (var i = 0; i < queues.length && out.length < perDay; i++) {
        if (taken[i] < queues[i].length) { out.push(queues[i][taken[i]++]); added = true; }
      }
    }
    return out;
  }
  function firstUnreadIn(bookNames) {
    for (var i = 0; i < bookNames.length; i++) {
      var arr = state.read[bookNames[i]];
      if (!arr) continue;
      for (var c = 0; c < arr.length; c++) {
        if (!arr[c]) return { book: bookNames[i], chapter: c + 1 };
      }
    }
    return null;
  }
  // ---------- Single-book focus helpers ----------
  function readingMode() { return state.readingMode === "book" ? "book" : "streams"; }
  function bookByName(name) {
    for (var i = 0; i < SEED.books.length; i++) {
      if (SEED.books[i].name === name) return SEED.books[i];
    }
    return null;
  }
  function bookKind(b) {
    return esc(b.testament) + " · " + esc(genreKey(b));
  }
  // First book with chapters left, scanning canonically from just after
  // `afterName` (wrapping round). Null once everything is read.
  function nextUnreadBook(afterName) {
    var n = SEED.books.length, start = 0;
    if (afterName) {
      for (var i = 0; i < n; i++) {
        if (SEED.books[i].name === afterName) { start = i + 1; break; }
      }
    }
    for (var k = 0; k < n; k++) {
      var b = SEED.books[(start + k) % n];
      if (bookStats(b.name).next !== -1) return b;
    }
    return null;
  }
  // Auto-pick the book you're actually reading through: the in-progress book
  // with the most chapters read, latest-read breaking ties. A single chapter
  // looked up elsewhere (church, a quick search) loses to real progress.
  function autoFocusBook() {
    var cands = inProgressBooks();
    if (!cands.length) return nextUnreadBook(null);
    var best = cands[0], bestStats = bookStats(best.name);
    for (var i = 1; i < cands.length; i++) {
      var s = bookStats(cands[i].name);
      if (s.read > bestStats.read ||
          (s.read === bestStats.read && (state.bookLast[cands[i].name] || 0) > (state.bookLast[best.name] || 0))) {
        best = cands[i]; bestStats = s;
      }
    }
    return best;
  }
  // What single-book mode should feature: {book} while there's a book to read,
  // or {finished} when the pinned focus book has just been completed.
  function focusState() {
    if (state.focusBook) {
      var b = bookByName(state.focusBook);
      if (b) {
        if (bookStats(b.name).next !== -1) return { book: b, finished: null };
        return { book: null, finished: b };
      }
    }
    return { book: autoFocusBook(), finished: null };
  }
  // Unread chapters from `startName` onward in canonical order — the reading
  // order for a single-book plan: finish this book, then the next.
  function bookQueueFrom(startName) {
    var out = [], started = false;
    for (var i = 0; i < SEED.books.length; i++) {
      var name = SEED.books[i].name;
      if (!started) {
        if (name === startName) started = true;
        else continue;
      }
      var arr = state.read[name];
      if (!arr) continue;
      for (var c = 0; c < arr.length; c++) {
        if (!arr[c]) out.push({ book: name, chapter: c + 1 });
      }
    }
    return out;
  }
  function bookPortion(perDay) {
    var fs = focusState();
    var start = fs.book;
    if (!start && fs.finished) start = nextUnreadBook(fs.finished.name);
    if (!start) start = nextUnreadBook(null);
    if (!start) return [];
    return bookQueueFrom(start.name).slice(0, perDay);
  }
  // Other in-progress books offered as "switch focus" chips underneath the
  // single-book hero — the easy way back after a look-up elsewhere.
  function focusChipBooks(activeName) {
    return inProgressBooks().filter(function (b) { return b.name !== activeName; }).slice(0, 4);
  }
  function focusChipId(name) { return "focusChip" + String(name).replace(/[^A-Za-z0-9]/g, ""); }
  function focusChipsHtml(activeName) {
    var list = focusChipBooks(activeName);
    if (!list.length) return "";
    var chips = list.map(function (b) {
      var s = bookStats(b.name);
      var when = state.bookLast[b.name];
      return '<button class="resume-chip" id="' + focusChipId(b.name) + '" data-focus-book="' + esc(b.name) + '"' +
        ' title="Switch focus to ' + esc(b.name) + " at chapter " + s.next + '">' +
        esc(b.name) + " " + s.next + " <small>· " + s.read + "/" + s.total +
        (when ? " · " + relTime(when) : "") + "</small></button>";
    }).join("");
    return '<div class="resume-block focus-switch"><div class="resume-label">Also in progress <span>switch focus</span></div>' +
      '<div class="resume-row">' + chips + "</div></div>";
  }
  function wireFocusChips(activeName) {
    focusChipBooks(activeName).forEach(function (b) {
      var chip = $(focusChipId(b.name));
      if (!chip) return;
      chip.addEventListener("click", function () {
        state.focusBook = b.name;
        save();
        render();
      });
    });
  }
  var WISDOM_BOOKS = ["Job", "Psalms", "Proverbs", "Ecclesiastes", "Song of Solomon"];
  var GENRE_ORDER = ["Pentateuch", "History", "Poetry", "Major", "Minor", "Gospels",
    "Early Church History", "Pauline Letters", "Prison", "Pastoral", "General Letters", "Prophecy"];
  function genreKey(b) { return b.subCategory || b.category || b.classification || "Other"; }
  function genreGroups() {
    var map = {};
    SEED.books.forEach(function (b) {
      var k = genreKey(b);
      if (!map[k]) map[k] = { read: 0, total: 0 };
      var s = bookStats(b.name);
      map[k].read += s.read;
      map[k].total += s.total;
    });
    var keys = GENRE_ORDER.filter(function (k) { return !!map[k]; });
    Object.keys(map).forEach(function (k) { if (keys.indexOf(k) === -1) keys.push(k); });
    return keys.map(function (k) {
      return { name: k, read: map[k].read, total: map[k].total, pct: map[k].total ? map[k].read / map[k].total : 0 };
    });
  }
  function planInfo() {
    var all = totals(null);
    var remaining = all.total - all.read;
    var t = state.plan.target;
    if (!t) return { set: false, remaining: remaining };
    var target = new Date(t + "T00:00:00").getTime();
    if (isNaN(target)) return { set: false, remaining: remaining };
    // Calendar-day difference (UTC noon basis) so DST changes can't skew it.
    var now = new Date();
    var tp = new Date(target);
    var daysLeft = Math.round(
      (Date.UTC(tp.getFullYear(), tp.getMonth(), tp.getDate()) -
       Date.UTC(now.getFullYear(), now.getMonth(), now.getDate())) / 864e5);
    return {
      set: true, target: t, remaining: remaining, daysLeft: daysLeft,
      perDay: daysLeft > 0 && remaining > 0 ? Math.ceil(remaining / daysLeft) : 0,
      done: remaining === 0
    };
  }
  function bookNoteCount(name) {
    var n = 0, pre = name + "|";
    Object.keys(state.notes).forEach(function (k) { if (k.indexOf(pre) === 0) n++; });
    return n;
  }
  // One point per calendar day from the first reading day through today, with the
  // running total carried over days off. A cumulative total is a step curve —
  // flat between reading days, jumping on them. (Connecting only the reading
  // days with straight lines drew a gentle climb across gaps, as if you'd read a
  // little every day.)
  function cumulativeSeries() {
    var keys = Object.keys(state.days).filter(function (k) { return state.days[k] > 0; });
    if (!keys.length) return { days: [], readingDays: 0, total: 0 };
    keys.sort(function (a, b) { return dayTs(a) - dayTs(b); });
    var d = new Date(dayTs(keys[0]));
    d.setHours(12, 0, 0, 0);
    var today = new Date();
    today.setHours(12, 0, 0, 0);
    var pts = [], n = 0, readingDays = 0;
    while (d.getTime() <= today.getTime()) {
      var add = state.days[dayKey(d.getTime())] || 0;
      if (add > 0) readingDays++;
      n += add;
      pts.push({ ts: d.getTime(), n: n, add: add });
      d.setDate(d.getDate() + 1);
    }
    return { days: pts, readingDays: readingDays, total: n };
  }
  function niceStep(max) {
    if (!(max > 0)) return 1;
    var raw = max / 5;
    var mag = Math.pow(10, Math.floor(Math.log(raw) / Math.LN10));
    var f = raw / mag;
    var s = f <= 1 ? 1 : f <= 2 ? 2 : f <= 5 ? 5 : 10;
    return Math.max(1, s * mag);
  }
  // Axis-labelled step chart of cumulative chapters by day. Tick labels are HTML
  // around the SVG so their font size stays constant however the chart scales.
  function cumulativeChart(series) {
    var pts = series.days;
    var W = 520, PW = 512, H = 120;
    var t0 = pts[0].ts, t1 = pts[pts.length - 1].ts;
    var span = Math.max(t1 - t0, 864e5);
    var step = niceStep(series.total);
    var top = Math.ceil(series.total / step) * step;
    function X(ts) { return ((ts - t0) / span * PW).toFixed(1); }
    function Y(n) { return (H - (n / top) * H).toFixed(1); }
    var line = "M" + X(t0) + "," + Y(0);
    var prevN = 0;
    pts.forEach(function (p) {
      if (!p.add) return;
      var x = X(p.ts);
      line += " L" + x + "," + Y(prevN) + " L" + x + "," + Y(p.n);
      prevN = p.n;
    });
    line += " L" + X(t1) + "," + Y(prevN);
    var area = line + " L" + X(t1) + "," + Y(0) + " L" + X(t0) + "," + Y(0) + " Z";

    var grid = "", yLabels = "";
    for (var v = 0; v <= top + 1e-9; v += step) {
      var y = Y(v);
      grid += '<line class="cum-grid' + (v === 0 ? " base" : "") + '" x1="0" x2="' + PW +
        '" y1="' + y + '" y2="' + y + '"/>';
      yLabels += '<span style="bottom:' + (v / top * 100).toFixed(2) + '%">' + v + "</span>";
    }

    var days = Math.round(span / 864e5) + 1;
    var nT = days >= 150 ? 4 : days >= 30 ? 3 : 2;
    var multiYear = new Date(t0).getFullYear() !== new Date(t1).getFullYear();
    function fmt(ts) {
      var d = new Date(ts);
      if (multiYear || span > 300 * 864e5) {
        return d.toLocaleDateString(undefined, { month: "short" }) + " ’" + String(d.getFullYear()).slice(-2);
      }
      return d.toLocaleDateString(undefined, { month: "short", day: "numeric" });
    }
    var xLabels = "";
    for (var i = 0; i < nT; i++) {
      var f = i / (nT - 1);
      xLabels += '<span style="left:' + (f * PW / W * 100).toFixed(2) + '%">' + fmt(t0 + f * (t1 - t0)) + "</span>";
    }

    var svg = '<svg class="cumulative" viewBox="0 0 ' + W + " " + H + '" role="img" aria-label="Cumulative chapters logged by day">' +
      grid +
      '<path d="' + area + '" fill="rgba(61,220,132,0.15)"/>' +
      '<path class="cum-line" d="' + line + '" fill="none" stroke="#3ddc84" stroke-width="2"/>' +
      '<circle cx="' + X(t1) + '" cy="' + Y(prevN) + '" r="3" fill="#3ddc84"/></svg>';

    return '<div class="cum-chart">' +
      '<div class="cum-y" aria-hidden="true">' + yLabels + "</div>" +
      '<div class="cum-plot">' + svg + "</div>" +
      '<div class="cum-x" aria-hidden="true">' + xLabels + "</div></div>" +
      '<p class="heatmap-legend">Cumulative chapters logged in the app — ' + series.total + " chapters over " +
      series.readingDays + " reading day" + (series.readingDays === 1 ? "" : "s") +
      ". Steps up are reading days; flat stretches are days off.</p>";
  }
  // 26-week activity grid: columns are weeks (oldest left), rows are weekdays.
  function heatmapHtml(counts) {
    var WEEKS = 26;
    var today = new Date();
    today.setHours(12, 0, 0, 0);
    var end = new Date(today.getTime());
    end.setDate(end.getDate() + (6 - end.getDay())); // Saturday of this week
    var start = new Date(end.getTime());
    start.setDate(start.getDate() - (WEEKS * 7 - 1)); // Sunday, 25 weeks earlier
    var cells = "", readingDays = 0, total = 0;
    for (var w = 0; w < WEEKS; w++) {
      for (var r = 0; r < 7; r++) {
        var d = new Date(start.getTime());
        d.setDate(d.getDate() + w * 7 + r);
        var pos = "grid-column:" + (2 + w) + ";grid-row:" + (2 + r);
        if (d.getTime() > today.getTime()) {
          cells += '<div class="day-cell blank" style="' + pos + '"></div>';
          continue;
        }
        var n = counts[dayKey(d.getTime())] || 0;
        if (n > 0) { readingDays++; total += n; }
        var lvl = n === 0 ? "l0" : n === 1 ? "l1" : n <= 3 ? "l2" : "l3";
        var label = d.toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric" }) +
          (n ? " — " + n + " chapter" + (n === 1 ? "" : "s") : " — no reading logged");
        cells += '<div class="day-cell ' + lvl + (d.getTime() === today.getTime() ? " today" : "") +
          '" style="' + pos + '" title="' + label + '"></div>';
      }
    }
    var dows = '<div class="hm-dow" style="grid-column:1;grid-row:3">Mon</div>' +
      '<div class="hm-dow" style="grid-column:1;grid-row:5">Wed</div>' +
      '<div class="hm-dow" style="grid-column:1;grid-row:7">Fri</div>';
    // Month labels: one per run of week-columns whose Sunday falls in that month.
    var runs = [], prevM = -1, prevY = -1, runFrom = 0;
    for (var w2 = 0; w2 < WEEKS; w2++) {
      var sd = new Date(start.getTime());
      sd.setDate(start.getDate() + w2 * 7);
      if (sd.getMonth() !== prevM || sd.getFullYear() !== prevY) {
        if (prevM !== -1) runs.push({ y: prevY, m: prevM, from: runFrom, to: w2 - 1 });
        prevM = sd.getMonth(); prevY = sd.getFullYear(); runFrom = w2;
      }
    }
    runs.push({ y: prevY, m: prevM, from: runFrom, to: WEEKS - 1 });
    var thisYear = today.getFullYear();
    var months = runs.map(function (run) {
      var name = new Date(run.y, run.m, 1).toLocaleDateString(undefined, { month: "short" });
      if (run.y !== thisYear) name += " ’" + String(run.y).slice(-2);
      return '<div class="hm-month" style="grid-column:' + (2 + run.from) + " / span " + (run.to - run.from + 1) +
        ';grid-row:1">' + name + "</div>";
    }).join("");
    var aria = "Reading activity for the last 26 weeks: " + readingDays + " reading day" +
      (readingDays === 1 ? "" : "s") + ", " + total + " chapter" + (total === 1 ? "" : "s") + " logged.";
    return '<div class="hm-row">' +
      '<div class="year-heatmap" role="img" aria-label="' + aria + '">' + months + dows + cells + "</div>" +
      '<div class="hm-side"><p class="hm-title">Last 26 weeks</p>' +
      '<p class="heatmap-legend hm-key"><span>Chapters per day:</span>' +
      '<span class="hm-key-item"><i class="hm-swatch l0"></i>none</span>' +
      '<span class="hm-key-item"><i class="hm-swatch l1"></i>1</span>' +
      '<span class="hm-key-item"><i class="hm-swatch l2"></i>2–3</span>' +
      '<span class="hm-key-item"><i class="hm-swatch l3"></i>4+</span></p>' +
      '<p class="heatmap-legend hm-note">Each column is one week (Sun→Sat down the rows, oldest on the left); gold outline marks today.</p></div></div>';
  }

  // ---------- History / streak helpers ----------
  // Streaks, the heatmap and the pace estimate all read the permanent daily
  // tallies (`state.days`), never the capped event log — so years of reading
  // can't quietly fall off the end.
  function dayKey(ts) {
    var d = new Date(ts);
    return d.getFullYear() + "-" + (d.getMonth() + 1) + "-" + d.getDate();
  }
  function dayTs(key) {
    var p = String(key).split("-");
    return new Date(+p[0], +p[1] - 1, +p[2]).getTime();
  }
  function readDates() {
    var set = {};
    Object.keys(state.days).forEach(function (k) { if (state.days[k] > 0) set[k] = true; });
    return set;
  }
  function readingDayCount() {
    return Object.keys(readDates()).length;
  }
  function streak() {
    var days = readDates();
    var d = new Date();
    if (!days[dayKey(d.getTime())]) d.setDate(d.getDate() - 1); // allow "keeps streak alive today"
    var n = 0;
    while (days[dayKey(d.getTime())]) { n++; d.setDate(d.getDate() - 1); }
    return n;
  }
  function readsByDay() {
    // dayKey -> number of chapters marked read that day
    return state.days;
  }
  function bestStreak() {
    var keys = Object.keys(readDates());
    if (!keys.length) return 0;
    var days = keys.map(dayTs).sort(function (a, b) { return a - b; });
    var best = 1, run = 1;
    for (var i = 1; i < days.length; i++) {
      if (Math.round((days[i] - days[i - 1]) / 864e5) === 1) {
        run++;
        if (run > best) best = run;
      } else if (days[i] !== days[i - 1]) {
        run = 1;
      }
    }
    return best;
  }
  function weekCount() {
    var cutoff = Date.now() - 7 * 864e5;
    var n = 0;
    Object.keys(state.days).forEach(function (k) {
      if (dayTs(k) >= cutoff) n += state.days[k];
    });
    return n;
  }
  function relTime(ts) {
    var mins = Math.max(0, Math.round((Date.now() - ts) / 6e4));
    if (mins < 1) return "just now";
    if (mins < 60) return mins + "m ago";
    var hrs = Math.round(mins / 60);
    if (hrs < 24) return hrs + "h ago";
    var days = Math.round(hrs / 24);
    if (days < 7) return days + "d ago";
    return new Date(ts).toLocaleDateString(undefined, { month: "short", day: "numeric" });
  }
  function fmtPct(p) {
    var v = p * 100;
    return (v >= 99.95 ? Math.round(v) : Math.round(v * 10) / 10) + "%";
  }
  function esc(s) {
    return String(s).replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
  }

  // ---------- Filters (not persisted) ----------
  var filters = { q: "", testament: "all", status: "all", genre: "all", sort: "canonical" };
  // Transient UI state for shift-click range marking (not persisted).
  var rangeAnchor = {};

  // ---------- Mutations ----------
  function logAndToggle(book, chapter /* 1-based */, value) {
    clearUndo();
    var arr = state.read[book];
    var next = typeof value === "boolean" ? value : !arr[chapter - 1];
    if (arr[chapter - 1] === next) return;
    arr[chapter - 1] = next;
    var ts = Date.now();
    if (next) {
      // Permanent tallies that survive the history trim above them.
      var k = dayKey(ts);
      state.days[k] = (state.days[k] || 0) + 1;
      state.bookLast[book] = ts;
    }
    state.history.unshift({ b: book, c: chapter, ts: ts, on: next });
    state.history = state.history.slice(0, HISTORY_CAP);
    save();
    render();
  }

  // ---------- Render ----------
  // ---------- Bulk marking + single-level undo ----------
  // Only one bulk action is undoable at a time; any other mutation clears the
  // snapshot so Undo can never clobber newer work.
  var undoSnapshot = null;
  var undoTimer = null;
  function clearUndo() {
    undoSnapshot = null;
    if (undoTimer) { clearTimeout(undoTimer); undoTimer = null; }
    var t = $("undoToast");
    if (t) t.hidden = true;
  }
  function showUndo(message) {
    var t = $("undoToast");
    if (!t) return;
    $("undoMsg").textContent = message;
    t.hidden = false;
    if (undoTimer) clearTimeout(undoTimer);
    undoTimer = setTimeout(function () { t.hidden = true; }, 8000);
    if (undoTimer && typeof undoTimer.unref === "function") undoTimer.unref();
  }
  function bulkApply(book, chapters, value) {
    var arr = state.read[book];
    var changed = [];
    (chapters || []).forEach(function (ch) {
      if (ch < 1 || ch > arr.length) return;
      if (arr[ch - 1] === value) return;
      changed.push(ch);
    });
    if (!changed.length) return 0;
    var ts = Date.now();
    var k = dayKey(ts);
    var snapshot = {
      book: book,
      read: arr.slice(),
      history: state.history.slice(),
      dayKey: k,
      daysVal: Object.prototype.hasOwnProperty.call(state.days, k) ? state.days[k] : undefined,
      bookLast: Object.prototype.hasOwnProperty.call(state.bookLast, book) ? state.bookLast[book] : undefined
    };
    changed.forEach(function (ch) {
      arr[ch - 1] = value;
      state.history.unshift({ b: book, c: ch, ts: ts, on: value });
    });
    state.history = state.history.slice(0, HISTORY_CAP);
    if (value) {
      var marked = changed.length;
      state.days[k] = (state.days[k] || 0) + marked;
      state.bookLast[book] = ts;
    }
    undoSnapshot = snapshot;
    save();
    render();
    return changed.length;
  }
  function undoBulk() {
    if (!undoSnapshot) return;
    var s = undoSnapshot;
    state.read[s.book] = s.read.slice();
    state.history = s.history.slice();
    if (s.daysVal === undefined) delete state.days[s.dayKey];
    else state.days[s.dayKey] = s.daysVal;
    if (s.bookLast === undefined) delete state.bookLast[s.book];
    else state.bookLast[s.book] = s.bookLast;
    undoSnapshot = null;
    clearUndo();
    save();
    render();
  }

  var $ = function (id) { return document.getElementById(id); };

  function renderHero() {
    var el = $("heroSection");
    var all = totals(null);
    if (all.read === all.total) {
      el.innerHTML =
        '<div class="hero-eyebrow">Finished</div>' +
        '<h2 class="hero-title">You read the whole Bible 🎉</h2>' +
        '<p class="hero-sub">All ' + all.total.toLocaleString() + " chapters complete. Amazing. Start again, or revisit a favorite book below.</p>";
      return;
    }
    var fresh = all.read === 0;
    if (readingMode() === "book") { renderBookHero(el, all); return; }
    // "Up next" is the three streams: the next chapter from the Old Testament,
    // the New Testament and Psalms & Wisdom — the same picks as the daily
    // portion, shown at the top so there is one answer to "what's next".
    var streams = streamPools().map(function (s) {
      s.next = firstUnreadIn(s.pool);
      return s;
    });
    // The book most recently read from, while it's still in progress: its
    // pick is marked "continuing" so you can see at a glance which chapter
    // carries on from what you just read.
    var resume = inProgressBooks();
    var last = resume.length ? resume[0] : null;
    var lastNext = last ? bookStats(last.name).next : -1;
    var picks = streams.map(function (s, i) {
      var current = !!(s.next && last && s.next.book === last.name && s.next.chapter === lastNext);
      var body;
      if (s.next) {
        body = '<div class="pick-title">' + esc(s.next.book) + " " + s.next.chapter + "</div>" +
          '<div class="pick-sub">' + esc(s.sub) + "</div>" +
          '<div class="pick-actions">' +
          '<button class="btn primary small" id="heroMark' + i + '">Mark read ✓</button>' +
          '<a class="link-btn" href="' + chapterUrl(s.next.book, s.next.chapter) + '" target="_blank" rel="noopener">Read on Bible.com ↗</a>' +
          "</div>";
      } else {
        body = '<div class="pick-title done">✓ Stream complete</div>' +
          '<div class="pick-sub">' + esc(s.sub) + "</div>";
      }
      return '<div class="pick' + (current ? " current" : "") + '">' +
        '<div class="pick-head"><span class="pick-stream">' + esc(s.name) + "</span>" +
        (current ? '<span class="stream-flag" title="The book you were last reading">continuing</span>' : "") +
        "</div>" + body + "</div>";
    }).join("");
    // Recently read: up to three started-but-unfinished books, most recent
    // first. The chapter shown is the next one to pick up in that book.
    var chips = resume.slice(0, 3).map(function (b) {
      var s = bookStats(b.name);
      var when = state.bookLast[b.name];
      return '<button class="resume-chip" data-resume="' + esc(b.name) + '"' +
        ' title="Pick up ' + esc(b.name) + " at chapter " + s.next +
        (when ? " — last read " + relTime(when) : "") + '">' +
        esc(b.name) + " " + s.next + " <small>· up next" +
        (when ? " · " + relTime(when) : "") + "</small></button>";
    }).join("");
    // Nothing logged yet — a brand-new (or freshly reset) tracker. Say what
    // this is and how progress is kept instead of just listing three chapters.
    el.innerHTML =
      '<div class="hero-eyebrow">' + (fresh ? "Start here" : "Up next") + "</div>" +
      '<p class="hero-sub">' + (fresh
        ? "Nothing marked read yet — 0 of " + all.total.toLocaleString() + " chapters. Here's where each stream starts — tick chapters off as you read; " +
          "progress saves in this browser, and Export / Import moves it between devices."
        : "The next chapter in each stream — read whichever you'd like next.") + "</p>" +
      '<div class="hero-picks">' + picks + "</div>" +
      (chips
        ? '<div class="resume-block"><div class="resume-label">Recently read <span>pick up where you left off</span></div>' +
          '<div class="resume-row">' + chips + "</div></div>"
        : "");
    streams.forEach(function (s, i) {
      var btn = $("heroMark" + i);
      if (btn) btn.addEventListener("click", function () {
        if (s.next) logAndToggle(s.next.book, s.next.chapter, true);
      });
    });
    el.querySelectorAll("[data-resume]").forEach(function (chip) {
      chip.addEventListener("click", function () {
        var name = chip.getAttribute("data-resume");
        var card = document.querySelector('[data-book-card="' + CSS.escape(name) + '"]');
        filters.q = ""; filters.testament = "all"; filters.status = "all"; filters.genre = "all";
        syncFilterInputs(); renderBooks();
        var target = document.querySelector('[data-book-card="' + CSS.escape(name) + '"]');
        if (target) target.scrollIntoView({ behavior: "smooth", block: "center" });
      });
    });
  }

  // Single-book focus hero: one book, its genre, where you left off and a
  // chapter-by-chapter progress grid. A pinned focus book (state.focusBook)
  // means a one-off look-up elsewhere never steals the hero; other in-progress
  // books sit underneath as "switch focus" chips.
  function renderBookHero(el, all) {
    var fs = focusState();
    var fresh = all.read === 0;
    if (fs.finished) {
      var fin = fs.finished, fstats = bookStats(fin.name);
      var nb = nextUnreadBook(fin.name);
      var nextHtml = "";
      if (nb) {
        var ns = bookStats(nb.name);
        var nch = ns.next === -1 ? 1 : ns.next;
        nextHtml = '<div class="focus-next">' +
          '<div class="focus-next-label">Up next</div>' +
          '<div class="focus-next-book">' + esc(nb.name) + " " + nch + "</div>" +
          '<div class="focus-next-sub">' + bookKind(nb) + " · " + ns.read + " of " + ns.total + " chapters read</div>" +
          '<div class="focus-actions">' +
          '<button class="btn primary small" id="heroNextBook">Focus ' + esc(nb.name) + "</button>" +
          '<a class="link-btn" href="' + chapterUrl(nb.name, nch) + '" target="_blank" rel="noopener">Read on Bible.com ↗</a>' +
          "</div></div>";
      }
      el.innerHTML =
        '<div class="hero-eyebrow">Single book focus</div>' +
        '<h2 class="focus-title done">✓ ' + esc(fin.name) + " complete</h2>" +
        '<p class="hero-sub">' + fstats.total + " of " + fstats.total + " chapters — finished 🎉</p>" +
        nextHtml +
        focusChipsHtml(null);
      var nextBtn = $("heroNextBook");
      if (nextBtn && nb) nextBtn.addEventListener("click", function () {
        state.focusBook = nb.name;
        save();
        render();
      });
      wireFocusChips(null);
      return;
    }
    var book = fs.book;
    if (!book) return; // all read — handled by the global finished hero
    var s = bookStats(book.name);
    var next = s.next;
    var last = state.bookLast[book.name];
    var cells = "";
    for (var i = 1; i <= s.total; i++) {
      var on = !!state.read[book.name][i - 1];
      var cls = i === next ? " next" : on ? " read" : "";
      var what = i === next ? "next up" : on ? "read" : "not read";
      cells += '<span class="focus-ch' + cls + '" title="' + esc(book.name) + " " + i + " — " + what + '">' + i + "</span>";
    }
    el.innerHTML =
      '<div class="hero-eyebrow">Single book focus</div>' +
      '<div class="focus-top">' +
        "<div>" +
          '<h2 class="focus-title">' + esc(book.name) + ' <span class="focus-num">' + next + "</span></h2>" +
          '<p class="focus-sub">' + bookKind(book) + (last ? " · last read " + relTime(last) : "") + "</p>" +
        "</div>" +
        '<div class="focus-actions">' +
          '<button class="btn primary small" id="heroMark0">Mark read ✓</button>' +
          '<a class="link-btn" href="' + chapterUrl(book.name, next) + '" target="_blank" rel="noopener">Read on Bible.com ↗</a>' +
        "</div>" +
      "</div>" +
      '<div class="focus-progress">' +
        '<div class="focus-bar"><div class="focus-bar-fill" style="width:' + (s.pct * 100).toFixed(1) + '%"></div></div>' +
        '<div class="focus-count"><strong>' + s.read + "</strong> of " + s.total + " chapters · " + fmtPct(s.pct) + "</div>" +
      "</div>" +
      '<div class="focus-chapters" role="img" aria-label="' +
        esc(book.name + " chapter progress: " + s.read + " of " + s.total + " read, next up chapter " + next) + '">' +
        cells + "</div>" +
      '<p class="focus-legend">' + (fresh ? "Start with chapter " + next + ". " : "") +
        "Each square is a chapter: green = read, gold outline = next up.</p>" +
      focusChipsHtml(book.name);
    var mark = $("heroMark0");
    if (mark) mark.addEventListener("click", function () {
      logAndToggle(book.name, next, true);
    });
    wireFocusChips(book.name);
  }

  function renderDashboard() {
    var all = totals(null), ot = totals("Old Testament"), nt = totals("New Testament");
    $("overallRing").style.setProperty("--pct", (all.pct * 100).toFixed(2));
    $("overallPct").textContent = fmtPct(all.pct);
    $("chaptersRead").textContent = all.read.toLocaleString();
    $("chaptersTotal").textContent = all.total.toLocaleString();

    $("otPct").textContent = fmtPct(ot.pct);
    $("otBar").style.width = (ot.pct * 100).toFixed(1) + "%";
    $("otCount").textContent = ot.read.toLocaleString() + " of " + ot.total.toLocaleString() + " chapters";
    $("ntPct").textContent = fmtPct(nt.pct);
    $("ntBar").style.width = (nt.pct * 100).toFixed(1) + "%";
    $("ntCount").textContent = nt.read.toLocaleString() + " of " + nt.total.toLocaleString() + " chapters";

    var done = SEED.books.filter(function (b) { return bookStats(b.name).pct === 1; }).length;
    $("booksDone").textContent = done + " / " + SEED.books.length;
    var st = streak(), best = bestStreak();
    $("streak").textContent = st + (st === 1 ? " day" : " days");
    $("streakLabel").textContent = best > 0 ? "Day streak · best " + best : "Day streak — log a read to start";
    var wk = weekCount();
    $("weekCount").textContent = wk;
    var remaining = all.total - all.read;
    if (wk > 0) {
      var perDay = wk / 7;
      var days = Math.ceil(remaining / perDay);
      $("eta").textContent = days > 60 ? "≈ " + Math.round(days / 30) + " mo" : "≈ " + days + "d";
      $("etaLabel").textContent = "left at 7-day pace (" + (Math.round(perDay * 10) / 10) + "/day)";
    } else {
      $("eta").textContent = "–";
      $("etaLabel").textContent = "log reads to get a pace estimate";
    }
  }

  function renderStoreBanner() {
    var b = $("storeBanner");
    if (!b) return;
    if (!storeOK) {
      b.hidden = false;
      b.innerHTML = "⚠️ <strong>Saving isn't working</strong> in this browser context (private window or blocked storage?). " +
        "Progress will NOT persist between sessions — use Export to back up what you log.";
    } else if (typeof location !== "undefined" && location.protocol === "file:") {
      b.hidden = false;
      b.innerHTML = "You're viewing the app as a file. Progress saves in this browser, but for dock-pinning, offline use, " +
        "and one shared store, run <code>./start-server.sh</code> and use the installed app instead.";
    } else {
      b.hidden = true;
      b.innerHTML = "";
    }
  }
  function renderStorageStatus() {
    var el = $("storageStatus");
    if (!el) return;
    if (!storeOK) {
      el.textContent = "Store unavailable — progress will not persist between sessions. Export to back up.";
      return;
    }
    var all = totals(null);
    var noted = Object.keys(state.notes).length;
    var where = (typeof location !== "undefined") ? location.protocol + "//" + location.host + location.pathname : "app";
    el.textContent = "Store: " + where + " · " + all.read.toLocaleString() + " of " + all.total.toLocaleString() +
      " chapters read · " + noted + " note" + (noted === 1 ? "" : "s") + " · " +
      (state.savedAt ? "last saved " + relTime(state.savedAt) : "nothing saved yet") +
      " · " + (state.lastExport ? "last backup " + relTime(state.lastExport) : "no backup yet") + ".";
  }
  // Backup nudge: the browser can lose this store without warning, so the
  // settings dialog keeps a quiet running commentary on how stale a backup is.
  function renderBackupStatus() {
    var el = $("backupStatus");
    if (!el) return;
    var logged = 0;
    Object.keys(state.days).forEach(function (k) { logged += state.days[k]; });
    if (!logged) {
      el.textContent = "Nothing logged yet. Export saves a JSON copy you can restore on any device.";
      return;
    }
    if (!state.lastExport) {
      el.textContent = "⚠️ No backup yet — " + logged + " chapter" + (logged === 1 ? "" : "s") +
        " logged in this browser only. Export a JSON copy so a cleared cache can't take them with it.";
      return;
    }
    var since = 0;
    state.history.forEach(function (h) { if (h.on && h.ts > state.lastExport) since++; });
    var sinceTxt = since >= HISTORY_CAP ? "500+" : String(since);
    var stale = Date.now() - state.lastExport > 30 * 864e5;
    if (stale && since > 0) {
      el.textContent = "⚠️ Last backup " + relTime(state.lastExport) + " (" + sinceTxt +
        " read" + (since === 1 ? "" : "s") + " since). Export to bring it up to date.";
    } else {
      el.textContent = "Last backup " + relTime(state.lastExport) +
        (since > 0 ? " · " + sinceTxt + " read" + (since === 1 ? "" : "s") + " since." : ".");
    }
  }
  function renderPlan() {
    var el = $("planCard");
    if (!el) return;
    var info = planInfo();
    var pace = weekCount() / 7;
    var html = "<h2>Finish-by-date plan</h2>" +
      '<p class="plan-sub">Pick a target date — your daily number updates as you read.</p>' +
      '<div class="plan-controls"><label>Target date <input type="date" id="planDate" value="' + (info.target || "") + '"></label>' +
      (info.set ? '<button class="btn ghost small" id="planClear">Clear</button>' : "") + "</div>";
    if (!info.set) {
      html += '<div class="plan-big">' + info.remaining + " <small>chapters to go — set a date for a daily target</small></div>";
    } else if (info.done) {
      html += '<div class="plan-big">🎉 <small>finished — every chapter read</small></div>';
    } else if (info.daysLeft <= 0) {
      html += '<div class="plan-big">' + info.remaining + " <small>chapters left — target date has passed</small></div>" +
        '<p class="plan-sub">Pick a new date to get a fresh daily number.</p>';
    } else {
      var perDay = info.perDay;
      html += '<div class="plan-big">' + perDay + " <small>chapter" + (perDay === 1 ? "" : "s") +
        "/day · " + info.daysLeft + " day" + (info.daysLeft === 1 ? "" : "s") + " left</small></div>";
      var paceTxt = Math.round(pace * 10) / 10;
      html += pace >= perDay
        ? '<p><span class="plan-track">On track — your 7-day pace is ' + paceTxt + "/day ✓</span></p>"
        : '<p><span class="plan-track behind">Behind pace — your 7-day average is ' + paceTxt + "/day</span></p>";
      var bookMode = readingMode() === "book";
      var portion = bookMode ? bookPortion(perDay) : streamPortion(perDay);
      var shown = portion.slice(0, 30);
      html += '<ul class="portion-list">' + shown.map(function (p) {
        return '<li><input type="checkbox" data-portion-book="' + esc(p.book) + '" data-portion-ch="' + p.chapter + '"' +
          '" aria-label="Mark ' + esc(p.book) + " " + p.chapter + ' read">' +
          "<span>" + esc(p.book) + " " + p.chapter + "</span>" +
          '<a class="link-btn" href="' + chapterUrl(p.book, p.chapter) + '" target="_blank" rel="noopener">Open ↗</a></li>';
      }).join("") + "</ul>";
      html += portion.length > shown.length
        ? '<p class="plan-sub">Today\'s portion is ' + portion.length + " chapters — showing the first " + shown.length +
          (bookMode ? " in order." : " by stream.") + "</p>"
        : '<p class="plan-sub">' + (bookMode
          ? "Today's portion — the next chapters in reading order, continuing through the Bible. Checking one marks it read."
          : "Today's portion — one chapter from each open stream in turn. Checking one marks it read.") + "</p>";
    }
    el.innerHTML = html;
    var di = $("planDate");
    if (di) di.addEventListener("change", function () { state.plan.target = di.value || null; save(); render(); });
    var cl = $("planClear");
    if (cl) cl.addEventListener("click", function () { state.plan.target = null; save(); render(); });
    el.querySelectorAll("[data-portion-book]").forEach(function (cb) {
      cb.addEventListener("change", function () {
        logAndToggle(cb.getAttribute("data-portion-book"), parseInt(cb.getAttribute("data-portion-ch"), 10), cb.checked);
      });
    });
  }
  function renderGenres() {
    var el = $("genreRows");
    if (!el) return;
    el.innerHTML = genreGroups().map(function (g) {
      return '<div class="genre-row"><span class="genre-name" title="' + esc(g.name) + '">' + esc(g.name) + "</span>" +
        '<div class="bar"><div class="bar-fill" style="width:' + (g.pct * 100).toFixed(1) +
        '%;background:linear-gradient(90deg,#b07f2a,var(--accent))"></div></div>' +
        '<span class="genre-pct">' + fmtPct(g.pct) + "<small>" + g.read + "/" + g.total + "</small></span></div>";
    }).join("");
  }
  function renderRecent() {
    var list = $("recentList");
    var block = $("streakBlock");
    var st = streak(), best = bestStreak(), counts = readsByDay();

    var series = cumulativeSeries();
    var chart = series.readingDays > 1 ? cumulativeChart(series) : "";
    var fire = st > 0
      ? '<span class="streak-fire">🔥 ' + st + "-day streak</span>"
      : '<span class="streak-fire dim">No active streak yet</span>';
    block.innerHTML =
      '<div class="streak-line">' + fire +
      (best > 0 ? '<span class="streak-best">Best: ' + best + " day" + (best === 1 ? "" : "s") + "</span>" : "") + "</div>" +
      heatmapHtml(counts) + chart;
    // On narrow screens the 26-week grid scrolls sideways — start at the newest
    // weeks (today) instead of 6 months ago.
    var hm = block.querySelector ? block.querySelector(".year-heatmap") : null;
    if (hm && hm.scrollWidth > hm.clientWidth) hm.scrollLeft = hm.scrollWidth;

    var daysRead = readingDayCount();
    if (!state.history.length) {
      $("recentHint").textContent = "";
      list.innerHTML = '<li class="empty-note" style="border:none;background:none;padding:0">' +
        "No reads logged here yet — mark a chapter below and it will show up here with a timestamp, feeding your streak.</li>";
      return;
    }
    $("recentHint").textContent = daysRead + " reading day" + (daysRead === 1 ? "" : "s") +
      " · last " + Math.min(state.history.length, 20) + " events";
    list.innerHTML = state.history.slice(0, 20).map(function (h) {
      return "<li><span class='" + (h.on ? "" : "undone") + "'>" + (h.on ? "✓ " : "○ ") +
        esc(h.b) + " " + h.c + (h.on ? "" : " (unmarked)") + "</span><time>" + relTime(h.ts) + "</time></li>";
    }).join("");
  }

  function filteredBooks() {
    var q = filters.q.trim().toLowerCase();
    var books = SEED.books.filter(function (b) {
      if (filters.testament !== "all" && b.testament !== filters.testament) return false;
      if (filters.genre !== "all" && b.classification !== filters.genre) return false;
      var s = bookStats(b.name);
      if (filters.status === "complete" && s.pct !== 1) return false;
      if (filters.status === "not-started" && s.pct !== 0) return false;
      if (filters.status === "in-progress" && (s.pct === 0 || s.pct === 1)) return false;
      if (q) {
        // Matches the book name, Bible.com code, genre or category.
        var hay = (b.name + " " + bibleCode(b.name) + " " + (b.classification || "") + " " +
          (b.category || "") + " " + (b.subCategory || "")).toLowerCase();
        if (hay.indexOf(q) === -1) return false;
      }
      return true;
    });
    if (filters.sort === "progress-desc") books = books.slice().sort(function (a, b) { return bookStats(b.name).pct - bookStats(a.name).pct; });
    else if (filters.sort === "progress-asc") books = books.slice().sort(function (a, b) { return bookStats(a.name).pct - bookStats(b.name).pct; });
    else if (filters.sort === "name") books = books.slice().sort(function (a, b) { return a.name < b.name ? -1 : 1; });
    return books;
  }

  function saveNote(name, ch, text, starred) {
    var k = noteKey(name, ch);
    if (!String(text).trim() && !starred) delete state.notes[k];
    else state.notes[k] = { t: String(text).slice(0, 2000), s: !!starred, u: Date.now() };
    save();
    render();
  }
  function notesPanelHtml(name) {
    var total = state.read[name].length;
    var rows = Object.keys(state.notes)
      .filter(function (k) { return k.indexOf(name + "|") === 0; })
      .map(function (k) { return { ch: parseInt(k.slice(name.length + 1), 10), note: state.notes[k] }; })
      .filter(function (r) { return r.ch >= 1 && r.ch <= total; })
      .sort(function (a, b) { return a.ch - b.ch; });
    var html = rows.map(function (r) {
      return '<div class="note-row"><div class="note-head"><span>' + esc(name) + " " + r.ch + "</span>" +
        '<button class="star-btn' + (r.note.s ? " on" : "") + '" data-note-star="' + esc(name) + '" data-ch="' + r.ch + '" title="Star this chapter" aria-pressed="' + !!r.note.s + '">★</button>' +
        '<button class="note-del" data-note-del="' + esc(name) + '" data-ch="' + r.ch + '">Delete</button>' +
        '<a class="link-btn" href="' + chapterUrl(name, r.ch) + '" target="_blank" rel="noopener">Open ↗</a></div>' +
        '<textarea rows="2" data-note-text="' + esc(name) + '" data-ch="' + r.ch + '" placeholder="What stood out?">' + esc(r.note.t) + "</textarea></div>";
    }).join("");
    var next = bookStats(name).next;
    html += '<div class="note-add"><input type="number" min="1" max="' + total + '" value="' + (next === -1 ? 1 : next) + '"' +
      ' data-note-new-ch="' + esc(name) + '" aria-label="Chapter number for new note">' +
      '<button class="btn ghost small" data-note-add="' + esc(name) + '">Add note</button></div>';
    return html;
  }

  function renderBooks() {
    var grid = $("bookGrid");
    var books = filteredBooks();
    $("bookCount").textContent = books.length + " of " + SEED.books.length;
    grid.innerHTML = books.map(function (b) {
      var s = bookStats(b.name);
      var tag = b.testament === "Old Testament" ? "ot" : "nt";
      var dots = state.read[b.name].map(function (on, i) {
        var ch = i + 1;
        var note = state.notes[noteKey(b.name, ch)];
        var cls = "chapter" + (on ? " read" : "") + (ch === s.next ? " next-up" : "") +
          (note ? " has-note" : "") + (note && note.s ? " starred" : "");
        return '<button class="' + cls + '" data-book="' + esc(b.name) + '" data-ch="' + ch + '"' +
          ' title="' + esc(b.name) + " " + ch + (ch === s.next ? " — next up" : "") + (note && note.s ? " — ★ starred" : "") + '"' +
          ' aria-pressed="' + on + '">' + ch + "</button>";
      }).join("");
      var nc = bookNoteCount(b.name);
      var action;
      if (s.next === -1) {
        action = '<span class="next-label">✓ Complete</span>' +
          '<a class="link-btn" href="' + chapterUrl(b.name, 1) + '" target="_blank" rel="noopener">Re-read ↗</a>';
      } else {
        var left = s.total - s.read;
        action = '<button class="btn primary small" data-mark="' + esc(b.name) + '" data-ch="' + s.next + '">Mark ' + esc(b.name) + " " + s.next + " ✓</button>" +
          (left > 1 ? ' <button class="btn ghost small" data-mark-rest="' + esc(b.name) + '" title="Mark the remaining ' + left + ' chapters of ' + esc(b.name) + ' as read today (undoable)">Mark all ' + left + ' left</button>' : "") +
          '<a class="link-btn" href="' + chapterUrl(b.name, s.next) + '" target="_blank" rel="noopener">Open ↗</a>';
      }
      return '<article class="card book-card' + (s.next === -1 ? " complete" : "") + '" data-book-card="' + esc(b.name) + '">' +
        '<div class="book-top"><div><h3 class="book-name">' + esc(b.name) + "</h3>" +
        '<div class="book-meta">' + esc(b.classification || "") + (b.category && b.category !== b.classification ? " · " + esc(b.category) : "") + "</div></div>" +
        '<div><span class="testament-tag ' + tag + '">' + (tag === "ot" ? "OT" : "NT") + '</span> <span class="book-pct">' + fmtPct(s.pct) + "</span></div></div>" +
        '<div class="bar"><div class="bar-fill ' + (tag === "ot" ? "ot-fill" : "nt-fill") + '" style="width:' + (s.pct * 100).toFixed(1) + '%"></div></div>' +
        '<div class="book-count">' + s.read + " of " + s.total + " chapters" + (s.next !== -1 ? ' · <span class="next-label">next: ch ' + s.next + "</span>" : "") + "</div>" +
        '<div class="chapters">' + dots + "</div>" +
        '<div class="book-actions">' + action +
        ' <button class="btn ghost small notes-toggle' + (nc ? " has-notes" : "") + '" data-notes="' + esc(b.name) + '">✎ Notes' + (nc ? " (" + nc + ")" : "") + "</button></div>" +
        '<div class="notes-panel" data-notes-panel="' + esc(b.name) + '" hidden>' + notesPanelHtml(b.name) + "</div></article>";
    }).join("") || '<p class="empty-note">No books match these filters.</p>';

    grid.querySelectorAll(".chapter").forEach(function (btn) {
      btn.addEventListener("click", function (ev) {
        ev = ev || {};
        var name = btn.getAttribute("data-book");
        var ch = parseInt(btn.getAttribute("data-ch"), 10);
        var anchor = rangeAnchor[name];
        if (ev.shiftKey && anchor && anchor !== ch) {
          var lo = Math.min(anchor, ch), hi = Math.max(anchor, ch);
          var chapters = [];
          for (var c = lo; c <= hi; c++) chapters.push(c);
          var value = !state.read[name][ch - 1];
          var n = bulkApply(name, chapters, value);
          if (n) showUndo((value ? "Marked " : "Unmarked ") + name + " " + lo + "\u2013" + hi +
            " (" + n + " chapter" + (n > 1 ? "s" : "") + ") \u2014 counted as today");
          rangeAnchor[name] = ch;
          return;
        }
        rangeAnchor[name] = ch;
        logAndToggle(name, ch);
      });
    });
    grid.querySelectorAll("[data-mark]").forEach(function (btn) {
      btn.addEventListener("click", function () {
        logAndToggle(btn.getAttribute("data-mark"), parseInt(btn.getAttribute("data-ch"), 10), true);
      });
    });
    grid.querySelectorAll("[data-mark-rest]").forEach(function (btn) {
      btn.addEventListener("click", function () {
        var name = btn.getAttribute("data-mark-rest");
        var arr = state.read[name], chapters = [];
        for (var i = 0; i < arr.length; i++) if (!arr[i]) chapters.push(i + 1);
        var n = bulkApply(name, chapters, true);
        if (n) showUndo("Marked all " + n + " remaining chapter" + (n > 1 ? "s" : "") + " in " + name + " \u2014 counted as today");
      });
    });
    grid.querySelectorAll("[data-notes]").forEach(function (btn) {
      btn.addEventListener("click", function () {
        var panel = grid.querySelector('[data-notes-panel="' + CSS.escape(btn.getAttribute("data-notes")) + '"]');
        if (panel) panel.hidden = !panel.hidden;
      });
    });
    grid.querySelectorAll("[data-note-text]").forEach(function (ta) {
      ta.addEventListener("change", function () {
        var name = ta.getAttribute("data-note-text"), ch = parseInt(ta.getAttribute("data-ch"), 10);
        var prev = state.notes[noteKey(name, ch)];
        saveNote(name, ch, ta.value, prev ? prev.s : false);
      });
    });
    grid.querySelectorAll("[data-note-star]").forEach(function (btn) {
      btn.addEventListener("click", function () {
        var name = btn.getAttribute("data-note-star"), ch = parseInt(btn.getAttribute("data-ch"), 10);
        var prev = state.notes[noteKey(name, ch)];
        saveNote(name, ch, prev ? prev.t : "", !(prev && prev.s));
      });
    });
    grid.querySelectorAll("[data-note-del]").forEach(function (btn) {
      btn.addEventListener("click", function () {
        delete state.notes[noteKey(btn.getAttribute("data-note-del"), parseInt(btn.getAttribute("data-ch"), 10))];
        save();
        render();
      });
    });
    grid.querySelectorAll("[data-note-add]").forEach(function (btn) {
      btn.addEventListener("click", function () {
        var name = btn.getAttribute("data-note-add");
        var input = grid.querySelector('[data-note-new-ch="' + CSS.escape(name) + '"]');
        var total = state.read[name].length;
        var ch = parseInt(input ? input.value : "1", 10);
        if (!(ch >= 1 && ch <= total)) ch = 1;
        var k = noteKey(name, ch);
        if (!state.notes[k]) {
          state.notes[k] = { t: "", s: false, u: Date.now() };
          save();
        }
        render();
        var panel = document.querySelector('[data-notes-panel="' + CSS.escape(name) + '"]');
        if (panel) {
          panel.hidden = false;
          var ta = panel.querySelector('[data-note-text][data-ch="' + ch + '"]');
          if (ta) ta.focus();
        }
      });
    });
  }

  function render() {
    renderStoreBanner();
    renderHero();
    renderDashboard();
    renderPlan();
    renderGenres();
    renderRecent();
    renderBooks();
    renderStorageStatus();
    renderBackupStatus();
  }

  // ---------- Controls ----------
  function syncTranslationSelect() {
    var sel = $("translationSelect");
    if (sel.options.length) sel.value = state.translation;
  }
  function syncPlanMode() {
    var isBook = readingMode() === "book";
    var a = $("planModeStreams"), b = $("planModeBook"), hint = $("planModeHint");
    if (a) { a.classList.toggle("active", !isBook); a.setAttribute("aria-pressed", String(!isBook)); }
    if (b) { b.classList.toggle("active", isBook); b.setAttribute("aria-pressed", String(isBook)); }
    if (hint) hint.textContent = isBook
      ? "Follow one book at a time: the hero shows where you left off, the book's genre and how far through it you are. One-off look-ups elsewhere won't move it — switch books underneath the hero."
      : "The hero and today's portion show the next chapter from each of three streams: Old Testament, New Testament, and Psalms & Wisdom.";
  }
  function setReadingMode(mode) {
    var next = mode === "book" ? "book" : "streams";
    if (readingMode() === next) { syncPlanMode(); return; }
    state.readingMode = next;
    if (next === "book") {
      // Pin the focus book now, so a random chapter marked elsewhere later
      // can't steal the hero — the auto-pick is based on real progress.
      var cur = state.focusBook ? bookByName(state.focusBook) : null;
      var curOpen = cur && bookStats(cur.name).next !== -1;
      if (!curOpen) {
        var pick = autoFocusBook();
        state.focusBook = pick ? pick.name : null;
      }
    }
    save();
    syncPlanMode();
    render();
  }
  function syncFilterInputs() {
    $("searchInput").value = filters.q;
    document.querySelectorAll("[data-testament]").forEach(function (b) {
      b.classList.toggle("active", b.getAttribute("data-testament") === filters.testament);
    });
    $("statusFilter").value = filters.status;
    $("genreFilter").value = filters.genre;
    $("sortSelect").value = filters.sort;
  }

  function checkReminder() {
    if (!state.notif.enabled) return;
    if (typeof Notification === "undefined" || Notification.permission !== "granted") return;
    var now = new Date();
    var parts = String(state.notif.time || "08:00").split(":");
    var at = new Date(now.getFullYear(), now.getMonth(), now.getDate(), +parts[0] || 0, +parts[1] || 0);
    if (now < at) return;
    var today = dayKey(now.getTime());
    if (state.notif.last === today) return;
    if (readDates()[today]) return; // already read today — no nudge needed
    state.notif.last = today;
    save();
    var st = streak();
    try {
      new Notification("Bible Tracker", {
        body: st > 0
          ? "Protect your " + st + "-day streak — today's streams are waiting."
          : "Today's readings are waiting — log one to start a streak."
      });
    } catch (e) {}
  }

  function initControls() {
    // Settings modal
    var overlay = $("settingsOverlay");
    function openSettings() {
      overlay.hidden = false;
      var c = $("settingsClose");
      if (c && c.focus) c.focus();
    }
    function closeSettings() {
      overlay.hidden = true;
      var b = $("settingsBtn");
      if (b && b.focus) b.focus();
    }
    $("settingsBtn").addEventListener("click", openSettings);
    $("settingsClose").addEventListener("click", closeSettings);
    overlay.addEventListener("click", function (e) { if (e.target === overlay) closeSettings(); });
    document.addEventListener("keydown", function (e) {
      if (e.key === "Escape" && !overlay.hidden) closeSettings();
    });

    // Translation picker (alphabetical by name)
    var sel = $("translationSelect");
    var sorted = SEED.translations.slice().sort(function (a, b) {
      var an = a.name.toLowerCase(), bn = b.name.toLowerCase();
      return an < bn ? -1 : an > bn ? 1 : 0;
    });
    sel.innerHTML = sorted.map(function (t) {
      return '<option value="' + esc(t.abbr) + '"' + (t.abbr === state.translation ? " selected" : "") + ">" +
        esc(t.name) + " (" + esc(t.abbr) + ")</option>";
    }).join("");
    sel.addEventListener("change", function () { state.translation = sel.value; save(); render(); });

    // Reading plan style: three streams vs single-book focus
    var pmStreams = $("planModeStreams"), pmBook = $("planModeBook");
    if (pmStreams) pmStreams.addEventListener("click", function () { setReadingMode("streams"); });
    if (pmBook) pmBook.addEventListener("click", function () { setReadingMode("book"); });
    syncPlanMode();

    // Genre filter
    var genres = [];
    SEED.books.forEach(function (b) { if (b.classification && genres.indexOf(b.classification) === -1) genres.push(b.classification); });
    var gf = $("genreFilter");
    genres.forEach(function (g) {
      var o = document.createElement("option");
      o.value = g; o.textContent = g;
      gf.appendChild(o);
    });

    $("searchInput").addEventListener("input", function (e) { filters.q = e.target.value; renderBooks(); });
    document.querySelectorAll("[data-testament]").forEach(function (b) {
      b.addEventListener("click", function () {
        filters.testament = b.getAttribute("data-testament");
        syncFilterInputs(); renderBooks();
      });
    });
    $("statusFilter").addEventListener("change", function (e) { filters.status = e.target.value; renderBooks(); });
    $("genreFilter").addEventListener("change", function (e) { filters.genre = e.target.value; renderBooks(); });
    $("sortSelect").addEventListener("change", function (e) { filters.sort = e.target.value; renderBooks(); });

    // Daily streak reminder (fires while the app is open)
    var notifBox = $("notifEnable"), notifTime = $("notifTime");
    function syncNotif() {
      notifBox.checked = state.notif.enabled;
      notifTime.value = state.notif.time || "08:00";
      var note = $("notifNote");
      if (typeof Notification === "undefined") {
        note.textContent = "Notifications aren't supported in this browser.";
        notifBox.disabled = true;
      } else if (Notification.permission === "denied") {
        note.textContent = "Notifications are blocked — allow them in browser settings to use reminders.";
      } else {
        note.textContent = "Shows once a day, but only while the app is open.";
      }
    }
    notifBox.addEventListener("change", function () {
      if (!notifBox.checked) { state.notif.enabled = false; save(); syncNotif(); return; }
      if (typeof Notification === "undefined") { notifBox.checked = false; return; }
      if (Notification.permission === "granted") { state.notif.enabled = true; save(); syncNotif(); return; }
      Notification.requestPermission().then(function (p) {
        state.notif.enabled = (p === "granted");
        save(); syncNotif();
        if (!state.notif.enabled) alert("The reminder needs notification permission to work.");
      });
    });
    notifTime.addEventListener("change", function () { state.notif.time = notifTime.value || "08:00"; save(); });
    syncNotif();
    checkReminder();
    setInterval(checkReminder, 60000);

    // Export / import / reset
    $("exportBtn").addEventListener("click", function () {
      var payload = { app: "bible-tracker", version: 3, exportedAt: new Date().toISOString(), translation: state.translation, read: state.read, history: state.history, days: state.days, bookLast: state.bookLast, plan: state.plan, readingMode: state.readingMode, focusBook: state.focusBook, notes: state.notes, notif: { enabled: state.notif.enabled, time: state.notif.time } };
      var blob = new Blob([JSON.stringify(payload, null, 1)], { type: "application/json" });
      var a = document.createElement("a");
      a.href = URL.createObjectURL(blob);
      a.download = "bible-tracker-progress.json";
      a.click();
      state.lastExport = Date.now();
      save();
      renderBackupStatus();
      renderStorageStatus();
      setTimeout(function () { URL.revokeObjectURL(a.href); }, 5000);
    });
    $("importBtn").addEventListener("click", function () { $("importFile").click(); });
    $("importFile").addEventListener("change", function (e) {
      var f = e.target.files[0];
      if (!f) return;
      var r = new FileReader();
      r.onload = function () {
        try {
          var data = JSON.parse(r.result);
          if (!data.read) throw new Error("bad file");
          var st = defaultState();
          Object.keys(st.read).forEach(function (name) {
            if (Array.isArray(data.read[name]) && data.read[name].length === st.read[name].length) {
              st.read[name] = data.read[name].map(Boolean);
            }
          });
          state.read = st.read;
          var hist = cleanHistory(data.history);
          state.history = hist.slice(0, HISTORY_CAP);
          // Restore the permanent tallies if the file has them, else rebuild from its log.
          state.days = {};
          state.bookLast = {};
          if (data.days) validDayCounts(data.days, state.days);
          if (data.bookLast) state.bookLast = validLastReads(data.bookLast);
          if (!data.days || !data.bookLast) {
            var derived = talliesFromHistory(hist);
            if (!data.days) state.days = derived.days;
            if (!data.bookLast) state.bookLast = derived.bookLast;
          }
          if (typeof data.translation === "string" && validTranslation(data.translation)) state.translation = data.translation;
          if (data.plan && (data.plan.target === null || typeof data.plan.target === "string")) state.plan = { target: data.plan.target || null };
          state.readingMode = data.readingMode === "book" ? "book" : "streams";
          state.focusBook = (typeof data.focusBook === "string" && bookByName(data.focusBook)) ? data.focusBook : null;
          if (data.notes && typeof data.notes === "object") {
            state.notes = {};
            Object.keys(data.notes).forEach(function (k) {
              var n = data.notes[k];
              if (n && typeof n.t === "string") state.notes[k] = { t: n.t.slice(0, 2000), s: !!n.s, u: +n.u || 0 };
            });
          }
          if (data.notif && typeof data.notif === "object") {
            if (typeof data.notif.time === "string") state.notif.time = data.notif.time;
            state.notif.enabled = false; // never auto-enable reminders from a file
          }
          save(); syncTranslationSelect(); syncPlanMode(); render();
          alert("Progress imported ✓");
        } catch (err) { alert("Could not import that file."); }
        e.target.value = "";
      };
      r.readAsText(f);
    });
    $("resetBtn").addEventListener("click", function () {
      if (!confirm("Clear all reading progress, notes and history, and start over with an empty tracker?")) return;
      clearUndo();
      state = defaultState();
      try { localStorage.removeItem(STORE_KEY); } catch (e) {}
      filters = { q: "", testament: "all", status: "all", genre: "all", sort: "canonical" };
      syncFilterInputs(); syncTranslationSelect(); syncPlanMode(); syncNotif();
      render();
    });
    // Cloud sync controls
    var syncEmail = $("syncEmail");
    var syncSend = $("syncSendLink");
    var syncCode = $("syncCode");
    var syncVerify = $("syncVerifyCode");
    var syncNowBtn = $("syncNowBtn");
    var syncSignOut = $("syncSignOutBtn");
    var syncAuto = $("syncAuto");
    var syncReset = $("syncResetCloud");
    if (syncSend) {
      // Light client cooldown to stop accidental double-sends. The real limit
      // lives in Supabase; if it bites, the error is shown below.
      var COOLDOWN_KEY = "magicCooldownUntil";
      var SEND_COOLDOWN_MS = 60 * 1000; // 1 minute
      syncSend.addEventListener("click", function () {
        var now = Date.now();
        var cooldownUntil = +kvGet(COOLDOWN_KEY, 0) || 0;
        if (now < cooldownUntil) {
          var waitSec = Math.ceil((cooldownUntil - now) / 1000);
          alert("Please wait " + waitSec + "s before requesting another code.");
          return;
        }
        syncSend.disabled = true;
        syncSend.textContent = "Sending…";
        sendMagicLink(syncEmail ? syncEmail.value : "").then(function (email) {
          alert("We emailed a sign-in code to " + email + ". Enter it below to sign in.");
          if (syncCode && syncCode.focus) syncCode.focus();
          renderSyncStatus();
        }).catch(function (err) { alert(err.message || String(err)); })
          .finally(function () {
            syncSend.disabled = false;
            syncSend.textContent = "Send code";
            kvSet(COOLDOWN_KEY, Date.now() + SEND_COOLDOWN_MS);
          });
      });
    }
    if (syncVerify) syncVerify.addEventListener("click", function () {
      syncVerify.disabled = true;
      syncVerify.textContent = "Signing in…";
      verifyEmailCode(syncEmail ? syncEmail.value : "", syncCode ? syncCode.value : "").then(function () {
        if (syncCode) syncCode.value = "";
        // Signing in means you want sync: turn it on and pull once so this
        // fresh instance gets the cloud copy without extra taps.
        kvSet("enabled", true);
        if (syncAuto) syncAuto.checked = true;
        renderSyncStatus();
        return syncNow().then(function () {
          alert("Signed in and synced ✓");
        }).catch(function (err) {
          alert("Signed in ✓ — but sync failed: " + (err && err.message ? err.message : String(err)));
        });
      }).catch(function (err) { alert(err.message || String(err)); renderSyncStatus(); })
        .finally(function () {
          syncVerify.disabled = false;
          syncVerify.textContent = "Sign in";
        });
    });
    if (syncNowBtn) syncNowBtn.addEventListener("click", function () {
      syncNow().then(function () { alert("Synced ✓"); render(); }).catch(function (err) { alert(err.message || String(err)); renderSyncStatus(); });
    });
    if (syncSignOut) syncSignOut.addEventListener("click", function () {
      signOutSync().then(function () {
        kvSet("enabled", false);
        if (syncCode) syncCode.value = "";
        renderSyncStatus();
        alert("Signed out.");
      }).catch(function (err) { alert(err.message || String(err)); });
    });
    if (syncAuto) syncAuto.addEventListener("change", function () {
      kvSet("enabled", !!syncAuto.checked);
      if (syncAuto.checked) scheduleAutoSync();
      renderSyncStatus();
    });
    // Enter submits the email / code field, so sign-in is a single keystroke.
    if (syncEmail) syncEmail.addEventListener("keydown", function (e) {
      if (e.key === "Enter") { e.preventDefault(); if (syncSend) syncSend.click(); }
    });
    if (syncCode) syncCode.addEventListener("keydown", function (e) {
      if (e.key === "Enter") { e.preventDefault(); if (syncVerify) syncVerify.click(); }
    });
    if (syncReset) syncReset.addEventListener("click", function () {
      if (!confirm("Replace cloud data with this device's progress?")) return;
      resetCloudToLocal().then(function (r) { alert("Cloud reset; re-uploaded " + (r && r.deleted ? r.deleted : 0) + " rows."); }).catch(function (err) { alert(err.message || String(err)); });
    });
    // auto-sync listeners
    if (typeof document !== "undefined" && !window.__btSyncListeners) {
      window.__btSyncListeners = true;
      if (typeof document.addEventListener === "function") document.addEventListener("visibilitychange", function () { if (document.visibilityState === "visible") scheduleAutoSync(); });
      if (typeof window !== "undefined" && typeof window.addEventListener === "function") window.addEventListener("online", function () { scheduleAutoSync(); });
    }
    renderSyncStatus();
    renderVersionStatus();
    $("undoBtn").addEventListener("click", function () { undoBulk(); });
    $("shareBtn").addEventListener("click", shareProgress);
  }

  initControls();
  render();
  renderVersionStatus();
  // Consume a scanner-proof token-hash link first, then read the session.
  // (No-op when the email still uses the default {{ .ConfirmationURL }}.)
  handleEmailTokenHash().catch(function (err) {
    kvSet("lastError", "Magic link failed: " + (err && err.message ? err.message : String(err)));
  }).then(function () {
    return getSession();
  }).then(function (s) {
    renderSyncStatus();
    if (s && kvGet("enabled", false)) scheduleAutoSync();
    // If the magic link was rejected, Supabase leaves the reason in the hash.
    // Show it, then clean the URL so a refresh doesn't keep erroring.
    var linkErr = s ? null : authUrlError();
    if (linkErr) {
      kvSet("lastError", "Magic link failed: " + linkErr);
      try { history.replaceState(history.state, "", window.location.pathname + window.location.search); } catch (e) {}
      renderSyncStatus();
    }
  }).catch(function () {});
  // Test-only hooks: only exposed when the page is booted with window.__BT_TEST,
  // so production builds keep their private scope.
  if (typeof window !== "undefined" && window.__BT_TEST) {
    window.__bt = {
      bulkApply: bulkApply,
      undoBulk: undoBulk,
      logAndToggle: logAndToggle,
      clearUndo: clearUndo,
      rangeAnchor: rangeAnchor,
      syncNow: syncNow,
      sendMagicLink: sendMagicLink,
      verifyEmailCode: verifyEmailCode,
      localHasProgress: localHasProgress,
      getSession: getSession,
      kvGet: kvGet,
      kvSet: kvSet,
      loadStateFromObject: loadStateFromObject,
      shareSummary: shareSummary
    };
  }
})();
