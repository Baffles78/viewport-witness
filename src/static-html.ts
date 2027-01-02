import { defaultTreeAdapter as tree, type DefaultTreeAdapterTypes as T } from 'parse5'

export type HtmlElement = T.Element
export type HtmlParent = T.ParentNode

// Static document traversal only. No CSS-selector interpretation, scripts, or network.
export function elements(parent: HtmlParent, tag?: string): HtmlElement[] {
  const result: HtmlElement[] = []
  const stack = [...parent.childNodes].reverse()
  while (stack.length) {
    const node = stack.pop()!
    if (!tree.isElementNode(node)) continue
    if (!tag || node.tagName.toLowerCase() === tag) result.push(node)
    // Cheerio includes nodes within HTML templates in static queries.
    const children =
      node.tagName === 'template' && 'content' in node
        ? (node as T.Template).content.childNodes
        : node.childNodes
    for (let i = children.length - 1; i >= 0; i--) stack.push(children[i]!)
  }
  return result
}

export function attr(node: HtmlElement, name: string): string | undefined {
  return node.attrs.find((item) => !item.prefix && item.name === name)?.value
}

export function hidden(node: HtmlElement): boolean {
  return (
    attr(node, 'hidden') !== undefined ||
    attr(node, 'inert') !== undefined ||
    attr(node, 'aria-hidden')?.toLowerCase() === 'true'
  )
}

export function hiddenAncestor(node: HtmlElement): boolean {
  for (
    let current: HtmlParent | null = node;
    current && tree.isElementNode(current);
    current = current.parentNode
  ) {
    if (hidden(current)) return true
  }
  return false
}

export function replace(node: HtmlElement, replacements: T.ChildNode[]): void {
  const parent = node.parentNode
  if (!parent) return
  const index = parent.childNodes.indexOf(node)
  if (index < 0) return
  for (const child of replacements) {
    if (child.parentNode) tree.detachNode(child)
  }
  parent.childNodes.splice(index, 1, ...replacements)
  node.parentNode = null
  for (const child of replacements) child.parentNode = parent
}

export function textContent(node: HtmlElement): string {
  const chunks: string[] = []
  const stack = [...node.childNodes].reverse()
  while (stack.length) {
    const child = stack.pop()!
    if (tree.isTextNode(child)) chunks.push(child.value)
    else if (tree.isElementNode(child)) {
      for (let i = child.childNodes.length - 1; i >= 0; i--) stack.push(child.childNodes[i]!)
    }
  }
  return chunks.join('')
}
