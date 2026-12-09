# CLAUDE.md

Notes for agents working on this repo. User-facing docs live in `README.md`;
this file is the working knowledge that is easy to get wrong.

## What this is

Two front ends over one core, for putting a link to a CircleCI artifact into a
GitHub commit status:

| File | Role |
|---|---|
| `src/core.js` | all the logic; runtime-neutral (global `fetch` only, nothing from `node:`) |
| `src/config.js` | option names, defaults and the config-file parser, shared by both |
| `index.js` | GitHub Action entry point (`@actions/core`, `@actions/github`) |
| `worker/index.js` | GitHub App entry point: a Cloudflare Worker handling `status` webhooks |
| `dist/index.js` | the bundle the action actually runs; **committed**, built by `ncc` |
| `tools/cf-usage.py` | Cloudflare usage report for the deployed Worker (stdlib only) |
| `tools/diagnose-pr.py` | why a fork PR got no CircleCI status; public APIs, stdlib only |
| `tools/redeliver.mjs` | redeliver the App's failed `status` deliveries; needs the App key, run locally, no deps |

Keep logic in `src/`. Anything added to only one front end will drift; that is
the whole reason the split exists.

### The two front ends do not behave the same

Shared logic does not mean shared behaviour, and advice that is right for one
is routinely wrong for the other. **Establish which front end a repo uses
before saying anything about what it will post** — a repo is on the App if
`.github/circle(ci)?[-_]artifacts.ya?ml` exists and the `on: status` workflow
is gone (see "Where things stand" for who is where).

| | Action | App |
|---|---|---|
| Pending "Waiting for CircleCI ..." status | posted, unless `post-pending: 'false'` | **never**, unconditionally: `handle` returns on `state: pending` and forces `postPending: false` |
| Options come from | `with:` in the workflow | `.github/circleci-artifacts.yml` on the **default branch** |
| `url` output | yes | no — no step to consume it |
| Private CircleCI projects (`api-token`) | yes | no |
| Artifact check | any upload (token) or the exact `artifact-path` (no token) | always the exact `artifact-path` |
| Duplicate CircleCI deliveries | posted twice | deduped for 5 min per isolate, so twins ~0.1 s apart (most of them) still post twice |
| Where a run shows up | a workflow run per `status` event | nowhere; the App's Recent Deliveries tab |

The pending row is the one that bites: any reasoning of the form "a status
already posted earlier will be left behind" is action-only, and every caveat
about `post-pending` is too.

## Commands

```bash
npm test          # eslint + node --test
npm run coverage  # the same, with a hard 100% line/branch/function floor
npx ncc build index.js -o dist   # after ANY change to index.js or src/
pre-commit run --all-files       # yamllint + eslint, as CI runs them
npx wrangler deploy              # manual deploy; normally CI does this, see below
tools/cf-usage.py [days] [--until TIME]   # deployed Worker usage vs the free-tier limits
tools/diagnose-pr.py <org>/<repo> <PR#>   # why a fork PR has no CircleCI status
tools/redeliver.mjs --app-id <ID> --key <pem> [--since <date>] [--apply]   # resend failed App deliveries
```

CI enforces 100% coverage. New code needs tests, or `/* node:coverage
disable */` with a reason (see the entry-point guard in `index.js`).

## Conventions

- **No semicolons, single quotes**, `eqeqeq` with `{null: 'ignore'}` — enforced
  by `eslint.config.mjs`, all autofixable with `npx eslint . --fix`.
- **Rebuild `dist/`** in the same commit as any `index.js`/`src/` change, or
  the action ships stale code. autofix.ci also does this on PRs, and the
  `check-dist` job in `tests.yaml` verifies it — on a `master` push a failure
  opens an issue, because nobody watches post-merge CI.
- **Bot PRs that touch `dist/` are never auto-merged.** `dist/` is what every
  consumer of the action executes, so a dependency bump that autofix.ci
  re-bundles must get human review — otherwise a compromised npm release would
  flow to consumers' CI with no human in the loop. `automerge.yml` enforces it
  (including *disabling* auto-merge when autofix pushes a rebuilt `dist/` to a
  PR it already approved), and dependabot has a 14-day `cooldown` on npm so a
  poisoned release is likely yanked before we ever see it.
- **`.pre-commit-config.yaml` pins ESLint separately from `package.json`** and
  dependabot only updates the latter. Bump both together.
