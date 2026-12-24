/** Minimal hast shape shared by the blog and docs Markdown renderers. */
export interface HastNode {
  type?: string;
  tagName?: string;
  properties?: {
    id?: unknown;
    className?: unknown;
  };
  value?: string;
  children?: HastNode[];
  position?: {
    start?: {
      line?: number;
    };
  };
}

export interface MarkdownTocHeading {
  id: string;
  text: string;
}

export function extractHastText(node: HastNode | undefined): string {
  if (!node) return "";
  if (node.type === "text" || typeof node.value === "string") return node.value ?? "";
  return (node.children ?? []).map(extractHastText).join("");
}

/**
 * Collects level-2 (`<h2>`) headings in `rehypePlugins` immediately after
 * `rehypeSlug`, reading each rendered DOM `id` directly so TOC anchors match
 * rendered headings by construction without a second markdown or slugger pass.
 */
export function rehypeCollectH2Headings(headings: MarkdownTocHeading[]) {
  return () => (tree: HastNode): void => {
    headings.length = 0;
    const visit = (node: HastNode): void => {
      if (node.type === "element" && node.tagName === "h2") {
        const id = typeof node.properties?.id === "string" ? node.properties.id : "";
        const text = extractHastText(node).replace(/\s+/g, " ").trim();
        // Renderer-generated headings (GFM's sr-only footnote label) have no source position.
        if (id && text && node.position) {
          headings.push({ id, text });
        }
        return;
      }
      for (const child of node.children ?? []) {
        visit(child);
      }
    };

    visit(tree);
  };
}
