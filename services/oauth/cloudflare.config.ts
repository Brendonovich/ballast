import { bindings, defineConfig } from "cf/config";

// The Ballast OAuth relay Worker. Secrets are read in app/oauth.blood with
// artery.Vars.get; declare them as Worker secrets here (set them with cf or
// during deploy). OAUTH_PROVIDERS is a JSON object keyed by normalized
// provider id (domain[/subpath]) with each provider's client_id,
// client_secret, authorization_url and token_url.
export default defineConfig({
  worker: {
    name: "ballast-oauth",
    compatibilityDate: "2026-12-29",
    entrypoint: "./build/worker.js",
    env: {
      OAUTH_STATE_SECRET: bindings.secret(),
      OAUTH_PROVIDERS: bindings.secret(),
      PUBLIC_ORIGIN: bindings.text(process.env.PUBLIC_ORIGIN ?? ""),
    },
  },
});
