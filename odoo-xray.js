/* IMIS Sync — Odoo X-ray double-view quantity autofix.
   Runs on the Odoo web origin. Polls draft Sale Order Quotations and sets
   product_uom_qty to 2 for any line whose product is a known double-view /
   IMIS X-ray (matched by an explicit name list), but only when it is at 1
   AND the order's payment_type is insurance. Cash and every other payment
   type keep the quantity as entered.
   Saves via an order-level sale.order/write replicating the UI payload
   (order_line [1,id,values] commands, [[5]] clears, explicit totals).
   Orders with taxed lines are skipped (totals are computed client-side).
   No UI, no human interaction. Same-origin JSON-RPC using the browser session. */
(function () {
  "use strict";

  var ODOO_URL = "http://192.168.1.3:8069";
  var POLL_MS = 60000;
  var CTX = { lang: "en_US", tz: "Asia/Kathmandu" };

  /* payment_type values that count as insurance. Anything else (cash, and any
     payment type added later that isn't listed) keeps the entered quantity. */
  var INSURANCE_TYPES = ["insurance"];

  /* Authoritative list of X-ray products to double (see design spec). */
  var XRAY_PRODUCTS = [
    "Lt.Ankle-AP/Lateral",
    "Lt.Ankle-AP/OBLIQUE",
    "Lt.Ankle-MORTISE VIEW",
    "Lt. AP/Mortise View",
    "Lt.Elbow-AP/Lateral",
    "Lt.Elbow-AP/OBLIQUE",
    "Lt.Femur-AP/Lateral",
    "Lt.Foot-AP/Lateral",
    "Lt.Foot-AP/OBLIQUE",
    "Lt.Foot Calcaneus",
    "Lt.Foot Toe-AP/Lateral",
    "Lt.Foot Toe-AP/OBLIQUE",
    "Lt.ForeARM-AP/Lateral",
    "Lt.Hand Finger-PA/Lateral",
    "Lt.Hand Finger-PA/OBLIQUE",
    "Lt.Hand-PA/Lateral",
    "Lt.Hand-PA/OBLIQUE",
    "Lt.Hip-AP/Lateral",
    "Lt.Humerus-AP/Lateral",
    "Lt.Knee-AP/Lateral",
    "Lt.Knee-AP/Lateral (Radiology)",
    "Lt.Knee-AP/Lateral (Radiology) (All Product)",
    "Lt.Knee AP Standing",
    "Lt.Knee Skyline (Patella)",
    "Lt.Leg-AP/Lateral",
    "Lt.Leg-AP/OBIQUE",
    "Lt.Shoulder-AP/Axial",
    "Lt.Shoulder-AP/Lateral",
    "Lt.Shoulder Clavicle-AP",
    "Lt.Shoulder Scapula-LATERAL",
    "Lt.Shoulder Scapula-PA",
    "Lt.Wrist AP Ulna Deviated View",
    "Lt.Wrist-PA/Lateral",
    "Lt.Wrist-PA/OBLIQUE",
    "LS-Spine AP/Lateral",
    "Rt.Ankle-AP/Lateral",
    "Rt.Elbow-AP/Lateral",
    "Rt.Femur-AP/Lateral",
    "Rt.Foot-AP/Lateral",
    "Rt.Foot Toe-AP/Lateral",
    "Rt.ForeARM-AP/Lateral",
    "Rt.Hip-AP/Lateral",
    "Rt.Humerus-AP/Lateral",
    "Rt.Knee-AP/Lateral",
    "Rt.Knee-AP/Lateral (Radiology) (All Product)",
    "Rt.Leg-AP/Lateral",
    "Rt.Shoulder-AP/Lateral",
    "Skull-AP/Lateral",
    "Skull Mandible-AP/Lateral",
    "Skull-Maxilla AP/Lateral",
    "Skull Nasal-AP/Lateral",
    "Soft Tissue Neck-AP/Lateral",
    "Spine Cervical-AP/Lateral",
    "Spine Lumbar-AP/Lateral",
    "Spine Sacrum-AP/Lateral",
    "Spine Thoracic-AP/Lateral",
    "Chest-PA/LATERAL",
    "Rt.Hand Finger-PA/Lateral",
    "Rt.Hand Finger-PA/OBLIQUE",
    "Rt.Hand-PA/Lateral",
    "Rt.Hand-PA/OBLIQUE",
    "Rt.Wrist-PA/Lateral",
    "Rt.Wrist-PA/OBLIQUE",
    "Skull Sinus-PA/Lateral"
  ];

  function normalize(s) {
    return String(s == null ? "" : s).trim().toLowerCase().replace(/\s+/g, " ");
  }

  var XRAY_NORM = XRAY_PRODUCTS.map(normalize);

  function isXray(name) {
    var n = normalize(name);
    if (!n) return false;
    for (var i = 0; i < XRAY_NORM.length; i++) {
      var e = XRAY_NORM[i];
      if (n === e) return true;
      // tolerate suffix variants like " (Radiology)" / " (All Product)"
      if (n.indexOf(e + " ") === 0) return true;
      if (n.indexOf(e + "(") === 0) return true;
    }
    return false;
  }

  function isInsuranceOrder(paymentType) {
    if (!paymentType) return false;
    for (var i = 0; i < INSURANCE_TYPES.length; i++) {
      if (normalize(paymentType) === INSURANCE_TYPES[i]) return true;
    }
    return false;
  }

  function odooCall(model, method, args, kwargs) {
    var url = ODOO_URL + "/web/dataset/call_kw/" + model + "/" + method;
    var payload = {
      jsonrpc: "2.0",
      method: "call",
      id: Date.now(),
      params: {
        model: model,
        method: method,
        args: args || [],
        kwargs: kwargs || {}
      }
    };
    return fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Requested-With": "XMLHttpRequest" },
      credentials: "same-origin",
      body: JSON.stringify(payload)
    }).then(function (r) { return r.json(); })
      .then(function (r) {
        if (r.error) {
          var msg = r.error.data ? r.error.data.message : (r.error.message || "Odoo error");
          var e = new Error(msg);
          e.odooDetail = r.error.data;
          e.odooPayload = payload.params;
          throw e;
        }
        return r.result;
      });
  }

  function fixOnce() {
    var offset = 0;
    var LIMIT = 80;
    var orderIds = [];
    var paymentTypeByOrder = {};
    var step = "(start)";

    function gatherIds() {
      step = "search sale.order [state=draft]";
      return odooCall("sale.order", "search",
        [[["state", "=", "draft"]]],
        { limit: LIMIT, offset: offset, context: CTX }
      ).then(function (ids) {
        if (!ids || ids.length === 0) return;
        ids.forEach(function (id) { orderIds.push(id); });
        if (ids.length === LIMIT) {
          offset += LIMIT;
          return gatherIds();
        }
      });
    }

    return gatherIds().then(function () {
      if (orderIds.length === 0) {
        console.log("[IMIS Xray] No draft quotations found.");
        return;
      }
      step = "read sale.order [order_line,payment_type] ids=" + orderIds.length;
      return odooCall("sale.order", "read", [orderIds],
        { fields: ["order_line", "payment_type"], context: CTX });
    }).then(function (orders) {
      if (!orders) return;
      var lineIds = [];
      orders.forEach(function (o) {
        paymentTypeByOrder[o.id] = o.payment_type || "";
        (o.order_line || []).forEach(function (id) { lineIds.push(id); });
      });
      if (lineIds.length === 0) {
        console.log("[IMIS Xray] " + orders.length + " draft quotation(s), no lines.");
        return;
      }
      /* Read lines in batches to avoid request size limits. */
      var LINE_BATCH = 200;
      var allLines = [];
      var lineBatches = [];
      for (var i = 0; i < lineIds.length; i += LINE_BATCH) {
        lineBatches.push(lineIds.slice(i, i + LINE_BATCH));
      }
      step = "read sale.order.line [product,qty,price,order] ids=" + lineIds.length + " (batched)";
      return lineBatches.reduce(function (promise, batch) {
        return promise.then(function () {
          return odooCall("sale.order.line", "read", [batch],
            {
              fields: [
                "product_id", "product_uom_qty", "order_id",
                "price_unit", "discount", "price_subtotal",
                "product_tmpl_id", "product_packaging", "tax_id"
              ],
              context: CTX
            });
        }).then(function (batchLines) {
          if (batchLines) allLines.push.apply(allLines, batchLines);
        });
      }, Promise.resolve()).then(function () {
        return allLines;
      });
    }).then(function (lines) {
      if (!lines) return;
      /* Index all scanned lines by their order (many2one read returns [id, name]). */
      var linesByOrder = {};
      lines.forEach(function (l) {
        var oid = Array.isArray(l.order_id) ? l.order_id[0] : l.order_id;
        if (oid == null) return;
        if (!linesByOrder[oid]) linesByOrder[oid] = [];
        linesByOrder[oid].push(l);
      });

      /* Collect lines to fix, grouped by order. */
      var fixedByOrder = {};
      var fixCount = 0;
      lines.forEach(function (l) {
        var oid = Array.isArray(l.order_id) ? l.order_id[0] : l.order_id;
        var pname = l.product_id && l.product_id[1] ? l.product_id[1] : "";
        if (oid != null && isXray(pname) && Number(l.product_uom_qty) === 1) {
          if (!fixedByOrder[oid]) fixedByOrder[oid] = [];
          fixedByOrder[oid].push(l);
          fixCount++;
        }
      });

      if (fixCount === 0) {
        console.log("[IMIS Xray] Scanned " + lines.length + " line(s), nothing to fix.");
        return;
      }

      var orderIds = Object.keys(fixedByOrder).map(Number);

      /* Double-view rule applies to insurance orders only. Cash and every other
         payment type keep the quantity exactly as it was entered. */
      var insuranceOrders = orderIds.filter(function (oid) {
        return isInsuranceOrder(paymentTypeByOrder[oid]);
      });
      if (insuranceOrders.length === 0) {
        console.log("[IMIS Xray] " + fixCount + " x-ray line(s) at qty 1, but none are insurance orders — left unchanged.");
        return;
      }
      var skipped = orderIds.length - insuranceOrders.length;
      console.log("[IMIS Xray] Fixing " + fixCount + " line(s) in " + insuranceOrders.length + " insurance order(s)."
        + (skipped ? " Skipping " + skipped + " non-insurance order(s)." : ""));

      /* One order-level write per affected order, mirroring the UI payload. */
      return insuranceOrders.reduce(function (promise, oid) {
        return promise.then(function () {
          var orderLines = linesByOrder[oid] || [];
          var fixedIds = {};
          fixedByOrder[oid].forEach(function (l) { fixedIds[l.id] = true; });

          var untaxed = 0;
          for (var i = 0; i < orderLines.length; i++) {
            var l = orderLines[i];
            var taxes = l.tax_id || [];
            if (taxes.length > 0) {
              console.log("[IMIS Xray] Skip order " + oid + ": taxed line present, cannot compute totals.");
              return null;
            }
            var qty = fixedIds[l.id] ? 2 : (Number(l.product_uom_qty) || 0);
            var price = Number(l.price_unit) || 0;
            var discount = Number(l.discount) || 0;
            untaxed += price * qty * (1 - discount / 100);
          }
          untaxed = Math.round(untaxed * 100) / 100;

          var commands = fixedByOrder[oid].map(function (l) {
            return [1, l.id, {
              product_uom_qty: 2,
              procurement_ids: [[5]],
              analytic_tag_ids: [[5]],
              tax_id: [[5]],
              invoice_lines: [[5]],
              product_tmpl_id: Array.isArray(l.product_tmpl_id) ? l.product_tmpl_id[0] : l.product_tmpl_id,
              product_packaging: Array.isArray(l.product_packaging) ? l.product_packaging[0] : l.product_packaging
            }];
          });

          step = "write sale.order qty=2 id=" + oid;
          return odooCall("sale.order", "write", [[oid], {
            order_line: commands,
            amount_untaxed: untaxed,
            amount_total: untaxed,
            total_outstanding_balance: untaxed
          }], { context: CTX });
        });
      }, Promise.resolve());
    }).catch(function (err) {
      console.error("[IMIS Xray] Poll error at step [" + step + "]:", err && err.message ? err.message : err);
      if (err && err.odooDetail) console.error("[IMIS Xray] Odoo detail:", JSON.stringify(err.odooDetail, null, 2));
      if (err && err.odooPayload) console.error("[IMIS Xray] Request was:", JSON.stringify(err.odooPayload));
    });
  }

  /* ---------------- Connectivity probe (popup) ----------------
     Reports whether Odoo's JSON-RPC endpoint answers and whether this tab
     holds a live session. Uses a no-op model method so the probe is read-only.
     Runs on the Odoo origin with the browser session attached. */

  chrome.runtime.onMessage.addListener(function (msg, sender, sendResponse) {
    if (!msg || msg.action !== "imisPing") return;

    var started = Date.now();
    odooCall("ir.model", "fields_get", [["res.partner"]], { context: CTX })
      .then(function (res) {
        var ms = Date.now() - started;
        var ok = res && typeof res === "object";
        sendResponse({
          state: ok ? "ok" : "warn",
          detail: "Odoo JSON-RPC responded in " + ms + " ms.",
          meta: ok
            ? "Session authenticated · X-ray autofix active in this tab"
            : "Authenticated but unexpected response shape."
        });
      })
      .catch(function (err) {
        var msgText = (err && err.message) || "Unknown error";
        var auth = /session|access|not allowed|unauthorized/i.test(msgText);
        sendResponse({
          state: "bad",
          detail: "Odoo RPC failed: " + msgText,
          meta: auth
            ? "Session expired — reload the Odoo tab and log in again."
            : "Odoo may be down or unreachable from this machine."
        });
      });

    return true; // async response
  });

  function init() {
    if (window.__imisXrayStarted) return;
    window.__imisXrayStarted = true;
    fixOnce();
    setInterval(fixOnce, POLL_MS);
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init);
  else init();
})();
