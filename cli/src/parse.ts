import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// 打包後語法檔放在程式旁邊；開發時直接用 node_modules 裡的。
const require = createRequire(import.meta.url);
const here = path.dirname(fileURLToPath(import.meta.url));
const bundled = path.join(here, 'tree-sitter.cjs');
const entry = existsSync(bundled) ? bundled : require.resolve('@vscode/tree-sitter-wasm');
const assets = path.dirname(entry);

type Node = {
  type: string; text: string; namedChildren: Node[]; startIndex: number; endIndex: number;
  startPosition: { row: number }; endPosition: { row: number; column: number };
  childForFieldName(name: string): Node | null;
};

export type Sym = { unit: string; text: string; start: number; end: number };
export type Outline = {
  symbols: Map<string, string>;
  /** 不屬於任何函式、class、變數的行（行號從 1 開始），不含 import */
  rest: { line: number; text: string }[];
};

const GRAMMARS: Record<string, string> = {
  js: 'javascript', jsx: 'javascript', mjs: 'javascript', cjs: 'javascript',
  ts: 'typescript', mts: 'typescript', cts: 'typescript', tsx: 'tsx', py: 'python', pyi: 'python', rs: 'rust',
};

let ready: Promise<any> | undefined;
const parsers = new Map<string, Promise<any>>();

async function parserFor(grammar: string): Promise<any> {
  const lib = require(entry);
  ready ??= lib.Parser.init({ locateFile: (name: string) => path.join(assets, name) });
  await ready;
  if (!parsers.has(grammar)) {
    parsers.set(
      grammar,
      lib.Language.load(path.join(assets, `tree-sitter-${grammar}.wasm`)).then((language: unknown) => {
        const parser = new lib.Parser();
        parser.setLanguage(language);
        return parser;
      }),
    );
  }
  return parsers.get(grammar);
}

/** 找出檔案裡的函式、方法、class 和最上層變數。看不懂的語言就全部當成一般的行。 */
export async function outline(file: string, text: string): Promise<Outline> {
  const lines = text.split('\n');
  const grammar = GRAMMARS[path.extname(file).slice(1).toLowerCase()];
  const symbols = new Map<string, string>();
  const covered = new Set<number>();
  if (grammar) {
    const tree = (await parserFor(grammar)).parse(text);
    const found: Sym[] = [];
    const imports: Node[] = [];
    ({ python: walkPython, rust: walkRust }[grammar] ?? walkScript)(tree.rootNode, '', found, imports);
    for (const s of found) {
      symbols.set(s.unit, symbols.has(s.unit) ? `${symbols.get(s.unit)}\n${s.text}` : s.text);
      for (let n = s.start; n <= s.end; n++) covered.add(n);
    }
    for (const n of imports) for (let l = n.startPosition.row; l <= n.endPosition.row; l++) covered.add(l + 1);
    tree.delete();
  }
  return { symbols, rest: lines.map((t, i) => ({ line: i + 1, text: t })).filter((l) => !covered.has(l.line)) };
}

const sym = (unit: string, node: Node, text = node.text): Sym => ({
  unit, text, start: node.startPosition.row + 1,
  end: node.endPosition.row + (node.endPosition.column === 0 && node.endPosition.row > node.startPosition.row ? 0 : 1),
});

const FUNCTIONS = new Set(['function_declaration', 'generator_function_declaration', 'function_expression', 'arrow_function', 'generator_function', 'function_signature']);
const CLASSES = new Set(['class_declaration', 'abstract_class_declaration', 'class', 'class_definition']);
const TYPES = new Set(['interface_declaration', 'type_alias_declaration', 'enum_declaration']);

/** memo(() => …)、forwardRef(function …) 這類包一層的也算函式。 */
function isFunction(value: Node | null): boolean {
  if (!value) return false;
  if (FUNCTIONS.has(value.type)) return true;
  return value.type === 'call_expression' && (value.childForFieldName('arguments')?.namedChildren ?? []).some((a) => FUNCTIONS.has(a.type));
}

function walkScript(parent: Node, prefix: string, out: Sym[], imports: Node[]) {
  for (const node of parent.namedChildren) {
    if (node.type === 'import_statement') {
      imports.push(node);
      continue;
    }
    // export、declare 只是外殼，但登記範圍要包含它。
    let inner = node;
    let fallback = '';
    if (node.type === 'export_statement') {
      const target = node.childForFieldName('declaration') ?? node.childForFieldName('value');
      if (!target) continue;
      inner = target;
      fallback = 'default';
    } else if (node.type === 'ambient_declaration' && node.namedChildren[0]) inner = node.namedChildren[0];
    else if (node.type === 'expression_statement' && node.namedChildren[0]) inner = node.namedChildren[0];

    const name = inner.childForFieldName('name')?.text || fallback;
    if (FUNCTIONS.has(inner.type) && name) out.push(sym(`S:${prefix}${name}`, node));
    else if (CLASSES.has(inner.type) && name) classSymbols(node, inner, `${prefix}${name}`, out);
    else if (TYPES.has(inner.type)) out.push(sym(`V:${prefix}${name}`, node));
    else if (inner.type === 'internal_module' || inner.type === 'module') {
      const body = inner.childForFieldName('body');
      if (body) walkScript(body, `${prefix}${name}.`, out, imports);
    } else if (inner.type === 'lexical_declaration' || inner.type === 'variable_declaration') {
      const all = inner.namedChildren.filter((d) => d.type === 'variable_declarator');
      for (const d of all) {
        const label = d.childForFieldName('name')?.text.replace(/\s+/g, ' ').slice(0, 80) ?? '';
        const kind = isFunction(d.childForFieldName('value')) ? 'S' : 'V';
        out.push(sym(`${kind}:${prefix}${label}`, all.length === 1 ? node : d));
      }
    } else if (inner.type === 'assignment_expression') {
      const left = inner.childForFieldName('left')?.text ?? '';
      if (left.length <= 80 && !left.includes('\n')) out.push(sym(`${isFunction(inner.childForFieldName('right')) ? 'S' : 'V'}:${left}`, node));
    } else if (fallback) out.push(sym(`V:${prefix}default`, node));
  }
}

