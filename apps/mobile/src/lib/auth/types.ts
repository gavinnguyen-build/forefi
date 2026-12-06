/**
 * One auth surface for the whole app. Implementations:
 *  - privy.native.tsx  (@privy-io/expo — needs a development build)
 *  - privy.web.tsx     (@privy-io/react-auth — Expo web)
 *  - dev.tsx           (no Privy app configured; local development only)
 * Screens only ever use `useAuth()`.
 */
export type LoginMethod = "apple" | "google" | "email";

export interface AuthApi {
  /** false until the provider has restored any stored session. */
  ready: boolean;
  authenticated: boolean;
  /** The user's embedded Solana wallet. Shown only under Settings → Advanced. */
  walletAddress: string | null;

  /** Apple / Google: resolves when signed in. Email: sends a code, then call `verifyEmailCode`. */
  login(method: LoginMethod, email?: string): Promise<void>;
  verifyEmailCode(code: string): Promise<void>;
  logout(): Promise<void>;
  getAccessToken(): Promise<string | null>;

  /**
   * "Turn on 1-tap trading": the single signature the user gives. Adds Forefi's
   * signer (with its policy) to the wallet; returns the signer id to store.
   */
  grantOneTap(): Promise<{ signerId: string }>;
  revokeOneTap(): Promise<void>;

  /** Sign on this device (withdrawals, or trades when 1-tap is off / over the limit). Returns signed base64. */
  signTransactions(base64: string[]): Promise<string[]>;

  /** Card / Apple Pay top-up into the balance. Resolves when the sheet closes. */
  fund(amountUsd: string, method: "apple_pay" | "card"): Promise<void>;

  /** Settings → Advanced → Export keys (Privy's own secure UI; the app never sees the key). */
  exportWallet(): Promise<void>;
}
