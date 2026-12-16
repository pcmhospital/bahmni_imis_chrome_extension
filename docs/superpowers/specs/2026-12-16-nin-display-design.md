# Design Spec: NIN Display on IMIS Sync (Bahmni)

- **Date:** 2026-12-16
- **Status:** Approved — pending implementation
- **Component:** IMIS Sync Chrome extension (Bahmni side, `content.js` / `content.css`)

## 1. Overview / Goal

When staff click **IMIS Sync** on Bahmni Registration, the overlay already shows
eligibility and patient details. Add the beneficiary's **National Identity Number (NIN)**
to that overlay: show the 10-digit NIN when IMIS has one, and a clear warning when it is
missing. Per the HIB notice, NIN is mandatory for service from **Poush 1, 2083 BS**;
beneficiaries without a NIN must be sent to have it updated in IMIS at registration.

**Display only.** This spec does not call the NIN Update API and does not allow editing
or submitting a NIN.

## 2. Context (live captures, 2026-12-16)

- The NIN is already returned by `GET /insurance/Patient.php?identifier=<nhis>` — the
  request `content.js` already makes. **No new endpoint, no credentials, no CORS work.**
- Location in the FHIR Bundle:

  ```
  entry[0].resource.extension[]
    └─ { url: "https://hib.gov.np/fhir/FHIE+extension+Profile+NIN", valueString: "<NIN or empty>" }
  ```

- Observed on the LAN with HIB test bima numbers:
  - `009593953` → `valueString: "2192298235"` (valid 10-digit NIN)
  - 15 other test numbers → `valueString: ""` (missing)
- `Eligibility.php` contains no NIN (top-level keys only: `eligibility`, `coPayment`,
  `diseaseCode`, `diseaseName`).
- Unknown identifier (e.g. `0000000000`) returns
  `{ resourceType: "OperationOutcome", issue: [...] }` with no `entry`; `parsePatient()`
  already returns `null` in that case.
- The existing helper `getExtensionValue(extensions, pattern)` returns
  `valueString` only when truthy, else `""` — so an empty or absent NIN extension yields
  `""` naturally.
- HIB doc rule (quoted): *"If a beneficiary already has a valid 10-digit NIN (non-empty
  value) in the /Patient/ API response, there is no need to submit a separate NIN update
  request. Only beneficiaries whose NIN is missing should be processed through the NIN
  Update API."* — consistent with this display-only feature.

## 3. Non-goals

- No call to `POST .../api_fhir/nin-update/` (live or test), no Basic Auth, no
  `remote-user` header, no credentials or storage anywhere.
- No Options page / popup changes, no new permissions, no background.js changes.
- No NIN field in form-field sync (`SYNC_FIELD_SPECS` unchanged) — Bahmni has no NIN
  input to fill.
- No blocking of eligibility display or of Sync All when NIN is missing.

## 4. Data change (`content.js` → `parsePatient`)

Add one field to the returned patient object:

```js
nin: (getExtensionValue(r.extension, /Profile\+NIN/i) || "").trim()
```

- Pattern is `/Profile\+NIN/i` — specific to the NIN extension; no other observed
  extension URL contains `NIN`.
- Missing extension or empty `valueString` → `""`.
- Nothing else in `parsePatient` or `parseEligibility` changes.

## 5. UI behavior (`renderOverlay`)

The NIN is the **third row of the patient info grid** — a cell spanning the two card
columns to the right of the photo (`grid-column: 2 / span 2`), with the photo spanning
all three rows (`grid-row: 1 / span 3`). Four states, classified from `patient` and
`patient.nin`:

| Condition | Class | Text |
|---|---|---|
| `patient === null` (no `entry` in Patient response — unknown NHIS) | `imis-nin imis-nin-none` | `NIN: —` (neutral; do **not** claim "missing" when IMIS has no record) |
| `/^\d{10}$/.test(nin)` | `imis-nin imis-nin-ok` | `NIN: 2192298235` |
| `nin === ""` | `imis-nin imis-nin-missing` | `NIN ID is Missing` |
| non-empty and not 10 digits | `imis-nin imis-nin-warn` | `NIN: <value> — not a valid 10-digit NIN` |

