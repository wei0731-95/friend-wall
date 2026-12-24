'use client';
import { useEffect, useRef, type ReactNode } from 'react';

export type Act = (method: string, route: string, body?: unknown) => Promise<void>;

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

export const Person = ({ name, slot }: { name: string; slot: number }) => <span className={`person p${slot > 8 ? 0 : slot}`}>{name}</span>;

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
