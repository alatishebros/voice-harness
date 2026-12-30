import React, { useEffect, useRef, useState } from "react";
import {
  Modal,
  Pressable,
  StyleSheet,
  Text,
  View,
} from "react-native";
import { CameraView, useCameraPermissions } from "expo-camera";
import { Ionicons } from "@expo/vector-icons";
import { COLORS, RADIUS } from "../theme";
import { ParsedQrPairing } from "../types";
import { haptics } from "../utils/haptics";
import { parsePairingQr } from "../utils/qr";

interface Props {
  visible: boolean;
  onClose: () => void;
  onScanned: (pairing: ParsedQrPairing) => void;
}

export function QrScannerModal({ visible, onClose, onScanned }: Props) {
  const [permission, requestPermission] = useCameraPermissions();
  const [torch, setTorch] = useState(false);
  const [locked, setLocked] = useState(false);
  const lockedRef = useRef(false);
  const [hint, setHint] = useState("Point at the QR code in Voice Harness Desktop App on your PC");

  useEffect(() => {
    if (visible) {
      lockedRef.current = false;
      setLocked(false);
      setTorch(false);
      setHint("Point at the QR code in Voice Harness Desktop App on your PC");
      if (permission && !permission.granted && permission.canAskAgain) {
        requestPermission().catch(() => {});
      }
    }
  }, [visible, permission, requestPermission]);

  const handleBarcode = ({ data }: { data: string }) => {
    if (lockedRef.current || locked) return;
    const parsed = parsePairingQr(data);
    if (!parsed) {
      haptics.error();
      setHint("Not a Voice Harness pairing QR — try again");
      return;
    }
    lockedRef.current = true;
    setLocked(true);
    haptics.success();
    onScanned(parsed);
  };

  return (
    <Modal
      visible={visible}
      animationType="slide"
      presentationStyle="fullScreen"
      statusBarTranslucent
      onRequestClose={onClose}
    >
      <View style={styles.container}>
        {permission?.granted ? (
          <CameraView
            style={StyleSheet.absoluteFill}
            facing="back"
            enableTorch={torch}
            barcodeScannerSettings={{ barcodeTypes: ["qr"] }}
            onBarcodeScanned={locked ? undefined : handleBarcode}
          />
        ) : (
          <View style={styles.permBox}>
            <View style={styles.permIconWrap}>
              <Ionicons name="camera-outline" size={34} color={COLORS.accent} />
            </View>
            <Text style={styles.permTitle}>Camera Access Needed</Text>
            <Text style={styles.permSub}>
              Allow camera access to scan the pairing QR code shown on your PC.
            </Text>
            <Pressable
              style={styles.permBtn}
              onPress={() => {
                haptics.tap();
                requestPermission();
              }}
            >
              <Text style={styles.permBtnText}>Allow Camera</Text>
            </Pressable>
          </View>
        )}

        {/* Top Bar */}
        <View style={styles.topBar}>
          <Pressable
            style={styles.circleBtn}
            onPress={() => {
              haptics.tap();
              onClose();
            }}
            accessibilityLabel="Close QR scanner"
          >
            <Ionicons name="close" size={22} color={COLORS.text} />
          </Pressable>
          <Text style={styles.topTitle}>Scan PC QR Code</Text>
          <Pressable
            style={[styles.circleBtn, torch && styles.circleBtnActive]}
            onPress={() => {
              haptics.selection();
              setTorch((t) => !t);
            }}
            accessibilityLabel="Toggle flashlight"
          >
            <Ionicons
              name={torch ? "flash" : "flash-outline"}
              size={20}
              color={torch ? COLORS.bg : COLORS.text}
            />
          </Pressable>
        </View>

        {/* Center Reticle */}
        {permission?.granted && (
          <View style={styles.reticleWrap} pointerEvents="none">
            <View style={styles.reticle}>
              <View style={[styles.corner, styles.tl]} />
              <View style={[styles.corner, styles.tr]} />
              <View style={[styles.corner, styles.bl]} />
              <View style={[styles.corner, styles.br]} />
            </View>
          </View>
        )}

        {/* Bottom Hint */}
        <View style={styles.bottomBar}>
          <View style={styles.hintPill}>
            <Ionicons name="shield-checkmark-outline" size={16} color={COLORS.accent} />
            <Text style={styles.hintText}>{hint}</Text>
          </View>
        </View>
      </View>
    </Modal>
  );
}

const CORNER = 28;
const THICK = 3.5;

const styles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: COLORS.bg,
  },
  topBar: {
    position: "absolute",
    top: 56,
    left: 20,
    right: 20,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    zIndex: 10,
  },
  topTitle: {
    color: COLORS.text,
    fontSize: 16,
    fontWeight: "600",
    letterSpacing: 0.2,
  },
  circleBtn: {
    width: 42,
    height: 42,
    borderRadius: 21,
    backgroundColor: "rgba(0,0,0,0.68)",
    borderWidth: 1,
    borderColor: COLORS.white14,
    alignItems: "center",
    justifyContent: "center",
  },
  circleBtnActive: {
    backgroundColor: COLORS.accent,
    borderColor: COLORS.accent,
  },
  reticleWrap: {
    position: "absolute",
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    alignItems: "center",
    justifyContent: "center",
  },
  reticle: {
    width: 248,
    height: 248,
    position: "relative",
  },
  corner: {
    position: "absolute",
    width: CORNER,
    height: CORNER,
    borderColor: COLORS.accent,
  },
  tl: { top: 0, left: 0, borderTopWidth: THICK, borderLeftWidth: THICK, borderTopLeftRadius: 12 },
  tr: { top: 0, right: 0, borderTopWidth: THICK, borderRightWidth: THICK, borderTopRightRadius: 12 },
  bl: { bottom: 0, left: 0, borderBottomWidth: THICK, borderLeftWidth: THICK, borderBottomLeftRadius: 12 },
  br: { bottom: 0, right: 0, borderBottomWidth: THICK, borderRightWidth: THICK, borderBottomRightRadius: 12 },
  bottomBar: {
    position: "absolute",
    bottom: 52,
    left: 24,
    right: 24,
    alignItems: "center",
  },
  hintPill: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    paddingHorizontal: 16,
    paddingVertical: 12,
    borderRadius: RADIUS.pill,
    backgroundColor: "rgba(0,0,0,0.78)",
    borderWidth: 1,
    borderColor: COLORS.white14,
  },
  hintText: {
    color: COLORS.textSecondary,
    fontSize: 13,
    fontWeight: "500",
    flexShrink: 1,
  },
  permBox: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    paddingHorizontal: 32,
  },
  permIconWrap: {
    width: 68,
    height: 68,
    borderRadius: 34,
    backgroundColor: COLORS.accentDim,
    borderWidth: 1,
    borderColor: COLORS.accentBorder,
    alignItems: "center",
    justifyContent: "center",
    marginBottom: 18,
  },
  permTitle: {
    color: COLORS.text,
    fontSize: 20,
    fontWeight: "700",
    marginBottom: 8,
  },
  permSub: {
    color: COLORS.muted,
    fontSize: 14,
    textAlign: "center",
    lineHeight: 20,
    marginBottom: 24,
  },
  permBtn: {
    backgroundColor: COLORS.accent,
    paddingHorizontal: 24,
    paddingVertical: 13,
    borderRadius: RADIUS.pill,
  },
  permBtnText: {
    color: COLORS.bg,
    fontSize: 15,
    fontWeight: "700",
  },
});
