/* IMIS Sync — background service worker.
   1. Auto-reload when files change on network share.
   2. Odoo XML-RPC proxy (avoids CORS from content script). */
(function () {
  "use strict";

  var CHECK_MINUTES = 2;
  var ALARM = "shareCheck";
  var ODOO_URL = "http://192.168.1.3:8069";
  var ODOO_DB = "odoo";
  var ODOO_USER = "rabin";
  var ODOO_PASS = "rabinthami2";

  /* ==================== Share auto-reload ==================== */

  function isNewer(a, b) {
    var pa = String(a).split(".").map(function (p) { return parseInt(p, 10) || 0; });
    var pb = String(b).split(".").map(function (p) { return parseInt(p, 10) || 0; });
    for (var i = 0; i < Math.max(pa.length, pb.length); i++) {
      var x = pa[i] || 0, y = pb[i] || 0;
      if (x > y) return true;
      if (x < y) return false;
    }
    return false;
  }

  function check() {
    var current = chrome.runtime.getManifest().version;
    var url = chrome.runtime.getURL("version.json") + "?t=" + Date.now();
    fetch(url, { cache: "no-store" })
      .then(function (r) { return r.json(); })
      .then(function (d) {
        var v = String(d.version || "").trim();
        if (v && isNewer(v, current)) {
          console.log("[IMIS Sync] New version on share: " + v + " (was " + current + "). Reloading...");
          setTimeout(function () { chrome.runtime.reload(); }, 300);
        }
      })
      .catch(function () {});
  }

  chrome.runtime.onInstalled.addListener(function () {
    chrome.alarms.create(ALARM, { periodInMinutes: CHECK_MINUTES });
    check();
  });
  chrome.alarms.onAlarm.addListener(function (a) { if (a.name === ALARM) check(); });

  /* ==================== Odoo XML-RPC ==================== */

  function xmlEscape(s) {
    return String(s)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function serializeValue(val) {
    if (val === null || val === undefined) return "<value/>";
    var t = typeof val;
    if (t === "boolean") return "<value><boolean>" + (val ? 1 : 0) + "</boolean></value>";
    if (t === "number") {
      if (Number.isInteger(val)) return "<value><int>" + val + "</int></value>";
      return "<value><double>" + val + "</double></value>";
    }
    if (Array.isArray(val)) {
      var items = val.map(serializeValue).join("");
      return "<value><array>" + items + "</array></value>";
    }
    if (t === "object" && val.members) {
      var members = val.members.map(function (m) {
        return "<member><name>" + xmlEscape(m[0]) + "</name>" + serializeValue(m[1]) + "</member>";
      }).join("");
      return "<value><struct>" + members + "</struct></value>";
    }
    return "<value><string>" + xmlEscape(val) + "</string></value>";
  }

  function xmlRpcCall(service, method, params) {
    var paramsXml = params.map(serializeValue).join("");
    var body = '<?xml version="1.0"?>' +
      "<methodCall><methodName>" + service + "." + method + "</methodName>" +
      "<params>" + paramsXml + "</params></methodCall>";

    return fetch(ODOO_URL + "/xmlrpc/2/" + service, {
      method: "POST",
      headers: { "Content-Type": "text/xml" },
      body: body
    }).then(function (resp) {
      if (!resp.ok) throw new Error("HTTP " + resp.status);
      return resp.text();
    }).then(function (xml) {
      return parseXmlRpcResponse(xml);
    });
  }

  function parseXmlRpcResponse(xml) {
    var parser = new DOMParser();
    var doc = parser.parseFromString(xml, "text/xml");
    var fault = doc.querySelector("fault");
    if (fault) {
      var faultVal = parseXmlValue(fault.querySelector("value"));
      throw new Error("XML-RPC Fault: " + JSON.stringify(faultVal));
    }
    var result = doc.querySelector("params > param > value");
    return result ? parseXmlValue(result) : null;
  }

  function parseXmlValue(valNode) {
    if (!valNode) return null;
    var child = valNode.firstElementChild;
    if (!child) return valNode.textContent || "";
    var tag = child.tagName.toLowerCase();
    if (tag === "int" || tag === "i4") return parseInt(child.textContent, 10);
    if (tag === "double") return parseFloat(child.textContent);
    if (tag === "boolean") return child.textContent === "1";
    if (tag === "string") return child.textContent;
    if (tag === "array") {
      var items = child.querySelectorAll("value");
      return Array.from(items).map(parseXmlValue);
    }
    if (tag === "struct") {
      var members = child.querySelectorAll("member");
      var obj = {};
      members.forEach(function (m) {
        var name = m.querySelector("name").textContent;
        obj[name] = parseXmlValue(m.querySelector("value"));
      });
      return obj;
    }
    return child.textContent;
  }

  function odooAuth() {
    return xmlRpcCall("common", "authenticate", [ODOO_DB, ODOO_USER, ODOO_PASS, {}]);
  }

  function odooExecute(model, method, args, kwargs) {
    return odooAuth().then(function (uid) {
      if (!uid) throw new Error("Odoo auth failed");
      var params = [ODOO_DB, uid, ODOO_PASS, model, method];
      if (args) params.push(args);
      if (kwargs) params.push(kwargs);
      return xmlRpcCall("object", "execute_kw", params);
    });
  }

  /* ==================== Consolidate Claims ==================== */

  function consolidateClaims(partnerId) {
    // 1. Find all draft claims for this patient
    return odooExecute("insurance.claim", "search_read", [
      [["partner_id", "=", partnerId], ["state", "=", "draft"], ["careType", "=", "I"]]
    ], {
      fields: ["id", "claimed_amount_total", "insurance_claim_line", "sale_orders", "onepager_attachment_ids"],
      order: "claimed_date asc"
    }).then(function (claims) {
      if (!claims || claims.length < 2) {
        return { success: false, message: "Need at least 2 draft IPD claims to consolidate. Found " + (claims ? claims.length : 0) + "." };
      }

      // 2. Collect all lines from all claims
      var allLineIds = [];
      var allSaleOrders = [];
      var allAttachments = [];
      var allClaimIds = [];

      claims.forEach(function (c) {
        allClaimIds.push(c.id);
        (c.insurance_claim_line || []).forEach(function (lid) { allLineIds.push(lid); });
        (c.sale_orders || []).forEach(function (sid) { allSaleOrders.push(sid); });
        (c.onepager_attachment_ids || []).forEach(function (aid) { allAttachments.push(aid); });
      });

      // Deduplicate sale_orders and attachments
      allSaleOrders = allSaleOrders.filter(function (v, i, a) { return a.indexOf(v) === i; });
      allAttachments = allAttachments.filter(function (v, i, a) { return a.indexOf(v) === i; });

      // 3. Fetch all lines
      return odooExecute("insurance.claim.line", "read", [allLineIds], {
        fields: ["imis_product_code", "product_id", "price_unit", "product_qty", "product_uom", "claim_comments"]
      }).then(function (allLines) {
        // 4. Merge lines by product_id — sum quantities for same product
        var merged = {};
        allLines.forEach(function (l) {
          var pid = l.product_id[0];
          if (merged[pid]) {
            merged[pid].product_qty += l.product_qty;
          } else {
            merged[pid] = {
              product_id: l.product_id[0],
              imis_product_code: l.imis_product_code || "",
              price_unit: l.price_unit,
              product_qty: l.product_qty,
              product_uom: l.product_uom ? l.product_uom[0] : 1,
              claim_comments: l.claim_comments || ""
            };
          }
        });

        // 5. Build claim_lines for new claim
        var claimLines = Object.keys(merged).map(function (pid) {
          var m = merged[pid];
          return [0, 0, {
            product_id: m.product_id,
            imis_product_code: m.imis_product_code,
            price_unit: m.price_unit,
            product_qty: m.product_qty,
            product_uom: m.product_uom,
            claim_comments: m.claim_comments
          }];
        });

        // 6. Create consolidated claim
        return odooExecute("insurance.claim", "create", [{
          partner_id: partnerId,
          currency_id: 121, // NPR
          careType: "I",
          state: "draft",
          nhis_number: claims[0].nhis_number || "",
          sale_orders: [[6, 0, allSaleOrders]],
          onepager_attachment_ids: [[6, 0, allAttachments]],
          insurance_claim_line: claimLines
        }]).then(function (newClaimId) {
          // 7. Delete old claims
          return odooExecute("insurance.claim", "unlink", [allClaimIds]).then(function () {
            // 8. Read back the new claim for summary
            return odooExecute("insurance.claim", "read", [[newClaimId]], {
              fields: ["id", "claimed_amount_total", "insurance_claim_line", "careType", "state"]
            }).then(function (result) {
              var newClaim = result[0];
              var rawCount = allLines.length;
              var mergedCount = claimLines.length;
              return {
                success: true,
                newClaimId: newClaim.id,
                totalAmount: newClaim.claimed_amount_total,
                rawLines: rawCount,
                mergedLines: mergedCount,
                deletedClaims: allClaimIds.length,
                message: "Consolidated " + allClaimIds.length + " claims into one.\n" +
                  rawCount + " lines merged to " + mergedCount + " (combined same products).\n" +
                  "Total: Rs " + newClaim.claimed_amount_total.toFixed(2)
              };
            });
          });
        });
      });
    });
  }

  /* ==================== Message handler ==================== */

  chrome.runtime.onMessage.addListener(function (msg, sender, sendResponse) {
    if (msg.action === "odooConsolidate") {
      consolidateClaims(msg.partnerId).then(function (result) {
        sendResponse(result);
      }).catch(function (err) {
        sendResponse({ success: false, message: "Error: " + (err.message || err) });
      });
      return true; // async response
    }

    if (msg.action === "odooFindClaims") {
      odooAuth().then(function (uid) {
        if (!uid) throw new Error("Odoo auth failed");
        return odooExecute("insurance.claim", "search_read", [
          [["partner_id", "=", msg.partnerId], ["state", "=", "draft"], ["careType", "=", "I"]]
        ], {
          fields: ["id", "claim_id", "claimed_amount_total", "insurance_claim_line", "careType"],
          order: "claimed_date asc"
        });
      }).then(function (claims) {
        var totalAmount = 0;
        var totalLines = 0;
        claims.forEach(function (c) {
          totalAmount += c.claimed_amount_total || 0;
          totalLines += (c.insurance_claim_line || []).length;
        });
        sendResponse({
          success: true,
          claims: claims,
          count: claims.length,
          totalAmount: totalAmount,
          totalLines: totalLines
        });
      }).catch(function (err) {
        sendResponse({ success: false, message: "Error: " + (err.message || err) });
      });
      return true;
    }

    if (msg.action === "odooFindPartner") {
      odooExecute("res.partner", "search_read", [
        [["name", "ilike", msg.search]]
      ], {
        fields: ["id", "name", "ref"],
        limit: 10
      }).then(function (partners) {
        sendResponse({ success: true, partners: partners });
      }).catch(function (err) {
        sendResponse({ success: false, message: "Error: " + (err.message || err) });
      });
      return true;
    }
  });

})();
