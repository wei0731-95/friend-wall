//! 找出檔案裡有哪些函式、方法、class 和最上層變數。
use indexmap::IndexMap;
use std::collections::{HashMap, HashSet};
use tree_sitter::{Language, Node, Parser};

struct Sym {
    unit: String,
    text: String,
    start: usize,
    end: usize,
    head: String,
}
pub struct Outline {
    pub symbols: IndexMap<String, String>,
    /// 函式本體之前的部分：名稱、參數、回傳型別
    pub heads: HashMap<String, String>,
    /// 不屬於任何函式、class、變數的行（行號從 1 開始），不含 import
    pub rest: Vec<(usize, String)>,
}

fn grammar(file: &str) -> Option<(&'static str, Language)> {
    Some(match file.rsplit_once('.')?.1.to_ascii_lowercase().as_str() {
        "js" | "jsx" | "mjs" | "cjs" => ("script", tree_sitter_javascript::LANGUAGE.into()),
        "ts" | "mts" | "cts" => ("script", tree_sitter_typescript::LANGUAGE_TYPESCRIPT.into()),
        "tsx" => ("script", tree_sitter_typescript::LANGUAGE_TSX.into()),
        "py" | "pyi" => ("python", tree_sitter_python::LANGUAGE.into()),
        "rs" => ("rust", tree_sitter_rust::LANGUAGE.into()),
        _ => return None,
    })
}

/// 看不懂的語言就全部當成一般的行。
pub fn outline(file: &str, text: &str) -> Outline {
    let mut symbols: IndexMap<String, String> = IndexMap::new();
    let mut heads: HashMap<String, String> = HashMap::new();
    let mut covered = HashSet::new();
    let tree = grammar(file).and_then(|(kind, language)| {
        let mut parser = Parser::new();
        parser.set_language(&language).ok()?;
        Some((kind, parser.parse(text, None)?))
    });
    if let Some((kind, tree)) = &tree {
        let mut w = Walk { src: text, out: vec![], imports: vec![] };
        match *kind {
            "python" => w.python(tree.root_node(), ""),
            "rust" => w.rust(tree.root_node(), ""),
            _ => w.script(tree.root_node(), ""),
        }
        for s in w.out {
            covered.extend(s.start..=s.end);
            if !s.head.is_empty() {
                *heads.entry(s.unit.clone()).or_default() += &s.head;
            }
            symbols.entry(s.unit).and_modify(|t| *t = format!("{t}\n{}", s.text)).or_insert(s.text);
        }
        for (from, to) in w.imports {
            covered.extend(from..=to);
        }
    }
    let rest = text.split('\n').enumerate().map(|(i, t)| (i + 1, t.to_string())).filter(|(n, _)| !covered.contains(n)).collect();
    Outline { symbols, heads, rest }
}

const FUNCTIONS: [&str; 6] = ["function_declaration", "generator_function_declaration", "function_expression", "arrow_function", "generator_function", "function_signature"];
const CLASSES: [&str; 4] = ["class_declaration", "abstract_class_declaration", "class", "class_definition"];
const TYPES: [&str; 3] = ["interface_declaration", "type_alias_declaration", "enum_declaration"];
const METHODS: [&str; 4] = ["method_definition", "function_definition", "method_signature", "abstract_method_signature"];
const RUST_TYPES: [&str; 6] = ["struct_item", "enum_item", "union_item", "const_item", "static_item", "type_item"];

fn kids<'t>(node: Node<'t>) -> Vec<Node<'t>> {
    node.named_children(&mut node.walk()).collect()
}
fn field<'t>(node: Node<'t>, name: &str) -> Option<Node<'t>> {
    node.child_by_field_name(name)
}
fn cut(text: &str) -> String {
    text.split_whitespace().collect::<Vec<_>>().join(" ").chars().take(80).collect()
}
/// 去掉連續的空行
fn squeeze(text: &str) -> String {
    let mut out: Vec<&str> = vec![];
    for line in text.split('\n') {
        if line.trim().is_empty() && !out.is_empty() {
            continue;
        }
        out.push(line);
    }
    out.join("\n")
}
/// 型別名稱，不含 <T>
fn bare(text: &str) -> String {
    match (text.find('<'), text.rfind('>')) {
        (Some(a), Some(b)) if a < b => cut(&format!("{}{}", &text[..a], &text[b + 1..])),
        _ => cut(text),
    }
}