/** 方法各自一個單位；剩下的欄位和宣告是 class 本身。 */
function classSymbols(outer: Node, cls: Node, name: string, out: Sym[]) {
  let own = outer.text;
  for (const m of cls.childForFieldName('body')?.namedChildren ?? []) {
    const target = m.type === 'decorated_definition' ? m.childForFieldName('definition') ?? m : m;
    const isMethod = ['method_definition', 'function_definition', 'method_signature', 'abstract_method_signature'].includes(target.type)
      || (['public_field_definition', 'field_definition'].includes(target.type) && isFunction(target.childForFieldName('value')));
    if (!isMethod) continue;
    const label = (target.childForFieldName('name') ?? target.childForFieldName('property'))?.text;
    if (!label) continue;
    out.push(sym(`S:${name}.${label}`, m));
    own = own.replace(m.text, '');
  }
  out.push(sym(`C:${name}`, outer, own.replace(/\n\s*\n+/g, '\n')));
}

function walkPython(parent: Node, prefix: string, out: Sym[], imports: Node[]) {
  for (const node of parent.namedChildren) {
    if (['import_statement', 'import_from_statement', 'future_import_statement'].includes(node.type)) {
      imports.push(node);
      continue;
    }
    const inner = node.type === 'decorated_definition' ? node.childForFieldName('definition') ?? node : node;
    const name = inner.childForFieldName('name')?.text;
    if (inner.type === 'function_definition' && name) out.push(sym(`S:${prefix}${name}`, node));
    else if (inner.type === 'class_definition' && name) classSymbols(node, inner, `${prefix}${name}`, out);
    else if (node.type === 'expression_statement' && node.namedChildren[0]?.type === 'assignment') {
      const left = node.namedChildren[0].childForFieldName('left')?.text ?? '';
      if (left && left.length <= 80) out.push(sym(`V:${left}`, node));
    }
  }
}

const RUST_TYPES = new Set(['struct_item', 'enum_item', 'union_item', 'const_item', 'static_item', 'type_item']);
const bare = (type: string | undefined) => (type ?? '').replace(/<[^]*>/g, '').replace(/\s+/g, ' ').trim().slice(0, 80);

function walkRust(parent: Node, prefix: string, out: Sym[], imports: Node[]) {
  let attributes: Node[] = [];
  for (const node of parent.namedChildren) {
    // #[test]、#[derive] 寫在前一行，算在它修飾的東西上。
    if (node.type === 'attribute_item') {
      attributes.push(node);
      continue;
    }
    if (node.type.endsWith('_comment')) continue;
    const lead = attributes;
    attributes = [];
    const add = (unit: string, text = node.text) => {
      const s = sym(unit, node, [...lead.map((a) => a.text), text].join('\n'));
      out.push({ ...s, start: lead[0] ? lead[0].startPosition.row + 1 : s.start });
    };
    const name = node.childForFieldName('name')?.text;
    const body = node.childForFieldName('body');
    if (node.type === 'use_declaration' || node.type === 'extern_crate_declaration' || (node.type === 'mod_item' && !body)) imports.push(...lead, node);
    else if (node.type === 'function_item' || node.type === 'function_signature_item') add(`S:${prefix}${name}`);
    else if (node.type === 'macro_definition') add(`S:${prefix}${name}!`);
    else if (RUST_TYPES.has(node.type)) add(`V:${prefix}${name}`);
    else if (node.type === 'mod_item' && body) walkRust(body, `${prefix}${name}.`, out, imports);
    else if (node.type === 'foreign_mod_item' && body) walkRust(body, prefix, out, imports);
    else if ((node.type === 'impl_item' || node.type === 'trait_item') && body) {
      const type = bare(node.childForFieldName('type')?.text);
      const trait = bare(node.childForFieldName('trait')?.text);
      const owner = node.type === 'trait_item' ? `${prefix}${name}` : trait ? `${prefix}<${type} as ${trait}>` : `${prefix}${type}`;
      const inside: Sym[] = [];
      walkRust(body, `${owner}.`, inside, []);
      const methods = inside.filter((m) => m.unit.startsWith('S:'));
      out.push(...methods);
      const first = node.startPosition.row + 1;
      const own = node.text.split('\n').filter((_, i) => !methods.some((m) => m.start <= first + i && first + i <= m.end)).join('\n');
      add(`C:${node.type === 'trait_item' ? 'trait' : 'impl'} ${owner}`, own.replace(/\n\s*\n+/g, '\n'));
    }
  }
}
