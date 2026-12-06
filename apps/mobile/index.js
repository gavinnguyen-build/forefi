// App entry. Privy's polyfills must load before anything else on a device
// (docs.privy.io → React Native → Installation). They need native modules, so
// they are skipped where Privy is not in play: no app id configured (dev
// sign-in, Expo Go) and web (which uses @privy-io/react-auth instead).
// `require` (not `import`) keeps the order and lets the bundler drop the branch.
if (process.env.EXPO_PUBLIC_PRIVY_APP_ID && process.env.EXPO_OS !== "web") {
  require("@privy-io/expo/polyfills");
}
require("expo-router/entry");
