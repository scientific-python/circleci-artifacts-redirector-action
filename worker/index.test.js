import test, { beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import worker, { handle, keepSteps, verifySignature, mintToken, readConfig, clearCache, CONFIG_DIR, CANONICAL_CONFIG, CONFIG_NAME, TOKEN_TTL_MS, CONFIG_TTL_MS, DEDUPE_TTL_MS, KV_CONFIG_TTL_S, KV_CONFIG_PREFIX, KV_TOKEN_PREFIX, TOKEN_MARGIN_S, timed, sealingKey, seal, unseal, expireBy, cached } from './index.js'
import { parseConfig, normalizeConfig } from '../src/config.js'

beforeEach(clearCache)

const SECRET = 'webhook-secret'
// A throwaway key, generated once here, so the JWT path runs for real
const {privateKey} = crypto.generateKeyPairSync('rsa', {
  modulusLength: 2048,
  privateKeyEncoding: {type: 'pkcs8', format: 'pem'},
  publicKeyEncoding: {type: 'spki', format: 'pem'},
})
const ENV = {APP_ID: '123', PRIVATE_KEY: privateKey, WEBHOOK_SECRET: SECRET}

const CONFIG = 'artifact-path: 0/doc/index.html\njob-title: Docs preview\n'
const ARTIFACT = {url: 'https://output.circle-artifacts.com/output/job/abc/artifacts/0/doc/other.html'}

const PAYLOAD = {
  context: 'ci/circleci: build',
  state: 'success',
  sha: 'deadbeef',
  target_url: 'https://circleci.com/gh/scientific-python/demo/94',
  repository: {full_name: 'scientific-python/demo', default_branch: 'main'},
  installation: {id: 42},
}

function sign(body, secret = SECRET) {
  return 'sha256=' + crypto.createHmac('sha256', secret).update(body).digest('hex')
}

function webhook(payload, {event = 'status', secret = SECRET, method = 'POST'} = {}) {
  const body = JSON.stringify(payload)
  return new Request('https://worker.example/', {
    method,
    body: method === 'POST' ? body : undefined,
    headers: {'x-github-event': event, 'x-hub-signature-256': sign(body, secret)},
  })
}

// Fake GitHub + CircleCI. Returns the requests it saw so tests can assert on
// what would have been posted.
function backend({config = CONFIG, names = [CANONICAL_CONFIG], artifacts = {items: [ARTIFACT]}, statusCode = 201, expiresAt} = {}) {
  const seen = []
  const fetchFn = async (url, options = {}) => {
    seen.push({url, method: options.method ?? 'GET', body: options.body})
    if (url.endsWith('/access_tokens')) {
      return new Response(JSON.stringify({token: 'ghs_installation', expires_at: expiresAt}), {status: 201})
    }
    if (url.includes(`/contents/${CONFIG_DIR}?`)) {
      if (config === null) {
        return new Response('[]', {status: 200})   // .github exists, no config in it
      }
      const listing = [{type: 'dir', name: 'workflows', path: '.github/workflows'}]
        .concat(names.map((name) => ({type: 'file', name, path: `${CONFIG_DIR}/${name}`})))
      return new Response(JSON.stringify(listing), {status: 200})
    }
    if (url.includes(`/contents/${CONFIG_DIR}/`)) {
      return new Response(JSON.stringify({content: btoa(config)}), {status: 200})
    }
    if (url.includes('/artifacts')) {
      return new Response(JSON.stringify(artifacts), {status: 200})
    }
    if (url.includes('/statuses/')) {
      return new Response('{}', {status: statusCode})
    }
    throw new Error(`unexpected request: ${url}`)
  }
  return {fetchFn, seen}
}

test('posts a status for a CircleCI event', async () => {
  const {fetchFn, seen} = backend()
  const response = await handle(webhook(PAYLOAD), ENV, {fetchFn})
  assert.equal(response.status, 200)

  const posted = seen.find((r) => r.url.includes('/statuses/'))
  assert.ok(posted, 'a status was posted')
  assert.equal(posted.url, 'https://api.github.com/repos/scientific-python/demo/statuses/deadbeef')
  assert.deepEqual(JSON.parse(posted.body), {
    state: 'success',
    target_url: 'https://output.circle-artifacts.com/output/job/abc/artifacts/0/doc/index.html',
    description: 'Link to 0/doc/index.html',
    context: 'Docs preview',
  })
})

test('reads the config from the default branch, not the event', async () => {
  const {fetchFn, seen} = backend()
  await handle(webhook(PAYLOAD), ENV, {fetchFn})
  for (const read of seen.filter((r) => r.url.includes('/contents/'))) {
    assert.match(read.url, /\?ref=main$/, 'pinned to the default branch')
  }
})

test('rejects a bad signature before doing anything', async () => {
  const {fetchFn, seen} = backend()
  const response = await handle(webhook(PAYLOAD, {secret: 'wrong'}), ENV, {fetchFn})
  assert.equal(response.status, 401)
  assert.deepEqual(seen, [], 'no API calls on an unverified body')
})

test('ignores non-status events and non-CircleCI contexts without any API call', async () => {
  for (const [request, why] of [
    [webhook(PAYLOAD, {event: 'push'}), 'wrong event'],
    [webhook({...PAYLOAD, context: 'codecov/patch'}), 'wrong context'],
    [webhook({...PAYLOAD, context: undefined}), 'no context'],
  ]) {
    clearCache()
    const {fetchFn, seen} = backend()
    const response = await handle(request, ENV, {fetchFn})
    assert.equal(response.status, 200, why)
    assert.deepEqual(seen, [], `no API calls: ${why}`)
  }
})

test('ignores repos with no config file, and configs with no artifact-path', async () => {
  for (const config of [null, 'job-title: incomplete\n']) {
    clearCache()
    const {fetchFn, seen} = backend({config})
    const response = await handle(webhook(PAYLOAD), ENV, {fetchFn})
    assert.equal(response.status, 200)
    assert.ok(!seen.some((r) => r.url.includes('/statuses/')), 'nothing posted')
  }
})

test('honours no-artifact-state from the config file', async () => {
  const empty = {items: []}
  const {fetchFn, seen} = backend({config: `${CONFIG}no-artifact-state: skip\n`, artifacts: empty})
  const response = await handle(webhook(PAYLOAD), ENV, {fetchFn})
  assert.equal(response.status, 200)
  assert.ok(!seen.some((r) => r.url.includes('/statuses/')), 'nothing posted')

  clearCache()
  const green = backend({config: `${CONFIG}no-artifact-state: success\n`, artifacts: empty})
  await handle(webhook(PAYLOAD), ENV, {fetchFn: green.fetchFn})
  const posted = JSON.parse(green.seen.find((r) => r.url.includes('/statuses/')).body)
  assert.equal(posted.state, 'success')
  assert.equal(posted.description, 'No artifacts found')
  assert.equal(posted.target_url, PAYLOAD.target_url)
})

// i.e. the delivery 500s and shows up in Recent Deliveries, rather than the
// repo silently getting whatever we guessed it meant
test('a config with an unusable no-artifact-state throws', async () => {
  const {fetchFn} = backend({config: `${CONFIG}no-artifact-state: grey\n`})
  await assert.rejects(() => handle(webhook(PAYLOAD), ENV, {fetchFn}), /no-artifact-state must be one of/)
})

test('ignores a job the config does not watch', async () => {
  const {fetchFn, seen} = backend({config: 'artifact-path: p\ncircleci-jobs: other\n'})
  const response = await handle(webhook(PAYLOAD), ENV, {fetchFn})
  assert.equal(response.status, 200)
  assert.ok(!seen.some((r) => r.url.includes('/artifacts')), 'no CircleCI call either')
})

test('rejects non-POST', async () => {
  const {fetchFn} = backend()
  const response = await handle(webhook(PAYLOAD, {method: 'GET'}), ENV, {fetchFn})
  assert.equal(response.status, 405)
})

test('surfaces failures to post', async () => {
  const {fetchFn} = backend({statusCode: 403})
  await assert.rejects(() => handle(webhook(PAYLOAD), ENV, {fetchFn}), /Could not post the status: 403/)
})

test('surfaces failures to read config or mint a token', async () => {
  const broken = async (url) => url.endsWith('/access_tokens')
    ? new Response('{}', {status: 401})
    : new Response('{}', {status: 500})
  await assert.rejects(
    () => handle(webhook(PAYLOAD), ENV, {fetchFn: broken}), /Could not mint an installation token: 401/)

  const badConfig = async (url) => url.endsWith('/access_tokens')
    ? new Response(JSON.stringify({token: 't'}), {status: 201})
    : new Response('{}', {status: 500})
  await assert.rejects(
    () => handle(webhook(PAYLOAD), ENV, {fetchFn: badConfig}), new RegExp(`Could not list ${CONFIG_DIR}: 500`))
})

test('verifySignature rejects malformed headers', async () => {
  assert.equal(await verifySignature('', 'body', sign('body')), false, 'an empty secret never verifies')
  assert.equal(await verifySignature(undefined, 'body', sign('body')), false, 'nor an unset one')
  for (const header of [null, 'sha1=abc', 'sha256=nothex', 'sha256=' + 'a'.repeat(63)]) {
    assert.equal(await verifySignature(SECRET, 'body', header), false, `rejected: ${header}`)
  }
  assert.equal(await verifySignature(SECRET, 'body', sign('body')), true)
})

test('mintToken signs a real RS256 JWT', async () => {
  let authorization
  const fetchFn = async (url, options) => {
    authorization = options.headers.authorization
    return new Response(JSON.stringify({token: 'ghs_x', expires_at: '2026-11-02T13:00:00Z'}), {status: 201})
  }
  const {token, expiresAt} = await mintToken({
    appId: '123', privateKey, installationId: 7, fetchFn, now: () => 1_000_000_000_000})
  assert.equal(token, 'ghs_x')
  assert.equal(expiresAt, Date.parse('2026-11-02T13:00:00Z'))

  const [header, claims, signature] = authorization.replace('Bearer ', '').split('.')
  assert.deepEqual(JSON.parse(atob(header)), {alg: 'RS256', typ: 'JWT'})
  const parsed = JSON.parse(atob(claims))
  assert.equal(parsed.iss, '123')
  assert.equal(parsed.exp - parsed.iat, 600)
  // Verify the signature against the public half, i.e. GitHub would accept it
  const verified = crypto.createVerify('RSA-SHA256')
    .update(`${header}.${claims}`)
    .verify(privateKey, Buffer.from(signature.replace(/-/g, '+').replace(/_/g, '/'), 'base64'))
  assert.ok(verified, 'the JWT signature checks out')
})

test('readConfig returns null when there is nothing to read', async () => {
  const repo = {full_name: 'a/b', default_branch: 'main'}
  const missing = async () => new Response('{}', {status: 404})
  assert.equal(await readConfig(missing, repo, 't'), null, 'no .github directory')

  const empty = async () => new Response('[]', {status: 200})
  assert.equal(await readConfig(empty, repo, 't'), null, 'no matching file')

  const notADir = async () => new Response('{"type":"file"}', {status: 200})
  assert.equal(await readConfig(notADir, repo, 't'), null, '.github is somehow a file')

  const unreadable = async (url) => url.includes(`${CONFIG_DIR}?`)
    ? new Response(JSON.stringify([{type: 'file', name: CANONICAL_CONFIG, path: `${CONFIG_DIR}/${CANONICAL_CONFIG}`}]), {status: 200})
    : new Response('{}', {status: 500})
  await assert.rejects(() => readConfig(unreadable, repo, 't'), /Could not read .github\/circleci-artifacts.yml: 500/)
})

test('parseConfig handles the shapes a migrated workflow produces', () => {
  assert.deepEqual(parseConfig([
    '# a comment',
    '',
    'artifact-path: 0/doc/index.html',
    'job-title: "Check the rendered docs here!"',
    "circleci-jobs: 'build_docs, doc'",
    'domain: circle.scientific-python.dev  # via the proxy',
    'not a mapping line',
  ].join('\n')), {
    'artifact-path': '0/doc/index.html',
    'job-title': 'Check the rendered docs here!',
    'circleci-jobs': 'build_docs, doc',
    'domain': 'circle.scientific-python.dev',
  })
})

test('normalizeConfig applies the same defaults as the action', () => {
  const config = normalizeConfig({'artifact-path': ' p '})
  assert.deepEqual(config.jobNames, ['build_docs', 'doc', 'build'])
  assert.equal(config.domain, 'output.circle-artifacts.com')
  assert.equal(config.path, 'p')
  assert.equal(config.apiToken, '')
  assert.equal(config.noArtifactState, 'failure')
  assert.deepEqual(normalizeConfig().jobNames, ['build_docs', 'doc', 'build'])
  assert.deepEqual(normalizeConfig({'circleci-jobs': 'a, ,b '}).jobNames, ['a', 'b'])
})

test('the default entry point answers without touching the network', async (t) => {
  const logged = t.mock.method(console, 'log', () => {})
  // A bad signature is rejected before any fetch happens
  assert.equal((await worker.fetch(webhook(PAYLOAD, {secret: 'wrong'}), ENV)).status, 401)

  // An unusable private key throws while importing, i.e. still before any fetch
  const response = await worker.fetch(webhook(PAYLOAD), {...ENV, PRIVATE_KEY: 'not-a-key'})
  assert.equal(response.status, 500, 'failures surface to GitHub as a failed delivery')
  assert.ok((await response.text()).length, 'logging leaves the body readable')

  // Every delivery logs one record of the path it took, which Workers Logs
  // pairs with that invocation's CPU time
  const records = logged.mock.calls.map((call) => call.arguments[0])
  assert.equal(records.length, 2)
  assert.equal(records[0].status, 401)
  assert.equal(records[0].result, 'bad signature')
  assert.equal(records[1].status, 500)
  assert.equal(records[1].repo, 'scientific-python/demo', 'what handle() learned survives a throw')
  assert.equal(records[1].token, 'miss')
  assert.equal(records[1].isolate, records[0].isolate, 'one isolate')
  assert.equal(records[1].served, records[0].served + 1, 'counts deliveries per isolate')
})

test('the log record names the delivery and the steps taken', async (t) => {
  const logged = t.mock.method(console, 'log', () => {})
  t.mock.method(globalThis, 'fetch', backend().fetchFn)
  const request = webhook({...PAYLOAD, id: 7, created_at: '2026-12-03T12:00:00Z'})
  request.headers.set('x-github-delivery', 'abc-123')
  assert.equal((await worker.fetch(request, ENV)).status, 200)

  const record = logged.mock.calls[0].arguments[0]
  assert.equal(record.delivery, 'abc-123')
  assert.equal(record.statusId, 7, 'pairs CircleCI twins')
  assert.equal(record.created, '2026-12-03T12:00:00Z')
  assert.ok(record.respondedMs >= 0, 'what GitHub waited')
  assert.match(record.result, /^posted success: /)
  assert.ok(record.steps.some((step) => step.startsWith('First artifact: ')), 'core narration kept')
  assert.ok(record.waits.some((wait) => wait.startsWith('POST api.github.com/repos/')), 'subrequests timed')
})

test('keepSteps keeps strings and never evaluates a thunk', () => {
  const steps = []
  const log = keepSteps(steps)
  log('cheap')
  log(() => assert.fail('a thunk is the expensive kind and must not run'))
  assert.deepEqual(steps, ['cheap'])
})

test('trace records what each delivery cost', async () => {
  const {fetchFn} = backend()
  const first = {}
  await handle(webhook(PAYLOAD), ENV, {fetchFn, trace: first})
  assert.equal(first.repo, 'scientific-python/demo')
  assert.equal(first.installation, 42)
  assert.equal(first.context, 'ci/circleci: build')
  assert.equal(first.state, 'success')
  assert.equal(first.bytes, JSON.stringify(PAYLOAD).length)
  assert.equal(first.token, 'miss')
  assert.equal(first.config, 'miss')

  const second = {}
  await handle(webhook({...PAYLOAD, sha: 'cafe'}), ENV, {fetchFn, trace: second})
  assert.equal(second.token, 'hit')
  assert.equal(second.config, 'hit')

  // A delivery that stops early records nothing about caches it never reached
  const pending = {}
  await handle(webhook({...PAYLOAD, state: 'pending'}), ENV, {fetchFn, trace: pending})
  assert.equal(pending.state, 'pending')
  assert.equal(pending.token, undefined)
  assert.equal(pending.waits, undefined, 'the pending path makes no subrequest to time')
})

test('reuses the token and config across events in the same isolate', async () => {
  const {fetchFn, seen} = backend()
  await handle(webhook(PAYLOAD), ENV, {fetchFn})
  const first = seen.length
  await handle(webhook({...PAYLOAD, sha: 'cafe'}), ENV, {fetchFn})

  const second = seen.slice(first).map((r) => r.url)
  assert.ok(!second.some((u) => u.endsWith('/access_tokens')), 'token reused')
  assert.ok(!second.some((u) => u.includes('/contents/')), 'config reused')
  assert.ok(second.some((u) => u.includes('/statuses/')), 'but the status is still posted')
  assert.equal(second.length, 2, 'only CircleCI + the status POST')
})

test('refetches once each cache entry expires', async () => {
  const {fetchFn, seen} = backend()
  let clock = 1_000_000
  const now = () => clock
  await handle(webhook(PAYLOAD), ENV, {fetchFn, now})

  clock += CONFIG_TTL_MS + 1
  let before = seen.length
  await handle(webhook(PAYLOAD), ENV, {fetchFn, now})
  let urls = seen.slice(before).map((r) => r.url)
  assert.ok(urls.some((u) => u.includes('/contents/')), 'config refetched')
  assert.ok(!urls.some((u) => u.endsWith('/access_tokens')), 'token still valid')

  clock += TOKEN_TTL_MS + 1
  before = seen.length
  await handle(webhook(PAYLOAD), ENV, {fetchFn, now})
  urls = seen.slice(before).map((r) => r.url)
  assert.ok(urls.some((u) => u.endsWith('/access_tokens')), 'token refetched')
})

test('does not cache a failure', async () => {
  let fail = true
  const {fetchFn} = backend()
  const flaky = async (url, options) => (fail && url.endsWith('/access_tokens'))
    ? new Response('{}', {status: 500})
    : fetchFn(url, options)

  await assert.rejects(() => handle(webhook(PAYLOAD), ENV, {fetchFn: flaky}))
  fail = false
  const response = await handle(webhook(PAYLOAD), ENV, {fetchFn: flaky})
  assert.equal(response.status, 200, 'the next event retries instead of serving the failure')
})

test('a missing WEBHOOK_SECRET is a 401, not a crash', async () => {
  const {fetchFn, seen} = backend()
  for (const env of [{...ENV, WEBHOOK_SECRET: undefined}, {...ENV, WEBHOOK_SECRET: ''}]) {
    const response = await handle(webhook(PAYLOAD), env, {fetchFn})
    assert.equal(response.status, 401)
    assert.deepEqual(seen, [])
  }
})

test('a pending status costs no API call at all, whatever the config says', async () => {
  for (const config of [CONFIG, CONFIG + 'post-pending: true\n']) {
    clearCache()
    const {fetchFn, seen} = backend({config})
    const response = await handle(webhook({...PAYLOAD, state: 'pending'}), ENV, {fetchFn})
    assert.equal(response.status, 200)
    assert.match(await response.text(), /pending/)
    // Not even the token mint or config read: CircleCI sends a pending as
    // each job starts, so this path must stay free (both CPU and API quota)
    assert.deepEqual(seen, [], 'no API calls for a pending status')
  }
})

test('a duplicate delivery does not post the status twice', async () => {
  const {fetchFn, seen} = backend()
  const first = await handle(webhook(PAYLOAD), ENV, {fetchFn})
  const second = await handle(webhook(PAYLOAD), ENV, {fetchFn})

  assert.match(await first.text(), /^posted success/)
  assert.match(await second.text(), /already posted/)
  assert.equal(seen.filter((r) => r.url.includes('/statuses/')).length, 1, 'posted once')
})

test('but a different result for the same commit still posts', async () => {
  const {fetchFn: pendingFetch} = backend()
  await handle(webhook(PAYLOAD), ENV, {fetchFn: pendingFetch})

  // same sha and context, different artifacts (e.g. a re-run) -> must post
  const other = {url: 'https://output.circle-artifacts.com/output/job/zzz/artifacts/0/doc/other.html'}
  const {fetchFn, seen} = backend({artifacts: {items: [other]}})
  const response = await handle(webhook(PAYLOAD), ENV, {fetchFn})
  assert.match(await response.text(), /^posted success/)
  assert.equal(seen.filter((r) => r.url.includes('/statuses/')).length, 1)
})

test('the dedupe window expires', async () => {
  const {fetchFn, seen} = backend()
  let clock = 5_000_000
  const now = () => clock
  await handle(webhook(PAYLOAD), ENV, {fetchFn, now})
  clock += DEDUPE_TTL_MS + 1
  const response = await handle(webhook(PAYLOAD), ENV, {fetchFn, now})
  assert.match(await response.text(), /^posted success/)
  assert.equal(seen.filter((r) => r.url.includes('/statuses/')).length, 2)
})

test('the config file may use any of the usual spellings', async () => {
  for (const name of ['circleci-artifacts.yml', 'circleci_artifacts.yml', 'circle-artifacts.yml',
                      'circle_artifacts.yml', 'circle_artifacts.yaml']) {
    clearCache()
    const {fetchFn, seen} = backend({names: [name]})
    const response = await handle(webhook(PAYLOAD), ENV, {fetchFn})
    assert.match(await response.text(), /^posted success/, name)
    assert.ok(seen.some((r) => r.url.includes(`/contents/${CONFIG_DIR}/${name}`)), `read ${name}`)
  }
})

test('unrelated files in .github are not mistaken for config', () => {
  for (const name of ['dependabot.yml', 'release.yml', 'circleci-artifacts.txt', 'my-circle-artifacts.yml']) {
    assert.equal(CONFIG_NAME.test(name), false, name)
  }
})

test('the documented spelling wins when a repo has several', async () => {
  const {fetchFn, seen} = backend({names: ['circle_artifacts.yml', CANONICAL_CONFIG]})
  await handle(webhook(PAYLOAD), ENV, {fetchFn})
  assert.ok(seen.some((r) => r.url.includes(`/contents/${CONFIG_DIR}/${CANONICAL_CONFIG}`)))
  assert.ok(!seen.some((r) => r.url.includes('circle_artifacts.yml')))
})

// The Worker gets 10 ms of CPU per request (see CLAUDE.md) and the artifacts
// listing is ~1 MB for a large docs build, so a debug message nobody reads must
// cost nothing. `toJSON` is the tripwire: JSON.stringify() cannot serialize the
// payload without calling it. Injected through a bare response object because a
// real Response would round-trip through text and drop the hook.
test('a delivery never serializes the artifacts payload', async () => {
  const artifacts = {items: [ARTIFACT], serialized: 0}
  artifacts.toJSON = () => { artifacts.serialized++; return {items: [ARTIFACT]} }
  const base = backend()
  const fetchFn = async (url, options) => url.includes('/artifacts')
    ? {ok: true, status: 200, json: async () => artifacts}
    : base.fetchFn(url, options)

  const response = await handle(webhook(PAYLOAD), ENV, {fetchFn})
  assert.equal(response.status, 200, 'the status still posts')
  assert.equal(artifacts.serialized, 0, 'serializing it costs ~2x parsing it')
})

// A Map-backed stand-in for a Workers KV namespace, with the two calls used
function fakeKV({getError = false, putError = false, gate = null} = {}) {
  const store = new Map()
  const puts = []
  return {
    store, puts,
    async get(key) {
      if (getError) {
        throw new Error('KV get failed')
      }
      return store.get(key) ?? null
    },
    async put(key, value, options) {
      puts.push({key, value, options})
      await gate
      if (putError) {
        throw new Error('KV put limit exceeded')
      }
      store.set(key, value)
    },
  }
}
const CONFIG_NAME_KV = `${KV_CONFIG_PREFIX}scientific-python/demo@main`
const TOKEN_NAME_KV = `${KV_TOKEN_PREFIX}42`
const HOUR_FROM_NOW = () => new Date(Date.now() + 3600_000).toISOString()

// Put an entry in KV exactly as the Worker would
async function plant(kv, name, value, expires = Date.now() + 3600_000) {
  kv.store.set(name, await seal(await sealingKey(ENV.PRIVATE_KEY), name, {value, expires}))
}

test('sealed entries open only under their own name and key', async () => {
  const key = await sealingKey(ENV.PRIVATE_KEY)
  const sealed = await seal(key, 'a', {x: 1})
  assert.deepEqual(await unseal(key, 'a', sealed), {x: 1})
  assert.notEqual(await seal(key, 'a', {x: 1}), sealed, 'a fresh nonce every time')
  await assert.rejects(unseal(key, 'b', sealed), 'not under another name')
  await assert.rejects(unseal(await sealingKey('another key'), 'a', sealed), 'not under another key')
  const {iv, data} = JSON.parse(sealed)
  const flipped = (data[0] === 'A' ? 'B' : 'A') + data.slice(1)
  await assert.rejects(unseal(key, 'a', JSON.stringify({iv, data: flipped})), 'not once tampered with')
})

test('a config shared through KV survives a cold isolate, sealed', async () => {
  const kv = fakeKV()
  const {fetchFn, seen} = backend()
  const first = {}
  await handle(webhook(PAYLOAD), {...ENV, CONFIG_CACHE: kv}, {fetchFn, trace: first})
  assert.equal(first.kvConfig, 'miss')
  const put = kv.puts.find((p) => p.key === CONFIG_NAME_KV)
  assert.equal(put.options.expirationTtl, KV_CONFIG_TTL_S)
  assert.ok(!put.value.includes('Docs preview'), 'not stored in the clear')

  clearCache()   // a different isolate: the Map is empty, KV is not
  const before = seen.length
  const second = {}
  const response = await handle(webhook({...PAYLOAD, sha: 'cafe'}), {...ENV, CONFIG_CACHE: kv}, {fetchFn, trace: second})
  assert.match(await response.text(), /^posted success/)
  assert.equal(second.kvConfig, 'hit')
  assert.ok(!seen.slice(before).some((r) => r.url.includes('/contents/')), 'config not refetched')
})

test('a repo with no config ends at KV, with no token minted', async () => {
  const kv = fakeKV()
  await plant(kv, CONFIG_NAME_KV, null)
  const {fetchFn, seen} = backend()
  const trace = {}
  const response = await handle(webhook(PAYLOAD), {...ENV, CONFIG_CACHE: kv}, {fetchFn, trace})
  assert.match(await response.text(), /^ignored: no /)
  assert.deepEqual(seen, [], 'no GitHub call at all, not even the token')
  assert.equal(trace.token, undefined)
})

test('a job the cached config does not watch costs no token either', async () => {
  const kv = fakeKV()
  await plant(kv, CONFIG_NAME_KV, parseConfig(CONFIG))
  const {fetchFn, seen} = backend()
  const response = await handle(webhook({...PAYLOAD, context: 'ci/circleci: dummy_job'}), {...ENV, CONFIG_CACHE: kv}, {fetchFn})
  assert.match(await response.text(), /^ignored: not a watched job/)
  assert.deepEqual(seen, [])
})

test('the absence of a config is stored too, not just a config', async () => {
  const kv = fakeKV()
  const {fetchFn} = backend({config: null})
  await handle(webhook(PAYLOAD), {...ENV, CONFIG_CACHE: kv}, {fetchFn})
  const entry = await unseal(await sealingKey(ENV.PRIVATE_KEY), CONFIG_NAME_KV, kv.store.get(CONFIG_NAME_KV))
  assert.equal(entry.value, null)
})

test('a planted config is ignored, not obeyed', async () => {
  // What someone able to write KV but not read the Worker's secrets could try:
  // an unsealed entry, and a sealed one moved here from another repo's name
  const evil = {...parseConfig(CONFIG), domain: 'evil.example'}
  const other = `${KV_CONFIG_PREFIX}someone/else@main`
  const sealedElsewhere = fakeKV()
  await plant(sealedElsewhere, other, evil)
  for (const stored of [JSON.stringify({config: evil}), sealedElsewhere.store.get(other)]) {
    clearCache()
    const kv = fakeKV()
    kv.store.set(CONFIG_NAME_KV, stored)
    const {fetchFn} = backend()
    const trace = {}
    const text = await (await handle(webhook(PAYLOAD), {...ENV, CONFIG_CACHE: kv}, {fetchFn, trace})).text()
    assert.equal(trace.kvConfig, 'unreadable')
    assert.match(text, /^posted success: https:\/\/output\.circle-artifacts\.com\//, 'the real config, read from GitHub')
  }
})

test('a token shared through KV saves the mint on a cold isolate, and is never in the clear', async () => {
  const kv = fakeKV()
  const {fetchFn, seen} = backend({expiresAt: HOUR_FROM_NOW()})
  const first = {}
  await handle(webhook(PAYLOAD), {...ENV, CONFIG_CACHE: kv}, {fetchFn, trace: first})
  assert.equal(first.kvToken, 'miss')
  const put = kv.puts.find((p) => p.key === TOKEN_NAME_KV)
  assert.ok(Math.abs(put.options.expirationTtl - (3600 - TOKEN_MARGIN_S)) <= 2, 'stored until the margin before expiry')
  assert.ok(![...kv.store.values()].some((v) => v.includes('ghs_installation')), 'sealed in KV')

  clearCache()
  const before = seen.length
  const second = {}
  const response = await handle(webhook({...PAYLOAD, sha: 'cafe'}), {...ENV, CONFIG_CACHE: kv}, {fetchFn, trace: second})
  assert.match(await response.text(), /^posted success/)
  assert.equal(second.kvToken, 'hit')
  const after = seen.slice(before)
  assert.ok(!after.some((r) => r.url.endsWith('/access_tokens')), 'no mint')
  assert.ok(after.some((r) => r.url.includes('/statuses/')), 'still posted')
  assert.ok(!JSON.stringify([first, second]).includes('ghs_'), 'never in the trace, so never logged')
})

test('a token from KV is not kept in memory past its own expiry', async () => {
  let clock = Date.now()
  const now = () => clock
  const kv = fakeKV()
  await plant(kv, TOKEN_NAME_KV, 'ghs_from_kv', clock + 60_000)   // a minute of life left
  await plant(kv, CONFIG_NAME_KV, parseConfig(CONFIG))
  const {fetchFn, seen} = backend({expiresAt: HOUR_FROM_NOW()})
  const trace = {}
  await handle(webhook(PAYLOAD), {...ENV, CONFIG_CACHE: kv}, {fetchFn, now, trace})
  assert.equal(trace.kvToken, 'hit')
  assert.ok(!seen.some((r) => r.url.endsWith('/access_tokens')))

  clock += 61_000   // well inside TOKEN_TTL_MS, but past what that token had left
  await handle(webhook({...PAYLOAD, sha: 'cafe'}), {...ENV, CONFIG_CACHE: kv}, {fetchFn, now})
  assert.ok(seen.some((r) => r.url.endsWith('/access_tokens')), 'minted afresh')
})

test('a token with no stated expiry is used but not shared', async () => {
  const kv = fakeKV()
  const {fetchFn} = backend()   // no expires_at
  const response = await handle(webhook(PAYLOAD), {...ENV, CONFIG_CACHE: kv}, {fetchFn})
  assert.match(await response.text(), /^posted success/)
  assert.ok(!kv.store.has(TOKEN_NAME_KV))
})

test('expireBy only ever shortens a cached entry', async () => {
  let clock = 0
  const now = () => clock
  cached('k', 1000, async () => 'v', now)
  expireBy('k', 5000)
  expireBy('missing', 1)
  clock = 999
  assert.equal(await cached('k', 1000, async () => 'new', now), 'v', 'not lengthened')
  expireBy('k', 500)
  assert.equal(await cached('k', 1000, async () => 'new', now), 'new', 'shortened')
})

test('a failing KV never fails a delivery', async () => {
  for (const [options, expected] of [[{getError: true}, 'unreadable'], [{putError: true}, 'put-error']]) {
    clearCache()
    const {fetchFn} = backend({expiresAt: HOUR_FROM_NOW()})
    const trace = {}
    const response = await handle(webhook(PAYLOAD), {...ENV, CONFIG_CACHE: fakeKV(options)}, {fetchFn, trace})
    assert.match(await response.text(), /^posted success/, expected)
    assert.equal(trace.kvConfig, expected)
    assert.equal(trace.kvToken, expected)
  }
})

test('KV writes finish after the response, and are still logged', async (t) => {
  clearCache()
  const logged = t.mock.method(console, 'log', () => {})
  t.mock.method(globalThis, 'fetch', backend({expiresAt: HOUR_FROM_NOW()}).fetchFn)
  let open
  const kv = fakeKV({gate: new Promise((resolve) => {
    open = resolve
  })})
  const pending = []
  const response = await worker.fetch(webhook(PAYLOAD), {...ENV, CONFIG_CACHE: kv}, {waitUntil: (p) => pending.push(p)})
  // Answered while both puts are still blocked
  assert.match(await response.text(), /^posted success/)
  assert.equal(kv.store.size, 0, 'nothing written yet')
  assert.equal(pending.length, 1)
  assert.equal(logged.mock.callCount(), 0, 'the record waits for the writes')

  open()
  await Promise.all(pending)
  assert.equal(kv.store.size, 2)
  const record = logged.mock.calls[0].arguments[0]
  assert.equal(record.kvToken, 'miss')
  assert.ok(record.waits.some((w) => w.startsWith('kvToken put ok')), 'put timed')
  assert.ok(record.waits.some((w) => w.startsWith('kvConfig put ok')), 'put timed')
})

test('a KV entry says why it missed, and how long a hit had left', async () => {
  clearCache()
  const kv = fakeKV()
  await plant(kv, CONFIG_NAME_KV, parseConfig(CONFIG))
  await plant(kv, TOKEN_NAME_KV, 'ghs_stale', Date.now() - 1000)   // served past its life
  const {fetchFn} = backend({expiresAt: HOUR_FROM_NOW()})
  const trace = {}
  await handle(webhook(PAYLOAD), {...ENV, CONFIG_CACHE: kv}, {fetchFn, trace})
  assert.equal(trace.kvConfig, 'hit')
  assert.ok(trace.kvConfigLeftS > 3500 && trace.kvConfigLeftS <= 3600, String(trace.kvConfigLeftS))
  assert.equal(trace.kvToken, 'expired')
  assert.equal(trace.kvTokenLeftS, undefined)
})

test('the token is fetched alongside the artifact check, not after it', async () => {
  clearCache()
  const kv = fakeKV()
  await plant(kv, CONFIG_NAME_KV, parseConfig(CONFIG))
  const {fetchFn: answer, seen} = backend({expiresAt: HOUR_FROM_NOW()})
  let minting
  const minted = new Promise((resolve) => {
    minting = resolve
  })
  const fetchFn = async (url, options) => {
    if (url.endsWith('/access_tokens')) {
      minting()
    }
    if (url.includes('/artifacts')) {
      // Held until the mint has started: without the prefetch it never would
      await Promise.race([minted, new Promise((_, reject) => setTimeout(() => reject(new Error('token not prefetched')), 2000))])
    }
    return answer(url, options)
  }
  const response = await handle(webhook(PAYLOAD), {...ENV, CONFIG_CACHE: kv}, {fetchFn})
  assert.match(await response.text(), /^posted success/)
  assert.equal(seen.filter((r) => r.url.endsWith('/access_tokens')).length, 1, 'minted once')

  // An unwatched job never pays for it
  clearCache()
  const quiet = fakeKV()
  await plant(quiet, CONFIG_NAME_KV, parseConfig(CONFIG))
  const other = backend()
  await handle(webhook({...PAYLOAD, context: 'ci/circleci: lint'}), {...ENV, CONFIG_CACHE: quiet}, {fetchFn: other.fetchFn})
  assert.equal(other.seen.length, 0)
})

test('a prefetched token nobody needs still settles before the request ends', async (t) => {
  // Workers drop the settling of a promise whose request has ended, and this
  // one is cached for the next delivery on the isolate, so the request is
  // kept alive (ctx.waitUntil) until the mint finishes
  clearCache()
  t.mock.method(console, 'log', () => {})
  const kv = fakeKV()
  await plant(kv, CONFIG_NAME_KV, parseConfig(`${CONFIG}no-artifact-state: skip\n`))
  const {fetchFn: answer} = backend({artifacts: {items: []}, expiresAt: HOUR_FROM_NOW()})
  let open
  const gate = new Promise((resolve) => {
    open = resolve
  })
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (url.endsWith('/access_tokens')) {
      await gate
    }
    return answer(url, options)
  })
  const pending = []
  const response = await worker.fetch(webhook(PAYLOAD), {...ENV, CONFIG_CACHE: kv}, {waitUntil: (p) => pending.push(p)})
  assert.match(await response.text(), /^ignored: not a watched job, or no artifacts/)
  let ended = false
  Promise.all(pending).then(() => {
    ended = true
  })
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.equal(ended, false, 'still waiting on the mint')
  open()
  await Promise.all(pending)
  assert.ok(kv.store.has(TOKEN_NAME_KV), 'and the token it got is shared')
})

