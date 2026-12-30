import React from "react";
import {
  Modal,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from "react-native";
import { Ionicons } from "@expo/vector-icons";
import { COLORS, RADIUS } from "../theme";
import { AppSettings } from "../types";
import { haptics } from "../utils/haptics";

interface Props {
  visible: boolean;
  settings: AppSettings;
  archiveCount: number;
  deviceLabel: string;
  encrypted: boolean;
  onClose: () => void;
  onSwitchPc: () => void;
  onScanQr: () => void;
  onToggleAutoSpeak: () => void;
  onToggleHandsFree: () => void;
  onToggleAutoCorrect: () => void;
  onToggleAutoWake: () => void;
  onOpenHistory: () => void;
  onPeekScreen: () => void;
  onGitDiff: () => void;
  onOpenSettings: () => void;
  onNewSession: () => void;
}

interface RowProps {
  icon: keyof typeof Ionicons.glyphMap;
  title: string;
  desc: string;
  badge?: string;
  badgeActive?: boolean;
  onPress: () => void;
}

function MenuRow({ icon, title, desc, badge, badgeActive, onPress }: RowProps) {
  return (
    <Pressable
      style={({ pressed }) => [styles.row, pressed && styles.rowPressed]}
      onPress={() => {
        haptics.tap();
        onPress();
      }}
    >
      <View style={[styles.rowIcon, badgeActive && styles.rowIconActive]}>
        <Ionicons name={icon} size={18} color={badgeActive ? COLORS.accent : COLORS.text} />
      </View>
      <View style={{ flex: 1 }}>
        <Text style={styles.rowTitle}>{title}</Text>
        <Text style={styles.rowDesc} numberOfLines={1}>{desc}</Text>
      </View>
      {badge ? (
        <View style={[styles.badge, badgeActive && styles.badgeActive]}>
          <Text style={[styles.badgeText, badgeActive && styles.badgeTextActive]}>
            {badge}
          </Text>
        </View>
      ) : (
        <Ionicons name="chevron-forward" size={16} color={COLORS.muted} />
      )}
    </Pressable>
  );
}

export function ControlsDrawer({
  visible,
  settings,
  archiveCount,
  deviceLabel,
  encrypted,
  onClose,
  onSwitchPc,
  onScanQr,
  onToggleAutoSpeak,
  onToggleHandsFree,
  onToggleAutoCorrect,
  onToggleAutoWake,
  onOpenHistory,
  onPeekScreen,
  onGitDiff,
  onOpenSettings,
  onNewSession,
}: Props) {
  const agent = (settings.agentName || "Mic").trim() || "Mic";
  return (
    <Modal
      visible={visible}
      transparent
      animationType="fade"
      onRequestClose={onClose}
    >
      <Pressable style={styles.backdrop} onPress={onClose}>
        <Pressable style={styles.sheet} onPress={(e) => e.stopPropagation()}>
          <View style={styles.sheetHeader}>
            <View style={{ flex: 1, marginRight: 8 }}>
              <Text style={styles.sheetKicker}>CONTROLS</Text>
              <Text style={styles.sheetSub} numberOfLines={1}>
                {deviceLabel || "No PC connected"}
                {encrypted ? " · AES-256 E2EE" : ""}
              </Text>
            </View>
            <Pressable
              style={styles.closeBtn}
              onPress={() => {
                haptics.tap();
                onClose();
              }}
            >
              <Ionicons name="close" size={18} color={COLORS.textSecondary} />
            </Pressable>
          </View>

          <ScrollView showsVerticalScrollIndicator={false}>
            <MenuRow
              icon="desktop-outline"
              title="Switch PC"
              desc="Connect or change host desktop"
              onPress={() => {
                onClose();
                onSwitchPc();
              }}
            />
            <MenuRow
              icon="qr-code-outline"
              title="Scan PC QR Code"
              desc="Pair a desktop instantly with camera"
              onPress={() => {
                onClose();
                onScanQr();
              }}
            />
            <MenuRow
              icon="time-outline"
              title="History"
              desc="Browse archived sessions"
              badge={archiveCount > 0 ? String(archiveCount) : undefined}
              onPress={() => {
                onClose();
                onOpenHistory();
              }}
            />
            <MenuRow
              icon="eye-outline"
              title="Live PC Screen"
              desc="Capture & view your desktop"
              onPress={() => {
                onClose();
                onPeekScreen();
              }}
            />
            <MenuRow
              icon="git-branch-outline"
              title="Git Status"
              desc="Inspect repo changes & diff"
              onPress={() => {
                onClose();
                onGitDiff();
              }}
            />

            <View style={styles.divider} />

            <MenuRow
              icon="volume-high-outline"
              title="Auto-Speak"
              desc="Read Voice replies aloud"
              badge={settings.autoSpeak ? "ON" : "OFF"}
              badgeActive={settings.autoSpeak}
              onPress={onToggleAutoSpeak}
            />
            <MenuRow
              icon="repeat-outline"
              title="Auto-Send on Silence"
              desc="Send automatically when you pause"
              badge={settings.handsFree ? "ON" : "OFF"}
              badgeActive={settings.handsFree}
              onPress={onToggleHandsFree}
            />
            <MenuRow
              icon="sparkles-outline"
              title="Quick & Deep Correct"
              desc="Quick Correct → AI Deep Correct"
              badge={settings.autoCorrect ? "ON" : "OFF"}
              badgeActive={settings.autoCorrect}
              onPress={onToggleAutoCorrect}
            />
            <MenuRow
              icon="mic-outline"
              title="Auto Voice Wake Up"
              desc={`Summon with "Hey ${agent}" / "My ${agent}"`}
              badge={settings.autoWakeUp ? "ON" : "OFF"}
              badgeActive={settings.autoWakeUp}
              onPress={onToggleAutoWake}
            />

            <View style={styles.divider} />

            <MenuRow
              icon="add-circle-outline"
              title="New Session"
              desc="Archive current chat & start fresh"
              onPress={() => {
                onClose();
                onNewSession();
              }}
            />
            <MenuRow
              icon="settings-outline"
              title="Settings"
              desc="Agent name, wake words, voice & workspace"
              onPress={() => {
                onClose();
                onOpenSettings();
              }}
            />
          </ScrollView>
        </Pressable>
      </Pressable>
    </Modal>
  );
}

const styles = StyleSheet.create({
  backdrop: {
    flex: 1,
    backgroundColor: "rgba(0,0,0,0.78)",
    justifyContent: "flex-start",
    paddingTop: 58,
    paddingHorizontal: 14,
  },
  sheet: {
    backgroundColor: COLORS.surface,
    borderWidth: 1,
    borderColor: COLORS.borderStrong,
    borderRadius: RADIUS.xl,
    padding: 16,
    maxHeight: "84%",
  },
  sheetHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingBottom: 12,
    marginBottom: 6,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: COLORS.border,
  },
  sheetKicker: {
    color: COLORS.text,
    fontSize: 11.5,
    fontWeight: "700",
    letterSpacing: 1.5,
  },
  sheetSub: {
    color: COLORS.muted,
    fontSize: 12,
    marginTop: 2,
  },
  closeBtn: {
    width: 34,
    height: 34,
    borderRadius: 17,
    backgroundColor: COLORS.surface2,
    alignItems: "center",
    justifyContent: "center",
  },
  divider: {
    height: StyleSheet.hairlineWidth,
    backgroundColor: COLORS.border,
    marginVertical: 6,
    marginHorizontal: 8,
  },
  row: {
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
    paddingVertical: 10,
    paddingHorizontal: 8,
    borderRadius: RADIUS.md,
  },
  rowPressed: {
    backgroundColor: COLORS.surface2,
  },
  rowIcon: {
    width: 34,
    height: 34,
    borderRadius: 10,
    backgroundColor: COLORS.surface2,
    borderWidth: 1,
    borderColor: COLORS.border,
    alignItems: "center",
    justifyContent: "center",
  },
  rowIconActive: {
    backgroundColor: COLORS.accentDim,
    borderColor: COLORS.accentBorder,
  },
  rowTitle: {
    color: COLORS.text,
    fontSize: 14,
    fontWeight: "600",
  },
  rowDesc: {
    color: COLORS.muted,
    fontSize: 11.5,
    marginTop: 1,
  },
  badge: {
    paddingHorizontal: 9,
    paddingVertical: 4,
    borderRadius: RADIUS.pill,
    backgroundColor: COLORS.surface2,
    borderWidth: 1,
    borderColor: COLORS.border,
  },
  badgeActive: {
    backgroundColor: COLORS.accentDim,
    borderColor: COLORS.accentBorder,
  },
  badgeText: {
    color: COLORS.muted,
    fontSize: 10.5,
    fontWeight: "700",
  },
  badgeTextActive: {
    color: COLORS.accent,
  },
});
