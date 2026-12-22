import { useEffect, useState } from "react";
import { format } from "date-fns";
import { it } from "date-fns/locale";
import type { EventCategory } from "../types";
import { EVENT_CATEGORY_LABEL } from "../lib/labels";
import { GCAL_TEXT as T } from "../lib/labels/googleCalendar";
import {
  connectGoogleCalendar,
  disconnectGoogleCalendar,
  isGoogleCalendarConfigured,
  isGoogleCalendarSyncing,
  readGoogleCalendarState,
  subscribeGoogleCalendar,
  syncGoogleCalendarNow,
  updateGoogleCalendarPreferences,
  type GoogleCalendarState
} from "../lib/googleCalendarClient";
import { Button, Drawer, Field, Tag, inputClass } from "./ui";
import { Icon } from "./Icon";

const IMPORT_CATEGORIES: EventCategory[] = [
  "personal",
  "other",
  "study",
  "lesson",
  "work",
  "deadline",
  "project",
  "gym",
  "relax"
];

interface Props {
  open: boolean;
  onClose: () => void;
}

const formatLastSync = (iso?: string) => {
  if (!iso) return T.neverSynced;
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return T.neverSynced;
  return T.lastSync(format(date, "d MMM, HH:mm", { locale: it }));
};

export function GoogleCalendarDrawer({ open, onClose }: Props) {
  const [state, setState] = useState<GoogleCalendarState | null>(() => readGoogleCalendarState());
  const [syncing, setSyncing] = useState(() => isGoogleCalendarSyncing());
  const [connecting, setConnecting] = useState(false);
  const [feedback, setFeedback] = useState("");
  const [error, setError] = useState("");
  const [confirmDisconnect, setConfirmDisconnect] = useState(false);
  const [removeImported, setRemoveImported] = useState(true);
  const [busyDisconnect, setBusyDisconnect] = useState(false);

  const configured = isGoogleCalendarConfigured();

  useEffect(() => {
    if (!open) return;
    const refresh = () => {
      setState(readGoogleCalendarState());
      setSyncing(isGoogleCalendarSyncing());
    };
    refresh();
    return subscribeGoogleCalendar(refresh);
  }, [open]);

  const handleConnect = async () => {
    setError("");
    setFeedback("");
    setConnecting(true);
    try {
      const result = await connectGoogleCalendar();
      if (result) {
        setFeedback(T.syncResult(result.added, result.updated, result.deleted));
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Collegamento non riuscito.");
    } finally {
      setConnecting(false);
    }
  };

  const handleSyncNow = async () => {
    setError("");
    setFeedback("");
    try {
      const result = await syncGoogleCalendarNow();
      setFeedback(T.syncResult(result.added, result.updated, result.deleted));
    } catch (err) {
      setError(err instanceof Error ? err.message : "Sincronizzazione non riuscita.");
    }
  };

  const handleToggleCalendar = async (calendarId: string) => {
    if (!state) return;
    setError("");
    setFeedback("");
    const exists = state.selectedCalendarIds.includes(calendarId);
    const next = exists
      ? state.selectedCalendarIds.filter((id) => id !== calendarId)
      : [...state.selectedCalendarIds, calendarId];
    try {
      await updateGoogleCalendarPreferences({ selectedCalendarIds: next });
    } catch (err) {
      setError(err instanceof Error ? err.message : "Aggiornamento non riuscito.");
    }
  };

  const handleAutoSyncToggle = async (checked: boolean) => {
    setError("");
    try {
      await updateGoogleCalendarPreferences({ autoSync: checked });
    } catch (err) {
      setError(err instanceof Error ? err.message : "Aggiornamento sincronizzazione automatica non riuscito.");
    }
  };

  const handleSyncTasksToggle = async (checked: boolean) => {
    setError("");
    setFeedback("");
    try {
      await updateGoogleCalendarPreferences({ syncTasks: checked });
    } catch (err) {
      setError(err instanceof Error ? err.message : "Aggiornamento Google Tasks non riuscito.");
    }
  };

  const handleCategoryChange = async (category: EventCategory) => {
    setError("");
    try {
      await updateGoogleCalendarPreferences({ defaultCategory: category });
    } catch (err) {
      setError(err instanceof Error ? err.message : "Aggiornamento categoria non riuscito.");
    }
  };

  const handleDisconnect = async () => {
    setError("");
    setFeedback("");
    setBusyDisconnect(true);
    try {
      await disconnectGoogleCalendar({ removeImported });
      setConfirmDisconnect(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Impossibile scollegare Google Calendar.");
    } finally {
      setBusyDisconnect(false);
    }
  };

  const statusTag = !state
    ? { label: T.offBadge, color: undefined }
    : state.needsReconnect
      ? { label: T.reconnectBadge, color: "#F59E0B" }
      : syncing
        ? { label: T.syncingBadge, color: "var(--accent)" }
        : { label: T.connectedBadge, color: "#10B981" };

  return (
    <Drawer
      open={open}
      onClose={onClose}
      title={T.drawerTitle}
      eyebrow={T.drawerSubtitle}
    >
      <div className="grid grid-cols-1 gap-5">
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-2xl border border-[var(--border)] bg-[var(--surface-2)] px-4 py-3">
          <div className="flex min-w-0 items-center gap-2.5">
            <Icon name="CalendarDays" className="h-[18px] w-[18px] shrink-0 text-[var(--accent-ink)]" />
            <div className="min-w-0">
              <p className="text-sm font-semibold text-[var(--text)]">{T.drawerTitle}</p>
              <p className="text-xs text-[var(--muted)]">
                {state ? formatLastSync(state.lastSyncAt) : T.offBadge}
              </p>
            </div>
          </div>
          <Tag color={statusTag.color}>{statusTag.label}</Tag>
        </div>

        {error || state?.lastError ? (
          <div
            role="alert"
            className="flex items-start gap-2.5 rounded-2xl border border-[var(--danger)]/40 bg-[var(--danger)]/10 px-3.5 py-3 text-sm text-[var(--text)]"
          >
            <Icon name="AlertTriangle" className="mt-0.5 h-4 w-4 shrink-0 text-[var(--danger)]" />
            <span>{error || state?.lastError}</span>
          </div>
        ) : null}

        {feedback ? (
          <div
            role="status"
            className="flex items-start gap-2.5 rounded-2xl border border-[var(--border)] bg-[var(--surface-2)] px-3.5 py-2.5 text-sm text-[var(--text)]"
          >
            <Icon name="Check" className="mt-0.5 h-4 w-4 shrink-0 text-[var(--accent-ink)]" />
            <span>{feedback}</span>
          </div>
        ) : null}

        {!state ? (
          <div className="grid grid-cols-1 gap-4">
            <div className="rounded-2xl border border-[var(--border)] bg-[var(--surface-2)]/60 p-4">
              <div className="flex items-center gap-2 text-sm font-semibold text-[var(--text)]">
                <Icon name="ShieldCheck" className="h-4 w-4 shrink-0 text-[var(--accent-ink)]" />
                <span>{T.introTitle}</span>
              </div>
              <p className="mt-2 text-sm leading-relaxed text-[var(--muted)]">{T.introBody}</p>
            </div>

            {!configured ? (
              <p className="rounded-xl border border-[var(--border)] bg-[var(--surface-2)] px-3.5 py-3 text-xs text-[var(--muted)]">
                {T.notConfigured}
              </p>
            ) : (
              <Button
                variant="primary"
                icon="Link"
                disabled={connecting}
                onClick={handleConnect}
              >
                {connecting ? T.connectingBtn : T.connectBtn}
              </Button>
            )}
          </div>
        ) : (
          <div className="grid grid-cols-1 gap-5">
            <div className="flex flex-wrap gap-2">
              {state.needsReconnect ? (
                <Button variant="primary" icon="Link" disabled={connecting} onClick={handleConnect}>
                  {connecting ? T.connectingBtn : T.reconnectBtn}
                </Button>
              ) : (
                <Button
                  variant="primary"
                  icon="RefreshCw"
                  disabled={syncing || (state.selectedCalendarIds.length === 0 && !state.syncTasks)}
                  onClick={handleSyncNow}
                >
                  {syncing ? T.syncingBtn : T.syncNowBtn}
                </Button>
              )}
            </div>

            <label className="flex cursor-pointer items-start justify-between gap-3 rounded-2xl border border-[var(--border)] bg-[var(--surface-2)]/60 px-4 py-3">
              <div className="min-w-0">
                <p className="text-sm font-medium text-[var(--text)]">{T.autoSyncLabel}</p>
                <p className="mt-0.5 text-xs text-[var(--muted)]">{T.autoSyncHint}</p>
              </div>
              <input
                type="checkbox"
                className="mt-1 h-4 w-4 shrink-0 accent-[var(--accent)]"
                checked={state.autoSync}
                onChange={(event) => void handleAutoSyncToggle(event.target.checked)}
              />
            </label>

            <div className="grid grid-cols-1 gap-2 rounded-2xl border border-[var(--border)] bg-[var(--surface-2)]/60 px-4 py-3">
              <label className="flex cursor-pointer items-start justify-between gap-3">
                <div className="min-w-0">
                  <p className="text-sm font-medium text-[var(--text)]">{T.syncTasksLabel}</p>
                  <p className="mt-0.5 text-xs text-[var(--muted)]">{T.syncTasksHint}</p>
                </div>
                <input
                  type="checkbox"
                  className="mt-1 h-4 w-4 shrink-0 accent-[var(--accent)]"
                  checked={state.syncTasks}
                  disabled={syncing}
                  onChange={(event) => void handleSyncTasksToggle(event.target.checked)}
                />
              </label>
              {state.syncTasks && state.tasksScopeMissing ? (
                <div className="mt-1 grid grid-cols-1 gap-2 rounded-xl border border-[var(--border)] bg-[var(--surface)] px-3 py-2.5">
                  <p className="text-xs text-[var(--muted)]">{T.tasksScopeMissingHint}</p>
                  <div>
                    <Button variant="soft" icon="Link" disabled={connecting} onClick={handleConnect}>
                      {connecting ? T.connectingBtn : T.authorizeTasksBtn}
                    </Button>
                  </div>
                </div>
              ) : null}
            </div>

            <Field label={T.calendarsLabel}>
              <p className="mb-2 text-xs text-[var(--muted)]">{T.calendarsHint}</p>
              <div className="grid grid-cols-1 gap-2">
                {state.calendars.map((cal) => {
                  const checked = state.selectedCalendarIds.includes(cal.id);
                  return (
                    <label
                      key={cal.id}
                      className="flex cursor-pointer items-center justify-between gap-3 rounded-xl border border-[var(--border)] bg-[var(--surface-2)]/60 px-3.5 py-2.5"
                    >
                      <div className="flex min-w-0 items-center gap-2.5">
                        <span
                          className="h-3 w-3 shrink-0 rounded-full"
                          style={{ backgroundColor: cal.backgroundColor || "#4285F4" }}
                          aria-hidden="true"
                        />
                        <span className="truncate text-sm text-[var(--text)]">{cal.summary}</span>
                        {cal.primary ? <Tag>{T.primaryTag}</Tag> : null}
                      </div>
                      <input
                        type="checkbox"
                        className="h-4 w-4 shrink-0 accent-[var(--accent)]"
                        checked={checked}
                        disabled={syncing}
                        onChange={() => void handleToggleCalendar(cal.id)}
                      />
                    </label>
                  );
                })}
              </div>
            </Field>

            <Field label={T.categoryLabel}>
              <p className="mb-2 text-xs text-[var(--muted)]">{T.categoryHint}</p>
              <select
                className={inputClass}
                value={state.defaultCategory}
                onChange={(event) => void handleCategoryChange(event.target.value as EventCategory)}
              >
                {IMPORT_CATEGORIES.map((cat) => (
                  <option key={cat} value={cat}>
                    {EVENT_CATEGORY_LABEL[cat]}
                  </option>
                ))}
              </select>
            </Field>

            <div className="rounded-2xl border border-[var(--border)] bg-[var(--surface-2)]/40 p-4">
              <p className="text-sm font-semibold text-[var(--text)]">{T.disconnectTitle}</p>
              <p className="mt-1 text-xs text-[var(--muted)]">{T.disconnectHint}</p>

              {!confirmDisconnect ? (
                <div className="mt-3">
                  <Button variant="ghost" onClick={() => setConfirmDisconnect(true)}>
                    {T.disconnectBtn}
                  </Button>
                </div>
              ) : (
                <div className="mt-3 grid grid-cols-1 gap-3">
                  <label className="flex cursor-pointer items-center gap-2.5 text-sm text-[var(--text)]">
                    <input
                      type="checkbox"
                      className="h-4 w-4 shrink-0 accent-[var(--accent)]"
                      checked={removeImported}
                      onChange={(event) => setRemoveImported(event.target.checked)}
                    />
                    <span>{T.removeImportedLabel}</span>
                  </label>
                  <div className="flex flex-wrap gap-2">
                    <Button variant="danger" disabled={busyDisconnect} onClick={handleDisconnect}>
                      {T.confirmDisconnectBtn}
                    </Button>
                    <Button variant="ghost" disabled={busyDisconnect} onClick={() => setConfirmDisconnect(false)}>
                      {T.cancelBtn}
                    </Button>
                  </div>
                </div>
              )}
            </div>
          </div>
        )}
      </div>
    </Drawer>
  );
}
