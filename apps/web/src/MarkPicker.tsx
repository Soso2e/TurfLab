// 予想印の選択。＋を押すと候補が上下に並び、ほかの部分は暗くなる。外側を押すと選ばずに閉じる。
import { useEffect, useRef, useState, type CSSProperties } from "react";
import { createPortal } from "react-dom";

export const MARK_OPTIONS = [
  { mark: "◎", label: "本命", tone: "m1" },
  { mark: "○", label: "対抗", tone: "m2" },
  { mark: "▲", label: "単穴", tone: "m3" },
  { mark: "△", label: "連下", tone: "m4" },
  { mark: "☆", label: "星", tone: "m5" },
  { mark: "", label: "印を消す", tone: "clear" },
] as const;
export const markTone = (mark: string) => MARK_OPTIONS.find((o) => o.mark && o.mark === mark)?.tone ?? "none";

const SIZE = 44;
const EDGE = 6;

/** ボタンの中心の高さと画面の高さから、画面内に収まる候補の位置を決める。 */
export function pickerLayout(centerY: number, viewportHeight: number, count: number = MARK_OPTIONS.length) {
  const gap = Math.min(SIZE + 6, (viewportHeight - EDGE * 2) / (count + 1));
  const top = centerY - SIZE / 2;
  const roomAbove = Math.max(0, Math.floor((top - EDGE) / gap));
  const roomBelow = Math.max(0, Math.floor((viewportHeight - EDGE - SIZE - top) / gap));
  let above = Math.min(Math.floor(count / 2), roomAbove);
  if (count - above > roomBelow) above = Math.min(count, count - roomBelow);
  const span = SIZE + gap * count;
  // 上下どちらにも余裕がない低い画面では、列ごと画面内へずらす
  const first = Math.max(EDGE, Math.min(top - above * gap, viewportHeight - EDGE - span));
  const center = first + above * gap;
  return {
    center,
    options: Array.from({ length: count }, (_, i) => first + (i < above ? i : i + 1) * gap),
  };
}

export function MarkPicker({ value, onChange, target, ariaLabel }: {
  value: string;
  onChange: (next: string) => void;
  /** 選択中に表示する馬名・騎手名 */
  target: string;
  ariaLabel: string;
}) {
  const trigger = useRef<HTMLButtonElement>(null);
  const current = useRef<HTMLButtonElement>(null);
  const [anchor, setAnchor] = useState<{ x: number; y: number; w: number; h: number } | null>(null);
  const open = anchor !== null;
  const close = () => {
    setAnchor(null);
    trigger.current?.focus({ preventScroll: true });
  };
  useEffect(() => {
    if (!open) return;
    current.current?.focus({ preventScroll: true });
    const dismiss = () => setAnchor(null);
    window.addEventListener("resize", dismiss);
    window.addEventListener("popstate", dismiss);
    return () => {
      window.removeEventListener("resize", dismiss);
      window.removeEventListener("popstate", dismiss);
    };
  }, [open]);
  const layout = anchor && pickerLayout(anchor.y, anchor.h);
  const right = anchor !== null && anchor.x > anchor.w / 2;
  const side: CSSProperties = !anchor ? {} : right
    ? { right: anchor.w - anchor.x - SIZE / 2 }
    : { left: anchor.x - SIZE / 2 };
  return (
    <>
      <button
        ref={trigger}
        type="button"
        className="mark-trigger"
        aria-label={`${ariaLabel}${value ? `（現在 ${value}）` : ""}`}
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={(e) => {
          const r = e.currentTarget.getBoundingClientRect();
          setAnchor({ x: r.left + r.width / 2, y: r.top + r.height / 2, w: document.documentElement.clientWidth, h: window.innerHeight });
        }}
      >
        <span className={`mark-dot tone-${markTone(value)}`}>{value || "＋"}</span>
      </button>
      {anchor && layout && createPortal(
        <div
          className={`mark-picker${right ? " is-right" : ""}`}
          role="dialog"
          aria-modal="true"
          aria-label={ariaLabel}
          onClick={(e) => { e.stopPropagation(); close(); }}
          onKeyDown={(e) => {
            e.stopPropagation();
            if (e.key === "Escape") close();
            if (e.key === "Tab" || e.key === "ArrowDown" || e.key === "ArrowUp") {
              e.preventDefault();
              const buttons = Array.from(e.currentTarget.querySelectorAll<HTMLButtonElement>("button"));
              const step = e.key === "ArrowUp" || (e.key === "Tab" && e.shiftKey) ? -1 : 1;
              const at = buttons.indexOf(document.activeElement as HTMLButtonElement);
              buttons[(at + step + buttons.length) % buttons.length]?.focus();
            }
          }}
        >
          {MARK_OPTIONS.map((o, i) => (
            <button
              key={o.tone}
              type="button"
              className="mark-option"
              aria-label={o.mark ? `${o.mark} ${o.label}` : o.label}
              aria-pressed={o.mark ? o.mark === value : undefined}
              style={{ ...side, top: layout.options[i], "--from": `${layout.center - layout.options[i]}px` } as CSSProperties}
              onClick={(e) => { e.stopPropagation(); onChange(o.mark); close(); }}
            >
              <span className={`mark-dot tone-${o.tone}`}>{o.mark || "消す"}</span>
              <span className="mark-name">{o.label}</span>
            </button>
          ))}
          <button ref={current} type="button" className="mark-option is-target" aria-label="選ばずに閉じる" style={{ ...side, top: layout.center }}>
            <span className="mark-dot">×</span>
            <span className="mark-name">{target}</span>
          </button>
        </div>,
        document.body,
      )}
    </>
  );
}
