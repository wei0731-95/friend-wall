//! 比對規則的測試。整個流程（hooks、連線、併回主線）的測試在最上層的 tests/。
#![allow(non_snake_case)]
use crate::checks::find_checks;
use crate::diff::{Unit, changed_units, is_on_main, pending_units, planned_units};
use crate::edits::apply_patch;
use crate::major::{Change, major_items, plan_edit};
use crate::state::random_hex;
use crate::stuck::{command_label, looks_failed, same_command};
use serde_json::json;
use std::fs;
use std::path::PathBuf;

const JS: &str = "import a from 'a';

const LIMIT = 3;

export function login(user) {
  return user === 'a';
}

export const logout = async () => {
  return true;
};

export class Auth extends Base {
  retries = 1;
  check(token) {
    return token;
  }
  onFail = () => {
    this.retries++;
  };
}

app.listen(3000);
";

fn names(units: &[Unit]) -> Vec<String> {
    let mut list: Vec<String> = units.iter().map(|u| if u.unit == "L" { format!("L{}-{}", u.start.unwrap(), u.end.unwrap()) } else { u.unit.clone() }).collect();
    list.sort();
    list
}
/// 把 text 裡的 from 換成 to，看會列出哪些地方
fn change(file: &str, text: &str, from: &str, to: &str) -> Vec<String> {
    assert!(text.contains(from), "找不到 {from}");
    names(&changed_units(file, Some(text), Some(&text.replacen(from, to, 1))))
}
fn folder(files: &[(&str, &str)]) -> PathBuf {
    let root = std::env::temp_dir().join(format!("wall-test-{}", random_hex(6)));
    fs::create_dir_all(&root).unwrap();
    for (name, text) in files {
        fs::create_dir_all(root.join(name).parent().unwrap()).unwrap();
        fs::write(root.join(name), text).unwrap();
    }
    dunce::canonicalize(root).unwrap()
}

#[test]
fn JS只列出真的改到的函式方法變數() {
    let js = |from, to| change("a.js", JS, from, to);
    assert_eq!(js("'a';\n}", "'b';\n}"), ["S:login"]);
    assert_eq!(js("return true", "return false"), ["S:logout"]);
    assert_eq!(js("return token", "return !token"), ["S:Auth.check"]);
    assert_eq!(js("this.retries++", "this.retries--"), ["S:Auth.onFail"]);
    assert_eq!(js("retries = 1", "retries = 2"), ["C:Auth"]);
    assert_eq!(js("LIMIT = 3", "LIMIT = 4"), ["V:LIMIT"]);
    assert_eq!(js("3000", "4000"), ["L23-23"]);
}

#[test]
fn 加import空白和換行格式不算衝突() {
    let same = |next: String| assert_eq!(changed_units("a.js", Some(JS), Some(&next)), []);
    same(format!("import b from 'b';\n{JS}"));
    same(JS.replace('\n', "\r\n"));
    same(JS.replace("const LIMIT", "\n\nconst LIMIT"));
}

#[test]
fn 在函式旁邊加新函式不會誤判成改到鄰居() {
    assert_eq!(change("a.js", JS, "export const logout", "export function extra() {\n  return 1;\n}\n\nexport const logout"), ["S:extra"]);
}

#[test]
fn TypeScript和包一層的元件() {
    let tsx = "interface Props { a: string }\nexport const Card = memo((p: Props) => {\n  return <b>{p.a}</b>;\n});\nexport default function Page() {\n  return <Card a=\"1\" />;\n}\n";
    assert_eq!(change("a.tsx", tsx, "<b>{p.a}</b>", "<i>{p.a}</i>"), ["S:Card"]);
    assert_eq!(change("a.tsx", tsx, "a=\"1\"", "a=\"2\""), ["S:Page"]);
    assert_eq!(change("a.tsx", tsx, "a: string", "a: number"), ["V:Props"]);
}

