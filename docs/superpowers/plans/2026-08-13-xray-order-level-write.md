# X-ray Autofix Order-Level Write — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Change `odoo-xray.js` to save the x-ray qty fix (1 → 2) via an order-level `sale.order/write` (matching the UI's captured payload: `order_line` `[1, id, values]` commands, `[[5]]` clears, explicit totals) instead of the current line-level `sale.order.line/write`.

**Architecture:** Single-file change to the existing Odoo content script. The poll cycle's line read is expanded, fixed lines are grouped by `order_id`, per-order totals are computed client-side (with a hard skip on taxed orders), and one `sale.order/write` is issued per affected order. Spec: `docs/superpowers/specs/2026-08-13-xray-order-level-write-design.md`.

**Tech Stack:** Plain ES5-ish vanilla JS, Manifest V3 Chrome extension, Odoo 10 JSON-RPC (`/web/dataset/call_kw`), same-origin session. **No test runner exists in this repo** (AGENTS.md: manual LAN testing only) — automated verification is `node --check`; behavioral verification is the manual checklist in Task 4.

---

### Task 1: Expand the line read fields

**Files:**
- Modify: `odoo-xray.js:170-172` (the `sale.order.line` read inside `fixOnce`)

- [ ] **Step 1: Change the read fields**

Replace:

```js
      step = "read sale.order.line [product_id,qty] ids=" + lineIds.length;
      return odooCall("sale.order.line", "read", [lineIds],
        { fields: ["product_id", "product_uom_qty"], context: CTX });
```

with:

```js
      step = "read sale.order.line [product,qty,price,order] ids=" + lineIds.length;
      return odooCall("sale.order.line", "read", [lineIds],
        {
          fields: [
            "product_id", "product_uom_qty", "order_id",
            "price_unit", "discount", "price_subtotal",
            "product_tmpl_id", "product_packaging", "tax_id"
          ],
          context: CTX
        });
```

- [ ] **Step 2: Syntax check**

Run: `node --check odoo-xray.js`
Expected: exit code 0, no output.

- [ ] **Step 3: Commit**

```bash
git add odoo-xray.js
git commit -m "feat(xray): read fields needed for order-level write"
```

---

### Task 2: Group fixed lines by order and compute totals

**Files:**
- Modify: `odoo-xray.js:173-199` (the `lines` handler and fix loop inside `fixOnce`)

- [ ] **Step 1: Replace the fix-selection block with grouping + totals computation**

Replace this block (from `}).then(function (lines) {` through the end of the write reduce, i.e. the whole `}).then(...)` chain before `.catch`):

```js
    }).then(function (lines) {
      if (!lines) return;
      var toFix = [];
      lines.forEach(function (l) {
        var pname = l.product_id && l.product_id[1] ? l.product_id[1] : "";
        if (isXray(pname) && Number(l.product_uom_qty) === 1) {
          toFix.push(l.id);
        }
      });
      if (toFix.length === 0) {
        console.log("[IMIS Xray] Scanned " + lines.length + " line(s), nothing to fix.");
        return;
      }
      console.log("[IMIS Xray] Fixing " + toFix.length + " of " + lines.length + " scanned line(s).");
      return toFix.reduce(function (promise, id) {
        step = "write sale.order.line qty=2 id=" + id;
        return promise.then(function () {
          return odooCall("sale.order.line", "write", [[id], { product_uom_qty: 2 }],
            { context: CTX });
        });
      }, Promise.resolve());
    }).catch(function (err) {
```

with:

```js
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
      console.log("[IMIS Xray] Fixing " + fixCount + " line(s) in " + orderIds.length + " order(s).");

      /* One order-level write per affected order. */
      return orderIds.reduce(function (promise, oid) {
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
```

- [ ] **Step 2: Syntax check**

Run: `node --check odoo-xray.js`
Expected: exit code 0, no output.

- [ ] **Step 3: Commit**

```bash
git add odoo-xray.js
git commit -m "feat(xray): order-level write with per-order totals"
```

---

