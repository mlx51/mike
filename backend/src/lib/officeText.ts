import JSZip from "jszip";
import { XMLParser } from "fast-xml-parser";
import { posix } from "node:path";

type XmlNode = Record<string, unknown>;
const parser = new XMLParser({
  preserveOrder: true, ignoreAttributes: false, trimValues: false, parseTagValue: false,
  // This parser enables numeric character references with htmlEntities.
  htmlEntities: true,
  // Prefixes are arbitrary. Keep attributes qualified so the relationship
  // reference (r:id) stays distinct from the slide's own numeric id.
  transformTagName: name => name.slice(name.indexOf(":") + 1),
});

// Preserve XML order across differently named children (runs, fields, breaks).
function walk(nodes: XmlNode[], visit: (name: string, node: XmlNode) => void) {
  for (const node of nodes) {
    for (const [name, children] of Object.entries(node)) {
      if (!Array.isArray(children)) continue;
      visit(name, node);
      walk(children, visit);
    }
  }
}

async function orderedSlides(zip: JSZip) {
  const presentation = zip.file("ppt/presentation.xml");
  const relationships = zip.file("ppt/_rels/presentation.xml.rels");
  if (!presentation || !relationships) {
    // Some minimal packages have only slide parts.
    return Object.keys(zip.files)
      .filter(name => /^ppt\/slides\/slide\d+\.xml$/i.test(name))
      .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
  }
  const targets = new Map<string, string>();
  walk(parser.parse(await relationships.async("text")), (name, node) => {
    if (name !== "Relationship") return;
    const attrs = node[":@"] as Record<string, string>;
    const target = attrs["@_Target"];
    if (!target || attrs["@_TargetMode"] === "External") return;
    targets.set(attrs["@_Id"], posix.resolve("/ppt", target).slice(1));
  });
  // Section metadata may repeat slide IDs under an extension list.
  const deck = parser.parse(await presentation.async("text")) as XmlNode[];
  const root = deck.find(node => node.presentation)?.presentation as XmlNode[] | undefined;
  const slides = root?.find(node => node.sldIdLst)?.sldIdLst as XmlNode[] | undefined;
  const paths: string[] = [];
  for (const node of slides ?? []) {
    if (!node.sldId) continue;
    const id = Object.entries(node[":@"] ?? {}).find(([key]) => key.endsWith(":id"))?.[1];
    const path = typeof id === "string" && targets.get(id);
    if (!path || !zip.file(path)) throw new Error("Missing PowerPoint slide");
    paths.push(path);
  }
  return paths;
}

export async function extractPresentationText(buffer: Buffer) {
  const zip = await JSZip.loadAsync(buffer);
  const slides: string[] = [];
  const paths = await orderedSlides(zip);
  for (const [index, path] of paths.entries()) {
    const xml = await zip.file(path)!.async("text");
    const parts: string[] = [];
    walk(parser.parse(xml), (name, node) => {
      if (name === "p" || name === "br") parts.push("\n");
      if (name === "t") {
        for (const child of node[name] as XmlNode[]) {
          if (typeof child["#text"] === "string") parts.push(child["#text"]);
        }
      }
    });
    const text = parts.join("").trim();
    if (text) slides.push(`## Slide ${index + 1}\n\n${text}`);
  }
  return slides.join("\n\n");
}
