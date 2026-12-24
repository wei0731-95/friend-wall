// 登記的最小單位，網頁和電腦上的小程式共用同一套比對規則。
//   *        整個檔案（新增、刪除、看不懂的檔案）
//   S:name   函式或方法
//   C:name   class 本身（欄位、繼承），不含方法；Rust 是 impl、trait
//   V:name   最上層的變數、型別
//   L        只能用行號表示的區段，行號以主線版本為準
export type Unit = {
  file: string;
  unit: string;
  start?: number | null;
  end?: number | null;
  /** 改完後內容的雜湊，用來判斷是否已併回主線。不含程式碼。 */
  hash?: string | null;
  /** L 專用：改完後的行數 */
  lines?: number | null;
  /** 函式的名稱、參數或回傳也變了，不只是裡面的做法 */
  sig?: boolean;
};

// Git 合併時，緊鄰的修改也會衝突，所以行號前後各多算一行。
const PADDING = 1;

export function overlaps(a: Unit, b: Unit): boolean {
  if (a.file !== b.file) return false;
  if (a.unit === '*' || b.unit === '*') return true;
  if (a.unit === 'L' && b.unit === 'L') {
    return (a.start ?? 0) <= (b.end ?? 0) + PADDING && (b.start ?? 0) <= (a.end ?? 0) + PADDING;
  }
  return a.unit === b.unit;
}

export function unitLabel(u: Pick<Unit, 'unit' | 'start' | 'end'>): string {
  if (u.unit === '*') return '整個檔案';
  if (u.unit === 'L') return u.start === u.end ? `第 ${u.start} 行` : `第 ${u.start}–${u.end} 行`;
  const name = u.unit.slice(2);
  if (u.unit.startsWith('S:')) return `${name}()`;
  if (u.unit.startsWith('C:')) return /^(impl|trait) /.test(name) ? name : `class ${name}`;
  return name;
}