### Task 3: Update file header comment

**Files:**
- Modify: `odoo-xray.js:1-5` (header comment)

- [ ] **Step 1: Update the header**

Replace:

```js
/* IMIS Sync — Odoo X-ray double-view quantity autofix.
   Runs on the Odoo web origin. Polls draft Sale Order Quotations and sets
   product_uom_qty to 2 for any line whose product is a known double-view /
   IMIS X-ray (matched by an explicit name list), but only when it is at 1.
   No UI, no human interaction. Same-origin JSON-RPC using the browser session. */
```

with:

```js
/* IMIS Sync — Odoo X-ray double-view quantity autofix.
   Runs on the Odoo web origin. Polls draft Sale Order Quotations and sets
   product_uom_qty to 2 for any line whose product is a known double-view /
   IMIS X-ray (matched by an explicit name list), but only when it is at 1.
   Saves via an order-level sale.order/write replicating the UI payload
   (order_line [1,id,values] commands, [[5]] clears, explicit totals).
   Orders with taxed lines are skipped (totals are computed client-side).
   No UI, no human interaction. Same-origin JSON-RPC using the browser session. */
```

- [ ] **Step 2: Syntax check**

Run: `node --check odoo-xray.js`
Expected: exit code 0, no output.

- [ ] **Step 3: Commit**

```bash
git add odoo-xray.js
git commit -m "docs(xray): update header for order-level write behavior"
```

---

### Task 4: Manual LAN verification

**Files:** none (testing only)

> Testing is manual on the hospital LAN (repo policy — nothing runs off-network).
> Reload the extension first: `chrome://extensions` → reload IMIS Sync, and keep an
> Odoo tab (`http://192.168.1.3:8069/web`) open so the content script polls.

- [ ] **Step 1: Happy path**

1. In Odoo, create a draft Quotation containing a double-view x-ray at qty 1
   (e.g. `Lt.Ankle-AP/Lateral (Radiology)`, as in the captured order).
2. Within ~60s, open the order: qty must read 2, `price_subtotal` = 2 × `price_unit`,
   and `amount_total` / `total_outstanding_balance` must match the UI's own numbers.
3. Watch the console (`F12` → Console): expect
   `[IMIS Xray] Fixing 1 line(s) in 1 order(s).`

- [ ] **Step 2: Payload shape (interceptor)**

Run the wrapper's `interceptor.py` and capture a poll cycle while a fix happens.
Verify the `sale.order/write` body matches the captured UI shape:
`order_line: [[1, <lineId>, {product_uom_qty: 2, ..., product_tmpl_id, product_packaging}]]`
plus `amount_untaxed` / `amount_total` / `total_outstanding_balance`.

- [ ] **Step 3: Negatives**

1. Line already at qty 2 → untouched, no write.
2. Non-x-ray line at qty 1 → untouched.
3. Confirmed (`state = sale`) order with x-ray at qty 1 → untouched.
4. Draft order whose lines include a product with taxes → skipped, console logs
   `Skip order <id>: taxed line present`.

- [ ] **Step 4: Idempotency**

Let the poller run several cycles after a fix; confirm no repeated writes (line is now
at 2, so it is skipped) and no error spam in the console.

---

## Self-review notes

- **Spec coverage:** Task 1 = spec §4.1 step 3 (expanded fields); Task 2 = spec §4.1
  steps 5-6, §4.2 (totals), §4.3 (payload), tax guard; Task 3 = docs; Task 4 = spec §8
  (testing). No spec section is left without a task.
- **No test framework** (repo constraint): `node --check` is the only automated gate;
  behavior is verified manually per Task 4. This intentionally does not introduce a
  test runner, per AGENTS.md.
- **Types:** `linesByOrder` keys are numeric order ids (from `order_id[0]`); `fixedByOrder`
  keys are the same ids via `Object.keys(...).map(Number)`. many2one reads are normalized
  with `Array.isArray` before writing ids back. `product_packaging`/`product_tmpl_id`
  are sent as bare ids or `false`, matching the captured UI write.
