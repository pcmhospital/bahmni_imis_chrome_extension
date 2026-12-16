/* IMIS Sync — popup status panel.
   Reports whether the two sides the extension depends on are reachable:
     1. Bahmni  — the same-origin PHP endpoints (Eligibility.php / Patient.php)
     2. Odoo    — the JSON-RPC web endpoint via a login_required-style probe

   Both probes are delegated to the content scripts, because a popup is an
   extension-origin page: a direct fetch() from here to https://192.168.1.3
   would be cross-origin and carry no session cookie, so it could not tell
   "server down" apart from "not logged in". The content script already runs
   on the real origin with the user's session, so it is the only place a
   truthful answer can come from. */

(function () {
  "use strict";

  var PROBE_TIMEOUT_MS = 8000;

  var rowsEl = document.getElementById("rows");
  var summaryEl = document.getElementById("summary");
  var subtitleEl = document.getElementById("subtitle");
  var refreshBtn = document.getElementById("refresh");

  var origins = {
    bahmni: "https://192.168.1.3",
    odoo: "http://192.168.1.3:8069"
  };

  function el(tag, className, text) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    if (text != null) node.textContent = text;
    return node;
  }

  /* ---------------- Rendering ---------------- */

  function addRow(state, name, detail, meta, ms) {
    var row = el("div", "row " + (state || "warn"));
    var hd = el("div", "hd");
    hd.appendChild(el("span", "dot"));
    hd.appendChild(el("span", "nm", name));
    if (ms != null && ms >= 0) hd.appendChild(el("span", "ms", ms + " ms"));
    row.appendChild(hd);
    if (detail) row.appendChild(el("div", "dt", detail));
    if (meta) row.appendChild(el("div", "mt", meta));
    rowsEl.appendChild(row);
  }

  function setSummary(state, text) {
    summaryEl.className = state;
    summaryEl.textContent = text;
  }

  function clear() {
    rowsEl.innerHTML = "";
    setSummary("warn", "Checking connectivity…");
    subtitleEl.textContent = "checking…";
  }

  /* ---------------- Tab lookup ---------------- */

  /* Find the first tab whose URL starts with one of the given origins.
     Requires the "tabs" permission for chrome.tabs.query to return URLs. */
  function findTab(prefixes, callback) {
    chrome.tabs.query({}, function (tabs) {
      for (var i = 0; i < tabs.length; i++) {
        var url = tabs[i].url || "";
        for (var j = 0; j < prefixes.length; j++) {
          if (url.indexOf(prefixes[j]) === 0) {
            callback(tabs[i]);
            return;
          }
        }
      }
      callback(null);
    });
  }

  /* Ask a content script to run its probe. Resolves to {state,detail,meta,ms}. */
  function probe(tab, action, callback) {
    if (!tab) {
      callback({
        state: "warn",
        detail: "No tab open on this address.",
        meta: "Open the app, then press Refresh."
      });
      return;
    }

    var started = Date.now();
    var settled = false;

    var timer = window.setTimeout(function () {
      if (settled) return;
      settled = true;
      callback({
        state: "warn",
        detail: "The page did not respond within " + (PROBE_TIMEOUT_MS / 1000) + "s.",
        meta: "Reload that tab, then press Refresh."
      });
    }, PROBE_TIMEOUT_MS);

    try {
      chrome.tabs.sendMessage(tab.id, { action: action }, function (res) {
        if (settled) return;
        settled = true;
        window.clearTimeout(timer);
        if (chrome.runtime.lastError) {
          callback({
            state: "bad",
            detail: "The extension is not running in that tab.",
            meta: "Reload the page (and the extension) after any update."
          });
          return;
        }
        if (!res) {
          callback({ state: "warn", detail: "No response from the page." });
          return;
        }
        res.ms = Date.now() - started;
        callback(res);
      });
    } catch (e) {
      if (settled) return;
      settled = true;
      window.clearTimeout(timer);
      callback({ state: "bad", detail: "Could not reach the page: " + ((e && e.message) || e) });
    }
  }

  /* ---------------- Run both probes ---------------- */

  function refresh() {
    clear();
    refreshBtn.disabled = true;

    findTab([origins.bahmni + "/bahmni"], function (bahmniTab) {
      probe(bahmniTab, "imisPing", function (b) {
        addRow(b.state, "Bahmni registration", b.detail, b.meta, b.ms);

        findTab([origins.odoo + "/web"], function (odooTab) {
          probe(odooTab, "imisPing", function (o) {
            addRow(o.state, "Odoo web", o.detail, o.meta, o.ms);
            finish(b, o);
          });
        });
      });
    });
  }

  function worst(a, b) {
    if (a === "bad" || b === "bad") return "bad";
    if (a === "warn" || b === "warn") return "warn";
    return "ok";
  }

  function finish(b, o) {
    refreshBtn.disabled = false;

    var state = worst(b.state, o.state);
    var text;
    if (state === "ok") {
      text = "Both systems connected. IMIS Sync is ready.";
    } else if (state === "bad") {
      text = "One or both systems unreachable. Field sync will fail until this clears.";
    } else {
      text = "Partially available. See the notes above.";
    }
    setSummary(state, text);

    var bits = [];
    bits.push("Bahmni: " + (b.state === "ok" ? "up" : b.state === "bad" ? "down" : "unknown"));
    bits.push("Odoo: " + (o.state === "ok" ? "up" : o.state === "bad" ? "down" : "unknown"));
    subtitleEl.textContent = bits.join("  ·  ");
  }

  refreshBtn.addEventListener("click", refresh);
  refresh();
})();