#[test]
fn Python函式裝飾器方法() {
    let py = "import os\n\nLIMIT = 3\n\n@cache\ndef login(user):\n    return user\n\nclass Auth:\n    retries = 1\n\n    @property\n    def ok(self):\n        return True\n\n    async def check(self):\n        return 1\n\nif __name__ == \"__main__\":\n    login(1)\n";
    let py = |from, to| change("a.py", py, from, to);
    assert_eq!(py("return user", "return None"), ["S:login"]);
    assert_eq!(py("@cache", "@lru_cache"), ["S:login"]);
    assert_eq!(py("return True", "return False"), ["S:Auth.ok"]);
    assert_eq!(py("return 1", "return 2"), ["S:Auth.check"]);
    assert_eq!(py("retries = 1", "retries = 2"), ["C:Auth"]);
    assert_eq!(py("login(1)", "login(2)"), ["L20-20"]);
}

#[test]
fn 其他語言比行號新增刪除是整個檔案() {
    let css = "a {\n  color: red;\n}\n\nb {\n  color: blue;\n}\n";
    assert_eq!(change("a.css", css, "blue", "green"), ["L6-6"]);
    assert_eq!(names(&changed_units("a.css", None, Some(css))), ["*"]);
    assert_eq!(names(&changed_units("a.css", Some(css), None)), ["*"]);
}

#[test]
fn 行號換算成主線版本() {
    let base = "a\nb\nc\nd\ne\nf\ng\nh\n";
    let units = pending_units("a.txt", Some(base), Some(&base.replace('g', "G")), Some(&format!("x\ny\nz\n{base}")));
    assert_eq!(names(&units), ["L10-10"]);
}

#[test]
fn 別人在主線上的修改不會算成我的() {
    let work = JS.replace("user === 'a'", "user === 'b'");
    let main = JS.replace("return true", "return false");
    assert_eq!(names(&pending_units("a.js", Some(JS), Some(&work), Some(&main))), ["S:login"]);
    let squashed = main.replace("user === 'a'", "user === 'b'");
    assert_eq!(pending_units("a.js", Some(JS), Some(&work), Some(&squashed)), []);
    let claim = pending_units("a.js", Some(JS), Some(&work), Some(JS)).remove(0);
    let hash = claim.hash.unwrap();
    assert!(is_on_main("a.js", Some(&squashed), &claim.unit, &hash, None));
    assert!(!is_on_main("a.js", Some(&main), &claim.unit, &hash, None));
}

#[test]
fn 主線已有新版時只有改到同一處才提醒() {
    let main = JS.replace("user === 'a'", "user === 'c'");
    let plan = |from, to| names(&planned_units("a.js", Some(JS), Some(&JS.replace(from, to)), Some(JS), Some(&main)).stale);
    assert_eq!(plan("user === 'a'", "user === 'b'"), ["S:login"]);
    assert!(plan("return true", "return 0").is_empty());
}

#[test]
fn Codex的patch修改新增刪除改名() {
    let dir = folder(&[("a.js", &JS.replace('\n', "\r\n")), ("b.txt", "one\ntwo\n")]);
    let edits = apply_patch(
        &dir,
        "*** Begin Patch
*** Update File: a.js
@@ export function login(user) {
-  return user === 'a';
+  return user === 'b';
 }
@@
   check(token) {
-    return token;
+    return !token;
   }
*** Add File: new/c.txt
+hello
*** Update File: b.txt
*** Move to: d.txt
@@
 one
-two
+three
*** End Patch",
    );
    let after = |name: &str| edits.iter().find(|e| e.path == dir.join(name)).unwrap().after.clone();
    assert_eq!(after("a.js").unwrap(), JS.replace("user === 'a'", "user === 'b'").replace("return token", "return !token"));
    assert_eq!(after("new/c.txt").unwrap(), "hello\n");
    assert_eq!(after("b.txt"), None);
    assert_eq!(after("d.txt").unwrap(), "one\nthree\n");
}

const RS: &str = r#"use std::fmt;
mod store;

#[derive(Debug, Clone)]
pub struct Auth<T> {
    user: T,
}

const LIMIT: u32 = 3;

impl<T> Auth<T> {
    const RETRY: u8 = 1;

    /// 檢查權杖
    pub fn check(&self, token: &str) -> bool {
        token == "a"
    }

    #[inline]
    fn reset(&mut self) {}
}

