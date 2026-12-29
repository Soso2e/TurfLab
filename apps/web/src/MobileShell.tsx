// 競馬の画面の骨組み: 下部メニュー、下から出るシート、開いたときに中身を読み込む折りたたみ。
import { useEffect, useRef, useState, type ComponentType, type ReactNode } from "react";
import { createPortal } from "react-dom";

export interface NavItem {
  id: string;
  title: string;
  icon: ComponentType<{ size?: number; className?: string }>;
}

export function BottomNav({ items, activeId, onSelect }: {
  items: NavItem[];
  activeId: string;
  onSelect: (id: string) => void;
}) {
  return (
    <nav className="bottom-nav" aria-label="メインナビゲーション">
      {items.map(({ id, title, icon: Icon }) => (
        <button key={id} type="button" aria-current={id === activeId ? "page" : undefined} onClick={() => onSelect(id)}>
          <Icon size={22} />
          {title}
        </button>
      ))}
    </nav>
  );
}

export function BottomSheet({ title, onClose, children }: { title: ReactNode; onClose: () => void; children: ReactNode }) {
  const dialog = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const before = document.activeElement as HTMLElement | null;
    dialog.current?.focus({ preventScroll: true });
    return () => before?.focus?.({ preventScroll: true });
  }, []);
  return createPortal(
    <div className="sheet-layer">
      <div className="sheet-backdrop" onClick={onClose} />
      <div
        ref={dialog}
        className="sheet"
        role="dialog"
        aria-modal="true"
        aria-labelledby="sheet-title"
        tabIndex={-1}
        onKeyDown={(e) => {
          if (e.key === "Escape") onClose();
          if (e.key !== "Tab") return;
          const targets = Array.from(e.currentTarget.querySelectorAll<HTMLElement>("button:not(:disabled), a[href], summary, input, select, textarea"))
            .filter((el) => el.getClientRects().length > 0);
          const first = targets[0], last = targets.at(-1);
          if (!first || !last) return;
          const at = document.activeElement;
          if (e.shiftKey && (at === first || at === e.currentTarget)) { e.preventDefault(); last.focus(); }
          else if (!e.shiftKey && at === last) { e.preventDefault(); first.focus(); }
        }}
      >
        <div className="sheet-head">
          <h2 id="sheet-title">{title}</h2>
          <button type="button" onClick={onClose}>閉じる</button>
        </div>
        {children}
      </div>
    </div>,
    document.body,
  );
}

/** 一度開くまで中身を作らない。閉じても入力中の内容は残す。 */
export function Fold({ title, hint, defaultOpen = false, children }: {
  title: string;
  hint?: ReactNode;
  defaultOpen?: boolean;
  children: ReactNode | ((open: boolean) => ReactNode);
}) {
  const [open, setOpen] = useState(defaultOpen);
  const [seen, setSeen] = useState(defaultOpen);
  return (
    <details
      className="fold"
      open={open}
      onToggle={(e) => {
        if (e.target !== e.currentTarget) return;
        const next = e.currentTarget.open;
        setOpen(next);
        if (next) setSeen(true);
      }}
    >
      <summary>
        <span><strong>{title}</strong>{hint && <small>{hint}</small>}</span>
      </summary>
      {seen && <div className="fold-body">{typeof children === "function" ? children(open) : children}</div>}
    </details>
  );
}
