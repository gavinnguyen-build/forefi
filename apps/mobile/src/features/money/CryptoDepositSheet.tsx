/**
 * Crypto deposit: the one place outside Settings → Advanced where an address is
 * shown, because the person has to see it to pay. Built from the 12 Buy sheet.
 */
import React from "react";
import { Modal, Pressable, View } from "react-native";
import * as Clipboard from "expo-clipboard";
import QRCode from "react-native-qrcode-svg";
import { useQuery } from "@tanstack/react-query";
import type { DepositIntent } from "@forefi/shared-types";
import { api } from "@/lib/api";
import { Txt } from "@/ui/kit";
import { Sheet, haptic } from "@/ui/trade";
import { C } from "@/ui/theme";

/** Polls a deposit every 5s until it settles. */
export function useDepositStatus(intent: DepositIntent | null) {
  return useQuery({
    queryKey: ["deposit", intent?.id ?? ""],
    queryFn: () => api.deposit(intent!.id),
    enabled: !!intent,
    initialData: intent ?? undefined,
    staleTime: 0,
    refetchInterval: (q) => (q.state.data && (q.state.data.status === "pending" || q.state.data.status === "processing") ? (intent?.demo ? 1_500 : 5_000) : false),
  });
}

export function CryptoDepositSheet({ intent, amountLabel, onClose, onDone }: { intent: DepositIntent | null; amountLabel: string; onClose: () => void; onDone: () => void }) {
  const status = useDepositStatus(intent);
  const [copied, setCopied] = React.useState(false);
  const state = status.data?.status;
  const address = intent?.address ?? null;

  const done = React.useRef(onDone);
  done.current = onDone;
  React.useEffect(() => {
    if (intent && state === "done") done.current();
  }, [intent, state]);

  React.useEffect(() => {
    if (!copied) return;
    const t = setTimeout(() => setCopied(false), 1500);
    return () => clearTimeout(t);
  }, [copied]);

  const copy = async () => {
    if (!address) return;
    await Clipboard.setStringAsync(address);
    haptic("success");
    setCopied(true);
  };

  const dead = state === "failed" || state === "expired";

  return (
    <Modal visible={!!intent} transparent animationType="slide" statusBarTranslucent onRequestClose={onClose}>
      <Sheet onDismiss={onClose} gap={16}>
        <Txt w="display" s={44} center lh={1} style={{ letterSpacing: -1, paddingTop: 6 }}>
          {amountLabel}
        </Txt>
        {address ? (
          <>
            <View style={{ alignSelf: "center", padding: 14, borderRadius: 20, backgroundColor: C.text }}>
              <QRCode value={address} size={176} color={C.night} backgroundColor={C.text} />
            </View>
            <View style={{ backgroundColor: C.cardHi, borderRadius: 16, paddingVertical: 8, paddingLeft: 14, paddingRight: 8, flexDirection: "row", alignItems: "center", gap: 10 }}>
              <Txt s={14} c={C.text2} numberOfLines={1} ellipsizeMode="middle" selectable style={{ flex: 1 }}>
                {address}
              </Txt>
              <Pressable accessibilityRole="button" accessibilityLabel="Copy address" onPress={() => void copy()} hitSlop={4} style={({ pressed }) => ({ height: 40, paddingHorizontal: 14, borderRadius: 12, backgroundColor: C.purple, alignItems: "center", justifyContent: "center", opacity: pressed ? 0.8 : 1 })}>
                <Txt s={14} w="semi" c={C.white}>
                  {copied ? "Copied" : "Copy"}
                </Txt>
              </Pressable>
            </View>
          </>
        ) : null}
        <Txt s={14} c={C.text2} center lh={1.45}>
          {intent?.demo ? "Demo address. Nothing to send: your balance fills in a few seconds." : "Send any token from any network. It lands as dollars in your balance."}
        </Txt>
        <Txt s={13} c={dead ? C.noText : C.muted} center accessibilityLiveRegion="polite">
          {dead ? "This one ran out. Close and start again." : state === "processing" ? "Got it. Adding to your balance…" : "Waiting for your money…"}
        </Txt>
      </Sheet>
    </Modal>
  );
}