impl<T> fmt::Display for Auth<T> {
    fn fmt(&self, f: &mut fmt::Formatter) -> fmt::Result {
        write!(f, "auth")
    }
}

pub trait Store {
    fn load(&self) -> u8;
    fn save(&self) { println!("save"); }
}

macro_rules! twice { ($e:expr) => { $e; $e }; }

pub async fn login(user: &str) -> bool {
    user == "amy"
}

#[cfg(test)]
mod tests {
    #[test]
    fn works() { assert!(true); }
}
"#;

#[test]
fn Rust函式impl_trait_struct巨集和模組裡的測試() {
    let rs = |from, to| change("a.rs", RS, from, to);
    assert_eq!(rs("user == \"amy\"", "user == \"ben\""), ["S:login"]);
    assert_eq!(rs("token == \"a\"", "token != \"a\""), ["S:Auth.check"]);
    assert_eq!(rs("#[inline]", "#[inline(always)]"), ["S:Auth.reset"]);
    assert_eq!(rs("\"auth\"", "\"Auth\""), ["S:<Auth as fmt::Display>.fmt"]);
    assert_eq!(rs("RETRY: u8 = 1", "RETRY: u8 = 2"), ["C:impl Auth"]);
    assert_eq!(rs("user: T,", "user: T,\n    age: u8,"), ["V:Auth"]);
    assert_eq!(rs("Debug, Clone", "Debug"), ["V:Auth"]);
    assert_eq!(rs("LIMIT: u32 = 3", "LIMIT: u32 = 4"), ["V:LIMIT"]);
    assert_eq!(rs("-> u8;", "-> u16;"), ["S:Store.load"]);
    assert_eq!(rs("\"save\"", "\"saved\""), ["S:Store.save"]);
    assert_eq!(rs("$e; $e", "$e; $e; $e"), ["S:twice!"]);
    assert_eq!(rs("assert!(true)", "assert!(1 == 1)"), ["S:tests.works"]);
    assert_eq!(rs("    #[inline]", "    fn extra(&self) {}\n\n    #[inline]"), ["S:Auth.extra"]);
    assert!(rs("use std::fmt;", "use std::fmt;\nuse std::io;\nmod other;").is_empty());
}

#[test]
fn Rust兩個人改同一個impl的不同方法() {
    let mine = RS.replace("token == \"a\"", "token == \"b\"");
    let main = RS.replace("fn reset(&mut self) {}", "fn reset(&mut self) { self.clear() }");
    assert_eq!(names(&pending_units("a.rs", Some(RS), Some(&mine), Some(&main))), ["S:Auth.check"]);
    let claim = changed_units("a.rs", Some(RS), Some(&mine)).remove(0);
    let landed = |main: &str| is_on_main("a.rs", Some(main), &claim.unit, claim.hash.as_deref().unwrap(), None);
    assert!(!landed(&main));
    assert!(landed(&main.replace("token == \"a\"", "token == \"b\"")));
}

#[test]
fn 位置的名稱() {
    let label = |unit: &str| Unit { unit: unit.into(), start: Some(3), end: Some(5), ..Default::default() }.label();
    assert_eq!(["*", "L", "S:login", "C:Auth", "C:impl Auth", "V:LIMIT"].map(label), ["整個檔案", "第 3–5 行", "login()", "class Auth", "impl Auth", "LIMIT"]);
}

fn texts(file: &str, before: Option<&str>, after: Option<&str>) -> Vec<String> {
    major_items(&[Change { file: file.into(), before: before.map(Into::into), after: after.map(Into::into) }]).into_iter().map(|i| i.text).collect()
}

