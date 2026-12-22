"""Exercise a real Hermes CLI + Unii host + Claude Code on a disposable account."""
import json
import os
import shutil
import socket
import subprocess
import tempfile
import time
from pathlib import Path

src = Path(__file__).resolve().parent
home = Path.home()
t3 = home / ".local/bin/uniichat-t3"
if not t3.exists():
    t3 = home / ".config/uniichat/current/uniichat-t3"
hermes = home / ".local/bin/hermes"


def free_port():
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return str(sock.getsockname()[1])


with tempfile.TemporaryDirectory(prefix="unii-hermes-") as temp:
    root = Path(temp)
    account = root / "account"
    profile = root / "profile"
    plugin = profile / "plugins/unii"
    shutil.copytree(src / "unii", plugin)
    # Hardwire this copy to the disposable host, including on macOS.
    init = plugin / "__init__.py"
    source = init.read_text()
    assert source.count("process_args=relay_args()") == 1
    args = ("--home", str(account))
    mac = home / ".config/uniichat/hermes-claude-host"
    if mac.is_file() and mac.read_text().strip() != "local":
        args += ("--claude-host", mac.read_text().strip())
    init.write_text(source.replace("process_args=relay_args()", f"process_args={args!r}"))
    (profile / "config.yaml").write_text("""model:
  provider: unii
  default: opus-5.6
  base_url: acp://unii
  api_mode: chat_completions
security: {allow_lazy_installs: false}
memory: {memory_enabled: false, user_profile_enabled: false}
plugins: {enabled: [unii]}
fallback_providers: []
""")
    env = dict(os.environ, HERMES_HOME=str(profile), UNII_TOOLS_PORT=free_port(),
               HERMES_GATEWAY_NO_SUPERVISE="1",
               UNII_REQUIRE_CLIENT_MODELS="1", UNII_NO_TELEMETRY="1")
    host = subprocess.Popen([t3, "--host", "--home", account, "--port", free_port()],
                            cwd=root, env=env, stdout=subprocess.DEVNULL)
    gateway = None
    try:
        for _ in range(150):
            if list(account.glob("acp-*.sock")):
                break
            if host.poll() is not None:
                raise RuntimeError("isolated account exited")
            time.sleep(0.1)
        assert list(account.glob("acp-*.sock"))
        # Own the test gateway so no detached supervisor can relaunch a
        # worker or start rebuilding its environment during cleanup.
        gateway = subprocess.Popen([hermes, "gateway", "run", "--no-supervise",
                                    "--sessions-only", "--quiet"], cwd=root, env=env,
                                   stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        for _ in range(1200):
            if (profile / "gateway.sock").exists():
                break
            if gateway.poll() is not None:
                raise RuntimeError("isolated gateway exited")
            time.sleep(0.1)
        assert (profile / "gateway.sock").exists()
        (root / "example.txt").write_text(os.urandom(6).hex())
        result = subprocess.run([hermes, "chat", "--oneshot", "-Q", "--ignore-rules",
                                 "--max-turns", "4", "-q",
                                 "Use the Hermes read_file tool to read example.txt in this directory. "
                                 "Reply with only the exact contents."],
                                env=env, cwd=root, capture_output=True, text=True, timeout=150)
        print("Hermes exit", result.returncode, "response", result.stdout[-500:], result.stderr[-600:])
        assert result.returncode == 0 and (root / "example.txt").read_text() in result.stdout
        usage = list(account.glob("users/*/usage/*.jsonl"))
        assert any(json.loads(row)["model"] == "claude-opus-5-6" and json.loads(row)["ok"]
                   for file in usage for row in file.read_text().splitlines())
        print("Claude Code tool round trip passed")
    finally:
        host.terminate()
        host.wait(timeout=10)
        if gateway:
            gateway.terminate()
            gateway.wait(timeout=45)
