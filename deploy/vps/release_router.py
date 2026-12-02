"""A loopback relay that holds new connections while the service owner changes."""

import argparse
import asyncio
import contextlib
import json
import os
import re
import signal
from pathlib import Path
from uuid import uuid4


async def copy_stream(reader, writer):
    while chunk := await reader.read(65536):
        writer.write(chunk)
        await writer.drain()
    if writer.can_write_eof():
        writer.write_eof()


def sync_directory(path):
    if os.name == "posix":
        directory = os.open(path, os.O_RDONLY)
        try:
            os.fsync(directory)
        finally:
            os.close(directory)


def save_marker(path, value):
    temporary = path.with_name(path.name + "." + uuid4().hex)
    try:
        with temporary.open("x", encoding="utf-8") as marker:
            marker.write(value + "\n")
            marker.flush()
            os.fsync(marker.fileno())
        temporary.replace(path)
        sync_directory(path.parent)
    finally:
        temporary.unlink(missing_ok=True)


class ReleaseRouter:
    def __init__(self, upstream_port, hold_file, max_pending=64, wait_seconds=15, alternate_port=None):
        self.hold_file = hold_file
        self.alternate_port = alternate_port
        self.allowed_ports = {port for port in (upstream_port, alternate_port) if port is not None}
        self.selection_file = hold_file.with_name(hold_file.name + ".upstream")
        self.upstream_port = self.saved_upstream(upstream_port)
        self.max_pending = max_pending
        self.wait_seconds = wait_seconds
        self.ready = asyncio.Event()
        self.holder = self.saved_holder()
        if self.holder is None:
            self.ready.set()
        self.active = 0
        self.pending = 0

    def status(self):
        status = {"held": not self.ready.is_set(), "active": self.active, "pending": self.pending, "holder": self.holder}
        if self.alternate_port is not None:
            status["upstreamPort"] = self.upstream_port
            status["slots"] = sorted(self.allowed_ports)
        return status

    def saved_upstream(self, primary):
        try:
            selected = self.selection_file.read_text(encoding="utf-8").strip()
        except FileNotFoundError:
            return primary
        if selected not in {str(port) for port in self.allowed_ports}:
            raise RuntimeError("The saved release slot is not configured.")
        return int(selected)

    def saved_holder(self):
        try:
            return self.hold_file.read_text(encoding="utf-8").strip() or "operator"
        except FileNotFoundError:
            return None

    def hold(self, owner="operator"):
        if not re.fullmatch(r"(?:operator|[a-f0-9]{32})", owner):
            raise ValueError("Invalid release hold owner.")
        if self.holder is not None and self.holder != owner:
            raise PermissionError("A different hold owns the relay.")
        if self.holder is None:
            save_marker(self.hold_file, owner)
        self.holder = owner
        self.ready.clear()
        return self.status()

    def resume(self, owner="operator"):
        if self.holder is not None and self.holder != owner:
            raise PermissionError("A different hold owns the relay.")
        self.hold_file.unlink(missing_ok=True)
        sync_directory(self.hold_file.parent)
        self.holder = None
        self.ready.set()
        return self.status()

    def resume_at(self, owner, port):
        if self.alternate_port is None or port not in self.allowed_ports:
            raise ValueError("Use a configured release slot.")
        if not re.fullmatch(r"[a-f0-9]{32}", owner) or self.holder != owner:
            raise PermissionError("The release transaction must own the current hold.")
        if self.active:
            raise RuntimeError("Wait for the outgoing connections to finish.")
        save_marker(self.selection_file, str(port))
        self.upstream_port = port
        return self.resume(owner)

    async def wait_for_admission(self):
        if self.ready.is_set():
            return True
        if self.pending >= self.max_pending:
            return False
        self.pending += 1
        try:
            async with asyncio.timeout(self.wait_seconds):
                while not self.ready.is_set():
                    await self.ready.wait()
            return True
        except TimeoutError:
            return False
        finally:
            self.pending -= 1

    async def handle_client(self, reader, writer):
        upstream = None
        admitted = False
        try:
            if not await self.wait_for_admission():
                return
            self.active += 1
            admitted = True
            # One upstream connection per client. Never retry or replay bytes.
            remote, upstream = await asyncio.wait_for(
                asyncio.open_connection("127.0.0.1", self.upstream_port), 2)
            try:
                async with asyncio.TaskGroup() as pool:
                    pool.create_task(copy_stream(reader, upstream))
                    pool.create_task(copy_stream(remote, writer))
            except* OSError:
                pass
        except (OSError, TimeoutError):
            pass
        finally:
            if upstream is not None:
                upstream.close()
            writer.close()
            if admitted:
                self.active -= 1

    async def handle_control(self, reader, writer):
        try:
            request = (await asyncio.wait_for(reader.readline(), 2)).decode("ascii").split()
            try:
                if request == ["status"]:
                    result = self.status()
                elif len(request) in (1, 2) and request[0] in ("hold", "resume"):
                    action = self.hold if request[0] == "hold" else self.resume
                    result = action(*request[1:])
                elif len(request) == 3 and request[0] == "resume-at":
                    result = self.resume_at(request[1], int(request[2]))
                else:
                    result = {"error": "Use status, hold, resume or resume-at."}
            except (PermissionError, RuntimeError, ValueError) as error:
                result = {"error": str(error)}
            writer.write(json.dumps(result).encode() + b"\n")
            await writer.drain()
        except (OSError, TimeoutError, ValueError):
            pass
        finally:
            writer.close()


