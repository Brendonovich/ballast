const machineNameKey = "ballast.machineName";

/** The name this machine shows in the Ballast cloud when pairing. */
export const readMachineName = (): string => {
  if (typeof window === "undefined") return "Studio PC";
  try {
    return window.localStorage.getItem(machineNameKey) ?? "Studio PC";
  } catch {
    return "Studio PC";
  }
};

export const rememberMachineName = (value: string): void => {
  try {
    window.localStorage.setItem(machineNameKey, value);
  } catch {
    // Non-critical.
  }
};
