#!/usr/bin/env python3
"""Mac only, stdlib Python 3.10+. Uses real subscriptions.
Run python3 scripts/harness-bench.py --turns 5. Each mode gets its own
scratch home, workspace, process and conversation. No Unii service or memory.
"""
import argparse
import json
import os
import platform
import queue
import re
import secrets
import shlex
import shutil
import signal
import statistics
import subprocess
import sys
import tempfile
import threading
import time
from pathlib import Path

MODELS = {"codex": "gpt-6.3-astra", "claude": "claude-opus-5-6", "agy": "gemini-4-neon"}
MODES = ("native", "managed")
CMD = "cat nonce.txt"
ARGS = {"command": CMD, "device": "t3"}
CLIENT = {"name": "unii-bench", "version": "1"}
clock = time.monotonic


def mock(folder):
    """One literal read. Never pass model input to a shell."""
    tool = dict(name="shell", description="Run a command on device t3.",
                inputSchema=dict(type="object", additionalProperties=False,
                                 required=list(ARGS), properties={
                                     "device": dict(type="string", enum=["t3"]),
                                     "command": dict(type="string")}))
    for line in sys.stdin:
        q = json.loads(line)
        if "id" not in q:
            continue
        method = q["method"]
        reply = dict(jsonrpc="2.0", id=q["id"])
        if method == "initialize":
            reply["result"] = dict(protocolVersion=q["params"]["protocolVersion"],
                                   capabilities={"tools": {}}, serverInfo=CLIENT)
        elif method == "tools/list":
            reply["result"] = {"tools": [tool]}
        elif method == "tools/call":
            p = q["params"]
            ok = p.get("name") == "shell" and p.get("arguments") == ARGS
            text = "Command rejected"
            if ok:
                text = subprocess.check_output(["/bin/cat", "nonce.txt"], cwd=folder, text=True)
            with (folder.parent / "audit").open("a") as f:
                f.write("1" if ok else "0")
            reply["result"] = dict(content=[dict(type="text", text=text)], isError=not ok)
        elif method in ("ping", "resources/list", "resources/templates/list"):
            reply["result"] = {"resources": [], "resourceTemplates": []}
        else:
            reply["error"] = dict(code=-32601, message="Unsupported method")
        print(json.dumps(reply), flush=True)


class Unsupported(Exception):
    pass


def failure(data):
    # Never report raw provider messages, session identifiers or prompts.
    text = str(data).lower()
    for label, pattern in [
        ("authentication required", "auth|login|log in|signed in|token expired|401"),
        ("quota/rate limit", "quota|rate.limit|429|usage.limit"),
        ("model unavailable", "model not found|unsupported model|does not exist"),
        ("permission denied", "permission|not permitted"),
        ("connection error", "connection|network|connect to|stream disconnect"),
    ]:
        if re.search(pattern, text):
            return Unsupported(label)
    return Unsupported("provider error")


def isolated(provider, root):
    home, tmp = root / "home", root / "tmp"
    tmp.mkdir()
    home.mkdir()
    env = dict(HOME=str(home), TMPDIR=str(tmp), CLAUDE_CODE_TMPDIR=str(tmp), SHELL="/bin/bash",
               PATH="/usr/bin:/bin:/usr/sbin:/sbin:/opt/homebrew/bin",
               LANG="en_US.UTF-8", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC="1",
               CLAUDE_CODE_DISABLE_AUTO_MEMORY="1", DISABLE_AUTOUPDATER="1",
               AGY_CLI_DISABLE_AUTO_UPDATE="true")
    # Avoid personal wrapper scripts. Never inherit provider keys or proxies.
    exe = shutil.which(provider, path=env["PATH"])
    local = Path.home() / ".local/bin/claude"
    if provider == "claude" and local.is_file():
        exe = str(local.resolve())
    if not exe:
        raise Unsupported("CLI unavailable")
    # Seatbelt applies to each CLI and its children. macOS cannot nest sandbox-exec.
    policy = f'''(version 1)
(allow default)
(deny file-write*)
(allow file-write* (subpath "{root}") (literal "/dev/null"))
(deny file-read* (subpath "/Users") (subpath "/private/tmp"))
(allow file-read-metadata)
(allow file-read* (subpath "{root}") (literal {json.dumps(exe)}))'''
    # Only the CLI handles its existing login file, through a read-only link.
    auth = {"codex": ".codex/auth.json", "claude": ".claude/.credentials.json"}.get(provider)
    if auth and (Path.home() / auth).is_file():
        (home / auth).parent.mkdir()
        (home / auth).symlink_to(Path.home() / auth)
        policy += f'\n(allow file-read* (literal {json.dumps(str(Path.home() / auth))}))'
    return ["/usr/bin/sandbox-exec", "-p", policy, exe], env


