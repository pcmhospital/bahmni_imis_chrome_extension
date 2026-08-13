# Design Spec: X-ray Autofix — Switch to Order-Level Write (Odoo)

- **Date:** 2026-08-13
- **Status:** Approved — pending implementation
- **Component:** IMIS Sync Chrome extension (Odoo side, `odoo-xray.js`)
- **Supersedes:** the write mechanism in `2026-08-12-xray-quantity-autofix-design.md` (everything else in that spec stands)

## 1. Overview / Goal

Change how the existing x-ray double-view quantity autofix saves its fix. Today it writes
`product_uom_qty: 2` directly on the `sale.order.line` record. It must instead send an
**order-level `sale.order/write`** replicating the exact JSON-RPC payload the Odoo UI sends
when a user edits a quotation — including the `order_line` update command (`[1, line_id, values]`),
the `[[5]]` clear commands on x2many fields, and the recomputed order totals. Reason: the
line-level write does not produce the right result on the hospital's customized Odoo 10.

## 2. Context (learned from interceptor captures)

Captured manual session (draft quotation SO411292, order id 152688, line 353002,
product `Lt.Ankle-AP/Lateral (Radiology)`, id 3799):

- The UI performs **onchange** calls (`sale.order/onchange`, `sale.order.line/onchange`)
  to compute previews — e.g. payment_type `cash` → `price_unit` 400 × qty 2 = 800;
  payment_type `insurance` → `price_unit` 300 × qty 2 = 600. These are previews only.
- The actual save is a single **`sale.order/write`** that carries only the changed fields
  plus `order_line` commands and totals:

```json
{
  "model": "sale.order",
  "method": "write",
  "args": [
    [152688],
    {
      "payment_type": "insurance",
      "order_line": [
        [1, 353002, {
          "procurement_ids": [[5]],
          "analytic_tag_ids": [[5]],
          "tax_id": [[5]],
          "invoice_lines": [[5]],
          "product_tmpl_id": 3801,
          "product_packaging": false
        }]
      ],
      "amount_untaxed": 600,
      "amount_total": 600,
      "total_outstanding_balance": 600
    }
  ],
  "kwargs": { "context": { "lang": "en_US", "tz": "Asia/Kathmandu", "uid": 9 } }
}
```

- The write does **not** carry `price_unit` / `price_subtotal` / `price_total` for a
  qty-only change; the server recomputes the stored computed fields
  (`price_subtotal`, `price_total`, `amount_untaxed`, `amount_total`) from the stored
  `price_unit`. The UI always passes the three order totals explicitly
  (`amount_untaxed`, `amount_total`, `total_outstanding_balance`) — the hospital Odoo's
  `write` trusts them, and `total_outstanding_balance` is a custom field that would not
  update on its own.
- `[5]` is Odoo's "clear all" command for x2many fields; the UI sends it for
  `procurement_ids`, `analytic_tag_ids`, `tax_id`, `invoice_lines` so the write replaces
  them cleanly.

## 3. Non-goals

- No change to the poller cadence, scope (`state = draft`), product list, or
  qty rule (`1 → 2` only).
- No merge / create / delete of records.
- No UI, no Bahmni-side changes.
- No hardcoded insurance/cash price rates in the extension — the price stays whatever is
  stored on the line (the server recomputes subtotals from it).

## 4. Architecture / Approach

Minimal change to `odoo-xray.js` (already a content script on `http://192.168.1.3:8069/web*`).
Same-origin JSON-RPC via the existing browser session; no credentials. The poller keeps
running `fixOnce()` on `POLL_MS` (60s).

### 4.1 Poll cycle (`fixOnce`) — changed steps

1. Search draft `sale.order` ids (unchanged, paginated by 80).
2. Collect all `order_line` ids (unchanged).
3. `read('sale.order.line', ids, {fields: [...]})` — **expanded fields**:
   `product_id`, `product_uom_qty`, `price_unit`, `discount`, `price_subtotal`,
   `product_tmpl_id`, `product_packaging`, `tax_id`, `order_id`.
4. Match x-ray lines at qty 1 (unchanged matching logic: `isXray(product_id[1])`).
5. **Group fixed lines by `order_id`.**
6. For each affected order:
   - Compute its totals from **all** of its lines (see 4.2).
   - **Guard:** if any line of the order has a non-empty `tax_id`, skip the whole order
     (console-log the skip) — client-side tax computation is out of scope, and writing
     wrong totals is worse than not fixing.
   - Send one `sale.order/write` with one `[1, line_id, {...}]` command per fixed line
     (multiple commands allowed in one call if an order has several x-ray lines at qty 1).
7. Console-log a short summary (orders / lines scanned / fixed this cycle). No UI.

### 4.2 Totals computation

Per line: `subtotal = price_unit × qty × (1 − discount/100)` (for fixed lines, qty = 2).

- `amount_untaxed = Σ subtotal` over all lines of the order.
- `amount_total = amount_untaxed` (guard guarantees no taxes; `amount_tax` = 0).
- `total_outstanding_balance = amount_total` (matches the UI's behavior on these draft
  unpaid orders).

### 4.3 Write payload (per order with fixes)

```json
sale.order/write [[orderId], {
  "order_line": [[1, lineId, {
      "product_uom_qty": 2,
      "procurement_ids": [[5]],
      "analytic_tag_ids": [[5]],
      "tax_id": [[5]],
      "invoice_lines": [[5]],
      "product_tmpl_id": <as read>,
      "product_packaging": <as read>
  }]],
  "amount_untaxed": <computed>,
  "amount_total": <computed>,
  "total_outstanding_balance": <computed>
}]
```

Context kwargs: `{ lang: "en_US", tz: "Asia/Kathmandu" }` (as today).

## 5. Components

- **`odoo-xray.js` only.** No manifest changes, no new files, no version bump (release
  flow handles that separately).

## 6. Safety / idempotency

- Only writes when `product_uom_qty == 1` → 2 for a known x-ray product. Lines already at
  2, or any other quantity, are untouched. Re-running is harmless.
- Scoped to `state = draft` only.
- No destructive operations (no create/unlink).
- Orders with taxed lines are skipped entirely.
- Multiple fixed lines in one order are batched into a single write.

## 7. Error handling

- Any RPC error → log (with `step` context as today), skip that cycle, keep polling.
- If totals computation fails or an order's lines can't be fully read, skip that order.
- No aggressive retries; the next poll re-evaluates state.

## 8. Testing

- Manual only, on the hospital LAN.
- Verify: with an Odoo tab open, create a draft Quotation with a double-view x-ray at
  qty 1 → within ~60s the order shows qty 2, `price_subtotal` = 2 × `price_unit`, and
  `amount_total` / `total_outstanding_balance` match the UI's numbers.
- Confirm via the existing `interceptor.py` capture tool that the extension's request
  body matches the captured UI `sale.order/write` shape.
- Confirm: a line already at 2 is untouched; a non-x-ray line is untouched; a confirmed
  order is untouched; an order whose lines include taxes is skipped.

## 9. Confirmed assumptions

- Scope: draft Quotations only.
- Qty rule: only `1 → 2`.
- Price stays as stored; no insurance/cash rates in the extension.
- Totals sent explicitly (matching the UI) and computed client-side from read fields,
  with a hard skip on any taxed order.
- Poll interval: 60s (`POLL_MS`).