#[test]
fn 增刪套件改版本不算() {
    let cargo = "[package]\nname = \"a\"\n\n[dependencies]\nserde = { version = \"1\", features = [\"derive\"] }\n\n[dev-dependencies]\ncriterion = \"0.5\"\n";
    let toml = |after: String| texts("Cargo.toml", Some(cargo), Some(&after));
    assert_eq!(toml(cargo.replace("serde =", "tokio = \"1\"\nserde =")), ["加入套件 tokio"]);
    assert_eq!(toml(format!("{cargo}\n[dependencies.axum]\nversion = \"0.8\"\n")), ["加入套件 axum"]);
    assert_eq!(toml(cargo.replace("criterion = \"0.5\"\n", "")), ["移除套件 criterion"]);
    assert!(toml(cargo.replace("version = \"1\"", "version = \"2\"")).is_empty());
    let json = r#"{"dependencies":{"a":"1"}}"#;
    assert_eq!(texts("web/package.json", Some(json), Some(r#"{"dependencies":{"a":"2"},"devDependencies":{"b":"1"}}"#)), ["加入套件 b"]);
    assert!(texts("package.json", Some(json), Some(r#"{"dependencies":"#)).is_empty()); // 改到一半
    assert_eq!(texts("requirements.txt", Some("flask==3\n# 註解\n"), Some("flask>=3\nrequests[socks]>=2\n")), ["加入套件 requests"]);
    let py = "[project]\nname = \"a\"\ndependencies = [\n  \"flask>=3\",\n]\n";
    assert_eq!(texts("pyproject.toml", Some(py), Some(&py.replace("  \"flask>=3\",", "  \"flask>=3\",\n  \"uvicorn[standard]\","))), ["加入套件 uvicorn"]);
    assert_eq!(texts("pyproject.toml", Some("[tool.poetry.dependencies]\npython = \"^3.12\"\n"), Some("[tool.poetry.dependencies]\npython = \"^3.13\"\nrich = \"*\"\n")), ["加入套件 rich"]);
}

#[test]
fn 資料庫環境權限一次刪很多檔案() {
    assert_eq!(texts("supabase/migrations/1.sql", None, Some("select 1;")), ["改資料庫結構 supabase/migrations/1.sql"]);
    assert!(texts("q/report.sql", Some("select 1;"), Some("select 2;")).is_empty());
    assert_eq!(texts("q/setup.sql", Some("select 1;"), Some("alter table a add b int;")), ["改資料庫結構 q/setup.sql"]);
    assert_eq!(texts(".github/workflows/ci.yml", Some("a"), Some("b")), ["改環境設定 .github/workflows/ci.yml"]);
    assert_eq!(texts("src/permissions.ts", Some("a"), Some("b")), ["改登入或權限 src/permissions.ts"]);
    for file in ["src/auth.js", "src/login.rs", "docs/env.md", "src/environment.ts"] {
        assert!(texts(file, Some("a"), Some("b")).is_empty(), "{file}");
    }
    let gone = |n: usize| major_items(&(0..n).map(|i| Change { file: format!("f{i}"), before: Some("x".into()), after: None }).collect::<Vec<_>>());
    assert!(gone(5).is_empty());
    assert!(gone(6).iter().all(|i| i.text == "一次刪除 6 個檔案") && gone(6).len() == 6);
}

#[test]
fn 內容的指紋只看改掉的行() {
    let env = |before: &str, after: &str| major_items(&[Change { file: ".env.example".into(), before: Some(before.into()), after: Some(after.into()) }]).remove(0).hash;
    assert_eq!(env("A=1\n", "A=1\nB=2\n"), env("A=1\nZ=9\n", "A=1\nB=2\nZ=9\n"));
    assert_ne!(env("A=1\n", "A=1\nB=2\n"), env("A=1\n", "A=1\nB=3\n"));
    let log = "\n## 決定紀錄\n\n- 2026-12-24 同意：加 zod。（amy 提出，ben 投票，協作牆 #3）\n";
    let plan = |after: String| plan_edit(&[Change { file: "PLAN.md".into(), before: Some("# 計劃\n".into()), after: Some(after) }]).map(|p| p.lines);
    assert_eq!(plan(format!("# 計劃\n{log}")), None);
    assert_eq!(plan(format!("# 新計劃\n{log}")).unwrap(), ["- # 計劃", "+ # 新計劃"]);
}

#[test]
fn 併回前要跑什麼() {
    let make = |files: &[(&str, &str)]| find_checks(&folder(files), None).into_iter().map(|c| format!("{}>{}", c.cwd, c.command)).collect::<Vec<_>>();
    assert_eq!(make(&[("Cargo.toml", "")]), [">cargo test"]);
    assert_eq!(make(&[("package.json", r#"{"scripts":{"test":"vitest","build":"vite build"}}"#), ("pnpm-lock.yaml", "")]), [">pnpm run test"]);
    assert_eq!(make(&[("package.json", r#"{"scripts":{"test":"echo \"Error: no test specified\" && exit 1","build":"vite build"}}"#)]), [">npm run build"]);
    assert_eq!(make(&[("server/Cargo.toml", ""), ("web/package.json", r#"{"scripts":{"build":"x"}}"#)]), ["server>cargo test", "web>npm run build"]);
    assert!(make(&[("requirements.txt", "pytest\n"), ("tests/test_a.py", "")])[0].ends_with(" -m pytest -q"));
    assert!(make(&[("requirements.txt", "flask\n"), ("tests/test_a.py", "")])[0].ends_with(" -m unittest discover -s tests -t ."));
    assert!(make(&[("README.md", ""), ("requirements.txt", "flask\n")]).is_empty());
}

#[test]
fn 認得同一個指令和接了tail的失敗() {
    assert_eq!(same_command("cd /a/b && cargo  test 2>&1 | tail -30"), "cargo test");
    assert_eq!(command_label("RUST_LOG=x cargo test auth::login -- --nocapture"), "cargo test auth::login -- --nocapture");
    assert_eq!(command_label("curl -H \"Authorization: Bearer abc\" https://x.test"), "curl -H");
    assert!(looks_failed("cargo test | tail", &json!("test result: FAILED. 3 passed; 1 failed;")));
    assert!(looks_failed("npx tsc", &json!({ "stdout": "a.ts(1,1): error TS2322: …", "stderr": "" })));
    assert!(!looks_failed("cargo test", &json!("test result: ok. 5 passed; 0 failed; 0 ignored")));
    assert!(!looks_failed("cat notes.txt", &json!("3 failed")));
}

#[test]
fn 分得出是改參數還是改做法() {
    let sig = |file: &str, a: &str, b: &str| changed_units(file, Some(a), Some(b)).into_iter().filter(|u| u.sig).map(|u| u.unit).collect::<Vec<_>>();
    assert_eq!(sig("a.rs", "pub fn f(a: u32) -> u32 {\n    a\n}\n", "pub fn f(a: u32) -> u32 {\n    a + 1\n}\n"), Vec::<String>::new());
    assert_eq!(sig("a.rs", "impl X {\n    fn f(&self) {}\n}\n", "impl X {\n    fn f(&self, b: u8) {}\n}\n"), ["S:X.f"]);
    assert_eq!(sig("a.ts", "export const f = (a: string) => a;\n", "export const f = (a: string, b = 1) => a;\n"), ["S:f"]);
    assert_eq!(sig("a.ts", "export const f = memo(function (a) {\n  return a;\n});\n", "export const f = memo(function (a) {\n  return 1;\n});\n"), Vec::<String>::new());
    assert_eq!(sig("a.js", "class A {\n  go(a) {\n    return a;\n  }\n}\n", "class A {\n  go(a, b) {\n    return a;\n  }\n}\n"), ["S:A.go"]);
    assert_eq!(sig("a.py", "@app.get('/')\ndef home(a):\n    return a\n", "@app.get('/')\ndef home(a, b):\n    return a\n"), ["S:home"]);
    assert_eq!(sig("a.py", "def f(a):\n    return a\n", "x = 1\n"), ["S:f"]); // 整個刪掉
    assert_eq!(sig("a.py", "x = 1\n", "def f(a):\n    return a\n"), Vec::<String>::new()); // 新加的，還沒有人用
}

#[test]
fn 看得出新寫的內容有沒有用到某個函式() {
    use crate::hook::uses;
    assert!(uses("let x = login (a);", "", "login"));
    assert!(!uses("let x = relogin(a);", "", "login"));
    assert!(!uses("login = 1", "", "login"));
    assert!(uses("let c = Cart::new(1);", "let c = Cart::new(1);", "Cart.new"));
    assert!(!uses("let c = User::new(1);", "let c = User::new(1);", "Cart.new"));
    assert!(uses("c.add(1)", "use shop::Cart;\nc.add(1)", "shop.Cart.add"));
}
