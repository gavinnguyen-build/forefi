/** "Use email instead" (no artboard): email → 6-digit code, in the visual language of 01 / 07 / 24. */
import React from "react";
import { KeyboardAvoidingView, Platform, TextInput, View } from "react-native";
import { useAuth } from "@/lib/auth";
import { Btn, Header, Screen, Txt, useBottomPad } from "@/ui/kit";
import { C, F } from "@/ui/theme";

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export default function Email() {
  const auth = useAuth();
  const bottom = useBottomPad(30);
  const [step, setStep] = React.useState<"email" | "code">("email");
  const [email, setEmail] = React.useState("");
  const [code, setCode] = React.useState("");
  const [busy, setBusy] = React.useState(false);
  const [failed, setFailed] = React.useState(false);

  const address = email.trim();
  const ok = step === "email" ? EMAIL.test(address) : code.length === 6;

  const submit = async () => {
    if (!ok || busy) return;
    setFailed(false);
    setBusy(true);
    try {
      if (step === "email") {
        await auth.login("email", address);
        setStep("code");
      } else {
        await auth.verifyEmailCode(code);
        // The root Gate takes it from here.
      }
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
    }
  };

  const helper = failed
    ? step === "email"
      ? "Couldn't send the code. Try again."
      : "That code didn't work. Try again."
    : step === "email"
      ? "We'll email you a 6-digit code."
      : `Enter the code we sent to ${address}.`;

  return (
    <Screen>
      <Header title="Use email" fallback="/sign-in" onBack={step === "code" ? () => { setStep("email"); setCode(""); setFailed(false); } : undefined} />
      <KeyboardAvoidingView behavior={Platform.OS === "ios" ? "padding" : undefined} style={{ flex: 1 }}>
        <View style={{ flex: 1, paddingTop: 8, paddingHorizontal: 20, paddingBottom: bottom, gap: 12 }}>
          <View style={{ height: 48, borderRadius: 16, backgroundColor: C.card, flexDirection: "row", alignItems: "center", paddingHorizontal: 14 }}>
            {step === "email" ? (
              <TextInput
                key="email"
                accessibilityLabel="Email"
                value={email}
                onChangeText={setEmail}
                placeholder="Email"
                placeholderTextColor={C.muted}
                autoCapitalize="none"
                autoCorrect={false}
                autoComplete="email"
                keyboardType="email-address"
                textContentType="emailAddress"
                returnKeyType="send"
                autoFocus
                onSubmitEditing={() => void submit()}
                style={{ flex: 1, height: 48, color: C.text, fontFamily: F.body, fontSize: 16 }}
              />
            ) : (
              <TextInput
                key="code"
                accessibilityLabel="6-digit code"
                value={code}
                onChangeText={(t) => setCode(t.replace(/\D/g, "").slice(0, 6))}
                placeholder="6-digit code"
                placeholderTextColor={C.muted}
                keyboardType="number-pad"
                textContentType="oneTimeCode"
                autoComplete="one-time-code"
                maxLength={6}
                autoFocus
                onSubmitEditing={() => void submit()}
                style={{ flex: 1, height: 48, color: C.text, fontFamily: F.body, fontSize: 16 }}
              />
            )}
          </View>
          <Txt s={13} c={failed ? C.noText : C.muted} style={{ paddingHorizontal: 4 }} accessibilityLiveRegion="polite">
            {helper}
          </Txt>
          <View style={{ flex: 1 }} />
          <Btn label={step === "email" ? "Send code" : "Continue"} loading={busy} disabled={!ok} onPress={() => void submit()} />
        </View>
      </KeyboardAvoidingView>
    </Screen>
  );
}
