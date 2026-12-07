/** 24 Open a market · step 1: pick the data that settles it (docs/DECISIONS.md D6 — no more "public link" markets).
 *  Next asks the API for the fixed rule, the times and a suggested question (`DataPreview`). */
import React from "react";
import { View } from "react-native";
import { api } from "@/lib/api";
import { C } from "@/ui/theme";
import { Screen, Txt, goBack } from "@/ui/kit";
import { BigBtn, FormBody, Label, Segmented, Spacer, go } from "@/features/social/parts";
import { DATA_TABS, dataKey, dataValid, settledBy, useDraft } from "@/features/create/draft";
import { StepHeader } from "@/features/create/parts";
import { EconPanel, PricePanel, SportsPanel, WeatherPanel } from "@/features/create/data";

export default function CreateData() {
  const d = useDraft();
  const valid = dataValid(d);
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);

  React.useEffect(() => setError(null), [d.kind, d.price, d.priceAt, d.weatherPlace, d.weatherMetric, d.weatherDate, d.econ, d.econPeriod, d.fixture, d.pick, d.op, d.value]);

  const next = async () => {
    const sb = settledBy(d);
    const key = dataKey(d);
    if (!sb || !key) return;
    setBusy(true);
    setError(null);
    try {
      const p = await api.crewPreview(sb);
      if (!p.ok) {
        setError(p.reason || "This can't settle a market.");
        return;
      }
      d.setPreview(p, key);
      go("/create/rules");
    } catch (e) {
      setError(e instanceof Error && e.message ? e.message : "Couldn't check this. Try again.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <Screen>
      <StepHeader step={1} close onBack={() => goBack("/")} />
      <FormBody top={18} gap={14}>
        <View style={{ gap: 8 }}>
          <Label>Settled by</Label>
          <Segmented value={d.kind} onChange={(kind) => d.set({ kind, value: "", op: ">" })} items={DATA_TABS} fs={14} />
        </View>
        {d.kind === "price" ? <PricePanel /> : d.kind === "weather" ? <WeatherPanel /> : d.kind === "econ" ? <EconPanel /> : <SportsPanel />}
        <Spacer />
        {error ? (
          <Txt s={13} c={C.noText} center>
            {error}
          </Txt>
        ) : (
          <Txt s={12} c={C.muted} center>
            Settles itself from this data. No data means NO.
          </Txt>
        )}
        <BigBtn label="Next" disabled={!valid} loading={busy} onPress={() => void next()} />
      </FormBody>
    </Screen>
  );
}
