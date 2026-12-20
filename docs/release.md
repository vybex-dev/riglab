# Releasing

How a release is cut, numbered and cited. Policies and the project are versioned separately.

## Project versions

The project follows [Semantic Versioning](https://semver.org/). Every user-visible change goes under **Unreleased** in [`CHANGELOG.md`](https://github.com/vybex-dev/riglab/blob/main/CHANGELOG.md) as it is merged. To cut a release:

1. Move the Unreleased entries under a new heading `## [x.y.z] - YYYY-MM-DD` and leave an empty Unreleased above it.
2. Set `version` in `pyproject.toml` and in [`CITATION.cff`](https://github.com/vybex-dev/riglab/blob/main/CITATION.cff) (and `date-released`) to the same number.
3. Commit, then push a tag: `git tag vX.Y.Z && git push --tags`. The `Release` workflow runs the same CI checks, refuses to go on if the tag, `pyproject.toml`, `CITATION.cff` and `CHANGELOG.md` disagree (`scripts/release_notes.py`), then publishes a GitHub Release with the changelog section, a table of every policy with its score card, the `.onnx` files, `policies.json` and the schemas attached.

[Zenodo](https://zenodo.org/) archives each GitHub release and gives it a DOI once you switch the repository on at <https://zenodo.org/account/settings/github/>. [`.zenodo.json`](https://github.com/vybex-dev/riglab/blob/main/.zenodo.json) supplies the title, licence and keywords. After the first archived release, add the DOI to `CITATION.cff` as `doi:`.

## Policy versions

Each entry in `policies/policies.json` has an `id`, a `semver` and a score card. The policy `semver` says how much the robot changed:

- **Major**: the policy's inputs or outputs changed (a new contract, trained from scratch).
- **Minor**: a policy that passed the [release gate](/training#release-gate) and replaced the default.
- **Patch**: the same policy re-exported or re-labelled.
- **Pre-release** (for example `0.0.0-rough.500`): earlier checkpoints kept for comparison. They never became the default.

A test (`tests/test_policies_manifest.py`) fails if an entry has no valid `semver`, if two entries share an id or a version, or if a listed `.onnx` file is missing.

## Make the checks required

CI cannot score a policy (that needs a GPU), so the release gate is a checklist you run before editing `policies/policies.json`. What CI *can* do is stop a broken change from merging. In **Settings > Branches** (or **Rulesets**), protect `main` and require these status checks before merging:

- `Web (lint, typecheck, unit tests, build, bundle budget, Node behavior tests)`
- `Docs (build; a dead link fails it)`
- `Python (parity, gaps, contract, ONNX smoke test)`
- `Share-link cards (worker-og: tests, real PNG renders, worker bundles)`

Or from a terminal with the GitHub CLI (replace `OWNER/REPO`):

```bash
gh api -X PUT repos/OWNER/REPO/branches/main/protection --input - <<'JSON'
{
  "required_status_checks": {
    "strict": true,
    "contexts": [
      "Web (lint, typecheck, unit tests, build, bundle budget, Node behavior tests)",
      "Docs (build; a dead link fails it)",
      "Python (parity, gaps, contract, ONNX smoke test)",
      "Share-link cards (worker-og: tests, real PNG renders, worker bundles)"
    ]
  },
  "enforce_admins": false,
  "required_pull_request_reviews": null,
  "restrictions": null
}
JSON
```

The names must match the job names in `ci.yml` exactly, and a check only appears in the list after it has run once.
