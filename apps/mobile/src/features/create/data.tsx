/** "Pick the data" (step 1 of Open a market, docs/DECISIONS.md D6). Built only from canvas pieces: the 25 radio
 *  cards and inset fields, the Above/Below chips, the people-picker search row and list rows, day chips and the
 *  WhenSheet time picker. No chain/token words: data sources are named like the old "Settled by" link was. */
import React from "react";
import { Pressable, ScrollView, TextInput, View } from "react-native";
import type { DataOp, WeatherMetric } from "@forefi/shared-types";
import { useCrewCities, useCrewEcon, useCrewFixtures, useCrewPrices } from "@/lib/queries";
import { dayTime } from "@/lib/format";
import { C, F } from "@/ui/theme";
import { Chip, SkeletonRow, Txt, hair } from "@/ui/kit";
import { Icon } from "@/ui/icons";
import { Field, Label } from "@/features/social/parts";
import { useDraft } from "./draft";
import { WhenSheet } from "./parts";

function useDebounced<T>(value: T, ms: number): T {
  const [v, setV] = React.useState(value);
  React.useEffect(() => {
    const t = setTimeout(() => setV(value), ms);
    return () => clearTimeout(t);
  }, [value, ms]);
  return v;
}

/** The people-picker search row, on the card colour (it sits on the screen, not in a sheet). */
export function SearchBox({ value, onChange, placeholder }: { value: string; onChange: (t: string) => void; placeholder: string }) {
  return (
    <View style={{ height: 48, borderRadius: 14, backgroundColor: C.card, flexDirection: "row", alignItems: "center", gap: 10, paddingHorizontal: 14 }}>
      <Icon name="search" size={18} color={C.muted} />
      <TextInput value={value} onChangeText={onChange} placeholder={placeholder} placeholderTextColor={C.faint} selectionColor={C.purple} autoCapitalize="none" autoCorrect={false} accessibilityLabel={placeholder} style={{ flex: 1, height: 48, color: C.text, fontFamily: F.body, fontSize: 15, paddingVertical: 0 }} />
    </View>
  );
}

function Check({ on }: { on: boolean }) {
  return <View style={{ width: 24, height: 24, borderRadius: 12, alignItems: "center", justifyContent: "center", backgroundColor: on ? C.purple : "transparent", borderWidth: on ? 0 : 2, borderColor: C.faint }}>{on ? <Icon name="check" size={14} color={C.white} /> : null}</View>;
}

function ChoiceRow({ title, sub, on, onPress, last }: { title: string; sub?: string; on: boolean; onPress: () => void; last?: boolean }) {
  return (
    <Pressable accessibilityRole="radio" accessibilityLabel={sub ? `${title}, ${sub}` : title} accessibilityState={{ selected: on }} onPress={onPress} style={({ pressed }) => [{ flexDirection: "row", alignItems: "center", gap: 12, paddingVertical: 12, minHeight: 44, opacity: pressed ? 0.7 : 1 }, last ? null : hair]}>
      <View style={{ flex: 1, gap: 3 }}>
        <Txt s={16} w="semi" numberOfLines={1}>
          {title}
        </Txt>
        {sub ? (
          <Txt s={13} c={C.muted} numberOfLines={1}>
            {sub}
          </Txt>
        ) : null}
      </View>
      <Check on={on} />
    </Pressable>
  );
}

/** List card in the canvas card style. */
function ListCard({ children }: { children: React.ReactNode }) {
  return <View style={{ backgroundColor: C.card, borderRadius: 16, paddingHorizontal: 16, paddingVertical: 2 }}>{children}</View>;
}

function Note({ children, error }: { children: string; error?: boolean }) {
  return (
    <Txt s={14} c={error ? C.noText : C.muted} lh={1.35}>
      {children}
    </Txt>
  );
}

