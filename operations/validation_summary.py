#!/usr/bin/env python3
"""Private read-only fourteen-day sales scorecard; unavailable evidence is never zero."""
import argparse
import contextlib
import datetime as dt
import json
import pathlib
import sqlite3
import sys
from quickstart_summary import controlled_ids

DAY = 86400000
TARGETS = {'orders': 10, 'payerLabels': 5, 'returningLabels': 3, 'purchaseDates': 5}
PRODUCTS = ('check', 'verify', 'compare', 'extract', 'security')


def instant(value):
    parsed = dt.datetime.fromisoformat(value.replace('Z', '+00:00'))
    if parsed.tzinfo is None:
        raise ValueError('Timestamp must include a timezone')
    return int(parsed.timestamp() * 1000)


def iso(value):
    return dt.datetime.fromtimestamp(value / 1000, dt.timezone.utc).isoformat()


def measures(rows):
    wallets = {}
    dates = set()
    for row in rows:
        day = iso(row['paid_at'])[:10]
        dates.add(day)
        if row['customer_id']:
            wallets.setdefault(row['customer_id'], set()).add(day)
    return {'orders': len(rows), 'payerLabels': len(wallets),
            'returningLabels': sum(len(days) > 1 for days in wallets.values()),
            'purchaseDates': len(dates),
            'ordersMissingPayerIdentity': sum(not r['customer_id'] for r in rows)}


