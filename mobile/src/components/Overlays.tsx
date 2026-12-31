import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  Image,
  Linking,
  Modal,
  PanResponder,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  useWindowDimensions,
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

function extractArchiveSnippet(arch: SessionArchive, qLow: string): string {
  for (const t of arch.turns || []) {
    const fields: [string, string | undefined][] = [
      ["You", t.prompt],
      ["Reply", t.summary],
      ["Log", t.raw_output],
    ];
    for (const [label, raw] of fields) {
      const txt = String(raw || "");
      if (!txt) continue;
      const idx = txt.toLowerCase().indexOf(qLow);
      if (idx >= 0) {
        const s = Math.max(0, idx - 26);
        const e = Math.min(txt.length, idx + qLow.length + 52);
        return `${label}: ${s > 0 ? "…" : ""}${txt.slice(s, e).replace(/\s+/g, " ").trim()}${e < txt.length ? "…" : ""}`;
      }
    }
  }
  return "";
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
  const [query, setQuery] = useState("");

  useEffect(() => {
    if (!visible) {
      setSelected(null);
      setQuery("");
    }
  }, [visible]);

  const qLow = query.trim().toLowerCase();
  const filteredArchives = useMemo(() => {
    if (!qLow) return archives;
    return archives.filter((arch) => {
      if ((arch.title || "").toLowerCase().includes(qLow)) return true;
      return (arch.turns || []).some(
        (t) =>
          (t.prompt || "").toLowerCase().includes(qLow) ||
          (t.summary || "").toLowerCase().includes(qLow) ||
          (t.raw_output || "").toLowerCase().includes(qLow)
      );
    });
  }, [archives, qLow]);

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

        {!selected && archives.length > 0 && (
          <View style={styles.searchWrap}>
            <Ionicons name="search-outline" size={16} color={COLORS.muted} />
            <TextInput
              style={styles.searchInput}
              value={query}
              onChangeText={setQuery}
              placeholder="Search conversations & logs by word…"
              placeholderTextColor={COLORS.muted}
              autoCapitalize="none"
              autoCorrect={false}
              returnKeyType="search"
            />
            {!!query && (
              <Pressable onPress={() => setQuery("")} hitSlop={8}>
                <Ionicons name="close-circle" size={16} color={COLORS.muted} />
              </Pressable>
            )}
          </View>
        )}

        <ScrollView contentContainerStyle={styles.scroll} keyboardShouldPersistTaps="handled">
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
          ) : filteredArchives.length === 0 ? (
            <View style={styles.emptyBox}>
              <Ionicons name="search-outline" size={32} color={COLORS.muted} />
              <Text style={styles.emptyTitle}>No matches found</Text>
              <Text style={styles.emptySub}>
                No conversations or logs contain “{query.trim()}”.
              </Text>
            </View>
          ) : (
            <>
              {filteredArchives.map((arch) => {
                const snippet = qLow ? extractArchiveSnippet(arch, qLow) : "";
                return (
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
                      {!!snippet && (
                        <Text style={styles.archSnippet} numberOfLines={2}>
                          {snippet}
                        </Text>
                      )}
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
                );
              })}
              {!qLow && (
                <Pressable
                  style={styles.dangerBtn}
                  onPress={() => {
                    haptics.warning();
                    onClearArchives();
                  }}
                >
                  <Text style={styles.dangerBtnText}>Clear All Archived History</Text>
                </Pressable>
              )}
            </>
          )}
        </ScrollView>
      </View>
    </Modal>
  );
}

/* ==================== 1-TAP VISUAL PC WORKSPACE BROWSER (OPTION A) ==================== */
interface DirEntry {
  name: string;
  path: string;
}
interface RootEntry {
  label: string;
  path: string;
}
interface ListDirsResponse {
  ok?: boolean;
  path?: string;
  parent?: string;
  dirs?: DirEntry[];
  roots?: RootEntry[];
  recent?: string[];
  error?: string;
}
interface WorkspaceQuickProps {
  visible: boolean;
  workspace: string;
  onClose: () => void;
  onApply: (nextWorkspace: string) => void;
  onListDirs?: (path: string) => Promise<ListDirsResponse>;
}

