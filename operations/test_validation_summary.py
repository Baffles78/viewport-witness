import datetime as dt
import json
import sqlite3
import unittest
from validation_summary import summarize, instant, DAY

START = instant('2026-11-28T15:09:51Z')


class ValidationSummaryTests(unittest.TestCase):
    def setUp(self):
        self.db = sqlite3.connect(':memory:')
        self.db.executescript("""
        CREATE TABLE demand_jobs(job_id TEXT,product TEXT,customer_id TEXT,session TEXT,source TEXT,at INTEGER,evaluation INTEGER);
        CREATE TABLE quickstart_jobs(job_id TEXT,paid_at INTEGER);
        CREATE TABLE demand_meta(key TEXT,value INTEGER);
        CREATE TABLE quickstart_meta(key TEXT,value INTEGER);
        CREATE TABLE demand_events(job_id TEXT,event TEXT,source TEXT,mode TEXT,at INTEGER);
        CREATE TABLE demand_feedback(job_id TEXT,useful INTEGER,at INTEGER);
        """)
        self.db.execute('INSERT INTO demand_meta VALUES(?,?)', ('started_at', START - 1000))

    def tearDown(self):
        self.db.close()

    def add(self, identifier, customer, day, source='unknown', evaluation=0, created=None):
        paid = START + day * DAY + 1000
        self.db.execute('INSERT INTO demand_jobs VALUES(?,?,?,?,?,?,?)',
                        (identifier, 'check', customer, None, source, paid if created is None else created, evaluation))
        self.db.execute('INSERT INTO quickstart_jobs VALUES(?,?)', (identifier, paid))

    def test_fixed_two_week_bar_and_anonymous_output(self):
        schedule = [('a', 0), ('b', 1), ('c', 2), ('a', 7), ('b', 8),
                    ('c', 9), ('d', 10), ('e', 11), ('d', 12), ('e', 13)]
        for index, (payer, day) in enumerate(schedule):
            self.add('private-job-' + str(index), 'private-payer-' + payer, day)
        self.db.execute('INSERT INTO demand_events VALUES(?,?,?,?,?)',
                        ('private-job-0', 'release_brief_retrieved', 'unknown', 'production', START + DAY))
        self.db.execute('INSERT INTO demand_feedback VALUES(?,?,?)', ('private-job-0', 1, START + DAY))
        result = summarize(self.db, set(), START, START + 14 * DAY)
        self.assertTrue(result['minimumSalesBarMet'])
        self.assertEqual(result['weekOne']['orders'], 3)
        self.assertEqual(result['weekTwo']['orders'], 7)
        self.assertEqual(result['qualifyingPurchases']['payerLabels'], 5)
        self.assertEqual(result['observedUse']['release_brief_retrieved'], 1)
        self.assertEqual(result['observedUsefulness']['useful'], 1)
        self.assertNotIn('private-payer-', json.dumps(result))
        self.assertNotIn('private-job-', json.dumps(result))
        self.assertEqual(result['decisionSupport'], 'minimum_sales_bar_met_review_usefulness_and_costs')

    def test_controls_and_evaluations_do_not_become_growth(self):
        self.add('controlled', 'a', 0)
        self.add('monitor', 'b', 1, source='monitor')
        self.add('test-client', 'c', 2, source='test-client')
        self.add('evaluation', 'd', 3, evaluation=1)
        result = summarize(self.db, {'controlled'}, START, START + 14 * DAY)
        self.assertEqual(result['qualifyingPurchases']['orders'], 0)
        self.assertEqual(result['excludedLikelyEvaluationPurchases'], 1)
        self.assertFalse(result['minimumSalesBarMet'])
        self.assertEqual(result['decisionSupport'], 'repeatable_growth_not_demonstrated')

    def test_authoritative_acceptance_time_and_open_window(self):
        self.add('late-settlement', 'a', 0, created=START - 3 * DAY)
        self.add('outside-window', 'b', 15)
        result = summarize(self.db, set(), START, START + DAY)
        self.assertEqual(result['qualifyingPurchases']['orders'], 1)
        self.assertEqual(result['phase'], 'week_one')
        self.assertEqual(result['decisionSupport'], 'window_open')
        self.assertFalse(result['minimumSalesBarMet'])

    def test_missing_or_failed_measurement_is_not_a_clean_zero(self):
        self.db.execute('INSERT INTO demand_meta VALUES(?,?)', ('capacity_drops', 1))
        result = summarize(self.db, set(), START, START + 14 * DAY)
        self.assertFalse(result['complete'])
        self.assertEqual(result['decisionSupport'], 'insufficient_measurement_at_deadline')
        self.db.execute('DROP TABLE demand_jobs')
        with self.assertRaises(sqlite3.Error):
            summarize(self.db, set(), START, START + DAY)

    def test_readonly_snapshot_does_not_mutate_source(self):
        self.add('real', 'payer', 0)
        self.db.commit()
        self.db.execute('PRAGMA query_only=ON')
        self.db.execute('BEGIN')
        before = self.db.total_changes
        result = summarize(self.db, set(), START, START + DAY)
        self.assertTrue(result['available'])
        self.assertEqual(self.db.total_changes, before)

    def test_unknown_products_are_not_labelled_as_evaluations(self):
        self.add('future-product', 'payer', 0)
        self.db.execute("UPDATE demand_jobs SET product='unclassified'")
        result = summarize(self.db, set(), START, START + DAY)
        self.assertEqual(result['excludedLikelyEvaluationPurchases'], 0)
        self.assertEqual(result['unclassifiedProductPurchases'], 1)
        self.assertFalse(result['complete'])

    def test_expired_history_cannot_be_confirmed_zero_even_when_backdated(self):
        for observed in (START + 14 * DAY, START + 100 * DAY):
            result = summarize(self.db, set(), START, observed,
                               evidence_now=START + 100 * DAY, purchase_retention_days=90)
            self.assertFalse(result['complete'])
            self.assertFalse(result['purchaseWindowRetained'])
            self.assertEqual(result['decisionSupport'], 'insufficient_measurement_at_deadline')
        retained = summarize(self.db, set(), START, START + 15 * DAY, purchase_retention_days=90)
        self.assertTrue(retained['complete'])
        conservative = summarize(self.db, set(), START, START + 15 * DAY)
        self.assertFalse(conservative['complete'])

    def test_timezone_and_window_validation(self):
        self.assertEqual(START, instant('2026-11-28T10:09:51-05:00'))
        with self.assertRaises(ValueError):
            instant('2026-11-28T10:09:51')
        with self.assertRaises(ValueError):
            summarize(self.db, set(), START, START - 1)


if __name__ == '__main__':
    unittest.main()
