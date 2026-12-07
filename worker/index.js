// GitHub App front end: a Cloudflare Worker that receives `status` webhooks and
// posts the artifact link itself, so repos do not need a workflow at all (and
// therefore do not get a workflow run per status event, gh-27).
//
// The resolution logic is shared with the action; only the plumbing is here.
//
// Deploy:  wrangler deploy
// Secrets: wrangler secret put APP_ID / PRIVATE_KEY / WEBHOOK_SECRET
//
// PRIVATE_KEY must be the PKCS#8 form of the App's key, which GitHub does not
// hand you directly:
//   openssl pkcs8 -topk8 -inform PEM -outform PEM -nocrypt \
//       -in downloaded.private-key.pem -out pkcs8.pem

import { normalizeConfig, parseConfig } from '../src/config.js'
import { isWatched, resolveStatus } from '../src/core.js'

export const CONFIG_DIR = '.github'
export const CANONICAL_CONFIG = 'circleci-artifacts.yml'
// People migrate by `git mv`-ing their old workflow, which is variously called
// circle_artifacts.yml (SciPy), circle-artifacts.yml, circleci_artifacts.yml…
// so accept any of those spellings rather than making them rename the file.
export const CONFIG_NAME = /^circle(ci)?[-_]artifacts\.ya?ml$/
// Cloudflare can reuse an isolate across requests, so a plain Map caches the
// token and config per isolate. Nothing here is correctness-critical: a cold
// isolate simply fetches again.
export const TOKEN_TTL_MS = 50 * 60 * 1000   // installation tokens last an hour
export const CONFIG_TTL_MS = 10 * 60 * 1000
export const DEDUPE_TTL_MS = 5 * 60 * 1000
// ...but in practice Cloudflare spreads deliveries over so many isolates that
// the Map rarely hits (13 isolates for 19 deliveries in one tail), and a miss
// costs a token mint plus a config read: 5-13 ms of the 10 ms CPU limit. So the
// config, which changes rarely, is also shared across isolates through KV when
// the CONFIG_CACHE binding exists. This is what makes an installation on a
// repo with no config (an org-wide install, say) cheap: its deliveries end at
// a KV read, with no token minted at all. The cost is that adding or editing
// a config can take up to KV_CONFIG_TTL_S (plus CONFIG_TTL_MS) to take effect.
// Installation tokens are shared the same way: minting one is an RSA sign that
// costs ~4-5 ms on Cloudflare, and it was behind nearly every delivery still
// over the limit once the config was shared. A token is stored until
// TOKEN_MARGIN_S before GitHub says it expires, so a stale read near the end of
// its life (KV can lag by up to a minute) still leaves it valid for minutes.
//
// Every KV entry is sealed with AES-GCM under a key derived from PRIVATE_KEY,
// with the entry's own name as associated data. That makes a token useless to
// anything that can read KV but not the Worker's secrets, and makes a planted
// or swapped entry (a config pointing `domain` at someone's host, one
// installation's token under another's name) fail to open, which reads as a
// miss. Anyone holding PRIVATE_KEY can mint tokens directly anyway, so the
// derived key exposes nothing new. Keys carry a format version so a rollback
// never misreads a value; v1 config entries were unsealed.
export const KV_CONFIG_TTL_S = 60 * 60
export const KV_CONFIG_PREFIX = 'config:v2:'
export const KV_TOKEN_PREFIX = 'token:v1:'
export const TOKEN_MARGIN_S = 10 * 60
const cache = new Map()

export function clearCache() {
  cache.clear()
}

// Bring a cached entry's expiry forward to `at` (ms) if that is sooner, for a
// value whose real lifetime is only known once it has been produced.
export function expireBy(key, at) {
  const hit = cache.get(key)
  if (hit && at < hit.expires) {
    hit.expires = at
  }
}

