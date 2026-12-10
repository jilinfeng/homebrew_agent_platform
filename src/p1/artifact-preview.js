import { parse as parseHTML } from "parse5";
import { parse as parseCSV } from "csv-parse/sync";

export const htmlPreviewPolicy = [
  "sandbox", "default-src 'none'", "style-src 'unsafe-inline'", "img-src data:",
  "base-uri 'none'", "form-action 'none'", "frame-ancestors 'self'",
].join("; ");

const tags = new Set([
  "html", "head", "title", "meta", "style", "body", "main", "header", "footer", "section", "article", "aside", "nav",
  "h1", "h2", "h3", "h4", "h5", "h6", "p", "div", "span", "br", "hr", "wbr", "a", "img", "figure", "figcaption",
  "em", "strong", "b", "i", "u", "small", "s", "mark", "sup", "sub", "code", "pre", "blockquote", "time",
  "ul", "ol", "li", "dl", "dt", "dd", "table", "caption", "colgroup", "col", "thead", "tbody", "tfoot", "tr", "th", "td",
]);
const commonAttributes = new Set(["id", "class", "lang", "dir", "title", "role", "hidden"]);
const elementAttributes = {
  a: ["href"], img: ["src", "alt", "width", "height"],
  td: ["colspan", "rowspan", "headers"], th: ["colspan", "rowspan", "headers", "scope"],
  col: ["span"], colgroup: ["span"], ol: ["start", "reversed", "type"], li: ["value"], time: ["datetime"],
};
const rasterImage = /^data:image\/(?:png|jpeg|gif|webp|avif);base64,[a-z\d+/]+={0,2}$/i;
const cssResource = /\\|@import\b|(?:url|image-set|src)\s*\(/i;

function checkElement(node) {
  const tag = node.tagName;
  if (!tags.has(tag)) throw new Error("Use static HTML without scripts, forms or embedded documents.");
  if (tag === "style" && cssResource.test(node.childNodes[0]?.value ?? "")) {
    throw new Error("Use CSS without external resources or escaped characters.");
  }
  if (tag === "meta") {
    const attrs = Object.fromEntries(node.attrs.map(({ name, value }) => [name, value]));
    if (node.attrs.length === 1 && attrs.charset?.toLowerCase() === "utf-8") return;
    if (node.attrs.length === 2 && attrs.name?.toLowerCase() === "viewport" && "content" in attrs) return;
    throw new Error("Use only UTF-8 or viewport meta tags.");
  }
  for (const { name, value, namespace } of node.attrs) {
    const custom = /^(?:aria|data)-[a-z0-9_-]+$/.test(name);
    const allowed = commonAttributes.has(name) || custom || elementAttributes[tag]?.includes(name) || name === "style";
    if (namespace || !allowed) throw new Error("Use static HTML attributes without event handlers.");
    if (name === "href" && !/^#[\p{L}\p{N}_.:-]*$/u.test(value)) throw new Error("HTML links must point to a fragment in the document.");
    if (name === "src" && !rasterImage.test(value)) throw new Error("Embed images as base64 PNG, JPEG, GIF, WebP or AVIF.");
    if (name === "style" && cssResource.test(value)) throw new Error("Use CSS without external resources or escaped characters.");
  }
}

export function checkStaticHTML(content) {
  const errors = [];
  const document = parseHTML(content, { onParseError: ({ code }) => errors.push(code) });
  if (errors.some((code) => code !== "missing-doctype")) throw new Error("Use well-formed HTML with unique attributes.");
  const nodes = [document];
  while (nodes.length) {
    const node = nodes.pop();
    if (node.tagName) checkElement(node);
    for (const child of node.childNodes ?? []) nodes.push(child);
  }
}

const csvRows = 50;
const csvColumns = 30;
const csvCellChars = 500;

export function csvPreview(content) {
  const records = parseCSV(content, { bom: true, relax_column_count: true, skip_empty_lines: true, to: csvRows + 1 });
  const rows = records.slice(0, csvRows).map((row) => row.slice(0, csvColumns).map((cell) => (
    cell.length > csvCellChars ? cell.slice(0, csvCellChars) + "…" : cell
  )));
  const truncated = records.length > csvRows || records.some((row) => row.length > csvColumns || row.some((cell) => cell.length > csvCellChars));
  return { rows, truncated };
}

export function checkCSV(content) {
  parseCSV(content, { bom: true, relax_column_count: true, skip_empty_lines: true, on_record: () => null });
}
