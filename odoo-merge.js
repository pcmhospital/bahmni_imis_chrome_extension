/* Odoo Insurance Claim Merger — content script
 *
 * What it does:
 *   - Detects the insurance.claim list view (any Odoo origin).
 *   - Injects a "Merge" button into the list toolbar (.o_list_buttons).
 *   - The button enables only when 2+ rows are checkbox-selected.
 *   - On click it merges every selected claim into the FIRST selected claim:
 *       * all claim lines are grouped by item code (imis_product_code, fallback product_id)
 *       * quantities are summed per group (3 + 4 = 7)
 *       * the aggregated lines replace the first claim's lines
 *       * the other claims are deleted or emptied, per the Options setting
 *
 * Behavior is configured from the Options page and stored in chrome.storage.local.
 * All API calls use relative URLs, so they run against whichever Odoo origin the
 * user is currently on (no hardcoded server).
 *
 * Same-origin: the content script runs on the Odoo page, so the session
 * cookie is attached automatically and there is no CORS problem.
 */

(function () {
  "use strict";

  // ---- Config (persisted via Options page) --------------------------------
  var OPTIONS_KEY = "options";
  var DEFAULT_OPTIONS = {
    deleteOthers: true,      // false => keep the other claims, emptied of their lines
    recomputeAmount: false,  // true  => set claimed_amount = price_unit * summed qty
    draftOnly: false,        // true  => block merging non-draft claims
    draftStates: "draft"     // allowed states when draftOnly is on (comma-separated)
  };
  var OPTIONS = Object.assign({}, DEFAULT_OPTIONS);

  function applyOptions(stored) {
    if (stored && typeof stored === "object") {
      OPTIONS = Object.assign({}, DEFAULT_OPTIONS, stored);
    }
  }

  function loadOptions() {
    if (!chrome || !chrome.storage || !chrome.storage.local) return;
    chrome.storage.local.get(OPTIONS_KEY, function (res) {
      applyOptions(res && res[OPTIONS_KEY]);
    });
    if (chrome.storage.onChanged) {
      chrome.storage.onChanged.addListener(function (changes, area) {
        if (area === "local" && changes[OPTIONS_KEY]) {
          applyOptions(changes[OPTIONS_KEY].newValue);
        }
      });
    }
  }

  // Fields copied from each claim line when rebuilding the merged line.
  var LINE_FIELDS = [
    "id", "claim_id", "product_id", "imis_product_code", "product_qty",
    "price_unit", "product_uom", "name", "discount", "claimed_amount"
  ];

  // ---- State --------------------------------------------------------------
  var CTX = { lang: "en_US", tz: "UTC" };
  var mergeBtn = null;
  var busy = false;

  // ---- Low-level RPC (origin-relative, same-origin) -----------------------
  function rpc(url, params) {
    var body = { jsonrpc: "2.0", method: "call", params: params, id: Date.now() };
    return fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Requested-With": "XMLHttpRequest" },
      credentials: "same-origin",
      body: JSON.stringify(body)
    }).then(function (resp) {
      if (!resp.ok) throw new Error("HTTP " + resp.status + " calling " + url);
      return resp.json();
    }).then(function (data) {
      if (data.error) {
        var msg = (data.error.data && data.error.data.message) || data.error.message || "RPC error";
        throw new Error(msg);
      }
      return data.result;
    });
  }

  function searchRead(model, domain, fields) {
    return rpc("/web/dataset/search_read", {
      model: model, domain: domain, fields: fields,
      context: CTX, offset: 0, limit: false
    });
  }

  function callKw(model, method, args, kwargs) {
    return rpc("/web/dataset/call_kw/" + model + "/" + method, {
      model: model, method: method, args: args,
      kwargs: Object.assign({ context: CTX }, kwargs || {})
    });
  }

  function loadSession() {
    return rpc("/web/session/get_session_info", {}).then(function (si) {
      var uc = (si && si.user_context) || {};
      CTX = {
        lang: uc.lang || "en_US",
        tz: uc.tz || "UTC",
        uid: si.uid != null ? si.uid : CTX.uid,
        allowed_company_ids: si.allowed_company_ids || false
      };
    }).catch(function (e) {
      console.warn("[ClaimMerger] session info unavailable, using defaults:", e);
    });
  }

  // ---- DOM helpers --------------------------------------------------------
  function isClaimList() {
    return !!document.querySelector('th[data-id="claim_code"]');
  }

  function getSelectedIds() {
    var rows = document.querySelectorAll('.o_list_view tbody tr[data-id] input[type="checkbox"]:checked');
    var ids = [];
    rows.forEach(function (cb) {
      var tr = cb.closest("tr[data-id]");
      if (tr && tr.dataset.id) ids.push(parseInt(tr.dataset.id, 10));
    });
    return ids;
  }

  function ensureButton() {
    var host = document.querySelector(".o_list_buttons");
    if (!host) return false;
    if (document.getElementById("claim-merge-btn")) return true;
    var btn = document.createElement("button");
    btn.id = "claim-merge-btn";
    btn.type = "button";
    btn.className = "btn btn-primary btn-sm o_claim_merge_btn";
    btn.textContent = "Merge";
    btn.disabled = true;
    host.appendChild(btn);
    btn.addEventListener("click", onMergeClick);
    mergeBtn = btn;
    return true;
  }

  function refresh() {
    if (!isClaimList()) {
      if (mergeBtn && mergeBtn.parentNode) mergeBtn.parentNode.removeChild(mergeBtn);
      mergeBtn = null;
      return;
    }
    ensureButton();
    if (!mergeBtn) return;
    var n = getSelectedIds().length;
    mergeBtn.disabled = busy || n < 2;
    mergeBtn.textContent = n >= 2 ? "Merge (" + n + ")" : "Merge";
  }

  // ---- Modal / overlay ----------------------------------------------------
  function el(html) {
    var t = document.createElement("template");
    t.innerHTML = html.trim();
    return t.content.firstChild;
  }

  function showModal(title, bodyHtml, onConfirm) {
    var overlay = el(
      '<div class="cm-overlay">' +
        '<div class="cm-modal">' +
          '<div class="cm-title"></div>' +
          '<div class="cm-body"></div>' +
          '<div class="cm-actions">' +
            '<button class="btn btn-default cm-cancel" type="button">Cancel</button>' +
            '<button class="btn btn-primary cm-ok" type="button">Merge</button>' +
          "</div>" +
        "</div>" +
      "</div>"
    );
    overlay.querySelector(".cm-title").textContent = title;
    overlay.querySelector(".cm-body").innerHTML = bodyHtml;
    document.body.appendChild(overlay);
    overlay.querySelector(".cm-cancel").addEventListener("click", function () { overlay.remove(); });
    overlay.querySelector(".cm-ok").addEventListener("click", function () {
      overlay.remove();
      onConfirm();
    });
  }

  function showOverlay(text) {
    var o = el('<div class="cm-overlay"><div class="cm-msg"></div></div>');
    o.querySelector(".cm-msg").textContent = text;
    document.body.appendChild(o);
    return o;
  }

  function showError(text) {
    var o = el('<div class="cm-overlay"><div class="cm-msg cm-error"></div></div>');
    o.querySelector(".cm-msg").textContent = text;
    document.body.appendChild(o);
    setTimeout(function () { o.remove(); }, 6000);
    return o;
  }

  // ---- Draft-state guard --------------------------------------------------
  function allowedStates() {
    if (!OPTIONS.draftOnly) return null;          // null => no guard
    if (!OPTIONS.draftStates || !OPTIONS.draftStates.trim()) return []; // empty => allow any
    return OPTIONS.draftStates.split(",").map(function (s) { return s.trim().toLowerCase(); });
  }

  function draftBlocker(claims) {
    var allowed = allowedStates();
    if (allowed === null) return null;
    for (var i = 0; i < claims.length; i++) {
      var st = (claims[i].state != null ? String(claims[i].state) : "").toLowerCase();
      var ok = allowed.length === 0 || allowed.indexOf(st) !== -1;
      if (!ok) {
        return "Claim " + (claims[i].claim_code != null ? claims[i].claim_code : claims[i].id) +
               " is in state \"" + claims[i].state + "\". Merging is restricted to: " +
               (allowed.length ? OPTIONS.draftStates : "any") + ".";
      }
    }
    return null;
  }

  // ---- Merge --------------------------------------------------------------
  function onMergeClick() {
    if (busy) return;
    var ids = getSelectedIds();
    if (ids.length < 2) return;

    searchRead("insurance.claim", [["id", "in", ids]], ["claim_code", "partner_id", "state"])
      .then(function (r) {
        var claims = (r && r.records) || [];
        var byId = {};
        claims.forEach(function (c) { byId[c.id] = c; });
        var ordered = ids.map(function (i) { return byId[i]; }).filter(Boolean);
        if (ordered.length < 2) {
          showError("Could not read the selected claims. Try re-selecting.");
          return;
        }

        var blocker = draftBlocker(ordered);
        if (blocker) { showError(blocker); return; }

        var first = ordered[0];
        var firstCode = (first.claim_code != null ? first.claim_code : first.id);
        var others = ordered.slice(1);

        var partners = {};
        ordered.forEach(function (c) { if (c.partner_id) partners[c.partner_id[0]] = c.partner_id[1]; });
        var partnerNames = Object.keys(partners).map(function (k) { return partners[k]; });
        var warnPartner = partnerNames.length > 1
          ? '<p class="cm-warn">Warning: selected claims belong to different insurees: ' + partnerNames.join(", ") + "</p>"
          : "";

        var codes = ordered.map(function (c) { return c.claim_code != null ? c.claim_code : c.id; });
        var body =
          "<p>Merging <b>" + ids.length + "</b> claims into <b>" + firstCode + "</b>.</p>" +
          "<p>Claim lines will be grouped by item code; quantities summed. " +
          (OPTIONS.deleteOthers ? "The other " + others.length + " claims will be deleted." : "The other claims will be emptied of their lines.") +
          "</p>" +
          "<p class=\"cm-codes\">" + codes.join("  +  ") + "</p>" +
          warnPartner;

        showModal("Confirm merge", body, function () { doMerge(ids); });
      })
      .catch(function (e) {
        showError("Could not read selected claims: " + e.message);
      });
  }

  function doMerge(ids) {
    if (busy) return;
    busy = true;
    refresh();
    var overlay = showOverlay("Merging claims...");
    var appliedLines = false;
    var appliedDelete = false;

    searchRead("insurance.claim.line", [["claim_id", "in", ids]], LINE_FIELDS)
      .then(function (lineRes) {
        var lines = (lineRes && lineRes.records) || [];

        function claimIdOf(l) {
          return l.claim_id && (typeof l.claim_id === "object" ? l.claim_id[0] : l.claim_id);
        }

        var groups = new Map();
        lines.forEach(function (l) {
          var key = l.imis_product_code ? "code:" + l.imis_product_code : "pid:" + (l.product_id && l.product_id[0]);
          if (!groups.has(key)) groups.set(key, { src: l, qty: 0 });
          var g = groups.get(key);
          g.qty += (l.product_qty || 0);
        });

        var firstId = ids[0];
        var firstOldLineIds = lines.filter(function (l) { return claimIdOf(l) === firstId; }).map(function (l) { return l.id; });

        var commands = [];
        groups.forEach(function (g) {
          var s = g.src;
          var line = {
            product_id: s.product_id ? s.product_id[0] : false,
            imis_product_code: s.imis_product_code || false,
            product_qty: g.qty,
            price_unit: s.price_unit || 0,
            product_uom: s.product_uom ? s.product_uom[0] : false,
            name: s.name || false,
            discount: s.discount || 0
          };
          if (OPTIONS.recomputeAmount) {
            line.claimed_amount = Math.round((s.price_unit || 0) * g.qty * 100) / 100;
          }
          commands.push([0, false, line]);
        });
        // remove the first claim's original line records (they are replaced)
        firstOldLineIds.forEach(function (lid) { commands.push([2, lid, false]); });

        return callKw("insurance.claim", "write", [[firstId], { insurance_claim_line: commands }])
          .then(function () { appliedLines = true; return othersDelete(ids, lines, claimIdOf); })
          .then(function () { appliedDelete = true; });
      })
      .then(function () {
        overlay.querySelector(".cm-msg").textContent = "Merged into " + ids[0] + ". Reloading...";
        setTimeout(function () { location.reload(); }, 600);
      })
      .catch(function (e) {
        overlay.remove();
        var detail = "Merge failed: " + e.message;
        if (appliedLines && !appliedDelete) {
          detail += " Lines were written into the target claim but the other claims were not removed — review and clean up manually.";
        }
        showError(detail);
        busy = false;
        refresh();
      });

    function othersDelete(ids, lines, claimIdOf) {
      if (OPTIONS.deleteOthers) {
        var otherIds = ids.slice(1);
        if (otherIds.length) return callKw("insurance.claim", "unlink", [otherIds]);
        return Promise.resolve();
      }
      var otherLineIds = lines.filter(function (l) { return claimIdOf(l) !== ids[0]; }).map(function (l) { return l.id; });
      if (!otherLineIds.length) return Promise.resolve();
      var cmds = otherLineIds.map(function (lid) { return [2, lid, false]; });
      var chain = Promise.resolve();
      for (var i = 1; i < ids.length; i++) {
        chain = chain.then(function (idx) {
          return callKw("insurance.claim", "write", [[ids[idx]], { insurance_claim_line: cmds }]);
        }.bind(null, i));
      }
      return chain;
    }
  }

  // ---- Boot ---------------------------------------------------------------
  var activated = false;

  // Lazily run Odoo-specific setup the first time we're actually on the claim
  // list, while always keeping the DOM watcher alive (supports SPA navigation
  // to/from the list). Off the claim list we only remove the button.
  function maybeActivate() {
    if (!isClaimList()) {
      activated = false;
      refresh();
      return;
    }
    if (!activated) {
      activated = true;
      injectStyles();
      loadOptions();
      loadSession();
    }
    refresh();
  }

  function injectStyles() {
    if (document.getElementById("cm-style")) return;
    var s = document.createElement("style");
    s.id = "cm-style";
    s.textContent =
      ".o_claim_merge_btn{margin-left:6px;background:#875A7B;border-color:#875A7B;color:#fff;}" +
      ".o_claim_merge_btn:hover:not(:disabled){background:#6e4a63;}" +
      ".o_claim_merge_btn:disabled{opacity:.5;}" +
      ".cm-overlay{position:fixed;inset:0;background:rgba(0,0,0,.45);display:flex;align-items:center;justify-content:center;z-index:99999;}" +
      ".cm-modal{background:#fff;border-radius:6px;padding:18px 22px;max-width:460px;box-shadow:0 8px 30px rgba(0,0,0,.3);}" +
      ".cm-title{font-size:16px;font-weight:600;margin-bottom:10px;}" +
      ".cm-body{font-size:13px;line-height:1.5;}" +
      ".cm-codes{font-family:monospace;background:#f3f0f2;padding:6px 8px;border-radius:4px;word-break:break-all;}" +
      ".cm-warn{color:#b00;}" +
      ".cm-error{color:#b00;max-width:420px;}" +
      ".cm-actions{margin-top:16px;text-align:right;}" +
      ".cm-actions .btn{margin-left:8px;}" +
      ".cm-msg{background:#fff;padding:16px 24px;border-radius:6px;font-size:14px;}";
    document.head.appendChild(s);
  }

  function init() {
    // re-scan when Odoo re-renders the list (pager, search, checkbox toggles)
    document.addEventListener("change", function (e) {
      if (e.target && e.target.type === "checkbox") maybeActivate();
    });

    var debounce;
    var observer = new MutationObserver(function () {
      clearTimeout(debounce);
      debounce = setTimeout(maybeActivate, 250);
    });
    observer.observe(document.body, { childList: true, subtree: true });

    maybeActivate();
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }
})();
