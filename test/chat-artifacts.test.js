import assert from "node:assert/strict";
import test from "node:test";
import { artifactTool } from "../src/workbench/artifacts/artifacts.js";
import { checkStaticHTML, csvPreview } from "../src/workbench/artifacts/preview.js";

test("static HTML accepts report markup and rejects active content and resource URLs", () => {
  checkStaticHTML('<!doctype html><meta charset="utf-8"><style>td { color: green }</style><h1>简报</h1><table><tr><td>张三</td></tr></table>');
  for (const unsafe of [
    "<script></script>",
    '<img src="https://example.com/logo.png">',
    '<a href="https://example.com">链接</a>',
    '<meta http-equiv="refresh" content="0; url=/">',
    "<style>@import 'report.css';</style>",
    "<form><input></form>",
  ]) assert.throws(() => checkStaticHTML(unsafe));
});

test("CSV preview is bounded, handles quoting and preserves multiline values", () => {
  const value = '名称,备注\r\n"苹果,青","他说""好""\n第二行"\r\n' + "梨,常规\r\n".repeat(60);
  const result = csvPreview(value);
  assert.equal(result.rows.length, 50);
  assert.equal(result.truncated, true);
  assert.deepEqual(result.rows[1], ["苹果,青", '他说"好"\n第二行']);
});

test("revising a staged file keeps its position and publication ID within one run", async () => {
  const staged = new Map();
  const tool = artifactTool(staged, new AbortController().signal);
  await tool.execute("first", { name: "数据.csv", content: "名称,数量\n苹果,3" });
  const { id } = staged.get("数据.csv");
  await tool.execute("second", { name: "数据.csv", content: "名称,数量\n苹果,5" });
  assert.equal(staged.size, 1);
  assert.equal(staged.get("数据.csv").id, id);
  assert.match(staged.get("数据.csv").bytes.toString("utf8"), /苹果,5/);
  await assert.rejects(tool.execute("invalid", { name: "../数据.csv", content: "名称,数量" }));
});
