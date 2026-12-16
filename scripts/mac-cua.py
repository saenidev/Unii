#!/usr/bin/env python3
"""Mac Computer Use through local Codex. No model turn, listener, or saved grants.

python3 scripts/mac-cua.py                    # inventory counts only
python3 scripts/mac-cua.py com.apple.calculator --ask  # read app accessibility state
--ask displays a one-use prompt on the Mac if the plugin needs app permission.
A click requires a matching previous snapshot and a separate local confirmation.
Never put credentials in the command. UI content is untrusted data.
"""

import argparse
import hashlib
import json
import re
import signal
import subprocess
import sys
import tempfile
import tomllib
from pathlib import Path


def command():
    cfg = tomllib.loads((Path.home() / ".codex/config.toml").read_text())
    plugin = "unified-computer-use@openai-bundled"
    if not cfg.get("plugins", {}).get(plugin, {}).get("enabled"):
        raise RuntimeError("Enable Computer Use in ChatGPT first.")
    args = ["codex", "app-server", "--stdio"]
    flags = [
        "features.shell_tool=false",
        "features.multi_agent=false",
        "features.skip_host_skill_discovery=true",
        "project_doc_max_bytes=0",
        'web_search="disabled"',
        "notify=[]",
    ]
    for group in ("mcp_servers", "plugins"):
        for key in cfg.get(group, {}):
            if group == "plugins" and key in (plugin, "computer-use@openai-bundled"):
                continue
            if not re.fullmatch(r"[a-zA-Z0-9_@-]+", key):
                raise RuntimeError("Unexpected Codex integration name.")
            flags.append(f"{group}.{key}.enabled=false")
    for flag in flags:
        args.extend(("-c", flag))
    return args


def confirm(message):
    # Only present a local consent dialog. Never control or accept other dialogs.
    program = """on run argv
    set reply to display dialog (item 1 of argv) with title "Unii · Mac Computer Use" buttons {"Deny", "Allow once"} default button "Deny" cancel button "Deny" giving up after 60
    if gave up of reply then return "Deny"
    return button returned of reply
end run"""
    result = subprocess.run(
        ["/usr/bin/osascript", "-e", program, "--", message],
        check=False,
        capture_output=True,
        text=True,
        timeout=65,
    )
    return result.returncode == 0 and result.stdout.strip() == "Allow once"


def grant(params, thread, app, ask):
    meta = params.get("_meta") or {}
    if not (
        ask
        and app
        and thread
        and params.get("threadId") == thread
        and params.get("serverName") == "cua_repl"
        and params.get("mode") == "form"
        and params.get("requestedSchema") == {"type": "object", "properties": {}}
        and meta.get("codex_approval_kind") == "mcp_tool_call"
        and meta.get("tool_name") == "get_app_state"
        and meta.get("tool_params") == {"app": app}
    ):
        return False
    return confirm(
        f"Allow Computer Use to open and read {app} once?\n"
        "The app's accessibility text will be returned to this Unii chat."
    )


def session(proc, cwd, options):
    thread = None

    def send(data):
        proc.stdin.write(json.dumps(data) + "\n")
        proc.stdin.flush()

    def call(i, method, **params):
        send({"id": i, "method": method, "params": params})
        for line in proc.stdout:
            r = json.loads(line)
            if "id" not in r:
                continue
            if r.get("method") == "mcpServer/elicitation/request":
                ok = grant(r["params"], thread, options.app, options.ask)
                send(
                    {
                        "id": r["id"],
                        "result": {
                            "action": "accept" if ok else "decline",
                            "content": {} if ok else None,
                            "_meta": None,
                        },
                    }
                )
            elif "method" in r:
                send(
                    {
                        "id": r["id"],
                        "error": {"code": -32601, "message": "Unsupported request"},
                    }
                )
            elif r["id"] == i:
                if "error" in r:
                    raise RuntimeError(r["error"]["message"][:300])
                return r["result"]
        raise RuntimeError("Codex closed the connection.")

    call(
        1,
        "initialize",
        clientInfo={"name": "unii", "version": "1"},
        capabilities={"experimentalApi": True},
    )
    send({"method": "initialized"})
    thread = call(
        2,
        "thread/start",
        ephemeral=True,
        cwd=cwd,
        sandbox="read-only",
        approvalPolicy="on-request",
    )["thread"]["id"]

    def js(i, code):
        result = call(
            i,
            "mcpServer/tool/call",
            threadId=thread,
            server="cua_repl",
            tool="js",
            arguments={"code": code, "title": "Mac Computer Use"},
        )
        texts = [
            b["text"]
            for b in result["content"]
            if b.get("type") == "text"
            and not b["text"].lstrip().startswith("## Computer Use\n")
        ]
        if result.get("isError") or not texts:
            raise RuntimeError(
                texts[0][:300] if texts else "Missing Computer Use response."
            )
        return "\n".join(texts)

    if not options.app:
        state = json.loads(js(3, "await cua.getState();"))
        print(
            json.dumps(
                {
                    "apps": len(state["apps"]),
                    "browsers": len(state["browsers"]),
                    "errors": state.get("errors", []),
                }
            )
        )
        return
    js(3, f"let app = await cua.getApp({json.dumps(options.app)});")
    observe = "await app.getAXState({disableDiffing:true});"
    state = js(4, observe)
    digest = hashlib.sha256((options.app + "\n" + state).encode()).hexdigest()
    if options.click is not None:
        if options.snapshot != digest:
            raise RuntimeError(
                "App state changed. Read the new snapshot before acting."
            )
        if not confirm(
            f"Click accessibility element {options.click} in {options.app} once?\n"
            "Allow only if you recognize this action from your chat."
        ):
            raise RuntimeError("Click declined.")
        if js(5, observe) != state:
            raise RuntimeError("App changed while waiting for confirmation.")
        state = js(6, f"await app.click({options.click}); " + observe)
        digest = hashlib.sha256((options.app + "\n" + state).encode()).hexdigest()
    print("Snapshot", digest)
    print(state[:18000])


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("app", nargs="?", help="macOS bundle ID")
    parser.add_argument("--ask", action="store_true")
    parser.add_argument(
        "--click", type=int, help="AX element index from the last snapshot"
    )
    parser.add_argument("--snapshot")
    opts = parser.parse_args()
    if opts.app and not re.fullmatch(r"[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)+", opts.app):
        parser.error("Use a bundle ID.")
    if opts.click is not None and not (
        opts.app and opts.ask and opts.snapshot and opts.click >= 0
    ):
        parser.error("Click needs an app, --ask, a nonnegative index and --snapshot.")
    with (
        tempfile.TemporaryDirectory(prefix="unii-mac-cua-") as cwd,
        subprocess.Popen(
            command(),
            cwd=cwd,
            stdin=-1,
            stdout=-1,
            stderr=subprocess.DEVNULL,
            text=True,
        ) as proc,
    ):
        try:
            session(proc, cwd, opts)
        finally:
            proc.stdin.close()
            try:
                proc.wait(3)
            except subprocess.TimeoutExpired:
                proc.kill()


if __name__ == "__main__":

    def timeout(*_):
        raise TimeoutError("Computer Use timed out. Check app state before retrying.")

    signal.signal(signal.SIGALRM, timeout)
    signal.alarm(165)
    try:
        main()
    except (RuntimeError, OSError, ValueError, KeyError) as error:
        sys.exit(str(error))
