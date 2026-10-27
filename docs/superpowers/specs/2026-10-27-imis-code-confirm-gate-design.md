# Design Spec: IMIS Code Confirm Gate (Odoo)

- **Date:** 2026-10-27
- **Status:** Approved — pending implementation
- **Component:** IMIS Sync Chrome extension (Odoo side, new `odoo-confirm-gate.js`)

## 1. Overview / Goal

On the Odoo Sale Order **Quotation** form, block confirming an **insurance** order whose
lines contain a product without an IMIS item `code`. The native **Confirm Sale** button is
disabled, and a banner names the test(s) that are not in Insurance. Once every product line
has a code (or the order is no longer insurance / no longer confirmable), the button is
re-enabled and the banner removed.

## 2. Context (captures)

- RPC read of `sale.order.line` (the form's own read) includes the custom `code` field:
  one line has `"code": false` (`Dengue (Panel)`, `payment_type: "insurance"`), another has
  `"code": "LAB29"` (`CBC (Coulter counter) (Panel)`). A live form capture shows
  `Scrub Typhus Test (Test)` with an empty Code cell on an INSURANCE quotation.
- Form DOM (hospital Odoo 10, `.o_form_view.o_sale_order`):
  - Confirm Sale is **two** buttons in `<header>`, both class `o_sale_confirm`
    (`btn btn-sm btn-primary o_sale_confirm o_form_invisible` for one state,
    `btn btn-sm o_sale_confirm` for the visible one). No `name` attribute.
  - The `<header>` also contains the existing server-module buttons
    (Check Eligibility / Apply Co-Payment / Latest Prescription) — not touched.
  - Order-level Payment Type displays the selection label `INSURANCE`; the stored value in
    RPC is lowercase `insurance`.
- `code` is readonly in the form — it comes from the IMIS product mapping server-side.
  The remedy for a blocked order is: map the product in IMIS, remove the line, or switch
  Payment Type to cash.

## 3. Non-goals

- No server-side enforcement (a durable follow-up would be raising in the Odoo module's
  confirm action; the extension gate is advisory and client-side only).
- No change to `odoo-xray.js` / `odoo-merge.js` / Bahmni side.
- No new eligibility RPC chain — Check Eligibility / Apply Co-Payment already exist in the
  Odoo module's form.

## 4. Architecture / Approach

New content script `odoo-confirm-gate.js`, matched to `http://192.168.1.3:8069/web*`
(`document_idle`), registered in `manifest.json` as a third content-script entry.
ES5-ish IIFE (repo style), same-origin `call_kw` JSON-RPC via the browser session
(same `odooCall` helper as `odoo-xray.js`), injected IDs/classes prefixed `imis-`,
styles injected inline (as `odoo-merge.js` does — no CSS file entry).

## 5. Poll cycle (`checkOnce`, every `POLL_MS` = 3000 ms, plus `hashchange`)

1. Parse `location.hash` into `{model, id}`. If `model !== "sale.order"` or no id →
   `clearGate()`, no RPC.
2. `read('sale.order', [id], fields: [state, payment_type, order_line])`.
   If `state` is not `draft`/`sent`, or `normalize(payment_type) !== "insurance"` →
   `clearGate()`.
3. `read('sale.order.line', [order_line ids], fields: [code, name, product_id])`.
4. A line **blocks** when it has a product (`product_id` truthy) and `code` is
   false / empty / whitespace-only. Lines without a product are ignored.
5. Any blocking line → `applyGate(lines)`; otherwise → `clearGate()`.

## 6. UI behavior

- `applyGate`: disable every `header button.o_sale_confirm` (both state instances —
  they share the class; the hidden one is disabled too so a state flip never reveals an
  enabled button). Add a tooltip title explaining the block.
- Banner `#imis-gate-banner` inserted immediately after `</header>` (before
  `.o_form_sheet_bg`): "Confirm blocked — test(s) not in Insurance: " + product display
  names (`product_id[1]`), first 5 listed, then "+N more". Styled inline (red bar).
- `clearGate`: remove banner, re-enable only the buttons this script disabled, restore
  titles.
- Capture-phase `document` click guard: while the gate is active, any click on
  `.o_sale_confirm` is `preventDefault` + `stopPropagation` and the banner is refreshed —
  closes the window where Odoo re-renders the header between polls.
- Conditions clearing (code added server-side, payment type changed, order confirmed,
  navigated away) re-enable within one poll cycle.

## 7. Safety / idempotency

- All RPCs are reads; the extension only toggles DOM state it owns. Re-applying per poll
  is harmless.
- **Fail-open** on RPC errors: log a console warning and clear the gate — a transient
  network failure must never lock staff out of confirming.
- **Staleness:** the gate reflects the last *saved* state; a test added and confirmed
  within one poll interval (~3 s) can slip through. Documented limitation; server-side
  enforcement is the durable fix (non-goal above).

## 8. Testing (manual, LAN — repo policy)

- Insurance quotation containing `Scrub Typhus Test (Test)` (no code): Confirm disabled
  with tooltip, banner names the test, within ~3 s of opening the form.
- Insurance quotation where all lines have codes (e.g. CBC `LAB29`): button enabled,
  no banner.
- Cash quotation with uncoded products: never gated.
- Save after switching Payment Type INSURANCE → cash: gate clears within ~3 s.
- Confirmed order (state = sale): no gate.
- Navigate away to another model/menu: banner removed, button re-enabled.
- `node --check odoo-confirm-gate.js` as the automated gate (no test runner per AGENTS.md).

## 9. Confirmed assumptions

- Gate scope: insurance orders only (user-confirmed; mirrors the X-ray rule).
- Blocking rule: any product line without a code blocks (user-confirmed).
- Button is disabled/greyed (with tooltip), not removed from the DOM; hiding entirely is a
  one-line variant if preferred.

## 10. Housekeeping folded into this feature

- Delete the orphaned `odoo-onebutton.css` (unreferenced by manifest or any script; the
  styles here are injected inline).
- Update the `AGENTS.md` `odoo-confirm-gate.js` bullet to describe this behavior (it
  currently describes an eligibility-chain feature that does not exist).
- Extend the manifest description with one clause about the confirm gate.
- No version bump: folds into the in-flight 1.2.0 working-tree change.