function ListState<T>({ q, items, loading, error, empty, retry, render }: { q?: string; items: T[] | undefined; loading: boolean; error: unknown; empty: string; retry: () => void; render: (x: T, last: boolean) => React.ReactNode }) {
  if (loading)
    return (
      <ListCard>
        <SkeletonRow />
        <SkeletonRow />
      </ListCard>
    );
  if (error) {
    const msg = error instanceof Error && error.message ? error.message : "Couldn't load this.";
    return (
      <Pressable accessibilityRole="button" accessibilityLabel="Try again" onPress={retry} style={{ minHeight: 44, justifyContent: "center" }}>
        <Note error>{`${msg} Tap to try again.`}</Note>
      </Pressable>
    );
  }
  if (!items) return null;
  if (!items.length) return <Note>{q ? empty : ""}</Note>;
  return <ListCard>{items.map((x, i) => render(x, i === items.length - 1))}</ListCard>;
}

/** Above / Below chips + the inset number field (25 price-feed card). */
export function OpField({ op, value, onOp, onValue, placeholder, signed, hideOp }: { op: DataOp; value: string; onOp: (o: DataOp) => void; onValue: (v: string) => void; placeholder: string; signed?: boolean; hideOp?: boolean }) {
  const clean = (t: string) => {
    const neg = signed && t.trim().startsWith("-");
    return (neg ? "-" : "") + t.replace(/[^\d.]/g, "");
  };
  return (
    <View style={{ borderRadius: 16, backgroundColor: C.card, padding: 14, flexDirection: "row", gap: 8 }}>
      {hideOp
        ? null
        : (
            [
              [">", "Above"],
              ["<", "Below"],
            ] as const
          ).map(([o, label]) => (
            <Pressable key={o} accessibilityRole="button" accessibilityLabel={label} accessibilityState={{ selected: op === o }} onPress={() => onOp(o)} style={{ height: 44, paddingHorizontal: 14, borderRadius: 12, backgroundColor: op === o ? C.purple : C.night, alignItems: "center", justifyContent: "center" }}>
              <Txt s={14} w="semi" c={op === o ? C.white : C.muted}>
                {label}
              </Txt>
            </Pressable>
          ))}
      <Field dark value={value} onChangeText={(t) => onValue(clean(t))} keyboardType={signed ? "numbers-and-punctuation" : "decimal-pad"} maxLength={14} accessibilityLabel={placeholder} placeholder={placeholder} style={{ flex: 1, minWidth: 0, width: 0 }} />
    </View>
  );
}

/** The kit Chip's look (44 high, radius 12, purple / cardHi) sized to its label, for rows that scroll or wrap. */
function PickChip({ label, on, onPress }: { label: string; on: boolean; onPress: () => void }) {
  return (
    <Pressable accessibilityRole="button" accessibilityLabel={label} accessibilityState={{ selected: on }} onPress={onPress} style={({ pressed }) => ({ height: 44, paddingHorizontal: 14, borderRadius: 12, backgroundColor: on ? C.purple : C.cardHi, alignItems: "center", justifyContent: "center", opacity: pressed ? 0.8 : 1 })}>
      <Txt s={15} w="semi" c={on ? C.white : C.text} numberOfLines={1}>
        {label}
      </Txt>
    </Pressable>
  );
}

/** Horizontal day chips (the WhenSheet row). */
function DayChips({ days, value, onPick }: { days: { key: string; label: string }[]; value: string | null; onPick: (k: string) => void }) {
  return (
    <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: 8, paddingHorizontal: 20 }} style={{ marginHorizontal: -20, flexGrow: 0 }}>
      {days.map((d) => (
        <PickChip key={d.key} label={d.label} on={value === d.key} onPress={() => onPick(d.key)} />
      ))}
    </ScrollView>
  );
}

function WhenRow({ label, value, onPress }: { label: string; value: string | null; onPress: () => void }) {
  return (
    <Pressable accessibilityRole="button" accessibilityLabel={`${label}: ${value ? dayTime(value) : "not set"}`} onPress={onPress} style={({ pressed }) => ({ backgroundColor: C.card, borderRadius: 16, paddingHorizontal: 16, flexDirection: "row", justifyContent: "space-between", alignItems: "center", minHeight: 48, opacity: pressed ? 0.7 : 1 })}>
      <Txt s={15} w="semi">
        {label}
      </Txt>
      <Txt s={15} c={value ? C.text2 : C.faint}>
        {value ? dayTime(value) : "Pick a time"}
      </Txt>
    </Pressable>
  );
}

