"""Run two live ACP clients against a disposable account, never the production home.
Requires a running isolated --host, a working Codex login, and an empty account.
"""
import argparse
import asyncio
import json
import os
import time
from pathlib import Path

parser = argparse.ArgumentParser()
parser.add_argument("--binary", type=Path, required=True)
parser.add_argument("--home", type=Path, required=True)
parser.add_argument("--port", type=int, required=True)
args = parser.parse_args()
home = args.home.resolve()
assert home != (Path.home()/".unii").resolve() and args.port != 8788
assert (home/"cloud.db").is_file() and not (home/"users").exists(), "Use a fresh test account"
start = time.monotonic()


class Client:
    def __init__(self, name):
        self.name = name
        self.cwd = home.parent/name
        self.cwd.mkdir(exist_ok=True)
        self.token = os.urandom(5).hex()
        self.file = self.cwd/"parallel-fixture.txt"
        self.file.open("x").write(self.token)
        self.responses = {}
        self.permission = asyncio.Event()
        self.count = 0
        self.answer = ""

    async def connect(self, model):
        self.proc = await asyncio.create_subprocess_exec(
            str(args.binary.resolve()), "--acp", "--account", "demo@unii.invalid",
            "--port", str(args.port), "--home", str(home),
            stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE,
            env={**os.environ, "UNII_MANAGED_HOST":"1"}, limit=10**7)
        self.reader = asyncio.create_task(self.read())
        await self.call("initialize", {"protocolVersion":2, "clientCapabilities":{}})
        session = await self.call("session/new", {"cwd":str(self.cwd), "mcpServers":[]})
        self.sid = session["sessionId"]
        await self.call("session/set_config_option", {"sessionId":self.sid, "configId":"model", "value":model})

    def send(self, msg):
        self.proc.stdin.write((json.dumps({"jsonrpc":"2.0", **msg})+"\n").encode())

    async def call(self, method, params):
        self.count += 1
        future = self.responses[self.count] = asyncio.get_running_loop().create_future()
        self.send({"id":self.count, "method":method, "params":params})
        return await future

    def approve(self):
        self.send({"id":self.request, "result":{"outcome":{"outcome":"selected", "optionId":"allow"}}})

    async def read(self):
        try:
            async for raw in self.proc.stdout:
                msg = json.loads(raw)
                if "method" not in msg:
                    future = self.responses.pop(msg["id"])
                    if "error" in msg:
                        future.set_exception(RuntimeError(msg["error"]["message"][:200]))
                    else:
                        future.set_result(msg["result"])
                    continue
                p = msg["params"]
                if msg["method"] == "session/request_permission":
                    tool = p["toolCall"]
                    assert p["sessionId"] == self.sid
                    assert tool["kind"] == "read" and tool["rawInput"]["path"] == self.file.name
                    assert not self.permission.is_set()
                    self.request = msg["id"]
                    self.permission.set()
                    print(self.name, "permission requested", round(time.monotonic()-start, 2), flush=True)
                elif msg["method"] == "session/update":
                    u = p["update"]
                    if u["sessionUpdate"] == "agent_message_chunk":
                        assert p["sessionId"] == self.sid
                        self.answer += u["content"]["text"]
        finally:
            for response in self.responses.values():
                if not response.done():
                    response.set_exception(RuntimeError("Provider disconnected"))

    async def prompt(self, text):
        self.answer = ""
        result = await self.call("session/prompt",{"sessionId":self.sid, "prompt":[{"type":"text","text":text}]})
        assert result["stopReason"] == "end_turn"
        return self.answer

    async def close(self):
        if hasattr(self, "proc"):
            self.proc.stdin.close()
            await asyncio.wait_for(self.proc.wait(), 8)
            await self.reader


async def main():
    a, b = Client("first"), Client("second")
    prompt = ("Use exactly one tool, the unii read tool on device t3, with relative path parallel-fixture.txt. "
              "Always perform the read, then reply with only its contents. No other tools or actions.")
    try:
        await asyncio.gather(a.connect("gpt-6.3-astra"), b.connect("gpt-6.2-sol"))
        first = asyncio.create_task(a.prompt(prompt))
        await asyncio.wait_for(a.permission.wait(), 45)
        second = asyncio.create_task(b.prompt(prompt))
        await asyncio.wait_for(b.permission.wait(), 45)
        b.approve()
        answer = await asyncio.wait_for(second, 45)
        assert b.token in answer and a.token not in answer and not first.done()
        print("Second finished before first approval", round(time.monotonic()-start, 2), flush=True)
        a.approve()
        answer = await asyncio.wait_for(first, 45)
        assert a.token in answer and b.token not in answer
        print("First finished", round(time.monotonic()-start, 2), flush=True)
        history = await b.prompt("/unii history 12")
        assert a.token in history and b.token in history
        rows = [json.loads(l) for f in sorted((home/"users/1/main").glob("*.jsonl")) for l in f.read_text().splitlines()]
        assert [r["i"] for r in rows] == list(range(len(rows)))
        assert {r["thread"] for r in rows} == {a.sid,b.sid}
        print("Shared history verified, consecutive IDs:", len(rows))
    finally:
        await asyncio.gather(a.close(), b.close())


asyncio.run(asyncio.wait_for(main(), 160))
