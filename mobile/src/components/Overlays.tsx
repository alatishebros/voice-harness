import React, { useState } from "react";
import {
  Image,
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
import * as Clipboard from "expo-clipboard";
import { Ionicons } from "@expo/vector-icons";
import { COLORS, RADIUS } from "../theme";
import { AppSettings, DEFAULT_RELAY_HTTP, SessionArchive } from "../types";
import { haptics } from "../utils/haptics";
import { formatRelativeTime } from "../utils/qr";

/* ==================== HISTORY ARCHIVE MODAL ==================== */
interface HistoryProps {
  visible: boolean;
  archives: SessionArchive[];
  onClose: () => void;
  onOpenArchive: (arch: SessionArchive) => void;
  onDeleteArchive: (id: string) => void;
  onClearArchives: () => void;
  onSpeak: (text: string) => void;
}

export function HistoryModal({
  visible,
  archives,
  onClose,
  onOpenArchive,
  onDeleteArchive,
  onClearArchives,
  onSpeak,
}: HistoryProps) {
  const [selected, setSelected] = useState<SessionArchive | null>(null);

  return (
    <Modal visible={visible} animationType="slide" onRequestClose={onClose}>
      <View style={styles.root}>
        <View style={styles.header}>
          {selected ? (
            <Pressable
              style={styles.iconBtn}
              onPress={() => {
                haptics.tap();
                setSelected(null);
              }}
            >
              <Ionicons name="chevron-back" size={20} color={COLORS.text} />
            </Pressable>
          ) : (
            <View style={{ width: 38 }} />
          )}
          <Text style={styles.title} numberOfLines={1}>
            {selected ? selected.title || "Session" : "History"}
          </Text>
          <Pressable
            style={styles.iconBtn}
            onPress={() => {
              haptics.tap();
              setSelected(null);
              onClose();
            }}
          >
            <Ionicons name="close" size={20} color={COLORS.textSecondary} />
          </Pressable>
        </View>

        <ScrollView contentContainerStyle={styles.scroll}>
          {selected ? (
            (selected.turns || []).map((t) => (
              <View key={t.turn_id} style={styles.card}>
                <Text style={styles.mutedLine}>{t.prompt}</Text>
                <Text style={styles.bodyLine}>{t.summary || "Done."}</Text>
                {!!t.summary && (
                  <Pressable
                    style={[styles.pillBtn, { alignSelf: "flex-start", marginTop: 10 }]}
                    onPress={() => {
                      haptics.tap();
                      onSpeak(t.summary!);
                    }}
                  >
                    <Ionicons name="volume-medium-outline" size={14} color={COLORS.textSecondary} />
                    <Text style={styles.pillBtnText}>Speak</Text>
                  </Pressable>
                )}
              </View>
            ))
          ) : archives.length === 0 ? (
            <View style={styles.emptyBox}>
              <Ionicons name="time-outline" size={32} color={COLORS.muted} />
              <Text style={styles.emptyTitle}>No archived sessions yet</Text>
              <Text style={styles.emptySub}>
                Completed conversations appear here when you tap + New or after the idle timer.
              </Text>
            </View>
          ) : (
            <>
              {archives.map((arch) => (
                <View key={arch.id} style={styles.archRow}>
                  <Pressable
                    style={{ flex: 1 }}
                    onPress={() => {
                      haptics.tap();
                      setSelected(null);
                      onOpenArchive(arch);
                    }}
                  >
                    <Text style={styles.archTitle} numberOfLines={1}>
                      {arch.title || "Voice session"}
                    </Text>
                    <Text style={styles.archMeta}>
                      {(arch.turns || []).length} turn{(arch.turns || []).length === 1 ? "" : "s"} ·{" "}
                      {formatRelativeTime(arch.ts)} · Tap to continue
                    </Text>
                  </Pressable>
                  <Pressable
                    style={{ padding: 8 }}
                    onPress={() => {
                      haptics.selection();
                      onDeleteArchive(arch.id);
                    }}
                  >
                    <Ionicons name="trash-outline" size={16} color={COLORS.muted} />
                  </Pressable>
                </View>
              ))}
              <Pressable
                style={styles.dangerBtn}
                onPress={() => {
                  haptics.warning();
                  onClearArchives();
                }}
              >
                <Text style={styles.dangerBtnText}>Clear All Archived History</Text>
              </Pressable>
            </>
          )}
        </ScrollView>
      </View>
    </Modal>
  );
}

/* ==================== SETTINGS & WORKSPACE MODAL (Web v42 Parity) ==================== */
interface SettingsProps {
  visible: boolean;
  workspace: string;
  deviceId?: string;
  encrypted?: boolean;
  geminiReady?: boolean;
  settings: AppSettings;
  onClose: () => void;
  onApplyAll: (payload: {
    workspace: string;
    userName: string;
    agentName: string;
    wakeWords: string;
    relayUrl: string;
  }) => void;
  onUpdateSettings: (next: AppSettings) => void;
  onRescan?: () => void;
  onClearFeed?: () => void;
  onPreviewVoice?: (gender: "female" | "male", tone: "calm" | "upbeat") => void;
  onToggleBackgroundWake?: (enabled: boolean) => void;
  offlineSpeechReady?: boolean;
  onDownloadOfflineSpeech?: () => void;
  onTestInstantSummon?: () => void;
}

const IDLE_CHOICES = [
  { label: "5m", value: 5 },
  { label: "10m", value: 10 },
  { label: "30m", value: 30 },
  { label: "Off", value: 0 },
];

export function SettingsModal({
  visible,
  workspace,
  deviceId,
  encrypted,
  geminiReady,
  settings,
  onClose,
  onApplyAll,
  onUpdateSettings,
  onRescan,
  onClearFeed,
  onPreviewVoice,
  onToggleBackgroundWake,
  offlineSpeechReady,
  onDownloadOfflineSpeech,
  onTestInstantSummon,
}: SettingsProps) {
  const [userNameInput, setUserNameInput] = useState(settings.userName || "");
  const [agentNameInput, setAgentNameInput] = useState(settings.agentName || "Mic");
  const [wakeWordsInput, setWakeWordsInput] = useState(settings.wakeWords || "");
  const [wsInput, setWsInput] = useState(workspace);
  const curGender: "female" | "male" = settings.voiceGender === "male" ? "male" : "female";
  const curTone: "calm" | "upbeat" = settings.voiceTone === "upbeat" ? "upbeat" : "calm";

  React.useEffect(() => {
    setWsInput(workspace);
    setUserNameInput(settings.userName || "");
    setAgentNameInput(settings.agentName || "Mic");
    setWakeWordsInput(settings.wakeWords || "");
  }, [workspace, settings.userName, settings.agentName, settings.wakeWords, visible]);

  return (
    <Modal visible={visible} animationType="slide" onRequestClose={onClose}>
      <View style={styles.root}>
        <View style={styles.header}>
          <View style={{ width: 38 }} />
          <View style={{ alignItems: "center", flex: 1 }}>
            <Text style={styles.title}>Settings</Text>
            <Text style={styles.headerSub}>Agent, voice, workspace &amp; diagnostics</Text>
          </View>
          <Pressable
            style={styles.iconBtn}
            onPress={() => {
              haptics.tap();
              onClose();
            }}
          >
            <Ionicons name="close" size={20} color={COLORS.textSecondary} />
          </Pressable>
        </View>

        <ScrollView contentContainerStyle={styles.scroll} keyboardShouldPersistTaps="handled">
          {/* Profile & Wake Words (matches Web v42) */}
          <View style={styles.card}>
            <View style={styles.row2}>
              <View style={{ flex: 1 }}>
                <Text style={styles.fieldLabel}>What name do I call you?</Text>
                <TextInput
                  style={styles.input}
                  value={userNameInput}
                  onChangeText={setUserNameInput}
                  placeholder="Optional nickname"
                  placeholderTextColor={COLORS.muted}
                  maxLength={40}
                />
              </View>
              <View style={{ flex: 1 }}>
                <Text style={styles.fieldLabel}>Agent Name</Text>
                <TextInput
                  style={styles.input}
                  value={agentNameInput}
                  onChangeText={setAgentNameInput}
                  placeholder="Mic"
                  placeholderTextColor={COLORS.muted}
                  maxLength={40}
                />
              </View>
            </View>

            <Text style={styles.fieldLabel}>Custom Wake-Up Words (comma-separated)</Text>
            <TextInput
              style={styles.input}
              value={wakeWordsInput}
              onChangeText={setWakeWordsInput}
              placeholder="Hey Mic, My Mic"
              placeholderTextColor={COLORS.muted}
              maxLength={240}
            />

            <Text style={styles.fieldLabel}>PC Workspace Directory</Text>
            <TextInput
              style={[styles.input, { fontFamily: "monospace", fontSize: 13 }]}
              value={wsInput}
              onChangeText={setWsInput}
              placeholder="C:\path\to\project"
              placeholderTextColor={COLORS.muted}
              autoCapitalize="none"
              autoCorrect={false}
            />
          </View>

          {/* Host Diagnostics Meta Grid */}
          <View style={styles.metaGrid}>
            <View style={styles.metaCell}>
              <Text style={styles.metaLabel}>Assistant</Text>
              <Text style={styles.metaVal}>
                {(settings.agentName || "Mic").trim()} · {geminiReady ? "Ready" : "Key Needed"}
              </Text>
            </View>
            <View style={styles.metaCell}>
              <Text style={styles.metaLabel}>{encrypted ? "Encrypted PC" : "PC Device ID"}</Text>
              <Text style={styles.metaVal} numberOfLines={1}>
                {deviceId ? `${deviceId}${encrypted ? " · E2EE" : ""}` : "Not paired"}
              </Text>
            </View>
          </View>

          {/* AI Voice & Tone */}
          <View style={styles.settingRow}>
            <View style={{ flex: 1 }}>
              <Text style={styles.settingTitle}>AI Voice</Text>
              <Text style={styles.settingDesc}>Female or Male speaking voice</Text>
            </View>
            <View style={styles.segPillWrap}>
              {(["female", "male"] as const).map((g) => {
                const active = curGender === g;
                return (
                  <Pressable
                    key={g}
                    style={[styles.segPillBtn, active && styles.segPillBtnActive]}
                    onPress={() => {
                      haptics.selection();
                      onUpdateSettings({ ...settings, voiceGender: g });
                    }}
                  >
                    <Text style={[styles.segPillText, active && styles.segPillTextActive]}>
                      {g === "male" ? "Male" : "Female"}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
          </View>

          <View style={styles.settingRow}>
            <View style={{ flex: 1 }}>
              <Text style={styles.settingTitle}>Voice Tone</Text>
              <Text style={styles.settingDesc}>Calm &amp; composed or bright &amp; upbeat</Text>
            </View>
            <View style={styles.segPillWrap}>
              {(["calm", "upbeat"] as const).map((t) => {
                const active = curTone === t;
                return (
                  <Pressable
                    key={t}
                    style={[styles.segPillBtn, active && styles.segPillBtnActive]}
                    onPress={() => {
                      haptics.selection();
                      onUpdateSettings({ ...settings, voiceTone: t });
                    }}
                  >
                    <Text style={[styles.segPillText, active && styles.segPillTextActive]}>
                      {t === "upbeat" ? "Upbeat" : "Calm"}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
          </View>

          {!!onPreviewVoice && (
            <View style={styles.settingRow}>
              <View style={{ flex: 1 }}>
                <Text style={styles.settingTitle}>Preview Voice</Text>
                <Text style={styles.settingDesc}>Hear a quick sample of your choice</Text>
              </View>
              <Pressable
                style={styles.ghostPillBtn}
                onPress={() => {
                  haptics.tap();
                  onPreviewVoice(curGender, curTone);
                }}
              >
                <Text style={styles.ghostPillText}>Preview</Text>
              </Pressable>
            </View>
          )}

          {/* Speech Teleprompt (Web v42 Parity) */}
          <View style={styles.settingRow}>
            <View style={{ flex: 1, marginRight: 8 }}>
              <Text style={styles.settingTitle}>Speech Teleprompt</Text>
              <Text style={styles.settingDesc}>
                Off shows signals while speaking; AI refines every prompt before entering chat
              </Text>
            </View>
            <View style={styles.segPillWrap}>
              <Pressable
                style={[styles.segPillBtn, !settings.showTeleprompt && styles.segPillBtnActive]}
                onPress={() => {
                  haptics.selection();
                  onUpdateSettings({ ...settings, showTeleprompt: false });
                }}
              >
                <Text style={[styles.segPillText, !settings.showTeleprompt && styles.segPillTextActive]}>
                  Off
                </Text>
              </Pressable>
              <Pressable
                style={[styles.segPillBtn, settings.showTeleprompt && styles.segPillBtnActive]}
                onPress={() => {
                  haptics.selection();
                  onUpdateSettings({ ...settings, showTeleprompt: true });
                }}
              >
                <Text style={[styles.segPillText, settings.showTeleprompt && styles.segPillTextActive]}>
                  Live
                </Text>
              </Pressable>
            </View>
          </View>

          {/* Auto-Return Home */}
          <View style={styles.settingRow}>
            <View style={{ flex: 1, marginRight: 8 }}>
              <Text style={styles.settingTitle}>Auto-Return Home</Text>
              <Text style={styles.settingDesc}>Archive idle chats to History</Text>
            </View>
            <View style={styles.segPillWrap}>
              {IDLE_CHOICES.map((opt) => {
                const active = settings.idleMinutes === opt.value;
                return (
                  <Pressable
                    key={opt.value}
                    style={[styles.segPillBtn, active && styles.segPillBtnActive]}
                    onPress={() => {
                      haptics.selection();
                      onUpdateSettings({ ...settings, idleMinutes: opt.value });
                    }}
                  >
                    <Text style={[styles.segPillText, active && styles.segPillTextActive]}>
                      {opt.label}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
          </View>

          {/* Home-Screen Summon & Always-On Engine (Platform-specific controls) */}
          <View style={[styles.card, { marginTop: 4 }]}>
            <Text style={styles.kicker}>HOME-SCREEN SUMMON</Text>
            {Platform.OS === "android" ? (
              <>
                <View style={[styles.settingRow, { marginBottom: 10 }]}>
                  <View style={{ flex: 1, marginRight: 8 }}>
                    <Text style={styles.settingTitle}>Background “Hey {(settings.agentName || "Mic").trim()}”</Text>
                    <Text style={styles.settingDesc}>
                      Listen from your phone Home Screen &amp; other apps (uses silent status notification)
                    </Text>
                  </View>
                  <View style={styles.segPillWrap}>
                    <Pressable
                      style={[styles.segPillBtn, !settings.backgroundWake && styles.segPillBtnActive]}
                      onPress={() => {
                        haptics.selection();
                        onToggleBackgroundWake?.(false);
                      }}
                    >
                      <Text style={[styles.segPillText, !settings.backgroundWake && styles.segPillTextActive]}>
                        Off
                      </Text>
                    </Pressable>
                    <Pressable
                      style={[styles.segPillBtn, settings.backgroundWake && styles.segPillBtnActive]}
                      onPress={() => {
                        haptics.selection();
                        onToggleBackgroundWake?.(true);
                      }}
                    >
                      <Text style={[styles.segPillText, settings.backgroundWake && styles.segPillTextActive]}>
                        On
                      </Text>
                    </Pressable>
                  </View>
                </View>

                <View style={[styles.settingRow, { marginBottom: 8 }]}>
                  <View style={{ flex: 1, marginRight: 8 }}>
                    <Text style={styles.settingTitle}>Silent On-Device Speech Pack</Text>
                    <Text style={styles.settingDesc}>
                      {offlineSpeechReady
                        ? "Offline English pack ready — zero system chimes"
                        : "Download offline en-US speech for silent Always-On wake"}
                    </Text>
                  </View>
                  {offlineSpeechReady ? (
                    <View style={[styles.pillBtn, { borderColor: COLORS.accentBorder, backgroundColor: COLORS.accentDim }]}>
                      <Text style={[styles.pillBtnText, { color: COLORS.accent }]}>Ready</Text>
                    </View>
                  ) : (
                    <Pressable
                      style={styles.ghostPillBtn}
                      onPress={() => {
                        haptics.tap();
                        onDownloadOfflineSpeech?.();
                      }}
                    >
                      <Text style={styles.ghostPillText}>Download</Text>
                    </Pressable>
                  )}
                </View>

                <Text style={[styles.mutedLine, { marginBottom: 0 }]}>
                  Tip: Swipe down Quick Settings → Edit and add the “Voice Harness” tile for 1-tap listening from any screen.
                </Text>
              </>
            ) : (
              <>
                <Text style={styles.mutedLine}>
                  Summon from your iPhone Home Screen, Lock Screen, or AirPods using Siri:
                </Text>
                <Text style={[styles.bodyLine, { fontSize: 13.5, color: COLORS.accent, marginBottom: 8 }]}>
                  “Hey Siri, summon Voice Harness”{"\n"}“Hey Siri, ask Voice Harness”
                </Text>
                <Text style={styles.mutedLine}>
                  Or bind the Action Button / Lock Screen Shortcut to open{" "}
                  <Text style={{ color: COLORS.text }}>voiceharness://listen</Text> straight into Listening mode.
                </Text>
                <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8, marginTop: 4 }}>
                  <Pressable
                    style={styles.pillBtn}
                    onPress={() => {
                      haptics.tap();
                      Clipboard.setStringAsync("voiceharness://listen").catch(() => {});
                    }}
                  >
                    <Ionicons name="copy-outline" size={14} color={COLORS.textSecondary} />
                    <Text style={styles.pillBtnText}>Copy Action URL</Text>
                  </Pressable>
                  {!!onTestInstantSummon && (
                    <Pressable
                      style={[styles.pillBtn, { borderColor: COLORS.accentBorder }]}
                      onPress={() => {
                        haptics.tap();
                        onClose();
                        onTestInstantSummon();
                      }}
                    >
                      <Ionicons name="mic-outline" size={14} color={COLORS.accent} />
                      <Text style={[styles.pillBtnText, { color: COLORS.accent }]}>Test Summon</Text>
                    </Pressable>
                  )}
                </View>
              </>
            )}
          </View>

          {/* Action Footer: Rescan | Clear Feed | Apply (matches Web v42) */}
          <View style={styles.actionsSplit}>
            <View style={{ flexDirection: "row", gap: 8 }}>
              {!!onRescan && (
                <Pressable
                  style={styles.ghostPillBtn}
                  onPress={() => {
                    haptics.tap();
                    onRescan();
                  }}
                >
                  <Text style={styles.ghostPillText}>Rescan</Text>
                </Pressable>
              )}
              {!!onClearFeed && (
                <Pressable
                  style={[styles.ghostPillBtn, { borderColor: "rgba(244,63,94,0.35)" }]}
                  onPress={() => {
                    haptics.warning();
                    onClearFeed();
                    onClose();
                  }}
                >
                  <Text style={[styles.ghostPillText, { color: "#fb7185" }]}>Clear Feed</Text>
                </Pressable>
              )}
            </View>
            <Pressable
              style={styles.applyBtn}
              onPress={() => {
                haptics.success();
                onApplyAll({
                  workspace: wsInput.trim(),
                  userName: userNameInput.trim().slice(0, 40),
                  agentName: agentNameInput.trim().slice(0, 40) || "Mic",
                  wakeWords: wakeWordsInput.trim().slice(0, 240),
                  relayUrl: settings.relayUrl || DEFAULT_RELAY_HTTP,
                });
                onClose();
              }}
            >
              <Text style={styles.applyBtnText}>Apply</Text>
            </Pressable>
          </View>

          {/* OpSec-Clean About & Privacy */}
          <View style={[styles.card, { marginTop: 14 }]}>
            <Text style={styles.kicker}>ABOUT &amp; PRIVACY</Text>
            <Text style={styles.mutedLine}>
              Zero-knowledge AES-256-GCM end-to-end encrypted voice control for your desktop. Bring your own AI API key.
            </Text>
            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8, marginTop: 8 }}>
              <Pressable
                style={styles.pillBtn}
                onPress={() => {
                  haptics.tap();
                  Linking.openURL("https://voiceharness.ai");
                }}
              >
                <Ionicons name="globe-outline" size={14} color={COLORS.textSecondary} />
                <Text style={styles.pillBtnText}>voiceharness.ai</Text>
              </Pressable>
              <Pressable
                style={styles.pillBtn}
                onPress={() => {
                  haptics.tap();
                  Linking.openURL("https://voiceharness.ai/privacy");
                }}
              >
                <Ionicons name="shield-checkmark-outline" size={14} color={COLORS.textSecondary} />
                <Text style={styles.pillBtnText}>Privacy Policy</Text>
              </Pressable>
              <Pressable
                style={styles.pillBtn}
                onPress={() => {
                  haptics.tap();
                  Linking.openURL("mailto:support@voiceharness.ai");
                }}
              >
                <Ionicons name="mail-outline" size={14} color={COLORS.textSecondary} />
                <Text style={styles.pillBtnText}>support@voiceharness.ai</Text>
              </Pressable>
            </View>
          </View>
        </ScrollView>
      </View>
    </Modal>
  );
}

/* ==================== SCREEN PEEK / GIT DIFF MODAL ==================== */
interface InspectorProps {
  visible: boolean;
  title: string;
  imageB64?: string;
  imageMime?: string;
  textContent?: string;
  onClose: () => void;
  onRefresh?: () => void;
}

export function InspectorModal({
  visible,
  title,
  imageB64,
  imageMime = "image/jpeg",
  textContent,
  onClose,
  onRefresh,
}: InspectorProps) {
  return (
    <Modal visible={visible} animationType="fade" onRequestClose={onClose}>
      <View style={styles.root}>
        <View style={styles.header}>
          {onRefresh ? (
            <Pressable
              style={styles.iconBtn}
              onPress={() => {
                haptics.tap();
                onRefresh();
              }}
            >
              <Ionicons name="refresh" size={18} color={COLORS.text} />
            </Pressable>
          ) : (
            <View style={{ width: 38 }} />
          )}
          <Text style={styles.title} numberOfLines={1} ellipsizeMode="tail">
            {title}
          </Text>
          <Pressable
            style={styles.iconBtn}
            onPress={() => {
              haptics.tap();
              onClose();
            }}
          >
            <Ionicons name="close" size={20} color={COLORS.textSecondary} />
          </Pressable>
        </View>

        <ScrollView contentContainerStyle={styles.scroll}>
          {imageB64 ? (
            <Image
              source={{ uri: `data:${imageMime};base64,${imageB64}` }}
              style={styles.fullShot}
              resizeMode="contain"
            />
          ) : (
            <View style={styles.card}>
              <Text style={styles.mono} selectable>
                {textContent || "Loading…"}
              </Text>
            </View>
          )}
        </ScrollView>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
    backgroundColor: COLORS.bg,
  },
  header: {
    paddingTop: 54,
    paddingBottom: 14,
    paddingHorizontal: 18,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 10,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: COLORS.border,
  },
  title: {
    flex: 1,
    minWidth: 0,
    color: COLORS.text,
    fontSize: 16.5,
    fontWeight: "600",
    textAlign: "center",
  },
  headerSub: {
    color: COLORS.muted,
    fontSize: 11.5,
    marginTop: 2,
  },
  iconBtn: {
    width: 36,
    height: 36,
    flexShrink: 0,
    borderRadius: 18,
    backgroundColor: COLORS.surface2,
    borderWidth: 1,
    borderColor: COLORS.border,
    alignItems: "center",
    justifyContent: "center",
  },
  scroll: {
    padding: 16,
    paddingBottom: 56,
  },
  card: {
    backgroundColor: COLORS.surface,
    borderWidth: 1,
    borderColor: COLORS.border,
    borderRadius: RADIUS.lg,
    padding: 15,
    marginBottom: 12,
  },
  row2: {
    flexDirection: "row",
    gap: 10,
  },
  fieldLabel: {
    color: COLORS.muted,
    fontSize: 11.5,
    fontWeight: "600",
    marginBottom: 6,
  },
  kicker: {
    color: COLORS.muted,
    fontSize: 11,
    fontWeight: "700",
    letterSpacing: 1.2,
    marginBottom: 8,
  },
  mutedLine: {
    color: COLORS.muted,
    fontSize: 12.5,
    lineHeight: 18,
    marginBottom: 6,
  },
  bodyLine: {
    color: COLORS.text,
    fontSize: 15,
    lineHeight: 21,
  },
  input: {
    backgroundColor: COLORS.surface2,
    borderWidth: 1,
    borderColor: COLORS.border,
    borderRadius: RADIUS.md,
    paddingHorizontal: 12,
    paddingVertical: 10,
    color: COLORS.text,
    fontSize: 14,
    marginBottom: 12,
  },
  metaGrid: {
    flexDirection: "row",
    gap: 10,
    marginBottom: 12,
  },
  metaCell: {
    flex: 1,
    backgroundColor: COLORS.surface2,
    borderWidth: 1,
    borderColor: COLORS.border,
    borderRadius: RADIUS.md,
    padding: 11,
  },
  metaLabel: {
    color: COLORS.muted,
    fontSize: 11,
  },
  metaVal: {
    color: COLORS.text,
    fontSize: 12.5,
    fontWeight: "600",
    marginTop: 3,
  },
  settingRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    backgroundColor: COLORS.surface2,
    borderWidth: 1,
    borderColor: COLORS.border,
    borderRadius: RADIUS.md,
    paddingHorizontal: 13,
    paddingVertical: 11,
    marginBottom: 10,
  },
  settingTitle: {
    color: COLORS.text,
    fontSize: 13.5,
    fontWeight: "600",
  },
  settingDesc: {
    color: COLORS.muted,
    fontSize: 11.5,
    marginTop: 2,
    lineHeight: 15,
  },
  segPillWrap: {
    flexDirection: "row",
    backgroundColor: COLORS.bg,
    borderWidth: 1,
    borderColor: COLORS.border,
    borderRadius: RADIUS.pill,
    padding: 3,
    gap: 2,
  },
  segPillBtn: {
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: RADIUS.pill,
  },
  segPillBtnActive: {
    backgroundColor: COLORS.text,
  },
  segPillText: {
    color: COLORS.muted,
    fontSize: 11.5,
    fontWeight: "600",
  },
  segPillTextActive: {
    color: COLORS.bg,
  },
  ghostPillBtn: {
    paddingHorizontal: 13,
    paddingVertical: 7,
    borderRadius: RADIUS.pill,
    borderWidth: 1,
    borderColor: COLORS.borderStrong,
    backgroundColor: "transparent",
  },
  ghostPillText: {
    color: COLORS.textSecondary,
    fontSize: 12.5,
    fontWeight: "500",
  },
  actionsSplit: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    marginTop: 4,
  },
  applyBtn: {
    backgroundColor: COLORS.text,
    borderRadius: RADIUS.pill,
    paddingHorizontal: 22,
    paddingVertical: 10,
  },
  applyBtnText: {
    color: COLORS.bg,
    fontSize: 13.5,
    fontWeight: "700",
  },
  emptyBox: {
    alignItems: "center",
    paddingVertical: 64,
    paddingHorizontal: 24,
  },
  emptyTitle: {
    color: COLORS.text,
    fontSize: 17,
    fontWeight: "600",
    marginTop: 14,
    marginBottom: 6,
  },
  emptySub: {
    color: COLORS.muted,
    fontSize: 13.5,
    textAlign: "center",
    lineHeight: 20,
  },
  archRow: {
    flexDirection: "row",
    alignItems: "center",
    backgroundColor: COLORS.surface,
    borderWidth: 1,
    borderColor: COLORS.border,
    borderRadius: RADIUS.md,
    paddingVertical: 13,
    paddingHorizontal: 15,
    marginBottom: 10,
  },
  archTitle: {
    color: COLORS.text,
    fontSize: 15,
    fontWeight: "600",
  },
  archMeta: {
    color: COLORS.muted,
    fontSize: 12,
    marginTop: 3,
  },
  dangerBtn: {
    marginTop: 10,
    paddingVertical: 13,
    borderRadius: RADIUS.md,
    backgroundColor: COLORS.dangerDim,
    borderWidth: 1,
    borderColor: "rgba(244,63,94,0.35)",
    alignItems: "center",
  },
  dangerBtnText: {
    color: "#fda4af",
    fontSize: 13.5,
    fontWeight: "600",
  },
  pillBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: RADIUS.pill,
    backgroundColor: COLORS.surface2,
    borderWidth: 1,
    borderColor: COLORS.border,
  },
  pillBtnText: {
    color: COLORS.textSecondary,
    fontSize: 12,
    fontWeight: "500",
  },
  fullShot: {
    width: "100%",
    height: 460,
    borderRadius: RADIUS.md,
    backgroundColor: COLORS.surface,
  },
  mono: {
    color: COLORS.textSecondary,
    fontFamily: "monospace",
    fontSize: 12.5,
    lineHeight: 18,
  },
});
