import ts from "typescript";

export function walkAst(node: ts.Node, visit: (node: ts.Node) => void, tokens?: ts.SourceFile): void {
  visit(node);
  if (tokens) {
    for (const child of node.getChildren(tokens)) walkAst(child, visit, tokens);
  } else {
    ts.forEachChild(node, (child) => walkAst(child, visit));
  }
}
