# Privy — verified integration notes (sign once, then one-tap trading)

Verified on 2026-12-07 against docs.privy.io (`llms.txt`, `llms-full.txt`), the npm registry, PyPI, the
`privy-io/python-sdk` source and privy.io/pricing. Anything not confirmed from one of those is marked
**UNVERIFIED**. Code blocks are copied from the docs unless labelled "adapted".

## Summary

- The current feature is called **signers** (docs still say "session signers" in places). A signer is a
  **key quorum** (wrapping your app's P-256 **authorization key**) that the user adds to their embedded
  wallet, optionally scoped by a **policy**. The older **delegated actions** API is the previous interface.
- Client grant: `useSigners().addSigners({address, signers: [{signerId, policyIds}]})` from `@privy-io/expo`.
  Revoke: `useSigners().removeSigners({address})` (removes **all** signers).
- Server: `POST https://api.privy.io/v1/wallets/{wallet_id}/rpc` with `method: signTransaction` or
  `signAndSendTransaction`, Basic auth (app id : app secret), `privy-app-id` header and a
  `privy-authorization-signature` header. With `@privy-io/node` this is
  `privy.wallets().solana().signTransaction / signAndSendTransaction(walletId, {..., authorization_context})`.
- Policies are default-deny, evaluated per instruction in the TEE. Solana supports program-ID allowlists,
  System `Transfer` and SPL Token instruction fields (recipient, amount, mint), Anchor-IDL-decoded args and
  accounts, and time windows. **Rolling / daily aggregate caps are Ethereum-only** — enforce them in our backend.
- Fees: Privy can sponsor Solana fees natively (`sponsor: true`, paid from gas credits), or we run our own fee payer.
- Access token: ES256 JWT, `iss = privy.io`, `aud = app id`, `sub = Privy DID`, ~1 hour expiry.
  JWKS at `https://auth.privy.io/api/v1/apps/<app-id>/jwks.json`.
- `@privy-io/expo` needs a **development build** (no Expo Go) and does **not** support web.
- Signers, policies and native gas sponsorship all require **TEE execution** (the default for apps that have
  not opted into on-device execution).

## Feature naming (current vs deprecated)

| Name | Status | Evidence |
| - | - | - |
| **Signers** (`useSigners`, `addSigners`, `removeSigners`) | Current | `wallets/using-wallets/signers/*` |
| "Session signers" | Same feature, older wording still in docs text, recipe URLs and the example file `session-signers.tsx` | signers quickstart, remove-signers page |
| **Delegated actions** (`useDelegatedActions`, `useHeadlessDelegatedActions`, `delegateWallet`, revoke wallets) | Previous interface. The TEE migration guide lists it as a breaking change: "use the `useSessionSigner` hook instead of the previous `useDelegatedActions` hook", and migrating "will reset all delegations and you will need to re-enable these delegated permissions using signers" | `recipes/tee-wallet-migration-guide` |
| `@privy-io/server-auth` | **Deprecated on npm**: "use @privy-io/node instead" | npm registry |
| `@privy-io/node` | Current server SDK | npm registry, `basics/nodeJS/setup` |

Notes:
- The `delegated: true` flag on a wallet linked account is still the marker for "has a signer".
- The quickstart text mentions an `addSessionSigner` method in two accordions, while every code sample and
  the reference page use `addSigners`. Treat `addSigners` as authoritative.
- The migration guide names the hook `useSessionSigner(s)` but its own code sample imports `useSigners`.
  Use `useSigners`.
- The React Native installation page's description mentions `@privy-io/react-native-auth`, but the install
  command and every import use `@privy-io/expo`. Use `@privy-io/expo`.

Ownership model: owners have full control of a wallet; signers act within a policy. For "our business acts
on behalf of a user", the user is the **owner** and our key quorum is an **additional signer**
(`controls/common-use-cases/delegation`).

## Client grant & revoke (code)

One-time dashboard setup (signers quickstart):

```sh
openssl ecparam -name prime256v1 -genkey -noout -out private.pem && \
openssl ec -in private.pem -pubout -out public.pem
```

Register the public key under **Authorization keys → New key → Register key quorum instead**, threshold 1.
Save the key quorum `id` — this is the `signerId`. (Alternatively the dashboard's "Create new key" generates
the keypair and shows the private key once. Privy never stores the private key.)

Grant (Expo):

```tsx
import {useSigners} from '@privy-io/expo';

const {addSigners} = useSigners();
// Call this method after a user logs in and has an embedded wallet
await addSigners({
    address: 'insert-user-embedded-wallet-address',
    signers: [{
        signerId: 'insert-key-quorum-id-from-step-2',
        // policyIds: [] means the signer has full permission
        policyIds: ['insert-policy-id']
    }]
})
```

Signature: `addSigners: async ({address: string, signers: {signerId: string, policyIds: string[]}[]}) => Promise<{user: PrivyUser}>`

- `policyIds` is optional. If omitted or empty, **no policy applies to the signer** — always pass one.
- "At this time, each signer can only have one override policy."

Revoke (Expo):

```tsx
import {usePrivy, useSigners, type PrivyEmbeddedWalletAccount} from '@privy-io/expo';

function RemoveSessionSignersButton() {
  const {user} = usePrivy();
  const {removeSigners} = useSigners();

  const delegatedWallet = user.linked_accounts.find(
    (account): account is PrivyEmbeddedWalletAccount =>
      account.type === 'wallet' && account.delegated
  );

  const onRevoke = async () => {
    if (!delegatedWallet) return;
    await removeSigners({address: delegatedWallet.address});
  };
  // ...
}
```

Signature: `removeSigners: async ({address: string}) => Promise<{user: PrivyUser}>`. It removes **all**
signers on the wallet; the Expo SDK has no per-signer removal (Swift/Android do). Server-side add/remove is
a `PATCH /v1/wallets/{wallet_id}` with `additional_signers`, which must be signed by the wallet owner (the user).

UNVERIFIED: whether `addSigners` shows any Privy UI in Expo. The docs say the Expo SDK has no built-in UI for
signing/sending transactions; assume we must render our own consent screen.

## Policy engine for Solana

Semantics (`controls/policies/overview`):
- Policy = `{version: '1.0', name, chain_type: 'solana', rules: Rule[]}`; rule = `{name, method, conditions[], action: 'ALLOW' | 'DENY'}`.
- A rule fires when **all** its conditions hold. `DENY` beats `ALLOW`. If nothing matches, the result is `DENY`.
- A method with no rule is denied. Solana methods: `signTransaction`, `signAndSendTransaction`,
  `signMessage`, `exportPrivateKey`, or `*`.
- "Every instruction in a Solana transaction is evaluated against the rules of the policy. Every instruction
  must evaluate to an `ALLOW` action for the transaction to be allowed."
- Enforced inside the enclave. For sign-and-broadcast calls, simulation runs **before** policy evaluation, so
  a failing simulation masks a policy violation.
- Operators: `eq, neq, lt, lte, gt, gte, in, in_condition_set, contains, starts_with, ends_with`. `in` takes
  up to 100 values; use a condition set beyond that. String comparisons are case-sensitive. Numbers are
  compared in base units (lamports, token base units).

Solana field sources:

| `field_source` | Fields |
| - | - |
| `solana_program_instruction` | `programId` |
| `solana_system_program_instruction` | `instructionName`, `Transfer.to`, `Transfer.from`, `Transfer.lamports` |
| `solana_token_program_instruction` | `instructionName`; `Transfer.{source,destination,authority,amount}`; `TransferChecked.{source,destination,authority,amount}` (the docs example also uses `TransferChecked.mint`); `Burn.*`, `MintTo.*`, `CloseAccount.{account,destination,authority}`, `InitializeAccount3.*` |
| `solana_instruction_data` | Anchor-IDL-decoded `instruction_name`, `discriminator`, `<ix>.args.<arg>`, `<ix>.accounts.<account>`. Needs an `idl` (Anchor >= 0.30 format, <= 32 KB each, 128 KB per policy) and must be paired with a `programId` condition |
| `system` | `current_unix_timestamp` (time-bound / expiry) |
| `message` | `content`, `byte_length` for `signMessage` |

What is expressible: program allowlist/denylist, SOL transfer recipient allowlist and per-instruction lamport
cap, SPL transfer mint / amount cap / destination, custom program argument and account constraints via IDL,
expiry or time window, blocking key export.

### Example policy (adapted from the docs' Solana examples)

(a) allow only specific program IDs, and (b) deny transfers to non-allowlisted addresses. There is no
"not in" operator, so (b) relies on default-deny: the System and Token programs are deliberately **absent**
from the program allowlist, and transfers are only allowed by rules that pin the recipient. Rules are
duplicated per method because a method with no rule is denied.

```json
{
  "version": "1.0",
  "name": "forefi-trading-signer",
  "chain_type": "solana",
  "rules": [
    {
      "name": "Allowlisted programs",
      "method": "signTransaction",
      "conditions": [
        {
          "field_source": "solana_program_instruction",
          "field": "programId",
          "operator": "in",
          "value": [
            "ComputeBudget111111111111111111111111111111",
            "JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4",
            "<DFLOW_PROGRAM_ID>",
            "<PM_AMM_PROGRAM_ID>"
          ]
        }
      ],
      "action": "ALLOW"
    },
    {
      "name": "SOL transfers only to allowlisted recipients, max 0.01 SOL",
      "method": "signTransaction",
      "conditions": [
        {
          "field_source": "solana_system_program_instruction",
          "field": "Transfer.lamports",
          "operator": "lte",
          "value": "10000000"
        },
        {
          "field_source": "solana_system_program_instruction",
          "field": "Transfer.to",
          "operator": "in",
          "value": ["<ALLOWLISTED_ADDRESS_1>", "<ALLOWLISTED_ADDRESS_2>"]
        }
      ],
      "action": "ALLOW"
    },
    {
      "name": "USDC transfers only to allowlisted token accounts, max 500 USDC",
      "method": "signTransaction",
      "conditions": [
        {
          "field_source": "solana_token_program_instruction",
          "field": "TransferChecked.mint",
          "operator": "eq",
          "value": "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v"
        },
        {
          "field_source": "solana_token_program_instruction",
          "field": "TransferChecked.amount",
          "operator": "lte",
          "value": "500000000"
        },
        {
          "field_source": "solana_token_program_instruction",
          "field": "TransferChecked.destination",
          "operator": "in",
          "value": ["<ALLOWLISTED_USDC_TOKEN_ACCOUNT>"]
        }
      ],
      "action": "ALLOW"
    },
    {
      "name": "Signer expires 2027-01-01",
      "method": "*",
      "conditions": [
        {
          "field_source": "system",
          "field": "current_unix_timestamp",
          "operator": "gte",
          "value": "1798761600"
        }
      ],
      "action": "DENY"
    },
    {
      "name": "Never export the key",
      "method": "exportPrivateKey",
      "conditions": [],
      "action": "DENY"
    }
  ]
}
```

If the executor uses `signAndSendTransaction`, repeat the three ALLOW rules with that method. Program IDs for
DFlow and pm_amm are placeholders — fill them from `docs/venues/`. Create the policy in the dashboard
(**Wallet infrastructure → Policies**) or with `POST /v1/policies`.

Open points on this example (test on devnet before relying on them):
- UNVERIFIED: that `TransferChecked.destination` is the destination **token account** rather than the owner
  wallet. That is the SPL instruction's meaning; the docs do not spell it out.
- UNVERIFIED: whether a `*` rule with `DENY` combines with method-specific `ALLOW` rules the way the example
  assumes. The docs only show `*` next to `exportPrivateKey`.
- UNVERIFIED: handling of the Associated Token Account program, Token-2022 and Memo instructions. They are
  not in the field tables; allowlisting them is by `programId` only.

### Limits — what is NOT expressible

- **Daily / rolling aggregate caps on Solana.** Stateful policies (aggregations) support only
  `eth_signTransaction` and `eth_signUserOperation`. Per-user daily USD caps must live in our backend.
  Even on EVM they are "designed for disaster prevention", updated after signing, max 10 per app, window 1–72 h.
- **USD-denominated limits.** Values are compared in raw base units; there is no price oracle.
- **Address Lookup Tables.** "Solana policy evaluation does not support resolving addresses from ALTs." A
  condition that must inspect an address stored in an ALT fails and the transaction is rejected. Rules that
  only check `programId`, `instructionName`, amounts or time work with ALT transactions. Jupiter routes
  normally use ALTs, so keep allowlisted recipients in the static account keys.
- **Per-transaction "total value" cap.** Caps are per matching instruction, not summed over the transaction.
- **"Not in allowlist" as an explicit DENY.** Only `in` / `neq` exist; use default-deny as above.
- UNVERIFIED: whether inner (CPI) instructions are evaluated. The docs only talk about the transaction's
  instructions. Assume top-level only: a program-ID allowlist does not constrain where an allowlisted
  program sends funds unless an IDL rule pins the relevant accounts. The executor must build every
  transaction itself and never sign client-supplied bytes.
- One override policy per signer. Template variables are not supported in `solana_instruction_data` conditions.

## Server signing (code, endpoints, credentials)

Credentials:

| Credential | Where from | Used for |
| - | - | - |
| App ID | Dashboard → App settings → Basics | `privy-app-id` header, Basic auth username, JWT `aud` |
| App secret | same | Basic auth password (server only) |
| App **client ID** | Dashboard → app clients | Required by `PrivyProvider` on mobile |
| Authorization private key (P-256) | generated by us / shown once in dashboard | Produces `privy-authorization-signature` |
| Key quorum ID | Dashboard → Authorization keys | `signerId` passed to `addSigners` |
| Policy ID | Dashboard → Policies or `POST /v1/policies` | `policyIds` passed to `addSigners` |

REST (from the docs):

```bash
curl --request POST https://api.privy.io/v1/wallets/<wallet_id>/rpc \
-u "<your-privy-app-id>:<your-privy-app-secret>" \
-H "privy-app-id: <your-privy-app-id>" \
-H "privy-authorization-signature: <authorization-signature-for-request>" \
-H 'Content-Type: application/json' \
-d '{
    "method": "signAndSendTransaction",
    "caip2": "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp",
    "sponsor": true,
    "params": {
        "transaction": "insert-base-64-encoded-serialized-transaction",
        "encoding": "base64"
    }
}'
```

- `signTransaction` body: `{"method": "signTransaction", "params": {"transaction": "<base64>", "encoding": "base64"}}`
  → `{"method": "signTransaction", "data": {"signed_transaction": "<base64>", "encoding": "base64"}}`.
- `signAndSendTransaction` requires `caip2` (mainnet `solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp`, devnet
  `solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1`). Optional: `sponsor`, `reference_id` (<= 64 chars, unique,
  echoed in webhooks), `optimistic_broadcast`. Returns `data.hash`, `data.caip2`, `transaction_id`,
  `signed_transaction`.
- Other headers: `privy-idempotency-key` (<= 256 chars, 24 h window), `privy-request-expiry` (Unix ms),
  `x-privy-skip-simulation: true`. Multiple authorization signatures are comma-separated.
- The RPC endpoint is synchronous and returns after **broadcast**, not confirmation; it does not retry.
- Idempotency caveat for `/rpc`: 4xx **and 5xx** responses are cached and replayed for the same key, so retry
  after a server error with a new key. Policy violations are the exception.
- With TEE execution, a recent blockhash of `11111111111111111111111111111111` lets Privy fill it in
  (shown in the Swift/Android docs; UNVERIFIED for the server API).

Node SDK (`@privy-io/node`), copied from the Kamino recipe — this is the pattern for our executor:

```ts
import {PrivyClient} from '@privy-io/node';

const privy = new PrivyClient({appId: 'insert-your-app-id', appSecret: 'insert-your-app-secret'});

const signResponse = await privy
  .wallets()
  .solana()
  .signTransaction(walletId, {
    transaction: serializedTx, // base64 wire transaction
    authorization_context: {
      authorization_private_keys: [AUTH_KEY_PRIVATE]
    }
  });
// then broadcast signResponse.signed_transaction through our own RPC
```

Sign and send:

```ts
const {hash} = await privy.wallets().solana().signAndSendTransaction('insert-wallet-id', {
  caip2: 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp', // Mainnet
  transaction: Buffer.from(transaction.serialize()).toString('base64'),
  sponsor: true,
});
```

- `authorization_context` also accepts `user_jwts`, `sign_functions` (KMS) and precomputed `signatures`.
- `idempotency_key` is passed inside the same input object (shown for Ethereum `sendTransaction`).
- The docs disagree on the Node response field: `signedTransaction` on the sign-a-transaction page versus
  `signed_transaction` in the Kamino recipe and REST reference. Check the SDK types.
- Python SDK equivalent: `client.wallets.solana.sign_and_send_transaction(wallet_id, serialized_transaction, caip2=...)`,
  with `request_options=PrivyRequestOptions(authorization_context=AuthorizationContext(authorization_private_keys=[...]))`.

Recommendation for CLAUDE.md rule 6 (write state to DB before sending): use `signTransaction` plus our own
broadcast and confirmation loop, with a per-order `privy-idempotency-key`.

## Fee payer

Option A — Privy native sponsorship ("App pays"):
- Dashboard → **Fee sponsorship** → turn on **Sponsor gas fees**, select Solana under supported chains, then
  pass `sponsor: true` on `signAndSendTransaction`. Solana mainnet and devnet are supported.
- "A Privy-managed fee payer wallet funded with SOL covers fees. The fee payer updates the transaction's
  `feePayer` field and latest blockhash."
- Billing: prepaid credits (a saved payment method is required to sponsor on mainnet) or postpaid on
  Enterprise. Cost is network fee plus a convenience fee. Requires TEE execution.
- Sponsoring from the client needs a separate dashboard toggle; otherwise only server requests are sponsored.
- `sponsor` is documented only on `signAndSendTransaction`, not `signTransaction`.
- Abuse warning: ATA rent refunds go to the account owner, not the fee payer. Jupiter adds `CloseAccount`
  automatically; Privy recommends stripping it and routing sponsored transactions through the backend.

Option B — our own fee payer (documented under "Sponsoring transactions on Solana"):
1. Build the message with `payerKey: new PublicKey(feePayerAddress)`.
2. Get the user's signature.
3. Backend verifies the transaction, signs with the fee payer keypair (`transaction.sign([feePayerWallet])`)
   and broadcasts.

The documented client flow for step 2 signs the serialized message on-device:

```js
const serializedMessage = Buffer.from(transaction.message.serialize()).toString('base64');
const provider = await embeddedWallet.getProvider();
const { signature: serializedUserSignature } = await provider.request({
  method: 'signMessage',
  params: { message: serializedMessage }
});
const userSignature = Buffer.from(serializedUserSignature, 'base64');
transaction.addSignature(new PublicKey(embeddedWallet.address), userSignature);
```

UNVERIFIED: that the **server** `signTransaction` RPC partially signs a transaction whose fee payer is not
the user's wallet. Every server example uses the user's wallet as payer. This is the path we want for
one-tap trading, so test it on devnet first; if it fails, fall back to Option A.

## Auth verification in Python

Token facts (`authentication/user-authentication/access-tokens`):
- ES256 JWT. Claims: `sid` (session id), `sub` (Privy DID, `did:privy:...`), `iss` (`privy.io`), `aud` (app id),
  `app_client_id` (client id, or `root`), `iat`, `exp` (generally 1 hour after issue).
- Sent as `Authorization: Bearer <token>` (mobile has no cookies).
- Verification key: Dashboard → App settings → Basics → "Verify with key instead" (PEM), or JWKS at
  `https://auth.privy.io/api/v1/apps/<app-id>/jwks.json`. The Python SDK fetches
  `https://api.privy.io/v1/apps/<app-id>/jwks.json`.
- The docs page calls the key "a standard Ed25519 public key" but the algorithm is ES256 and the SDK loads
  an EC P-256 key. Treat it as P-256.
- The docs have no Python sample for token verification. The official `privy-client` package (0.12.0,
  Python >= 3.10) exports `verify_access_token` in `src/privy/lib/auth.py`.

Using the SDK helper (adapted from the SDK source signature
`verify_access_token(*, access_token, app_id, verification_key) -> VerifyAccessTokenResponse`):

```python
from privy.lib.auth import verify_access_token  # defined in src/privy/lib/auth.py

claims = verify_access_token(
    access_token=token,
    app_id=PRIVY_APP_ID,
    verification_key=PRIVY_JWT_VERIFICATION_KEY,  # PEM string from the dashboard
)
user_did = claims.user_id      # `sub`
session_id = claims.session_id  # `sid`
```

Equivalent with PyJWT (adapted from the docs' `jose` / `jsonwebtoken` samples):

```python
import jwt  # PyJWT[crypto]
from fastapi import Depends, HTTPException
from fastapi.security import HTTPAuthorizationCredentials, HTTPBearer

bearer = HTTPBearer()

def current_user_did(creds: HTTPAuthorizationCredentials = Depends(bearer)) -> str:
    try:
        payload = jwt.decode(
            creds.credentials,
            PRIVY_JWT_VERIFICATION_KEY.replace("\\n", "\n"),
            algorithms=["ES256"],
            issuer="privy.io",
            audience=PRIVY_APP_ID,
        )
    except jwt.PyJWTError as exc:
        raise HTTPException(status_code=401, detail="invalid auth token") from exc
    return payload["sub"]
```

Also check `app_client_id` if we only accept tokens from the mobile client.

Looking up the wallet server-side (`signers/use-signers`, `querying-users`):

```python
user = client.users.get("insert-user-did")

wallets_with_signers = [
    account
    for account in user.linked_accounts
    if account.type == "wallet"
    and getattr(account, "id", None) is not None
    and getattr(account, "delegated", False)
]
```

```bash
curl --request GET https://auth.privy.io/api/v1/users/<user-did> \
-u "<your-privy-app-id>:<your-privy-app-secret>" \
-H "privy-app-id: <your-privy-app-id>"
```

- Filter `linked_accounts` on `type == "wallet"`, embedded (`wallet_client_type == "privy"`), Solana
  (`chain_type == "solana"`), `delegated == true`. `address` is the Solana address, `id` is the wallet ID
  for `/v1/wallets/{id}/rpc`.
- The user-object reference says wallet `id` is "Null if the wallet is not delegated", so read the wallet ID
  **after** `addSigners` succeeds.
- The snake_case names `chain_type` / `wallet_client_type` are inferred from the REST convention; the
  reference documents the camelCase React names. UNVERIFIED — check a real response and save it as a fixture.
- Other lookups: `client.users.get_by_wallet_address(address=...)`, `POST https://auth.privy.io/api/v1/users/wallet/address`.
- Identity tokens (`useIdentityToken().getIdentityToken()` in Expo) carry linked accounts and avoid the
  user lookup round-trip.

## Expo setup

Versions (npm, 2026-12-07): `@privy-io/expo` 0.81.0, `@privy-io/expo-native-extensions` 0.0.13 (exact peer),
`@privy-io/node` 0.43.0, `@privy-io/react-auth` 3.52.2, `@privy-io/server-auth` 1.32.5 (deprecated).
TEE execution needs `@privy-io/expo` >= 0.54.0.

Requirements: iOS and Android only ("Web is not supported"); a development build with the **New
Architecture** enabled — "it does not run in Expo Go".

```bash
npx expo install @privy-io/expo expo-application expo-linking expo-secure-store expo-web-browser react-native-webview react-native-quick-crypto react-native-nitro-modules react-native-quick-base64 expo-apple-authentication react-native-passkeys @privy-io/expo-native-extensions
```

On RN 0.81+ / Expo SDK 54+ you may omit `expo-apple-authentication`, `react-native-passkeys` and
`@privy-io/expo-native-extensions` if those features are never called. Other npm peers: `react-native-quick-crypto ^1.0.0`,
`react-native-passkeys ^0.4.0`; `viem` and `permissionless` are optional.

Polyfills — one import, first in the entry file (replaces the older `fast-text-encoding`,
`react-native-get-random-values`, `@ethersproject/shims`, `expo-crypto` setup; it never sets `Buffer`):

```js
// entrypoint.js
import '@privy-io/expo/polyfills';
import 'expo-router/entry';
```

```json
{ "main": "entrypoint.js" }
```

Also set `"moduleResolution": "Bundler"` in `tsconfig.json`. The docs include a `metro.config.js` resolver
that disables package exports for `isows` and `zustand` and forces the browser build of `jose`.

Provider with automatic Solana wallet creation:

```tsx
<PrivyProvider
    appId="your-privy-app-id"
    clientId="your-privy-app-client-id"
    config={{
        embedded: {
            solana: {
                createOnLogin: 'users-without-wallets',
            },
        },
    }}
>
    {children}
</PrivyProvider>
```

`createOnLogin`: `'all-users' | 'users-without-wallets' | 'off'` (default off). Manual creation:
`const {create} = useEmbeddedSolanaWallet(); await create();`. Gate everything on `usePrivy().isReady`.
An app client (client ID, allowed URL schemes, allowed app identifiers / bundle ID) must be configured in
the dashboard for mobile.

Login hooks (all from `@privy-io/expo`):
- Email OTP: `const {sendCode, loginWithCode} = useLoginWithEmail();` → `sendCode({email})`, `loginWithCode({code, email})`.
- Google: `const {login, state} = useLoginWithOAuth(); await login({provider: 'google'});` — requires allowed
  URL schemes in the dashboard.
- Apple: `login({provider: 'apple'})` uses native Sign in with Apple on iOS (needs `expo-apple-authentication`,
  `ios.usesAppleSignIn: true`, the plugin entry, and the **Bundle ID** as Client ID in the dashboard). It falls
  back to the web flow on Android.

Access token for our API (docs sample):

```tsx
const privy = createPrivyClient({
  appId: '<your-privy-app-id>',
  clientId: '<your-privy-app-client-id>'
});
const accessToken = await privy.getAccessToken();
```

UNVERIFIED: `usePrivy().getAccessToken` in the Expo SDK — the docs show it for React only.

On-device signing (withdrawals, CLAUDE.md rule 2):

```js
import {useEmbeddedSolanaWallet} from '@privy-io/expo';

const { wallets } = useEmbeddedSolanaWallet();
const provider = await wallets[0].getProvider();

const { signedTransaction } = await provider.request({
  method: 'signTransaction',
  params: { transaction }, // legacy Transaction or VersionedTransaction (@solana/web3.js)
});

// or sign and broadcast
const { signature } = await provider.request({
  method: 'signAndSendTransaction',
  params: { transaction, connection }, // connection: Connection from @solana/web3.js
});
```

"The Expo SDK does not support built-in UIs for signing transactions" — we own the confirmation UI.
`signMessage` takes `{message}` (base64 in the fee payer example).

Web: `@privy-io/expo` has no web / react-native-web support. A web build needs `@privy-io/react-auth`, which
has the same `useSigners` API (`addSigners` / `removeSigners`) and `useSignAndSendTransaction` from
`@privy-io/react-auth/solana`.

## Limits

Pricing (privy.io/pricing, Developer plan):
- **Free: 0–499 MAU**, with "50K signatures and $1M transaction volume for free every month".
- Core $299/month up to 2,500 MAU; Scale $499/month up to 9,999 MAU; Enterprise custom.
- Beyond 10,000 MAU or 50,000 signatures: $2,000 base, $0.05 per extra MAU, $0.01 per extra signature.
- A "signature" is any signing request, including `signMessage`, `signTransaction`, `signAndSendTransaction`.
- The feature matrix lists delegated access to wallets, policy engine, key quorum approvals, native gas
  sponsorship and webhooks. UNVERIFIED which of these are excluded from the free tier, if any.
- At 500 MAU without a paid plan, new users can no longer sign up.
- Gas sponsorship credits are bought separately; they are not part of the free tier.

Technical limits:
- REST rate limits exist per endpoint and return HTTP 429; **numeric limits are not published** (UNVERIFIED).
  Use exponential backoff with jitter.
- `in` operator: 100 values. IDL: 32 KB each, 128 KB per policy. One override policy per signer.
- Access token lifetime about 1 hour. Idempotency keys last 24 hours.
- No ALT address resolution in policies; no Solana stateful aggregations.

## Sources (URLs)

- https://docs.privy.io/llms.txt and https://docs.privy.io/llms-full.txt
- https://docs.privy.io/wallets/using-wallets/signers/overview
- https://docs.privy.io/wallets/using-wallets/signers/quickstart
- https://docs.privy.io/wallets/using-wallets/signers/configure-signers
- https://docs.privy.io/wallets/using-wallets/signers/add-signers
- https://docs.privy.io/wallets/using-wallets/signers/remove-signers
- https://docs.privy.io/wallets/using-wallets/signers/use-signers
- https://docs.privy.io/controls/common-use-cases/delegation
- https://docs.privy.io/recipes/tee-wallet-migration-guide
- https://docs.privy.io/controls/policies/overview
- https://docs.privy.io/controls/policies/example-policies/solana
- https://docs.privy.io/controls/policies/example-policies/solana-idls
- https://docs.privy.io/controls/policies/example-policies/timebound
- https://docs.privy.io/controls/policies/stateful-policies
- https://docs.privy.io/api-reference/policies/create
- https://docs.privy.io/wallets/using-wallets/solana/sign-a-transaction
- https://docs.privy.io/wallets/using-wallets/solana/send-a-transaction
- https://docs.privy.io/api-reference/wallets/solana/sign-transaction
- https://docs.privy.io/api-reference/wallets/solana/sign-and-send-transaction
- https://docs.privy.io/api-reference/authorization-signatures
- https://docs.privy.io/api-reference/idempotency-keys
- https://docs.privy.io/controls/authorization-keys/using-owners/sign/signing-on-the-server
- https://docs.privy.io/basics/nodeJS/setup
- https://docs.privy.io/basics/python/setup
- https://docs.privy.io/basics/rest-api/setup
- https://docs.privy.io/recipes/yield/kamino-guide
- https://docs.privy.io/wallets/gas-and-asset-management/gas/overview
- https://docs.privy.io/wallets/gas-and-asset-management/gas/setup
- https://docs.privy.io/wallets/gas-and-asset-management/gas/solana
- https://docs.privy.io/wallets/gas-and-asset-management/gas/security
- https://docs.privy.io/wallets/gas-and-asset-management/gas/transaction-handling
- https://docs.privy.io/authentication/user-authentication/access-tokens
- https://docs.privy.io/authentication/user-authentication/login-methods/oauth
- https://docs.privy.io/authentication/user-authentication/login-methods/email
- https://docs.privy.io/user-management/users/the-user-object
- https://docs.privy.io/user-management/users/managing-users/querying-users
- https://docs.privy.io/user-management/users/identity-tokens
- https://docs.privy.io/basics/react-native/installation
- https://docs.privy.io/basics/react-native/setup
- https://docs.privy.io/basics/react-native/quickstart
- https://docs.privy.io/basics/react-native/advanced/automatic-wallet-creation
- https://docs.privy.io/basics/react-native/advanced/setup-apple-login
- https://docs.privy.io/wallets/wallets/create/create-a-wallet
- https://docs.privy.io/recipes/dashboard/optimizing
- https://www.privy.io/pricing
- https://registry.npmjs.org/@privy-io/expo/latest (and `@privy-io/node`, `@privy-io/server-auth`, `@privy-io/react-auth`)
- https://pypi.org/project/privy-client/ and https://github.com/privy-io/python-sdk (`src/privy/lib/auth.py`)
