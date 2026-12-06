/** Save the share card: snapshot the card view, then hand the image to the system share sheet. */
import type React from "react";
import type { View } from "react-native";

type CardRef = React.RefObject<React.ComponentRef<typeof View> | null>;
import { captureRef } from "react-native-view-shot";
import * as Sharing from "expo-sharing";

export async function saveCard(card: CardRef): Promise<boolean> {
  if (!card.current) return false;
  if (!(await Sharing.isAvailableAsync())) return false;
  const path = await captureRef(card, { format: "png", quality: 1, result: "tmpfile" });
  const uri = path.startsWith("file://") ? path : `file://${path}`;
  await Sharing.shareAsync(uri, { mimeType: "image/png", UTI: "public.png" });
  return true;
}
