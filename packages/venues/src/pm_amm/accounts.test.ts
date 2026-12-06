import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  GROUP_DISCRIMINATOR,
  MARKET_DISCRIMINATOR,
  ata,
  decodeGroup,
  decodeMarket,
  groupPda,
  lpPositionPda,
  marketPda,
  mintAuthority,
  mintSupply,
  noMintPda,
  randomId,
  tokenAmount,
  vaultPda,
  yesMintPda,
} from "./accounts.js";
import { PM_AMM_PROGRAM_ID, PROTOCOL_DAO, USDC_MINT } from "./constants.js";
import type { GroupMarketAccount as SdkGroup, MarketAccount as SdkMarket } from "@pm-amm/sdk";
import { pmAmmSdk, splToken, web3 } from "./deps.js";

interface Fixture {
  markets: { address: string; dataBase64: string }[];
  groups: { address: string; dataBase64: string }[];
}
/** Real accounts recorded from devnet (`getProgramAccounts`). */
const fixture = JSON.parse(readFileSync(new URL("./fixtures/devnet-accounts.json", import.meta.url), "utf8")) as Fixture;

const programId = new web3.PublicKey(PM_AMM_PROGRAM_ID);
const usdc = new web3.PublicKey(USDC_MINT.devnet);
// Read-only SDK client; the connection is never used for decoding or PDA math.
const client = pmAmmSdk.PmAmmClient.readOnly({} as never, programId, usdc);

describe("pm_amm accounts — decoding real devnet accounts", () => {
  it("decodes every Market field like the SDK's Anchor coder", () => {
    expect(fixture.markets.length).toBeGreaterThanOrEqual(5);
    for (const f of fixture.markets) {
      const data = Buffer.from(f.dataBase64, "base64");
      const ours = decodeMarket(f.address, data)!;
      const sdk = client.program.coder.accounts.decode("market", data) as SdkMarket;
      expect(ours).not.toBeNull();
      expect(ours.authority).toBe(sdk.authority.toBase58());
      expect(ours.marketId.toString()).toBe(sdk.marketId.toString());
      expect(ours.collateralMint).toBe(sdk.collateralMint.toBase58());
      expect(ours.yesMint).toBe(sdk.yesMint.toBase58());
      expect(ours.noMint).toBe(sdk.noMint.toBase58());
      expect(ours.vault).toBe(sdk.vault.toBase58());
      expect(ours.startTs).toBe(sdk.startTs.toNumber());
      expect(ours.endTs).toBe(sdk.endTs.toNumber());
      expect(ours.lZero.toString()).toBe(sdk.lZero.toString());
      expect(ours.reserveYes.toString()).toBe(sdk.reserveYes.toString());
      expect(ours.reserveNo.toString()).toBe(sdk.reserveNo.toString());
      expect(ours.lastAccrualTs).toBe(sdk.lastAccrualTs.toNumber());
      expect(ours.totalLpShares.toString()).toBe(sdk.totalLpShares.toString());
      expect(ours.resolved).toBe(sdk.resolved);
      expect(ours.winningSide).toBe(sdk.winningSide);
      expect(ours.name).toBe(pmAmmSdk.decodeName(sdk.name).trim());
      expect(ours.initialPriceBps).toBe(sdk.initialPriceBps);
      expect(ours.group ?? web3.PublicKey.default.toBase58()).toBe(sdk.group.toBase58());
      expect(ours.unclaimedExcessYes.toString()).toBe(sdk.unclaimedExcessYes.toString());
      expect(ours.unclaimedExcessNo.toString()).toBe(sdk.unclaimedExcessNo.toString());
    }
  });

  it("decodes GroupMarket like the SDK's Anchor coder", () => {
    expect(fixture.groups.length).toBeGreaterThanOrEqual(1);
    for (const f of fixture.groups) {
      const data = Buffer.from(f.dataBase64, "base64");
      const ours = decodeGroup(f.address, data)!;
      const sdk = client.program.coder.accounts.decode("groupMarket", data) as SdkGroup;
      expect(ours.authority).toBe(sdk.authority.toBase58());
      expect(ours.groupId.toString()).toBe(sdk.groupId.toString());
      expect(ours.endTs).toBe(sdk.endTs.toNumber());
      expect(ours.legCount).toBe(sdk.legCount);
      expect(ours.legs).toEqual(sdk.legs.slice(0, sdk.legCount).map((l) => l.toBase58()));
      expect(ours.resolved).toBe(sdk.resolved);
      expect(ours.winningLeg).toBe(sdk.winningLeg);
      expect(ours.name).toBe(pmAmmSdk.decodeName(sdk.name).trim());
      expect(ours.totalSeededBps).toBe(sdk.totalSeededBps);
    }
  });

  it("rejects anything that is not a current-layout account", () => {
    const m = Buffer.from(fixture.markets[0]!.dataBase64, "base64");
    expect(decodeMarket("x", m.subarray(0, 400))).toBeNull();
    expect(decodeMarket("x", Buffer.alloc(443))).toBeNull();
    expect(decodeGroup("x", m)).toBeNull();
    expect(decodeMarket("x", Buffer.from(fixture.groups[0]!.dataBase64, "base64"))).toBeNull();
    expect(m.subarray(0, 8).equals(MARKET_DISCRIMINATOR)).toBe(true);
    expect(Buffer.from(fixture.groups[0]!.dataBase64, "base64").subarray(0, 8).equals(GROUP_DISCRIMINATOR)).toBe(true);
  });

  it("reads SPL token account / mint fields by offset", () => {
    const mint = web3.Keypair.generate().publicKey;
    const owner = web3.Keypair.generate().publicKey;
    const acct = Buffer.alloc(165);
    mint.toBuffer().copy(acct, 0);
    owner.toBuffer().copy(acct, 32);
    acct.writeBigUInt64LE(123_456_789n, 64);
    expect(tokenAmount(acct)).toBe(123_456_789n);
    expect(tokenAmount(null)).toBe(0n);
    const m = Buffer.alloc(82);
    m.writeUInt32LE(1, 0);
    owner.toBuffer().copy(m, 4);
    m.writeBigUInt64LE(42n, 36);
    expect(mintAuthority(m)).toBe(owner.toBase58());
    expect(mintSupply(m)).toBe(42n);
    expect(mintAuthority(Buffer.alloc(82))).toBeNull();
  });
});

