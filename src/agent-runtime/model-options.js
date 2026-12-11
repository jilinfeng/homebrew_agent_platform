export const models = ["deepseek", "glm", "qwen"];

export const thinkingLevels = {
  deepseek: ["off", "low", "high", "max"],
  glm: ["low", "high", "max"],
  qwen: ["off", "on"],
};

export const defaultThinkingLevels = { deepseek: "low", glm: "low", qwen: "off" };
