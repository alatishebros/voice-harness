import React, { useState } from "react";
import {
  ActivityIndicator,
  Image,
  Pressable,
  StyleSheet,
  Text,
  View,
} from "react-native";
import * as Clipboard from "expo-clipboard";
import { Ionicons } from "@expo/vector-icons";
import { COLORS, RADIUS } from "../theme";
import { TurnRecord } from "../types";
import { haptics } from "../utils/haptics";

interface Props {
  turn: TurnRecord;
  onSpeak: (text: string) => void;
  onPreviewImage: (b64: string, title?: string) => void;
  onRetry?: (turn: TurnRecord) => void;
}

export function TurnCard({ turn, onSpeak, onPreviewImage, onRetry }: Props) {
  const [expanded, setExpanded] = useState(false);
  const [copied, setCopied] = useState(false);
  const isRunning = turn.status === "running";
  const isRetryable =
    (turn.status === "error" || turn.status === "cancelled") &&
    Boolean(turn.prompt || turn._retryAudioB64);
  const summaryText = isRunning
    ? ""
    : turn.summary?.trim() ||
      turn.raw_output?.trim() ||
      (turn.status === "cancelled" ? "Stopped." : "Done.");

  const handleCopy = async () => {
    if (!summaryText) return;
    haptics.selection();
    await Clipboard.setStringAsync(summaryText);
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  };

  return (
    <View style={styles.card}>
      {/* User Prompt */}
      <View style={styles.promptRow}>
        <Ionicons
          name={turn.source === "voice" ? "mic-outline" : "terminal-outline"}
          size={14}
          color={turn.source === "voice" ? COLORS.accent : COLORS.muted}
          style={{ marginTop: 2 }}
        />
        <Text style={styles.promptText}>{turn.prompt}</Text>
      </View>

      {/* Silent AI Progress while running (zero raw log spam) */}
      {isRunning ? (
        <View style={styles.progressBox}>
          <View style={styles.progressRow}>
            <ActivityIndicator size="small" color={COLORS.accent} />
            <Text style={styles.progressText}>
              {turn.step_status || "Mic is working…"}
            </Text>
          </View>
          {!!turn.step_trail?.length && (
            <Text style={styles.trailText} numberOfLines={2}>
              {turn.step_trail.slice(-3).join(" · ")}
            </Text>
          )}
        </View>
      ) : (
        <View style={styles.replyBox}>
          <Text style={styles.summaryText}>{summaryText}</Text>

          {/* Optional live desktop screenshot thumbnail */}
          {!!turn.screenshot_b64 && (
            <Pressable
              style={styles.shotWrap}
              onPress={() => {
                haptics.tap();
                onPreviewImage(turn.screenshot_b64!, turn.active_window || "PC Screen");
              }}
            >
              <Image
                source={{ uri: `data:image/png;base64,${turn.screenshot_b64}` }}
                style={styles.shotImg}
                resizeMode="cover"
              />
              <View style={styles.shotBadge}>
                <Ionicons name="expand-outline" size={12} color={COLORS.text} />
                <Text style={styles.shotBadgeText} numberOfLines={1}>
                  {turn.active_window || "View screen"}
                </Text>
              </View>
            </Pressable>
          )}

          {/* Action Footer */}
          <View style={styles.actionsRow}>
            {isRetryable && !!onRetry && (
              <Pressable
                style={[styles.chipBtn, { borderColor: COLORS.accentBorder, backgroundColor: COLORS.accentDim }]}
                onPress={() => {
                  haptics.tap();
                  onRetry(turn);
                }}
              >
                <Ionicons name="refresh" size={14} color={COLORS.accent} />
                <Text style={[styles.chipText, { color: COLORS.accent, fontWeight: "700" }]}>Retry</Text>
              </Pressable>
            )}
            {!!summaryText && (
              <>
                <Pressable
                  style={styles.chipBtn}
                  onPress={() => {
                    haptics.tap();
                    onSpeak(summaryText);
                  }}
                >
                  <Ionicons name="volume-medium-outline" size={14} color={COLORS.textSecondary} />
                  <Text style={styles.chipText}>Speak</Text>
                </Pressable>
                <Pressable style={styles.chipBtn} onPress={handleCopy}>
                  <Ionicons
                    name={copied ? "checkmark" : "copy-outline"}
                    size={13}
                    color={copied ? COLORS.accent : COLORS.textSecondary}
                  />
                  <Text style={[styles.chipText, copied && { color: COLORS.accent }]}>
                    {copied ? "Copied" : "Copy"}
                  </Text>
                </Pressable>
              </>
            )}

            {!!turn.raw_output && (
              <Pressable
                style={[styles.chipBtn, { marginLeft: "auto" }]}
                onPress={() => {
                  haptics.selection();
                  setExpanded((v) => !v);
                }}
              >
                <Text style={styles.chipText}>
                  {expanded ? "Hide details" : "Details"}
                </Text>
                <Ionicons
                  name={expanded ? "chevron-up" : "chevron-down"}
                  size={13}
                  color={COLORS.muted}
                />
              </Pressable>
            )}
          </View>

          {expanded && !!turn.raw_output && (
            <View style={styles.rawBox}>
              <Text style={styles.rawText} selectable>
                {turn.raw_output.slice(-3000)}
              </Text>
            </View>
          )}
        </View>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  card: {
    backgroundColor: COLORS.surface,
    borderWidth: 1,
    borderColor: COLORS.border,
    borderRadius: RADIUS.lg,
    padding: 15,
    marginBottom: 12,
  },
  promptRow: {
    flexDirection: "row",
    alignItems: "flex-start",
    gap: 8,
    marginBottom: 10,
  },
  promptText: {
    color: COLORS.muted,
    fontSize: 13.5,
    lineHeight: 19,
    flex: 1,
  },
  progressBox: {
    paddingVertical: 4,
  },
  progressRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
  },
  progressText: {
    color: COLORS.text,
    fontSize: 14.5,
    fontWeight: "500",
  },
  trailText: {
    color: COLORS.muted,
    fontSize: 12,
    marginTop: 6,
  },
  replyBox: {},
  summaryText: {
    color: COLORS.text,
    fontSize: 15.5,
    lineHeight: 22,
    fontWeight: "400",
  },
  shotWrap: {
    marginTop: 12,
    borderRadius: RADIUS.md,
    overflow: "hidden",
    borderWidth: 1,
    borderColor: COLORS.border,
    backgroundColor: COLORS.surface2,
  },
  shotImg: {
    width: "100%",
    height: 156,
  },
  shotBadge: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    paddingHorizontal: 10,
    paddingVertical: 7,
    backgroundColor: "rgba(0,0,0,0.75)",
  },
  shotBadgeText: {
    color: COLORS.textSecondary,
    fontSize: 12,
    flex: 1,
  },
  actionsRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    marginTop: 12,
  },
  chipBtn: {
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
  chipText: {
    color: COLORS.textSecondary,
    fontSize: 12,
    fontWeight: "500",
  },
  rawBox: {
    marginTop: 10,
    backgroundColor: COLORS.bg,
    borderWidth: 1,
    borderColor: COLORS.border,
    borderRadius: RADIUS.sm,
    padding: 10,
  },
  rawText: {
    color: COLORS.textSecondary,
    fontSize: 11.5,
    fontFamily: "monospace",
    lineHeight: 16,
  },
});
