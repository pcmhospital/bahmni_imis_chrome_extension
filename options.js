/* Odoo Insurance Claim Merger — Options page logic
 *
 * Persists the Option Set to chrome.storage.local. The content script reads
 * the same key, so changes apply on the next merge (and live, via storage.onChanged).
 */
(function () {
  "use strict";

  var KEY = "options";
  var DEFAULTS = {
    deleteOthers: true,
    recomputeAmount: false,
    draftOnly: false,
    draftStates: "draft"
  };

  var els = {
    deleteOthers: document.getElementById("deleteOthers"),
    recomputeAmount: document.getElementById("recomputeAmount"),
    draftOnly: document.getElementById("draftOnly"),
    draftStates: document.getElementById("draftStates"),
    status: document.getElementById("status")
  };

  function load() {
    chrome.storage.local.get(KEY, function (res) {
      var o = Object.assign({}, DEFAULTS, (res && res[KEY]) || {});
      els.deleteOthers.checked = !!o.deleteOthers;
      els.recomputeAmount.checked = !!o.recomputeAmount;
      els.draftOnly.checked = !!o.draftOnly;
      els.draftStates.value = (o.draftStates != null ? o.draftStates : "draft");
    });
  }

  function save() {
    var o = {
      deleteOthers: els.deleteOthers.checked,
      recomputeAmount: els.recomputeAmount.checked,
      draftOnly: els.draftOnly.checked,
      draftStates: els.draftStates.value.trim()
    };
    chrome.storage.local.set({ options: o }, function () {
      els.status.textContent = "Saved.";
      setTimeout(function () { els.status.textContent = ""; }, 1500);
    });
  }

  document.addEventListener("DOMContentLoaded", function () {
    load();
    ["deleteOthers", "recomputeAmount", "draftOnly"].forEach(function (k) {
      els[k].addEventListener("change", save);
    });
    els.draftStates.addEventListener("input", save);
  });
})();
