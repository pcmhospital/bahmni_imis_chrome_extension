# Design Spec: Automatic X-ray Double-View Quantity Fix (Odoo)

- **Date:** 2026-08-12
- **Status:** Approved — pending implementation
- **Component:** IMIS Sync Chrome extension (Odoo side, re-added)

## 1. Overview / Goal

Automatically keep Odoo **Sale Order Quotations** (draft `sale.order`) correct by
ensuring that any line whose product is a known **double-view / IMIS X-ray** has its
quantity set to **2** (from 1). The extension polls Odoo on an interval and fixes
matching lines with **no human interaction**.

## 2. Context

- The hospital runs Odoo 10.0 at `http://192.168.1.3:8069`.
- Users create Quotations that include Radiology X-ray line items. Double-view X-rays
  (e.g. `Lt.Ankle-AP/OBLIQUE`) should be billed at quantity 2 (two views) but are often
  entered as quantity 1 by mistake.
- There is **no programmatic flag or ID** for these products. Recognition is by an
  **explicit product-name list** maintained inside the extension.
- The user currently does this by hand via Odoo JSON-RPC (`/web/dataset/call_kw`) using
  the browser session. The extension automates exactly that call pattern.

## 3. Non-goals

- No merge / create / delete of records (unlike the old Merge Claims feature).
- No UI button, badge, toast, or popup.
- No Bahmni-side changes.
- No handling of confirmed/sale orders — only draft Quotations.

## 4. Architecture / Approach

Re-add an Odoo **content script** (`odoo-xray.js`) matched to
`http://192.168.1.3:8069/web*`. It runs a `setInterval` poller while any Odoo tab is
open. All Odoo calls are **same-origin JSON-RPC** (`POST /web/dataset/call_kw/<model>/<method>`)
using the existing browser session cookie — **no stored credentials**. This is consistent
with the user's manual method and avoids reintroducing the hardcoded Odoo login that was
removed in the prior cleanup.