// Memoize a promise, evicting it if it rejects so that a blip is not cached
// for the whole TTL. Storing the promise (not the value) also means concurrent
// events for the same repo share one request.
export function cached(key, ttl, produce, now = Date.now) {
  const hit = cache.get(key)
  if (hit && hit.expires > now()) {
    return hit.value
  }
  const value = produce()
  cache.set(key, {value, expires: now() + ttl})
  value.catch(() => {
    if (cache.get(key)?.value === value) {
      cache.delete(key)
    }
  })
  return value
}
// True if this exact key was seen recently, recording it if not. CircleCI
// sometimes delivers the same status twice, and each delivery would otherwise
// post an identical status: invisible in the UI, since GitHub only shows the
// latest per context, but it doubles both the posts and the status events they
// generate. Best-effort by design -- two simultaneous duplicates can still both
// miss, and a cold isolate forgets everything.
export function seenRecently(key, ttl, now = Date.now) {
  const hit = cache.get(key)
  if (hit && hit.expires > now()) {
    return true
  }
  cache.set(key, {value: true, expires: now() + ttl})
  return false
}

const API = 'https://api.github.com'
const UA = {'user-agent': 'circleci-artifacts-redirector-app', 'accept': 'application/vnd.github+json'}
const ENC = new TextEncoder()

// The webhook secret and the App key are fixed for the life of a deployment,
// so import each into Web Crypto once per isolate instead of on every use --
// the HMAC import ran on every delivery. Keyed by the raw material rather than
// invalidated, so a rotated secret (or a test) never sees a stale key.
let hmacSecret, hmacKey
let rsaPem, rsaKey

// Constant-time-ish comparison of the webhook signature.
export async function verifySignature(secret, body, signature) {
  // An unset secret must fail closed rather than throw: Web Crypto rejects a
  // zero-length HMAC key, which would otherwise surface as a 500
  if (!secret || !signature || !signature.startsWith('sha256=')) {
    return false
  }
  const bytes = signature.slice('sha256='.length)
  if (bytes.length !== 64 || !/^[0-9a-f]+$/.test(bytes)) {
    return false
  }
  if (secret !== hmacSecret) {
    hmacSecret = secret
    hmacKey = crypto.subtle.importKey(
      'raw', ENC.encode(secret), {name: 'HMAC', hash: 'SHA-256'}, false, ['verify'])
  }
  const provided = Uint8Array.from(bytes.match(/../g).map((h) => parseInt(h, 16)))
  return crypto.subtle.verify('HMAC', await hmacKey, provided, ENC.encode(body))
}

