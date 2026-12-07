import React from "react";
import { View } from "react-native";
import { Stack, useRouter, useSegments } from "expo-router";
import { StatusBar } from "expo-status-bar";
import * as SplashScreen from "expo-splash-screen";
import { GestureHandlerRootView } from "react-native-gesture-handler";
import { SafeAreaProvider } from "react-native-safe-area-context";
import { QueryClientProvider } from "@tanstack/react-query";
import { useFonts, Fredoka_500Medium, Fredoka_600SemiBold, Fredoka_700Bold } from "@expo-google-fonts/fredoka";
import { Inter_400Regular, Inter_500Medium, Inter_600SemiBold, Inter_700Bold } from "@expo-google-fonts/inter";
import { AuthProvider, useAuth } from "@/lib/auth";
import { queryClient, useMe, useRealtime } from "@/lib/queries";
import { C } from "@/ui/theme";
import { withWebFrame } from "@/lib/web-frame";

void SplashScreen.preventAutoHideAsync().catch(() => {});

/** Sends people where they belong: sign-in → get started (02→03→04) → app. */
function Gate({ children }: { children: React.ReactNode }) {
  const auth = useAuth();
  const me = useMe();
  const segments = useSegments() as string[];
  const router = useRouter();
  useRealtime();

  const first = segments[0] ?? "";
  const inAuth = first === "sign-in" || first === "email";
  const inStart = first === "onboarding" || first === "deposit";
  const publicRoute = first === "coverage";

  React.useEffect(() => {
    if (!auth.ready) return;
    if (!auth.authenticated) {
      if (!inAuth && !publicRoute) router.replace("/sign-in" as never);
      return;
    }
    if (!me.data) return;
    if (!me.data.onboarded) {
      if (!inStart) router.replace("/deposit?onboarding=1" as never);
    } else if (inAuth) router.replace("/" as never);
  }, [auth.ready, auth.authenticated, me.data, inAuth, inStart, publicRoute, router]);

  return <>{children}</>;
}

function RootLayout() {
  const [fontsLoaded, fontError] = useFonts({ Fredoka_500Medium, Fredoka_600SemiBold, Fredoka_700Bold, Inter_400Regular, Inter_500Medium, Inter_600SemiBold, Inter_700Bold });

  React.useEffect(() => {
    if (fontsLoaded || fontError) void SplashScreen.hideAsync().catch(() => {});
  }, [fontsLoaded, fontError]);

  if (!fontsLoaded && !fontError) return <View style={{ flex: 1, backgroundColor: C.night }} />;

  return (
    <GestureHandlerRootView style={{ flex: 1, backgroundColor: C.night }}>
      <SafeAreaProvider>
        <QueryClientProvider client={queryClient}>
          <AuthProvider>
            <StatusBar style="light" />
            <Gate>
              <Stack screenOptions={{ headerShown: false, contentStyle: { backgroundColor: C.night }, animation: "slide_from_right" }}>
                <Stack.Screen name="(tabs)" />
                <Stack.Screen name="sign-in" options={{ animation: "fade" }} />
                <Stack.Screen name="trade" options={{ presentation: "transparentModal", animation: "slide_from_bottom", contentStyle: { backgroundColor: "transparent" } }} />
                <Stack.Screen name="sell" options={{ presentation: "transparentModal", animation: "slide_from_bottom", contentStyle: { backgroundColor: "transparent" } }} />
              </Stack>
            </Gate>
          </AuthProvider>
        </QueryClientProvider>
      </SafeAreaProvider>
    </GestureHandlerRootView>
  );
}

export default withWebFrame(RootLayout);