/// memo(() => …)、forwardRef(function …) 這類包一層的也算函式。
fn is_function(value: Option<Node>) -> bool {
    value.is_some_and(|v| {
        FUNCTIONS.contains(&v.kind()) || v.kind() == "call_expression" && field(v, "arguments").is_some_and(|a| kids(a).iter().any(|a| FUNCTIONS.contains(&a.kind())))
    })
}

struct Walk<'s> {
    src: &'s str,
    out: Vec<Sym>,
    imports: Vec<(usize, usize)>,
}
impl<'s> Walk<'s> {
    fn text(&self, node: Node) -> &'s str {
        node.utf8_text(self.src.as_bytes()).unwrap_or_default()
    }
    fn name(&self, node: Node, name: &str) -> String {
        field(node, name).map(|n| self.text(n).to_string()).unwrap_or_default()
    }
    fn span(node: Node) -> (usize, usize) {
        let (a, b) = (node.start_position(), node.end_position());
        (a.row + 1, if b.column == 0 && b.row > a.row { b.row } else { b.row + 1 })
    }
    fn add(&mut self, unit: String, node: Node) {
        self.add_text(unit, node, self.text(node).into());
    }
    fn add_text(&mut self, unit: String, node: Node, text: String) {
        let (start, end) = Self::span(node);
        let head = if unit.starts_with("S:") { self.head(node) } else { String::new() };
        self.out.push(Sym { unit, text, start, end, head });
    }
    /// 找不到本體的（例如巨集）就是空的，不猜。
    fn head(&self, node: Node) -> String {
        let mut at = node;
        loop {
            if let Some(body) = field(at, "body") {
                return self.src[node.start_byte()..body.start_byte()].split_whitespace().collect::<Vec<_>>().join(" ");
            }
            let inner = ["declaration", "definition", "value", "right"].iter().find_map(|f| field(at, f));
            let inner = inner.or_else(|| kids(field(at, "arguments").unwrap_or(at)).into_iter().find(|k| FUNCTIONS.contains(&k.kind()) || matches!(k.kind(), "variable_declarator" | "assignment_expression")));
            let Some(inner) = inner else { return String::new() };
            at = inner;
        }
    }
    fn import(&mut self, node: Node) {
        self.imports.push((node.start_position().row + 1, node.end_position().row + 1));
    }

    fn script(&mut self, parent: Node, prefix: &str) {
        for node in kids(parent) {
            if node.kind() == "import_statement" {
                self.import(node);
                continue;
            }
            // export、declare 只是外殼，但登記範圍要包含它。
            let mut inner = node;
            let mut fallback = "";
            if node.kind() == "export_statement" {
                let Some(target) = field(node, "declaration").or(field(node, "value")) else { continue };
                inner = target;
                fallback = "default";
            } else if matches!(node.kind(), "ambient_declaration" | "expression_statement") {
                inner = node.named_child(0).unwrap_or(node);
            }
            let mut name = self.name(inner, "name");
            if name.is_empty() {
                name = fallback.into();
            }
            let kind = inner.kind();
            if FUNCTIONS.contains(&kind) && !name.is_empty() {
                self.add(format!("S:{prefix}{name}"), node);
            } else if CLASSES.contains(&kind) && !name.is_empty() {
                self.class(node, inner, &format!("{prefix}{name}"));
            } else if TYPES.contains(&kind) {
                self.add(format!("V:{prefix}{name}"), node);
            } else if matches!(kind, "internal_module" | "module") {
                if let Some(body) = field(inner, "body") {
                    self.script(body, &format!("{prefix}{name}."));
                }
            } else if matches!(kind, "lexical_declaration" | "variable_declaration") {
                let all: Vec<Node> = kids(inner).into_iter().filter(|d| d.kind() == "variable_declarator").collect();
                for d in &all {
                    let mark = if is_function(field(*d, "value")) { 'S' } else { 'V' };
                    self.add(format!("{mark}:{prefix}{}", cut(&self.name(*d, "name"))), if all.len() == 1 { node } else { *d });
                }
            } else if kind == "assignment_expression" {
                let left = self.name(inner, "left");
                if left.chars().count() <= 80 && !left.contains('\n') {
                    let mark = if is_function(field(inner, "right")) { 'S' } else { 'V' };
                    self.add(format!("{mark}:{left}"), node);
                }
            } else if !fallback.is_empty() {
                self.add(format!("V:{prefix}default"), node);
            }
        }
    }

    /// 方法各自一個單位；剩下的欄位和宣告是 class 本身。
    fn class(&mut self, outer: Node, class: Node, name: &str) {
        let mut own = self.text(outer).to_string();
        for m in field(class, "body").map(kids).unwrap_or_default() {
            let target = if m.kind() == "decorated_definition" { field(m, "definition").unwrap_or(m) } else { m };
            let method = METHODS.contains(&target.kind()) || matches!(target.kind(), "public_field_definition" | "field_definition") && is_function(field(target, "value"));
            let Some(label) = field(target, "name").or(field(target, "property")).filter(|_| method) else { continue };
            self.add(format!("S:{name}.{}", self.text(label)), m);
            own = own.replacen(self.text(m), "", 1);
        }
        self.add_text(format!("C:{name}"), outer, squeeze(&own));
    }

    fn python(&mut self, parent: Node, prefix: &str) {
        for node in kids(parent) {
            if matches!(node.kind(), "import_statement" | "import_from_statement" | "future_import_statement") {
                self.import(node);
                continue;
            }
            let inner = if node.kind() == "decorated_definition" { field(node, "definition").unwrap_or(node) } else { node };
            let name = self.name(inner, "name");
            if inner.kind() == "function_definition" && !name.is_empty() {
                self.add(format!("S:{prefix}{name}"), node);
            } else if inner.kind() == "class_definition" && !name.is_empty() {
                self.class(node, inner, &format!("{prefix}{name}"));
            } else if let Some(assign) = node.named_child(0).filter(|c| node.kind() == "expression_statement" && c.kind() == "assignment") {
                let left = self.name(assign, "left");
                if !left.is_empty() && left.chars().count() <= 80 {
                    self.add(format!("V:{left}"), node);
                }
            }
        }
    }

    fn rust(&mut self, parent: Node, prefix: &str) {
        let mut attributes: Vec<Node> = vec![];
        for node in kids(parent) {
            // #[test]、#[derive] 寫在前一行，算在它修飾的東西上。
            if node.kind() == "attribute_item" {
                attributes.push(node);
                continue;
            }
            if node.kind().ends_with("_comment") {
                continue;
            }
            let lead = std::mem::take(&mut attributes);
            let (name, body, kind) = (self.name(node, "name"), field(node, "body"), node.kind());
            if matches!(kind, "use_declaration" | "extern_crate_declaration") || kind == "mod_item" && body.is_none() {
                lead.iter().chain([&node]).for_each(|n| self.import(*n));
            } else if matches!(kind, "function_item" | "function_signature_item") {
                self.led(&lead, format!("S:{prefix}{name}"), node, self.text(node));
            } else if kind == "macro_definition" {
                self.led(&lead, format!("S:{prefix}{name}!"), node, self.text(node));
            } else if RUST_TYPES.contains(&kind) {
                self.led(&lead, format!("V:{prefix}{name}"), node, self.text(node));
            } else if let Some(body) = body {
                match kind {
                    "mod_item" => self.rust(body, &format!("{prefix}{name}.")),
                    "foreign_mod_item" => self.rust(body, prefix),
                    "impl_item" | "trait_item" => {
                        let (type_name, trait_name) = (bare(&self.name(node, "type")), bare(&self.name(node, "trait")));
                        let owner = match (kind, trait_name.as_str()) {
                            ("trait_item", _) => format!("{prefix}{name}"),
                            (_, "") => format!("{prefix}{type_name}"),
                            (_, t) => format!("{prefix}<{type_name} as {t}>"),
                        };
                        let mut inside = Walk { src: self.src, out: vec![], imports: vec![] };
                        inside.rust(body, &format!("{owner}."));
                        inside.out.retain(|m| m.unit.starts_with("S:"));
                        let first = node.start_position().row + 1;
                        let own: Vec<&str> = self.text(node).split('\n').enumerate().filter(|(i, _)| !inside.out.iter().any(|m| (m.start..=m.end).contains(&(first + i)))).map(|(_, l)| l).collect();
                        self.out.extend(inside.out);
                        self.led(&lead, format!("C:{} {owner}", if kind == "trait_item" { "trait" } else { "impl" }), node, &squeeze(&own.join("\n")));
                    }
                    _ => {}
                }
            }
        }
    }
    /// 連同前面的 #[…] 一起算
    fn led(&mut self, lead: &[Node], unit: String, node: Node, text: &str) {
        let whole = lead.iter().map(|a| self.text(*a)).chain([text]).collect::<Vec<_>>().join("\n");
        self.add_text(unit, node, whole);
        if let (Some(first), Some(s)) = (lead.first(), self.out.last_mut()) {
            s.start = first.start_position().row + 1;
        }
    }
}
