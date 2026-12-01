import { createSignal } from "solid-js";

/** Kept from when the project screen owned this state, so existing windows remember it. */
const STORAGE_KEY = "ballast.projectSidebarCollapsed";

const read = (): boolean => {
  if (typeof window === "undefined") return false;
  try {
    return window.localStorage.getItem(STORAGE_KEY) === "true";
  } catch {
    return false;
  }
};

const [collapsed, setCollapsed] = createSignal(read());

/**
 * Whether the project window's right sidebar (Outline and Timers) is collapsed.
 * The top bar toggles it and the project workspace reads it, so it lives here.
 */
export const projectSidebarCollapsed = collapsed;

export const setProjectSidebarCollapsed = (next: boolean): void => {
  setCollapsed(next);
  try {
    window.localStorage.setItem(STORAGE_KEY, String(next));
  } catch {
    // Non-critical.
  }
};

export const toggleProjectSidebar = (): void => setProjectSidebarCollapsed(!collapsed());
