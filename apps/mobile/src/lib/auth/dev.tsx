/**
 * Development sign-in, used ONLY when no Privy app id is configured
 * (EXPO_PUBLIC_PRIVY_APP_ID empty) — the API must also run with
 * FOREFI_DEV_AUTH=1, which it refuses in production. There is no wallet key on
 * the device in this mode: anything that needs an on-device signature fails
 * with a clear message instead of pretending.
 */
import React from "react";
import type { AuthApi } from "./types";
import { storage } from "../storage";

const KEY = "forefi.dev.handle";
const HANDLE = process.env.EXPO_PUBLIC_DEV_HANDLE ?? "dev";

export const AuthContext = React.createContext<AuthApi | null>(null);

export function DevAuthProvider({ children }: { children: React.ReactNode }) {
  const [ready, setReady] = React.useState(false);
  const [handle, setHandle] = React.useState<string | null>(null);

  React.useEffect(() => {
    void storage.get(KEY).then((h) => {
      setHandle(h);
      setReady(true);
    });
  }, []);

  const value = React.useMemo<AuthApi>(() => {
    const needsDevice = async (): Promise<never> => {
      throw new Error("This build has no wallet on the device. Use a Privy build to sign.");
    };
    return {
      ready,
      authenticated: !!handle,
      walletAddress: null,
      login: async () => {
        await storage.set(KEY, HANDLE);
        setHandle(HANDLE);
      },
      verifyEmailCode: async () => {},
      logout: async () => {
        await storage.remove(KEY);
        setHandle(null);
      },
      getAccessToken: async () => (handle ? `dev:${handle}` : null),
      grantOneTap: async () => ({ signerId: "dev" }),
      revokeOneTap: async () => {},
      signTransactions: needsDevice,
      fund: needsDevice,
      exportWallet: needsDevice,
    };
  }, [ready, handle]);

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}
