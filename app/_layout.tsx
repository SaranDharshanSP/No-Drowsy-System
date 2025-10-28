import { Stack } from "expo-router";
import React from "react";

export default function RootLayout() {
  return (
    <Stack screenOptions={{ headerShown: false }}>
      {/* The (tabs) group is the home route */}
      <Stack.Screen name="(tabs)" />
      {/* other stack screens can go here, e.g., modals */}
    </Stack>
  );
}
