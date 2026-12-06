/**
 * Real sign-in on iOS / Android: Privy (`@privy-io/expo` 0.81). Needs a
 * development build (not Expo Go). Used only when EXPO_PUBLIC_PRIVY_APP_ID is
 * set — `./index.tsx` requires this file lazily.
 *
 * Checked against the installed SDK types and docs.privy.io (see
 * docs/venues/privy.md). Anything that could not be confirmed is marked
 * `UNVERIFIED:`; none of it has run against a real Privy app yet.
 *
 * The app never sees a private key: signing happens inside Privy's embedded
 * wallet, and nothing here logs tokens, addresses or transactions.
 */
import React from "react";
import { PrivyProvider, useEmbeddedSolanaWallet, useLoginWithEmail, useLoginWithOAuth, usePrivy, useSigners } from "@privy-io/expo";
import { PrivyElements, useFundSolanaWallet } from "@privy-io/expo/ui";
import type { AuthApi } from "./types";
import { AuthContext } from "./dev";
import { base64ToBytes, bytesToBase64 } from "@/features/money/base64";

const APP_ID = process.env.EXPO_PUBLIC_PRIVY_APP_ID ?? "";
const CLIENT_ID = process.env.EXPO_PUBLIC_PRIVY_CLIENT_ID ?? "";
/** Forefi's key quorum and the policy that scopes it (docs/venues/privy.md → "Client grant & revoke"). */
const SIGNER_ID = process.env.EXPO_PUBLIC_PRIVY_SIGNER_ID ?? "";
const POLICY_ID = process.env.EXPO_PUBLIC_PRIVY_POLICY_ID ?? "";

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

function Session({ children }: { children: React.ReactNode }) {
  const { user, isReady, logout, getAccessToken } = usePrivy();
  const oauth = useLoginWithOAuth();
  const emailOtp = useLoginWithEmail();
  const solana = useEmbeddedSolanaWallet();
  const { addSigners, removeSigners } = useSigners();
  const { fundWallet } = useFundSolanaWallet();

  // Latest hook values for the stable callbacks below.
  const live = React.useRef({ solana, oauth, emailOtp, addSigners, removeSigners, fundWallet, logout, getAccessToken });
  live.current = { solana, oauth, emailOtp, addSigners, removeSigners, fundWallet, logout, getAccessToken };
  const pendingEmail = React.useRef<string | null>(null);

  const authenticated = isReady && !!user;
  const walletAddress = authenticated ? (solana.wallets?.[0]?.address ?? null) : null;

  const value = React.useMemo<AuthApi>(() => {
    /** The embedded Solana wallet; it is created on login, so normally it is already there. */
    const wallet = async () => {
      const first = () => live.current.solana.wallets?.[0] ?? null;
      if (first()) return first()!;
      // UNVERIFIED: that `status === "not-created"` can still be seen after login with
      // `createOnLogin: "users-without-wallets"`; creating here covers accounts that slipped through.
      if (live.current.solana.status === "not-created") await live.current.solana.create();
      for (let i = 0; i < 20 && !first(); i++) await sleep(250);
      const w = first();
      if (!w) throw new Error("Your account is still getting ready. Try again in a moment.");
      return w;
    };

    return {
      ready: isReady,
      authenticated,
      walletAddress,

      login: async (method, email) => {
        if (method === "email") {
          if (!email) throw new Error("Enter your email.");
          await live.current.emailOtp.sendCode({ email });
          pendingEmail.current = email;
          return;
        }
        // Apple uses native Sign in with Apple on iOS (expo-apple-authentication) and the web flow on Android.
        const u = await live.current.oauth.login({ provider: method });
        // UNVERIFIED: a cancelled OAuth flow resolves `undefined` (typed `User | undefined`) rather than rejecting.
        if (!u) throw new Error("Sign-in was cancelled.");
      },
      verifyEmailCode: async (code) => {
        const u = await live.current.emailOtp.loginWithCode({ code, email: pendingEmail.current ?? undefined });
        if (!u) throw new Error("That code didn't work.");
        pendingEmail.current = null;
      },
      logout: async () => {
        pendingEmail.current = null;
        await live.current.logout();
      },
      getAccessToken: () => live.current.getAccessToken(),

      grantOneTap: async () => {
        // Never add a signer without its policy: an empty `policyIds` means full permission.
        if (!SIGNER_ID || !POLICY_ID) throw new Error("1-tap isn't set up for this build.");
        const w = await wallet();
        // UNVERIFIED: whether `addSigners` shows any Privy UI in Expo; our own screen (03) is the consent.
        await live.current.addSigners({ address: w.address, signers: [{ signerId: SIGNER_ID, policyIds: [POLICY_ID] }] });
        return { signerId: SIGNER_ID };
      },
      revokeOneTap: async () => {
        const w = await wallet();
        // Removes every signer on the wallet (the Expo SDK has no per-signer removal).
        // UNVERIFIED: that this resolves (rather than rejects) when the wallet has no signer.
        await live.current.removeSigners({ address: w.address });
      },

      signTransactions: async (base64) => {
        const provider = await (await wallet()).getProvider();
        const out: string[] = [];
        for (const tx of base64) {
          // Serialized wire bytes in, serialized bytes out: covers legacy and versioned (v0) transactions
          // without parsing them here.
          const { signedTransaction } = await provider.request({ method: "signTransaction", params: { transaction: base64ToBytes(tx) } });
          out.push(bytesToBase64(signedTransaction));
        }
        return out;
      },

      fund: async (amountUsd) => {
        const w = await wallet();
        // Needs <PrivyElements /> mounted (below) and funding enabled in the Privy dashboard.
        // UNVERIFIED: `amount` is in whole units of `asset` (docs: "decimal string in whole token units"),
        // so for USDC it is treated as dollars.
        // UNVERIFIED: there is no parameter that preselects Apple Pay; both "apple_pay" and "card" open the
        // card flow and the provider's sheet offers Apple Pay where available.
        // UNVERIFIED: the promise resolves when the funding sheet closes, whether or not the payment went
        // through — the screen confirms with the API afterwards.
        await live.current.fundWallet({ address: w.address, asset: "USDC", amount: amountUsd, defaultPaymentMethod: "card" });
      },

      exportWallet: async () => {
        // The Expo SDK has no key export: Privy's export needs a browser context (docs recipe
        // "mobile-key-export": a hosted @privy-io/react-auth page in a WebView). Not built yet.
        throw new Error("Not available in this build");
      },
    };
  }, [isReady, authenticated, walletAddress]);

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function PrivyAuthProvider({ children }: { children: React.ReactNode }) {
  return (
    <PrivyProvider appId={APP_ID} clientId={CLIENT_ID || undefined} config={{ embedded: { solana: { createOnLogin: "users-without-wallets" } } }}>
      <Session>{children}</Session>
      {/* Renders Privy's own sheets (funding). */}
      <PrivyElements config={{ appearance: { colorScheme: "dark" } }} />
    </PrivyProvider>
  );
}
