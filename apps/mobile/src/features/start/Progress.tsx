import React from "react";
import { View } from "react-native";
import { C } from "@/ui/theme";

/** Four-segment progress from 03 Turn on 1-tap / 04 Pick sharps (4px bars, gap 6). */
export function Progress({ step }: { step: 1 | 2 | 3 | 4 }) {
  return (
    <View accessible accessibilityRole="progressbar" accessibilityLabel={`Step ${step} of 4`} style={{ flexDirection: "row", gap: 6 }}>
      {[1, 2, 3, 4].map((i) => (
        <View key={i} style={{ flex: 1, height: 4, borderRadius: 2, backgroundColor: i <= step ? C.purple : C.line2 }} />
      ))}
    </View>
  );
}
