import { renderToString } from "katex";

// Keep currency, escaped dollar signs and unclosed delimiters as typed.
export function* titleFormulas(text: string) {
  const pattern =
    /(?<![\\$])(\$\$?)(?!\$)((?:\\.|[^$\\\n])+?)\1(?!\$)|(?<!\\)\\\((.{1,256}?)\\\)|(?<!\\)\\\[(.{1,256}?)\\\]/g;
  let match;
  while ((match = pattern.exec(text))) {
    const source = match[2] ?? match[3] ?? match[4];
    const tex = source.trim();
    const end = match.index + match[0].length;
    if (!tex || tex.length > 256) continue;
    if (
      match[1] === "$" &&
      (/\d/.test(text[end] || "") ||
        (source !== tex && !/[\\_^]/.test(tex)) ||
        /^\d[\d,.]*\s+[a-z]{2,}\b/i.test(tex))
    ) {
      // A price may precede a real formula. Reconsider the next dollar sign.
      pattern.lastIndex = end - 1;
      continue;
    }
    yield { start: match.index, end, tex };
  }
}

export function titleMathML(tex: string): string | null {
  try {
    const markup = renderToString(tex, {
      output: "mathml",
      strict: "error",
      maxSize: 2,
      maxExpand: 100,
      trust: () => {
        throw new Error("External content in title math");
      },
    });
    return markup.length <= 16384 ? markup : null;
  } catch {
    // Unsupported or malformed input stays readable in the native title.
    return null;
  }
}

const mathNamespace = "http://www.w3.org/1998/Math/MathML";

function createMath(doc: Document, tex: string): Element | null {
  const markup = titleMathML(tex);
  if (!markup || !doc.defaultView) return null;
  const parser = new doc.defaultView.DOMParser();
  const parsed = parser.parseFromString(markup, "application/xml");
  const math = parsed.getElementsByTagNameNS(mathNamespace, "math")[0];
  if (!math) return null;
  math.querySelector("annotation")?.remove();
  // Let the selected row and dark mode supply the text color.
  for (const node of Array.from(
    math.querySelectorAll("[mathcolor], [mathbackground]"),
  )) {
    node.removeAttribute("mathcolor");
    node.removeAttribute("mathbackground");
  }
  return doc.importNode(math, true);
}

// Only decorate text nodes in Zotero's title span. Leave rich title markup,
// icons, accessibility labels and the item's actual title to Zotero.
export function renderTitleMath(
  cell: Element,
  cache: Map<string, Element | null>,
) {
  const title = cell.querySelector(".cell-text");
  if (!title) return;
  const doc = title.ownerDocument;
  const walker = doc.createTreeWalker(title, 4 /* SHOW_TEXT */);
  const nodes: Text[] = [];
  while (walker.nextNode()) nodes.push(walker.currentNode as Text);
  for (const node of nodes) {
    const text = node.data;
    const parts: (string | Node)[] = [];
    let offset = 0;
    for (const { start, end, tex } of titleFormulas(text)) {
      let math = cache.get(tex);
      if (math === undefined) {
        math = createMath(doc, tex);
        if (cache.size >= 128) cache.delete(cache.keys().next().value!);
        cache.set(tex, math);
      }
      if (!math) continue;
      parts.push(text.slice(offset, start), math.cloneNode(true));
      offset = end;
    }
    if (offset) node.replaceWith(...parts, text.slice(offset));
  }
}
