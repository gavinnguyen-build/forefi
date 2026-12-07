/** Opening outside pages (Solana Explorer links from the API): a new tab on web, the in-app browser on a phone. */
import { Platform } from "react-native";
import * as WebBrowser from "expo-web-browser";

/** Only http(s) links are opened. */
export async function openExternal(url: string | null | undefined): Promise<void> {
  if (!url || !/^https?:\/\//i.test(url)) return;
  if (Platform.OS === "web") {
    const w = (globalThis as { open?: (u: string, target: string, features: string) => unknown }).open;
    w?.(url, "_blank", "noopener,noreferrer");
    return;
  }
  try {
    await WebBrowser.openBrowserAsync(url);
  } catch {
    /* dismissed or no browser */
  }
}
