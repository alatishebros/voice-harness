import React, { useEffect, useState } from "react";
import {
  ActivityIndicator,
  KeyboardAvoidingView,
  Linking,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from "react-native";
import { Ionicons } from "@expo/vector-icons";
import { COLORS, RADIUS } from "../theme";
import { DEFAULT_RELAY_HTTP, DevicePresence, SavedDevice } from "../types";
import { haptics } from "../utils/haptics";
import { formatDeviceId, normalizeRelayHttp } from "../utils/qr";

interface Props {
  visible: boolean;
  canDismiss: boolean;
  savedDevices: SavedDevice[];
  defaultRelayUrl: string;
  connecting: boolean;
  errorMessage: string | null;
  onClose: () => void;
  onOpenScanner: () => void;
  onConnect: (deviceId: string, pin: string, relayUrl: string, name?: string) => void;
  onDeleteSaved: (deviceId: string) => void;
}

export function ConnectModal({
  visible,
  canDismiss,
  savedDevices,
  defaultRelayUrl,
  connecting,
  errorMessage,
  onClose,
  onOpenScanner,
  onConnect,
  onDeleteSaved,
}: Props) {
  const [deviceId, setDeviceId] = useState("");
  const [pin, setPin] = useState("");
  const [showManual, setShowManual] = useState(false);
  const [showSetupGuide, setShowSetupGuide] = useState(false);
  const [presenceMap, setPresenceMap] = useState<Record<string, DevicePresence>>({});

  const relayHttp = normalizeRelayHttp(defaultRelayUrl || DEFAULT_RELAY_HTTP);

  // Check live online/offline dots for saved PCs whenever modal opens
  useEffect(() => {
    if (!visible || !savedDevices.length) return;
    let cancelled = false;
    savedDevices.forEach(async (dev) => {
      try {
        const base = normalizeRelayHttp(dev.relay_url || defaultRelayUrl);
        const res = await fetch(`${base}/api/device/${encodeURIComponent(dev.device_id)}`);
        if (!res.ok) return;
        const data = (await res.json()) as DevicePresence;
        if (!cancelled) {
          setPresenceMap((prev) => ({ ...prev, [dev.device_id]: data }));
        }
      } catch {
        // Ignore transient offline errors
      }
    });
    return () => {
      cancelled = true;
    };
  }, [visible, savedDevices, defaultRelayUrl]);

  const submitManual = () => {
    const cleanId = formatDeviceId(deviceId);
    const cleanPin = pin.trim();
    if (cleanId.length !== 11 || cleanPin.length < 4) {
      haptics.error();
      return;
    }
    haptics.tap();
    onConnect(cleanId, cleanPin, relayHttp);
  };

  return (
    <Modal
      visible={visible}
      animationType="fade"
      transparent={false}
      onRequestClose={() => {
        if (canDismiss) onClose();
      }}
    >
      <KeyboardAvoidingView
        style={styles.root}
        behavior={Platform.OS === "ios" ? "padding" : undefined}
      >
        <ScrollView
          contentContainerStyle={styles.scroll}
          keyboardShouldPersistTaps="handled"
        >
          {/* Voice Harness Brand Header */}
          <View style={styles.brandRow}>
            <View style={styles.brandLeft}>
              <View style={styles.brandLogoBadge}>
                <Ionicons name="mic" size={20} color={COLORS.accent} />
              </View>
              <View>
                <Text style={styles.brandName}>Voice Harness</Text>
                <Text style={styles.brandTag}>END-TO-END ENCRYPTED</Text>
              </View>
            </View>
            {canDismiss && (
              <Pressable
                style={styles.closeBtn}
                onPress={() => {
                  haptics.tap();
                  onClose();
                }}
              >
                <Ionicons name="close" size={20} color={COLORS.textSecondary} />
              </Pressable>
            )}
          </View>

          <Text style={styles.title}>Connect to a PC</Text>
          <Text style={styles.subtitle}>
            Scan the QR code in Voice Harness Desktop on your computer to pair instantly.
          </Text>

          {/* Primary QR Scanner Button */}
          <Pressable
            style={({ pressed }) => [styles.qrHeroBtn, pressed && styles.pressed]}
            onPress={() => {
              haptics.orbStart();
              onOpenScanner();
            }}
          >
            <View style={styles.qrHeroIcon}>
              <Ionicons name="qr-code-outline" size={24} color={COLORS.bg} />
            </View>
            <View style={{ flex: 1 }}>
              <Text style={styles.qrHeroTitle}>Scan PC QR Code</Text>
              <Text style={styles.qrHeroSub}>Instant AES-256 encrypted pairing</Text>
            </View>
            <Ionicons name="chevron-forward" size={20} color={COLORS.bg} />
          </Pressable>

          {/* Error Banner */}
          {!!errorMessage && (
            <View style={styles.errorBox}>
              <Ionicons name="alert-circle" size={16} color={COLORS.danger} />
              <Text style={styles.errorText}>{errorMessage}</Text>
            </View>
          )}

          {/* Collapsible Manual Pairing Card (Collapsed by default) */}
          <View style={styles.card}>
            <Pressable
              style={styles.manualHeaderBtn}
              onPress={() => {
                haptics.selection();
                setShowManual((v) => !v);
              }}
            >
              <View style={styles.manualHeaderLeft}>
                <Ionicons name="keypad-outline" size={16} color={COLORS.textSecondary} />
                <Text style={styles.manualHeaderText}>Or enter Device ID &amp; PIN</Text>
              </View>
              <Ionicons
                name={showManual ? "chevron-up" : "chevron-down"}
                size={16}
                color={COLORS.muted}
              />
            </Pressable>

            {showManual && (
              <View style={styles.manualBody}>
                <Text style={styles.inputLabel}>9-Digit Device ID</Text>
                <TextInput
                  style={styles.input}
                  value={deviceId}
                  onChangeText={(t) => setDeviceId(formatDeviceId(t))}
                  placeholder="482-917-304"
                  placeholderTextColor={COLORS.muted}
                  keyboardType="number-pad"
                  maxLength={11}
                  autoCorrect={false}
                />

                <Text style={styles.inputLabel}>Pairing PIN</Text>
                <TextInput
                  style={styles.input}
                  value={pin}
                  onChangeText={(t) => setPin(t.replace(/\s+/g, "").slice(0, 24))}
                  placeholder="8-char Pairing PIN"
                  placeholderTextColor={COLORS.muted}
                  autoCapitalize="characters"
                  autoCorrect={false}
                  secureTextEntry
                  maxLength={24}
                />

                <Pressable
                  style={({ pressed }) => [
                    styles.connectBtn,
                    (deviceId.length < 11 || pin.length < 4 || connecting) && styles.connectBtnDisabled,
                    pressed && styles.pressed,
                  ]}
                  disabled={deviceId.length < 11 || pin.length < 4 || connecting}
                  onPress={submitManual}
                >
                  {connecting ? (
                    <ActivityIndicator color={COLORS.text} size="small" />
                  ) : (
                    <Text style={styles.connectBtnText}>Connect Encrypted</Text>
                  )}
                </Pressable>
              </View>
            )}
          </View>

          {/* Saved PCs Address Book */}
          {savedDevices.length > 0 && (
            <View style={styles.card}>
              <Text style={styles.sectionLabel}>SAVED PCS</Text>
              {savedDevices.map((dev) => {
                const pres = presenceMap[dev.device_id];
                const isOnline = pres?.online === true;
                return (
                  <View key={dev.device_id} style={styles.savedRow}>
                    <Pressable
                      style={styles.savedMain}
                      disabled={connecting}
                      onPress={() => {
                        haptics.tap();
                        onConnect(
                          dev.device_id,
                          dev.pin,
                          dev.relay_url || DEFAULT_RELAY_HTTP,
                          dev.device_name
                        );
                      }}
                    >
                      <View
                        style={[
                          styles.statusDot,
                          { backgroundColor: pres ? (isOnline ? COLORS.accent : COLORS.danger) : COLORS.muted },
                        ]}
                      />
                      <View style={{ flex: 1 }}>
                        <Text style={styles.savedName} numberOfLines={1}>
                          {pres?.device_name || dev.device_name || dev.device_id}
                        </Text>
                        <Text style={styles.savedMeta}>
                          {dev.device_id} · {pres ? (isOnline ? "Online" : "Offline") : "Checking…"}
                        </Text>
                      </View>
                    </Pressable>
                    <Pressable
                      style={styles.delBtn}
                      onPress={() => {
                        haptics.selection();
                        onDeleteSaved(dev.device_id);
                      }}
                      accessibilityLabel={`Remove ${dev.device_id}`}
                    >
                      <Ionicons name="trash-outline" size={16} color={COLORS.muted} />
                    </Pressable>
                  </View>
                );
              })}
            </View>
          )}

          {/* Subtle Consumer Setup Footer for Newcomers */}
          <Pressable
            style={styles.footerToggle}
            onPress={() => {
              haptics.selection();
              setShowSetupGuide((v) => !v);
            }}
          >
            <Text style={styles.footerText}>
              Don&apos;t have the computer app yet?{" "}
              <Text style={styles.footerAccent}>Get it at voiceharness.ai →</Text>
            </Text>
          </Pressable>

          {showSetupGuide && (
            <View style={styles.guideCard}>
              <Text style={styles.sectionLabel}>QUICK 3-STEP SETUP</Text>
              <View style={styles.guideStep}>
                <View style={styles.stepNum}><Text style={styles.stepNumText}>1</Text></View>
                <Text style={styles.guideStepText}>
                  Open <Text style={styles.guideStrong}>voiceharness.ai</Text> on your Windows PC or Mac and install Voice Harness Desktop.
                </Text>
              </View>
              <View style={styles.guideStep}>
                <View style={styles.stepNum}><Text style={styles.stepNumText}>2</Text></View>
                <Text style={styles.guideStepText}>
                  Start with 5 free trial prompts, sign up free for 10/day, or add your own AI API key.
                </Text>
              </View>
              <View style={styles.guideStep}>
                <View style={styles.stepNum}><Text style={styles.stepNumText}>3</Text></View>
                <Text style={styles.guideStepText}>
                  Tap <Text style={styles.guideStrong}>Scan PC QR Code</Text> above to link your phone with end-to-end encryption.
                </Text>
              </View>
              <Pressable
                style={({ pressed }) => [styles.guideBtn, pressed && styles.pressed]}
                onPress={() => {
                  haptics.tap();
                  Linking.openURL("https://voiceharness.ai/download").catch(() => {});
                }}
              >
                <Ionicons name="globe-outline" size={15} color={COLORS.accent} />
                <Text style={styles.guideBtnText}>Open voiceharness.ai</Text>
              </Pressable>
            </View>
          )}
        </ScrollView>
      </KeyboardAvoidingView>
    </Modal>
  );
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
    backgroundColor: COLORS.bg,
  },
  scroll: {
    paddingTop: 58,
    paddingHorizontal: 20,
    paddingBottom: 48,
  },
  brandRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    marginBottom: 22,
  },
  brandLeft: {
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
  },
  brandLogoBadge: {
    width: 40,
    height: 40,
    borderRadius: 12,
    backgroundColor: "rgba(52, 211, 153, 0.12)",
    borderWidth: 1,
    borderColor: "rgba(52, 211, 153, 0.32)",
    alignItems: "center",
    justifyContent: "center",
  },
  brandName: {
    color: COLORS.text,
    fontSize: 18,
    fontWeight: "700",
    letterSpacing: -0.3,
  },
  brandTag: {
    color: COLORS.accent,
    fontSize: 10,
    fontWeight: "700",
    letterSpacing: 1.2,
    marginTop: 2,
  },
  title: {
    color: COLORS.text,
    fontSize: 28,
    fontWeight: "700",
    letterSpacing: -0.5,
    marginBottom: 6,
  },
  closeBtn: {
    width: 38,
    height: 38,
    borderRadius: 19,
    backgroundColor: COLORS.surface2,
    borderWidth: 1,
    borderColor: COLORS.border,
    alignItems: "center",
    justifyContent: "center",
  },
  subtitle: {
    color: COLORS.muted,
    fontSize: 14,
    lineHeight: 20,
    marginBottom: 22,
  },
  qrHeroBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 14,
    backgroundColor: COLORS.accent,
    borderRadius: RADIUS.lg,
    padding: 16,
    marginBottom: 16,
  },
  qrHeroIcon: {
    width: 44,
    height: 44,
    borderRadius: 12,
    backgroundColor: "rgba(0,0,0,0.14)",
    alignItems: "center",
    justifyContent: "center",
  },
  qrHeroTitle: {
    color: COLORS.bg,
    fontSize: 16,
    fontWeight: "700",
  },
  qrHeroSub: {
    color: "rgba(0,0,0,0.72)",
    fontSize: 12.5,
    fontWeight: "500",
    marginTop: 1,
  },
  pressed: {
    opacity: 0.85,
  },
  errorBox: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    backgroundColor: COLORS.dangerDim,
    borderWidth: 1,
    borderColor: "rgba(244,63,94,0.4)",
    borderRadius: RADIUS.md,
    paddingHorizontal: 14,
    paddingVertical: 11,
    marginBottom: 16,
  },
  errorText: {
    color: "#fda4af",
    fontSize: 13,
    flex: 1,
  },
  card: {
    backgroundColor: COLORS.surface,
    borderWidth: 1,
    borderColor: COLORS.border,
    borderRadius: RADIUS.lg,
    padding: 16,
    marginBottom: 16,
  },
  manualHeaderBtn: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingVertical: 2,
  },
  manualHeaderLeft: {
    flexDirection: "row",
    alignItems: "center",
    gap: 9,
  },
  manualHeaderText: {
    color: COLORS.textSecondary,
    fontSize: 14,
    fontWeight: "600",
  },
  manualBody: {
    marginTop: 16,
    paddingTop: 14,
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: COLORS.border,
  },
  sectionLabel: {
    color: COLORS.muted,
    fontSize: 11,
    fontWeight: "700",
    letterSpacing: 1.2,
    marginBottom: 12,
  },
  inputLabel: {
    color: COLORS.textSecondary,
    fontSize: 12.5,
    fontWeight: "600",
    marginBottom: 6,
  },
  input: {
    backgroundColor: COLORS.surface2,
    borderWidth: 1,
    borderColor: COLORS.border,
    borderRadius: RADIUS.md,
    paddingHorizontal: 14,
    paddingVertical: 12,
    color: COLORS.text,
    fontSize: 16,
    fontWeight: "600",
    letterSpacing: 0.8,
    marginBottom: 14,
  },
  connectBtn: {
    backgroundColor: COLORS.surface3,
    borderWidth: 1,
    borderColor: COLORS.borderStrong,
    borderRadius: RADIUS.md,
    paddingVertical: 14,
    alignItems: "center",
    marginTop: 2,
  },
  connectBtnDisabled: {
    opacity: 0.45,
  },
  connectBtnText: {
    color: COLORS.text,
    fontSize: 15,
    fontWeight: "700",
  },
  savedRow: {
    flexDirection: "row",
    alignItems: "center",
    paddingVertical: 10,
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: COLORS.border,
  },
  savedMain: {
    flex: 1,
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
  },
  statusDot: {
    width: 9,
    height: 9,
    borderRadius: 5,
  },
  savedName: {
    color: COLORS.text,
    fontSize: 15,
    fontWeight: "600",
  },
  savedMeta: {
    color: COLORS.muted,
    fontSize: 12,
    marginTop: 2,
  },
  delBtn: {
    padding: 8,
  },
  footerToggle: {
    paddingVertical: 10,
    alignItems: "center",
  },
  footerText: {
    color: COLORS.muted,
    fontSize: 13,
    textAlign: "center",
  },
  footerAccent: {
    color: COLORS.accent,
    fontWeight: "600",
  },
  guideCard: {
    backgroundColor: COLORS.surface,
    borderWidth: 1,
    borderColor: "rgba(52, 211, 153, 0.22)",
    borderRadius: RADIUS.lg,
    padding: 16,
    marginTop: 6,
  },
  guideStep: {
    flexDirection: "row",
    alignItems: "flex-start",
    gap: 10,
    marginBottom: 11,
  },
  stepNum: {
    width: 22,
    height: 22,
    borderRadius: 11,
    backgroundColor: "rgba(52, 211, 153, 0.14)",
    borderWidth: 1,
    borderColor: "rgba(52, 211, 153, 0.35)",
    alignItems: "center",
    justifyContent: "center",
    marginTop: 1,
  },
  stepNumText: {
    color: COLORS.accent,
    fontSize: 11.5,
    fontWeight: "700",
  },
  guideStepText: {
    flex: 1,
    color: COLORS.textSecondary,
    fontSize: 13,
    lineHeight: 19,
  },
  guideStrong: {
    color: COLORS.text,
    fontWeight: "600",
  },
  guideBtn: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 7,
    marginTop: 4,
    paddingVertical: 11,
    borderRadius: RADIUS.md,
    backgroundColor: "rgba(52, 211, 153, 0.11)",
    borderWidth: 1,
    borderColor: "rgba(52, 211, 153, 0.32)",
  },
  guideBtnText: {
    color: COLORS.accent,
    fontSize: 13.5,
    fontWeight: "700",
  },
});