export function WorkspaceQuickModal({
  visible,
  workspace,
  onClose,
  onApply,
  onListDirs,
}: WorkspaceQuickProps) {
  const [val, setVal] = useState(workspace);
  const [loading, setLoading] = useState(false);
  const [errMsg, setErrMsg] = useState("");
  const [parentPath, setParentPath] = useState("");
  const [dirs, setDirs] = useState<DirEntry[]>([]);
  const [roots, setRoots] = useState<RootEntry[]>([]);
  const [recents, setRecents] = useState<string[]>([]);

  const browse = async (targetPath: string) => {
    if (!onListDirs) return;
    setLoading(true);
    setErrMsg("");
    try {
      const res = await onListDirs(targetPath);
      if (res && res.ok) {
        if (res.path) setVal(res.path);
        setParentPath(res.parent || "");
        setDirs(Array.isArray(res.dirs) ? res.dirs : []);
        setRoots(Array.isArray(res.roots) ? res.roots : []);
        setRecents(Array.isArray(res.recent) ? res.recent : []);
      } else {
        setErrMsg(res?.error || "Could not browse folders — type a path above.");
      }
    } catch (e: any) {
      setErrMsg(e?.message || "PC offline or older host — type a path above.");
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (visible) {
      setVal(workspace);
      setErrMsg("");
      if (onListDirs) browse(workspace);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [workspace, visible]);

  const quickChips: RootEntry[] = useMemo(() => {
    const out = [...roots];
    for (const rp of recents) {
      const base = rp.replace(/[\\/]+$/, "").split(/[\\/]/).filter(Boolean).pop() || rp;
      if (!out.some((x) => x.path === rp)) out.push({ label: `★ ${base}`, path: rp });
    }
    return out;
  }, [roots, recents]);

  return (
    <Modal visible={visible} transparent animationType="fade" onRequestClose={onClose}>
      <View style={styles.quickBackdrop}>
        <View style={[styles.quickCard, { maxHeight: "82%" }]}>
          <View style={styles.quickHead}>
            <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
              <Ionicons name="folder" size={19} color="#d97706" />
              <Text style={styles.title}>PC Workspace</Text>
            </View>
            <Pressable style={styles.iconBtn} onPress={onClose}>
              <Ionicons name="close" size={18} color={COLORS.textSecondary} />
            </Pressable>
          </View>

          {quickChips.length > 0 && (
            <ScrollView
              horizontal
              showsHorizontalScrollIndicator={false}
              style={{ marginBottom: 10, maxHeight: 34 }}
              contentContainerStyle={{ gap: 6, alignItems: "center" }}
            >
              {quickChips.map((r) => (
                <Pressable
                  key={r.path}
                  style={styles.langChip}
                  onPress={() => {
                    haptics.selection();
                    browse(r.path);
                  }}
                >
                  <Text style={styles.langChipText}>{r.label}</Text>
                </Pressable>
              ))}
            </ScrollView>
          )}

          <View style={{ flexDirection: "row", gap: 8, marginBottom: 10 }}>
            <TextInput
              style={[styles.input, { flex: 1, fontFamily: "monospace", fontSize: 12.5, marginBottom: 0 }]}
              value={val}
              onChangeText={setVal}
              placeholder="C:\Users\You\Projects\MyApp"
              placeholderTextColor={COLORS.muted}
              autoCapitalize="none"
              autoCorrect={false}
              returnKeyType="go"
              onSubmitEditing={() => browse(val.trim())}
            />
            {!!onListDirs && (
              <Pressable
                style={[styles.ghostPillBtn, { justifyContent: "center" }]}
                onPress={() => browse(val.trim())}
              >
                <Text style={styles.ghostPillText}>Open</Text>
              </Pressable>
            )}
          </View>

          {!!onListDirs && (
            <ScrollView style={{ maxHeight: 250, marginBottom: 12 }} keyboardShouldPersistTaps="handled">
              {loading ? (
                <Text style={[styles.mutedLine, { textAlign: "center", paddingVertical: 18 }]}>
                  Loading PC folders…
                </Text>
              ) : errMsg ? (
                <Text style={[styles.mutedLine, { textAlign: "center", paddingVertical: 14 }]}>
                  {errMsg}
                </Text>
              ) : (
                <>
                  {!!parentPath && (
                    <Pressable
                      style={styles.folderRow}
                      onPress={() => {
                        haptics.selection();
                        browse(parentPath);
                      }}
                    >
                      <Ionicons name="arrow-up-circle-outline" size={17} color="#d97706" />
                      <Text style={styles.folderRowText} numberOfLines={1}>
                        .. (Parent folder)
                      </Text>
                    </Pressable>
                  )}
                  {dirs.length === 0 ? (
                    <Text style={[styles.mutedLine, { textAlign: "center", paddingVertical: 14 }]}>
                      No subfolders here — tap Use This Folder below.
                    </Text>
                  ) : (
                    dirs.map((d) => (
                      <Pressable
                        key={d.path}
                        style={styles.folderRow}
                        onPress={() => {
                          haptics.selection();
                          browse(d.path);
                        }}
                      >
                        <Ionicons name="folder" size={16} color="#d97706" />
                        <Text style={styles.folderRowText} numberOfLines={1}>
                          {d.name}
                        </Text>
                        <Ionicons name="chevron-forward" size={14} color={COLORS.muted} />
                      </Pressable>
                    ))
                  )}
                </>
              )}
            </ScrollView>
          )}

          <View style={{ flexDirection: "row", justifyContent: "flex-end", gap: 8 }}>
            <Pressable style={styles.ghostPillBtn} onPress={onClose}>
              <Text style={styles.ghostPillText}>Cancel</Text>
            </Pressable>
            <Pressable
              style={styles.applyBtn}
              onPress={() => {
                if (!val.trim()) return;
                haptics.success();
                onApply(val.trim());
                onClose();
              }}
            >
              <Text style={styles.applyBtnText}>Use This Folder</Text>
            </Pressable>
          </View>
        </View>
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

const VOICE_LANG_CHOICES = [
  { code: "en-US", label: "English (US)" },
  { code: "en-GB", label: "English (UK)" },
  { code: "en-NG", label: "English (NG)" },
  { code: "yo-NG", label: "Yoruba (NG)" },
  { code: "de-DE", label: "Deutsch" },
  { code: "nl-NL", label: "Nederlands" },
  { code: "es-ES", label: "Español" },
  { code: "fr-FR", label: "Français" },
  { code: "it-IT", label: "Italiano" },
  { code: "pt-BR", label: "Português" },
  { code: "hi-IN", label: "हिन्दी" },
  { code: "ja-JP", label: "日本語" },
  { code: "ko-KR", label: "한국어" },
  { code: "zh-CN", label: "中文" },
  { code: "ar-SA", label: "العربية" },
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

          <View style={[styles.card, { paddingVertical: 12, marginBottom: 10 }]}>
            <Text style={styles.settingTitle}>Voice Language</Text>
            <Text style={[styles.settingDesc, { marginBottom: 10 }]}>
              Spoken prompt &amp; reply language (Yoruba uses AI audio transcription)
            </Text>
            <View style={styles.langGrid}>
              {VOICE_LANG_CHOICES.map((opt) => {
                const active = (settings.voiceLang || "en-US") === opt.code;
                return (
                  <Pressable
                    key={opt.code}
                    style={[styles.langChip, active && styles.langChipActive]}
                    onPress={() => {
                      haptics.selection();
                      onUpdateSettings({ ...settings, voiceLang: opt.code });
                    }}
                  >
                    <Text style={[styles.langChipText, active && styles.langChipTextActive]}>
                      {opt.label}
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
  const { width: winW, height: winH } = useWindowDimensions();
  const isImage = Boolean(imageB64);
  const [preferLandscape, setPreferLandscape] = useState(true);
  const [zoom, setZoom] = useState(1);
  const [pan, setPan] = useState({ x: 0, y: 0 });

  const isPortraitScreen = winH > winW;
  const isRotated = isImage && preferLandscape && isPortraitScreen;
  const stageW = isRotated ? winH : winW;
  const stageH = Math.max(200, (isRotated ? winW : winH) - 62);

  const zoomRef = useRef(1);
  const panRef = useRef({ x: 0, y: 0 });
  const isRotatedRef = useRef(isRotated);
  const stageSizeRef = useRef({ w: stageW, h: stageH });
  const pinchRef = useRef({ dist: 0, startZoom: 1 });
  const dragRef = useRef<{ x: number; y: number; px: number; py: number } | null>(null);
  const lastTapRef = useRef(0);

  isRotatedRef.current = isRotated;
  stageSizeRef.current = { w: stageW, h: stageH };

  const clampAndSet = (nextZ: number, nextX: number, nextY: number) => {
    const z = Math.max(1, Math.min(5, nextZ));
    if (z <= 1.01) {
      zoomRef.current = 1;
      panRef.current = { x: 0, y: 0 };
      setZoom(1);
      setPan({ x: 0, y: 0 });
      return;
    }
    const { w, h } = stageSizeRef.current;
    const maxX = Math.max(0, (w * (z - 1)) / 2 + 40);
    const maxY = Math.max(0, (h * (z - 1)) / 2 + 40);
    const cx = Math.max(-maxX, Math.min(maxX, nextX));
    const cy = Math.max(-maxY, Math.min(maxY, nextY));
    zoomRef.current = z;
    panRef.current = { x: cx, y: cy };
    setZoom(z);
    setPan({ x: cx, y: cy });
  };

  useEffect(() => {
    if (visible) {
      setPreferLandscape(true);
      clampAndSet(1, 0, 0);
    }
  }, [visible, imageB64]);

  const panResponder = useMemo(
    () =>
      PanResponder.create({
        onStartShouldSetPanResponder: () => true,
        onMoveShouldSetPanResponder: (_, gs) => Math.abs(gs.dx) > 2 || Math.abs(gs.dy) > 2,
        onPanResponderGrant: (evt) => {
          const touches = evt.nativeEvent.touches;
          if (touches.length >= 2) {
            const dx = touches[0].pageX - touches[1].pageX;
            const dy = touches[0].pageY - touches[1].pageY;
            pinchRef.current = { dist: Math.hypot(dx, dy) || 1, startZoom: zoomRef.current };
            dragRef.current = null;
          } else if (touches.length === 1) {
            const now = Date.now();
            if (now - lastTapRef.current < 280) {
              lastTapRef.current = 0;
              const next = zoomRef.current > 1.2 ? 1 : 2.5;
              clampAndSet(next, 0, 0);
              return;
            }
            lastTapRef.current = now;
            if (zoomRef.current > 1) {
              dragRef.current = {
                x: touches[0].pageX,
                y: touches[0].pageY,
                px: panRef.current.x,
                py: panRef.current.y,
              };
            }
          }
        },
        onPanResponderMove: (evt) => {
          const touches = evt.nativeEvent.touches;
          if (touches.length >= 2) {
            const dx = touches[0].pageX - touches[1].pageX;
            const dy = touches[0].pageY - touches[1].pageY;
            const dist = Math.hypot(dx, dy) || 1;
            if (!pinchRef.current.dist) {
              pinchRef.current = { dist, startZoom: zoomRef.current };
              return;
            }
            const nextZ = pinchRef.current.startZoom * (dist / pinchRef.current.dist);
            clampAndSet(nextZ, panRef.current.x, panRef.current.y);
          } else if (touches.length === 1 && dragRef.current && zoomRef.current > 1) {
            const rawDx = touches[0].pageX - dragRef.current.x;
            const rawDy = touches[0].pageY - dragRef.current.y;
            const localDx = isRotatedRef.current ? rawDy : rawDx;
            const localDy = isRotatedRef.current ? -rawDx : rawDy;
            clampAndSet(zoomRef.current, dragRef.current.px + localDx, dragRef.current.py + localDy);
          }
        },
        onPanResponderRelease: () => {
          pinchRef.current.dist = 0;
          dragRef.current = null;
        },
        onPanResponderTerminate: () => {
          pinchRef.current.dist = 0;
          dragRef.current = null;
        },
      }),
    []
  );

  if (isImage) {
    return (
      <Modal
        visible={visible}
        animationType="fade"
        supportedOrientations={["portrait", "landscape"]}
        onRequestClose={onClose}
      >
        <View style={styles.shotBackdrop}>
          <View
            style={[
              styles.shotFrame,
              isRotated
                ? {
                    width: winH,
                    height: winW,
                    transform: [{ rotate: "90deg" }],
                  }
                : { width: winW, height: winH },
            ]}
          >
            <View style={[styles.shotHeader, !isRotated && { paddingTop: Platform.OS === "ios" ? 50 : 18 }]}>
              <Text style={styles.shotTitle} numberOfLines={1} ellipsizeMode="tail">
                {title}
              </Text>
              <View style={styles.shotActions}>
                <View style={styles.zoomGroup}>
                  <Pressable
                    style={styles.zoomBtn}
                    onPress={() => {
                      haptics.tap();
                      clampAndSet(zoomRef.current / 1.4, panRef.current.x, panRef.current.y);
                    }}
                  >
                    <Text style={styles.zoomBtnText}>−</Text>
                  </Pressable>
                  <Pressable
                    style={styles.zoomPctBtn}
                    onPress={() => {
                      haptics.tap();
                      clampAndSet(1, 0, 0);
                    }}
                  >
                    <Text style={styles.zoomPctText}>{Math.round(zoom * 100)}%</Text>
                  </Pressable>
                  <Pressable
                    style={styles.zoomBtn}
                    onPress={() => {
                      haptics.tap();
                      clampAndSet(zoomRef.current * 1.4, panRef.current.x, panRef.current.y);
                    }}
                  >
                    <Text style={styles.zoomBtnText}>+</Text>
                  </Pressable>
                </View>

                <Pressable
                  style={styles.iconBtn}
                  onPress={() => {
                    haptics.tap();
                    setPreferLandscape((v) => !v);
                    clampAndSet(1, 0, 0);
                  }}
                >
                  <Ionicons name="sync-outline" size={17} color={COLORS.text} />
                </Pressable>

                {onRefresh ? (
                  <Pressable
                    style={styles.iconBtn}
                    onPress={() => {
                      haptics.tap();
                      clampAndSet(1, 0, 0);
                      onRefresh();
                    }}
                  >
                    <Ionicons name="refresh" size={17} color={COLORS.text} />
                  </Pressable>
                ) : null}

                <Pressable
                  style={styles.iconBtn}
                  onPress={() => {
                    haptics.tap();
                    onClose();
                  }}
                >
                  <Ionicons name="close" size={19} color={COLORS.textSecondary} />
                </Pressable>
              </View>
            </View>

            <View style={styles.shotStage} {...panResponder.panHandlers}>
              <Image
                source={{ uri: `data:${imageMime};base64,${imageB64}` }}
                style={[
                  styles.shotImg,
                  {
                    transform: [
                      { translateX: pan.x },
                      { translateY: pan.y },
                      { scale: zoom },
                    ],
                  },
                ]}
                resizeMode="contain"
              />
            </View>
          </View>
        </View>
      </Modal>
    );
  }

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
          <View style={styles.card}>
            <Text style={styles.mono} selectable>
              {textContent || "Loading…"}
            </Text>
          </View>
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
  archSnippet: {
    color: COLORS.accent,
    fontSize: 12,
    marginTop: 5,
    lineHeight: 16,
  },
  searchWrap: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    marginHorizontal: 16,
    marginTop: 10,
    marginBottom: 4,
    paddingHorizontal: 12,
    height: 40,
    borderRadius: RADIUS.md,
    backgroundColor: COLORS.surface,
    borderWidth: 1,
    borderColor: COLORS.border,
  },
  searchInput: {
    flex: 1,
    color: COLORS.text,
    fontSize: 13.5,
    paddingVertical: 0,
  },
  langGrid: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 6,
  },
  langChip: {
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: RADIUS.pill,
    borderWidth: 1,
    borderColor: COLORS.border,
    backgroundColor: COLORS.bg,
  },
  langChipActive: {
    backgroundColor: COLORS.text,
    borderColor: COLORS.text,
  },
  langChipText: {
    color: COLORS.muted,
    fontSize: 11.5,
    fontWeight: "600",
  },
  langChipTextActive: {
    color: COLORS.bg,
  },
  quickBackdrop: {
    flex: 1,
    backgroundColor: "rgba(0,0,0,0.72)",
    justifyContent: "center",
    paddingHorizontal: 20,
  },
  quickCard: {
    backgroundColor: COLORS.surface,
    borderRadius: 20,
    borderWidth: 1,
    borderColor: COLORS.borderStrong,
    padding: 18,
  },
  quickHead: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    marginBottom: 10,
  },
  folderRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
    paddingHorizontal: 11,
    paddingVertical: 10,
    borderRadius: RADIUS.md,
    backgroundColor: COLORS.bg,
    borderWidth: 1,
    borderColor: COLORS.border,
    marginBottom: 6,
  },
  folderRowText: {
    flex: 1,
    color: COLORS.text,
    fontSize: 13.5,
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
  shotBackdrop: {
    flex: 1,
    backgroundColor: "#000000",
    alignItems: "center",
    justifyContent: "center",
  },
  shotFrame: {
    backgroundColor: "#000000",
    flexDirection: "column",
  },
  shotHeader: {
    paddingTop: 12,
    paddingBottom: 10,
    paddingHorizontal: 18,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 10,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: COLORS.border,
  },
  shotTitle: {
    flex: 1,
    minWidth: 0,
    color: COLORS.text,
    fontSize: 15,
    fontWeight: "600",
  },
  shotActions: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    flexShrink: 0,
  },
  zoomGroup: {
    flexDirection: "row",
    alignItems: "center",
    backgroundColor: COLORS.surface2,
    borderWidth: 1,
    borderColor: COLORS.border,
    borderRadius: RADIUS.pill,
    paddingHorizontal: 4,
    paddingVertical: 2,
  },
  zoomBtn: {
    width: 28,
    height: 28,
    alignItems: "center",
    justifyContent: "center",
  },
  zoomBtnText: {
    color: COLORS.text,
    fontSize: 16,
    fontWeight: "600",
  },
  zoomPctBtn: {
    paddingHorizontal: 6,
    height: 28,
    alignItems: "center",
    justifyContent: "center",
  },
  zoomPctText: {
    color: COLORS.textSecondary,
    fontSize: 12,
    fontWeight: "600",
  },
  shotStage: {
    flex: 1,
    overflow: "hidden",
    alignItems: "center",
    justifyContent: "center",
    backgroundColor: "#050608",
  },
  shotImg: {
    width: "100%",
    height: "100%",
  },
  mono: {
    color: COLORS.textSecondary,
    fontFamily: "monospace",
    fontSize: 12.5,
    lineHeight: 18,
  },
});
