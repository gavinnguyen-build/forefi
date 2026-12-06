/** 29 Dispute. */
import React from "react";
import { View } from "react-native";
import { useLocalSearchParams } from "expo-router";
import { useQueryClient } from "@tanstack/react-query";
import { api } from "@/lib/api";
import { K, refreshMoney } from "@/lib/queries";
import { left, usd } from "@/lib/format";
import { C, sideText } from "@/ui/theme";
import { Header, Screen, SkeletonCard, Txt, goBack } from "@/ui/kit";
import { haptic } from "@/ui/trade";
import { Area, BigBtn, DashedBtn, Field, FormBody, Label, Oops, Row, RowCard, Spacer, moneyError, useCrewMarket } from "@/features/social/parts";
import { cleanUrl } from "@/features/create/draft";

export default function Dispute() {
  const { marketId, eventId: eventIdParam } = useLocalSearchParams<{ marketId: string; eventId?: string }>();
  const qc = useQueryClient();
  const m = useCrewMarket(marketId, eventIdParam);
  const crew = m.crew;
  const [why, setWhy] = React.useState("");
  const [proofOpen, setProofOpen] = React.useState(false);
  const [proof, setProof] = React.useState("");
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);

  const bond = crew ? usd(crew.bond, { dp: 0 }) : "";
  const back = crew ? usd(BigInt(crew.bond) * 2n, { dp: 0 }) : "";
  const valid = why.trim().length >= 5 && !!crew?.canDispute;

  const submit = async () => {
    if (!marketId) return;
    setBusy(true);
    setError(null);
    try {
      await api.crewDispute(marketId, why.trim(), proof.trim() ? cleanUrl(proof) : undefined);
      haptic("success");
      refreshMoney(qc);
      if (m.eventId) await qc.invalidateQueries({ queryKey: K.event(m.eventId) });
      goBack(m.eventId ? `/event/${m.eventId}` : "/");
    } catch (e) {
      haptic("error");
      setError(moneyError(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Screen>
      <Header title="Dispute" />
      <FormBody>
        {m.loading ? (
          <SkeletonCard />
        ) : m.missing ? (
          <Oops line="Open this from the market page." />
        ) : m.failed || !m.event ? (
          <Oops line="Couldn't load this market." onRetry={() => void m.refetch()} />
        ) : !crew ? (
          <Oops line="This market can't be disputed." />
        ) : (
          <>
            <View style={{ backgroundColor: C.card, borderRadius: 18, padding: 16, gap: 12 }}>
              <Txt s={16} w="semi" lh={1.35}>
                {m.title}
              </Txt>
              <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 12 }}>
                {crew.proposedOutcome ? (
                  <Txt s={14} c={C.text2} style={{ flexShrink: 1 }} numberOfLines={1}>
                    {`${crew.creator.handle} says `}
                    <Txt s={14} w="bold" c={sideText(crew.proposedOutcome)}>
                      {crew.proposedOutcome.toUpperCase()}
                    </Txt>
                  </Txt>
                ) : (
                  <View />
                )}
                {crew.disputeDeadline ? (
                  <View style={{ paddingVertical: 5, paddingHorizontal: 10, borderRadius: 10, backgroundColor: C.purpleTint }}>
                    <Txt s={13} w="bold" c={C.purpleText}>
                      {left(crew.disputeDeadline)}
                    </Txt>
                  </View>
                ) : null}
              </View>
            </View>

            <View style={{ gap: 8 }}>
              <Label>Why is it wrong?</Label>
              <Area value={why} onChangeText={setWhy} maxLength={500} placeholder="What really happened" accessibilityLabel="Why is it wrong?" style={{ borderRadius: 14 }} />
              {proofOpen ? <Field autoFocus value={proof} onChangeText={setProof} keyboardType="url" autoCapitalize="none" autoCorrect={false} accessibilityLabel="Proof link" placeholder="Link that shows what happened" /> : <DashedBtn label="+ Add proof" onPress={() => setProofOpen(true)} />}
            </View>

            <RowCard>
              <Row label="Your bond">
                <Txt w="display" s={20}>
                  {bond}
                </Txt>
              </Row>
              <Row label="If you're right">
                <Txt w="display" s={20} c={C.yes}>{`${back} back`}</Txt>
              </Row>
            </RowCard>

            {error || !crew.canDispute ? (
              <Txt s={14} c={C.noText} center>
                {error ?? "The dispute window is closed."}
              </Txt>
            ) : null}
            <Spacer />
            <BigBtn label={`Dispute · ${bond}`} kind="no" disabled={!valid} loading={busy} onPress={() => void submit()} />
          </>
        )}
      </FormBody>
    </Screen>
  );
}