function base64url(bytes) {
  return btoa(String.fromCharCode(...new Uint8Array(bytes)))
    .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

// Mint an installation access token: sign a JWT with the App key, then trade it
// in for a token covering the installation the event came from. Returns the
// token and when GitHub says it expires (ms since the epoch, NaN if unsaid).
export async function mintToken({appId, privateKey, installationId, fetchFn = globalThis.fetch, now = Date.now}) {
  if (privateKey !== rsaPem) {
    rsaPem = privateKey
    rsaKey = (async () => {
      const der = Uint8Array.from(
        atob(privateKey.replace(/-----[^-]+-----/g, '').replace(/\s/g, '')),
        (c) => c.charCodeAt(0))
      return crypto.subtle.importKey(
        'pkcs8', der, {name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256'}, false, ['sign'])
    })()
  }
  // An unimportable key rejects identically every time, so caching the
  // rejection is as correct as recomputing it
  const key = await rsaKey
  const issued = Math.floor(now() / 1000) - 60
  const claims = {iat: issued, exp: issued + 600, iss: appId}
  const unsigned = `${base64url(ENC.encode(JSON.stringify({alg: 'RS256', typ: 'JWT'})))}.` +
    `${base64url(ENC.encode(JSON.stringify(claims)))}`
  const signature = await crypto.subtle.sign(
    'RSASSA-PKCS1-v1_5', key, ENC.encode(unsigned))
  const jwt = `${unsigned}.${base64url(signature)}`

  const response = await fetchFn(`${API}/app/installations/${installationId}/access_tokens`, {
    method: 'POST',
    headers: {...UA, authorization: `Bearer ${jwt}`},
  })
  if (!response.ok) {
    throw new Error(`Could not mint an installation token: ${response.status}`)
  }
  const {token, expires_at: expiresAt} = await response.json()
  return {token, expiresAt: Date.parse(expiresAt)}
}

// Read the config from the *default branch*, never the PR head: otherwise a
// forked PR could point `domain` at a host it controls and have us post a
// trusted-looking link to it.
export async function readConfig(fetchFn, repo, token) {
  const headers = {...UA, authorization: `Bearer ${token}`}
  const ref = `?ref=${repo.default_branch}`
  const listing = await fetchFn(`${API}/repos/${repo.full_name}/contents/${CONFIG_DIR}${ref}`, {headers})
  if (listing.status === 404) {
    return null   // no .github directory at all
  }
  if (!listing.ok) {
    throw new Error(`Could not list ${CONFIG_DIR}: ${listing.status}`)
  }
  const entries = await listing.json()
  if (!Array.isArray(entries)) {
    return null
  }
  const files = entries.filter((entry) => entry.type === 'file' && CONFIG_NAME.test(entry.name))
  // Prefer the documented spelling when a repo somehow has several
  const file = files.find((entry) => entry.name === CANONICAL_CONFIG) ?? files[0]
  if (file === undefined) {
    return null
  }
  const response = await fetchFn(`${API}/repos/${repo.full_name}/contents/${file.path}${ref}`, {headers})
  if (!response.ok) {
    throw new Error(`Could not read ${file.path}: ${response.status}`)
  }
  const {content} = await response.json()
  return parseConfig(atob(content.replace(/\s/g, '')))
}

// Like cached(), but records in trace[field] whether the value had to be
// produced, so the log can show how often the per-isolate caches actually hit.
function traced(trace, field, key, ttl, produce, now) {
  trace[field] = 'hit'
  return cached(key, ttl, () => {
    trace[field] = 'miss'
    return produce()
  }, now)
}

function toBase64(bytes) {
  return btoa(String.fromCharCode(...new Uint8Array(bytes)))
}

function fromBase64(text) {
  return Uint8Array.from(atob(text), (c) => c.charCodeAt(0))
}

// The AES-GCM key KV entries are sealed with, derived once per isolate (and per
// PRIVATE_KEY, so a rotated key or a test never sees a stale one).
let sealPem, sealKey
export function sealingKey(privateKey) {
  if (privateKey !== sealPem) {
    sealPem = privateKey
    sealKey = (async () => {
      const base = await crypto.subtle.importKey('raw', ENC.encode(privateKey), 'HKDF', false, ['deriveKey'])
      return crypto.subtle.deriveKey(
        {name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(), info: ENC.encode('circleci-artifacts-redirector KV seal v1')},
        base, {name: 'AES-GCM', length: 256}, false, ['encrypt', 'decrypt'])
    })()
  }
  return sealKey
}

// A fresh random nonce per write, and the entry's name as associated data so
// an entry only opens under the name it was written for.
export async function seal(key, name, value) {
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const data = await crypto.subtle.encrypt(
    {name: 'AES-GCM', iv, additionalData: ENC.encode(name)}, key, ENC.encode(JSON.stringify(value)))
  return JSON.stringify({iv: toBase64(iv), data: toBase64(data)})
}

// Throws on anything that was not sealed by us under this name.
export async function unseal(key, name, stored) {
  const {iv, data} = JSON.parse(stored)
  const plain = await crypto.subtle.decrypt(
    {name: 'AES-GCM', iv: fromBase64(iv), additionalData: ENC.encode(name)}, key, fromBase64(data))
  return JSON.parse(new TextDecoder().decode(plain))
}

// Run one subrequest (a fetch, a KV get or put) and record in `waits` what it
// was, how it ended and how long it took: `GET api.github.com/... 200 812ms`,
// `kvConfig get ok 4ms`, or `threw` for a rejection. The trace otherwise says
// only *that* a delivery missed its caches, not which request it then spent
// 22 s waiting on, and a delivery that waits 10 s is a TIMEOUT to GitHub.
// Workers advance the clock only across I/O, so the difference measures
// exactly the wait and costs no CPU. A fetch is timed to its response
// headers; reading the body is not included.
export async function timed(waits, label, run, now = Date.now) {
  const start = now()
  let outcome = 'threw'
  try {
    const result = await run()
    outcome = result?.status ?? 'ok'
    return result
  } finally {
    waits.push(`${label} ${outcome} ${now() - start}ms`)
  }
}

// Read `name` through KV when it is bound, falling back to `read` on a miss and
// storing what it returns, including null (which is the whole point for a repo
// with no config). `read` resolves to {value, ttl}, ttl in seconds; a ttl under
// KV's 60 s minimum means "use it, but do not store it". Resolves to {value,
// expires}, expires in ms, so a caller can keep a shorter-lived value (a token
// read near the end of its life) no longer than it lasts. KV is best-effort like
// every other cache here: a failed get or put (the free plan allows 1,000
// writes a day), or an entry that does not open, is recorded in trace[field]
// and otherwise ignored, never failing the delivery.
export async function shared({kv, privateKey, name, read, trace, field, now = Date.now, defer = (put) => put}) {
  if (!kv) {
    const {value, ttl} = await read()
    return {value, expires: now() + ttl * 1000}
  }
  const key = sealingKey(privateKey)
  let entry = null
  try {
    const stored = await timed(trace.waits, `${field} get`, () => kv.get(name), now)
    if (stored !== null) {
      entry = await unseal(await key, name, stored)
    }
  } catch {
    trace[field] = 'unreadable'
  }
  if (entry !== null && entry.expires > now()) {
    trace[field] = 'hit'
    // How much of its life was left, to tell whether the TTL is well chosen
    trace[`${field}LeftS`] = Math.round((entry.expires - now()) / 1000)
    return entry
  }
  // 'expired' is an entry KV still served past the life sealed into it;
  // 'miss' is nothing stored, or nothing visible yet from this location
  trace[field] ??= entry === null ? 'miss' : 'expired'
  const {value, ttl} = await read()
  const fresh = {value, expires: now() + ttl * 1000}
  if (ttl >= 60) {
    // Nothing in this delivery needs the write to have landed, and a put takes
    // ~250 ms, so the fetch handler defers it past the response (ctx.waitUntil).
    // It never rejects: a failure is only recorded.
    await defer((async () => {
      try {
        const sealed = await seal(await key, name, fresh)
        await timed(trace.waits, `${field} put`, () => kv.put(name, sealed, {expirationTtl: ttl}), now)
      } catch {
        trace[field] = 'put-error'
      }
    })())
  }
  return fresh
}

// `trace` collects facts about this delivery for the fetch handler to log;
// handle() only ever adds to it.
export async function handle(request, env, {fetchFn = globalThis.fetch, log = () => {}, now = Date.now, trace = {}, defer} = {}) {
  if (request.method !== 'POST') {
    return new Response('POST only', {status: 405})
  }
  const body = await request.text()
  trace.bytes = body.length
  if (!await verifySignature(env.WEBHOOK_SECRET, body, request.headers.get('x-hub-signature-256'))) {
    return new Response('bad signature', {status: 401})
  }
  if (request.headers.get('x-github-event') !== 'status') {
    return new Response('ignored: not a status event', {status: 200})
  }

  const payload = JSON.parse(body)
  trace.context = payload.context
  trace.state = payload.state
  // The status's own id pairs CircleCI's twin deliveries exactly (each twin is
  // a separate status), and created_at against the delivery GUID's send time
  // splits CircleCI's delay from GitHub's
  trace.statusId = payload.id
  trace.created = payload.created_at
  // Cheap filter first: most status events on a busy repo are not ours, and
  // this path must not cost an API call
  if (!(payload.context ?? '').startsWith('ci/circleci: ')) {
    return new Response('ignored: not a CircleCI status', {status: 200})
  }
  // The app never posts a pending status, so answer before the token mint and
  // config read below: CircleCI sends a pending as each job starts, making
  // this about half of all watched-job deliveries, and on a cold isolate the
  // work skipped is an RSA sign plus two GitHub API calls.
  if (payload.state === 'pending') {
    return new Response('ignored: pending, the app posts no pending statuses', {status: 200})
  }

  const repo = payload.repository
  trace.repo = repo.full_name
  trace.installation = payload.installation.id
  // Every subrequest from here on is timed into the trace, GitHub's and
  // CircleCI's alike (the core's calls go through fetchFn too). The query
  // string is dropped from the label: it is only ever `?ref=<branch>`.
  const waits = trace.waits = []
  const untimed = fetchFn
  fetchFn = (url, options = {}) => timed(waits,
    `${options.method ?? 'GET'} ${url.replace(/^https?:\/\//, '').split('?')[0]}`,
    () => untimed(url, options), now)
  // Minted only when something needs it -- reading the config on a cache miss,
  // or posting -- so a delivery the cached config rules out (no config file,
  // a job that is not watched) never pays for the RSA sign
  let minted
  const kv = {kv: env.CONFIG_CACHE, privateKey: env.PRIVATE_KEY, trace, now, defer}
  const tokenKey = `token:${payload.installation.id}`
  const token = () => minted ??= traced(trace, 'token', tokenKey, TOKEN_TTL_MS, async () => {
    const {value, expires} = await shared({
      ...kv, name: `${KV_TOKEN_PREFIX}${payload.installation.id}`, field: 'kvToken',
      read: async () => {
        const {token, expiresAt} = await mintToken({
          appId: env.APP_ID,
          privateKey: env.PRIVATE_KEY,
          installationId: payload.installation.id,
          fetchFn,
        })
        return {value: token, ttl: Math.floor((expiresAt - now()) / 1000) - TOKEN_MARGIN_S}
      },
    })
    // A token from KV may have far less than TOKEN_TTL_MS left, and posting
    // with an expired one fails the delivery
    expireBy(tokenKey, expires)
    return value
  }, now)
  const configKey = `${repo.full_name}@${repo.default_branch}`
  const raw = await traced(trace, 'config', `config:${configKey}`, CONFIG_TTL_MS, () => shared({
    ...kv, name: `${KV_CONFIG_PREFIX}${configKey}`, field: 'kvConfig',
    read: async () => ({value: await readConfig(fetchFn, repo, await token()), ttl: KV_CONFIG_TTL_S}),
  }).then(({value}) => value), now)
  if (raw === null) {
    return new Response(`ignored: no ${CONFIG_DIR}/${CANONICAL_CONFIG}`, {status: 200})
  }
  // The app never posts a pending status: it would double the webhook traffic
  // it generates for no benefit the final status does not already provide
  const config = {...normalizeConfig(raw), postPending: false}
  if (config.path === '') {
    return new Response('ignored: no artifact-path configured', {status: 200})
  }

  // A watched job with a URL usually ends in a post, so start getting the token
  // now, alongside the artifact check, rather than after it: that saved ~90 ms
  // (p50) to ~200 ms (p90) per post. The cost is a token fetched for a watched
  // job that turns out to post nothing (no artifacts, no-artifact-state: skip).
  // Not awaited: a failure surfaces where the token is awaited below, and if
  // nothing awaits it, cached() has already attached a handler to it.
  //
  // But it must settle before this request ends, so it goes to `defer` too
  // (ctx.waitUntil). The promise sits in the isolate's Map, and Workers drop
  // the settling of a promise whose request has ended: a delivery that took
  // the prefetch and then returned early (deduped, or nothing to post) left
  // a promise that never settles, and the next delivery for that
  // installation on the isolate failed with "This promise was created by a
  // request that has since ended". Two SciPy deliveries, 2026-12-03 and 05.
  if (isWatched(config, payload.context) && payload.target_url) {
    const prefetch = token()
    defer?.(prefetch.catch(() => {}))
  }
  const status = await resolveStatus({payload, config, fetchFn, log})
  if (status === null) {
    return new Response('ignored: not a watched job, or no artifacts with no-artifact-state: skip', {status: 200})
  }

  // The URL is part of the key, so a re-run that produces different artifacts
  // still posts, while a duplicate delivery of the same event does not
  const key = `posted:${repo.full_name}:${payload.sha}:${status.context}:${status.state}:${status.url}`
  if (seenRecently(key, DEDUPE_TTL_MS, now)) {
    return new Response(`ignored: already posted ${status.state}`, {status: 200})
  }

  const response = await fetchFn(`${API}/repos/${repo.full_name}/statuses/${payload.sha}`, {
    method: 'POST',
    headers: {...UA, authorization: `Bearer ${await token()}`},
    body: JSON.stringify({
      state: status.state,
      target_url: status.url,
      description: status.description,
      context: status.context,
    }),
  })
  if (!response.ok) {
    throw new Error(`Could not post the status: ${response.status}`)
  }
  return new Response(`posted ${status.state}: ${status.url}`, {status: 200})
}

// resolveStatus narrates its steps through `log`; keep the plain strings and
// drop thunks unevaluated, since those are the expensive ones (see CLAUDE.md).
// The strings are built whether or not anyone keeps them, so this is free.
export function keepSteps(steps) {
  return (message) => {
    if (typeof message === 'string') {
      steps.push(message)
    }
  }
}

// Await every deferred promise, including any queued while waiting (the
// prefetched token queues its own KV write only once it is minted). None
// rejects: each is wrapped to record or ignore its failure.
export async function drain(list) {
  for (let i = 0; i < list.length; i++) {
    await list[i]
  }
}

// Which isolate served a delivery and how many it had served by then, so the
// log can tell a cold isolate (served: 1) from a warm one. The id is made on
// first use because Workers forbid randomness at global scope.
let isolate
let served = 0

export default {
  async fetch(request, env, ctx) {
    const start = Date.now()
    isolate ??= crypto.randomUUID().slice(0, 8)
    const trace = {delivery: request.headers.get('x-github-delivery'), isolate, served: ++served, steps: []}
    // KV writes, finished after the response has gone (see shared)
    const deferred = []
    let response
    try {
      response = await handle(request, env, {log: keepSteps(trace.steps), trace, defer: (put) => {
        deferred.push(put)
      }})
    } catch (error) {
      // A 500 tells GitHub the delivery failed, so it shows up in the App's
      // "Recent Deliveries" tab rather than vanishing. GitHub never retries a
      // failed delivery on its own, so a transient CircleCI or GitHub blip
      // means this one status is simply never posted -- accepted: a build
      // emits several status events, and the fix (a cron redelivering via the
      // App API) would put App credentials in CI. See CLAUDE.md.
      response = new Response(String(error), {status: 500})
    }
    // One structured record per delivery saying which path it took and what it
    // cost in API calls, so Workers Logs (which records each invocation's CPU
    // time alongside it, and indexes these fields) can attribute the CPU tail;
    // analytics alone cannot split it. See CLAUDE.md. Logged once the
    // deferred writes are done, so their timings and failures are in it.
    // respondedMs is what GitHub waited (its timeout is 10 s); the invocation's
    // own wall time also counts the deferred writes
    const record = {status: response.status, result: await response.clone().text(), respondedMs: Date.now() - start}
    const logged = drain(deferred).then(() => console.log({...trace, ...record}))
    if (ctx) {
      ctx.waitUntil(logged)
    } else {
      await logged
    }
    return response
  },
}
