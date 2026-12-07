/** 32 Withdraw — design/Withdraw.dc.html */
import React from "react";
import { Modal, Platform, Pressable, ScrollView, TextInput, View } from "react-native";
import * as Clipboard from "expo-clipboard";
import * as LocalAuthentication from "expo-local-authentication";
import { api } from "@/lib/api";
import { useAuth } from "@/lib/auth";
import { toMicros, usd } from "@/lib/format";
import { refreshMoney, useWallet } from "@/lib/queries";
import { Btn, Header, Screen, Txt, goBack, useBottomPad } from "@/ui/kit";
import { Icon } from "@/ui/icons";
import { Keypad, Sheet, applyKey, haptic } from "@/ui/trade";
import { C, F } from "@/ui/theme";
import { Gradient, MethodRow, Tile, errText } from "@/features/money/parts";

/** Shape check only (base58, 32–44 chars); the API validates the destination for real. */
const ADDRESS = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

/** Withdrawals always need Face ID (or the device passcode where there is no biometric). */
async function confirmOnDevice(prompt: string): Promise<"ok" | "failed" | "unavailable"> {
  if (Platform.OS === "web") return "ok"; // no biometric prompt on web; signing below is still done by the person
  const level = await LocalAuthentication.getEnrolledLevelAsync();
  if (level === LocalAuthentication.SecurityLevel.NONE) return "unavailable";
  const res = await LocalAuthentication.authenticateAsync({ promptMessage: prompt });
  return res.success ? "ok" : "failed";
}

const dollars = (amount: string) => `$${amount.replace(/\B(?=(\d{3})+(?!\d))/g, ",")}`;

export default function Withdraw() {
  const auth = useAuth();
  const wallet = useWallet();
  const bottom = useBottomPad(30);
  const available = wallet.data?.balance.available ?? null;

  const [amount, setAmount] = React.useState("0");
  const [keypad, setKeypad] = React.useState(false);
  const [address, setAddress] = React.useState("");
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const [sent, setSent] = React.useState(false);

  const micros = BigInt(toMicros(amount));
  const over = available != null && micros > BigInt(available);
  const to = address.trim();

  React.useEffect(() => {
    if (!sent) return;
    const t = setTimeout(() => goBack("/wallet"), 1400);
    return () => clearTimeout(t);
  }, [sent]);

  const paste = async () => {
    const text = (await Clipboard.getStringAsync()).trim();
    if (text) setAddress(text);
  };

  const submit = async () => {
    setError(null);
    if (micros <= 0n) return setKeypad(true);
    if (available == null) return setError("Still loading your balance. Try again.");
    if (over) return setError(`You have ${usd(available)} available.`);
    if (!ADDRESS.test(to)) return setError("Check the address and try again.");
    setBusy(true);
    try {
      const face = await confirmOnDevice(`Withdraw ${dollars(amount)}`);
      if (face === "unavailable") return setError("Set up Face ID or a passcode to withdraw.");
      if (face === "failed") return setError("Face ID didn't go through. Try again.");
      const intent = await api.withdraw(micros.toString(), to);
      // Demo mode: simulated, the demo balance is already debited — nothing to sign or send.
      if (!intent.demo) {
        const [signed] = await auth.signTransactions([intent.toSign.base64]);
        if (!signed) throw new Error("not signed");
        await api.withdrawSigned(intent.id, signed);
      }
      refreshMoney();
      haptic("success");
      setSent(true);
    } catch (e) {
      haptic("error");
      setError(errText(e, "Couldn't withdraw. Try again."));
    } finally {
      setBusy(false);
    }
  };

  const sub = sent ? `${dollars(amount)} is on its way.` : (error ?? (available != null ? `${usd(available)} available` : " "));

  return (
    <Screen>
      <Header title="Withdraw" fallback="/wallet" />
      <ScrollView contentContainerStyle={{ flexGrow: 1, paddingTop: 8, paddingHorizontal: 20, paddingBottom: bottom, gap: 18 }} keyboardShouldPersistTaps="handled">
        <Pressable accessibilityRole="button" accessibilityLabel={`Amount, ${dollars(amount)}`} accessibilityHint="Changes the amount" onPress={() => setKeypad(true)} style={{ paddingTop: 28, paddingBottom: 8, alignItems: "center", gap: 6 }}>
          <Txt w="display" s={64} lh={1} c={micros > 0n ? C.text : C.faint} style={{ letterSpacing: -1 }}>
            {dollars(amount)}
          </Txt>
          <Txt s={14} c={sent ? C.yes : error || over ? C.noText : C.muted} center accessibilityLiveRegion="polite">
            {sub}
          </Txt>
        </Pressable>
        <Txt s={13} w="semi" c={C.muted}>
          Send to
        </Txt>
        <View accessibilityRole="radiogroup" style={{ backgroundColor: C.card, borderRadius: 20 }}>
          <MethodRow
            title="Debit card"
            sub="Coming soon"
            selected={false}
            disabled
            tile={
              <Tile bg={C.cardHi}>
                <Icon name="card" size={20} />
              </Tile>
            }
          />
          <MethodRow title="Crypto wallet" sub="USDC on Solana · instant" selected last tile={<Gradient w={40} h={40} r={12} diagonal />} />
        </View>
        <View style={{ height: 50, borderRadius: 14, backgroundColor: C.card, flexDirection: "row", alignItems: "center", gap: 10, paddingLeft: 14, paddingRight: 8 }}>
          <TextInput
            accessibilityLabel="Address to send to"
            value={address}
            onChangeText={(t) => {
              setAddress(t);
              setError(null);
            }}
            placeholder="Address"
            placeholderTextColor={C.faint}
            selectionColor={C.purple}
            autoCapitalize="none"
            autoCorrect={false}
            spellCheck={false}
            style={{ flex: 1, height: 50, color: C.text, fontFamily: F.body, fontSize: 15, paddingVertical: 0 }}
          />
          <Pressable accessibilityRole="button" accessibilityLabel="Paste address" onPress={() => void paste()} hitSlop={5} style={({ pressed }) => ({ height: 34, paddingHorizontal: 14, borderRadius: 11, backgroundColor: C.cardHi, alignItems: "center", justifyContent: "center", opacity: pressed ? 0.8 : 1 })}>
            <Txt s={13} w="semi">
              Paste
            </Txt>
          </Pressable>
        </View>
        <View style={{ flex: 1 }} />
        <Btn label="Withdraw with Face ID" h={58} bold loading={busy} disabled={sent} left={<Icon name="faceid" size={22} color={C.white} />} onPress={() => void submit()} />
      </ScrollView>

      <Modal visible={keypad} transparent animationType="slide" statusBarTranslucent onRequestClose={() => setKeypad(false)}>
        <Sheet onDismiss={() => setKeypad(false)}>
          <View style={{ alignItems: "center", gap: 6, paddingTop: 6 }}>
            <Txt w="display" s={52} lh={1} style={{ letterSpacing: -1 }}>
              {dollars(amount)}
            </Txt>
            <Txt s={14} c={over ? C.noText : C.muted}>
              {available != null ? `${usd(available)} available` : " "}
            </Txt>
          </View>
          <Keypad
            onKey={(k) => {
              setError(null);
              setAmount((a) => applyKey(a, k));
            }}
          />
          <Btn label="Done" onPress={() => setKeypad(false)} />
        </Sheet>
      </Modal>
    </Screen>
  );
}