def summarize(db, excluded, start, now, *, evidence_now=None, purchase_retention_days=14):
    if now < start:
        raise ValueError('Observation precedes the validation window')
    if not 14 <= purchase_retention_days <= 90:
        raise ValueError("Purchase retention must match the verified source configuration")
    evidence_now = max(now, evidence_now if evidence_now is not None else now)
    retained = start >= evidence_now - purchase_retention_days * DAY
    end, midpoint = start + 14 * DAY, start + 7 * DAY
    stop = min(now, end)
    db.row_factory = sqlite3.Row
    # Both ledgers are required. Do not backfill absent product/evaluation metadata.
    rows = db.execute("""SELECT d.job_id,d.product,d.customer_id,d.source,d.evaluation,q.paid_at
        FROM demand_jobs d LEFT JOIN quickstart_jobs q ON q.job_id=d.job_id
        WHERE d.at<=? ORDER BY q.paid_at,d.job_id LIMIT 50001""", (stop,)).fetchall()
    if len(rows) > 50000:
        raise ValueError('Measurement exceeds its reviewed row bound')
    rows = [r for r in rows if r['job_id'] not in excluded
            and r['source'] not in ('monitor', 'test-client')]
    missing_time = sum(r['paid_at'] is None for r in rows)
    paid = [r for r in rows if r['paid_at'] is not None and start <= r['paid_at'] < stop]
    eligible = [r for r in paid if r['evaluation'] == 0 and r['product'] in PRODUCTS]
    first = [r for r in eligible if r['paid_at'] < midpoint]
    second = [r for r in eligible if r['paid_at'] >= midpoint]
    total, week1, week2 = measures(eligible), measures(first), measures(second)
    diagnostics = dict(db.execute('SELECT key,value FROM demand_meta'))
    setup_diagnostics = dict(db.execute('SELECT key,value FROM quickstart_meta'))
    unclassified = sum(r['evaluation'] == 0 and r['product'] not in PRODUCTS for r in paid)
    complete = (retained and unclassified == 0 and not diagnostics.get('write_failures') and not diagnostics.get('capacity_drops')
                and not setup_diagnostics.get('write_failures') and not setup_diagnostics.get('capacity_drops')
                and 0 < diagnostics.get('started_at', now + 1) <= start and missing_time == 0)
    ids = {r['job_id'] for r in eligible}
    events = db.execute("""SELECT job_id,event FROM demand_events WHERE at>=? AND at<?
        AND mode='production' AND source NOT IN ('monitor','test-client') LIMIT 50001""", (start, stop)).fetchall()
    if len(events) > 50000:
        raise ValueError('Event observation exceeds its reviewed bound')
    feedback = db.execute('SELECT job_id,useful FROM demand_feedback WHERE at>=? AND at<? LIMIT 5001',
                          (start, stop)).fetchall()
    if len(feedback) > 5000:
        raise ValueError('Feedback observation exceeds its reviewed bound')
    flags = {key: total[key] >= threshold for key, threshold in TARGETS.items()}
    flags['weekTwoOrdersExceedWeekOne'] = week2['orders'] > week1['orders']
    flags['weekTwoPayersExceedWeekOne'] = week2['payerLabels'] > week1['payerLabels']
    reached = complete and all(flags.values())
    return {'available': True, 'complete': complete, 'observedAt': iso(now),
            'windowStart': iso(start), 'windowEndExclusive': iso(end), 'observedThroughExclusive': iso(stop),
            'phase': 'week_one' if now < midpoint else 'week_two' if now < end else 'window_closed',
            'targets': TARGETS, 'qualifyingPurchases': total, 'weekOne': week1, 'weekTwo': week2,
            'criteria': flags, 'minimumSalesBarMet': reached,
            'decisionSupport': 'window_open' if now < end else
                'minimum_sales_bar_met_review_usefulness_and_costs' if reached else
                'repeatable_growth_not_demonstrated' if complete else 'insufficient_measurement_at_deadline',
            'excludedLikelyEvaluationPurchases': sum(r['evaluation'] != 0 for r in paid),
            'unclassifiedProductPurchases': unclassified,
            'controlledJobCount': len(excluded),
            'unknownSettlementTimes': missing_time,
            'perProduct': {product: measures([r for r in eligible if r['product'] == product]) for product in PRODUCTS},
            'observedUse': {event: len({r['job_id'] for r in events if r['job_id'] in ids and r['event'] == event})
                            for event in ('report_retrieved', 'release_brief_retrieved', 'artifact_retrieved')},
            'observedUsefulness': {'useful': sum(r['job_id'] in ids and r['useful'] == 1 for r in feedback),
                                   'notUseful': sum(r['job_id'] in ids and r['useful'] == 0 for r in feedback)},
            'controlledLedgerLoaded': True,
            'purchaseWindowRetained': retained,
            'assumedVerifiedPurchaseRetentionDays': purchase_retention_days,
            'limitations': ['Payer labels are wallets, not verified people or agents. Different UTC dates do not prove distinct tasks.',
                'Non-evaluation hosts are not confirmed real-world use; the heuristic can miss evaluations.',
                'Counts exclude known controlled jobs and caller-labelled monitors/test clients. Unlabelled operator traffic may remain.',
                'Use and usefulness counts are retained observations; zero does not prove unread or unhelpful. They may expire before a late retrospective review.',
                'Purchase/product metadata starts at instrumentation cutover and lasts at most ninety days; expired or absent history is not reconstructed.',
                'Usefulness submissions are unverified bearer-job responses, not confirmed buyer opinions.',
                'This minimum sales bar is not profitability or full product validation. Unit costs, revenue and customer outcomes require separate evidence.']}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--db', required=True)
    parser.add_argument('--controlled-directory', required=True)
    parser.add_argument('--start', required=True)
    parser.add_argument('--as-of')
    parser.add_argument('--purchase-retention-days', type=int, default=14,
                        help='Verified minimum source retention during this window (14-90; conservative default 14)')
    args = parser.parse_args()
    try:
        excluded = set(controlled_ids(args.controlled_directory))
        start = instant(args.start)
        evidence_now = int(dt.datetime.now(dt.timezone.utc).timestamp() * 1000)
        now = instant(args.as_of) if args.as_of else evidence_now
        uri = pathlib.Path(args.db).resolve().as_uri() + '?mode=ro'
        with contextlib.closing(sqlite3.connect(uri, uri=True, timeout=10)) as db:
            db.execute('PRAGMA query_only=ON')
            db.execute('BEGIN')
            result = summarize(db, excluded, start, now, evidence_now=evidence_now,
                               purchase_retention_days=args.purchase_retention_days)
        print(json.dumps(result, indent=2))
        return 0
    except (OSError, ValueError, TypeError, OverflowError, sqlite3.Error):
        print(json.dumps({'available': False, 'reason': 'Validation scorecard unavailable; inspect the controlled ledger, schema and window. Missing evidence is not zero sales.'}))
        return 1


if __name__ == '__main__':
    raise SystemExit(main())