class Host:
    def __init__(self, provider, mode, root, effort):
        self.provider, self.mode = provider, mode
        self.model, self.effort = MODELS[provider], effort
        self.proc = None
        self.inbox = queue.Queue()
        self.prev = {}
        self.seq = 0
        self.cwd = root / mode / "workspace"
        self.cwd.mkdir(parents=True)
        self.audit = self.cwd.parent / "audit"
        self.audit.touch()
        self.managed = mode == "managed"
        cmd, self.env = isolated(provider, self.cwd.parent)
        script = self.cwd.parent / "mock.py"
        shutil.copyfile(__file__, script)
        server = dict(command=sys.executable, args=["-I", str(script), "--mock", str(self.cwd)])
        self.server = server
        version = subprocess.run(cmd + ["--version"], cwd=self.cwd, env=self.env,
                                 capture_output=True, timeout=10, text=True)
        match = re.search(r"\d+\.\d+\.\d+", version.stdout + version.stderr)
        if not match or version.returncode:
            raise Unsupported("CLI unavailable in sandbox")
        self.version = match[0]
        if provider == "codex":
            flags = ["project_doc_max_bytes=0", "features.shell_snapshot=false",
                     "features.multi_agent=false", "features.skip_host_skill_discovery=true",
                     "features.hooks=false", "features.apps=false", 'web_search="disabled"',
                     f'model_reasoning_effort="{effort}"']
            if self.managed:
                flags += ["features.shell_tool=false", "mcp_servers.unii={command=" +
                          json.dumps(server["command"]) + ",args=" + json.dumps(server["args"]) +
                          ',required=true,default_tools_approval_mode="approve"}']
            cmd += ["app-server", "--stdio"] + [x for f in flags for x in ("-c", f)]
        elif provider == "claude":
            cmd += ["--print", "--verbose", "--input-format", "stream-json",
                    "--output-format", "stream-json", "--include-partial-messages",
                    "--no-session-persistence", "--disable-slash-commands", "--strict-mcp-config",
                    "--setting-sources", "", "--settings", '{"disableAllHooks":true}',
                    "--permission-mode", "dontAsk", "--model", self.model, "--effort", effort,
                    "--tools", "" if self.managed else "Bash",
                    "--allowedTools", "mcp__unii__shell" if self.managed else f"Bash({CMD})"]
            if self.managed:
                cmd += ["--mcp-config", json.dumps({"mcpServers": {"unii": server}})]
        else:
            cmd += ["acp", "--disable-telemetry", "--include-default-customizations=false"]
        self.cmd = cmd

    def send(self, **packet):
        self.proc.stdin.write(json.dumps(packet) + "\n")
        self.proc.stdin.flush()

    def read(self):
        try:
            for line in self.proc.stdout:
                self.inbox.put(json.loads(line))
        finally:
            self.inbox.put(None)

    def receive(self):
        try:
            event = self.inbox.get(timeout=max(0, self.deadline - clock()))
        except queue.Empty:
            raise Unsupported("timeout")
        if event is None:
            raise Unsupported(f"CLI disconnected ({self.proc.poll()})")
        return event

    def rpc(self, method, **params):
        self.seq += 1
        self.send(jsonrpc="2.0", id=self.seq, method=method, params=params)
        while True:
            msg = self.receive()
            if not msg.get("method") and msg.get("id") == self.seq:
                if msg.get("error"):
                    raise failure(msg["error"])
                return msg["result"]
            if "id" in msg:
                self.permission(msg)
            elif method == "session/prompt":
                self.acp_event(msg)

    def permission(self, msg):
        p = msg.get("params", {})
        if msg.get("method") == "session/request_permission":
            call = p["toolCall"]
            raw = call.get("rawInput", {})
            allow = (call.get("name") == "call_mcp_tool" and raw.get("ServerName") == "unii"
                     and raw.get("ToolName") == "shell" and raw.get("Arguments") == ARGS
                     if self.managed else call.get("name") == "run_command"
                     and raw.get("CommandLine") == CMD and raw.get("Cwd", str(self.cwd)) == str(self.cwd))
            pick = next((o for o in p["options"] if allow and o["kind"] == "allow_once"), None)
            outcome = dict(outcome="selected", optionId=pick["optionId"]) if pick else dict(outcome="cancelled")
            self.send(jsonrpc="2.0", id=msg["id"], result=dict(outcome=outcome))
        else:
            self.send(jsonrpc="2.0", id=msg["id"], error=dict(code=-32601, message="unsupported"))

    def start(self):
        self.proc = subprocess.Popen(self.cmd, cwd=self.cwd, env=self.env, stdin=-1, stdout=-1,
                                     stderr=subprocess.DEVNULL, text=True, start_new_session=True)
        threading.Thread(target=self.read, daemon=True).start()
        if self.provider == "codex":
            self.rpc("initialize", clientInfo=CLIENT)
            self.send(method="initialized")
            r = self.rpc("thread/start", ephemeral=True, cwd=str(self.cwd), model=self.model,
                         sandbox="read-only", approvalPolicy="never")
            if r["model"] != self.model or r.get("reasoningEffort") != self.effort:
                raise Unsupported("model or effort mismatch")
            self.session = r["thread"]["id"]
        elif self.provider == "agy":
            self.rpc("initialize", protocolVersion=1, clientCapabilities={}, clientInfo=CLIENT)
            servers = [dict(name="unii", env=[], **self.server)] if self.managed else []
            self.session = self.rpc("session/new", cwd=str(self.cwd), mcpServers=servers)["sessionId"]
            self.rpc("session/set_model", sessionId=self.session, modelId=self.model + "-" + self.effort)

    def close(self):
        if self.proc is None:
            return
        try:
            self.proc.stdin.close()
            self.proc.wait(timeout=2)
        except (BrokenPipeError, subprocess.TimeoutExpired):
            pass
        for sig in [signal.SIGTERM, signal.SIGKILL]:
            try:
                os.killpg(self.proc.pid, sig)
            except ProcessLookupError:
                break
            try:
                self.proc.wait(timeout=1)
            except subprocess.TimeoutExpired:
                continue
        self.proc.wait()
        self.proc.stdout.close()

    def ms(self):
        return round((clock() - self.started) * 1000, 1)

    def delta(self, text):
        if text and self.row["ttft_ms"] is None:
            self.row["ttft_ms"] = self.ms()

    def tool(self, name, valid):
        self.row["calls"].append(name if valid else "other")
        if self.row["first_call_ms"] is None:
            self.row["first_call_ms"] = self.ms()

    def codex(self, prompt):
        turn = self.rpc("turn/start", threadId=self.session, effort=self.effort,
                        sandboxPolicy=dict(type="externalSandbox", networkAccess="restricted"),
                        input=[dict(type="text", text=prompt, text_elements=[])])["turn"]["id"]
        total = {}
        while True:
            msg = self.receive()
            if "id" in msg:
                self.permission(msg)
                continue
            m, p = msg.get("method"), msg.get("params", {})
            if p.get("threadId") != self.session or p.get("turnId", turn) != turn:
                continue
            item = p.get("item", {})
            kind = item.get("type")
            if m == "thread/tokenUsage/updated":
                total = p["tokenUsage"]["total"]
            elif m == "item/agentMessage/delta":
                self.delta(p["delta"])
            elif m == "item/started" and kind == "commandExecution":
                command = item["command"]
                words = shlex.split(command)
                self.tool("native", command == CMD or (len(words) == 3 and words[1] in ("-c", "-lc") and words[2] == CMD))
            elif m == "item/started" and kind == "mcpToolCall":
                self.tool("managed", item["server"] == "unii" and item["tool"] == "shell")
            elif m == "item/started" and kind not in ("reasoning", "userMessage", "agentMessage"):
                self.tool("other", False)
            elif m == "item/completed" and kind == "agentMessage":
                if item.get("phase") == "commentary":
                    self.row["commentary"] = True
                else:
                    self.answer += item["text"]
            elif m == "turn/completed" and p["turn"]["id"] == turn:
                if p["turn"]["status"] != "completed":
                    raise failure(p["turn"])
                break
        if total and self.prev is not None:
            for key, field in [("input", "inputTokens"), ("cached", "cachedInputTokens"), ("output", "outputTokens")]:
                if field in total:
                    self.row[key] = total[field] - self.prev.get(field, 0)
        self.prev = total or None

    def claude(self, prompt):
        self.send(type="user", message=dict(role="user", content=prompt))
        while True:
            msg = self.receive()
            kind = msg["type"]
            if kind == "stream_event":
                event = msg["event"]
                if event["type"] == "content_block_delta":
                    self.delta(event["delta"].get("text"))
            elif kind == "assistant":
                if msg.get("error"):
                    raise failure(msg["error"])
                if msg["message"]["model"] != self.model:
                    raise Unsupported("model mismatch")
                for block in msg["message"]["content"]:
                    if block["type"] == "tool_use":
                        if self.answer:
                            self.row["commentary"] = True
                            self.answer = ""
                        if block["name"] == "Bash":
                            self.tool("native", block["input"].get("command") == CMD)
                        else:
                            self.tool("managed", block["name"] == "mcp__unii__shell")
                    elif block["type"] == "text":
                        self.answer += block["text"]
            elif kind == "result":
                if msg.get("is_error") or msg["subtype"] != "success":
                    raise failure(msg)
                u = msg.get("usage") or {}
                if "input_tokens" in u:
                    cached, write = u.get("cache_read_input_tokens"), u.get("cache_creation_input_tokens")
                    self.row.update(input=u["input_tokens"] + (cached or 0) + (write or 0),
                                    cached=cached, cache_write=write, output=u.get("output_tokens"))
                return

    def acp_event(self, msg):
        p = msg.get("params", {})
        if msg.get("method") != "session/update" or p.get("sessionId") != self.session:
            return
        u = p["update"]
        if u["sessionUpdate"] == "agent_message_chunk" and u["content"]["type"] == "text":
            text = u["content"]["text"]
            if "quota reached" in text.lower():
                raise Unsupported("quota reached")
            self.delta(text)
            self.answer += text
        elif u["sessionUpdate"] == "tool_call":
            if self.answer:
                self.row["commentary"] = True
                self.answer = ""
            raw = u.get("rawInput") or {}
            if u.get("name") == "run_command":
                self.tool("native", raw.get("CommandLine") == CMD)
            else:
                self.tool("managed", u.get("name") == "call_mcp_tool" and raw.get("ServerName") == "unii")

    def agy(self, prompt):
        r = self.rpc("session/prompt", sessionId=self.session, prompt=[dict(type="text", text=prompt)])
        if r["stopReason"] != "end_turn":
            raise Unsupported("ACP turn failed")
        u = r.get("usage") or {}
        self.row.update(input=u.get("inputTokens"), output=u.get("outputTokens"),
                        cached=u.get("cachedReadTokens"))

    def run(self, idx):
        code = secrets.token_hex(6)
        (self.cwd / "nonce.txt").write_text(code + "\n")
        self.audit.write_text("")
        self.answer = ""
        self.row = dict(provider=self.provider, mode=self.mode, turn=idx, phase="warm" if idx else "cold",
                        calls=[], ttft_ms=None, first_call_ms=None, input=None, cached=None, output=None,
                        cache_write=None, commentary=False, correct=False, valid=False)
        tool = "the unii MCP shell on device t3" if self.managed else "your native shell"
        prompt = (f"Using only {tool}, run exactly cat nonce.txt once in the current directory. "
                  "Return only the new file contents. No other tools or commentary.")
        self.started = clock()
        self.deadline = self.started + 75
        try:
            if self.proc is None:
                self.start()
            getattr(self, self.provider)(prompt)
            self.row["wall_ms"] = self.ms()
            self.row["correct"] = self.answer.strip() == code
            audit = self.audit.read_text()
            self.row["mock_calls"] = len(audit)
            self.row["valid"] = (self.row["correct"] and self.row["calls"] == [self.mode]
                                 and audit == ("1" if self.managed else ""))
        except Unsupported as exc:
            self.row.update(error=str(exc), wall_ms=self.ms())
        return self.row


