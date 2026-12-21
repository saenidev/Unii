// Stable ACP option IDs let T3 remember each CLI independently of the model.
export const harnesses = [
  { id: "harness_codex", vendor: "codex", command: "codex", name: "Codex" },
  { id: "harness_claude", vendor: "claude-api", command: "claude", name: "Claude Code" },
  { id: "harness_antigravity", vendor: "antigravity", command: "antigravity", name: "Antigravity" },
  { id: "harness_opencode", vendor: "opencode-go", command: "opencode", name: "OpenCode Go" },
] as const;

// Keep the wire value stable for saved ACP sessions and older relays.
export const modes = [
  { value: "unii", name: "MCP only", description: "Use tools provided through Unii MCP." },
  { value: "native", name: "Native", description: "Use the Mac CLI’s workspace tools and keep Unii MCP for shared services." },
];
export function harnessName(value: string) {
  return modes.find(mode => mode.value === value)?.name ?? modes[0].name;
}
