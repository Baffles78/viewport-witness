import asyncio
import contextlib
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from release_router import ReleaseRouter


class ReleaseRouterTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.hold_file = Path(directory.name) / "held"
        self.requests = []
        self.finished = asyncio.Event()
        self.old_request = asyncio.Event()
        self.version = b"previous"
        self.upstream = await asyncio.start_server(self.respond, "127.0.0.1", 0)
        self.port = self.upstream.sockets[0].getsockname()[1]
        self.router = ReleaseRouter(self.port, self.hold_file, max_pending=1, wait_seconds=0.5)
        self.inlet = await asyncio.start_server(self.router.handle_client, "127.0.0.1", 0)
        self.addAsyncCleanup(self.close_listener, self.upstream)
        self.addAsyncCleanup(self.close_listener, self.inlet)
        self.addCleanup(self.finished.set)

    async def respond(self, reader, writer):
        try:
            request = await reader.readline()
            if not request:
                return
            self.requests.append(request)
            if request == b"accepted\n":
                self.old_request.set()
                await self.finished.wait()
            if request != b"disconnect\n":
                writer.write(self.version + b"\n")
                await writer.drain()
        finally:
            writer.close()

    async def connect(self, payload):
        port = self.inlet.sockets[0].getsockname()[1]
        reader, writer = await asyncio.open_connection("127.0.0.1", port)
        writer.write(payload + b"\n")
        await writer.drain()
        writer.write_eof()
        self.addAsyncCleanup(self.close_writer, writer)
        return reader

    async def test_drain_and_resume_after_upstream_switch(self):
        older = await self.connect(b"accepted")
        await asyncio.wait_for(self.old_request.wait(), 1)
        self.assertEqual(self.router.hold(), {"held": True, "active": 1, "pending": 0, "holder": "operator"})
        replacement = ReleaseRouter(self.port, self.hold_file)
        self.assertTrue(replacement.status()["held"])
        queued = await self.connect(b"queued")
        self.finished.set()
        self.assertEqual(await asyncio.wait_for(older.readline(), 1), b"previous\n")
        self.assertNotIn(b"queued\n", self.requests)
        self.version = b"replacement"
        self.router.resume()
        self.assertEqual(await asyncio.wait_for(queued.readline(), 1), b"replacement\n")
        self.assertEqual(self.requests, [b"accepted\n", b"queued\n"])
        self.assertFalse(ReleaseRouter(self.port, self.hold_file).status()["held"])

    async def test_hold_is_bounded_and_never_replays_failed_requests(self):
        self.router.hold()
        queued = await self.connect(b"waiting")
        for _ in range(30):
            if self.router.status()["pending"]:
                break
            await asyncio.sleep(0.005)
        self.assertEqual(self.router.status()["pending"], 1)
        rejected = await self.connect(b"excess")
        await self.assert_dropped(rejected)
        await self.assert_dropped(queued)
        self.router.resume()
        dropped = await self.connect(b"disconnect")
        await self.assert_dropped(dropped)
        self.assertEqual(self.requests, [b"disconnect\n"])

    async def test_only_the_owner_can_release_a_persisted_hold(self):
        owner = "a" * 32
        self.router.hold(owner)
        restarted = ReleaseRouter(self.port, self.hold_file)
        self.assertEqual(restarted.status()["holder"], owner)
        with self.assertRaises(PermissionError):
            restarted.resume()
        self.assertTrue(restarted.resume(owner)["holder"] is None)

    async def test_slot_change_requires_an_owned_hold_and_drained_connections(self):
        alternate = self.port + 1 if self.port < 65535 else self.port - 1
        relay = ReleaseRouter(self.port, self.hold_file, alternate_port=alternate)
        owner = "a" * 32
        with self.assertRaises(PermissionError):
            relay.resume_at(owner, alternate)
        relay.hold(owner)
        with self.assertRaises(PermissionError):
            relay.resume_at("b" * 32, alternate)
        with self.assertRaises(ValueError):
            relay.resume_at(owner, 0)
        relay.active = 1
        with self.assertRaisesRegex(RuntimeError, "outgoing connections"):
            relay.resume_at(owner, alternate)
        self.assertTrue(relay.status()["held"])
        self.assertEqual(relay.status()["upstreamPort"], self.port)
        self.assertFalse(relay.selection_file.exists())

    async def test_restart_between_selecting_a_slot_and_releasing_traffic(self):
        alternate = self.port + 1 if self.port < 65535 else self.port - 1
        relay = ReleaseRouter(self.port, self.hold_file, alternate_port=alternate)
        owner = "a" * 32
        relay.hold(owner)
        with patch.object(relay, "resume", side_effect=OSError("interrupted")), self.assertRaises(OSError):
            relay.resume_at(owner, alternate)
        restarted = ReleaseRouter(self.port, self.hold_file, alternate_port=alternate)
        self.assertTrue(restarted.status()["held"])
        self.assertEqual(restarted.status()["upstreamPort"], alternate)
        self.assertFalse(restarted.resume_at(owner, self.port)["held"])
        self.assertEqual(ReleaseRouter(self.port, self.hold_file, alternate_port=alternate).upstream_port, self.port)

    async def test_selected_slot_serves_requests_after_restart(self):
        async def reply(reader, writer):
            try:
                if await reader.readline():
                    writer.write(b"alternate\n")
                    await writer.drain()
            finally:
                writer.close()

        other = await asyncio.start_server(reply, "127.0.0.1", 0)
        self.addAsyncCleanup(self.close_listener, other)
        alternate = other.sockets[0].getsockname()[1]
        relay = ReleaseRouter(self.port, self.hold_file, alternate_port=alternate)
        owner = "a" * 32
        relay.hold(owner)
        relay.resume_at(owner, alternate)
        with self.assertRaisesRegex(RuntimeError, "not configured"):
            ReleaseRouter(self.port, self.hold_file)
        restarted = ReleaseRouter(self.port, self.hold_file, alternate_port=alternate)
        inlet = await asyncio.start_server(restarted.handle_client, "127.0.0.1", 0)
        self.addAsyncCleanup(self.close_listener, inlet)
        reader, writer = await asyncio.open_connection("127.0.0.1", inlet.sockets[0].getsockname()[1])
        self.addAsyncCleanup(self.close_writer, writer)
        writer.write(b"one request\n")
        await writer.drain()
        writer.write_eof()
        self.assertEqual(await asyncio.wait_for(reader.readline(), 1), b"alternate\n")
        self.assertEqual(self.requests, [])

    async def test_larger_hold_carries_eighty_unique_requests_through_once(self):
        self.router.max_pending = 256
        self.router.wait_seconds = 5
        self.router.hold()
        payloads = [str(index).encode() for index in range(80)]
        readers = await asyncio.gather(*(self.connect(payload) for payload in payloads))
        async with asyncio.timeout(4):
            while self.router.status()["pending"] != len(payloads):
                await asyncio.sleep(.01)
        self.assertEqual(self.requests, [])
        self.version = b"replacement"
        self.router.resume()
        async with asyncio.timeout(4):
            replies = await asyncio.gather(*(reader.readline() for reader in readers))
        self.assertEqual(replies, [b"replacement\n"] * len(payloads))
        self.assertCountEqual(self.requests, [payload + b"\n" for payload in payloads])

    @staticmethod
    async def close_listener(listener):
        listener.close()
        await listener.wait_closed()

    @staticmethod
    async def close_writer(writer):
        writer.close()
        with contextlib.suppress(ConnectionError):
            await writer.wait_closed()

    async def assert_dropped(self, reader):
        with contextlib.suppress(ConnectionError):
            self.assertEqual(await asyncio.wait_for(reader.read(), 1), b"")


if __name__ == "__main__":
    unittest.main()
