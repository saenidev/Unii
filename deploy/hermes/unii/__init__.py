"""Hermes provider for the same private account and model catalog as T3."""
import sys
from pathlib import Path

from providers import register_provider
from providers.base import ProviderProfile

HOME = Path.home()
RELAY = HOME / ".local/bin/uniichat-hermes"
MODELS = ("gpt-6.3-astra", "gpt-6.2-sol", "opus-5.6", "sonnet-5.6", "fable-5.2",
          "gemini-4-neon", "gemini-4-carbon", "gemini-helium", "gemini-4-hydrogen")


def relay_args():
    if sys.platform != "darwin":
        host = HOME / ".config/uniichat/hermes-claude-host"
        target = host.read_text().strip() if host.is_file() else "local"
        return () if target == "local" else ("--claude-host", target)
    # Never start a second account if the Mac loses its remote setting.
    alias = (HOME / ".config/uniichat/remote").read_text().strip()
    if not alias:
        raise ValueError("Unii SSH alias missing")
    return ("--remote", alias)


class UniiProfile(ProviderProfile):
    def create_client(self, **kwargs):
        from .client import UniiClient
        kwargs.setdefault("acp_command", self.process_command)
        kwargs.setdefault("acp_args", list(self.process_args))
        return UniiClient(**kwargs)

    def discover_models(self, **kwargs):
        try:
            with self.create_client()._session(10, allow_file_requests=False) as (session, _):
                return [{"id": item["modelId"], "label": item["name"], "note": "Unii"}
                        for item in session["models"]["availableModels"]]
        except (OSError, RuntimeError, TimeoutError, KeyError):
            return None

    def fetch_models(self, **kwargs):
        rows = self.discover_models()
        return [r["id"] for r in rows] if rows else None

    def supported_reasoning_efforts(self, model):
        efforts = ("low", "medium", "high", "xhigh", "max")
        return efforts[:{"gemini-4-neon": 4, "gemini-4-carbon": 3, "gemini-helium": 4, "gemini-4-hydrogen": 4}.get(model, 5)]

    def build_api_kwargs_extras(self, *, reasoning_config=None, session_id=None, **_):
        return {}, {"unii_effort": (reasoning_config or {}).get("effort"),
                    "unii_session": session_id}


register_provider(UniiProfile(
    name="unii", display_name="Unii", description="Unii shared account",
    auth_type="external_process", api_mode="chat_completions", base_url="acp://unii",
    process_command=str(RELAY), process_args=relay_args(), supports_health_check=False,
    fallback_models=MODELS, ambient_credentials=True,
))
