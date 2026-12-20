# Security policy

## Reporting a problem

Please do not open a public issue for a security problem. Use GitHub's private reporting instead: open the repository's **Security** tab and choose **Report a vulnerability**. Include what you found, how to reproduce it, and what you think the impact is.

You can expect a first answer within a week. Once it is fixed we will say so in `CHANGELOG.md` and credit you if you want to be credited.

## What is in scope

- **The AI relay Worker** (`worker/`). It holds the Gemini key, so anything that exposes the key, bypasses the origin allow-list, the rate limit or the token check, or turns the relay into a general Gemini proxy is in scope.
- **The training Worker** (`worker-train/`) and the share-card Worker (`worker-og/`): credential handling, the password, and request validation.
- **The website** (`web/`): cross-site scripting, unsafe handling of imported files (courses, crash reports, share links) and of photos sent to the AI.
- **The CI and publish workflows** (`.github/`): anything that could leak a secret or publish a build that did not pass CI.

## What is not

- Results of a robot falling over, or a course the policy cannot walk. Those are expected and are tracked in the failure ledger.
- Requests that are refused because a limit, rate limit or allow-list worked as designed.
- Reports that need a leaked key or a changed repository setting to work.

## How the relay protects the key

The relay answers only the sites on its allow-list, limits each visitor to a few calls a minute, caps the size of every request, and can do only two fixed jobs. When `TOKEN_SECRET` is set it also needs a short-lived signed token (valid for 5 minutes and tied to the site's origin), and when `TURNSTILE_SECRET` is set the token is only handed out after a Cloudflare Turnstile check. Details: [AI relay](https://vybex-dev.github.io/riglab/docs/ai-relay).

If you run your own copy, keep secrets in `wrangler secret put`, never in `wrangler.toml` or the repository, and put a spending cap on the Gemini key's project.

## Supported versions

Only the latest release and the current `main` branch receive fixes.
