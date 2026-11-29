/**
 * `@npmcli/config` ships no types. The installer only needs the config
 * object's flat options and `load()`; everything else stays internal.
 */
declare module "@npmcli/config" {
  export default class Config {
    constructor(options: Readonly<Record<string, unknown>>);
    load(): Promise<void>;
    readonly flat: Readonly<Record<string, unknown>>;
  }
}

declare module "@npmcli/config/lib/definitions/index.js" {
  const definitions: {
    readonly definitions: unknown;
    readonly flatten: unknown;
    readonly nerfDarts: unknown;
    readonly shorthands: unknown;
  };
  export default definitions;
}
