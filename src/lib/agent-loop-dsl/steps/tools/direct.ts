import type { Tool, ToolInfo, Toolset } from "../../core/types";

export const declaration = (t: ToolInfo): Tool => ({
  name: t.name,
  description: t.description,
  parameters: t.parameters,
});

export const direct: Toolset = {
  name: "direct",
  declare: (world) => world.map(declaration),
};
