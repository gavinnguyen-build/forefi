import React from "react";
import type { AuthApi } from "./types";
import { AuthContext, DevAuthProvider } from "./dev";
import { setTokenGetter } from "../api";

export type { AuthApi, LoginMethod } from "./types";

export const PRIVY_APP_ID = process.env.EXPO_PUBLIC_PRIVY_APP_ID ?? "";

/** Registers the token getter with the API client as soon as auth is available. */
function Bridge({ children }: { children: React.ReactNode }) {
  const auth = React.useContext(AuthContext);
  const ref = React.useRef(auth);
  ref.current = auth;
  // Registered during render, not in an effect: child queries fire in their own
  // effects, which run before a parent's, and would go out without a token.
  const registered = React.useRef(false);
  if (!registered.current) {
    registered.current = true;
    setTokenGetter(async () => {
      // A screen opened by deep link can ask before the stored session is restored: wait for it (max 5s).
      for (let i = 0; i < 100 && !ref.current?.ready; i++) await new Promise((r) => setTimeout(r, 50));
      return ref.current ? ref.current.getAccessToken() : null;
    });
  }
  return <>{children}</>;
}

export function AuthProvider({ children }: { children: React.ReactNode }) {
  if (!PRIVY_APP_ID) {
    return (
      <DevAuthProvider>
        <Bridge>{children}</Bridge>
      </DevAuthProvider>
    );
  }
  // Loaded lazily so a build without Privy configured never touches its native module.
  // Metro picks privy.native.tsx or privy.web.tsx.
  const { PrivyAuthProvider } = require("./privy") as { PrivyAuthProvider: React.ComponentType<{ children: React.ReactNode }> };
  return (
    <PrivyAuthProvider>
      <Bridge>{children}</Bridge>
    </PrivyAuthProvider>
  );
}

export function useAuth(): AuthApi {
  const a = React.useContext(AuthContext);
  if (!a) throw new Error("useAuth outside AuthProvider");
  return a;
}
