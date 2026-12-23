import json
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

import restart_slot as restart
from release_router import ReleaseRouter
from release_slots import FENCED, WarmSlots
from test_release_slots import container


class RestartTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.state = Path(temp.name)
        self.router = ReleaseRouter(3404, self.state / "hold", alternate_port=3402)
        self.router.resume_release = lambda owner, release: self.router.resume(owner)
        self.old = container("a", "old", 3402, FENCED, "exited")
        self.live = container("b", "live", 3404, FENCED, "running")
        self.actions = []
        self.backend = WarmSlots(self.docker, lambda port, timeout: port == 3404, self.state / "intent",
                                 slots={3402: "old", 3404: "live"}, volume="fixture-db")
        self.service = SimpleNamespace(state=self.state, router=self.router, backend=self.backend)
        slots = await self.backend.inventory()
        self.target = slots[3404]["release"]
        self.sha = self.target["sha"]
        old = slots[3402]["release"]
        self.records = {
            "switch.json": dict(previous=old, candidate=self.target, state="switched", trafficConfirmed=True),
            "queue-result.json": dict(sha=self.sha, state="deployed", active=self.sha),
            self.sha+".json": dict(candidate=self.sha, image=self.target["image"], previous=old["sha"],
                                    previousImage=old["image"], previousContainer=old["container"],
                                    candidateContainer=self.target["container"], independentReview="review",
                                    migratedSchemaSha256="schema"),
            restart.controller.BACKUP.name: {},
        }
        def read(path):
            return self.records[path.name] if path.name in self.records else json.loads(path.read_text())
        self.enterContext(patch.object(restart.controller, "trusted_json", side_effect=read))
        self.enterContext(patch.object(restart.controller, "route_connected", return_value=True))
        self.enterContext(patch.object(restart.controller, "retention_block", return_value=None))
        self.backup = self.enterContext(patch.object(restart.controller, "valid_backup", return_value=True))
        self.database = self.enterContext(patch.object(restart.controller, "database_ready", return_value=(True, "schema")))

    def docker(self, binary, *args, timeout):
        if args[0] == "inspect":
            return json.dumps([self.old, self.live])
        self.assertTrue(self.router.status()["held"])
        self.assertEqual(args[-1], self.live["Id"])
        self.actions.append(args[0])
        if args[0] == "kill":
            self.assertEqual(args[1], "--signal=TERM")
            self.live["State"].update(Running=False, Status="exited")
        else:
            self.assertEqual(args[0], "start")
            self.live["State"].update(Running=True, Status="running", StartedAt="restart")

    async def test_exact_slot_and_rollback_journal_preserved(self):
        result = await restart.restart(self.service, self.sha)
        self.assertEqual(result["release"], self.target)
        self.assertEqual(self.actions, ["kill", "start"])
        self.assertFalse(self.router.status()["held"])
        self.assertEqual(list(self.state.iterdir()), [])

    async def test_refuses_busy_database_stale_backup_wrong_revision_and_existing_hold(self):
        self.database.return_value = (False, "schema")
        with self.assertRaises(RuntimeError):
            await restart.restart(self.service, self.sha)
        self.database.return_value = (True, "schema")
        self.backup.return_value = False
        with self.assertRaises(RuntimeError):
            await restart.restart(self.service, self.sha)
        self.backup.return_value = True
        self.records["queue-result.json"]["active"] = "a"*40
        with self.assertRaises(RuntimeError):
            await restart.restart(self.service, self.sha)
        self.records["queue-result.json"]["active"] = self.sha
        self.router.hold("operator")
        with self.assertRaises(RuntimeError):
            await restart.restart(self.service, self.sha)
        self.assertEqual(self.router.holder, "operator")
        self.assertEqual(self.actions, [])

    async def test_busy_after_drain_resumes_without_stopping_running_slot(self):
        self.database.side_effect = [(True, "schema"), (False, "schema")]
        with self.assertRaises(RuntimeError):
            await restart.restart(self.service, self.sha)
        self.assertFalse(self.router.status()["held"])
        self.assertFalse((self.state / "restart.json").exists())
        self.assertEqual(self.actions, [])

    async def test_slow_request_restores_healthy_traffic_without_stop(self):
        self.router.active = 1
        with patch.object(restart.ReleaseSwitch, "drain", side_effect=TimeoutError):
            with self.assertRaises(TimeoutError):
                await restart.restart(self.service, self.sha)
        self.assertFalse(self.router.status()["held"])
        self.assertFalse((self.state / "restart.json").exists())
        self.assertEqual(self.actions, [])

    async def test_recovery_of_held_running_slot_does_not_stop_it(self):
        owner = "a"*32
        self.router.hold(owner)
        (self.state / "restart.json").write_text(json.dumps(dict(release=self.target, owner=owner)))
        await restart.restart(self.service, self.sha, recover=True)
        self.assertFalse(self.router.status()["held"])
        self.assertEqual(self.actions, [])

    async def test_interrupted_after_stop_recovers_only_same_container(self):
        self.database.side_effect = [(True, "schema"), (True, "schema"), (True, "unexpected")]
        with self.assertRaises(RuntimeError):
            await restart.restart(self.service, self.sha)
        self.assertEqual(self.actions, ["kill"])
        self.database.side_effect = None
        self.live["Id"] = "c"*64
        with self.assertRaises(RuntimeError):
            await restart.restart(self.service, self.sha, recover=True)
        self.assertTrue(self.router.status()["held"])
        self.live["Id"] = self.target["container"]
        await restart.restart(self.service, self.sha, recover=True)
        self.assertEqual(self.actions, ["kill", "start"])
        self.assertFalse(self.router.status()["held"])


if __name__ == "__main__":
    unittest.main()
