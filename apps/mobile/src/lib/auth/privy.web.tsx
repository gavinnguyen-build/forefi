/**
 * Real sign-in on Expo web: Privy (`@privy-io/react-auth` 3.52) — `@privy-io/expo`
 * does not support web. Same surface as privy.native.tsx. Used only when
 * EXPO_PUBLIC_PRIVY_APP_ID is set — `./index.tsx` requires this file lazily.
 *
 * Checked against the installed SDK types and docs.privy.io. Anything that could
 * not be confirmed is marked `UNVERIFIED:`; none of it has run against a real
 * Privy app yet. Nothing here logs tokens, addresses or transactions.
 */
import React from "react";
import { PrivyProvider, useLoginWithEmail, useLoginWithOAuth, usePrivy, useSigners } from "@privy-io/react-auth";
import { useExportWallet, useFundWallet, useSignTransaction, useWallets } from "@privy-io/react-auth/solana";
import type { AuthApi } from "./types";
import { AuthContext } from "./dev";
import { base64ToBytes, bytesToBase64 } from "@/features/money/base64";

const APP_ID = process.env.EXPO_PUBLIC_PRIVY_APP_ID ?? "";
const CLIENT_ID = process.env.EXPO_PUBLIC_PRIVY_CLIENT_ID ?? "";
const SIGNER_ID = process.env.EXPO_PUBLIC_PRIVY_SIGNER_ID ?? "";
const POLICY_ID = process.env.EXPO_PUBLIC_PRIVY_POLICY_ID ?? "";

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

function Session({ children }: { children: React.ReactNode }) {
  const { ready, authenticated, user, logout, getAccessToken } = usePrivy();
  // Stays mounted for the whole app, so it also completes the OAuth redirect on the way back.
  const oauth = useLoginWithOAuth();
  const emailOtp = useLoginWithEmail();
  const { addSigners, removeSigners } = useSigners();
  const { wallets } = useWallets();
  const { signTransaction } = useSignTransaction();
  const { fundWallet } = useFundWallet();
  const { exportWallet } = useExportWallet();

  // The embedded Solana wallet's address, from the user's linked accounts.
  let embedded: string | null = null;
  for (const a of user?.linkedAccounts ?? []) {
    if (a.type === "wallet" && a.walletClientType === "privy" && a.chainType === "solana") {
      embedded = a.address;
      break;
    }
  }
  const walletAddress = ready && authenticated ? embedded : null;

  const live = React.useRef({ oauth, emailOtp, addSigners, removeSigners, wallets, signTransaction, fundWallet, exportWallet, logout, getAccessToken, walletAddress });
  live.current = { oauth, emailOtp, addSigners, removeSigners, wallets, signTransaction, fundWallet, exportWallet, logout, getAccessToken, walletAddress };

  const value = React.useMemo<AuthApi>(() => {
    const address = async (): Promise<string> => {
      // The wallet is created on login; give it a moment right after sign-up.
      for (let i = 0; i < 20 && !live.current.walletAddress; i++) await sleep(250);
      const a = live.current.walletAddress;
      if (!a) throw new Error("Your account is still getting ready. Try again in a moment.");
      return a;
    };
    const wallet = async () => {
      const a = await address();
      const find = () => live.current.wallets.find((w) => w.address === a) ?? null;
      for (let i = 0; i < 20 && !find(); i++) await sleep(250);
      const w = find();
      if (!w) throw new Error("Your account is still getting ready. Try again in a moment.");
      return w;
    };

    return {
      ready,
      authenticated: ready && authenticated,
      walletAddress,

      login: async (method, email) => {
        if (method === "email") {
          if (!email) throw new Error("Enter your email.");
          await live.current.emailOtp.sendCode({ email });
          return;
        }
        // Redirects to the provider; the session is picked up when the page comes back.
        await live.current.oauth.initOAuth({ provider: method });
      },
      verifyEmailCode: async (code) => {
        await live.current.emailOtp.loginWithCode({ code });
      },
      logout: () => live.current.logout(),
      getAccessToken: () => live.current.getAccessToken(),

      grantOneTap: async () => {
        // Never add a signer without its policy: an empty `policyIds` means full permission.
        if (!SIGNER_ID || !POLICY_ID) throw new Error("1-tap isn't set up for this build.");
        await live.current.addSigners({ address: await address(), signers: [{ signerId: SIGNER_ID, policyIds: [POLICY_ID] }] });
        return { signerId: SIGNER_ID };
      },
      revokeOneTap: async () => {
        // UNVERIFIED: that this resolves (rather than rejects) when the wallet has no signer.
        await live.current.removeSigners({ address: await address() });
      },

      signTransactions: async (base64) => {
        const w = await wallet();
        const out: string[] = [];
        for (const tx of base64) {
          // Serialized wire bytes in and out: legacy and versioned transactions alike.
          // UNVERIFIED: `chain` defaults to Solana mainnet when omitted.
          // UNVERIFIED: whether Privy shows its own confirmation modal here by default on web.
          const { signedTransaction } = await live.current.signTransaction({ transaction: base64ToBytes(tx), wallet: w });
          out.push(bytesToBase64(signedTransaction));
        }
        return out;
      },

      fund: async (amountUsd) => {
        // UNVERIFIED: `useFundWallet` (Solana) is marked deprecated in favour of the unified funding
        // flow, which the docs name `useDepositFunds`; it is kept because its signature is the one in
        // the installed types that takes a Solana address + USDC amount.
        // UNVERIFIED: `amount` is in whole units of `asset` (the type comment says "in SOL"), so for
        // USDC it is treated as dollars.
        // UNVERIFIED: no parameter preselects Apple Pay; both methods open the card flow.
        await live.current.fundWallet({ address: await address(), options: { asset: "USDC", amount: amountUsd, defaultFundingMethod: "card" } });
      },

      // Privy's own modal: the key is shown in an iframe on Privy's domain, never to this app.
      exportWallet: async () => {
        await live.current.exportWallet({ address: await address() });
      },
    };
  }, [ready, authenticated, walletAddress]);

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function PrivyAuthProvider({ children }: { children: React.ReactNode }) {
  return (
    <PrivyProvider
      appId={APP_ID}
      clientId={CLIENT_ID || undefined}
      config={{
        appearance: { theme: "dark" },
        embeddedWallets: { solana: { createOnLogin: "users-without-wallets" }, ethereum: { createOnLogin: "off" } },
      }}
    >
      <Session>{children}</Session>
    </PrivyProvider>
  );
}
