/** 01 Sign in — design/SignIn.dc.html */
import React from "react";
import { View } from "react-native";
import { router } from "expo-router";
import { useAuth, type LoginMethod } from "@/lib/auth";
import { Btn, Fi, Logo, Screen, Txt, useBottomPad } from "@/ui/kit";
import { GoogleG, Icon } from "@/ui/icons";
import { C } from "@/ui/theme";

export default function SignIn() {
  const auth = useAuth();
  const bottom = useBottomPad(40);
  const [busy, setBusy] = React.useState<LoginMethod | null>(null);
  const [failed, setFailed] = React.useState(false);

  const go = async (method: "apple" | "google") => {
    setFailed(false);
    setBusy(method);
    try {
      await auth.login(method);
      // The root Gate takes it from here.
    } catch {
      setFailed(true);
    } finally {
      setBusy(null);
    }
  };

  return (
    <Screen>
      <View style={{ flex: 1, paddingHorizontal: 24, paddingBottom: bottom, alignItems: "center", justifyContent: "flex-end", gap: 28 }}>
        <View style={{ flex: 1, alignItems: "center", justifyContent: "center", gap: 20 }}>
          <Fi w={220} />
          <Logo w={200} />
          <Txt s={17} c={C.text2}>
            Call it before it happens.
          </Txt>
        </View>
        <View style={{ width: "100%", gap: 12 }}>
          {failed ? (
            <Txt s={14} c={C.noText} center accessibilityLiveRegion="polite">
              That didn't work. Try again.
            </Txt>
          ) : null}
          <Btn label="Continue with Apple" kind="light" loading={busy === "apple"} disabled={busy !== null} left={<Icon name="apple" size={20} color={C.night} />} onPress={() => void go("apple")} />
          <Btn label="Continue with Google" kind="ghost" loading={busy === "google"} disabled={busy !== null} left={<GoogleG size={18} />} onPress={() => void go("google")} />
          <Btn label="Use email instead" kind="text" h={48} r={16} fs={15} fg={C.text2} disabled={busy !== null} onPress={() => router.push("/email" as never)} />
        </View>
        <Txt s={13} c={C.muted}>
          18+ only · Terms · Privacy
        </Txt>
      </View>
    </Screen>
  );
}
