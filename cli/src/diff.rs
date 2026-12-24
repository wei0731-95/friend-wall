//! 比較修改前後，算出動到哪些地方。
use crate::parse::{Outline, outline};
use crate::state::sha256;
use serde::{Deserialize, Serialize};
use similar::{Algorithm, DiffOp, capture_diff_slices};

/// 登記的最小單位，規則跟網站的 web/lib/units.ts 一樣：
/// * 整個檔案、S: 函式、C: class 或 impl 本身、V: 變數和型別、L 用行號表示的區段（以主線版本為準）
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Default)]
pub struct Unit {
    pub file: String,
    pub unit: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub start: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub end: Option<usize>,
    /// 改完後內容的雜湊，用來判斷是否已併回主線。不含程式碼。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub hash: Option<String>,
    /// L 專用：改完後的行數
    #[serde(skip_serializing_if = "Option::is_none")]
    pub lines: Option<usize>,
    /// 函式的名稱、參數或回傳也變了（或整個刪掉），不只是裡面的做法
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub sig: bool,
}
impl Unit {
    pub fn label(&self) -> String {
        let name = self.unit.get(2..).unwrap_or_default();
        match self.unit.as_bytes()[0] {
            b'*' => "整個檔案".into(),
            b'L' if self.start == self.end => format!("第 {} 行", self.start.unwrap_or(0)),
            b'L' => format!("第 {}–{} 行", self.start.unwrap_or(0), self.end.unwrap_or(0)),
            b'S' => format!("{name}()"),
            b'C' if !name.starts_with("impl ") && !name.starts_with("trait ") => format!("class {name}"),
            _ => name.into(),
        }
    }
}

pub fn tidy(s: &str) -> String {
    if s.contains('\r') { s.replace("\r\n", "\n").replace('\r', "\n") } else { s.into() }
}
fn normal(s: &str) -> String {
    tidy(s).split('\n').map(str::trim_end).collect::<Vec<_>>().join("\n").trim().into()
}
fn hash(s: &str) -> String {
    sha256(normal(s))[..32].into()
}
const GONE: &str = "deleted";

/// 太大或不是文字的檔案，只能整個檔案一起登記。
fn opaque(s: &str) -> bool {
    s.len() > 1_000_000 || s.contains('\0')
}
/// 太短的區段（例如只有一個括號）到處都是，不能拿來判斷有沒有併回主線。
fn chunk_hash(lines: &[&str]) -> Option<String> {
    (lines.iter().flat_map(|l| l.chars()).filter(|c| !c.is_whitespace()).count() >= 12).then(|| hash(&lines.join("\n")))
}

/// 比較修改前後，列出動到哪些函式、變數或行。L 的行號以 before 為準。
pub fn changed_units(file: &str, before: Option<&str>, after: Option<&str>) -> Vec<Unit> {
    let (before, after) = (before.map(tidy), after.map(tidy));
    if before == after {
        return vec![];
    }
    let unit = |unit: &str, hash: Option<String>| Unit { file: file.into(), unit: unit.into(), hash, ..Default::default() };
    let (Some(old), Some(new)) = (&before, &after) else {
        return vec![unit("*", Some(after.as_deref().map_or(GONE.into(), hash)))];
    };
    if opaque(old) || opaque(new) {
        return vec![unit("*", Some(hash(new)))];
    }
    let (a, b) = (outline(file, old), outline(file, new));
    let mut units = vec![];
    for name in a.symbols.keys().chain(b.symbols.keys().filter(|k| !a.symbols.contains_key(*k))) {
        let (x, y) = (a.symbols.get(name), b.symbols.get(name));
        if x.map(|t| normal(t)) != y.map(|t| normal(t)) {
            let sig = a.heads.get(name).is_some_and(|old| b.heads.get(name) != Some(old));
            units.push(Unit { sig, ..unit(name, Some(y.map_or(GONE.into(), |t| hash(t)))) });
        }
    }
    units.extend(changed_lines(file, &a, &b));
    units
}

/// 相鄰的刪除和新增合成一段：(舊的從哪開始, 舊的幾行, 新的從哪開始, 新的幾行)
pub fn hunks<T: AsRef<str>>(a: &[T], b: &[T]) -> Vec<(usize, usize, usize, usize)> {
    let trim = |list: &[T]| list.iter().map(|l| l.as_ref().trim_end().to_string()).collect::<Vec<_>>();
    let mut out: Vec<(usize, usize, usize, usize)> = vec![];
    for op in capture_diff_slices(Algorithm::Myers, &trim(a), &trim(b)) {
        let (old, new) = (op.old_range(), op.new_range());
        if matches!(op, DiffOp::Equal { .. }) {
            continue;
        }
        match out.last_mut() {
            Some(h) if h.0 + h.1 == old.start && h.2 + h.3 == new.start => {
                h.1 += old.len();
                h.3 += new.len();
            }
            _ => out.push((old.start, old.len(), new.start, new.len())),
        }
    }
    out
}

