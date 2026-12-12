import JSZip from "jszip";
import { XMLParser } from "fast-xml-parser";
import { extractPdfText } from "../../lib/pdfText";

export type PlaybookSourceRef = {
  id: string;
  kind: "paragraph" | "table_cell";
  text: string;
  style: string | null;
  level: number | null;
  table?: number;
  row?: number;
  column?: number;
};

export type PlaybookWordStructure = {
  format: "docx" | "pdf";
  blocks: Array<
    | {
        kind: "paragraph";
        sourceRef: string;
        text: string;
        style: string | null;
        level: number | null;
      }
    | {
        kind: "table";
        index: number;
        rows: Array<Array<{ sourceRef: string; text: string }>>;
      }
  >;
  sources: PlaybookSourceRef[];
  text: string;
};

function decodeXml(value: string): string {
  const named: Record<string, string> = {
    amp: "&",
    lt: "<",
    gt: ">",
    quot: '"',
    apos: "'",
  };
  // Decode only references in the original input. A decoded ampersand must
  // not start another decode (for example, &amp;lt; must remain &lt;).
  return value.replace(
    /&(amp|lt|gt|quot|apos|#\d+|#[xX][0-9a-fA-F]+);/g,
    (_, entity: string) => {
      if (!entity.startsWith("#")) return named[entity];
      const hex = entity[1].toLowerCase() === "x";
      return String.fromCodePoint(
        Number.parseInt(entity.slice(hex ? 2 : 1), hex ? 16 : 10),
      );
    },
  );
}

type XmlNode = Record<string, unknown>;

function children(node: XmlNode, tag: string): XmlNode[] {
  return (node[tag] as XmlNode[] | undefined) ?? [];
}

// Stop at each matching element. In particular, a table row inside a cell
// belongs to its own table and must never become a sibling of the outer row.
function* elements(nodes: XmlNode[], ...tags: string[]): Generator<XmlNode> {
  for (const node of nodes) {
    const tag = Object.keys(node)[0];
    if (tags.includes(tag)) yield node;
    else if (Array.isArray(node[tag]) && tag !== "w:del")
      yield* elements(children(node, tag), ...tags);
  }
}

function attr(node: XmlNode | undefined, name: string): string | null {
  const attrs = node?.[":@"] as Record<string, string> | undefined;
  const value = attrs?.[`@_w:${name}`] ?? attrs?.[`@_${name}`];
  return value ? decodeXml(value) : null;
}

function textFromParagraph(nodes: XmlNode[]): string {
  const pieces: string[] = [];
  for (const node of elements(nodes, "w:t", "w:tab", "w:br", "w:cr", "w:txbxContent")) {
    if ("w:t" in node)
      pieces.push(...children(node, "w:t").map((item) => decodeXml(String(item["#text"] ?? ""))));
    else if ("w:txbxContent" in node)
      pieces.push("\n", blockText(children(node, "w:txbxContent")), "\n");
    else pieces.push("w:tab" in node ? "\t" : "\n");
  }
  return pieces.join("").replace(/[ \t]+\n/g, "\n").trim();
}

function tableRows(nodes: XmlNode[]): string[][] {
  return Array.from(elements(nodes, "w:tr"), (row) =>
    Array.from(elements(children(row, "w:tr"), "w:tc"), (cell) =>
      blockText(children(cell, "w:tc")),
    ),
  );
}

function blockText(nodes: XmlNode[]): string {
  return Array.from(elements(nodes, "w:p", "w:tbl"), (node) =>
    "w:p" in node
      ? textFromParagraph(children(node, "w:p"))
      : tableRows(children(node, "w:tbl")).map((row) => row.join("\t")).join("\n"),
  ).filter(Boolean).join("\n").trim();
}

function styleNames(nodes: XmlNode[]): Map<string, string> {
  const styles = new Map<string, string>();
  for (const style of elements(nodes, "w:style")) {
    const id = attr(style, "styleId");
    const name = attr(children(style, "w:style").find((node) => "w:name" in node), "val");
    if (id) styles.set(id, name || id);
  }
  return styles;
}

function paragraphMetadata(
  nodes: XmlNode[],
  styles: Map<string, string>,
): { style: string | null; level: number | null } {
  const props = nodes.find((node) => "w:pPr" in node);
  const properties = props ? children(props, "w:pPr") : [];
  const styleId = attr(properties.find((node) => "w:pStyle" in node), "val");
  const style = styleId ? styles.get(styleId) ?? styleId : null;
  const outline = attr(properties.find((node) => "w:outlineLvl" in node), "val");
  const headingMatch = (style ?? "").match(/heading\s*(\d+)/i);
  const level = outline !== null
    ? Number.parseInt(outline, 10) + 1
    : headingMatch
      ? Number.parseInt(headingMatch[1], 10)
      : null;
  return { style, level: Number.isFinite(level) ? level : null };
}

export async function extractPlaybookWordStructure(
  buffer: Buffer,
): Promise<PlaybookWordStructure> {
  const zip = await JSZip.loadAsync(buffer);
  const documentXml = await zip.file("word/document.xml")?.async("text");
  if (!documentXml) throw new Error("The Word file does not contain a document body.");
  const stylesXml = (await zip.file("word/styles.xml")?.async("text")) ?? "";
  const parser = new XMLParser({
    preserveOrder: true,
    ignoreAttributes: false,
    trimValues: false,
    parseTagValue: false,
    processEntities: false, // decodeXml handles named and numeric references once.
  });
  const styles = styleNames(stylesXml ? parser.parse(stylesXml) : []);
  const [body] = elements(parser.parse(documentXml), "w:body");
  if (!body) throw new Error("The Word document body could not be read.");

  const blocks: PlaybookWordStructure["blocks"] = [];
  const sources: PlaybookSourceRef[] = [];
  let paragraphIndex = 0;
  let tableIndex = 0;
  for (const node of elements(children(body, "w:body"), "w:p", "w:tbl")) {
    if ("w:p" in node) {
      const paragraph = children(node, "w:p");
      const text = textFromParagraph(paragraph);
      if (!text) continue;
      paragraphIndex += 1;
      const sourceRef = `P${paragraphIndex}`;
      const metadata = paragraphMetadata(paragraph, styles);
      sources.push({
        id: sourceRef,
        kind: "paragraph",
        text,
        style: metadata.style,
        level: metadata.level,
      });
      blocks.push({ kind: "paragraph", sourceRef, text, ...metadata });
      continue;
    }

    tableIndex += 1;
    const rows: Array<Array<{ sourceRef: string; text: string }>> = [];
    for (const [r, values] of tableRows(children(node, "w:tbl")).entries()) {
      const rowIndex = r + 1;
      const cells: Array<{ sourceRef: string; text: string }> = [];
      for (const [c, text] of values.entries()) {
        const columnIndex = c + 1;
        const sourceRef = `T${tableIndex}R${rowIndex}C${columnIndex}`;
        cells.push({ sourceRef, text });
        if (text) {
          sources.push({
            id: sourceRef,
            kind: "table_cell",
            text,
            style: null,
            level: null,
            table: tableIndex,
            row: rowIndex,
            column: columnIndex,
          });
        }
      }
      if (cells.length) rows.push(cells);
    }
    if (rows.length) blocks.push({ kind: "table", index: tableIndex, rows });
  }

  const text = blocks
    .map((block) => {
      if (block.kind === "paragraph") {
        const prefix = block.level ? `${"#".repeat(Math.min(6, block.level))} ` : "";
        return `[${block.sourceRef}] ${prefix}${block.text}`;
      }
      return block.rows
        .map((row) => row.map((cell) => `[${cell.sourceRef}] ${cell.text}`).join(" | "))
        .join("\n");
    })
    .join("\n\n")
    .trim();

  if (!text) throw new Error("The Word playbook does not contain readable text.");
  return { format: "docx", blocks, sources, text };
}

/** A line extractPdfText writes between pages, not text from the PDF. */
const PDF_PAGE_MARKER = /^\[Page \d+(?: form fields)?\]$/;

/**
 * The same structure for a PDF playbook. A PDF has no paragraph or table
 * markup, so each block of lines extractPdfText separates with a vertical
 * gap becomes one cited paragraph, and a paragraph never spans a page.
 * The text is empty when no page has a text layer.
 */
export async function extractPlaybookPdfStructure(
  buffer: Buffer,
): Promise<PlaybookWordStructure> {
  const raw = await extractPdfText(
    buffer.buffer.slice(
      buffer.byteOffset,
      buffer.byteOffset + buffer.byteLength,
    ) as ArrayBuffer,
  );
  const blocks: PlaybookWordStructure["blocks"] = [];
  const sources: PlaybookSourceRef[] = [];
  let lines: string[] = [];
  const flush = () => {
    const text = lines.join(" ").replace(/\s+/g, " ").trim();
    lines = [];
    if (!text) return;
    const sourceRef = `P${sources.length + 1}`;
    sources.push({ id: sourceRef, kind: "paragraph", text, style: null, level: null });
    blocks.push({ kind: "paragraph", sourceRef, text, style: null, level: null });
  };
  for (const line of raw.split("\n")) {
    if (!line.trim() || PDF_PAGE_MARKER.test(line.trim())) flush();
    else lines.push(line.trim());
  }
  flush();

  const text = blocks
    .map((block) =>
      block.kind === "paragraph" ? `[${block.sourceRef}] ${block.text}` : "",
    )
    .join("\n\n")
    .trim();
  // Empty for a scanned PDF; the import explains that to the user.
  return { format: "pdf", blocks, sources, text };
}