// ───────────── Price ─────────────
export function PricePanel() {
  const d = useDraft();
  const [q, setQ] = React.useState("");
  const list = useCrewPrices(useDebounced(q, 250));
  const [picking, setPicking] = React.useState(false);
  const p = d.price;
  return (
    <>
      {p ? (
        <ListCard>
          <ChoiceRow title={p.name} sub={`${p.symbol} · ${p.hours}`} on onPress={() => d.set({ price: null })} last />
        </ListCard>
      ) : (
        <>
          <SearchBox value={q} onChange={setQ} placeholder="Bitcoin, Apple, gold…" />
          <ListState q={q} items={list.data?.items} loading={list.isLoading} error={list.error} empty="Nothing by that name." retry={() => void list.refetch()} render={(x, last) => <ChoiceRow key={x.symbol} title={x.name} sub={`${x.symbol} · ${x.hours}`} on={false} onPress={() => d.set({ price: x })} last={last} />} />
        </>
      )}
      {p ? (
        <>
          <Label>YES if the price is</Label>
          <OpField op={d.op} value={d.value} onOp={(op) => d.set({ op })} onValue={(value) => d.set({ value })} placeholder={p.unit === "$" ? "Price in $" : `Price in ${p.unit}`} />
          <WhenRow label="Price at" value={d.priceAt} onPress={() => setPicking(true)} />
          <Note>{p.hours === "Any time" ? "Read at that minute. Trading stops then." : `Pick a time when it trades (${p.hours}). Trading stops then.`}</Note>
        </>
      ) : null}
      <WhenSheet visible={picking} title="Price at" value={d.priceAt} leadMinutes={list.data?.minLeadMinutes} onClose={() => setPicking(false)} onPick={(iso) => d.set({ priceAt: iso })} />
    </>
  );
}

// ───────────── Weather ─────────────
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
/** The next 14 days in the place's own calendar, from tomorrow (today has already started there). */
function placeDays(tz: string): { key: string; label: string }[] {
  const ymd = (t: number) => new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(t));
  const out: { key: string; label: string }[] = [];
  const seen = new Set([ymd(Date.now())]);
  for (let i = 1; out.length < 14 && i < 20; i++) {
    const key = ymd(Date.now() + i * 86_400_000);
    if (seen.has(key)) continue;
    seen.add(key);
    const [, m, dd] = key.split("-").map(Number) as [number, number, number];
    out.push({ key, label: out.length === 0 ? "Tomorrow" : `${MONTHS[m - 1]} ${dd}` });
  }
  return out;
}

const METRICS: { key: WeatherMetric; label: string }[] = [
  { key: "temp_max", label: "Max temp" },
  { key: "rain", label: "Any rain" },
  { key: "precip", label: "Rainfall" },
];

export function WeatherPanel() {
  const d = useDraft();
  const [q, setQ] = React.useState("");
  const dq = useDebounced(q, 350);
  const list = useCrewCities(dq);
  const p = d.weatherPlace;
  const days = React.useMemo(() => (p ? placeDays(p.timezone) : []), [p]);
  return (
    <>
      {p ? (
        <ListCard>
          <ChoiceRow title={p.name} sub={[p.admin1, p.country].filter(Boolean).join(", ")} on onPress={() => d.set({ weatherPlace: null, weatherDate: null })} last />
        </ListCard>
      ) : (
        <>
          <SearchBox value={q} onChange={setQ} placeholder="Search a city" />
          {dq.trim().length >= 2 ? <ListState q={dq} items={list.data?.items} loading={list.isLoading} error={list.error} empty="No city by that name." retry={() => void list.refetch()} render={(x, last) => <ChoiceRow key={x.id} title={x.name} sub={[x.admin1, x.country].filter(Boolean).join(", ")} on={false} onPress={() => d.set({ weatherPlace: x, weatherDate: null })} last={last} />} /> : null}
        </>
      )}
      {p ? (
        <>
          <View style={{ flexDirection: "row", gap: 8 }}>
            {METRICS.map((m) => (
              <Chip key={m.key} label={m.label} selected={d.weatherMetric === m.key} onPress={() => d.set({ weatherMetric: m.key, value: "" })} h={44} />
            ))}
          </View>
          {d.weatherMetric === "rain" ? <Note>YES if 0.1 mm or more falls that day.</Note> : <OpField op={d.op} value={d.value} onOp={(op) => d.set({ op })} onValue={(value) => d.set({ value })} placeholder={d.weatherMetric === "temp_max" ? "°C" : "mm"} signed={d.weatherMetric === "temp_max"} />}
          <Label>Day</Label>
          <DayChips days={days} value={d.weatherDate} onPick={(k) => d.set({ weatherDate: k })} />
          <Note>{`Their local day. Trading stops when it starts.`}</Note>
        </>
      ) : null}
    </>
  );
}

