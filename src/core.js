// Everything both front ends share: given a GitHub `status` event payload and
// the options for a repo, work out which commit status to post.
//
// This module deliberately uses nothing Node-specific -- only the global fetch
// -- so that it also runs in a Cloudflare Worker (see worker/index.js).

import { DEFAULT_DOMAIN } from './config.js'

// Pick the job whose artifacts should be linked. A single-job workflow is
// unambiguous; otherwise prefer a job the user asked for, and fall back to the
// first one.
export function pickJob(items, jobNames) {
  if (items.length === 1) {
    return items[0]
  }
  return items.find((job) => jobNames.includes(job.name)) ?? items[0]
}

// Turn a legacy OAuth target_url (…/gh/<org>/<repo>/<build>) into the v2
// artifacts endpoint.
export function legacyArtifactsUrl(target) {
  const [orgId, repoId, buildId] = new URL(target).pathname.split('/').slice(-3)
  return `https://circleci.com/api/v2/project/gh/${orgId}/${repoId}/${buildId}/artifacts`
}

// Build the URL to link to: the requested artifact if anything was uploaded,
// otherwise the CircleCI job itself (rewriting the domain only makes sense for
// artifact URLs). `first` is the URL of any one artifact, or null if the job
// uploaded none -- every artifact of a job shares the job segment we want.
export function redirectUrl(first, path, domain, fallback) {
  if (first == null) {
    return fallback
  }
  // e.g., https://output.circle-artifacts.com/output/job/<uuid>/artifacts/0/doc/index.html
  const job = first.split('/output/')[1].split('/artifacts/')[0]
  return `https://${domain}/output/${job}/artifacts/${path}`
}

// The status reports whether the link is usable, not whether the CircleCI job
// passed (gh-57): a job can fail late and still upload good artifacts, and the
// job's own status already reports the failure.
//
// Returns null when there are no artifacts and the repo asked for no status at
// all, which is a legitimate outcome rather than a red one for a job that is
// expected to upload nothing (a "[skip circle]" commit, say).
export function statusFor(payloadState, hasArtifacts, path, noArtifactState = 'failure') {
  if (payloadState === 'pending') {
    return {state: payloadState, description: 'Waiting for CircleCI ...'}
  }
  if (hasArtifacts) {
    return {state: 'success', description: `Link to ${path}`}
  }
  if (noArtifactState === 'skip') {
    return null
  }
  return {state: noArtifactState, description: 'No artifacts found'}
}

// Fail loudly on a non-2xx response. Without this a 404 or a rate limit
// surfaces as a confusing "cannot read properties of undefined" downstream.
async function assertOk(response, url) {
  if (!response.ok) {
    const body = await response.text().catch(() => '')
    throw new Error(`CircleCI API returned ${response.status} for ${url}: ${body.slice(0, 200)}`)
  }
}

// Fetch JSON from the CircleCI API. Used for the small responses; the artifacts
// listing is the big one and goes through firstArtifactUrl below instead.
export async function fetchJson(fetchFn, url, options) {
  const response = await fetchFn(url, options)
  await assertOk(response, url)
  return response.json()
}

// Only two facts about the artifacts listing matter: whether the job uploaded
// anything, and the URL of one entry. A large docs build lists thousands of
// files and runs to ~1 MB, so parsing it in full to read a single string costs
// ~2.2 ms of the Worker's 10 ms budget building objects we immediately drop --
// the same waste gh-126 removed on the serialize side, and now the largest
// single cost left. Scan the bytes as they arrive, stop at the first `url`, and
// cancel the rest of the download.
//
// This cannot be fooled by a path that contains the text `"url":`, because an
// unescaped `"` only ever appears as JSON syntax, never inside a string value.
const FIRST_URL = /"url"\s*:\s*"((?:[^"\\]|\\.)*)"/

// Past this much with no match the response is not the shape this optimizes
// for, so stop rescanning a growing buffer and fall back to parsing it.
const SCAN_LIMIT = 262144

function firstUrlOf(artifacts) {
  return artifacts.items.length ? artifacts.items[0].url : null
}

