import type { AppView, UserSettings } from "../types";
import { SETTINGS_SCHEMA_VERSION, defaultSettings } from "../data/defaults";
import { readDeviceUiState, readTabUiState } from "../lib/uiState";

const APP_VIEWS: Record<AppView, true> = {
  dashboard: true,
  calendar: true,
  tasks: true,
  study: true,
  subjects: true,
  exams: true,
  career: true,
  materials: true,
  goals: true,
  stats: true,
  barb: true,
  groups: true,
  sharing: true,
  learn: true,
  settings: true
};

const isAppView = (value: unknown): value is AppView => typeof value === "string" && Object.hasOwn(APP_VIEWS, value);

/**
 * Sezione con cui aprire l'app: dopo un refresh (anche forzato) quella in cui era la scheda;
 * in una scheda nuova la "Vista iniziale" delle impostazioni ("last" = ultima usata qui).
 */
export const startView = (settings: UserSettings): AppView => {
  const tabView = readTabUiState("view");
  if (isAppView(tabView)) return tabView;
  if (settings.initialView === "last") {
    const lastView = readDeviceUiState("view");
    return isAppView(lastView) ? lastView : "dashboard";
  }
  return isAppView(settings.initialView) ? settings.initialView : "dashboard";
};

/** Migrazioni una tantum delle impostazioni locali (lo schemaVersion salvato decide). */
export const upgradeSettings = (saved: UserSettings): UserSettings => {
  const settings = { ...defaultSettings(), ...saved };
  if ((saved.schemaVersion ?? 1) < 2) {
    // Prima "Vista iniziale" era solo fissa, con "dashboard" predefinita: chi non l'aveva cambiata
    // riapre ora l'ultima sezione usata. Una scelta diversa dalla dashboard resta com'era.
    if (settings.initialView === "dashboard") settings.initialView = "last";
  }
  settings.schemaVersion = SETTINGS_SCHEMA_VERSION;
  return settings;
};
