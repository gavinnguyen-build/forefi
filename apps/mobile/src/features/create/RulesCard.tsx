/** The rule as a compact table (Yes if · Checked at · Source · Trading stops · Settles) + "Full rules" behind a tap. */
import React from "react";
import { Pressable, View } from "react-native";
import type { CrewSettledBy } from "@forefi/shared-types";
import { C } from "@/ui/theme";
import { Txt } from "@/ui/kit";
import { Icon } from "@/ui/icons";
import { ruleRows } from "./ruleRows";

export function RulesCard({ settledBy, tradingStops, resultBy, fullText, fallbackSource }: { settledBy: CrewSettledBy | null | undefined; tradingStops: string; resultBy?: string | null; fullText?: string | null; fallbackSource?: string | null }) {
  const [open, setOpen] = React.useState(false);
  const rows = ruleRows(settledBy, { tradingStops, resultBy }, fallbackSource);
  return (
    <View style={{ backgroundColor: C.card, borderRadius: 18, paddingHorizontal: 16, paddingTop: 4, paddingBottom: fullText ? 0 : 4 }}>
      {rows.map((r, i) => (
        <View key={r.label} accessible accessibilityLabel={`${r.label}: ${r.value}`} style={[{ flexDirection: "row", justifyContent: "space-between", alignItems: "center", gap: 16, paddingVertical: 12, minHeight: 46 }, i < rows.length - 1 || fullText ? { borderBottomWidth: 1, borderBottomColor: C.line } : null]}>
          <Txt s={15} c={C.text2}>
            {r.label}
          </Txt>
          <Txt s={15} w="semi" c={i === 0 && r.label === "Yes if" ? C.yes : C.text} style={{ flexShrink: 1, textAlign: "right" }}>
            {r.value}
          </Txt>
        </View>
      ))}
      {fullText ? (
        <>
          <Pressable accessibilityRole="button" accessibilityLabel={open ? "Hide full rules" : "Full rules"} accessibilityState={{ expanded: open }} onPress={() => setOpen((v) => !v)} style={({ pressed }) => ({ flexDirection: "row", alignItems: "center", justifyContent: "space-between", minHeight: 48, opacity: pressed ? 0.7 : 1 })}>
            <Txt s={15} w="semi" c={C.purpleText}>
              Full rules
            </Txt>
            <View style={{ transform: [{ rotate: open ? "-90deg" : "90deg" }] }}>
              <Icon name="chevron" size={16} color={C.purpleText} />
            </View>
          </Pressable>
          {open ? (
            <Txt s={14} c={C.text2} lh={1.45} selectable style={{ paddingBottom: 14 }}>
              {fullText}
            </Txt>
          ) : null}
        </>
      ) : null}
    </View>
  );
}
