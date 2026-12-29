// One list = one date and one visible group. Reordering never reschedules tasks.
// The handle captures the pointer; the rest of the chip remains available for scrolling, editing and checking.
import { useRef, useState, type PointerEvent } from "react";
import { GripVertical, ChevronUp, ChevronDown } from "lucide-react";
import type { Task } from "../../types";
import { TaskChip } from "./chips";
import type { Handlers } from "./types";

export function DayTaskList({ tasks, day, handlers, roomy = false }: {
  tasks: Task[]; day: string; handlers: Handlers; roomy?: boolean;
}) {
  const box = useRef<HTMLDivElement>(null);
  const gesture = useRef<{ id: string; pointer: number; x: number; y: number; moved: boolean } | null>(null);
  const suppressClick = useRef(false);
  const [over, setOver] = useState<string | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const [announcement, setAnnouncement] = useState("");
  const ids = tasks.map(t => t.id);
  const reorder = (source: string, dest: string) => {
    const from = ids.indexOf(source), to = ids.indexOf(dest);
    if (from < 0 || to < 0 || from === to) return;
    const next = ids.slice();
    next.splice(to, 0, ...next.splice(from, 1));
    handlers.onReorderTasks(day, next);
    setAnnouncement(`${tasks[from].title}: posizione ${to + 1} di ${ids.length}.`);
  };
  const cancel = () => { gesture.current = null; setOver(null); };
  const target = (event: PointerEvent) => {
    const row = document.elementFromPoint(event.clientX, event.clientY)?.closest<HTMLElement>("[data-reorder-row]");
    return row && box.current?.contains(row) ? row.dataset.reorderRow : undefined;
  };
  return tasks.length ? (
    <div ref={box} className="grid min-w-0 grid-cols-1 gap-1" aria-label="Ordine delle attività">
      {tasks.map((task, index) => (
        <div key={task.id} data-reorder-row={task.id}
          className={`min-w-0 rounded-[10px] bg-[var(--surface-soft)] ${over === task.id ? "ring-2 ring-[var(--accent)]" : ""}`}>
          <div className="flex items-center">
            <div className="min-w-0 flex-1"><TaskChip task={task} handlers={handlers} roomy={roomy} /></div>
            {tasks.length > 1 && <button type="button" className={`grid shrink-0 touch-none select-none place-items-center rounded-lg text-[var(--muted)] hover:text-[var(--text)] focus-visible:ring-2 cursor-grab active:cursor-grabbing ${roomy ? "size-11" : "min-h-7 min-w-7"}`}
              aria-label={`Riordina: ${task.title}`} title="Trascina per riordinare, oppure tocca per spostare su o giù" aria-expanded={open === task.id}
              onPointerDown={(e) => {
                if (!e.isPrimary || e.button !== 0) return;
                gesture.current = { id: task.id, pointer: e.pointerId, x: e.clientX, y: e.clientY, moved: false };
                suppressClick.current = false;
                e.currentTarget.setPointerCapture(e.pointerId);
                handlers.onPreviewHide();
              }}
              onPointerMove={(e) => {
                const g = gesture.current;
                if (!g || g.pointer !== e.pointerId || g.id !== task.id) return;
                if (!g.moved && Math.hypot(e.clientX - g.x, e.clientY - g.y) < 5) return;
                g.moved = true;
                setOpen(null);
                setOver(target(e) ?? null);
              }}
              onPointerUp={(e) => {
                const g = gesture.current;
                if (!g || g.pointer !== e.pointerId) return;
                suppressClick.current = g.moved;
                const to = target(e);
                if (g.moved && to) reorder(g.id, to);
                cancel();
              }}
              onPointerCancel={cancel} onLostPointerCapture={cancel}
              onContextMenu={e => e.preventDefault()}
              onClick={(e) => {
                e.stopPropagation();
                if (e.detail && suppressClick.current) { suppressClick.current = false; return; }
                setOpen(open === task.id ? null : task.id);
              }}
              onKeyDown={(e) => {
                if (e.key === "Escape") { cancel(); setOpen(null); return; }
                if (!["ArrowUp","ArrowDown"].includes(e.key)) return;
                e.preventDefault();
                const to = ids[index + (e.key === "ArrowUp" ? -1 : 1)];
                if (to) reorder(task.id,to);
              }}><GripVertical size={17} aria-hidden="true" /></button>}
          </div>
          {open === task.id && tasks.length > 1 && (
            <div className="flex flex-wrap justify-end gap-1 p-1 text-xs font-bold">
              {([-1, 1] as const).map(delta => {
                const label = delta < 0 ? "Sposta su" : "Sposta giù";
                const Arrow = delta < 0 ? ChevronUp : ChevronDown;
                return <button key={delta} type="button" disabled={!ids[index+delta]}
                  aria-label={`${label}: ${task.title}`} className="inline-flex min-h-9 items-center rounded-lg px-2 disabled:opacity-40"
                  onClick={() => reorder(task.id, ids[index+delta])}><Arrow size={16} aria-hidden="true" />{label}</button>;
              })}
            </div>
          )}
        </div>
      ))}
      <span className="sr-only" role="status">{announcement}</span>
    </div>
  ) : null;
}
