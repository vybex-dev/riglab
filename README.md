<div align="center">

# DPR-IQ

### Evidence-backed AI review of National Highway Detailed Project Reports

_Every page reviewed. Every discrepancy flagged. Every claim backed by evidence._

**NHAI Innovation Hackathon 8.0 — Automated DPR Review & Validation**

![Next.js](https://img.shields.io/badge/Next.js-16-black) ![TypeScript](https://img.shields.io/badge/TypeScript-strict-3178c6) ![Firebase](https://img.shields.io/badge/Firebase-Auth%20%7C%20Firestore-ffca28) ![LLM](https://img.shields.io/badge/LLM-Gemini%20%2B%20Qwen%20fallback-8e75ff) ![Status](https://img.shields.io/badge/status-working%20prototype-brightgreen)

</div>

---

> ### Judges: try it in one click
> Open the app and press **"Explore live demo (no login)"** on the sign-in page. It opens a shared test workspace preloaded with the **NH-753B** sample project, so you can see the dashboard, validation, map, review workflow and reports straight away. No Google account is needed.
>
> **Live demo:** https://dpr-iq.vercel.app

## Demo video

<div align="center">

[![DPR-IQ demo video](https://img.youtube.com/vi/OfAAjN962PM/maxresdefault.jpg)](https://www.youtube.com/watch?v=OfAAjN962PM)

▶️ **[Watch the demo on YouTube](https://www.youtube.com/watch?v=OfAAjN962PM)** (about 3 minutes)

</div>

The video follows the [demo walkthrough](#9-demo-walkthrough-about-3-minutes): upload and extraction, streaming validation, the evidence view, the map, the officer review workflow and the audit report export.

## 1. The problem

A National Highway DPR runs to thousands of pages: reports, technical schedules, BOQs, cost estimates and alignment files. Review is largely manual and sample-based, so:

- the whole submission cannot be read exhaustively;
- the quality of observations depends on the officer's workload and experience;
- IRC / MoRTH compliance is checked by hand against a moving body of references;
- BOQ errors, duplicate items and schedule mismatches often surface only during execution.

## 2. What DPR-IQ does

DPR-IQ reads a project's documents, extracts the facts that matter, runs **deterministic engineering checks** over them, and produces **structured observations that each cite their evidence**. It assists the reviewing officer; it does not replace them.

| NHAI requirement (hackathon notice)      | How DPR-IQ addresses it                                                                                                                                               |
| ---------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Automated information extraction         | PDF and Excel parsing, then LLM extraction of tables, chainages, structures, design parameters and BOQ items, with every value checked against the source page        |
| Technical validation against IRC / MoRTH | 45-rule data pack (IRC:73, IRC:38, IRC:SP:84, IRC:5, IRC:37, MoRTH) with unit normalisation, terrain / speed / lane conditions, hard vs advisory limits               |
| Technical schedule validation            | Chainage-normalised cross-checks across Schedules A / B / C / D, the DPR report and BOQ: chainage shifts, span and width mismatches, length totals, gaps and overlaps |
| Completeness and consistency             | Document-set completeness matrix, missing / TBD sections, partial-analysis warnings                                                                                   |
| Structured, evidenced observations       | Every finding carries document, page, extracted value, required value, code clause, severity, confidence and a suggested action                                       |
| Severity classification                  | Critical / Major / Minor / Advisory                                                                                                                                   |
| No unsupported assertions                | **"No quote, no finding"** gate: a finding is dropped unless its quote and numbers exist on the cited page                                                            |
| Assist the officer, not replace          | Accept / Reject / Edit workflow with reviewer name, timestamp and note; all findings are marked for review                                                            |

## 3. What makes it different

1. **Evidence gate, not a chatbot.** The model never decides alone. Findings must be grounded: every number and chainage in a quote must appear on the cited page, otherwise the finding is discarded. LLM-originated findings get lower confidence and can never be _Critical_.
2. **Deterministic first, LLM second.** Compliance maths (IRC thresholds, BOQ arithmetic, chainage matching) is plain code that is reproducible and testable. The LLM extracts text and adds secondary audit findings.
3. **Honest about uncertainty.** Confidence reflects how a finding was produced (source quote, derived value, LLM judgement, estimated geometry). Partially analysed documents are reported, and values the engine cannot evaluate safely go to a "needs manual check" advisory instead of a guess.
4. **Geometry from the alignment file.** Horizontal curves are fitted from the KMZ centre-line and compared with IRC:73 radii (ruling vs absolute minimum). Estimates are labelled as such, and the assumed design speed is disclosed.
5. **Measured, not claimed.** A seeded-defect evaluation harness ships with the repo (`npm run eval`).

## 4. Architecture

```mermaid
flowchart TD
    A[Upload: PDF / XLSX / KMZ] --> B[/api/documents/parse<br/>pdf-parse · xlsx/]
    B --> C[(Firestore<br/>documents + chunks)]
    C --> D[/api/documents/extract/]
    subgraph EXT [Extraction - bounded time and windows]
      D1[Tables] --- D2[Chainages · structures · design params] --- D3[Quantities · cost]
    end
    D --> EXT --> G[Grounding: values must exist on source page]
    G --> E[(Firestore<br/>extracted_data)]
    E --> F[/api/validation/stream - SSE/]
    subgraph VAL [Validators]
      V1[Completeness] --- V2[Technical · IRC rules + KMZ curves] --- V3[Schedule cross-check] --- V4[BOQ arithmetic]
    end
    F --> VAL --> Q{No quote,<br/>no finding}
    Q --> R[Dedup · confidence · consistency score]
    R --> S[Officer review: Accept / Reject / Edit]
    S --> T[Audit report: Excel · CSV · JSON · Markdown · print-to-PDF · share link · email]
```

**Stack:** Next.js 16 (App Router, Turbopack) · TypeScript · Tailwind CSS v4 · Zustand · Recharts · Leaflet · Firebase Auth + Firestore (+ Storage rules) · Google Gemini with a Qwen-on-Groq fallback · `pdf-parse`, `xlsx`, `jszip` + `fast-xml-parser`.

A deeper write-up (validation logic, limits) is in [`ARCHITECTURE.md`](ARCHITECTURE.md). The reviewable rule table is in [`docs/RULE_PACK_REVIEW.md`](docs/RULE_PACK_REVIEW.md).

## 5. Validation engine in detail

**Technical (IRC / MoRTH)**

- 45 rules, evaluated only when the terrain, lane count and design speed fit; the most specific matching rule wins.
- Hard limits raise a finding at the rule's severity; typical-practice ranges raise only an advisory.
- Handles units (`mm`/`m`/`km`, `km/h`, `%`, `MPa`, `M30`), `1 in N` gradients, ranges and `2 x 250` style values.
- Skips _existing-condition_ rows and hilly / built-up stretches that plain-terrain rules do not cover.
- Horizontal curves: ruling minimum (e.g. 360 m at 100 km/h) vs absolute minimum (next lower speed tier); radii between the two are advisories only.

**Schedule cross-check**

- Normalises `Km 128+450`, `Ch. 142.110` and similar notations, then matches structures within 50 m and reports shifts within 250 m.
- Compares span arrangements, widths, total lengths, and chainage gaps or overlaps.
- "Present in one schedule, absent in the other" is grouped per document pair and downgraded, because existing and proposed schedules legitimately differ.

**BOQ**

- Parses Indian number formats (`12,34,567.89`, Lakh, Crore, ₹/Rs/INR).
- Checks `quantity × rate ≈ amount`, flags duplicate items and priced items with a missing quantity or rate.
- Section and grand totals are flagged only when the extracted items already _exceed_ the stated total, since extraction keeps only the most significant lines.

**Scoring** — a 0–100 consistency score that falls steadily with severity-weighted findings and is scaled by how much of the expected document set and signal types were actually available.

## 6. Evaluation

`npm run eval` runs the deterministic engine on a clean NH-753B baseline plus **10 seeded defects** (curve radius, camber range, ruling gradient, bridge width, span mismatch, chainage shift, missing structure, chainage gap, BOQ arithmetic, duplicate BOQ item).

| Metric                         | Result                  |
| ------------------------------ | ----------------------- |
| Clean-baseline false positives | 0                       |
| Seeded defects detected        | 10 / 10                 |
| Precision / Recall / F1        | 90.9 % / 100 % / 95.2 % |

> The seeded set is synthetic and small. Treat these figures as a regression test for the engine, not as accuracy on real DPRs. Accuracy on real submissions depends on extraction quality and on expert verification of the rule pack.

## 7. Security and data handling

- Every API route requires a Firebase ID token and is rate-limited per user, with request-size caps.
- Firestore and Storage rules enforce per-owner access; ownership cannot be re-assigned.
- LLM keys stay server-side (Gemini key sent in a header, not a URL). Uploaded PDFs and the sample alignment are not served as public static files.
- Outbound document fetches are restricted to allow-listed storage hosts without redirects; KMZ parsing has a zip-bomb guard.
- The developer-only ingest console needs `INGEST_SECRET`, and in production also `ENABLE_ADMIN_INGEST=1`.

## 8. Getting started

**Prerequisites:** Node.js 20+, a Firebase project (Google **and Email/Password** sign-in enabled, Firestore), and a Gemini API key. A Groq key is optional (fallback).

```bash
git clone https://github.com/vybex-dev/dpr-iq.git && cd dpr-iq
npm install
cp .env.example .env.local      # fill in the values
npm run dev                     # http://localhost:3000
```

Deploy the security rules once:

```bash
firebase deploy --only firestore:rules,storage
```

### Judge / demo access

The sign-in page has an **Explore live demo (no login)** button. It signs in to a shared account (`judge@dpr-iq.demo` by default, created on first use) and loads the NH-753B sample project once. The credentials are public by design and the account only holds sample data. To enable it, turn on the **Email/Password** provider in Firebase Console → Authentication → Sign-in method. Because the account is shared, all judges see the same workspace.

### Environment variables

| Variable                                                                                  | Purpose                                                                    |
| ----------------------------------------------------------------------------------------- | -------------------------------------------------------------------------- |
| `NEXT_PUBLIC_FIREBASE_*`                                                                  | Firebase web-app configuration                                             |
| `GEMINI_API_KEY`, `GEMINI_MODEL`                                                          | Primary LLM (default `gemini-3.8-flash`)                                   |
| `GROQ_API_KEY`, `GROQ_MODEL`                                                              | Fallback LLM (Qwen models only)                                            |
| `LLM_TIMEOUT_MS`, `LLM_MAX_RETRIES`                                                       | Per-call timeout and retries                                               |
| `EXTRACT_MAX_WINDOWS`, `EXTRACT_WINDOW_CHARS`, `EXTRACT_CONCURRENCY`, `EXTRACT_BUDGET_MS` | Per-document extraction limits                                             |
| `RESEND_API_KEY`, `RESEND_FROM_EMAIL`                                                     | Optional: emailing reports                                                 |
| `NEXT_PUBLIC_DEMO_EMAIL`, `NEXT_PUBLIC_DEMO_PASSWORD`                                     | Optional: credentials of the shared judge/demo account (defaults built in) |
| `INGEST_SECRET`, `ENABLE_ADMIN_INGEST`                                                    | Optional developer ingest console                                          |
| `DPR_IQ_DEV_AUTH_BYPASS=1`                                                                | Local development without Firebase credentials only; ignored in production |

### Useful commands

```bash
npm run eval          # seeded-defect evaluation of the deterministic engine
npm run validate      # validate already-extracted data from the command line
npm run ingest:dry    # dry run of the bulk PDF ingest tool (developer only)
npm run lint
npm run build
```

## 9. Demo walkthrough (about 3 minutes)

1. **Sign in** with **Explore live demo (no login)** (or Google) and open the seeded **NH-753B** project. To start from scratch, create a project and upload Schedule A, Schedule B, the DPR report and the BOQ.
2. **Run extraction** on each document and watch tables, chainages, structures and parameters appear.
3. **Run validation.** Findings stream in by stage: completeness → technical → schedule → quantity.
4. **Open a finding.** The evidence view shows the source PDF page (or, when the original PDF is not stored, the page text saved at parse time with the quoted evidence highlighted), the extracted value, the required value, the clause and a suggested action.
5. **Map view.** Inspect the alignment and the curves flagged from the KMZ.
6. **Review as an officer.** Accept, reject or edit a finding with a note.
7. **Generate the audit report** and export it (Excel, CSV, JSON, Markdown or print to PDF) or share a link.

## 10. Repository layout

```
app/                  Next.js routes (dashboard UI + /api routes)
components/           UI: dashboard, documents, validation, map, report
hooks/                useValidationStream (SSE client)
lib/ai/               extractors, validators, IRC rule pack, grounding, LLM wrappers
lib/map/              KMZ/KML parsing and horizontal-geometry analysis
lib/server/           auth, rate limiting, request guards
lib/firebase/         client config, Firestore access, authenticated fetch
lib/export/           Excel / CSV / JSON / Markdown report exporters
data/                 sample alignment (KMZ), served only through an authenticated route
scripts/              evaluation, ingest and validation tooling
docs/                 rule-pack review sheet
```

## 11. Known limitations

- **Scanned PDFs** without a text layer are not read; they need OCR before upload.
- **KMZ gives horizontal geometry only.** The sample has no elevation, so vertical curves and gradients cannot be derived from it. Curve radii are polyline estimates (about 100 m point spacing) and are labelled as such.
- **The IRC rule pack is a draft.** Limits and clause numbers were transcribed manually and must be verified by a highway engineer; see `docs/RULE_PACK_REVIEW.md`.
- **Large documents are sampled.** Extraction is bounded by window count and a time budget; coverage is reported per document and raised through `EXTRACT_*` settings.
- **Drawings / GADs are not interpreted.** Only text and tables are analysed.
- **Source PDFs are not stored for the demo project.** The evidence view falls back to the stored page text. To show the original PDF page, place the sample PDFs where `/api/documents/pdf` can read them (the NHAI folder layout next to the project when running locally).
- **The shared demo account is open to every reviewer**, so changes one judge makes are visible to the others.
- **Share links** are stored in a temporary folder and are not durable on serverless hosting without a database.

## 12. Roadmap

- OCR and vision extraction for scanned pages, drawings and GADs.
- Expert-verified, versioned rule packs with a clause library that tracks NHAI / MoRTH circulars.
- Elevation-aware alignment checks (vertical curves, gradients) from DEM or profile data.
- Durable share links and an audit trail in Firestore; role-based reviewer assignment.
- Larger benchmark of real, officer-annotated DPRs to measure precision and recall properly.

## 13. Team

| Name        | Role       |
| ----------- | ---------- |
| Harsh Yadav | Full-stack |

---

<div align="center">
<sub>DPR-IQ is a decision-support prototype. All machine-generated findings are for review by NHAI officers and domain experts.</sub><br/>
<sub>Powered by <a href="https://vybex-dev.vercel.app">VYBEX</a></sub>
</div>
