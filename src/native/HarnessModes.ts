// The CLIs Native can run. One switch covers them all.
export const harnesses = [
  { vendor: "codex", name: "Codex" },
  { vendor: "claude-api", name: "Claude Code" },
  { vendor: "antigravity", name: "Antigravity" },
  { vendor: "opencode-go", name: "OpenCode Go" },
] as const;

// Keep the wire value stable for saved ACP sessions and older relays.
export const modes = [
  { value: "native", name: "Native", description: "Use the Mac CLI’s workspace tools and keep Unii MCP for shared services." },
  { value: "unii", name: "MCP only", description: "Use tools provided through Unii MCP." },
];
export function harnessName(value: string) {
  return modes.find(mode => mode.value === value)?.name ?? "MCP only";
}
