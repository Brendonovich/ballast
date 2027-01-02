import fcntl
import json
import os
import pty
import re
import select
import struct
import subprocess
import sys
import tempfile
import termios
import threading
import time

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
BINARY = os.path.join(ROOT, ".build", "ballast")
ANSI = re.compile(r"\x1b\[[0-9;?]*[A-Za-z]")

class Term:
    def __init__(self, fixture, server_args=None):
        self.server = subprocess.Popen(
            ["node", "test/blood-mock-obs.mjs", *(server_args or [])],
            cwd=ROOT,
            stdout=subprocess.PIPE,
            text=True,
        )
        line = self.server.stdout.readline()
        port = int(line.split()[1])
        directory = tempfile.mkdtemp(prefix="ballast-tui-")
        self.config = os.path.join(directory, "ballast.config.json")
        with open(self.config, "w") as f:
            json.dump({"resources": {"main": {"url": f"ws://127.0.0.1:{port}"}}}, f)
        self.master, slave = pty.openpty()
        fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", 24, 90, 0, 0))
        env = dict(os.environ, TERM="xterm-256color", NO_COLOR="1")
        self.proc = subprocess.Popen(
            [BINARY, "run", fixture, self.config],
            cwd=ROOT,
            stdin=slave,
            stdout=slave,
            stderr=slave,
            env=env,
            close_fds=True,
        )
        os.close(slave)
        self.buf = b""
        self.lock = threading.Lock()
        self.stop = False
        self.reader = threading.Thread(target=self._reader, daemon=True)
        self.reader.start()

    def _reader(self):
        while not self.stop:
            ready, _, _ = select.select([self.master], [], [], 0.05)
            if not ready:
                continue
            try:
                data = os.read(self.master, 65536)
            except OSError:
                break
            if not data:
                break
            with self.lock:
                self.buf += data

    def wait_for(self, predicate, timeout=8.0):
        deadline = time.time() + timeout
        while time.time() < deadline:
            with self.lock:
                raw = self.buf
            text = ANSI.sub("", raw.decode("utf-8", "replace"))
            if predicate(text, raw):
                return text
            time.sleep(0.05)
        raise AssertionError(f"timed out waiting; tail={ANSI.sub('', self.buf.decode('utf-8','replace'))[-800:]}")

    def send(self, data):
        os.write(self.master, data)

    def quit_and_close(self):
        self.send(b"q")
        try:
            code = self.proc.wait(timeout=5)
        except subprocess.TimeoutExpired:
            self.proc.kill()
            self.proc.wait()
            raise AssertionError("TUI did not exit after q")
        self.stop = True
        self.server.terminate()
        try:
            self.server.wait(timeout=2)
        except subprocess.TimeoutExpired:
            self.server.kill()
        assert code == 0, f"expected exit 0, got {code}"

def test_tui_panes_and_keys():
    term = Term("blood/fixtures/run-sub.ts")
    try:
        term.wait_for(lambda text, _: "Program scene: Live" in text)
        text = term.wait_for(lambda text, _: "ballast run" in text and "OUTPUT" in text)
        assert "RESOURCES" in text and "SUBSCRIPTIONS" in text and "main" in text and "program-scene" in text
        term.send(b"\t")
        term.wait_for(lambda text, _: "main (obs.connection) · connected" in text)
        text = term.wait_for(lambda text, _: "connecting" in text and "connected" in text)
        term.send(b"\t")
        term.wait_for(lambda text, _: "program-scene · CurrentProgramSceneChanged" in text)
        term.wait_for(lambda text, _: "EVENT" in text and '"sceneName": "Live"' in text)
        term.send(b"k")
        term.wait_for(lambda text, _: "main (obs.connection) · connected" in text)
        term.send(b"j")
        term.wait_for(lambda text, _: "program-scene · CurrentProgramSceneChanged" in text)
    finally:
        term.quit_and_close()

def test_tui_reconnect_lifecycle():
    term = Term("blood/fixtures/run-reconnect.ts", ["First"])
    try:
        term.wait_for(lambda text, _: "✓ finished" in text, timeout=12)
        term.send(b"\t")
        term.wait_for(lambda text, _: "main (obs.connection)" in text)
        term.wait_for(lambda text, _: "reconnecting: connection closed" in text and "reconnected" in text)
    finally:
        term.quit_and_close()

test_tui_panes_and_keys()
test_tui_reconnect_lifecycle()
print("ok - TUI panes, keys, events, and reconnect lifecycle")
