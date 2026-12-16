// Pick the machine that owns each subscription. A missing probe is an
// unknown result. Never substitute another model or modify a user's effort.
import * as config from "./Config.ts";
import { Anthropic } from "./Anthropic.ts";
import { Pick } from "./Pick.ts";
import { probe, unavailable, type Health, type ProbeClient } from "./Health.ts";

const relayModel = (p: Pick) => p.vendor === "antigravity" || p.vendor === "claude-api";

export function configured(current: Pick) {
  return Pick.models(config.OFFER.vendors, config.OFFER.models).map(([vendor,model]) =>
    current.vendor === vendor && current.model === model.label ? current : Pick.on(current, vendor, model));
}

export async function health(picks: Pick[], client?: ProbeClient, refresh = false, native = false) {
  const remote = !!client || process.env.UNII_REQUIRE_CLIENT_MODELS === "1";
  const relayedPick = (p:Pick) => remote && (relayModel(p) || (native && p.vendor === "codex"));
  const here = picks.filter(p => !relayedPick(p));
  const there = picks.filter(relayedPick);
  const [local, relayed] = await Promise.all([
    probe(here, { proxy: Anthropic.wire.url, key:config.KEYS.anthropic, openai: !!config.KEYS.openai }, refresh),
    !there.length ? [] : client
      ? client(there, refresh).catch(():Health[] => there.map(p => ({ model:p.model,state:"unknown",windows:[],detail:"Client health unavailable" })))
      : there.map((p):Health => ({ model:p.model,state:"needs Mac",windows:[],detail:"Available through the Mac T3 provider" })),
  ]);
  const rows = [...local, ...relayed];
  return picks.map(p => rows.find(r => r.model === p.model) ?? {model:p.model,state:"unknown" as const,windows:[]});
}

export async function preflight(pick: Pick, client?: ProbeClient, native = false) {
  if (process.env.UNII_PREFLIGHT !== "1") return;
  const [row] = await health([pick], client, false, native);
  const why = unavailable(row);
  if (why) throw Error(why);
}
