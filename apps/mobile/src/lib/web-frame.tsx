/**
 * Desktop demo frame (web only). On a wide browser window the app is shown inside a
 * centred 390×844 phone frame: the top page renders only the frame, with the real app
 * running in an iframe of exactly that size — so every screen, modal and
 * useWindowDimensions() sees a 390×844 phone, and nothing about the screens changes.
 * Native, narrow web viewports and the app inside the iframe render as before.
 */
import React from "react";
import { Platform } from "react-native";

const PHONE_W = 390;
const PHONE_H = 844;
/** Wider than this (CSS px) counts as a desktop window. */
const MIN_DESKTOP_W = 700;

function shouldFrame(): boolean {
  if (Platform.OS !== "web" || typeof window === "undefined") return false;
  if (window.self !== window.top) return false; // we are the app inside the frame
  if (new URLSearchParams(window.location.search).has("noframe")) return false;
  return window.innerWidth >= MIN_DESKTOP_W;
}

function PhoneFrame() {
  const ref = React.useRef<HTMLIFrameElement | null>(null);
  const [scale, setScale] = React.useState(1);

  React.useEffect(() => {
    const fit = () => setScale(Math.min(1, (window.innerHeight - 48) / (PHONE_H + 24)));
    fit();
    window.addEventListener("resize", fit);
    // Keep the address bar in step with the app's route (same origin), so reload/share keeps the screen.
    const sync = window.setInterval(() => {
      try {
        const loc = ref.current?.contentWindow?.location;
        if (!loc) return;
        const inner = loc.pathname + loc.search + loc.hash;
        if (inner !== window.location.pathname + window.location.search + window.location.hash) window.history.replaceState(null, "", inner);
      } catch {
        /* not loaded yet */
      }
    }, 400);
    return () => {
      window.removeEventListener("resize", fit);
      window.clearInterval(sync);
    };
  }, []);

  const src = React.useMemo(() => window.location.pathname + window.location.search + window.location.hash, []);
  return (
    <div style={{ position: "fixed", inset: 0, display: "flex", alignItems: "center", justifyContent: "center", background: "#050409" }}>
      <div
        style={{
          width: PHONE_W,
          height: PHONE_H,
          padding: 12,
          borderRadius: 56,
          background: "#16131F",
          boxShadow: "0 0 0 2px #2A2535, 0 30px 80px rgba(0,0,0,0.6)",
          transform: `scale(${scale})`,
          transformOrigin: "center",
          flexShrink: 0,
          boxSizing: "content-box",
        }}
      >
        <iframe ref={ref} src={src} title="Forefi" style={{ width: PHONE_W, height: PHONE_H, border: 0, borderRadius: 44, display: "block", background: "#0C0A14" }} />
      </div>
    </div>
  );
}

/** Wraps the root layout: on a desktop browser it shows the phone frame instead. */
export function withWebFrame<P extends object>(Root: React.ComponentType<P>): React.ComponentType<P> {
  const framed = shouldFrame();
  if (!framed) return Root;
  return function WebFramed() {
    return <PhoneFrame />;
  };
}