test('a prefetched token that fails fails the delivery, once', async () => {
  clearCache()
  const kv = fakeKV()
  await plant(kv, CONFIG_NAME_KV, parseConfig(CONFIG))
  const {fetchFn: answer} = backend()
  const fetchFn = async (url, options) => {
    if (url.endsWith('/access_tokens')) {
      throw new Error('mint failed')
    }
    return answer(url, options)
  }
  await assert.rejects(handle(webhook(PAYLOAD), {...ENV, CONFIG_CACHE: kv}, {fetchFn}), /mint failed/)

  // and one nobody ends up needing is not an unhandled rejection
  clearCache()
  const skip = fakeKV()
  await plant(skip, CONFIG_NAME_KV, parseConfig(`${CONFIG}no-artifact-state: skip\n`))
  const {fetchFn: empty} = backend({artifacts: {items: []}})
  const unhandled = []
  const onUnhandled = (reason) => unhandled.push(reason)
  process.on('unhandledRejection', onUnhandled)
  try {
    const kept = []
    const response = await handle(webhook(PAYLOAD), {...ENV, CONFIG_CACHE: skip}, {fetchFn: async (url, options) => {
      if (url.endsWith('/access_tokens')) {
        throw new Error('mint failed')
      }
      return empty(url, options)
    }, defer: (p) => kept.push(p)})
    assert.match(await response.text(), /^ignored: not a watched job, or no artifacts/)
    await Promise.all(kept)   // kept alive, and resolves rather than rejects
    await new Promise((resolve) => setTimeout(resolve, 10))
  } finally {
    process.off('unhandledRejection', onUnhandled)
  }
  assert.deepEqual(unhandled, [])
})

