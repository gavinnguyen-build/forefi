/** 02 Add money — design/Deposit.dc.html */
import React from "react";
import { Modal, Pressable, ScrollView, View } from "react-native";
import { router, useLocalSearchParams } from "expo-router";
import * as WebBrowser from "expo-web-browser";
import type { DepositIntent, DepositMethod } from "@forefi/shared-types";
import { api } from "@/lib/api";
import { useAuth } from "@/lib/auth";
import { refreshMoney } from "@/lib/queries";
import { toMicros } from "@/lib/format";
import { Btn, Chip, Header, Screen, Txt, goBack, useBottomPad } from "@/ui/kit";
import { Icon } from "@/ui/icons";
import { Keypad, Sheet, applyKey } from "@/ui/trade";
import { C } from "@/ui/theme";
import { CryptoDepositSheet, useDepositStatus } from "@/features/money/CryptoDepositSheet";
import { Gradient, MethodRow, Tile, errText } from "@/features/money/parts";

const AMOUNTS = ["50", "100", "200"] as const;
/** Bounds for a typed amount, in dollars. */
const MIN_USD = 5n;
const MAX_USD = 10_000n;

const dollarsLabel = (amount: string) => `$${amount.replace(/\B(?=(\d{3})+(?!\d))/g, ",")}`;

