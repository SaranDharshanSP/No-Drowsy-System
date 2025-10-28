import React, { useEffect, useRef, useState } from "react";
import { View, Text, StyleSheet, TouchableOpacity, Image, StatusBar } from "react-native";
import { CameraView, useCameraPermissions } from "expo-camera";
import { Audio } from "expo-av";
import { useFocusEffect } from "expo-router";
import { LinearGradient } from "expo-linear-gradient";
import { BlurView } from "expo-blur";
import * as ImageManipulator from "expo-image-manipulator";

const API_URL = "https://90ebee3512020.notebooks.jarvislabs.net/proxy/5000";

type PredictResponse = {
  prediction: string;
  annotated_image?: string;
};

export default function DetectScreen() {
  const [permission, requestPermission] = useCameraPermissions();
  const cameraRef = useRef<CameraView | null>(null);
  const [running, setRunning] = useState(false);
  const [sending, setSending] = useState(false);
  const [lastLabel, setLastLabel] = useState<string>("Ready");
  const [annotated, setAnnotated] = useState<string | undefined>(undefined);
  const [facing, setFacing] = useState<"front" | "back">("front");
  const intervalRef = useRef<NodeJS.Timeout | null>(null);

  // prevent overlapping beeps
  const isPlayingRef = useRef(false);

  useEffect(() => {
    (async () => {
      await Audio.setAudioModeAsync({ playsInSilentModeIOS: true });
      // sanity-check connectivity with a tiny JPEG
      pingPredict().catch(() => {});
    })();
  }, []);

  useFocusEffect(
    React.useCallback(() => {
      return () => {
        setRunning(false);
        if (intervalRef.current) {
          clearInterval(intervalRef.current);
          intervalRef.current = null;
        }
      };
    }, [])
  );

  // ----- UTIL: tiny JPEG ping so backend sees a valid image -----
  async function pingPredict() {
    // 1x1 white JPEG base64 (tiny & valid)
    const tinyJpeg =
      "/9j/4AAQSkZJRgABAQAAAQABAAD/2wCEAAIBAQEBAQEBAQEBAQECAgICAgQDAgICAQMDAwQDAwQFBQQFBQUFBQYGBgYGBgYICQgICAgKCgoKCgoKCgr/2wCEAQICAgICAgQDAwQKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgr/wAARCABkAGQDAREAAhEBAxEB/8QAFwAAAwEAAAAAAAAAAAAAAAAAAAEGB//EABgQAQEBAQEAAAAAAAAAAAAAAAECABED/8QAFQEBAQAAAAAAAAAAAAAAAAAAAgP/xAAUEQEAAAAAAAAAAAAAAAAAAAAA/9oADAMBAAIRAxEAPwB4AAAAAAABAAAAAAABAAAAAAABAAAAAAABAAAAAAABAAAAAAABAAAAAAABAAAAAAH/2Q==";
    try {
      const r = await fetch(`${API_URL}/predict`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({ image: tinyJpeg }),
      });
      if (!r.ok) {
        const t = await r.text();
        console.warn("Ping non-200:", r.status, t);
      } else {
        const j = await r.json();
        console.log("Ping OK:", j?.prediction ?? j);
      }
    } catch (e: any) {
      console.warn("Ping failed (network):", e?.message ?? e);
    }
  }

  // ----- AUDIO: strict one-shot beep with safe unload -----
  async function playBeepStrict() {
    if (isPlayingRef.current) return;
    isPlayingRef.current = true;
    let sound: Audio.Sound | null = null;
    try {
      const created = await Audio.Sound.createAsync(require("../../assets/beep.mp3"));
      sound = created.sound;

      const onUpdate = (st: any) => {
        if (st?.didJustFinish) {
          // prevent callback re-entry during unload
          try { sound?.setOnPlaybackStatusUpdate(undefined as any); } catch {}
          sound?.unloadAsync().finally(() => {
            isPlayingRef.current = false;
          });
        }
      };
      sound.setOnPlaybackStatusUpdate(onUpdate);
      await sound.playAsync();
    } catch (e) {
      console.warn("Beep failed:", e);
      isPlayingRef.current = false;
      try { sound?.setOnPlaybackStatusUpdate(undefined as any); } catch {}
      try { await sound?.unloadAsync(); } catch {}
    }
  }

  // ----- CAPTURE → COMPRESS → SEND -----
  const sendOneFrame = async () => {
    if (sending || !cameraRef.current) return;
    try {
      setSending(true);

      // capture to file (no base64 here)
      const pic = await cameraRef.current.takePictureAsync({
        base64: false,
        skipProcessing: true,
        quality: 0.5,
      });

      if (!pic?.uri) {
        console.warn("No photo uri from camera");
        return;
      }

      // compress & resize before base64 to keep payload small
      const manipulated = await ImageManipulator.manipulateAsync(
        pic.uri,
        [{ resize: { width: 320 } }],
        { compress: 0.35, format: ImageManipulator.SaveFormat.JPEG, base64: true }
      );

      if (!manipulated?.base64) {
        console.warn("No base64 after manipulation");
        return;
      }

      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 20000); // 20s
      const resp = await fetch(`${API_URL}/predict`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({ image: manipulated.base64 }),
        signal: controller.signal,
      }).catch((e) => {
        throw new Error(`fetch() failed: ${e?.message ?? e}`);
      });
      clearTimeout(timeout);

      if (!resp?.ok) {
        const txt = await resp.text().catch(() => "");
        throw new Error(`HTTP ${resp?.status}: ${txt || "No body"}`);
      }

      const data: PredictResponse = await resp.json();

      // ----- STRICT DROWSY CHECK (no false positives on "not_drowsy"/"nondrowsy") -----
      const predictionRaw = String(data.prediction || "");
      const pred = predictionRaw.trim().toLowerCase();
      const isNegative =
        /\b(?:non|not)[-_ ]?drowsy\b/.test(pred) || /\bnondrowsy\b/.test(pred);
      const isDrowsyPred =
        !isNegative && (/\bdrowsy\b/.test(pred) || /\bvery[_-]?drowsy\b/.test(pred));

      setLastLabel(data.prediction ?? "Unknown");
      setAnnotated(data.annotated_image);

      if (isDrowsyPred) {
        await playBeepStrict();
      }
    } catch (err: any) {
      console.warn("send frame failed:", err?.message ?? err);
      setLastLabel("Error");
    } finally {
      setSending(false);
    }
  };

  const toggleLoop = () => {
    const next = !running;
    setRunning(next);
    if (next) {
      intervalRef.current = setInterval(sendOneFrame, 2500);
    } else if (intervalRef.current) {
      clearInterval(intervalRef.current);
      intervalRef.current = null;
    }
  };

  const toggleCamera = () => {
    setFacing((current) => (current === "front" ? "back" : "front"));
  };

  if (!permission) {
    return (
      <LinearGradient colors={["#667eea", "#764ba2"]} style={styles.container}>
        <StatusBar barStyle="light-content" />
        <View style={styles.centered}>
          <View style={styles.loadingDot} />
          <Text style={styles.permissionText}>Initializing...</Text>
        </View>
      </LinearGradient>
    );
  }

  if (!permission.granted) {
    return (
      <LinearGradient colors={["#667eea", "#764ba2"]} style={styles.container}>
        <StatusBar barStyle="light-content" />
        <View style={styles.centered}>
          <View style={styles.iconContainer}>
            <Text style={styles.iconEmoji}>📸</Text>
          </View>
          <Text style={styles.permissionTitle}>Camera Access Required</Text>
          <Text style={styles.permissionDesc}>
            We need camera permission to detect drowsiness and keep you safe
          </Text>
          <TouchableOpacity style={styles.grantBtn} onPress={requestPermission}>
            <LinearGradient
              colors={["#f093fb", "#f5576c"]}
              style={styles.grantBtnGradient}
              start={{ x: 0, y: 0 }}
              end={{ x: 1, y: 1 }}
            >
              <Text style={styles.grantBtnText}>Grant Permission</Text>
            </LinearGradient>
          </TouchableOpacity>
        </View>
      </LinearGradient>
    );
  }

  // UI flags use the same strict logic
  const ll = lastLabel.toLowerCase();
  const uiIsNegative =
    /\b(?:non|not)[-_ ]?drowsy\b/.test(ll) || /\bnondrowsy\b/.test(ll);
  const uiIsDrowsy =
    !uiIsNegative && (/\bdrowsy\b/.test(ll) || /\bvery[_-]?drowsy\b/.test(ll));
  const isAlert = uiIsNegative || ll.includes("alert");
  const isActive = lastLabel !== "Ready" && lastLabel !== "Error" && lastLabel !== "Unknown";

  return (
    <View style={styles.container}>
      <StatusBar barStyle="light-content" />

      {/* Camera View */}
      <View style={styles.cameraContainer}>
        <CameraView ref={cameraRef} style={styles.camera} facing={facing} />

        {/* Top Overlay with Status */}
        <BlurView intensity={80} tint="dark" style={styles.topOverlay}>
          <View style={styles.statusContainer}>
            <View
              style={[
                styles.statusDot,
                uiIsDrowsy
                  ? styles.statusDotDanger
                  : isAlert
                  ? styles.statusDotSafe
                  : styles.statusDotNeutral,
              ]}
            />
            <View>
              <Text style={styles.statusLabel}>Detection Status</Text>
              <Text
                style={[
                  styles.statusValue,
                  uiIsDrowsy && styles.statusValueDanger,
                  isAlert && styles.statusValueSafe,
                ]}
              >
                {lastLabel}
              </Text>
            </View>
          </View>
          {sending && (
            <View style={styles.analyzingBadge}>
              <View className="analyzingDot" style={styles.analyzingDot} />
              <Text style={styles.analyzingText}>Analyzing</Text>
            </View>
          )}
        </BlurView>

        {/* Camera Switch Button */}
        <TouchableOpacity style={styles.switchBtn} onPress={toggleCamera}>
          <BlurView intensity={60} tint="dark" style={styles.switchBtnBlur}>
            <Text style={styles.switchIcon}>🔄</Text>
          </BlurView>
        </TouchableOpacity>
      </View>

      {/* Control Panel */}
      <View style={styles.panel}>
        <View style={styles.panelHandle} />

        <View style={styles.controlsContainer}>
          <TouchableOpacity
            style={[styles.mainBtn, running && styles.mainBtnActive]}
            onPress={toggleLoop}
            activeOpacity={0.8}
          >
            <LinearGradient
              colors={running ? ["#ff6b6b", "#ee5a6f"] : ["#4facfe", "#00f2fe"]}
              style={styles.mainBtnGradient}
              start={{ x: 0, y: 0 }}
              end={{ x: 1, y: 1 }}
            >
              <Text style={styles.mainBtnIcon}>{running ? "⏸" : "▶️"}</Text>
              <Text style={styles.mainBtnText}>
                {running ? "Stop Monitoring" : "Start Monitoring"}
              </Text>
            </LinearGradient>
          </TouchableOpacity>

          <TouchableOpacity
            style={styles.snapBtn}
            onPress={sendOneFrame}
            disabled={sending}
            activeOpacity={0.7}
          >
            <View style={[styles.snapBtnInner, sending && styles.snapBtnDisabled]}>
              <Text style={styles.snapBtnIcon}>📷</Text>
              <Text style={styles.snapBtnText}>
                {sending ? "Processing..." : "Take Snapshot"}
              </Text>
            </View>
          </TouchableOpacity>
        </View>

        {/* Annotated Image Preview */}
        {!!annotated && (
          <View style={styles.previewContainer}>
            <View style={styles.previewHeader}>
              <View style={styles.previewTitleContainer}>
                <View
                  style={[
                    styles.previewStatusDot,
                    uiIsDrowsy
                      ? styles.previewStatusDotDanger
                      : isAlert
                      ? styles.previewStatusDotSafe
                      : styles.previewStatusDotNeutral,
                  ]}
                />
                <View>
                  <Text style={styles.previewTitle}>Latest Detection</Text>
                  <Text
                    style={[
                      styles.previewStatus,
                      uiIsDrowsy && styles.previewStatusDanger,
                      isAlert && styles.previewStatusSafe,
                    ]}
                  >
                    {lastLabel}
                  </Text>
                </View>
              </View>
              <TouchableOpacity onPress={() => setAnnotated(undefined)}>
                <Text style={styles.previewClose}>✕</Text>
              </TouchableOpacity>
            </View>
            <View style={styles.imageWrapper}>
              <Image
                source={{ uri: `data:image/jpeg;base64,${annotated}` }}
                style={styles.annotatedImage}
                resizeMode="cover"
              />
              {uiIsDrowsy && (
                <View style={styles.warningBadge}>
                  <Text style={styles.warningText}>⚠️ Drowsiness Detected</Text>
                </View>
              )}
              {isAlert && (
                <View style={styles.safeBadge}>
                  <Text style={styles.safeText}>✓ Alert & Safe</Text>
                </View>
              )}
            </View>
          </View>
        )}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: "#000" },
  cameraContainer: { flex: 1, position: "relative" },
  camera: { width: "100%", height: "100%" },
  topOverlay: {
    position: "absolute",
    top: 50,
    left: 16,
    right: 16,
    borderRadius: 20,
    overflow: "hidden",
    padding: 16,
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "center",
  },
  statusContainer: { flexDirection: "row", alignItems: "center", gap: 12 },
  statusDot: { width: 12, height: 12, borderRadius: 6 },
  statusDotSafe: { backgroundColor: "#10b981", shadowColor: "#10b981", shadowOffset: { width: 0, height: 0 }, shadowOpacity: 0.8, shadowRadius: 8 },
  statusDotDanger: { backgroundColor: "#ef4444", shadowColor: "#ef4444", shadowOffset: { width: 0, height: 0 }, shadowOpacity: 0.8, shadowRadius: 8 },
  statusDotNeutral: { backgroundColor: "#94a3b8", shadowColor: "#94a3b8", shadowOffset: { width: 0, height: 0 }, shadowOpacity: 0.5, shadowRadius: 6 },
  statusLabel: { fontSize: 11, color: "rgba(255,255,255,0.7)", fontWeight: "600", textTransform: "uppercase", letterSpacing: 0.5 },
  statusValue: { fontSize: 18, color: "#fff", fontWeight: "800" },
  statusValueDanger: { color: "#ef4444" },
  statusValueSafe: { color: "#10b981" },
  analyzingBadge: { flexDirection: "row", alignItems: "center", gap: 6, backgroundColor: "rgba(59, 130, 246, 0.3)", paddingHorizontal: 12, paddingVertical: 6, borderRadius: 12 },
  analyzingDot: { width: 6, height: 6, borderRadius: 3, backgroundColor: "#3b82f6" },
  analyzingText: { fontSize: 12, color: "#3b82f6", fontWeight: "700" },
  switchBtn: { position: "absolute", bottom: 30, right: 20, borderRadius: 30, overflow: "hidden" },
  switchBtnBlur: { width: 60, height: 60, justifyContent: "center", alignItems: "center" },
  switchIcon: { fontSize: 28 },
  panel: { backgroundColor: "#fff", borderTopLeftRadius: 32, borderTopRightRadius: 32, paddingTop: 8, paddingHorizontal: 20, paddingBottom: 34, shadowColor: "#000", shadowOffset: { width: 0, height: -4 }, shadowOpacity: 0.1, shadowRadius: 12, elevation: 20 },
  panelHandle: { width: 40, height: 5, backgroundColor: "#e5e7eb", borderRadius: 3, alignSelf: "center", marginBottom: 20 },
  controlsContainer: { gap: 12 },
  mainBtn: { borderRadius: 20, overflow: "hidden", shadowColor: "#000", shadowOffset: { width: 0, height: 4 }, shadowOpacity: 0.15, shadowRadius: 8, elevation: 5 },
  mainBtnActive: { shadowColor: "#ff6b6b" },
  mainBtnGradient: { flexDirection: "row", alignItems: "center", justifyContent: "center", paddingVertical: 18, gap: 10 },
  mainBtnIcon: { fontSize: 20 },
  mainBtnText: { color: "#fff", fontSize: 17, fontWeight: "700", letterSpacing: 0.3 },
  snapBtn: { borderRadius: 16, overflow: "hidden" },
  snapBtnInner: { flexDirection: "row", alignItems: "center", justifyContent: "center", paddingVertical: 14, backgroundColor: "#f3f4f6", gap: 8 },
  snapBtnDisabled: { opacity: 0.5 },
  snapBtnIcon: { fontSize: 18 },
  snapBtnText: { color: "#374151", fontSize: 15, fontWeight: "600" },
  previewContainer: { marginTop: 20, backgroundColor: "#f9fafb", borderRadius: 16, padding: 14 },
  previewHeader: { flexDirection: "row", justifyContent: "space-between", alignItems: "center", marginBottom: 12 },
  previewTitleContainer: { flexDirection: "row", alignItems: "center", gap: 12 },
  previewStatusDot: { width: 12, height: 12, borderRadius: 6 },
  previewStatusDotSafe: { backgroundColor: "#10b981" },
  previewStatusDotDanger: { backgroundColor: "#ef4444" },
  previewStatusDotNeutral: { backgroundColor: "#94a3b8" },
  previewTitle: { fontSize: 13, fontWeight: "600", color: "#6b7280", textTransform: "uppercase", letterSpacing: 0.5 },
  previewStatus: { fontSize: 17, fontWeight: "800", color: "#1f2937" },
  previewStatusDanger: { color: "#ef4444" },
  previewStatusSafe: { color: "#10b981" },
  previewClose: { fontSize: 20, color: "#9ca3af", fontWeight: "600" },
  imageWrapper: { position: "relative", borderRadius: 12, overflow: "hidden" },
  annotatedImage: { width: "100%", height: 200, borderRadius: 12 },
  warningBadge: { position: "absolute", bottom: 12, left: 12, right: 12, backgroundColor: "rgba(239, 68, 68, 0.95)", paddingVertical: 8, paddingHorizontal: 12, borderRadius: 8 },
  warningText: { color: "#fff", fontWeight: "700", fontSize: 13, textAlign: "center" },
  safeBadge: { position: "absolute", bottom: 12, left: 12, right: 12, backgroundColor: "rgba(16, 185, 129, 0.95)", paddingVertical: 8, paddingHorizontal: 12, borderRadius: 8 },
  safeText: { color: "#fff", fontWeight: "700", fontSize: 13, textAlign: "center" },
  centered: { flex: 1, alignItems: "center", justifyContent: "center", padding: 32 },
  loadingDot: { width: 12, height: 12, borderRadius: 6, backgroundColor: "#fff", marginBottom: 20 },
  iconContainer: { width: 100, height: 100, borderRadius: 50, backgroundColor: "rgba(255,255,255,0.2)", justifyContent: "center", alignItems: "center", marginBottom: 24 },
  iconEmoji: { fontSize: 48 },
  permissionTitle: { fontSize: 28, fontWeight: "800", color: "#fff", marginBottom: 12, textAlign: "center" },
  permissionDesc: { fontSize: 16, color: "rgba(255,255,255,0.85)", textAlign: "center", lineHeight: 24, marginBottom: 32, paddingHorizontal: 20 },
  permissionText: { fontSize: 16, color: "#fff", fontWeight: "600" },
  grantBtn: { borderRadius: 16, overflow: "hidden", shadowColor: "#f5576c", shadowOffset: { width: 0, height: 8 }, shadowOpacity: 0.4, shadowRadius: 12, elevation: 8 },
  grantBtnGradient: { paddingVertical: 16, paddingHorizontal: 48 },
  grantBtnText: { color: "#fff", fontSize: 17, fontWeight: "700", textAlign: "center" },
});
