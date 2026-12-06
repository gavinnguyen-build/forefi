/**
 * Raw account decoding and PDA derivation for the pm-AMM program.
 * Layouts: `anchor/programs/pm_amm/src/state.rs` @ d5b407b6 (see docs/venues/pm_amm.md).
 * Decoding by offset keeps reads independent of Anchor and cheap for the ~10k
 * devnet accounts; `accounts.test.ts` cross-checks against the SDK's Anchor coder.
 */
import { createHash } from "node:crypto";
import { GROUP_ACCOUNT_SIZE, MARKET_ACCOUNT_SIZE, MAX_GROUP_LEGS } from "./constants.js";
import { web3, splToken, type PublicKey } from "./deps.js";
import type { PoolState } from "./math.js";

const DEFAULT_PUBKEY = "11111111111111111111111111111111";

const discriminator = (name: string): Buffer => createHash("sha256").update(`account:${name}`).digest().subarray(0, 8);
export const MARKET_DISCRIMINATOR = discriminator("Market");
export const GROUP_DISCRIMINATOR = discriminator("GroupMarket");

export interface MarketAccount extends PoolState {
  address: string;
  authority: string;
  marketId: bigint;
  collateralMint: string;
  yesMint: string;
  noMint: string;
  vault: string;
  startTs: number;
  totalYesDistributed: bigint;
  totalNoDistributed: bigint;
  /** 0 unresolved, 1 YES, 2 NO */
  winningSide: number;
  name: string;
  initialPriceBps: number;
  /** GroupMarket PDA this leg belongs to; null = standalone. */
  group: string | null;
  unclaimedExcessYes: bigint;
  unclaimedExcessNo: bigint;
}

export interface GroupAccount {
  address: string;
  authority: string;
  groupId: bigint;
  startTs: number;
  endTs: number;
  legCount: number;
  /** length = legCount; null = slot not attached yet. */
  legs: (string | null)[];
  resolved: boolean;
  /** 255 = unresolved or cancelled. */
  winningLeg: number;
  name: string;
  totalSeededBps: number;
}

const pk = (b: Buffer, o: number): string => new web3.PublicKey(b.subarray(o, o + 32)).toBase58();
const u128 = (b: Buffer, o: number): bigint => b.readBigUInt64LE(o) | (b.readBigUInt64LE(o + 8) << 64n);
const i64 = (b: Buffer, o: number): number => Number(b.readBigInt64LE(o));
function fixedName(b: Buffer, o: number, len: number): string {
  const raw = b.subarray(o, o + len);
  const end = raw.indexOf(0);
  return new TextDecoder().decode(end >= 0 ? raw.subarray(0, end) : raw).trim();
}

/** null when `data` is not a current-layout Market account. */
export function decodeMarket(address: string, data: Buffer | Uint8Array): MarketAccount | null {
  const b = Buffer.isBuffer(data) ? data : Buffer.from(data);
  if (b.length !== MARKET_ACCOUNT_SIZE || !b.subarray(0, 8).equals(MARKET_DISCRIMINATOR)) return null;
  const group = pk(b, 381);
  return {
    address,
    authority: pk(b, 8),
    marketId: b.readBigUInt64LE(40),
    collateralMint: pk(b, 48),
    yesMint: pk(b, 80),
    noMint: pk(b, 112),
    vault: pk(b, 144),
    startTs: i64(b, 176),
    endTs: i64(b, 184),
    lZero: u128(b, 192),
    reserveYes: u128(b, 208),
    reserveNo: u128(b, 224),
    lastAccrualTs: i64(b, 240),
    totalYesDistributed: b.readBigUInt64LE(280),
    totalNoDistributed: b.readBigUInt64LE(288),
    totalLpShares: u128(b, 296),
    resolved: b[312] !== 0,
    winningSide: b[313]!,
    name: fixedName(b, 315, 64),
    initialPriceBps: b.readUInt16LE(379),
    group: group === DEFAULT_PUBKEY ? null : group,
    unclaimedExcessYes: b.readBigUInt64LE(413),
    unclaimedExcessNo: b.readBigUInt64LE(421),
  };
}

