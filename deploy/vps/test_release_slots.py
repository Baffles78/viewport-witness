import copy
import json
import tempfile
import unittest
from pathlib import Path

from release_slots import FENCED, LEGACY, WarmSlots, error_fingerprint


def container(letter, name, port, command, status):
    return {
        "Id": letter * 64, "Name": "/" + name, "Image": "sha256:" + letter * 64,
        "Path": command[0], "Args": command[1:],
        "Config": {"Labels": {"org.opencontainers.image.revision": letter * 40},
                   "Cmd": command, "User": "pwuser", "Env": ["DB_PATH=/data/vw.db", "DATA_DIR=/data"]},
        "HostConfig": {"PortBindings": {"3000/tcp": [{"HostIp": "127.0.0.1", "HostPort": str(port)}]},
                       "RestartPolicy": {"Name": "no"}, "ReadonlyRootfs": True, "Privileged": False,
                       "NetworkMode": "isolated-fixture", "CapAdd": None, "CapDrop": ["ALL"],
                       "SecurityOpt": ["no-new-privileges"], "PidsLimit": 96,
                       "Memory": 768000000, "NanoCpus": 1000000000, "Init": True, "Sysctls": None},
        "Mounts": [{"Destination": "/data", "Name": "fixture-db", "Type": "volume", "RW": True}],
        "State": {"Status": status, "Running": status == "running", "StartedAt": "stamp-" + letter},
    }


class SlotTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.pending = Path(temporary.name) / "pending.json"
        self.old = container("a", "old-slot", 3402, LEGACY, "running")
        self.new = container("b", "new-slot", 3404, FENCED, "created")
        self.actions = []
        self.lose_stop_reply = False
        self.backend = WarmSlots(self.docker, self.readiness, self.pending,
                                 slots={3402: "old-slot", 3404: "new-slot"}, volume="fixture-db")

    def docker(self, binary, *args, timeout):
        self.assertEqual(binary, "docker")
        if args[0] == "inspect":
            return json.dumps([self.old, self.new])
        self.actions.append(args)
        if args[:2] == ("kill", "--signal=TERM"):
            slot = next(row for row in (self.old, self.new) if row["Id"] == args[-1])
            slot["State"].update(Status="exited", Running=False)
            if self.lose_stop_reply:
                raise RuntimeError("No acknowledgement.")
        elif args[0] == "start":
            self.assertFalse(self.old["State"]["Running"] or self.new["State"]["Running"])
            slot = next(row for row in (self.old, self.new) if row["Id"] == args[-1])
            slot["State"].update(Status="running", Running=True, StartedAt="new stamp")
        else:
            raise AssertionError(args)
        return ""

    def readiness(self, port, timeout):
        return {3402: self.old, 3404: self.new}[port]["State"]["Running"]

    async def test_keeps_exact_previous_container_for_rollback(self):
        del self.old["HostConfig"]["Sysctls"]
        previous = await self.backend.current()
        candidate = await self.backend.candidate(previous, "b"*40, "sha256:"+"b"*64)
        self.lose_stop_reply = True
        await self.backend.replace(candidate)
        self.assertEqual(await self.backend.current(), candidate)
        self.assertFalse(self.pending.exists())
        await self.backend.replace(previous)
        self.assertEqual(await self.backend.current(), previous)
        self.assertEqual(self.actions, [
            ("kill", "--signal=TERM", "a"*64), ("start", "b"*64),
            ("kill", "--signal=TERM", "b"*64), ("start", "a"*64),
        ])

    async def test_unsettled_stop_prevents_any_further_transition(self):
        self.pending.write_text(json.dumps({"port": 3402, "container": "a"*64, "action": "stop",
                                            "startedAt": self.old["State"]["StartedAt"]}), encoding="utf-8")
        with self.assertRaisesRegex(RuntimeError, "still unconfirmed"):
            await self.backend.current()
        self.assertTrue(self.pending.exists())
        self.assertEqual(self.actions, [])
        self.old["State"].update(Status="exited", Running=False)
        self.assertIsNone(await self.backend.current())
        self.assertFalse(self.pending.exists())

    async def test_docker_verified_failed_start_permits_restoring_the_previous_slot(self):
        previous = await self.backend.current()
        self.old["State"].update(Status="exited", Running=False)
        state = self.new["State"]
        self.pending.write_text(json.dumps({"port": 3404, "container": "b"*64, "action": "start",
                                            "startedAt": state["StartedAt"],
                                            "errorFingerprint": error_fingerprint(state)}), encoding="utf-8")
        with self.assertRaisesRegex(RuntimeError, "still unconfirmed"):
            await self.backend.current()
        state["Error"] = "Docker recorded a start failure."
        self.assertIsNone(await self.backend.current())
        self.assertFalse(self.pending.exists())
        await self.backend.replace(previous)
        self.assertEqual(await self.backend.current(), previous)

    async def test_rejects_different_data_volume_restart_policy_or_runtime_environment(self):
        original = copy.deepcopy(self.new)
        for mutation in (
            lambda row: row["Mounts"][0].update(Name="wrong-db"),
            lambda row: row["HostConfig"]["RestartPolicy"].update(Name="always"),
            lambda row: row["Config"]["Env"].append("PAYMENT_MODE=test"),
            lambda row: row["HostConfig"]["PortBindings"]["3000/tcp"][0].update(HostIp="0.0.0.0"),
        ):
            self.new = copy.deepcopy(original)
            mutation(self.new)
            with self.assertRaises(RuntimeError):
                await self.backend.current()
        self.assertEqual(self.actions, [])

    async def test_unfenced_candidate_is_refused_and_two_writers_fail_closed(self):
        previous = await self.backend.current()
        self.new["Config"]["Cmd"], self.new["Path"], self.new["Args"] = LEGACY, LEGACY[0], LEGACY[1:]
        with self.assertRaisesRegex(RuntimeError, "exact fenced candidate"):
            await self.backend.candidate(previous, "b"*40, "sha256:"+"b"*64)
        self.new["State"].update(Status="running", Running=True)
        with self.assertRaisesRegex(RuntimeError, "More than one"):
            await self.backend.current()
        self.assertEqual(self.actions, [])

    async def test_rejected_prepared_slot_is_not_retried(self):
        previous = await self.backend.current()
        self.new["State"]["Error"] = "Docker recorded a start failure."
        with self.assertRaisesRegex(RuntimeError, "exact fenced candidate"):
            await self.backend.candidate(previous, "b"*40, "sha256:"+"b"*64)
        self.assertEqual(self.actions, [])


if __name__ == "__main__":
    unittest.main()