async def serve(options):
    if options.control.exists() or options.control.is_symlink() or options.control.parent.stat().st_mode & 0o077:
        raise RuntimeError("The release relay needs an unused control socket in a private directory.")
    os.umask(0o077)
    router = ReleaseRouter(options.upstream_port, options.hold_file, max_pending=options.max_pending,
                           alternate_port=options.alternate_upstream_port)
    stopped = asyncio.Event()
    clients = set()

    async def serve_client(reader, writer):
        if stopped.is_set():
            writer.close()
            return
        task = asyncio.current_task()
        clients.add(task)
        try:
            await router.handle_client(reader, writer)
        finally:
            clients.discard(task)

    loop = asyncio.get_running_loop()
    for sig in (signal.SIGTERM, signal.SIGINT):
        loop.add_signal_handler(sig, stopped.set)
    listener = await asyncio.start_server(serve_client, "127.0.0.1", options.port, backlog=max(100, options.max_pending))
    async with listener:
        control = await asyncio.start_unix_server(router.handle_control, path=options.control, limit=128)
        os.chmod(options.control, 0o600)
        try:
            async with control:
                await stopped.wait()
        finally:
            listener.close()
            if clients:
                _, pending = await asyncio.wait(clients, timeout=3)
                for task in pending:
                    task.cancel()
                await asyncio.gather(*pending, return_exceptions=True)
            with contextlib.suppress(FileNotFoundError):
                options.control.unlink()


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--port", type=int, required=True)
    parser.add_argument("--upstream-port", type=int, required=True)
    parser.add_argument("--alternate-upstream-port", type=int)
    parser.add_argument("--control", type=Path, required=True)
    parser.add_argument("--hold-file", type=Path, required=True)
    parser.add_argument("--max-pending", type=int, default=64)
    options = parser.parse_args()
    ports = [port for port in (options.port, options.upstream_port, options.alternate_upstream_port) if port is not None]
    if not all(0 < port < 65536 for port in ports):
        parser.error("Use loopback TCP ports between 1 and 65535.")
    if len(set(ports)) != len(ports):
        parser.error("The listener and upstream slots must use different ports.")
    if not 1 <= options.max_pending <= 256:
        parser.error("Use a pending connection limit between 1 and 256.")
    asyncio.run(serve(options))


if __name__ == "__main__":
    main()