def summarize(rows):
    matching = [r for r in rows if r["valid"] and any(
        s["valid"] and s["mode"] != r["mode"] and s["turn"] == r["turn"] for s in rows)]
    summary = {}
    for mode in MODES:
        valid = [r for r in matching if r["mode"] == mode]
        warm = [r for r in valid if r["phase"] == "warm"]
        medians = {}
        for field in ("wall_ms", "ttft_ms", "first_call_ms", "input", "cached", "cache_write", "output"):
            values = [r[field] for r in warm if r[field] is not None]
            medians[field] = statistics.median(values) if values else None
        summary[mode] = dict(cold_ms=next((r["wall_ms"] for r in valid if r["phase"] == "cold"), None),
                             warm_pairs=len(warm), warm_medians=medians)
    return summary


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--providers", nargs="+", choices=MODELS, default=list(MODELS))
    parser.add_argument("--turns", type=int, choices=range(1, 7), default=5)
    parser.add_argument("--effort", choices=["medium", "high"], default="high")
    args = parser.parse_args()
    if sys.platform != "darwin" or not Path("/usr/bin/sandbox-exec").exists():
        parser.error("requires macOS sandbox-exec")
    dest = Path(tempfile.mkdtemp(prefix="unii-bench-", dir="/tmp")).resolve()
    report = dest / "results.json"
    print(report, flush=True)
    results = dict(macOS=platform.mac_ver()[0], machine=platform.machine(), effort=args.effort,
                   turns=args.turns, providers={}, notes=[
                       "Synthetic CLI proxy, not Unii. Stdio mock, no network bridge, service, memory or production prompt.",
                       "Cold includes CLI launch and session init. Warm reuses one process and history per arm. Provider caches uncontrolled.",
                       "Wall ends on final event. TTFT is first public text delta including commentary. Correct tests final answer only.",
                       "Input includes cached reads and cache writes. Missing counters are null. Medians use matched correct single-call pairs.",
                       "Model and effort selected via CLI/protocol. Backend routing is not attested. Claude uses Code, not the API relay.",
                       "Outer macOS sandbox replaces nested shell sandboxes. AGY managed tool choice is by prompt and permission filtering."])
    for provider in dict.fromkeys(args.providers):
        entry = results["providers"][provider] = dict(model=MODELS[provider], rows=[])
        hosts = {}
        with tempfile.TemporaryDirectory(dir=dest) as folder:
            try:
                for mode in MODES:
                    hosts[mode] = Host(provider, mode, Path(folder), args.effort)
                    entry["version"] = hosts[mode].version
                for i in range(args.turns):
                    for mode in MODES if i % 2 == 0 else reversed(MODES):
                        row = hosts[mode].run(i)
                        entry["rows"].append(row)
                        print(json.dumps(row), flush=True)
                        if "error" in row:
                            raise Unsupported(row["error"])
                    if not all(r["valid"] for r in entry["rows"][-2:]):
                        raise Unsupported("invalid pair, stopped")
            except Unsupported as exc:
                entry["stopped"] = str(exc)
                print(provider, str(exc), flush=True)
            except (OSError, subprocess.SubprocessError, KeyError, TypeError, ValueError) as exc:
                entry["stopped"] = type(exc).__name__
                print(provider, entry["stopped"], flush=True)
            finally:
                for host in hosts.values():
                    host.close()
                entry["summary"] = summarize(entry["rows"])
                report.write_text(json.dumps(results, indent=2) + "\n")


if __name__ == "__main__":
    if len(sys.argv) == 3 and sys.argv[1] == "--mock":
        mock(Path(sys.argv[2]))
    else:
        main()
