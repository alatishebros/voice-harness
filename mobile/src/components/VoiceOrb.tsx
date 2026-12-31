import React, { useEffect, useRef } from "react";
import {
  Animated,
  Easing,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from "react-native";
import { Ionicons } from "@expo/vector-icons";
import { COLORS, RADIUS } from "../theme";

export type VoiceStageMode =
  | "hidden"
  | "listening"
  | "hold"
  | "processing"
  | "cancel"
  | "reply";

interface Props {
  stageMode: VoiceStageMode;
  stageLabel: string;
  stageMessage: string;
  stageHint: string;
  agentName: string;
  recording: boolean;
  hasSpeech: boolean;
  busy: boolean;
  connected: boolean;
  autoWakeUp: boolean;
  livePreviewEnabled?: boolean;
  micLevel: number; // 0..1 normalized audio level
  elapsedSec: number;
  statusToast: string;
  typingOpen: boolean;
  muted: boolean;
  speaking?: boolean;
  onPressOrb: () => void;
  onSendVoice: () => void;
  onCancelVoice: () => void;
  onStopRunning: () => void;
  onStopSpeaking?: () => void;
  onToggleWake: () => void;
  onPeekScreen: () => void;
  onToggleTyping: () => void;
  onToggleMute: () => void;
  onOpenWorkspace?: () => void;
  onRespeak?: () => void;
  onDismissReply?: () => void;
}

const BAR_WEIGHTS = [
  0.26, 0.42, 0.58, 0.74, 0.88, 0.96, 1.0, 0.94,
  0.94, 1.0, 0.96, 0.88, 0.74, 0.58, 0.42, 0.26,
];

const BLUE = "#38bdf8";
const GREEN = "#34d399";
const AMBER = "#fbbf24";
const RED = "#f43f5e";

function fmtTimer(sec: number): string {
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return `${m}:${String(s).padStart(2, "0")}`;
}

export function VoiceOrb({
  stageMode,
  stageLabel,
  stageMessage,
  stageHint,
  agentName,
  recording,
  hasSpeech,
  busy,
  connected,
  autoWakeUp,
  livePreviewEnabled = true,
  micLevel,
  elapsedSec,
  statusToast,
  typingOpen,
  muted,
  speaking = false,
  onPressOrb,
  onSendVoice,
  onCancelVoice,
  onStopRunning,
  onStopSpeaking,
  onToggleWake,
  onPeekScreen,
  onToggleTyping,
  onToggleMute,
  onOpenWorkspace,
  onRespeak,
  onDismissReply,
}: Props) {
  const pulse = useRef(new Animated.Value(0)).current;
  const ring1 = useRef(new Animated.Value(0)).current;
  const ring2 = useRef(new Animated.Value(0)).current;
  const dotPulse = useRef(new Animated.Value(1)).current;
  const stageEntrance = useRef(new Animated.Value(0)).current;
  const levelAnim = useRef(new Animated.Value(0)).current;

  // 16 individual 60fps Animated.Value scaleY drivers for buttery-smooth voice visualizer
  const barAnims = useRef(BAR_WEIGHTS.map(() => new Animated.Value(0.18))).current;
  const micLevelRef = useRef(micLevel);
  const smoothLevelRef = useRef(0.14);

  useEffect(() => {
    micLevelRef.current = micLevel;
  }, [micLevel]);

  const isProcessing = stageMode === "processing" || (!recording && busy);
  const isCancel = stageMode === "cancel";
  const isHold = stageMode === "hold";
  const isReply = stageMode === "reply";
  const isListening = stageMode === "listening" || recording;
  const showStage = stageMode !== "hidden";

  // Smooth spring entrance whenever bottom stage appears
  useEffect(() => {
    if (showStage) {
      stageEntrance.setValue(0);
      Animated.spring(stageEntrance, {
        toValue: 1,
        tension: 95,
        friction: 11,
        useNativeDriver: true,
      }).start();
    }
  }, [showStage, stageEntrance]);

  // Idle breathing pulse + live LED dot pulse
  useEffect(() => {
    const loop = Animated.loop(
      Animated.sequence([
        Animated.timing(pulse, {
          toValue: 1,
          duration: recording ? 650 : 2100,
          easing: Easing.inOut(Easing.sin),
          useNativeDriver: true,
        }),
        Animated.timing(pulse, {
          toValue: 0,
          duration: recording ? 650 : 2100,
          easing: Easing.inOut(Easing.sin),
          useNativeDriver: true,
        }),
      ])
    );
    loop.start();
    return () => loop.stop();
  }, [recording, pulse]);

  // Pulsing LED dot while listening or processing
  useEffect(() => {
    if (!isListening && !isProcessing) {
      dotPulse.setValue(1);
      return;
    }
    const loop = Animated.loop(
      Animated.sequence([
        Animated.timing(dotPulse, {
          toValue: 0.35,
          duration: 520,
          easing: Easing.inOut(Easing.ease),
          useNativeDriver: true,
        }),
        Animated.timing(dotPulse, {
          toValue: 1,
          duration: 520,
          easing: Easing.inOut(Easing.ease),
          useNativeDriver: true,
        }),
      ])
    );
    loop.start();
    return () => loop.stop();
  }, [isListening, isProcessing, dotPulse]);

  // Dual staggered concentric sonar ripple rings while listening or processing
  useEffect(() => {
    if (!isListening && !isProcessing) {
      ring1.setValue(0);
      ring2.setValue(0);
      return;
    }
    const dur = isListening ? 1350 : 1750;
    const makeWave = (val: Animated.Value, delay: number) =>
      Animated.loop(
        Animated.sequence([
          Animated.delay(delay),
          Animated.timing(val, {
            toValue: 1,
            duration: dur,
            easing: Easing.out(Easing.cubic),
            useNativeDriver: true,
          }),
          Animated.timing(val, {
            toValue: 0,
            duration: 0,
            useNativeDriver: true,
          }),
        ])
      );
    const a1 = makeWave(ring1, 0);
    const a2 = makeWave(ring2, Math.round(dur / 2));
    a1.start();
    a2.start();
    return () => {
      a1.stop();
      a2.stop();
    };
  }, [isListening, isProcessing, ring1, ring2]);

  // Voice-reactive orb scale
  useEffect(() => {
    Animated.timing(levelAnim, {
      toValue: recording ? Math.max(0.08, Math.min(1, micLevel)) : 0,
      duration: 85,
      useNativeDriver: true,
    }).start();
  }, [micLevel, recording, levelAnim]);

  // 60 fps multi-harmonic traveling wave visualizer (matching Web v42 feel!)
  useEffect(() => {
    if (!isListening && !isProcessing) {
      barAnims.forEach((b) => b.setValue(0.16));
      return;
    }
    let rafId = 0;
    const t0 = Date.now();
    const tick = () => {
      const elapsed = (Date.now() - t0) / 1000;
      const targetLvl = isListening
        ? Math.max(0.18, Math.min(1, micLevelRef.current))
        : 0.42;
      smoothLevelRef.current += (targetLvl - smoothLevelRef.current) * 0.24;
      const amp = smoothLevelRef.current;

      for (let i = 0; i < barAnims.length; i++) {
        const w = BAR_WEIGHTS[i];
        const wave1 = Math.sin(elapsed * (isListening ? 7.4 : 4.6) - i * 0.55);
        const wave2 = Math.cos(elapsed * (isListening ? 4.3 : 2.9) + i * 0.85);
        const energy = 0.5 + 0.32 * wave1 + 0.18 * wave2;
        const scale = isListening
          ? Math.max(0.15, Math.min(1.0, 0.16 + w * amp * energy * 1.15))
          : Math.max(0.15, Math.min(0.82, 0.16 + w * 0.52 * energy));
        barAnims[i].setValue(scale);
      }
      rafId = requestAnimationFrame(tick);
    };
    rafId = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(rafId);
  }, [isListening, isProcessing, barAnims]);

  const haloScale = recording
    ? levelAnim.interpolate({ inputRange: [0, 1], outputRange: [1.06, 1.38] })
    : pulse.interpolate({ inputRange: [0, 1], outputRange: [1.02, 1.16] });

  const haloOpacity = recording
    ? levelAnim.interpolate({ inputRange: [0, 1], outputRange: [0.42, 0.88] })
    : pulse.interpolate({ inputRange: [0, 1], outputRange: [0.22, 0.46] });

  const orbScale = recording
    ? levelAnim.interpolate({ inputRange: [0, 1], outputRange: [1.02, 1.1] })
    : 1;

  const ring1Scale = ring1.interpolate({ inputRange: [0, 1], outputRange: [1.0, 1.72] });
  const ring1Opacity = ring1.interpolate({ inputRange: [0, 0.25, 1], outputRange: [0.55, 0.38, 0] });
  const ring2Scale = ring2.interpolate({ inputRange: [0, 1], outputRange: [1.0, 1.72] });
  const ring2Opacity = ring2.interpolate({ inputRange: [0, 0.25, 1], outputRange: [0.5, 0.34, 0] });

  const stageTranslateY = stageEntrance.interpolate({
    inputRange: [0, 1],
    outputRange: [14, 0],
  });

  // Signature Voice Harness green when ready, blue when listening, green when processing, amber hold, red cancel
  const accentColor = isCancel
    ? RED
    : isHold
    ? AMBER
    : isListening
    ? BLUE
    : isProcessing || isReply
    ? GREEN
    : connected
    ? GREEN
    : COLORS.borderStrong;

  const stageBorder = isCancel
    ? "rgba(244, 63, 94, 0.92)"
    : isHold
    ? "rgba(245, 158, 11, 0.88)"
    : isListening
    ? "rgba(56, 189, 248, 0.9)"
    : isProcessing
    ? "rgba(52, 211, 153, 0.9)"
    : "rgba(52, 211, 153, 0.44)";

  const stageBg = isCancel
    ? "rgba(38, 10, 16, 0.96)"
    : isHold
    ? "rgba(34, 24, 8, 0.96)"
    : isListening
    ? "rgba(7, 20, 32, 0.96)"
    : isProcessing
    ? "rgba(7, 24, 18, 0.96)"
    : "rgba(12, 12, 15, 0.96)";

  return (
    <View style={styles.wrap}>
      {/* Unified Bottom Message Box — Web v42 60fps glowing stage */}
      {showStage && (
        <Animated.View
          style={[
            styles.stageCard,
            {
              borderColor: stageBorder,
              backgroundColor: stageBg,
              shadowColor: accentColor,
              opacity: stageEntrance,
              transform: [{ translateY: stageTranslateY }],
            },
          ]}
        >
          <View style={styles.stageTop}>
            <View style={styles.stageLeft}>
              <Animated.View
                style={[
                  styles.liveDot,
                  { backgroundColor: accentColor, opacity: dotPulse },
                ]}
              />
              <Text style={[styles.stageLabel, { color: accentColor }]}>
                {stageLabel ||
                  (isCancel
                    ? "CANCELLED"
                    : isHold
                    ? "PAUSED"
                    : isListening
                    ? "LISTENING"
                    : isProcessing
                    ? "PROCESSING"
                    : `${agentName.toUpperCase()} · REPLY`)}
              </Text>
            </View>
            <View style={styles.stageHeadRight}>
              {(isListening || isHold) && (
                <Text style={styles.stageTimer}>{fmtTimer(elapsedSec)}</Text>
              )}
              {(isListening || isHold) && hasSpeech && (
                <Pressable style={styles.sendPill} onPress={onSendVoice}>
                  <Text style={styles.sendPillText}>Send</Text>
                  <Ionicons name="arrow-forward" size={12} color={GREEN} />
                </Pressable>
              )}
              {isProcessing && busy && (
                <Pressable style={styles.stopPill} onPress={onStopRunning}>
                  <Text style={styles.stopPillText}>Stop</Text>
                </Pressable>
              )}
              {isReply && speaking && !!onStopSpeaking ? (
                <Pressable style={styles.stopPill} onPress={onStopSpeaking} accessibilityLabel="Stop speaking">
                  <Text style={styles.stopPillText}>Stop</Text>
                </Pressable>
              ) : (
                isReply && !!onRespeak && (
                  <Pressable style={styles.iconPill} onPress={onRespeak} accessibilityLabel="Replay voice">
                    <Ionicons name="volume-high-outline" size={14} color={COLORS.text} />
                  </Pressable>
                )
              )}
              {isReply && !!onDismissReply && (
                <Pressable style={styles.sendPill} onPress={onDismissReply}>
                  <Text style={styles.sendPillText}>Done</Text>
                </Pressable>
              )}
            </View>
          </View>

          {!!stageHint && (isListening || isHold) && (
            <Text style={styles.cmdHint}>{stageHint}</Text>
          )}

          {isReply ? (
            <ScrollView style={styles.replyScroll} nestedScrollEnabled showsVerticalScrollIndicator>
              <Text style={styles.replyBody}>{stageMessage}</Text>
            </ScrollView>
          ) : (
            <View style={styles.signalRow}>
              <Animated.View
                style={[
                  styles.signalDot,
                  { backgroundColor: accentColor, opacity: dotPulse },
                ]}
              />
              <Text
                style={[
                  styles.signalText,
                  isCancel && { color: "#fda4af" },
                  isHold && { color: "#fde68a" },
                  isListening && { color: hasSpeech ? "#e0f2fe" : "#94a3b8" },
                  isProcessing && { color: "#a7f3d0" },
                ]}
                numberOfLines={4}
              >
                {stageMessage ||
                  (isCancel
                    ? "Request cancelled"
                    : isListening
                    ? "Go ahead — I'm listening…"
                    : "Processing your request…")}
              </Text>
            </View>
          )}

          {(isListening || isProcessing) && (
            <View style={styles.vizRow}>
              {barAnims.map((anim, idx) => (
                <Animated.View
                  key={idx}
                  style={[
                    styles.vizBar,
                    {
                      backgroundColor: isListening ? BLUE : GREEN,
                      opacity: 0.45 + BAR_WEIGHTS[idx] * 0.55,
                      transform: [{ scaleY: anim }],
                    },
                  ]}
                />
              ))}
            </View>
          )}
        </Animated.View>
      )}

      {/* 1-Tap Stop Speaking pill (interrupts AI voice without toggling Mute) */}
      {speaking && !!onStopSpeaking && (
        <Pressable
          style={styles.stopSpeakingPill}
          onPress={onStopSpeaking}
          accessibilityLabel="Stop speaking"
        >
          <Ionicons name="stop" size={13} color="#fda4af" />
          <Text style={styles.stopSpeakingPillText}>Stop Speaking</Text>
        </Pressable>
      )}

      {/* Floating toast hint */}
      {!!statusToast && (
        <View style={styles.toastPill}>
          <Text style={styles.toastText} numberOfLines={1}>
            {statusToast}
          </Text>
        </View>
      )}

      {/* Main Dock Row: Wake + Live View — Signature Mic Logo Orb — Mute + Keyboard */}
      <View style={styles.dockRow}>
        <View style={styles.sideSlotLeft}>
          {recording ? (
            <Pressable
              style={[
                styles.sideBtn,
                { borderColor: "rgba(244,63,94,0.55)", backgroundColor: COLORS.dangerDim },
              ]}
              onPress={onCancelVoice}
              accessibilityLabel="Cancel voice"
            >
              <Ionicons name="close" size={20} color={RED} />
            </Pressable>
          ) : (
            <>
              <Pressable
                style={[
                  styles.sideBtn,
                  autoWakeUp && { borderColor: COLORS.accentBorder, backgroundColor: COLORS.accentDim },
                ]}
                onPress={onToggleWake}
                accessibilityLabel={autoWakeUp ? "Disable Hey Mic voice wake" : "Enable Hey Mic voice wake"}
              >
                <Ionicons
                  name="pulse-outline"
                  size={19}
                  color={autoWakeUp ? GREEN : COLORS.textSecondary}
                />
              </Pressable>
              <Pressable
                style={[
                  styles.sideBtn,
                  livePreviewEnabled && {
                    borderColor: COLORS.accentBorder,
                    backgroundColor: COLORS.accentDim,
                  },
                ]}
                onPress={onPeekScreen}
                accessibilityLabel={
                  livePreviewEnabled ? "Turn off Desktop Live Stream" : "Turn on Desktop Live Stream"
                }
              >
                <Ionicons
                  name="desktop-outline"
                  size={18}
                  color={livePreviewEnabled ? GREEN : COLORS.textSecondary}
                />
              </Pressable>
            </>
          )}
        </View>

        <View style={styles.orbContainer}>
          {/* Dual staggered concentric sonar ripple rings while speaking or working */}
          {(isListening || isProcessing) && (
            <>
              <Animated.View
                pointerEvents="none"
                style={[
                  styles.sonarRing,
                  {
                    borderColor: accentColor,
                    opacity: ring1Opacity,
                    transform: [{ scale: ring1Scale }],
                  },
                ]}
              />
              <Animated.View
                pointerEvents="none"
                style={[
                  styles.sonarRing,
                  {
                    borderColor: accentColor,
                    opacity: ring2Opacity,
                    transform: [{ scale: ring2Scale }],
                  },
                ]}
              />
            </>
          )}

          {/* Voice-reactive glowing halo */}
          <Animated.View
            pointerEvents="none"
            style={[
              styles.halo,
              {
                borderColor: accentColor,
                backgroundColor: isCancel
                  ? "rgba(244, 63, 94, 0.24)"
                  : isHold
                  ? "rgba(245, 158, 11, 0.22)"
                  : isListening
                  ? "rgba(56, 189, 248, 0.26)"
                  : connected || isProcessing
                  ? "rgba(52, 211, 153, 0.16)"
                  : "transparent",
                opacity: haloOpacity,
                transform: [{ scale: haloScale }],
              },
            ]}
          />

          {/* Signature Voice Harness Mic Logo Orb (always a crisp branded mic button!) */}
          <Animated.View style={{ transform: [{ scale: orbScale }] }}>
            <Pressable
              onPress={onPressOrb}
              disabled={!connected && !recording}
              accessibilityLabel={recording ? "Tap to send voice command" : "Tap to speak"}
              style={({ pressed }) => [
                styles.orb,
                {
                  borderColor: accentColor,
                  shadowColor: accentColor,
                },
                connected && !recording && !isProcessing && !isCancel && styles.orbBrandReady,
                recording && styles.orbRecording,
                isProcessing && styles.orbProcessing,
                isHold && styles.orbHold,
                isCancel && styles.orbCancel,
                !connected && !recording && styles.orbDisabled,
                pressed && { opacity: 0.9 },
              ]}
            >
              <View
                style={[
                  styles.orbInnerRing,
                  {
                    borderColor: recording
                      ? "rgba(255,255,255,0.38)"
                      : isCancel
                      ? "rgba(244,63,94,0.45)"
                      : isHold
                      ? "rgba(251,191,36,0.45)"
                      : "rgba(52,211,153,0.34)",
                  },
                ]}
              >
                <Ionicons
                  name="mic"
                  size={30}
                  color={
                    recording
                      ? "#000000"
                      : isCancel
                      ? RED
                      : isHold
                      ? AMBER
                      : connected || isProcessing
                      ? GREEN
                      : COLORS.muted
                  }
                />
              </View>
            </Pressable>
          </Animated.View>
        </View>

        <View style={styles.sideSlotRight}>
          {!!onOpenWorkspace && (
            <Pressable
              style={[styles.sideBtn, styles.sideBtnFolder]}
              onPress={onOpenWorkspace}
              accessibilityLabel="Browse PC workspace folder"
            >
              <Ionicons name="folder" size={18} color="#d97706" />
            </Pressable>
          )}
          <Pressable
            style={[styles.sideBtn, muted && styles.sideBtnMuted]}
            onPress={onToggleMute}
            accessibilityLabel={muted ? "Unmute AI voice" : "Mute AI voice"}
          >
            <Ionicons
              name={muted ? "volume-mute-outline" : "volume-high-outline"}
              size={19}
              color={muted ? RED : COLORS.textSecondary}
            />
          </Pressable>
          <Pressable
            style={[styles.sideBtn, typingOpen && styles.sideBtnActive]}
            onPress={onToggleTyping}
            accessibilityLabel={typingOpen ? "Close keyboard input" : "Type manually"}
          >
            <Ionicons
              name={typingOpen ? "close" : "keypad-outline"}
              size={19}
              color={typingOpen ? COLORS.bg : COLORS.textSecondary}
            />
          </Pressable>
        </View>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  wrap: {
    alignItems: "center",
    paddingTop: 6,
    paddingBottom: 14,
    paddingHorizontal: 16,
  },
  stageCard: {
    width: "100%",
    borderWidth: 1.4,
    borderRadius: 22,
    paddingHorizontal: 16,
    paddingVertical: 13,
    marginBottom: 12,
    gap: 8,
    shadowOffset: { width: 0, height: 0 },
    shadowOpacity: 0.34,
    shadowRadius: 16,
    elevation: 8,
  },
  stageTop: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
  },
  stageLeft: {
    flexDirection: "row",
    alignItems: "center",
    gap: 7,
  },
  stageHeadRight: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  liveDot: {
    width: 7.5,
    height: 7.5,
    borderRadius: 4,
  },
  stageLabel: {
    fontSize: 10.5,
    fontWeight: "700",
    letterSpacing: 1.4,
  },
  stageTimer: {
    color: COLORS.muted,
    fontSize: 11.5,
    fontVariant: ["tabular-nums"],
  },
  cmdHint: {
    color: COLORS.muted,
    fontSize: 11.5,
    marginTop: -2,
  },
  signalRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 9,
    minHeight: 28,
  },
  signalDot: {
    width: 7,
    height: 7,
    borderRadius: 4,
  },
  signalText: {
    color: COLORS.text,
    fontSize: 15.5,
    lineHeight: 22,
    flex: 1,
  },
  replyScroll: {
    maxHeight: 190,
  },
  replyBody: {
    color: COLORS.text,
    fontSize: 15,
    lineHeight: 22,
  },
  sendPill: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    paddingHorizontal: 10,
    paddingVertical: 4,
    borderRadius: RADIUS.pill,
    borderWidth: 1,
    borderColor: "rgba(52, 211, 153, 0.48)",
    backgroundColor: "rgba(52, 211, 153, 0.16)",
  },
  sendPillText: {
    color: GREEN,
    fontSize: 11.5,
    fontWeight: "700",
  },
  stopPill: {
    paddingHorizontal: 10,
    paddingVertical: 4,
    borderRadius: RADIUS.pill,
    backgroundColor: "rgba(244, 63, 94, 0.2)",
    borderWidth: 1,
    borderColor: "rgba(244, 63, 94, 0.55)",
  },
  stopPillText: {
    color: "#fda4af",
    fontSize: 11.5,
    fontWeight: "700",
  },
  iconPill: {
    width: 30,
    height: 26,
    borderRadius: RADIUS.pill,
    borderWidth: 1,
    borderColor: COLORS.borderStrong,
    backgroundColor: "rgba(255,255,255,0.06)",
    alignItems: "center",
    justifyContent: "center",
  },
  vizRow: {
    height: 30,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingHorizontal: 6,
    marginTop: 2,
  },
  vizBar: {
    width: 3.5,
    height: 28,
    borderRadius: 3,
  },
  toastPill: {
    paddingHorizontal: 14,
    paddingVertical: 6,
    borderRadius: RADIUS.pill,
    backgroundColor: COLORS.surface2,
    borderWidth: 1,
    borderColor: COLORS.borderStrong,
    marginBottom: 10,
  },
  toastText: {
    color: COLORS.textSecondary,
    fontSize: 12,
    fontWeight: "500",
  },
  dockRow: {
    width: "100%",
    maxWidth: 388,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
  },
  sideSlotLeft: {
    flex: 1,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "flex-start",
    gap: 6,
  },
  sideSlotRight: {
    flex: 1,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "flex-end",
    gap: 6,
  },
  sideBtn: {
    width: 40,
    height: 40,
    borderRadius: 20,
    backgroundColor: COLORS.surface2,
    borderWidth: 1,
    borderColor: COLORS.border,
    alignItems: "center",
    justifyContent: "center",
  },
  sideBtnFolder: {
    borderColor: "rgba(217, 119, 6, 0.36)",
  },
  sideBtnMuted: {
    backgroundColor: COLORS.dangerDim,
    borderColor: "rgba(244,63,94,0.45)",
  },
  sideBtnActive: {
    backgroundColor: COLORS.text,
    borderColor: COLORS.text,
  },
  orbContainer: {
    width: 96,
    height: 96,
    alignItems: "center",
    justifyContent: "center",
  },
  sonarRing: {
    position: "absolute",
    width: 76,
    height: 76,
    borderRadius: 38,
    borderWidth: 1.5,
  },
  halo: {
    position: "absolute",
    width: 82,
    height: 82,
    borderRadius: 41,
    borderWidth: 1.6,
  },
  orb: {
    width: 76,
    height: 76,
    borderRadius: 38,
    backgroundColor: "#091410",
    borderWidth: 2,
    alignItems: "center",
    justifyContent: "center",
    shadowOffset: { width: 0, height: 0 },
    shadowOpacity: 0.42,
    shadowRadius: 14,
    elevation: 6,
  },
  orbInnerRing: {
    width: 60,
    height: 60,
    borderRadius: 30,
    borderWidth: 1.2,
    backgroundColor: "rgba(52, 211, 153, 0.08)",
    alignItems: "center",
    justifyContent: "center",
  },
  orbBrandReady: {
    backgroundColor: "#071a12",
    borderColor: GREEN,
  },
  orbRecording: {
    backgroundColor: BLUE,
    borderColor: "#7dd3fc",
  },
  orbProcessing: {
    borderColor: GREEN,
    backgroundColor: "rgba(52, 211, 153, 0.16)",
  },
  orbHold: {
    borderColor: AMBER,
    backgroundColor: "rgba(245, 158, 11, 0.16)",
  },
  orbCancel: {
    borderColor: RED,
    backgroundColor: "rgba(244, 63, 94, 0.22)",
  },
  orbDisabled: {
    opacity: 0.45,
    backgroundColor: COLORS.surface2,
  },
  stopSpeakingPill: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    paddingHorizontal: 14,
    paddingVertical: 7,
    borderRadius: RADIUS.pill,
    backgroundColor: "rgba(244, 63, 94, 0.16)",
    borderWidth: 1,
    borderColor: "rgba(244, 63, 94, 0.48)",
    marginBottom: 8,
  },
  stopSpeakingPillText: {
    color: "#fda4af",
    fontSize: 12.5,
    fontWeight: "700",
  },
});
