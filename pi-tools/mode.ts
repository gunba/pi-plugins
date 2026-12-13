// Pi exposes parameters in both ToolDefinition and ToolInfo. A symbol survives shallow copies
// across extension loaders without adding a field to the model's JSON schema.
const STRUCTURED = Symbol.for("gunba.pi-tools.structured.v1");

export function structuredParameters<T extends object>(parameters: T): T {
  return { ...parameters, [STRUCTURED]: true };
}

export function isStructuredCodemode(tool: { name: string; parameters?: unknown } | undefined): boolean {
  return tool?.name === "codemode" && !!tool.parameters && typeof tool.parameters === "object" && STRUCTURED in tool.parameters;
}
