// Pick
// ====
// What a chat's calls run on, kept in its log: a vendor,
// a model of its, an effort and a speed; label
// vendor:model:effort:speed. A chat that saved none takes the config's
// (`def`). A move steps one part along the picks that differ in it
// (`options`), wrapping (up and down stop at the ends): next, prev and
// model every vendor's models, effort, speed (a model lacking one takes
// its fastest below), up and down the efforts, never the speed; given a
// value (`to`), to the pick whose part it is. A saved pick the server
// doesn't offer gives way to def, never to a pick like it.

import type { Vendor } from "./AskAI.ts";

// Types
// =====

// model: by its label
export type Pick = {
  vendor : Vendor;
  model  : string;
  effort : string;
  speed  : string;
};

// a key's change to the pick
export type Move = "next" | "prev" | "model" | "up" | "down" | "effort" | "speed";

// a model: as shown, as the vendor names it, its speeds
export type Model = { label: string; id: string; speeds: string[]; efforts?: string[]; title?: string };

// what a server offers: vendors, and models by label
export type Offer = { vendors: Vendor[]; models: string[] };

// Constants
// =========

export const VENDORS: Vendor[] = ["claude-api", "openai-api", "codex", "antigravity", "opencode-go"];

const OPUS  : Model = { label: "opus-5.6",   id: "claude-opus-5-6",   speeds: ["slow"], title: "Claude Opus 5.6" };
const FABLE : Model = { label: "fable-5.2",  id: "claude-fable-5-2",  speeds: ["slow"], title: "Claude Fable 5.2" };
const SONNET: Model = { label: "sonnet-5.6", id: "claude-sonnet-5-6", speeds: ["slow"], title: "Claude Sonnet 5.6" };
const HAIKU : Model = { label: "haiku-5.5",  id: "claude-haiku-5-5",  speeds: ["slow"] };
const OPENAI: Model[] = [
  { label: "gpt-6-luna",  id: "gpt-6-luna",  speeds: ["slow", "fast"] },
  { label: "gpt-6.1-sol", id: "gpt-6.1-sol", speeds: ["slow", "fast"] },
  { label: "gpt-6-astra", id: "gpt-6-astra", speeds: ["slow", "fast", "ultrafast"] },
];

// each vendor's models, at the speeds it runs them
const MODELS: Record<Vendor, Model[]> = {
  "claude-api": [OPUS, FABLE, SONNET, HAIKU],
  "openai-api": OPENAI,
  codex: [
    { label: "gpt-6.3-astra", id: "gpt-6.3-astra", speeds: ["slow"], title: "ChatGPT · GPT-6.3 Astra" },
    { label: "gpt-6.2-sol", id: "gpt-6.2-sol", speeds: ["slow"], title: "ChatGPT · GPT-6.2 Sol" },
  ],
  "opencode-go": [
    { label: "opencode-go/deepseek-v4.1-flash", id: "opencode-go/deepseek-v4.1-flash", speeds: ["slow"], efforts: ["low", "high", "max"], title: "DeepSeek V4.1 Flash" },
    { label: "opencode-go/muse-ember-1.1", id: "opencode-go/muse-ember-1.1", speeds: ["slow"], efforts: ["low", "medium", "high", "xhigh"], title: "Muse Ember 1.1" },
  ],
  antigravity: [
    { label: "gemini-4-neon", id: "gemini-4-neon", speeds: ["slow"], efforts: ["low", "medium", "high", "xhigh"], title: "Antigravity · Gemini 4 Neon" },
    { label: "gemini-4-carbon", id: "gemini-4-carbon", speeds: ["slow"], efforts: ["low", "medium", "high"], title: "Antigravity · Gemini 4 Carbon" },
    { label: "gemini-helium", id: "gemini-helium", speeds: ["slow"], efforts: ["low", "medium", "high", "xhigh"], title: "Antigravity · Gemini Helium" },
    { label: "gemini-4-hydrogen", id: "gemini-4-hydrogen", speeds: ["slow"], efforts: ["low", "medium", "high", "xhigh"], title: "Antigravity · Gemini 4 Hydrogen" },
    { label: "gemini-pro-orchestrator-neon", id: "gemini-pro-orchestrator-neon", speeds: ["slow"], efforts: ["medium"], title: "Orchestrator (Neon)" },
    { label: "gemini-pro-orchestrator", id: "gemini-pro-orchestrator", speeds: ["slow"], efforts: ["medium"], title: "Orchestrator (Carbon)" },
  ],
};

