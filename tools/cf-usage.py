#!/usr/bin/env python3
"""Report Cloudflare Workers usage for this Worker against the free-tier quota.

Uses $CLOUDFLARE_API_TOKEN when set, otherwise the OAuth token wrangler stored
at `wrangler login`. The stored one expires within the hour and this script
cannot refresh it, so export the API token if you got tired of logging back in.
A token needs only **Account Analytics: Read** if $CLOUDFLARE_ACCOUNT_ID is also
exported, and additionally Account Settings: Read if it is not.

Usage: ./cf-usage.py [days] [--check] [--until TIME]  (default 7 days)

days may be fractional (CI uses 1.05, a day plus slack for a late cron), and
--until ends the window somewhere other than now, e.g. 2026-11-19T00:00, to
look back at an incident.

--check exits non-zero when something needs attention -- failed deliveries
(more than FAILED_PER_DAY responses that are 5xx or 401 per day of the
window), non-success invocation outcomes (which is where exceededCpu kills
appear), a peak day past half the request quota, or no traffic at all -- so CI
can turn the report into an issue.

Failed deliveries come from the HTTP status the Worker answered with. The
invocation outcome cannot show them: a delivery the Worker fails on purpose,
with a 500 so it shows in the App's Recent Deliveries, is still a `success`
invocation. Both Worker bugs of November and December 2026 were visible only
here. GitHub itself fails a status POST now and then (about one a few days),
hence a threshold rather than any 500; the outages ran at 50+ a day. A 401 is
a webhook signature mismatch, i.e. a broken WEBHOOK_SECRET, which fails every
delivery. Other 4xx (405 for a stray GET) are reported but never fail it.
The counts are from adaptive (sampled) analytics, so approximate. A CPU p99 over the limit is reported but does not fail the check on
its own: Cloudflare tolerates occasional overruns, and the harm from
consistent ones shows up as exceededCpu outcomes, which do fail it (gh-132).
"""
import argparse
import json
import os
import re
import sys
import urllib.error
import urllib.request
from datetime import datetime, timedelta, timezone
from pathlib import Path

GRAPHQL = 'https://api.cloudflare.com/client/v4/graphql'
DAILY_FREE_REQUESTS = 100_000  # Workers free plan, per UTC day
FREE_CPU_LIMIT_US = 10_000  # 10 ms per invocation; over it, status is exceededCpu
FAILED_PER_DAY = 5  # see the docstring: GitHub blips are ~1 per few days, outages 50+/day
CONFIG = Path('~/.config/.wrangler/config/default.toml').expanduser()


def token():
    if os.environ.get('CLOUDFLARE_API_TOKEN'):
        return os.environ['CLOUDFLARE_API_TOKEN']
    if not CONFIG.exists():
        sys.exit(f'{CONFIG} does not exist; run `npx wrangler login`')
    m = re.search(r'oauth_token\s*=\s*"([^"]+)"', CONFIG.read_text())
    if not m:
        sys.exit(f'no oauth_token in {CONFIG}; run `npx wrangler login`')
    return m.group(1)


def api(url, tok, body=None):
    headers = {'Authorization': f'Bearer {tok}', 'Content-Type': 'application/json'}
    req = urllib.request.Request(url, body, headers)
    try:
        with urllib.request.urlopen(req) as fid:
            return json.load(fid)
    except urllib.error.HTTPError as exc:
        # 400 is a malformed token, 401/403 an expired or under-scoped one. A
        # traceback here reads as a bug in this script, but the usual cause is
        # simply that wrangler's stored token aged out an hour after `login`.
        if exc.code not in (400, 401, 403):
            raise
        sys.exit(
            f'Cloudflare returned {exc.code} for {url}.\n'
            'The token is invalid, expired, or lacks Account Analytics: Read. '
            'Either run `npx wrangler login` again, or export CLOUDFLARE_API_TOKEN.'
        )


def gql(tok, query, variables):
    res = api(GRAPHQL, tok, json.dumps(dict(query=query, variables=variables)).encode())
    if res.get('errors'):
        sys.exit(json.dumps(res['errors'], indent=2))
    return res['data']


QUERY = """
query($tag:string!, $start:Time!, $end:Time!, $script:string!) {
  viewer { accounts(filter:{accountTag:$tag}) {
    workersInvocationsAdaptive(limit:1000, orderBy:[date_ASC], filter:{
        datetime_geq:$start, datetime_leq:$end, scriptName:$script}) {
      dimensions { date }
      sum { requests errors subrequests }
      quantiles { cpuTimeP50 cpuTimeP99 wallTimeP50 }
    }
  }}
}"""

# Invocation outcomes: anything other than `success` is worth knowing about, and
# `exceededCpu` is the one the free plan's 10 ms limit actually produces.
STATUS_QUERY = """
query($tag:string!, $start:Time!, $end:Time!, $script:string!) {
  viewer { accounts(filter:{accountTag:$tag}) {
    workersInvocationsAdaptive(limit:100, filter:{
        datetime_geq:$start, datetime_leq:$end, scriptName:$script}) {
      dimensions { status httpResponseStatus }
      sum { requests }
    }
  }}
}"""