// Fetch the artifacts listing and return the URL of the first artifact, or null
// when the job uploaded none. Throws on a non-2xx response or an unparseable
// body, exactly as a plain fetch-and-parse would.
export async function firstArtifactUrl(fetchFn, url, options) {
  const response = await fetchFn(url, options)
  await assertOk(response, url)
  if (!response.body) {
    // Whatever we were handed has no stream to scan, so do it the plain way.
    return firstUrlOf(await response.json())
  }
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  try {
    for (;;) {
      const {done, value} = await reader.read()
      if (value) {
        buffer += decoder.decode(value, {stream: true})
      }
      if (buffer.length <= SCAN_LIMIT) {
        const match = FIRST_URL.exec(buffer)
        if (match) {
          // Re-parse the matched text so JSON escapes survive the shortcut
          return JSON.parse(`"${match[1]}"`)
        }
      }
      if (done) {
        // No artifacts, or not the shape above. The body is fully buffered by
        // now and an empty listing is tiny, so parsing costs nothing here and
        // keeps a malformed body throwing rather than reading as "no artifacts".
        return firstUrlOf(JSON.parse(buffer))
      }
    }
  } finally {
    // Stops the transfer when we bailed out early; harmless once it is drained
    reader.cancel().catch(() => {})
  }
}

// The IDs a workflow-style target_url carries: the segment after `workflow(s)`
// and, when present, the one after `job(s)`. Read by name rather than by
// position, because CircleCI keeps adding segments: since 2026-11-09 the URL
// is .../workflow/<workflow-id>/job/<job-id>, and taking the last segment as
// the workflow ID made every such delivery fail with "Workflow not found".
export function workflowIds(target) {
  const parts = new URL(target).pathname.split('/')
  const after = (names) => {
    const at = parts.findIndex((part) => names.includes(part))
    return at === -1 ? undefined : parts[at + 1]
  }
  return {workflowId: after(['workflow', 'workflows']), jobId: after(['job', 'jobs'])}
}

function isWorkflowUrl(target) {
  return target.includes('/pipelines/circleci/') || target.includes('app.circleci.com/workflow/')
}

// The job a workflow-style target_url reports on:
// .../pipelines/circleci/<org-id>/<project-id>/<pipe-seq>/workflows/<workflow-id>
// OR
// .../workflow/<workflow-id>[/job/<job-id>]
async function workflowJob(target, jobNames, fetchFn, log) {
  const {workflowId, jobId} = workflowIds(target)
  log(`workflow: ${workflowId}`)
  const jobs = await fetchJson(fetchFn, `https://circleci.com/api/v2/workflow/${workflowId}/job`)
  if (!jobs.items.length) {
    throw new Error(`No jobs returned for workflow ${workflowId}`)
  }
  // A URL that names its job is the status of exactly that job, so use it
  // rather than guessing from circleci-jobs; fall back if it is not listed
  const named = jobs.items.find((item) => jobId != null && (item.id === jobId || String(item.job_number) === jobId))
  const job = named ?? pickJob(jobs.items, jobNames)
  log(`Using job ${job.name} of ${jobs.items.map((item) => item.name).join(', ')}`)
  return job
}

