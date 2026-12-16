import { Ionicons } from "@expo/vector-icons";
import { router, type Href } from "expo-router";
import { Pressable, StyleSheet } from "react-native";

import { Text } from "@/components/AppText";
import { theme } from "@/constants/theme";

/**
 * Back control for a root-stack screen opened on top of the tabs.
 * The native header back button ignores taps on iOS 26 (react-native-screens 4.16)
 * when the screen underneath has its header hidden, which the tab shell does.
 * A normal press here still pops the screen. Swipe-from-the-edge keeps working too.
 */
export function HeaderBackButton({ fallbackHref = "/(tabs)/lots" }: { fallbackHref?: Href }) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel="Back"
      onPress={() => {
        if (router.canGoBack()) router.back();
        else router.navigate(fallbackHref);
      }}
      hitSlop={12}
      style={styles.hit}
    >
      <Ionicons name="chevron-back" size={26} color={theme.text} />
      <Text style={styles.label}>Back</Text>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  hit: {
    minHeight: 44,
    minWidth: 44,
    paddingRight: 8,
    marginLeft: -4,
    flexDirection: "row",
    alignItems: "center"
  },
  label: { color: theme.text, fontSize: 17, marginLeft: -2 }
});
