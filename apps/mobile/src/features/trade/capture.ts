/**
 * Save the share card. Web build: there is no image capture here, so the
 * caller falls back to copying the link. Native builds use capture.native.ts.
 */
import type React from "react";
import type { View } from "react-native";

export type CardRef = React.RefObject<React.ComponentRef<typeof View> | null>;

export async function saveCard(_card: CardRef): Promise<boolean> {
  return false;
}
