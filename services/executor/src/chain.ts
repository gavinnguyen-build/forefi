import { type AddressLookupTableAccount, Connection, PublicKey, SendTransactionError, VersionedTransaction } from "@solana/web3.js";
import type { LookupResolver } from "./signer/inspect.js";

/** One account as the cluster sees it (null = does not exist). */
export interface AccountState {
  lamports: bigint;
  /** The program that owns the account. */
  owner: string;
  data: Buffer;
}
export interface Simulation {
  before: (AccountState | null)[];
  after: (AccountState | null)[];
}

export type TxStatus = { state: "confirmed" } | { state: "failed"; error: string } | { state: "pending" } | { state: "not_found" };

/** The broadcast was rejected before reaching the network (simulation failed): nothing was sent. */
export class PreflightError extends Error {
  constructor(
    message: string,
    readonly logs?: string[],
  ) {
    super(message);
    this.name = "PreflightError";
  }
}

/** Everything the executor needs from a Solana cluster. Tests use a fake. */
export interface Chain {
  readonly cluster: "mainnet" | "devnet";
  /** Sum of the owner's token accounts for a mint, in base units. */
  getTokenBalance(owner: string, mint: string): Promise<bigint>;
  /** Broadcasts a signed transaction; returns its signature. */
  sendRaw(signedBase64: string): Promise<string>;
  getSignatureStatus(signature: string): Promise<TxStatus>;
  isBlockhashValid(blockhash: string): Promise<boolean>;
  getLatestBlockhash(): Promise<string>;
  getLookupTables(tables: PublicKey[]): Promise<AddressLookupTableAccount[]>;
  /**
   * Simulates the transaction — nothing is broadcast — and reports the given accounts
   * (all of them must be accounts of the transaction) before and after it.
   * Throws when the simulation fails or cannot run.
   */
  simulate(txBase64: string, accounts: string[]): Promise<Simulation>;
}

export class RpcChain implements Chain {
  readonly connection: Connection;
  constructor(
    readonly cluster: "mainnet" | "devnet",
    rpcUrl: string,
  ) {
    this.connection = new Connection(rpcUrl, "confirmed");
  }

  async getTokenBalance(owner: string, mint: string): Promise<bigint> {
    const res = await this.connection.getParsedTokenAccountsByOwner(new PublicKey(owner), { mint: new PublicKey(mint) }, "confirmed");
    let total = 0n;
    for (const acc of res.value) {
      const parsed = acc.account.data.parsed as { info?: { tokenAmount?: { amount?: string } } } | undefined;
      const amount = parsed?.info?.tokenAmount?.amount;
      if (amount) total += BigInt(amount);
    }
    return total;
  }

  async sendRaw(signedBase64: string): Promise<string> {
    try {
      return await this.connection.sendRawTransaction(Buffer.from(signedBase64, "base64"), { skipPreflight: false, maxRetries: 3 });
    } catch (err) {
      if (err instanceof SendTransactionError) throw new PreflightError(err.message, err.logs ?? undefined);
      throw err;
    }
  }

  async getSignatureStatus(signature: string): Promise<TxStatus> {
    const res = await this.connection.getSignatureStatuses([signature], { searchTransactionHistory: true });
    const st = res.value[0];
    if (!st) return { state: "not_found" };
    if (st.err) return { state: "failed", error: JSON.stringify(st.err) };
    if (st.confirmationStatus === "confirmed" || st.confirmationStatus === "finalized") return { state: "confirmed" };
    return { state: "pending" };
  }

  async isBlockhashValid(blockhash: string): Promise<boolean> {
    const res = await this.connection.isBlockhashValid(blockhash, { commitment: "processed" });
    return res.value;
  }

  async getLatestBlockhash(): Promise<string> {
    return (await this.connection.getLatestBlockhash("confirmed")).blockhash;
  }

  async simulate(txBase64: string, accounts: string[]): Promise<Simulation> {
    const tx = VersionedTransaction.deserialize(Buffer.from(txBase64, "base64"));
    const keys = accounts.map((a) => new PublicKey(a));
    const before: (AccountState | null)[] = [];
    for (let i = 0; i < keys.length; i += 100) {
      for (const info of await this.connection.getMultipleAccountsInfo(keys.slice(i, i + 100), "confirmed")) {
        before.push(info && info.lamports > 0 ? { lamports: BigInt(info.lamports), owner: info.owner.toBase58(), data: Buffer.from(info.data) } : null);
      }
    }
    // sigVerify off: the transaction is not signed yet (so the blockhash may be replaced).
    const sim = await this.connection.simulateTransaction(tx, { sigVerify: false, replaceRecentBlockhash: true, commitment: "confirmed", accounts: { encoding: "base64", addresses: accounts } });
    if (sim.value.err) throw new Error(`simulation failed: ${JSON.stringify(sim.value.err)}`);
    const post = sim.value.accounts;
    if (!post || post.length !== accounts.length) throw new Error("simulation returned no account states");
    const after = post.map((a) => {
      const data = a?.data?.[0];
      return a && a.lamports > 0 && typeof data === "string" ? { lamports: BigInt(a.lamports), owner: a.owner, data: Buffer.from(data, "base64") } : null;
    });
    return { before, after };
  }

  async getLookupTables(tables: PublicKey[]): Promise<AddressLookupTableAccount[]> {
    const out: AddressLookupTableAccount[] = [];
    for (const key of tables) {
      const res = await this.connection.getAddressLookupTable(key);
      if (res.value) out.push(res.value);
    }
    return out;
  }
}

/** The clusters in use: mainnet always; devnet only when pm-AMM runs there. */
export interface Chains {
  mainnet: Chain;
  devnet?: Chain;
}

/** pm-AMM transactions go to devnet when PM_AMM_CLUSTER=devnet; everything else is mainnet. */
export function chainForVenue(chains: Chains, venue: string, pmAmmCluster: "devnet" | "mainnet"): Chain {
  if (venue === "pm_amm" && pmAmmCluster === "devnet" && chains.devnet) return chains.devnet;
  return chains.mainnet;
}

/** Resolves lookup tables from whichever cluster has them. */
export function lookupResolver(chains: Chains): LookupResolver {
  return async (tables) => {
    const found = new Map<string, AddressLookupTableAccount>();
    for (const chain of [chains.mainnet, chains.devnet]) {
      if (!chain) continue;
      const missing = tables.filter((t) => !found.has(t.toBase58()));
      if (missing.length === 0) break;
      try {
        for (const t of await chain.getLookupTables(missing)) found.set(t.key.toBase58(), t);
      } catch {
        // try the next cluster; an unresolved table makes the inspection refuse
      }
    }
    return [...found.values()];
  };
}
