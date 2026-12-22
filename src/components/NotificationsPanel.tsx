import { useState } from "react";
import { format, parseISO } from "date-fns";
import { it } from "date-fns/locale";
import { useShallow } from "zustand/react/shallow";
import type { AppNotification } from "../types";
import { useStudyStore } from "../store/useStudyStore";
import { writeUiState } from "../lib/uiState";
import { notificationJump } from "../lib/notificationJump";
import { NOTIFICATIONS_TEXT } from "../lib/labels/notifications";
import { isBoardEditNotification } from "../lib/groups";
import { Button, Drawer, EmptyState } from "./ui";
import { Icon } from "./Icon";
import { StandaloneReminders } from "./StandaloneReminders";

const KIND_ICON: Record<AppNotification["kind"], string> = {
  invite: "Mail",
  group: "Users",
  share: "Share2",
  system: "Info"
};

/** Logo dell'app per gli avvisi che arrivano da altri membri (annuncio della bacheca modificato). */
const APP_LOGO = `${import.meta.env.BASE_URL}icons/studyos.svg`;

export const formatNotificationTime = (iso: string) => {
  const date = parseISO(iso);
  if (Number.isNaN(date.getTime())) return "";
  return format(date, "d MMM · HH:mm", { locale: it });
};

/**
 * Pannello notifiche: lettura singola/totale, apertura del contenuto collegato,
 * eliminazione. Lo stato vive nelle entità sincronizzate (stesso su ogni dispositivo).
 */
export function NotificationsPanel({ onClose }: { onClose: () => void }) {
  const { notifications, markNotificationRead, markAllNotificationsRead, deleteNotification, setActiveView } = useStudyStore(
    useShallow((state) => ({
      notifications: state.notifications,
      markNotificationRead: state.markNotificationRead,
      markAllNotificationsRead: state.markAllNotificationsRead,
      deleteNotification: state.deleteNotification,
      setActiveView: state.setActiveView
    }))
  );
  const [openingId, setOpeningId] = useState<string | null>(null);
  const [actionError, setActionError] = useState("");
  const visible = [...notifications].filter((item) => !item.archived).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  const unread = visible.filter((item) => !item.readAt).length;

  const openLinked = async (item: AppNotification) => {
    if (openingId) return;
    setOpeningId(item.id);
    setActionError("");
    try {
      if (!item.readAt) await markNotificationRead(item.id);
      const jump = notificationJump(item);
      for (const [key, value, scope] of jump.writes) writeUiState(key, value, scope);
      if (jump.view) setActiveView(jump.view);
      onClose();
    } catch {
      setActionError("Impossibile aprire la notifica in questo momento. Riprova.");
    } finally {
      setOpeningId(null);
    }
  };

  return (
    <Drawer
      open
      onClose={onClose}
      title={NOTIFICATIONS_TEXT.title}
      eyebrow={unread ? NOTIFICATIONS_TEXT.unreadCount(unread) : NOTIFICATIONS_TEXT.allRead}
      // Solo con qualcosa da leggere: un pulsante spento in un pannello vuoto non serve.
      footer={
        unread ? (
          <div className="flex flex-wrap items-center gap-2">
            <Button variant="soft" icon="CheckCheck" onClick={() => void markAllNotificationsRead()}>
              {NOTIFICATIONS_TEXT.markAllRead}
            </Button>
          </div>
        ) : undefined
      }
    >
      <StandaloneReminders />
      {actionError ? (
        <p role="alert" className="mb-3 rounded-[14px] border border-[var(--danger-border)] bg-[var(--danger-bg)] p-2.5 text-xs font-bold text-[var(--danger-text)]">
          {actionError}
        </p>
      ) : null}
      {visible.length === 0 ? (
        <EmptyState icon="Bell" title={NOTIFICATIONS_TEXT.emptyTitle} body={NOTIFICATIONS_TEXT.emptyBody} />
      ) : (
        <ul className="grid grid-cols-1 gap-2">
          {visible.map((item) => (
            <li
              key={item.id}
              className={`quiet-panel flex min-w-0 items-start gap-3 p-3 ${item.readAt ? "opacity-70" : ""}`}
            >
              {isBoardEditNotification(item) ? (
                <img src={APP_LOGO} alt="" width={40} height={40} className={`h-10 w-10 shrink-0 rounded-full ${item.readAt ? "opacity-80" : ""}`} />
              ) : (
                <span className={`grid h-10 w-10 shrink-0 place-items-center rounded-full ${item.readAt ? "bg-[var(--surface-strong)] text-[var(--muted)]" : "bg-[var(--accent)] text-[#10131d]"}`}>
                  <Icon name={KIND_ICON[item.kind]} className="h-4.5 w-4.5" />
                </span>
              )}
              <div className="min-w-0 flex-1">
                <p className="safe-text text-sm font-extrabold">{item.title}</p>
                {item.body ? <p className="safe-text mt-0.5 text-xs text-[var(--muted)]">{item.body}</p> : null}
                <p className="mt-1 text-[11px] font-bold text-[var(--faint)]">{formatNotificationTime(item.createdAt)}</p>
                <div className="mt-2 flex flex-wrap gap-1.5">
                  {item.linkView ? (
                    <button
                      type="button"
                      onClick={() => void openLinked(item)}
                      className="inline-flex min-h-11 items-center gap-1 rounded-full bg-[var(--surface-strong)] px-4 text-xs font-black hover:bg-[var(--surface)]"
                    >
                      {NOTIFICATIONS_TEXT.open} <Icon name="ChevronRight" className="h-3.5 w-3.5" />
                    </button>
                  ) : null}
                  {!item.readAt ? (
                    <button
                      type="button"
                      onClick={() => void markNotificationRead(item.id)}
                      className="inline-flex min-h-11 items-center rounded-full px-3 text-xs font-black text-[var(--muted)] hover:bg-[var(--surface)] hover:text-[var(--text)]"
                    >
                      {NOTIFICATIONS_TEXT.markRead}
                    </button>
                  ) : null}
                  <button
                    type="button"
                    onClick={() => void deleteNotification(item.id)}
                    className="inline-flex min-h-11 items-center rounded-full px-3 text-xs font-black text-[var(--danger-text)] hover:bg-[var(--danger-bg)]"
                    aria-label={NOTIFICATIONS_TEXT.removeAria(item.title)}
                  >
                    {NOTIFICATIONS_TEXT.remove}
                  </button>
                </div>
              </div>
              {!item.readAt ? <span className="mt-1 h-2.5 w-2.5 shrink-0 rounded-full bg-[var(--accent)]" aria-label={NOTIFICATIONS_TEXT.unreadDot} /> : null}
            </li>
          ))}
        </ul>
      )}
    </Drawer>
  );
}
