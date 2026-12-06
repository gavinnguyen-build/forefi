/** Designed blocks reused across the trade screens: Buy success (12) and the three edge states (35). */
import React from "react";
import { Pressable, View } from "react-native";
import type { ApiErrorBody, Outcome } from "@forefi/shared-types";
import { C, sideColor } from "@/ui/theme";
import { Btn, Fi, Txt } from "@/ui/kit";
import { Icon } from "@/ui/icons";
import { cents, shares, usd } from "@/lib/format";
import { sideLabel } from "./flow";

/** "You're in!" — success state of 12 Buy. */
export function YoureIn({ sharesFilled, outcome, onShare, onDone }: { sharesFilled: string; outcome: Outcome; onShare: () => void; onDone: () => void }) {
  return (
    <View style={{ alignItems: "center", gap: 14, paddingTop: 24, paddingBottom: 8 }}>
      <Fi w={168} />
      <Txt w="display" s={30} center>
        You're in!
      </Txt>
      <Txt s={15} c={C.text2} center>
        {shares(sharesFilled)} {sideLabel(outcome)} shares
      </Txt>
      <View style={{ flexDirection: "row", gap: 10, alignSelf: "stretch" }}>
        <Btn label="Share" kind="muted" h={52} fs={15} onPress={onShare} style={{ flex: 1 }} />
        <Btn label="Done" kind="purple" h={52} fs={15} onPress={onDone} style={{ flex: 1 }} />
      </View>
    </View>
  );
}

const card = { backgroundColor: C.card, borderRadius: 24, padding: 18, alignItems: "center", gap: 10 } as const;

/** The three cards of 35 Edge states, picked by error code. */
export function EdgeState({ error, outcome, busy, onAddMoney, onCancel, onStillIn, onSimilar }: { error: ApiErrorBody; outcome: Outcome; busy?: boolean; onAddMoney: () => void; onCancel: () => void; onStillIn: () => void; onSimilar: () => void }) {
  if (error.code === "insufficient_balance")
    return (
      <View style={card}>
        <Fi w={96} />
        <Txt w="display" s={22} center>
          Need {usd(error.need, { trimZero: true })} more
        </Txt>
        <Txt s={14} c={C.text2} center>
          Balance {usd(error.balance, { trimZero: true })} · bet {usd(error.bet, { trimZero: true })}
        </Txt>
        <Btn label="Add money" h={48} fs={15} onPress={onAddMoney} style={{ alignSelf: "stretch" }} />
      </View>
    );
  if (error.code === "price_moved")
    return (
      <View style={card}>
        <Txt w="display" s={22} center>
          Price moved to {cents(error.newPrice)}
        </Txt>
        <Txt s={14} c={C.text2} center>
          You'd get {shares(error.newShares)} shares instead of {shares(error.oldShares)}
        </Txt>
        <View style={{ flexDirection: "row", gap: 8, alignSelf: "stretch" }}>
          <Btn label="Cancel" kind="muted" h={48} fs={15} onPress={onCancel} disabled={busy} style={{ flex: 1 }} />
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Still in"
            disabled={busy}
            onPress={onStillIn}
            style={({ pressed }) => ({ flex: 1, height: 48, borderRadius: 14, backgroundColor: sideColor(outcome), alignItems: "center", justifyContent: "center", opacity: busy ? 0.45 : pressed ? 0.8 : 1 })}
          >
            <Txt s={15} w="bold" c={C.night}>
              Still in
            </Txt>
          </Pressable>
        </View>
      </View>
    );
  return (
    <View style={card}>
      <View style={{ width: 44, height: 44, borderRadius: 22, backgroundColor: C.noTint, alignItems: "center", justifyContent: "center" }}>
        <Icon name="blocked" size={22} color={C.noText} />
      </View>
      <Txt w="display" s={22} center>
        Not open in your region
      </Txt>
      <Pressable accessibilityRole="link" accessibilityLabel="See similar markets" onPress={onSimilar} hitSlop={14}>
        <Txt s={15} w="semi" c={C.purpleText}>
          See similar markets
        </Txt>
      </Pressable>
    </View>
  );
}