def main():
    parser = argparse.ArgumentParser(description=__doc__.split('\n')[0])
    parser.add_argument('days', nargs='?', type=float, default=7)
    parser.add_argument('--check', action='store_true')
    parser.add_argument('--until', type=datetime.fromisoformat)
    opts = parser.parse_args()
    days, check = opts.days, opts.check
    tok = token()

    wrangler = Path(__file__).resolve().parent.parent / 'wrangler.toml'
    script = re.search(r'^name\s*=\s*"([^"]+)"', wrangler.read_text(), re.M).group(1)
    # Looking the account up costs an extra permission -- listing accounts needs
    # Account Settings: Read, on top of the Account Analytics: Read the report
    # itself needs. Take the ID from the environment when it is there so a token
    # minted just for this can carry the single analytics permission.
    account = os.environ.get('CLOUDFLARE_ACCOUNT_ID') or api(
        'https://api.cloudflare.com/client/v4/accounts', tok)['result'][0]['id']

    end = opts.until.replace(tzinfo=opts.until.tzinfo or timezone.utc) if opts.until \
        else datetime.now(timezone.utc)
    start = end - timedelta(days=days)
    fmt = '%Y-%m-%dT%H:%M:%SZ'
    rows = gql(tok, QUERY, dict(
        tag=account, script=script,
        start=start.strftime(fmt), end=end.strftime(fmt),
    ))['viewer']['accounts'][0]['workersInvocationsAdaptive']
    if not rows:
        sys.exit(f'no requests to {script} in the last {days:g} days')

    print(f'{script}  (last {days:g} days to {end:%Y-%m-%d %H:%M} UTC, free tier = {DAILY_FREE_REQUESTS:,} req/day)\n')
    print(f'{"date":<12}{"reqs":>7}{"errs":>6}{"subreq":>8}{"cpu p50":>9}{"cpu p99":>9}'
          f'{"% of quota":>12}')
    print('-' * 63)
    for row in rows:
        n = row['sum']['requests']
        q = row['quantiles']
        print(f'{row["dimensions"]["date"]:<12}{n:>7}{row["sum"]["errors"]:>6}'
              f'{row["sum"]["subrequests"]:>8}{q["cpuTimeP50"]:>7}us{q["cpuTimeP99"]:>7}us'
              f'{100 * n / DAILY_FREE_REQUESTS:>11.3f}%')

    total = sum(row['sum']['requests'] for row in rows)
    errors = sum(row['sum']['errors'] for row in rows)
    peak = max(row['sum']['requests'] for row in rows)
    mean = total / len(rows)
    print('-' * 63)
    print(f'{len(rows)} active days | {total:,} requests | {errors} errors')
    print(f'mean {mean:,.0f}/day ({100 * mean / DAILY_FREE_REQUESTS:.3f}% of quota), '
          f'peak {peak:,} ({100 * peak / DAILY_FREE_REQUESTS:.3f}%)')
    print(f'room to grow {DAILY_FREE_REQUESTS / peak:,.0f}x before the peak day hits the cap')

    statuses = gql(tok, STATUS_QUERY, dict(
        tag=account, script=script,
        start=start.strftime(fmt), end=end.strftime(fmt),
    ))['viewer']['accounts'][0]['workersInvocationsAdaptive']
    bad, answered = {}, {}
    for row in statuses:
        dims, n = row['dimensions'], row['sum']['requests']
        if dims['status'] != 'success':
            bad[dims['status']] = bad.get(dims['status'], 0) + n
        answered[dims['httpResponseStatus']] = answered.get(dims['httpResponseStatus'], 0) + n
    print('invocation outcomes: ' + (', '.join(f'{k}={v}' for k, v in bad.items())
                                     if bad else 'all success'))
    others = {k: v for k, v in sorted(answered.items()) if k != 200}
    print('responses other than 200: ' + (', '.join(f'{k}={v}' for k, v in others.items())
                                          if others else 'none'))
    failed = sum(v for k, v in answered.items() if k >= 500 or k == 401)

    problems = []
    if failed > FAILED_PER_DAY * max(days, 1):
        problems.append(
            f'{failed} failed deliveries (5xx or 401) in {days:g} days, over the '
            f'{FAILED_PER_DAY}/day threshold; Workers Logs has the `result` of each')
    if bad:
        problems.append(
            'non-success invocation outcomes: '
            + ', '.join(f'{k}={v}' for k, v in bad.items()))
    if peak > DAILY_FREE_REQUESTS / 2:
        problems.append(
            f'peak day used {100 * peak / DAILY_FREE_REQUESTS:.0f}% of the '
            f'{DAILY_FREE_REQUESTS:,} req/day quota')
    # Requests are not the binding constraint at this scale; CPU per invocation
    # is. But a p99 over the limit is a leading indicator, not harm: Cloudflare
    # tolerates occasional overruns, and the kills that consistent ones produce
    # fail the check as exceededCpu outcomes above. Failing on the p99 alone
    # meant a weekly issue for a standing condition with zero kills (gh-132),
    # which only trains people to ignore the alert.
    worst = max(row['quantiles']['cpuTimeP99'] for row in rows)
    if worst > FREE_CPU_LIMIT_US:
        print(f'NOTE: peak cpu p99 {worst / 1000:.1f}ms exceeds the free '
              f'{FREE_CPU_LIMIT_US / 1000:.0f}ms/invocation limit; Cloudflare tolerates '
              f'infrequent overruns but kills consistent ones (error 1102)')
    for problem in problems:
        print(f'PROBLEM: {problem}')
    if check and problems:
        sys.exit('--check: the PROBLEMs above need attention')


main()
