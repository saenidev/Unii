import type { Ask, Event, Inbox } from "../models/AskAI.ts";
import type { Totals } from "../server/Usage.ts";

// One process per workspace and ACP session. The relay owns its lifetime,
// permission channel, scoped MCP endpoint and input history.
export type NativeConfig = {
  cwd: string;
  server: string;
  model: string;
  effort: string;
  speed: string;
  computer?: boolean;
};
export type NativeTurn = NativeConfig & {
  ask: Ask;
  text: string;
  // where to cut it for a cache: the next new CLI likely sends the same up
  // to the last of these, or to one before
  stable?: number[];
  lines: AsyncIterable<string>;
  send: (msg: object) => Promise<void>;
  on: (event: Event) => void;
  usage: (sample: Totals) => void;
  inbox: Inbox;
  signal: AbortSignal;
  // `reset` ends the CLI after this turn. `compacted`: it summed up its own
  // session, so the next turn brings the rules and the view again.
  state: Record<string, any> & { reset?: boolean; compacted?: boolean };
  // `access` starts the CLI itself. `refuse` hears why, when there is a reason.
  permit: (title: string, input: object, kind?: "execute" | "edit" | "read" | "other" | "access", itemId?: string,
    refuse?: (why: string) => void) => Promise<boolean>;
};
export type NativeDriver = {
  env?: (config: NativeConfig, dir: string) => Record<string, string>;
  command: (config: NativeConfig) => string[];
  run: (turn: NativeTurn) => Promise<string>;
};

// agy does not say that it compacted, and OpenCode's word for it has changed.
// A context that loses half its size has been.
export function measured(state: NativeTurn["state"], used: number) {
  if (used < (state.used ?? 0) / 2) state.compacted = true;
  state.used = used;
}
