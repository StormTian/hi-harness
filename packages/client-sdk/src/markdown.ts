type MarkdownNode = { type: string; identifier?: string; children?: MarkdownNode[] };

// GFM appends "-2", "-3", etc. to repeated reference IDs. Use numeric labels internally
// so a user label such as "a-2" cannot collide with the second reference to "a".
export function numberFootnoteIdentifiers() {
  return (tree: MarkdownNode) => {
    const ids = new Map<string, string>();
    function numberReferences(node: MarkdownNode) {
      if (node.type === 'footnoteDefinition' || node.type === 'footnoteReference') {
        const label = node.identifier!;
        if (!ids.has(label)) ids.set(label, String(ids.size + 1));
        node.identifier = ids.get(label)!;
      }
      node.children?.forEach(numberReferences);
    }
    numberReferences(tree);
  };
}
