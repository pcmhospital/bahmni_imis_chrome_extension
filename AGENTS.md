# AGENTS.md

Unpacked Manifest-V3 Chrome extension for the PCM hospital network. No build step, no
`package.json`, no tests, no dependencies — plain vanilla JS loaded via `chrome://extensions` → Load unpacked.

## Layout

- `content.js` / `content.css` — Bahmni side. Content script on
  `https://192.168.1.3/bahmni/registration/*`: injects the "IMIS Sync" nav item, reads the
  NHIS field, fetches the same-origin PHP endpoints (`/insurance/Eligibility.php`,
  `/insurance/Patient.php`), renders the overlay, syncs form fields, and shows Odoo IPD
  claim consolidation.
- `odoo-xray.js` — Odoo side (Quotations). Content script on
  `http://192.168.1.3:8069/web*`: polls draft `sale.order` quotations every 60s and sets
  `product_uom_qty` to 2 for lines whose product is a known double-view X-ray (name list
  in-file). Same-origin JSON-RPC via the browser session; no UI.
- `odoo-merge.js` — Odoo side (Claims). Content script on
  `http://192.168.1.3:8069/web*`: injects a "Merge" button in the `insurance.claim` list
  view that merges selected claims into the first record, summing claim-line quantities per
  item code. Self-detects the claim list, uses relative same-origin JSON-RPC, and reads its
  behavior (delete-others / recompute-amount / draft-only) from `chrome.storage.local` set
  on the Options page. Destructive: unlinks or empties the other claims after consolidation.
- `options.html` / `options.js` — Options page for the claim merger; persists the Option
  Set to `chrome.storage.local` under key `options`.
- `odoo-confirm-gate.js` — Odoo side (Sale Order). Content script on
  `http://192.168.1.3:8069/web*`: injects a green **Check Eligibility & Co-payment**
  button (`.imis-check-apply-btn`) next to the native Confirm Sale button. Clicking
  it runs a 2-step chain: (1) `sale.order.check_eligibility`, (2)
  `sale.order.action_update_co_payment` (always called after eligibility passes —
  this is what sets `co_payment=true` and `ten_percent_total`). The full API
  response from each step is shown in a styled banner (`#imis-result-banner`).
  No auto-confirm or reload — the user sees the result and proceeds manually.
- `specs/` — Spec Kit artifacts (spec/plan/tasks) for new features, e.g.
  `001-confirm-sale-eligibility-gate/`.
- `background.js` — MV3 service worker with two jobs: (1) XML-RPC proxy to Odoo
  (`/xmlrpc/2/`) for `content.js`, which cannot reach Odoo directly; (2) self-update check.
  Message contract with `content.js`: `odooFindPartner`, `odooFindClaims`, `odooConsolidate`,
  `odooConsolidateByIds` (all async; handler must `return true`).
- `manifest.json` / `version.json` — versions must match.

## Gotchas

- **README and `docs/` design spec are stale — trust the code.** They describe an old
  updater (jsDelivr CDN, 240-min alarm, UPD badge, notifications). Real behavior in
  `background.js`: poll the bundled `version.json` every 2 minutes (`shareCheck` alarm),
  `chrome.runtime.reload()` when a newer version is published. The spec also claims
  "no background page", now false.
- **Claim-merge logic**: `odoo-merge.js` is the canonical claim merger — it injects the
  "Merge" button into the `insurance.claim` list view, merges the checkbox-selected rows
  into the first, summing claim-line quantities grouped by `imis_product_code` (fallback
  `product_id`), then unlinks or empties the other claims per the Options setting. It is
  **destructive** — do not "simplify" it without preserving the merge-key and
  delete/empty behavior. (Older notes referenced consolidation helpers in `background.js`;
  as of the current `background.js` that file only polls `version.json`, so any such code
  is gone.)
- **Hardcoded Odoo credentials** (`ODOO_USER`/`ODOO_PASS`, db `odoo`, `http://192.168.1.3:8069`)
  and `currency_id: 121` (NPR) are baked into `background.js`. Do not log the credentials;
  don't externalize them without a plan.
- **Release flow**: bump `manifest.json` → GitHub release tagged `v{version}` → attach a
  zip named exactly `IMIS-Sync-Extension.zip` (the workflow hardcodes this name; the
  README's `myext-{version}.zip` instruction is wrong) →
  `.github/workflows/release.yml` rewrites `version.json` in `main` (changelog = release
  body). Never hand-edit `version.json`; CI overwrites it on each release.
- **Testing is manual only**, on the hospital LAN: both content scripts match exclusively
  `192.168.1.3` hosts, so nothing is exercisable off-network. No test runner, linter, or
  typecheck exists — don't introduce tooling assumptions.
- **Style**: `background.js` and `odoo-merge.js` are ES5-ish IIFEs (`var`, `"use strict"`,
  single file, no imports — MV3 service workers and content scripts ship un-bundled).
  `content.js` mixes in `const`/`let`. Keep per-file style, zero dependencies, and every
  injected class/ID prefixed `imis-` (surrounding styles belong to Angular/Bahmni/Odoo).
- **SPA quirks**: Bahmni's Angular header re-renders on navigation and drops the injected
  button — the polling + MutationObserver re-injection in `content.js` is intentional, not
  a bug. The NHIS input's element ID is literally `"NHIS Number"` (contains a space).
- The repo is `IMIS-Sync-Extension/` itself (origin `git@github.com:pcmhospital/bahmni_imis_chrome_extension.git`,
  branch `main`). The sibling `../IMIS-Sync-Extension.zip` is a build snapshot of the
  working tree — it goes stale on every edit, rebuild it for releases.