// ───────────── Economy ─────────────
export function EconPanel() {
  const d = useDraft();
  const list = useCrewEcon();
  const e = d.econ;
  return (
    <>
      {e ? (
        <ListCard>
          <ChoiceRow title={e.name} sub={e.latest ? `Now ${e.latest.value}${e.unit}` : undefined} on onPress={() => d.set({ econ: null, econPeriod: null })} last />
        </ListCard>
      ) : (
        <ListState q="x" items={list.data?.items} loading={list.isLoading} error={list.error} empty="Nothing to pick yet." retry={() => void list.refetch()} render={(x, last) => <ChoiceRow key={x.seriesId} title={x.name} sub={x.latest ? `Now ${x.latest.value}${x.unit}` : undefined} on={false} onPress={() => d.set({ econ: x, econPeriod: x.periods[0]?.period ?? null })} last={last} />} />
      )}
      {e ? (
        <>
          <DayChips days={e.periods.map((p) => ({ key: p.period, label: p.label }))} value={d.econPeriod} onPick={(k) => d.set({ econPeriod: k })} />
          <Label>YES if it is</Label>
          <OpField op={d.op} value={d.value} onOp={(op) => d.set({ op })} onValue={(value) => d.set({ value })} placeholder={e.unit} />
        </>
      ) : null}
    </>
  );
}

// ───────────── Sports ─────────────
export function SportsPanel() {
  const d = useDraft();
  const [q, setQ] = React.useState("");
  const dq = useDebounced(q, 400);
  const list = useCrewFixtures(dq);
  const f = d.fixture;
  const picks = f
    ? ([
        { key: "match", label: "Who wins" },
        { key: "home", label: f.home },
        ...(f.canDraw ? [{ key: "draw", label: "Draw" } as const] : []),
        { key: "away", label: f.away },
      ] as const)
    : [];
  return (
    <>
      {f ? (
        <ListCard>
          <ChoiceRow title={`${f.home} v ${f.away}`} sub={`${f.league} · ${dayTime(f.kickoff)}`} on onPress={() => d.set({ fixture: null, pick: null })} last />
        </ListCard>
      ) : (
        <>
          <SearchBox value={q} onChange={setQ} placeholder="Search a team" />
          {dq.trim().length >= 3 ? <ListState q={dq} items={list.data?.items} loading={list.isLoading} error={list.error} empty="No upcoming match for that team." retry={() => void list.refetch()} render={(x, last) => <ChoiceRow key={`${x.sport}:${x.fixtureId}`} title={`${x.home} v ${x.away}`} sub={`${x.league} · ${dayTime(x.kickoff)}`} on={false} onPress={() => d.set({ fixture: x, pick: "match" })} last={last} />} /> : <Note>Top football leagues, NBA and NFL.</Note>}
        </>
      )}
      {f ? (
        <>
          <Label>YES if</Label>
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
            {picks.map((p) => (
              <PickChip key={p.key} label={p.key === "home" || p.key === "away" ? `${p.label} win` : p.label} on={d.pick === p.key} onPress={() => d.set({ pick: p.key })} />
            ))}
          </View>
          <Note>{d.pick === "match" ? "One answer per result. Trading stops at kick-off." : "Trading stops at kick-off."}</Note>
        </>
      ) : null}
    </>
  );
}