fn changed_lines(file: &str, a: &Outline, b: &Outline) -> Vec<Unit> {
    let texts = |o: &Outline| o.rest.iter().map(|(_, t)| t.clone()).collect::<Vec<_>>();
    let (x, y) = (texts(a), texts(b));
    let mut units = vec![];
    for (from, removed, to, added) in hunks(&x, &y) {
        let (old, new) = (&a.rest[from..from + removed], &y[to..to + added]);
        if old.iter().map(|(_, t)| t).chain(new).all(|t| t.trim().is_empty()) {
            continue;
        }
        // 純新增沒有舊的行，用插入點前一行的位置代表。
        let start = old.first().or(from.checked_sub(1).and_then(|i| a.rest.get(i))).map_or(1, |l| l.0);
        let new: Vec<&str> = new.iter().map(|s| s.trim_end()).collect();
        units.push(Unit { file: file.into(), unit: "L".into(), start: Some(start), end: Some(old.last().map_or(start, |l| l.0)), lines: Some(added), hash: chunk_hash(&new), sig: false });
    }
    units
}

/// 把一個版本的行號換算成另一個版本的行號。
struct LineMap(Option<Vec<(usize, usize, usize)>>);
fn line_map(from: Option<&str>, to: Option<&str>) -> LineMap {
    let (Some(from), Some(to)) = (from, to) else { return LineMap(None) };
    if from == to {
        return LineMap(None);
    }
    let (a, b): (Vec<&str>, Vec<&str>) = (from.split('\n').collect(), to.split('\n').collect());
    let same = capture_diff_slices(Algorithm::Myers, &a, &b).into_iter().filter(|op| matches!(op, DiffOp::Equal { .. }));
    LineMap(Some(same.map(|op| (op.old_range().start + 1, op.new_range().start + 1, op.old_range().len())).collect()))
}
impl LineMap {
    fn at(&self, n: usize) -> usize {
        let Some(blocks) = &self.0 else { return n };
        let mut last = 1;
        for &(x, y, size) in blocks {
            if n < x {
                return last.min(y);
            }
            if n < x + size {
                return y + n - x;
            }
            last = y + size;
        }
        last
    }
    fn shift(&self, u: &Unit) -> Unit {
        let mut u = u.clone();
        if let (Some(a), Some(b)) = (u.start, u.end) {
            u.start = Some(self.at(a));
            u.end = Some(self.at(a).max(self.at(b)));
        }
        u
    }
}

fn near(a: &Unit, b: &Unit) -> bool {
    a.start <= b.end.map(|n| n + 1) && b.start <= a.end.map(|n| n + 1)
}

/// 我改過、而且主線上還沒有的部分。行號以主線為準。
pub fn pending_units(file: &str, base: Option<&str>, work: Option<&str>, main: Option<&str>) -> Vec<Unit> {
    let own = changed_units(file, base, work);
    if own.is_empty() || base == main {
        return own;
    }
    let mut left = changed_units(file, main, work);
    if own.iter().chain(&left).any(|u| u.unit == "*") {
        return left;
    }
    let map = line_map(base.map(tidy).as_deref(), main.map(tidy).as_deref());
    let mapped: Vec<Unit> = own.iter().map(|u| map.shift(u)).collect();
    left.retain(|u| mapped.iter().any(|m| m.unit == u.unit && (u.unit != "L" || near(m, u))));
    left
}

pub struct Planned {
    pub units: Vec<Unit>,
    pub stale: Vec<Unit>,
}
/// 準備寫入的修改會動到哪裡，以及那裡在主線上是不是已經有更新的版本。
pub fn planned_units(file: &str, disk: Option<&str>, next: Option<&str>, base: Option<&str>, main: Option<&str>) -> Planned {
    let units = changed_units(file, disk, next);
    let on_main = line_map(disk, main);
    let moved: Vec<Unit> = units.iter().map(|u| on_main.shift(u)).collect();
    if base == main || units.is_empty() {
        return Planned { units: moved, stale: vec![] };
    }
    let news = changed_units(file, base, main);
    // 主線的新內容如果已經在我的檔案裡，就不算舊。
    let missing = changed_units(file, main, disk);
    let from_base = line_map(base, main);
    let hit = |at: &Unit, list: &[Unit], map: &LineMap| list.iter().any(|n| n.unit == "*" || at.unit == "*" || n.unit == at.unit && (at.unit != "L" || near(&map.shift(n), at)));
    let stale = moved.iter().filter(|u| hit(u, &news, &from_base) && hit(u, &missing, &LineMap(None))).cloned().collect();
    Planned { units: moved, stale }
}

/// 主線上的這個檔案，是否已經包含某個登記改完後的內容。
pub fn is_on_main(file: &str, main: Option<&str>, unit: &str, want: &str, lines: Option<usize>) -> bool {
    let Some(main) = main.map(tidy) else { return want == GONE };
    if unit == "*" {
        return hash(&main) == want;
    }
    let Outline { symbols, rest, .. } = outline(file, &main);
    if unit != "L" {
        return symbols.get(unit).map_or(want == GONE, |t| hash(t) == want);
    }
    let size = lines.unwrap_or(0);
    size > 0 && rest.windows(size).any(|w| hash(&w.iter().map(|(_, t)| t.as_str()).collect::<Vec<_>>().join("\n")) == want)
}