**Rationale (approach #1 over background poller):** matches the manual workflow, requires
zero secrets, and is the smallest change. Trade-off: requires an Odoo tab to be open,
which is acceptable on the hospital LAN where Odoo stays open. (If 24/7 polling without an
open tab is needed later, revisit the background-credentials approach.)

## 5. Components

- **manifest.json** — re-add a `content_scripts` entry for the Odoo origin pointing at
  `odoo-xray.js` (no CSS file needed). Re-add host permission `http://192.168.1.3:8069/*`
  for parity with the original setup.
- **odoo-xray.js** (new file) containing:
  - `XRAY_PRODUCTS` — constant array of the ~80 known product names (Section 7).
  - `POLL_MS` — poll interval constant (default `60000`).
  - `odooCall(model, method, args, kwargs)` — POST `/web/dataset/call_kw/<model>/<method>`
    with the JSON-RPC envelope from the user's manual example; returns `result`, or throws
    on an `error` object.
  - `normalize(name)` — trim, lowercase, collapse internal whitespace.
  - `isXray(name)` — normalized exact match against `XRAY_PRODUCTS`, or prefix match
    (`name === entry` OR `name.startsWith(entry + " ")` OR `name.startsWith(entry + "(")`)
    to tolerate `(Radiology)` / `(All Product)` suffixes and spacing variants such as
    `Lt.Leg-AP/OBIQUE`.
  - `fixOnce()` — one poll cycle (Section 6).
  - On load: `setInterval(fixOnce, POLL_MS)`.

## 6. Poll cycle (`fixOnce`)

1. `search_read('sale.order', [['state','=','draft']], {fields:['order_line'], limit:80, offset:N})`
   — paginate (increase `offset` by 80 each pass) until no more draft Quotations remain.
2. Collect all `order_line` IDs across the fetched Quotations.
3. `read('sale.order.line', ids, {fields:['product_id','product_uom_qty']})`.
4. For each line: if `product_id[1]` (product display name) is an X-ray per `isXray` **and**
   `product_uom_qty == 1`, record its id.
5. For each recorded id, `write('sale.order.line', [id], {'product_uom_qty': 2})`
   (sequential writes; a multi-call batch is optional).
6. Console-log a short summary (lines scanned / fixed this cycle). No UI.

## 7. X-ray product list (authoritative match set)

```
Lt.Ankle-AP/Lateral
Lt.Ankle-AP/OBLIQUE
Lt.Ankle-MORTISE VIEW
Lt. AP/Mortise View
Lt.Elbow-AP/Lateral
Lt.Elbow-AP/OBLIQUE
Lt.Femur-AP/Lateral
Lt.Foot-AP/Lateral
Lt.Foot-AP/OBLIQUE
Lt.Foot Calcaneus
Lt.Foot Toe-AP/Lateral
Lt.Foot Toe-AP/OBLIQUE
Lt.ForeARM-AP/Lateral
Lt.Hand Finger-PA/Lateral
Lt.Hand Finger-PA/OBLIQUE
Lt.Hand-PA/Lateral
Lt.Hand-PA/OBLIQUE
Lt.Hip-AP/Lateral
Lt.Humerus-AP/Lateral
Lt.Knee-AP/Lateral
Lt.Knee-AP/Lateral (Radiology)
Lt.Knee-AP/Lateral (Radiology) (All Product)
Lt.Knee AP Standing
Lt.Knee Skyline (Patella)
Lt.Leg-AP/Lateral
Lt.Leg-AP/OBIQUE
Lt.Shoulder-AP/Axial
Lt.Shoulder-AP/Lateral
Lt.Shoulder Clavicle-AP
Lt.Shoulder Scapula-LATERAL
Lt.Shoulder Scapula-PA
Lt.Wrist AP Ulna Deviated View
Lt.Wrist-PA/Lateral
Lt.Wrist-PA/OBLIQUE
LS-Spine AP/Lateral
Rt.Ankle-AP/Lateral
Rt.Elbow-AP/Lateral
Rt.Femur-AP/Lateral
Rt.Foot-AP/Lateral
Rt.Foot Toe-AP/Lateral
Rt.ForeARM-AP/Lateral
Rt.Hip-AP/Lateral
Rt.Humerus-AP/Lateral
Rt.Knee-AP/Lateral
Rt.Knee-AP/Lateral (Radiology) (All Product)
Rt.Leg-AP/Lateral
Rt.Shoulder-AP/Lateral
Skull-AP/Lateral
Skull Mandible-AP/Lateral
Skull-Maxilla AP/Lateral
Skull Nasal-AP/Lateral
Soft Tissue Neck-AP/Lateral
Spine Cervical-AP/Lateral
Spine Lumbar-AP/Lateral
Spine Sacrum-AP/Lateral
Spine Thoracic-AP/Lateral
Chest-PA/LATERAL
Rt.Hand Finger-PA/Lateral
Rt.Hand Finger-PA/OBLIQUE
Rt.Hand-PA/Lateral
Rt.Hand-PA/OBLIQUE
Rt.Wrist-PA/Lateral
Rt.Wrist-PA/OBLIQUE
Skull Sinus-PA/Lateral
```

## 8. Safety / idempotency

- Only writes when `product_uom_qty == 1` → 2. Lines already at 2 are skipped; lines at
  any other quantity are left alone. Re-running is harmless.
- Scoped to `state = draft` only — finalized orders are never touched.
- No destructive operations (no create/unlink).
- Idempotent by construction.

## 9. Error handling

- If an RPC returns an `error` object, log it and skip that cycle; keep polling.
- If `search_read` / `read` / `write` throws (network / timeout), catch, log, and continue
  on the next interval.
- No aggressive retries; the next poll re-evaluates state.

## 10. Testing

- Manual only, on the hospital LAN (per repo policy — nothing runs off-network).
- Verify: with an Odoo tab open, create/observe a draft Quotation containing
  `Lt.Ankle-AP/OBLIQUE` at qty 1 → within ~60s it becomes 2.
- Confirm: a line already at qty 2 is not touched; a non-list product is untouched; a
  confirmed/sale order is untouched.
- Temporary `console.log` of matched/fixed ids during verification; keep at debug level.

## 11. Confirmed assumptions

- Scope: draft Quotations only.
- Qty rule: only `1 → 2`.
- Poll interval: 60s default (tunable via `POLL_MS`).

## 12. Out-of-scope follow-ups

- If always-on polling without an open Odoo tab is later required, revisit the
  background-service-worker + credentials approach (approach #2 from design discussion).