describe("pm_amm accounts — PDA derivation", () => {
  it("re-derives the recorded addresses from on-chain ids", () => {
    for (const f of fixture.markets) {
      const m = decodeMarket(f.address, Buffer.from(f.dataBase64, "base64"))!;
      const market = marketPda(programId, m.marketId);
      expect(market.toBase58()).toBe(f.address);
      expect(yesMintPda(programId, market).toBase58()).toBe(m.yesMint);
      expect(noMintPda(programId, market).toBase58()).toBe(m.noMint);
      expect(vaultPda(programId, market).toBase58()).toBe(m.vault);
    }
    for (const f of fixture.groups) {
      const g = decodeGroup(f.address, Buffer.from(f.dataBase64, "base64"))!;
      expect(groupPda(programId, g.groupId).toBase58()).toBe(f.address);
    }
  });

  it("matches the SDK's helpers, including ids above 2^53", () => {
    const owner = web3.Keypair.generate().publicKey;
    for (const id of [0n, 1n, 281_474_976_710_655n, 14_537_107_638_787_864_767n]) {
      const market = marketPda(programId, id);
      expect(market.equals(client.marketPda(id))).toBe(true);
      expect(groupPda(programId, id).equals(client.groupPda(id))).toBe(true);
      expect(yesMintPda(programId, market).equals(client.yesMint(market))).toBe(true);
      expect(noMintPda(programId, market).equals(client.noMint(market))).toBe(true);
      expect(vaultPda(programId, market).equals(client.marketVault(market))).toBe(true);
      expect(lpPositionPda(programId, market, owner).equals(client.lpPosition(market, owner))).toBe(true);
    }
  });

  it("derives classic-Token ATAs, off-curve owners included (protocol DAO)", () => {
    const dao = new web3.PublicKey(PROTOCOL_DAO);
    expect(ata(usdc, dao).equals(splToken.getAssociatedTokenAddressSync(usdc, dao, true, splToken.TOKEN_PROGRAM_ID))).toBe(true);
  });

  it("random ids are u48", () => {
    for (let i = 0; i < 50; i++) expect(randomId() < 1n << 48n).toBe(true);
  });
});
