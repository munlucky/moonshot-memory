export type Ast = {
  type:string, source?:Ast, callee?:Ast, arguments?:Ast[], expression?:Ast, name?:string, value?:string|Ast,
  object?:Ast, property?:Ast, computed?:boolean, id?:Ast, init?:Ast, kind?:string,
  specifiers?:Ast[], local?:Ast, imported?:Ast, importKind?:string, key?:Ast,
  properties?:Ast[]
}
type Context = {parent?:Ast, conditional:boolean}
type Visit = (spec:string|undefined, conditional:boolean, file?:boolean)=>void

function member(node:Ast) {
  return node.type === 'MemberExpression' || node.type === 'OptionalMemberExpression'
}
function call(node:Ast) {
  return node.type === 'CallExpression' || node.type === 'OptionalCallExpression'
}
export function stringLiteral(node?:Ast) {
  return node?.type === 'StringLiteral' && typeof node.value === 'string' ? node.value : undefined
}
function property(node:Ast, key?:Ast) {
  if (!node.computed && key?.type === 'Identifier') return key.name
  return stringLiteral(key)
}

// Only follow values originating at the builtin. Collect all uses before accepting any
// path, so a later shadow or write cannot leave a speculative file in the queue.
export function fileReads(nodes:Map<Ast,Context>, indirectRequire:boolean, visit:Visit) {
  const uses = new Map<string,Ast[]>()
  const modules:Ast[] = []
  const readers:Ast[] = []
  const parent = (node:Ast) => nodes.get(node)?.parent
  for (const node of nodes.keys()) {
    if (node.type === 'Identifier' && node.name) {
      const p = parent(node)
      if (p && !p.computed && (p.key === node || p.property === node || p.imported === node)) continue
      const list = uses.get(node.name) ?? []
      list.push(node)
      uses.set(node.name,list)
    }
    const source = node.type === 'ImportDeclaration' || node.type === 'ImportExpression' ? node.source :
      node.type === 'TSExternalModuleReference' ? node.expression :
      call(node) && node.callee?.type === 'Identifier' && node.callee.name === 'require'
        ? node.arguments?.[0] : undefined
    if (source?.type !== 'StringLiteral' || (source.value !== 'fs' && source.value !== 'node:fs')) continue
    if (node.type === 'ImportDeclaration') {
      if (node.importKind === 'type') continue
      for (const s of node.specifiers ?? []) {
        if (!s.local || s.importKind === 'type') continue
        const name = s.type === 'ImportSpecifier' ? property(s,s.imported) : 'default'
        if (name === 'default') modules.push(s.local)
        if (name === 'readFileSync') readers.push(s.local)
      }
    } else if (node.type === 'ImportExpression') {
      const result = parent(node)
      if (result?.type === 'AwaitExpression') modules.push(result)
    } else if (node.type === 'TSExternalModuleReference') {
      const binding = parent(node)
      if (!indirectRequire && binding?.type === 'TSImportEqualsDeclaration' &&
        binding.importKind !== 'type' && binding.id) modules.push(binding.id)
    } else if (!indirectRequire && node.arguments?.length === 1) {
      modules.push(node)
    }
  }

  const bound = new Set<string>()
  for (const node of modules) inspectBinding(node,false)
  for (const node of readers) inspectBinding(node,true)

  // Uncertainty belongs to this source and its aliases, not other imports in the file.
  function inspectBinding(source:Ast, reader:boolean) {
    let uncertain = false
    let possibleRead = reader
    const namespace = source.type === 'AwaitExpression' || parent(source)?.type === 'ImportNamespaceSpecifier'
    function bind(id:Ast|undefined, target:Ast[]) {
      if (id?.type !== 'Identifier' || !id.name || bound.has(id.name)) {
        uncertain = possibleRead = true
        return
      }
      bound.add(id.name)
      let scope = parent(id)
      while (scope && scope.type !== 'Program' && scope.type !== 'BlockStatement' &&
        scope.type !== 'ForStatement' && scope.type !== 'SwitchStatement') scope = parent(scope)
      for (const use of uses.get(id.name) ?? []) {
        if (use === id) continue
        if (scope?.type !== 'Program') {
          let ancestor = parent(use)
          while (ancestor && ancestor !== scope) ancestor = parent(ancestor)
          if (!ancestor) uncertain = true
        }
        target.push(use)
      }
    }
    function declaration(node:Ast) {
      const p = parent(node)
      if (p?.type !== 'VariableDeclarator' || p.init !== node) return
      if (parent(p)?.kind !== 'const' || node.type === 'OptionalCallExpression') uncertain = true
      return p.id
    }
    function destructure(pattern:Ast, fromNamespace=false) {
      for (const item of pattern.properties ?? []) {
        const key = property(item,item.key)
        if (!key || key === 'readFileSync') possibleRead = true
        if (!key) uncertain = true
        if (key === 'readFileSync' && typeof item.value === 'object') bind(item.value,readerUses)
        if (fromNamespace && key === 'default' && typeof item.value === 'object') {
          if (item.value.type === 'ObjectPattern') destructure(item.value)
          else bind(item.value,moduleUses)
        }
      }
    }
    const moduleUses:Ast[] = []
    const readerUses:Ast[] = []
    const id = source.type === 'Identifier' ? source : declaration(source)
    if (reader) bind(source,readerUses)
    else if (id?.type === 'ObjectPattern') destructure(id,namespace)
    else if (id) bind(id,moduleUses)
    else if (parent(source)?.type !== 'ExpressionStatement') moduleUses.push(source)
    const namespaceName = namespace ? id?.name : undefined
    for (const node of moduleUses) {
      const p = parent(node)
      const id = declaration(node)
      const fromNamespace = namespace && (node === source ||
        (node.type === 'Identifier' && node.name === namespaceName))
      if (id?.type === 'ObjectPattern') { destructure(id,fromNamespace); continue }
      if (!p || !member(p) || p.object !== node) {
        uncertain = possibleRead = true
        continue
      }
      const name = property(p,p.property)
      if (fromNamespace && name === 'default') {
        if (p.computed || p.type === 'OptionalMemberExpression') uncertain = true
        moduleUses.push(p)
        continue
      }
      if (!name || name === 'readFileSync') possibleRead = true
      if (!name) uncertain = true
      if (name !== 'readFileSync') continue
      if (p.computed || p.type === 'OptionalMemberExpression' || node.type === 'OptionalCallExpression')
        uncertain = true
      const binding = declaration(p)
      if (binding) bind(binding,readerUses)
      else readerUses.push(p)
    }
    const calls = new Set<Ast>()
    for (const node of readerUses) {
      const p = parent(node)
      if (!p || !call(p) || p.callee !== node) uncertain = true
      else calls.add(p)
    }
    if (uncertain) {
      if (possibleRead) visit(undefined,false,true)
      return
    }
    for (const node of calls) {
      const literal = node.arguments?.[0]
      visit(stringLiteral(literal),nodes.get(node)!.conditional,true)
    }
  }
}