export function decodeGroup(address: string, data: Buffer | Uint8Array): GroupAccount | null {
  const b = Buffer.isBuffer(data) ? data : Buffer.from(data);
  if (b.length !== GROUP_ACCOUNT_SIZE || !b.subarray(0, 8).equals(GROUP_DISCRIMINATOR)) return null;
  const legCount = Math.min(b[64]!, MAX_GROUP_LEGS);
  const legs: (string | null)[] = [];
  for (let i = 0; i < legCount; i++) {
    const leg = pk(b, 65 + 32 * i);
    legs.push(leg === DEFAULT_PUBKEY ? null : leg);
  }
  return {
    address,
    authority: pk(b, 8),
    groupId: b.readBigUInt64LE(40),
    startTs: i64(b, 48),
    endTs: i64(b, 56),
    legCount,
    legs,
    resolved: b[1089] !== 0,
    winningLeg: b[1090]!,
    name: fixedName(b, 1092, 64),
    totalSeededBps: b.readUInt32LE(1156),
  };
}

/** SPL token account → amount (0n when the account is missing or not a token account). */
export function tokenAmount(data: Buffer | Uint8Array | null | undefined): bigint {
  if (!data || data.length < 72) return 0n;
  const b = Buffer.isBuffer(data) ? data : Buffer.from(data);
  return b.readBigUInt64LE(64);
}
/** SPL mint → supply. */
export function mintSupply(data: Buffer | Uint8Array | null | undefined): bigint {
  if (!data || data.length < 44) return 0n;
  const b = Buffer.isBuffer(data) ? data : Buffer.from(data);
  return b.readBigUInt64LE(36);
}
/** SPL mint → mint authority (null when none). */
export function mintAuthority(data: Buffer | Uint8Array | null | undefined): string | null {
  if (!data || data.length < 36) return null;
  const b = Buffer.isBuffer(data) ? data : Buffer.from(data);
  return b.readUInt32LE(0) === 1 ? pk(b, 4) : null;
}

// ───────────────────────── PDAs ─────────────────────────

function u64le(id: bigint): Buffer {
  const b = Buffer.alloc(8);
  b.writeBigUInt64LE(id);
  return b;
}
const find = (programId: PublicKey, seeds: (Buffer | Uint8Array)[]): PublicKey =>
  web3.PublicKey.findProgramAddressSync(seeds, programId)[0];

export const marketPda = (programId: PublicKey, marketId: bigint): PublicKey =>
  find(programId, [Buffer.from("market"), u64le(marketId)]);
export const groupPda = (programId: PublicKey, groupId: bigint): PublicKey =>
  find(programId, [Buffer.from("group"), u64le(groupId)]);
export const yesMintPda = (programId: PublicKey, market: PublicKey): PublicKey =>
  find(programId, [Buffer.from("yes_mint"), market.toBuffer()]);
export const noMintPda = (programId: PublicKey, market: PublicKey): PublicKey =>
  find(programId, [Buffer.from("no_mint"), market.toBuffer()]);
export const vaultPda = (programId: PublicKey, market: PublicKey): PublicKey =>
  find(programId, [Buffer.from("vault"), market.toBuffer()]);
export const lpPositionPda = (programId: PublicKey, market: PublicKey, owner: PublicKey): PublicKey =>
  find(programId, [Buffer.from("lp"), market.toBuffer(), owner.toBuffer()]);

/** Classic-Token ATA; owners may be PDAs (DAO, vault-launched market authorities). */
export const ata = (mint: PublicKey, owner: PublicKey): PublicKey =>
  splToken.getAssociatedTokenAddressSync(mint, owner, true);

/** Random u48 id like the SDK's `randomU48` (unpredictable, fits a JS number). */
export function randomId(): bigint {
  const bytes = new Uint8Array(6);
  crypto.getRandomValues(bytes);
  let n = 0n;
  for (const x of bytes) n = (n << 8n) | BigInt(x);
  return n;
}
