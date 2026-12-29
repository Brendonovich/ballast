import { bindings, defineConfig } from "cf/config";

// The Ballast OAuth relay Worker. Secrets are read in app/oauth.blood with
// artery.Vars.get; declare them as Worker secrets here (set them with cf or
// during deploy) and the two optional URL overrides as plain text vars.
export default defineConfig({
  worker: {
    name: "ballast-oauth",
    compatibilityDate: "2026-12-29",
    entrypoint: "./build/worker.js",
    env: {
      OAUTH_STATE_SECRET: bindings.secret(),
      TWITCH_CLIENT_ID: bindings.secret(),
      TWITCH_CLIENT_SECRET: bindings.secret(),
      PUBLIC_ORIGIN: bindings.text(process.env.PUBLIC_ORIGIN ?? ""),
      TWITCH_AUTHORIZATION_URL: bindings.text(
        process.env.TWITCH_AUTHORIZATION_URL ?? "https://id.twitch.tv/oauth2/authorize",
      ),
      TWITCH_TOKEN_URL: bindings.text(
        process.env.TWITCH_TOKEN_URL ?? "https://id.twitch.tv/oauth2/token",
      ),
    },
  },
});
