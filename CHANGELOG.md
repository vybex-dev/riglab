# Changelog

All notable changes to riglab are recorded here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses [Semantic Versioning](https://semver.org/). How to cut a release: [docs/release.md](docs/release.md).

## [Unreleased]

### Added

- Custom courses: chain flat, stairs, slope, mountain and rough pieces with wet-floor patches; course crash reports (v2) with triage (`needs_practice`, `cant_see`, `stretch`, `beyond_robot`); **Re-run all course crashes**; a Python builder that reproduces the browser's ground exactly (`ground_hash`), and course tiles in the training mix.
- `schema/course.schema.json`: one schema for the Course format, written from `web/src/course.ts` by `web/tools/course_schema.mjs` and checked from both TypeScript and Python (`tests/course_schema.py`).
- Relay hardening: optional signed token (`TOKEN_SECRET`, 5-minute HMAC tied to the site origin) and optional Cloudflare Turnstile check (`TURNSTILE_SECRET`) on the AI relay Worker, with a client that fetches and sends the token. Both are off until their secrets are set.
- `semver` for every entry in `policies/policies.json`, and a test that checks the list.
- `CONTRIBUTING.md`, `CODE_OF_CONDUCT.md`, `SECURITY.md`, issue templates, a pull request template, two guided walkthroughs, and release docs.
- `CITATION.cff` and `.zenodo.json`.
- A `Release` workflow (tag push) that runs CI, checks the versions agree and publishes a GitHub Release with the policies, score cards and schemas; `schema/challenge.schema.json` with a Python-vs-TypeScript trained-range check; walkthroughs for adding a course piece and a terrain type.

### Fixed

- `ci.yml` was not valid YAML (an unquoted `:` in a job name), which made the Publish site workflow fail before running any job.

### Notes

- Policy v1 (`1.0.0`) scores walk 99.6 %, slope 98.0 %, stairs 96.4 %, mountain 79.8 % on the frozen 500-case sets.
