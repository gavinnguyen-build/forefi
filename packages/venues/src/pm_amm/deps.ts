/**
 * One CommonJS instance of the Solana stack for the whole adapter.
 *
 * `@pm-amm/sdk`'s ESM build cannot be imported under plain Node (it does a named
 * import of `BN` from the CJS-only `@anchor-lang/core`), so the SDK has to come in
 * through `require`. The SDK then holds the CJS copy of `@solana/web3.js`; importing
 * web3 as ESM next to it would give two `PublicKey` classes and break `instanceof`
 * inside Anchor. So everything Solana in this folder is taken from here.
 */
import { createRequire } from "node:module";
import type * as Web3 from "@solana/web3.js";
import type * as SplToken from "@solana/spl-token";
import type * as PmAmmSdk from "@pm-amm/sdk";

const require = createRequire(import.meta.url);

export const web3 = require("@solana/web3.js") as typeof Web3;
export const splToken = require("@solana/spl-token") as typeof SplToken;
export const pmAmmSdk = require("@pm-amm/sdk") as typeof PmAmmSdk;

export type Connection = Web3.Connection;
export type PublicKey = Web3.PublicKey;
export type Keypair = Web3.Keypair;
export type TransactionInstruction = Web3.TransactionInstruction;
export type AccountInfo<T> = Web3.AccountInfo<T>;
export type PmAmmClient = PmAmmSdk.PmAmmClient;
