"""Install in the default Hermes profile. Run with a Python containing ruamel.yaml."""
import io
import os
import shutil
import sys
import tempfile
from datetime import datetime
from pathlib import Path

from ruamel.yaml import YAML

os.umask(0o077)
src = Path(__file__).resolve().parent
home = Path.home()
profile = home / ".hermes"
config = profile / "config.yaml"
original = config.read_bytes()
yaml = YAML()
yaml.preserve_quotes = True
yaml.width = 4096
yaml.indent(mapping=2, sequence=4, offset=2)
data = yaml.load(original)
mac = sys.platform == "darwin"
binary = home / ".local/bin/uniichat-hermes"
memory = home / (".config/uniichat/current/uniichat-memory" if mac else ".local/bin/uniichat-memory")
assert all(os.access(p, os.X_OK) for p in (binary, memory))
remote = (home / ".config/uniichat/remote").read_text().strip() if mac else ""
assert not mac or remote
backup = profile / "backups" / ("before-unii-" + datetime.now().strftime("%Y%m%d-%H%M%S"))
backup.mkdir(parents=True)
shutil.copy2(config, backup / "config.yaml")
for name in ("unii", "uniichat"):
    target = profile / "plugins" / name
    if target.exists():
        shutil.copytree(target, backup / name)
    target.mkdir(exist_ok=True)
    for f in (src / name).iterdir():
        if f.suffix in (".py", ".yaml"):
            shutil.copyfile(f, target / f.name)
plugins = data["plugins"]
if "unii" not in plugins["enabled"]:
    plugins["enabled"].append("unii")
data["memory"].update(provider="uniichat", memory_enabled=False)
data.setdefault("mcp_servers", {}).setdefault("uniichat", {}).update(
    command=str(memory), args=(["--remote", remote] if mac else []) + ["--write"], enabled=True)
# Keep title generation, compression and workers out of the shared account.
previous = data["model"]
if previous["provider"] != "unii":
    for task in data.get("auxiliary", {}).values():
        if task.get("provider", "auto") in ("", "auto"):
            task.update(provider=previous["provider"], model=task.get("model") or previous["default"])
    workers = data.setdefault("delegation", {})
    if not workers.get("provider") and not workers.get("model"):
        if mac:
            workers.update(provider=previous["provider"], model=previous["default"])
        else:
            workers.update(provider="openai-codex", model="gpt-6.1-sol")
previous.update(provider="unii", default="opus-5.6", base_url="acp://unii", api_mode="chat_completions")
for alias in data.get("model_aliases", {}).values():
    if isinstance(alias, dict) and alias.get("provider") == "anthropic":
        route = {"claude-opus-5-6":"opus-5.6","claude-sonnet-5-6":"sonnet-5.6","claude-fable-5-2":"fable-5.2"}.get(alias.get("model"))
        if route:
            alias.update(provider="unii", model=route, base_url="acp://unii")
buf = io.StringIO()
yaml.dump(data, buf)
assert yaml.load(buf.getvalue()) == data
with tempfile.NamedTemporaryFile(mode="w", dir=profile, delete=False) as out:
    out.write(buf.getvalue())
assert config.read_bytes() == original, "Hermes settings changed, rerun installer"
os.replace(out.name, config)
print("Backup", backup)