// Work out the artifacts endpoint for a status target_url, which comes in two
// flavours depending on how the project is connected to GitHub.
export async function artifactsUrlFor(target, jobNames, fetchFn, log) {
  if (isWorkflowUrl(target)) {
    const job = await workflowJob(target, jobNames, fetchFn, log)
    return `https://circleci.com/api/v2/project/${job.project_slug}/${job.job_number}/artifacts`
  }
  // Legacy OAuth URL (…/gh/<org>/<repo>/<build>)
  return legacyArtifactsUrl(target)
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

// The job's UUID, which is all the artifact host needs, or null for a legacy
// URL, which carries only a build number. Free when the URL names its job.
export async function jobUuidFor(target, jobNames, fetchFn, log) {
  if (!isWorkflowUrl(target)) {
    return null
  }
  const {jobId} = workflowIds(target)
  if (jobId != null && UUID.test(jobId)) {
    return jobId
  }
  return (await workflowJob(target, jobNames, fetchFn, log)).id
}

// Whether the artifact host serves `url`. It needs no token for a public
// project, unlike the artifacts API, which since 2026-11-18 answers 404 to an
// unauthenticated request. The host serves web pages itself but redirects
// other files (.md, objects.inv) to S3, while an unknown or private job
// redirects back into CircleCI, to a login page.
export async function artifactExists(fetchFn, url) {
  const response = await fetchFn(url, {redirect: 'manual', headers: {'user-agent': 'curl/7.85.0'}})
  // Only the status matters; a docs page can be large, so do not download it
  response.body?.cancel().catch(() => {})
  if (response.status === 200) {
    return true
  }
  if (response.status >= 300 && response.status < 400) {
    const location = response.headers.get('location')
    return location != null && !/(^|\.)circle(ci|-artifacts)\.com$/.test(new URL(location, url).hostname)
  }
  if (response.status === 404) {
    return false
  }
  throw new Error(`Artifact host returned ${response.status} for ${url}`)
}

// The whole job: from a status payload plus config, produce the commit status
// to create, or null when this event is none of our business. Throws when
// CircleCI cannot be reached or returns something unusable.
//
// `log` is called with either a string or, for messages that are expensive to
// build, a thunk returning one. A sink that discards debug output must simply
// not call the thunk; see the CPU note below.
// Each job reports itself as a "ci/circleci: <name>" status context
export function isWatched(config, context) {
  return config.jobNames.some((name) => context === `ci/circleci: ${name}`)
}

export async function resolveStatus({payload, config, fetchFn = globalThis.fetch, log = () => {}}) {
  if (!isWatched(config, payload.context)) {
    log(`Ignoring context: ${payload.context}`)
    return null
  }
  if (payload.state === 'pending' && !config.postPending) {
    // Skipping these halves the statuses posted, and every status posted is
    // itself a status event that comes back around (gh-27)
    log('Ignoring pending status: post-pending is off')
    return null
  }
  if (!payload.target_url) {
    // Some status events carry no URL at all, so there is nothing to link to
    log('Ignoring status with no target_url')
    return null
  }
  log(`state: ${payload.state}, target_url: ${payload.target_url}`)

  const target = payload.target_url.split('?')[0]   // strip any ?utm=…
  const first = config.apiToken === ''
    ? await probeArtifact(target, config, fetchFn, log)
    : await listArtifacts(target, config, fetchFn, log)
  log(`First artifact: ${first}`)

  const status = statusFor(payload.state, first != null, config.path, config.noArtifactState)
  if (status === null) {
    log('Ignoring: no artifacts, and no-artifact-state is "skip"')
    return null
  }
  return {
    url: redirectUrl(first, config.path, config.domain, payload.target_url),
    state: status.state,
    description: status.description,
    context: config.jobTitle || `${payload.context} artifact`,
  }
}

// Without a token the artifacts API is closed, so check the configured path on
// the artifact host instead. That reports on this one file rather than on
// whether the job uploaded anything; a directory path works with its trailing
// slash, which the host serves as its index.html.
async function probeArtifact(target, config, fetchFn, log) {
  const jobId = await jobUuidFor(target, config.jobNames, fetchFn, log)
  if (jobId == null) {
    return listArtifacts(target, config, fetchFn, log)
  }
  const url = `https://${DEFAULT_DOMAIN}/output/job/${jobId}/artifacts/${config.path}`
  log(`Checking: ${url}`)
  return await artifactExists(fetchFn, url) ? url : null
}

async function listArtifacts(target, config, fetchFn, log) {
  const artifactsUrl = await artifactsUrlFor(target, config.jobNames, fetchFn, log)
  log(`Fetching JSON: ${artifactsUrl}`)
  // Only send a token when we have one: CircleCI rejects a bogus token with
  // a 401 even for public projects, but is happy with no token at all
  const headers = {'accept': 'application/json', 'user-agent': 'curl/7.85.0'}
  if (config.apiToken !== '') {
    headers['Circle-Token'] = config.apiToken
  }
  return firstArtifactUrl(fetchFn, artifactsUrl, {headers})
}
