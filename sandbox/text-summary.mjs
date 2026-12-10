import { readFileSync } from "node:fs";

const text = readFileSync("/input/text.txt", "utf8");
const lines = text ? text.replace(/\r\n|\r/g, "\n").replace(/\n$/, "").split("\n").length : 0;
const characters = Array.from(text).length;
const bytes = Buffer.byteLength(text);
process.stdout.write([
  "# 文本统计 / Text summary",
  "",
  `- 行数 / Lines: ${lines}`,
  `- 字符数 / Characters: ${characters}`,
  `- 字节数 / Bytes: ${bytes}`,
  "",
].join("\n"));