export default function Deposit() {
  const { onboarding } = useLocalSearchParams<{ onboarding?: string }>();
  const starting = onboarding === "1";
  const auth = useAuth();
  const bottom = useBottomPad(30);

  const [amount, setAmount] = React.useState<string>("100");
  /** The "Custom" chip is on: the amount was typed on the keypad. */
  const [custom, setCustom] = React.useState(false);
  const [keypad, setKeypad] = React.useState(false);
  /** The first key after opening the keypad replaces the amount instead of appending to it. */
  const fresh = React.useRef(false);
  const openKeypad = () => {
    setCustom(true);
    setError(null);
    fresh.current = true;
    setKeypad(true);
  };
  const [method, setMethod] = React.useState<DepositMethod>("apple_pay");
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  /** A card / Apple Pay payment we are waiting on. */
  const [paying, setPaying] = React.useState<DepositIntent | null>(null);
  /** The crypto sheet. */
  const [crypto, setCrypto] = React.useState<DepositIntent | null>(null);

  const next = React.useCallback(() => {
    if (starting) router.push("/onboarding/one-tap" as never);
    else goBack("/wallet");
  }, [starting]);

  /** Back is always back. During get-started the step before Add money is sign-in (canvas: 02 → 01). */
  const back = React.useCallback(() => {
    if (!starting) return goBack("/wallet");
    if (router.canGoBack()) return router.back();
    void auth.logout().finally(() => router.replace("/sign-in" as never));
  }, [starting, auth]);

  const finish = React.useCallback(() => {
    setCrypto(null);
    setPaying(null);
    refreshMoney();
    next();
  }, [next]);

  const payment = useDepositStatus(paying);
  const payState = paying ? payment.data?.status : undefined;
  React.useEffect(() => {
    if (payState === "done") finish();
    else if (payState === "failed" || payState === "expired") {
      setPaying(null);
      setError("That didn't go through. Try again.");
    }
  }, [payState, finish]);

  const dollars = dollarsLabel(amount);
  const micros = BigInt(toMicros(amount));
  const tooSmall = micros < MIN_USD * 1_000_000n;
  const tooBig = micros > MAX_USD * 1_000_000n;
  const bounds = tooSmall ? `Minimum $${MIN_USD}` : tooBig ? `Maximum $${MAX_USD.toLocaleString("en-US")}` : null;
  const label = method === "apple_pay" ? `Pay ${dollars} with Apple Pay` : method === "card" ? `Pay ${dollars} with card` : `Add ${dollars} with crypto`;

  const pay = async () => {
    setError(null);
    setPaying(null);
    setBusy(true);
    try {
      if (bounds) return openKeypad();
      const intent = await api.depositIntent(method, micros.toString());
      if (method === "crypto") {
        if (!intent.address) throw new Error("no address");
        setCrypto(intent);
        return;
      }
      // Demo mode: simulated, nothing to pay — the API credits the demo balance after a short moment.
      // Otherwise a hosted checkout when the API hands one out, else the in-app funding sheet.
      if (intent.demo) {
        /* nothing to open */
      } else if (intent.url) await WebBrowser.openBrowserAsync(intent.url);
      else await auth.fund(String(amount), method);
      setPaying(intent);
    } catch (e) {
      setError(errText(e, "Couldn't start that. Try again."));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Screen>
      <Header title="Add money" onBack={back} />
      <ScrollView contentContainerStyle={{ flexGrow: 1, paddingTop: 8, paddingHorizontal: 20, paddingBottom: bottom, gap: 18 }} keyboardShouldPersistTaps="handled">
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`Amount, ${dollars}`}
          accessibilityHint="Type another amount"
          onPress={openKeypad}
          style={{ paddingTop: 28, paddingBottom: 8, alignItems: "center", gap: 6 }}
        >
          <Txt w="display" s={64} lh={1} c={micros > 0n ? C.text : C.faint} style={{ letterSpacing: -1 }}>
            {dollars}
          </Txt>
          <Txt s={14} c={error || bounds ? C.noText : C.muted} center accessibilityLiveRegion="polite">
            {error ?? bounds ?? (paying ? (paying.demo ? "Demo payment, nothing is charged…" : "Waiting for your payment…") : "Arrives in seconds")}
          </Txt>
        </Pressable>
        <View style={{ flexDirection: "row", gap: 8 }}>
          {AMOUNTS.map((a) => (
            <Chip
              key={a}
              label={`$${a}`}
              selected={!custom && a === amount}
              onPress={() => {
                setCustom(false);
                setError(null);
                setAmount(a);
              }}
            />
          ))}
          <Chip
            label="Custom"
            selected={custom}
            onPress={openKeypad}
          />
        </View>
        <View accessibilityRole="radiogroup" style={{ backgroundColor: C.card, borderRadius: 20 }}>
          <MethodRow
            title="Apple Pay"
            selected={method === "apple_pay"}
            onPress={() => setMethod("apple_pay")}
            tile={
              <Tile bg={C.text}>
                <Icon name="apple" size={20} color={C.night} />
              </Tile>
            }
          />
          <MethodRow
            title="Debit card"
            selected={method === "card"}
            onPress={() => setMethod("card")}
            tile={
              <Tile bg={C.cardHi}>
                <Icon name="card" size={20} />
              </Tile>
            }
          />
          <MethodRow title="Crypto" sub="Any token, any chain" selected={method === "crypto"} onPress={() => setMethod("crypto")} last tile={<Gradient w={40} h={40} r={12} diagonal />} />
        </View>
        <View style={{ flex: 1 }} />
        <View style={{ gap: 12 }}>
          <Btn label={label} kind="light" h={58} bold loading={busy} disabled={!!bounds} onPress={() => void pay()} />
          {starting ? <Btn label="Skip" kind="text" h={48} r={16} fs={15} disabled={busy} onPress={next} /> : null}
        </View>
      </ScrollView>
      <Modal visible={keypad} transparent animationType="slide" statusBarTranslucent onRequestClose={() => setKeypad(false)}>
        <Sheet onDismiss={() => setKeypad(false)}>
          <View style={{ alignItems: "center", gap: 6, paddingTop: 6 }}>
            <Txt w="display" s={52} lh={1} c={micros > 0n ? C.text : C.faint} style={{ letterSpacing: -1 }}>
              {dollars}
            </Txt>
            <Txt s={14} c={bounds ? C.noText : C.muted}>
              {bounds ?? "Arrives in seconds"}
            </Txt>
          </View>
          <Keypad
            onKey={(k) => {
              setError(null);
              const start = fresh.current && k !== "del" ? "0" : null;
              fresh.current = false;
              setAmount((a) => applyKey(start ?? a, k));
            }}
          />
          <Btn label="Done" disabled={!!bounds} onPress={() => setKeypad(false)} />
        </Sheet>
      </Modal>
      <CryptoDepositSheet intent={crypto} amountLabel={dollars} onClose={() => setCrypto(null)} onDone={finish} />
    </Screen>
  );
}
