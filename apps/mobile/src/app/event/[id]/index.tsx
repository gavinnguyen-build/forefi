/** 09 Market · Yes/No and 10 Market · many answers. */
import React from "react";
import { View } from "react-native";
import { useLocalSearchParams } from "expo-router";
import { RoundBtn, Screen, SkeletonCard, goBack, useTopPad } from "@/ui/kit";
import { useEvent } from "@/lib/queries";
import { MarketMulti } from "@/features/discover/MarketMulti";
import { MarketYesNo } from "@/features/discover/MarketYesNo";
import { Retry } from "@/features/discover/shared";

export default function Market() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const top = useTopPad();
  const event = useEvent(id);

  if (!event.data) {
    return (
      <Screen>
        <View style={{ paddingTop: top, paddingHorizontal: 16, paddingBottom: 8, flexDirection: "row" }}>
          <RoundBtn icon="back" label="Back" onPress={() => goBack("/")} />
        </View>
        <View style={{ paddingTop: 8, paddingHorizontal: 16, gap: 12 }}>
          {event.isError ? (
            <Retry line="Couldn't load this market." onRetry={() => void event.refetch()} />
          ) : (
            <>
              <SkeletonCard />
              <SkeletonCard />
            </>
          )}
        </View>
      </Screen>
    );
  }

  // A Quick round is one up-or-down question even when UP and DOWN are two markets: the Yes/No page with UP / DOWN.
  return <Screen>{event.data.isMulti && !event.data.round ? <MarketMulti event={event.data} /> : <MarketYesNo event={event.data} />}</Screen>;
}