- Built with the existing `el(tag, className, text)` helper (textContent only — no
  `innerHTML` for the NIN value).
- The missing-state text is a static string; no values interpolated.
- Location: appended as the last cell of the patient grid (`grid.appendChild(ninCell)`),
  after the four info cards; the grid is then appended to the body before the status row.

## 6. CSS (`content.css`)

New rules, all `imis-` prefixed, matching the existing tinted-card style used by
`.imis-status-row` (rounded corners, light background, subtle border, small padding):

- `.imis-grid` — `grid-template-columns: 120px 1fr 1fr; gap: 8px; margin-bottom: 12px;`
  (photo column narrowed from `repeat(3, 1fr)` so the 1/1 photo no longer stretches the
  cards to ~93px per row); `.imis-photo` changed to `grid-row: 1 / span 3`, `padding: 0`,
  `overflow: hidden`, `position: relative`.
- `.imis-photo img` and `.imis-avatar` — fill the whole tall photo cell edge-to-edge:
  `position: absolute; inset: 0; width: 100%; height: 100%; object-fit: cover` (square
  `aspect-ratio: 1 / 1` removed), so the photo stretches to the cell bounds with no grey
  bands above/below or beside it.
- `.imis-card` — padding reduced to `6px 10px`, `min-height` removed, content vertically
  centered (`display: flex; flex-direction: column; justify-content: center`).
- `.imis-nin` — grid cell: `grid-column: 2 / span 2; display: flex; align-items: center;`
  border-radius `4px`, padding `6px 12px`, `font-weight: 600`, `font-size: 14px`.
- `.imis-nin-ok` — green tint (e.g. background `#e8f5e9`, text `#1b5e20`, border
  `#c8e6c9`).
- `.imis-nin-missing` — red tint (e.g. background `#fdecea`, text `#b32727`,
  border `#f5c6cb`).
- `.imis-nin-warn` — amber tint.
- `.imis-nin-none` — neutral grey.
- Existing selectors not listed above are unchanged.

## 7. Safety / edge cases

- Display-only: no network request is added; the only fetch remains the existing
  `Patient.php` call.
- If `Patient.php` fails, the existing error path (`showOverlayError`) is unchanged and
  no NIN strip renders.
- NIN value is rendered via `textContent` (no HTML injection surface).
- Overlay re-render / double-click behavior is unchanged from the existing code.

## 8. Testing (manual, LAN — repo policy)

- NHIS `009593953` (test bima with NIN): overlay shows green strip
  `NIN: 2192298235`.
- NHIS `779787470` (test bima without NIN): overlay shows the red missing strip
  `NIN ID is Missing`.
- NHIS `0000000000` (unknown): overlay shows neutral `NIN: —`, no false "missing"
  warning.
- NHIS whose Patient response has a malformed non-10-digit NIN value: amber warn strip.
- `Patient.php` unavailable/error: existing error message still shown, no NIN strip.
- Check Eligibility / Co-Payment / Disease pills and balances are unaffected visually.
- `node --check content.js` as the automated gate (no test runner per AGENTS.md).

## 9. Confirmed decisions

- Scope: display only — no NIN update from the extension (user-confirmed).
- Placement: dedicated NIN cell as row 3 of the patient info grid, spanning the two card
  columns beside the photo (per user sketch, final layout).
- Source: existing `Patient.php` response; no direct IMIS API call (confirmed by live
  capture).
- No version bump: folds into the in-flight 1.2.0 working-tree change.

## 10. Follow-up (not in this spec)

- NIN Update API (`POST .../api/api_fhir/nin-update/`) — a separate spec when approved;
  would need credentials handling (Options page / `chrome.storage.local`, never source),
  background proxy (content script cannot cross-origin fetch), and a hard guard that it
  is only callable when the NIN is currently empty.
