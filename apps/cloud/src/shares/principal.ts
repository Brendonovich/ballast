import type { AccountRow } from "../store.ts";

/** The account a person access token speaks for. */
export interface AuthPrincipal {
  readonly account: AccountRow;
}
