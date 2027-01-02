export interface LauncherOptions {
  readonly native: boolean;
}

export declare const windowsLauncher: (options: LauncherOptions) => string;
export declare const unixLauncher: (options: LauncherOptions) => string;
export declare const windowsInstallShimLines: readonly string[];
export declare const windowsInstallShim: () => string;
export declare const windowsInstallPs1: () => string;
export declare const windowsInstallCmd: () => string;
export declare const unixInstallSh: () => string;