// In the hosted T3 profile these CLIs and credentials live on the Mac,
// including in MCP-only mode. Codex moves there only in Native mode.
export function macModel(vendor: Vendor) {
  return vendor === "opencode-go" || vendor === "antigravity" || vendor === "claude-api";
}

// Orchestrator models are single ACP models, with no effort suffix.
export function antigravityId(id: string, effort: string) {
  return id === "gemini-pro-orchestrator-neon" || id === "gemini-pro-orchestrator" ? id : id + "-" + effort;
}

export const EFFORTS = ["low", "medium", "high", "xhigh", "max"];

const SPEEDS = ["slow", "fast", "ultrafast"];

export const LABELS = [...new Set(Object.values(MODELS).flat().map((m) => m.label))];

// Pick
// ====

export namespace Pick {

  export function model(vendor: Vendor, label: string): Model | undefined {
    return MODELS[vendor].find((m) => m.label === label);
  }

  export function on(pick: Pick, vendor: Vendor, model: Model): Pick {
    const below = SPEEDS.slice(0, SPEEDS.indexOf(pick.speed) + 1);
    const speed = below.filter((s) => model.speeds.includes(s)).pop() ?? "slow";
    const efforts = model.efforts ?? EFFORTS;
    const effort = efforts.filter(e => EFFORTS.indexOf(e) <= EFFORTS.indexOf(pick.effort)).at(-1) ?? efforts[0];
    return { vendor, model: model.label, speed, effort };
  }

  // the models offered (by label) of these vendors, each with its vendor
  export function models(vendors: Vendor[], labels: string[]): Array<[Vendor, Model]> {
    return vendors.flatMap((v) => MODELS[v].filter((m) => labels.includes(m.label)).map((m): [Vendor, Model] => [v, m]));
  }

  // each with the part the move steps
  export function options(pick: Pick, move: Move, { vendors, models }: Offer): Array<[string, Pick]> {
    const model = Pick.model(pick.vendor, pick.model);
    const speeds = model?.speeds ?? [];
    const all = (vs: Vendor[]) => Pick.models(vs, models).map(([v, m]): [string, Pick] => [m.label, Pick.on(pick, v, m)]);
    switch (move) {
      case "next":
      case "prev":
      case "model": {
        return all(vendors);
      }
      case "up":
      case "down":
      case "effort": {
        return (model?.efforts ?? EFFORTS).map((effort) => [effort, { ...pick, effort }]);
      }
      case "speed": {
        return speeds.map((speed) => [speed, { ...pick, speed }]);
      }
    }
  }

  export function move(pick: Pick, move: Move, offer: Offer, to?: string): Pick | null {
    const list = Pick.options(pick, move, offer);
    const n    = list.length;
    const at   = list.findIndex(([, p]) => Pick.label(p) === Pick.label(pick));
    const d    = move === "prev" || move === "down" ? -1 : 1;
    const ends = move === "up" || move === "down";
    const next = ends ? Math.max(0, Math.min(n - 1, at + d)) : (at + d + n) % n;
    const like = list.filter(([part]) => part.toLowerCase().includes(String(to).toLowerCase()));
    const hit  = to === undefined ? list[next] : list.find(([part]) => part === to) ?? (like.length === 1 ? like[0] : undefined);
    return hit === undefined ? null : hit[1];
  }

  export function label(pick: Pick): string {
    return [pick.vendor, pick.model, pick.effort, pick.speed].join(":");
  }

  // as a call takes it: the model by its id
  export function ask(pick: Pick): Pick {
    const model = Pick.model(pick.vendor, pick.model);
    return { ...pick, model: model?.id ?? pick.model };
  }

  // as the chat runs it; null: none
  export function read(x: any, offer: Offer): Pick | null {
    const model = offer.vendors.includes(x.vendor) && offer.models.includes(x.model) ? Pick.model(x.vendor, x.model) : undefined;
    if (model === undefined || !(model.efforts ?? EFFORTS).includes(x.effort) || !model.speeds.includes(x.speed)) {
      return null;
    }
    return { vendor: x.vendor, model: x.model, effort: x.effort, speed: x.speed };
  }

  // the pick saved (the chat's log keeps it: Memory.ts) if offered, else
  // def (Config checks it is offered)
  export function load(saved: object | null, offer: Offer, def: Pick): Pick {
    return Pick.read(saved ?? def, offer) ?? def;
  }

}
