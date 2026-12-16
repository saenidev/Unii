"""Offline fixtures. No provider process, login, or network required."""
import io
import json
import runpy
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

bench = runpy.run_path(str(Path(__file__).with_name("harness-bench.py")))
Host = bench["Host"]


def fixture(events):
    host = Host.__new__(Host)
    host.model = "model"
    host.session = "chat"
    host.effort = "high"
    host.row = dict(calls=[], first_call_ms=None, ttft_ms=None)
    host.answer = ""
    host.send = lambda **kw: None
    host.receive = iter(events).__next__
    host.ms = lambda: 1
    return host


class HarnessTests(unittest.TestCase):
    def test_only_literal_read(self):
        with tempfile.TemporaryDirectory() as tmp:
            folder = Path(tmp) / "work"
            folder.mkdir()
            (folder / "nonce.txt").write_text("fresh")
            inputs = [bench["ARGS"], dict(bench["ARGS"], command="cat other.txt"),
                      dict(bench["ARGS"], device="other")]
            lines = [json.dumps(dict(id=i, method="tools/call", params=dict(name="shell", arguments=a)))
                     for i, a in enumerate(inputs)]
            with patch("sys.stdin", io.StringIO("\n".join(lines))), patch("sys.stdout", io.StringIO()) as out:
                bench["mock"](folder)
            results = [json.loads(line)["result"] for line in out.getvalue().splitlines()]
            self.assertEqual([r["isError"] for r in results], [False, True, True])
            self.assertEqual(results[0]["content"][0]["text"], "fresh")
            self.assertEqual((Path(tmp) / "audit").read_text(), "100")

    def test_codex_deltas_and_commentary(self):
        def event(method, **params):
            return dict(method=method, params=dict(threadId="chat", turnId="turn", **params))

        host = fixture([
            event("item/agentMessage/delta", delta="reading"),
            event("item/completed", item=dict(type="agentMessage", phase="commentary", text="reading")),
            event("item/started", item=dict(type="commandExecution", command="/bin/bash -lc 'cat nonce.txt'")),
            event("item/completed", item=dict(type="agentMessage", phase="final_answer", text="fresh")),
            event("thread/tokenUsage/updated", tokenUsage=dict(total=dict(
                inputTokens=100, cachedInputTokens=80, outputTokens=12))),
            event("turn/completed", turn=dict(id="turn", status="completed")),
        ])
        host.rpc = lambda *args, **kwargs: dict(turn=dict(id="turn"))
        host.prev = dict(inputTokens=70, cachedInputTokens=60, outputTokens=9)
        host.codex("prompt")
        self.assertEqual(host.answer, "fresh")
        self.assertEqual(host.row, dict(commentary=True, calls=["native"], input=30,
                                        cached=20, output=3, ttft_ms=1, first_call_ms=1))

    def test_claude_cache(self):
        host = fixture([
            dict(type="assistant", message=dict(model="model", content=[
                dict(type="tool_use", name="mcp__unii__shell")])),
            dict(type="assistant", message=dict(model="model", content=[dict(type="text", text="fresh")])),
            dict(type="result", subtype="success", usage=dict(input_tokens=2, cache_read_input_tokens=10,
                 cache_creation_input_tokens=3, output_tokens=4)),
        ])
        host.claude("prompt")
        self.assertEqual(host.row["input"], 15)
        self.assertEqual(host.row["calls"], ["managed"])
        self.assertIsNone(host.row["ttft_ms"])

    def test_acp_permission_and_output(self):
        host = fixture([])
        host.managed = True
        sent = []
        host.send = lambda **kw: sent.append(kw["result"]["outcome"]["outcome"])
        call = dict(name="call_mcp_tool", rawInput=dict(ServerName="unii", ToolName="shell",
                                                        Arguments=bench["ARGS"]))
        packet = dict(method="session/request_permission", id=1, params=dict(
            toolCall=call, options=[dict(kind="allow_once", optionId="ok")]))
        host.permission(packet)
        host.acp_event(dict(method="session/update", params=dict(sessionId="chat", update=dict(
            sessionUpdate="tool_call", **call))))
        call["rawInput"]["ToolName"] = "other"
        host.permission(packet)
        self.assertEqual(sent, ["selected", "cancelled"])
        self.assertEqual(host.row["calls"], ["managed"])

    def test_invalid_pairs_excluded(self):
        rows = [dict(mode=mode, turn=i, valid=i == 1 or mode == "native", phase="warm",
                     wall_ms=i * 10, ttft_ms=None, first_call_ms=None, input=None, output=None,
                     cached=None, cache_write=None) for mode in bench["MODES"] for i in (1, 2)]
        for summary in bench["summarize"](rows).values():
            self.assertEqual(summary["warm_pairs"], 1)
            self.assertEqual(summary["warm_medians"]["wall_ms"], 10)


if __name__ == "__main__":
    unittest.main()