- **Releases move `v1` automatically.** `release-tags.yml` points the major
  tag at each published `vN.x.y` that is the newest in its line, so `@v1`
  users get fixes; it never moves backwards and skips pre-releases. There is
  deliberately no floating minor tag (`v1.3`). To move it by hand, the
  `upstream` HTTPS remote has no push credentials here: use
  `gh api -X PATCH repos/<repo>/git/refs/tags/v1 -f sha=<commit> -F force=true`.
- Style-only commits go in `.git-blame-ignore-revs`.
- Node version comes from `.nvmrc` (CircleCI orb and `setup-node` both read it).

## Testing style

`node:test`, no framework. The action is tested by setting real `INPUT_*` env
vars and injecting `fetchFn`/`getOctokit`; the Worker by building a real
`Request` and injecting `fetchFn`. Both use the real `@actions/core` and real
Web Crypto — the JWT test signs with a generated key and verifies with
`node:crypto`, so it would be accepted by GitHub.

**Mutation-test any fix**: revert it alone and confirm the new test fails. This
caught a test that passed with *and* without the fix (an HTTP-error test that
only asserted "the job failed", when the old code also failed, just with a
useless message).

## Hard-won gotchas

Things that cost real debugging time. Do not undo these.

- **Never send `Circle-Token` unless a token was supplied.** CircleCI answers
  `401` to a bogus token even on public projects, while no header at all is
  `200`. Sending the literal string `"null"` broke every tokenless public repo
  (gh-119).
