'use client';
import { useEffect, useRef, type ReactNode } from 'react';

export type Act = (method: string, route: string, body?: unknown) => Promise<void>;
/** 每個人固定的顏色編號 */
export type Slot = (id: number | null) => number;

export function ago(iso: string, now: number): string {
  const minutes = Math.floor((now - Date.parse(iso)) / 60_000);
  if (minutes < 1) return '剛剛';
  if (minutes < 60) return `${minutes} 分鐘前`;
  if (minutes < 60 * 24) return `${Math.floor(minutes / 60)} 小時前`;
  return `${Math.floor(minutes / 1440)} 天前`;
}
export function until(iso: string, now: number): string {
  const minutes = Math.max(1, Math.ceil((Date.parse(iso) - now) / 60_000));
  return minutes < 60 ? `${minutes} 分鐘後` : `${Math.round(minutes / 60)} 小時後`;
}
export function lasting(iso: string, now: number): string {
  const hours = Math.round((now - Date.parse(iso)) / 3_600_000);
  if (hours < 1) return `${Math.max(1, Math.round((now - Date.parse(iso)) / 60_000))} 分鐘`;
  return hours < 48 ? `${hours} 小時` : `${Math.round(hours / 24)} 天`;
}

export const tint = (slot: number) => `p${slot > 8 ? 0 : slot}`;
/** 站牌一樣的圓圈加名字，不只靠顏色分辨 */
export const Person = ({ name, slot }: { name: string; slot: number }) => (
  <span className={`person ${tint(slot)}`}><i aria-hidden="true">{[...name][0]?.toUpperCase()}</i>{name}</span>
);

/** 路線圖的記號：支線併回主線。登入、連接、還沒有專案時用。 */
export const Emblem = () => (
  <svg className="emblem" viewBox="0 0 320 96" role="img" aria-label="兩條支線併回主線的路線圖">
    <path className="rail" d="M8 72H312" />
    <path className="p1" d="M48 72C72 72 70 26 98 26H168C196 26 194 72 218 72" />
    <path className="p2" d="M132 72C152 72 152 50 172 50H226C246 50 246 72 266 72" />
    <circle className="p1" cx="112" cy="26" r="6" /><circle className="p1" cx="152" cy="26" r="6" />
    <circle className="p2" cx="200" cy="50" r="6" />
    <circle cx="48" cy="72" r="7" /><circle cx="218" cy="72" r="7" /><circle cx="266" cy="72" r="7" />
  </svg>
);

const MOVES = { todo: '待辦', doing: '進行中', done: '完成', archived: '移除' };
export function Move({ id, title, status, act }: { id: number; title: string; status: keyof typeof MOVES; act: Act }) {
  return (
    <select className="move" aria-label={`移動「${title}」`} value="" onChange={(e) => act('PATCH', `tasks/${id}`, { status: e.target.value })}>
      <option value="" disabled hidden>移動</option>
      {Object.entries(MOVES).filter(([s]) => s !== status).map(([s, n]) => <option key={s} value={s}>{n}</option>)}
    </select>
  );
}

export function Modal({ open, title, onClose, children }: { open: boolean; title: string; onClose: () => void; children: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    if (open && !ref.current?.open) ref.current?.showModal();
    if (!open && ref.current?.open) ref.current.close();
  }, [open]);
  return (
    <dialog ref={ref} onClose={onClose} onClick={(e) => e.target === e.currentTarget && onClose()} aria-label={title}>
      <div className="modal">
        <div className="line"><h2>{title}</h2><button type="button" className="quiet" onClick={onClose}>關閉</button></div>
        {children}
      </div>
    </dialog>
  );
}