test('trace times every subrequest, in order, with how it ended', async () => {
  // A clock that only moves when the backend is waited on, as on Workers
  let clock = Date.now()
  const now = () => clock
  const {fetchFn: untimed} = backend({expiresAt: new Date(clock + 3600_000).toISOString()})
  const fetchFn = async (url, options) => {
    clock += url.includes('/contents/') ? 300 : 7
    return untimed(url, options)
  }
  const trace = {}
  const response = await handle(webhook(PAYLOAD), {...ENV, CONFIG_CACHE: fakeKV()}, {fetchFn, now, trace})
  assert.match(await response.text(), /^posted success/)
  assert.deepEqual(trace.waits, [
    'kvConfig get ok 0ms',
    'kvToken get ok 0ms',
    'POST api.github.com/app/installations/42/access_tokens 201 7ms',
    'kvToken put ok 0ms',
    // the ?ref=main query string is dropped
    `GET api.github.com/repos/scientific-python/demo/contents/${CONFIG_DIR} 200 300ms`,
    `GET api.github.com/repos/scientific-python/demo/contents/${CONFIG_DIR}/${CANONICAL_CONFIG} 200 300ms`,
    'kvConfig put ok 0ms',
    'GET circleci.com/api/v2/project/gh/scientific-python/demo/94/artifacts 200 7ms',
    'POST api.github.com/repos/scientific-python/demo/statuses/deadbeef 201 7ms',
  ])
})

test('a subrequest that throws is timed too, and still throws', async () => {
  const trace = {}
  const fetchFn = async () => {
    throw new Error('network down')
  }
  await assert.rejects(handle(webhook(PAYLOAD), ENV, {fetchFn, trace}), /network down/)
  assert.equal(trace.waits.length, 1)
  assert.match(trace.waits[0], /^POST api\.github\.com\/app\/installations\/42\/access_tokens threw \d+ms$/)
})

test('timed defaults to the real clock', async () => {
  const waits = []
  assert.equal(await timed(waits, 'x', async () => 5), 5)
  assert.match(waits[0], /^x ok \d+ms$/)
})
