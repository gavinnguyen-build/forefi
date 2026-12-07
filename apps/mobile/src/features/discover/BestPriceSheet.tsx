/** "Best price" on a market page: what you pay on each side and how the order is placed. No venue names (rule 10). */
import React from "react";
import { Modal, View } from "react-native";
import { GestureHandlerRootView } from "react-native-gesture-handler";
import type { MarketLite } from "@forefi/shared-types";
import { C } from "@/ui/theme";
import { Btn, Txt } from "@/ui/kit";
import { Sheet } from "@/ui/trade";
import { cents } from "@/lib/format";

/** Whether the sheet has anything to say (a price on at least one side). */
export const hasPrices = (m: MarketLite | undefined) => !!m && (m.yesPrice != null || m.noPrice != null);

function Line({ label, value, color = C.text, last }: { label: string; value: string; color?: string; last?: boolean }) {
  return (
    <View style={[{ flexDirection: "row", justifyContent: "space-between", alignItems: "center", paddingVertical: 13, minHeight: 48 }, last ? null : { borderBottomWidth: 1, borderBottomColor: C.line }]}>
      <Txt s={15} c={C.text2}>
        {label}
      </Txt>
      <Txt s={16} w="semi" c={color}>
        {value}
      </Txt>
    </View>
  );
}

export function BestPriceSheet({ visible, market, sources, onClose }: { visible: boolean; market: MarketLite | undefined; sources: number; onClose: () => void }) {
  if (!market) return null;
  const many = sources > 1;
  return (
    <Modal visible={visible} transparent animationType="slide" onRequestClose={onClose} statusBarTranslucent>
      <GestureHandlerRootView style={{ flex: 1 }}>
        <Sheet onDismiss={onClose}>
          <Txt w="display" s={24}>
            Best price
          </Txt>
          <View style={{ backgroundColor: C.night, borderRadius: 16, paddingHorizontal: 16 }}>
            <Line label="Buy YES" value={cents(market.yesPrice)} color={C.yes} />
            <Line label="Buy NO" value={cents(market.noPrice)} color={C.noText} />
            <Line label="Places compared" value={String(Math.max(1, sources))} last />
          </View>
          <Txt s={15} c={C.text2} lh={1.45}>
            {many
              ? `We compare the ${sources} places this market trades and send your order to the one with the best price. Each order goes to one place.`
              : "One place trades this market right now. Your order goes there at the live price."}
          </Txt>
          <Txt s={14} c={C.muted} lh={1.4}>
            Your exact shares and payout show before you confirm.
          </Txt>
          <Btn label="Got it" kind="muted" h={54} fs={16} onPress={onClose} />
        </Sheet>
      </GestureHandlerRootView>
    </Modal>
  );
}