- **The status reports the link, not the build** (gh-57): green when artifacts
  exist, red when they do not, regardless of whether CircleCI passed.
  `no-artifact-state` (`failure` default / `success` / `skip`) overrides the
  "red when they do not" half, for repos where a build that uploads nothing is
  expected (scipy's `[skip circle]`). There is deliberately no grey: a commit
  status has no neutral state, and `pending` would be a yellow one that never
  resolves. Doing it properly would mean posting **check runs** instead, i.e. a
  `checks: write` permission for action users and an App permission change that
  every installation has to re-approve.
- **Without a token, the artifacts API is closed; check the file instead.**
  From about 2026-11-18 09:10 UTC, CircleCI answers `404 Job not found` to an
  unauthenticated `/api/v2/project/gh/<org>/<repo>/<n>/artifacts` (and to
  `/project/.../job/<n>` and `/pipeline/<id>/workflow`), even for public
  projects and for jobs that were readable the day before. Every App repo went
  silent; tokened Action users (scikit-learn) were unaffected. Still open:
  the pipeline listing and `/workflow/<id>/job`, and the artifact host
  `output.circle-artifacts.com/output/job/<job-uuid>/artifacts/<path>`.
  So with no `api-token`, `resolveStatus` takes the job UUID from `target_url`
  (or the workflow's job listing) and GETs the configured path there:
  200 = success, 404 = no artifacts. A 3xx is ambiguous, hence
  `redirect: 'manual'`: the host serves web types (HTML, CSS) itself but 302s
  other files (`.md`, `objects.inv`) to a presigned S3 URL, which means the file
  exists, while an unknown or private job 307s back to
  `app.circleci.com/private/...`, which means it does not; so it is decided by
  whether `Location` leaves CircleCI (`circleci.com`, `circle-artifacts.com`). Treating every 3xx as missing broke
  the repo's own `.md` self-test (gh-156). `HEAD` answers 404 even for a real
  file, so it must be GET with the body cancelled. This is exact
  `artifact-path` matching, which was once declined because a directory path
  would go red; the host serves `<dir>/` as its `index.html`, so a trailing
  slash covers that. A legacy OAuth `target_url` carries only a build number,
  so tokenless it still goes to the API and fails.
- **The app must read config from the default branch.** Reading it from the
  event's ref would let a forked PR point `domain:` at a host it controls and
  have us post a trusted-looking link to it. Verified live with a fork PR whose
  branch config said `SHOULD NOT APPEAR`.
- **`on: status` cannot be filtered** — no `types`, no branches, and the
  workflow must exist on the default branch. Job-level `if` skips the work but
  the run entry is still created, which is gh-27. Every status the action posts
  is itself a `status` event, so it triggers its own workflow again; that is why
  `post-pending` exists.
- **A fork that is itself a followed CircleCI project suppresses upstream
  builds.** CircleCI builds it in the fork's project and never creates a
  `pull/N` pipeline in the parent, so the upstream PR shows no status while
  every setting looks correct. `tools/diagnose-pr.py <org>/<repo> <PR#>`
  decides it: `/api/v2/project/gh/<parent>/pipeline?branch=pull/<N>` empty
  while `…/gh/<fork-owner>/<repo>/pipeline?branch=<head ref>` is not. Both are
  public and unauthenticated; `/api/v2/project/gh/<owner>/<repo>` is **not** a
  discriminator (it answers 200 for any fork of a known project), and
  `/api/v1.1/…/settings` needs a token and answers 403 without one.
  Only the contributor can fix it, by unfollowing their fork — no upstream
  setting helps, because there is no event upstream to react to. Very often
  the fork build also errors at config-parse time (an org-settings orb
  restriction, say), so the contributor sees nothing anywhere and there is
  nothing to forward even in principle.
- **Read IDs out of a CircleCI `target_url` by name, never by position.** On
  2026-11-09 CircleCI started sending `app.circleci.com/workflow/<workflow-id>/job/<job-id>`,
  and code that took the last segment as the workflow ID asked for workflow
  `<job-id>`, got `404 Workflow not found`, and posted nothing — for App and
  action alike, since it is in `src/core.js`. It was caught only because the
  Worker's log records carry the `result` of every delivery; the 500s were
  ~40% of watched-job deliveries by the next day. `workflowIds` now finds the
  segments after `workflow(s)` and `job(s)`, and a URL that names its job uses
  that exact job rather than guessing from `circleci-jobs`.
- **Never suggest installing the CircleCI GitHub App as a fix for forked PRs**
  — App pipelines are *never* built on forks, so it makes this strictly worse.
  The OAuth integration is the one that supports them.

## The GitHub App

Deploy: normally `.github/workflows/deploy.yml`, on a published release or a
manual `workflow_dispatch`; `npx wrangler deploy` still works for emergencies.
Worker secrets: `APP_ID`, `PRIVATE_KEY`, `WEBHOOK_SECRET` via
`wrangler secret put` — these live **on the Worker and survive a deploy**, so
CI never needs them and must never be given them.

- `PRIVATE_KEY` must be **PKCS#8** (`openssl pkcs8 -topk8 -nocrypt …`); Web
  Crypto cannot import the PKCS#1 file GitHub gives you.
- Upload `WEBHOOK_SECRET` with `printf '%s'`, never `< file` — a trailing
  newline makes every delivery `401`. The same trap caught
  `CLOUDFLARE_API_TOKEN` as a repo secret, where a pasted newline became an
  invalid `Authorization` header. **Every credential in this project has to be
  stored with no trailing newline**, and nothing in any UI shows you one; the
  deploy workflow now rejects whitespace up front for the two it can see.
- Token (50 min), config (10 min) and posted-status dedupe (5 min) are cached in
  an isolate-level `Map`. All best-effort: a cold isolate just refetches, and a
  duplicate can slip through. Nothing is correctness-critical. **The Map
  rarely hits in practice** (see "CPU is the limit that binds"), so the
  config and the installation token are also shared across isolates through
  the `CONFIG_CACHE` KV namespace (the name predates the tokens). The config,
  **including its absence**, is kept for `KV_CONFIG_TTL_S` (1 hour), so a
  config added or edited on the default branch can take up to ~70 minutes to
  take effect. A token is kept until `TOKEN_MARGIN_S` (10 min) before GitHub's
  `expires_at`, and the per-isolate `Map` entry for a token read from KV is
  cut to that same expiry (`expireBy`), since a token from KV may have far
  less than 50 minutes left. Keys are versioned (`config:v2:`, `token:v1:`) so
  a rollback never misreads a value; a KV failure is logged in the trace and
  otherwise ignored. Writes are deferred past the response with
  `ctx.waitUntil` (a put takes ~250 ms and nothing in the delivery needs it to
  have landed); the log record is emitted after them, so it still has their
  timings and any `put-error`. Without the binding (tests, a rolled-back
  version) the Worker behaves exactly as before. The posted-status dedupe is still
  per-isolate only.
- **Every KV entry is sealed** with AES-GCM under a key derived (HKDF) from
  `PRIVATE_KEY`, with the entry's name as associated data. So a token is
  useless to anything that can read KV but not the Worker's secrets, and a
  planted or moved entry fails to open and reads as a miss. That second half
  matters for the config too: an unsealed config cache would let anyone with
  KV write point `domain:` at their own host, the attack that reading config
  from the default branch exists to stop. Anyone holding `PRIVATE_KEY` can
  mint tokens directly, so the derived key exposes nothing new; likewise
  anyone who can deploy the Worker (account admins, the deploy token) could
  already read its secrets, so sharing tokens grants them nothing. Sealing
  costs ~0.3 ms per cold isolate (key derivation plus one open) against ~2 ms
  for the RSA mint it saves, both measured warm in Node. Never put a token in
  the trace: a test asserts the log record cannot contain one.
- The installation token is minted **lazily**: only to read the config on a
  cache miss, or to post. A delivery the cached config rules out (no config
  file, a job that is not watched) never pays for the RSA sign.
- Repos with no config file are inert, so a stale installation posts nothing.
  Org-wide installs make this common: `nipreps` has the App on (at least)
  `nipreps/fmriprep`, which has no config. With KV such a delivery ends at one
  KV read; before it, each cost a token mint plus a `.github/` listing.
- **A failed delivery is lost — accepted.** GitHub never retries a webhook
  delivery on its own, so when the Worker 500s on a transient CircleCI/GitHub
  blip, that one status is never posted. A build emits several status events,
  so the exposure is small; the "fix" (a cron job calling the App's redeliver
  API) would hand App credentials to CI, which we deliberately never do.
  **When a Worker bug drops many, run `tools/redeliver.mjs` locally** once the
  fix is deployed: dry run first, then `--apply`. It picks failed `status`
  deliveries with no successful attempt, one per (repo, sha, context, state),
  so reruns and CircleCI's duplicates are never resent. GitHub keeps
  deliveries ~3 days, so do it promptly. First used 2026-11-10 after the
  `target_url` bug above: 100 failures → 63 redelivered → all posted or
  correctly skipped. Delivery IDs exceed 2^53, so the script quotes them
  before `JSON.parse`; a rounded ID 404s. One-off cases can still use
  Recent Deliveries → Redeliver.
- The config file is found by **listing `.github/` and matching
  `CONFIG_NAME`** (`circle(ci)?[-_]artifacts.ya?ml`) rather than fetching one
  fixed path: people migrate by `git mv`-ing their workflow, which is called
  `circle_artifacts.yml` in SciPy and MNE-Python. Costs one extra API call when
  a config exists, cached for 10 minutes.
- Responses are the diagnostic surface: the App's Advanced → Recent Deliveries
  tab shows exactly which stage a delivery reached.

### Deploying from CI

`.github/workflows/deploy.yml` runs `wrangler deploy` on a published release or
a manual `workflow_dispatch`. Two repo secrets:

| Secret | What |
|---|---|
| `CLOUDFLARE_API_TOKEN` | Scientific Python account → Manage Account → **Account API Tokens** (`circleci-artifacts-redirector-deploy`), **Edit Cloudflare Workers** template |
| `CLOUDFLARE_ACCOUNT_ID` | the Scientific Python account; an identifier rather than a credential, and also used by the weekly usage check |

Both Cloudflare tokens are **account-owned** (Account API Tokens, not My
Profile → API Tokens), so they survive any member — including their creator —
leaving the account. Account-owned tokens verify against
`/accounts/<id>/tokens/verify`, not `/user/tokens/verify`, which rejects them
as "Invalid API Token".

For local read-only work, mint a *second* token rather than reusing the deploy
one — it can write to production. `tools/cf-usage.py` needs exactly **Account
Analytics: Read**, provided `CLOUDFLARE_ACCOUNT_ID` is exported too; without it
the script falls back to listing accounts, which additionally needs Account
Settings: Read. Add the Workers role **Metadata Read-Only** on this Worker if
you also want the Workers Logs query API and `wrangler tail`; it replaces the
legacy "Workers Observability Read" and "Workers Tail Read". ("Account Logs"
is Logpush, not Workers Logs.)

Not on every push to `master`: the Worker is production for every repo with the
App installed, so deploying is a decision rather than a consequence of merging.
`workflow_dispatch` exists because Worker-only fixes should not have to wait for
an action release — action releases run at a few per year, and a Worker fix
(gh-126 was one) can be urgent.

The token from `wrangler login` is a *different* credential, expires about an
hour after issue, and this repo's tooling cannot refresh it — hence the API
token above, which does not expire.

### Rolling back a bad deploy

**Roll back first, revert git after.** They are not alternatives:

1. Run the Deploy workflow with a **`rollback_to`** version ID. Cloudflare
   re-serves a version it already has, so this needs no build, no tests and no
   working tree — it is the one thing that still works when `master` is broken.
   Version IDs are printed at the end of every run of the workflow.
2. *Then* `git revert` and merge. **Cloudflare is now ahead of `master`, and the
   next deploy silently re-ships whatever you rolled back.** This step is what
   reconciles them, and skipping it is how the same outage happens twice.

`git revert` + merge + `workflow_dispatch` on its own is a full PR and CI cycle
to fix an outage, and it cannot help at all if the problem is that `master` does
not build. Use it as step 2, never as step 1.

Rollback is a low risk here: the restriction in Cloudflare's docs is about
Durable Objects, R2, KV and queues changing between versions. The one binding
is the `CONFIG_CACHE` KV namespace, a pure cache with versioned keys
(`config:v2:`, `token:v1:`), and versions from before it simply ignore it — so
rolling back across it is safe. Bump the key version if the stored format ever
changes, as `config:v1:` (unsealed) to `config:v2:` (sealed) did.
Secrets are not touched. Only recent versions are retained — the docs
say the last 100, `wrangler versions list` shows the last 10.

### CPU is the limit that binds, not requests

The free plan allows 100,000 requests/day but only **10 ms of CPU per
invocation** (I/O does not count, so awaiting GitHub and CircleCI is free).
Requests are a non-issue — about 1.3% of the daily cap on average and 2.5% on
the peak day (2026-09-27 to 2026-10-27, ~40x headroom) — while CPU is not:
p50 ~1.6 ms, but p90 ~8 ms, p99 12–16 ms and p99.9 ~17 ms over that month.
When a Worker consistently exceeds it, Cloudflare terminates the invocation
with error 1102; occasional overruns are tolerated, and in that month not one
of ~40,600 invocations was killed despite thousands over 10 ms.

What that month established about the tail (all on one deployed version, so
not a code change):

- **It is cold caches, not a slow code path.** (This first read "a code path,
  not cold isolates", because p90 sits at ~8 ms in every traffic band, busiest
  hours included. That inference was wrong: busy hours are *not* warm, because
  Cloudflare spreads deliveries across many isolates. The tail below showed 13
  isolates for 19 deliveries.) The deliveries that reach GitHub cost 5–13 ms
  when the per-isolate token and config caches miss, and ~0 ms when they hit.
- **Cloudflare's metered CPU runs well above local timings.** The cheap path is
  ~0.2 ms in Node but ~1.6 ms there, so local benchmarks rank stages correctly
  but do not predict the absolute number.
- **The RSA mint is the largest piece of our own code on that path** — ~0.6 ms
  warm in Node, against ~0.1 ms each for verify, parse, config read and the
  artifact scan — and it is paid per installation per isolate.
- Analytics cannot split CPU by path, so Workers Logs is on
  (`[observability]` in `wrangler.toml`): each invocation record carries its CPU time, and the `fetch` handler logs one
  structured record per delivery: `delivery`, `isolate` (a random id per
  isolate) and `served` (1 means a cold isolate), `bytes`, `repo`,
  `installation`, `context`, `state`, `token`/`config` (`hit` or `miss` on the
  per-isolate caches; absent when the delivery stopped before them; `token`
  is also absent when the cached config made it unnecessary), `kvConfig` and
  `kvToken` (`hit`, `miss` for nothing stored or nothing visible yet,
  `expired` for an entry KV served past the life sealed into it, `unreadable`
  for a failed get or an entry that would not open, or `put-error`, on the KV
  caches; the field was `kv` for the config alone before tokens were shared),
  `kvConfigLeftS`/`kvTokenLeftS` (seconds of life a KV hit had left),
  `statusId` and `created` (the CircleCI status's own `id` and `created_at`:
  twins differ in `statusId`, and `created` against the delivery GUID's send
  time splits CircleCI's delay from GitHub's), `respondedMs` (what GitHub
  waited; the invocation's wall time also counts the deferred KV writes),
  `steps`
  (the core's `log` narration, strings only — thunks are dropped unevaluated
  by `keepSteps`), `waits` (every fetch and KV get/put after the pending
  check, in order, as `<what> <status> <ms>ms`, e.g.
  `GET api.github.com/repos/o/r/contents/.github 200 20950ms`; `threw` for a
  rejection; a fetch is timed to its response headers; absent on deliveries
  that stopped earlier), `status` and `result` (the response text). Workers Logs
  indexes these fields, but the record is a separate event from the
  invocation's own (which carries `cpuTimeMs`), so join the two on the
  request. `wrangler tail --format json` gives both in one object, with
  `cpuTime` alongside `logs`. Retention on the free plan was 3 days and is 7
  since Cloudflare's December 2026 observability pricing change (a pull on
  2026-12-02 reached back exactly 7 days); pulls are archived under the
  gitignored `logs/`.
- **Reading Workers Logs back, three traps.** (1) An event's `timestamp` is
  the invocation's **end**, and the structured record carries the identical
  value, so start = `timestamp - wallTimeMs`. (2) The query API
  (`/workers/observability/telemetry/query`) can return **partial results
  with no error**, with `count` equal to the rows returned: 20-minute windows
  once came back ~6% short. Query in windows of 5 minutes or less and check
  the total against analytics (`workersInvocationsAdaptive`) before
  concluding that something "never reached the Worker". (3) GitHub's
  `X-GitHub-Delivery` GUID is a UUIDv1, so it encodes when GitHub *sent* the
  delivery. Worker start minus the GUID time is the exact arrival lag, for
  every delivery, and a redelivery reuses the GUID.
- **Unanswered deliveries (16 of ~4,600, 2026-11-18 to 19).** GitHub TIMEOUT
  (10 s) and EOF failures with no Worker response. None was the pending path,
  which never exceeded 31 ms over 1,889 deliveries. 5 never reached the
  Worker, 5 reached it 22 to 58 s after sending (odd ingress colos, MIA and
  MRS, for GitHub's Ashburn senders), 1 was answered in 1.4 s and lost on the
  way back, and 4 waited 8.8 to 22 s on GitHub/CircleCI subrequests from a
  cold isolate, one ending in a Cloudflare 525 (TLS handshake failure) on the
  token mint. Only that last group is ours to see into, and `waits` exists so
  the next one says which request stalled. No status was lost.
- **First day with `waits` (1,507 deliveries, 2026-12-02 to 03):** max wall
  3.98 s, none over 5 s. Of the wall time in deliveries that reach the API:
  the GitHub status POST 41% (p50 813 ms, max 3.3 s), KV gets 20% (~100 ms
  each), KV puts 15% (~240 ms each, awaited inline until they were deferred),
  the artifact host 11%, config reads 7%, token mints 6%. CPU unchanged (p99
  12 ms, 1.8% over 10 ms). CircleCI sends almost every status **twice**,
  ~0.1 s apart (563 of 1,291 posts in the week before were twins), so both
  copies miss every cache, mint and post; no cache short of a Durable Object
  could dedupe that, and it is not worth one while nothing is killed.
  Posts used to wait for the token after the artifact check (p50 88 ms, p90
  195 ms); a watched job with a URL now starts it alongside, at the cost of a
  token fetched for a watched job that then posts nothing.
- **Four days after deferring writes and prefetching (8,576 deliveries,
  2026-12-03 to 07):** posts answered in p50 976 ms (was ~1,360), max 5.0 s
  (a GitHub 500 on the status POST, after 2.2 s). CPU p99 11 ms, 1.2% over
  10 ms. 1,157 of 2,065 final CircleCI statuses arrived twice, each twin a
  distinct `statusId`, so CircleCI really does create two statuses. No KV
  entry ever read as `expired`: the unexplained token misses are entries not
  yet visible. CircleCI to GitHub send p50 0.7 s, GitHub to Worker p50 0.3 s.
- **A cached promise must settle inside the request that made it.** The
  isolate `Map` holds promises, and Workers drop the settling of one whose
  request has ended. Every creator used to await its own, until the token
  prefetch: a delivery that prefetched and then returned early (deduped, or
  nothing to post) left a promise that never settled, and the next delivery
  for that installation on the isolate failed with "This promise was created
  by a request that has since ended" (two SciPy deliveries, 2026-12-03 and
  05; their twins posted). So anything started and not awaited goes to
  `defer` (`ctx.waitUntil`), and the handler `drain`s that list, since work
  can queue more after the response (the prefetch's own KV write). Node
  does not enforce this, so a test checks the request stays open instead.
- **First tail with the path logged (10 min, 21 deliveries, 2026-10-27):**
  pending ~1.5 ms and not-CircleCI ~1 ms; `no .github/circleci-artifacts.yml`
  ~5.5 ms and not-watched/no-artifacts ~8.5 ms (token + config, ~0.4 s wall);
  `posted success` 13–16 ms. So the deliveries over the limit are the ones
  that reach GitHub, and at least one installation has no config file yet
  still pays a token mint and a config read on each cache miss.
- **Second tail, with the structured record (10 min, 19 deliveries,
  2026-10-27):** 13 distinct isolates, 11 deliveries on a cold one. Of the 8
  that reached GitHub, 7 missed both the token and config caches (median 8 ms,
  max 13 ms); the one that hit both cost 0 ms. Repos: `scipy/scipy`,
  `braindecode/braindecode` (its `dummy_job` paid 9 ms to be ignored as not
  watched), `nipreps/fmriprep` (no config). SciPy's `build_docs_dist` success
  arrived twice on different isolates, so the per-isolate dedupe missed it.
  This is what the KV config cache and lazy token mint above address.
- **Three days of Workers Logs with the KV config cache (2,966 deliveries,
  2026-10-30 to 2026-11-02, all `ok`):** p50 1 ms, p90 7 ms, p99 13 ms, max
  22 ms; 83 (2.8%) over 10 ms. 1,783 isolates for 2,966 deliveries. Ignored
  deliveries dropped to p50 2 ms (no config: was ~5.5; unwatched: was ~8.5),
  409 of them never minting a token, and subrequests per request halved. But
  **82 of the 83 over 10 ms minted a token** — minted with a KV config hit p50
  7 ms, against 3 ms with a cached token — so the RSA sign alone is ~4–5 ms on
  Cloudflare. KV config miss rate ~26% (many low-traffic repos). `sympy/sympy`
  (newly on the App) was 40 of the 83. This is what sharing tokens addresses.

What actually costs CPU here, measured on a scikit-learn-sized listing:

| Operation | Cost |
|---|---|
| `JSON.stringify` of the artifacts listing (~1 MB) | ~2.8 ms |
| `JSON.parse` of that same listing | ~2.2 ms |
| RSA import + JWT sign (only on a token cache miss) | ~1.0 ms |
| **streaming scan for the first artifact URL** | **~0.08 ms** |
| HMAC import + webhook signature verify | ~0.08 ms |

A large docs build lists thousands of files (scikit-learn: 3,904 artifacts,
982 KB; MNE-Python: 3,290, 755 KB), so **anything that touches the whole
artifacts payload is the most expensive thing the Worker does** — more than the
crypto, by a lot. Both halves of that have now been removed:

- **Never serialize it.** `src/core.js` passes a **thunk** to `log` for messages
  that are expensive to build, and the Worker's `log` is a no-op that never
  calls it. Do not "simplify" a thunk back into a template string — a no-op
  logger still evaluates its argument, which is exactly the bug it fixes.
  `index.js` resolves the thunk only when `core.isDebug()`. Nothing passes a
  thunk today (the message that did is gone, below), but the contract holds and
  the next expensive message must use it.
- **Never parse it.** Only two facts about the listing matter: whether the job
  uploaded anything, and the URL of one artifact — they all share the job
  segment the redirect needs. `firstArtifactUrl` scans the response bytes as
  they arrive, stops at the first `"url"`, and cancels the rest of the download,
  turning ~2.2 ms into ~0.08 ms and skipping most of the transfer as well. The
  regex cannot be fooled by a path containing the text `"url":`, because an
  unescaped `"` only appears as JSON syntax, never inside a string value. If the
  scan finds nothing before the stream ends it parses the (then tiny, or
  unexpected) body properly, so a malformed response still throws instead of
  quietly reading as "no artifacts".
- **Answer pending statuses before the API.** The app never posts one, so
  `handle` returns as soon as it sees `state: pending` — before the token mint
  and the config read. CircleCI sends a pending as each watched job starts, so
  roughly half of watched-job deliveries cost only signature-verify plus parse,
  and on a cold isolate the skipped work is an RSA sign and two GitHub API
  calls. A test pins the path to zero fetches. Relatedly, the webhook HMAC key
  and the App RSA key are imported into Web Crypto once per isolate and reused,
  so the recurring crypto cost is the verify/sign itself.

The cost of that second one is debuggability: there is no longer a full
`Artifacts JSON: …` dump in the action's debug log, because the payload is never
assembled. `First artifact: <url>` replaces it.

Four tests pin this down (`index.test.js`, `worker/index.test.js`). The fake
artifacts payload carries a `toJSON` hook that counts serializations and the
tests assert it is never called; a second fixture serves the listing as a real
chunked `ReadableStream` and asserts the scan pulls at most 2 of ~15 chunks.
Both are deterministic tripwires for the specific wasteful operation, where
asserting on elapsed milliseconds would be flaky. Add the same guard for any new
code that could walk the payload.

Check real usage with `tools/cf-usage.py` (`$CLOUDFLARE_API_TOKEN` if exported,
else the token `wrangler login` stored). It reports CPU quantiles and invocation
outcomes, the Worker's HTTP responses other than 200, and flags a p99 over
the limit. `--check` exits non-zero on real problems — more than 5 failed
deliveries (5xx or 401) per day, non-success invocation outcomes (where
`exceededCpu` kills land), a peak day past half the request quota, or no
traffic at all — while a p99 over the CPU limit alone is only reported, since
Cloudflare tolerates occasional overruns and failing on it meant a weekly
issue for a standing condition (gh-132). **Failed deliveries are only visible
in `httpResponseStatus`**: a 500 the Worker returns on purpose is still a
`success` invocation, so neither the CircleCI URL bug nor the prefetch bug
showed in the outcomes; both were found by pulling logs by hand. The analytics
token reads it, no Workers Logs access needed. The threshold is because GitHub
fails a status POST now and then (two in 2026-12-02 to 08); the outages ran
at 100 (2026-11-09 to 10) and 132 (2026-11-18) in a day, and `--until` replays
those windows. `.github/workflows/usage.yml` runs the check **daily** over the
last 1.05 days and opens (or comments on) an issue on failure, so a broken
Worker is noticed inside GitHub's ~3-day redelivery window. It shares the `CLOUDFLARE_ACCOUNT_ID` repo secret with
deploy but needs its own `CLOUDFLARE_ANALYTICS_TOKEN` — a repo secret with
Account Analytics: Read **only**, never the deploy token, which can write to
production.

## Where things stand (2026-08-26)

The Worker runs in the **Scientific Python Cloudflare account** (migrated
2026-08-26 from larsoner's personal account), serving at
`https://circleci-artifacts-redirector-app.scientific-python.workers.dev` —
the GitHub App's webhook URL. No custom domain: the `scientific-python.dev`
zone lives in stefanv's personal Cloudflare account, and a Worker's custom
domain must share the Worker's account (see the comment in `wrangler.toml`
for what to enable if the zone ever moves). The App *registration* is still
personally owned by larsoner; transferring it to the scientific-python org is
the remaining handover step, preserves installations, and touches nothing on
Cloudflare.

Who is on which front end — this is the first thing to establish before
answering anything about behaviour, per "The two front ends do not behave the
same":

| Repo | Front end | Evidence |
|---|---|---|
| `LABSN/expyfun` | App | `.github/circleci-artifacts.yml`, workflow removed |
| `scipy/scipy` | App | `.github/circle-artifacts.yml`, workflow removed |
| `scikit-image/scikit-image` | App | `.github/circleci-artifacts.yaml`, workflow removed |
| `mne-tools/mne-python` | App | `.github/circle-artifacts.yml`, workflow removed |
| `braindecode/braindecode` | App | `.github/circleci-artifacts.yaml`; its `push-artifact-to-circleci.yml` is unrelated (it triggers a CircleCI pipeline) |
| `scikit-learn/scikit-learn` | Action | `.github/workflows/artifact-redirector.yml`, no config file |

Verify from the repo rather than trusting this table, which goes stale: config
file present + `on: status` workflow gone means the App. Installation state
itself is only visible from the App's own settings.

Next steps, roughly in order:

1. Transfer the GitHub App registration to the scientific-python org
   (Settings → Developer settings → the App → Advanced → Transfer ownership;
   an org owner — stefanv or Jarrod Millman — accepts). Installations, App ID
   and keys all survive; nothing on Cloudflare changes.
2. Decommission the old Worker on larsoner's personal account once the new
   one has soaked: `wrangler delete` there, then delete the App's *old*
   private key (the new Worker signs with a second key generated 2026-08-26)
   and larsoner's now-unused user-owned Cloudflare tokens.
3. Measured load for scikit-learn + MNE-Python + SciPy combined: ~8,200
   deliveries/week, about 1.2% of the Workers free tier.

Not supported by the App, by design: private CircleCI projects (would need
server-side token storage) and the `url` output (no workflow step to consume
it). The action remains the answer for both, and is not going away.
