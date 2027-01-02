export interface ReleaseManifestTarget {
  readonly archive: string;
  readonly sha256: string;
  readonly url: string;
}

export interface ReleaseManifest {
  readonly schema: 1;
  readonly version: string;
  readonly tag: string;
  readonly channel: string;
  readonly publishedAt: string;
  readonly migrationGuide: string;
  readonly releaseUrl: string;
  readonly targets: Record<string, ReleaseManifestTarget>;
}

export interface BuildReleaseManifestOptions {
  readonly version: string;
  readonly tag: string;
  readonly channel: string;
  readonly repo: string;
  readonly distDir: string;
  readonly publishedAt?: string | undefined;
  readonly migrationGuide: string;
}

export declare const TARGET_ORDER: readonly string[];
export declare const resolveMigrationGuide: (root: string, version: string) => string;
export declare const buildReleaseManifest: (options: BuildReleaseManifestOptions) => ReleaseManifest;
