import { useCallback, useEffect, useRef, useState } from "react";
import type { SessionState } from "../../backend/src/session";

const storageKey = "lao.alerts";

function readPreference(): { enabled: boolean; error: string } {
  try {
    return { enabled: window.localStorage.getItem(storageKey) === "enabled", error: "" };
  } catch (error) {
    console.error("Could not read alert preference:", error);
    return { enabled: false, error: "Could not read the alert preference." };
  }
}

export function useAgentAlerts() {
  const [preference] = useState(readPreference);
  const [enabled, setEnabled] = useState(preference.enabled);
  const enabledRef = useRef(enabled);
  const [storageMessage, setStorageMessage] = useState(preference.error);
  const [notificationMessage, setNotificationMessage] = useState(() => {
    if (!preference.enabled) return "";
    if (!("Notification" in window)) return "Browser notifications are unavailable.";
    return window.Notification.permission === "granted" ? "" : "Browser notifications are not allowed.";
  });
  const [audioMessage, setAudioMessage] = useState("");
  const audio = useRef<AudioContext | null>(null);
  const previous = useRef<SessionState | null>(null);

  const activateAudio = useCallback(() => {
    try {
      if (!window.AudioContext) {
        setAudioMessage("Sound is unavailable in this browser.");
        return;
      }
      const context = audio.current ?? new window.AudioContext();
      audio.current = context;
      if (context.state === "suspended") {
        void context.resume().then(() => {
          setAudioMessage(context.state === "running" ? "" : "Sound was blocked; interact with the page to retry.");
        }).catch((error: unknown) => {
          console.error("Could not enable alert sound:", error);
          setAudioMessage("Sound was blocked; interact with the page to retry.");
        });
      } else {
        setAudioMessage(context.state === "running" ? "" : "Sound is unavailable in this browser.");
      }
    } catch (error) {
      console.error("Could not enable alert sound:", error);
      setAudioMessage("Sound is unavailable in this browser.");
    }
  }, []);

  useEffect(() => {
    if (!enabled) return;
    const activate = () => {
      if (!audio.current || audio.current.state === "suspended") activateAudio();
    };
    window.addEventListener("pointerdown", activate);
    window.addEventListener("keydown", activate);
    return () => {
      window.removeEventListener("pointerdown", activate);
      window.removeEventListener("keydown", activate);
    };
  }, [enabled, activateAudio]);

  useEffect(() => () => {
    if (audio.current) void audio.current.close().catch((error: unknown) => console.error("Could not close alert audio:", error));
  }, []);

  async function toggleAlerts() {
    if (enabledRef.current) {
      enabledRef.current = false;
      setEnabled(false);
      setNotificationMessage("");
      setAudioMessage("");
      try {
        window.localStorage.removeItem(storageKey);
        setStorageMessage("");
      } catch (error) {
        console.error("Could not save alert preference:", error);
        setStorageMessage("Could not save the alert preference.");
      }
      return;
    }

    activateAudio();
    enabledRef.current = true;
    setEnabled(true);
    try {
      window.localStorage.setItem(storageKey, "enabled");
      setStorageMessage("");
    } catch (error) {
      console.error("Could not save alert preference:", error);
      setStorageMessage("Could not save the alert preference.");
    }
    if (!("Notification" in window)) {
      setNotificationMessage("Browser notifications are unavailable.");
    } else {
      try {
        const permission = await window.Notification.requestPermission();
        if (enabledRef.current) setNotificationMessage(permission === "granted" ? "" : "Browser notifications are not allowed.");
      } catch (error) {
        console.error("Could not request notification permission:", error);
        if (enabledRef.current) setNotificationMessage("Could not enable browser notifications.");
      }
    }
  }

  const reset = useCallback(() => { previous.current = null; }, []);
  const observe = useCallback((next: SessionState) => {
    const before = previous.current;
    previous.current = next;
    if (!before || before.sessionId !== next.sessionId || !next.sessionId) return;

    const oldInteractions = new Set(before.interactions.map((interaction) => interaction.id));
    const added = next.interactions.filter((interaction) => !oldInteractions.has(interaction.id));
    const newReview = !next.promptPending && next.planReview &&
      (next.planReview.id !== before.planReview?.id || before.promptPending);
    const completed = next.completedPromptId && next.completedPromptId !== before.completedPromptId;
    if (!enabledRef.current) return;

    const notify = (body: string) => {
      if ("Notification" in window && window.Notification.permission === "granted") {
        try {
          new window.Notification("Lao", { body, silent: true });
        } catch (error) {
          console.error("Could not show browser notification:", error);
          setNotificationMessage("Could not show a browser notification.");
        }
      } else {
        setNotificationMessage("Browser notifications are unavailable or not allowed.");
      }
      try {
        const context = audio.current;
        if (!context || context.state !== "running") {
          setAudioMessage("Sound is blocked; interact with the page to enable it.");
          return;
        }
        const oscillator = context.createOscillator();
        const gain = context.createGain();
        oscillator.frequency.value = 660;
        gain.gain.setValueAtTime(0.08, context.currentTime);
        gain.gain.exponentialRampToValueAtTime(0.001, context.currentTime + 0.18);
        oscillator.connect(gain);
        gain.connect(context.destination);
        oscillator.start();
        oscillator.stop(context.currentTime + 0.18);
      } catch (error) {
        console.error("Could not play alert sound:", error);
        setAudioMessage("Could not play the alert sound.");
      }
    };

    for (const interaction of added) {
      notify(interaction.kind === "permission" ? "Permission requested." : "Your answer is needed.");
    }
    if (newReview) notify("A plan is ready for review.");
    else if (completed) notify("The agent finished its response.");
  }, []);

  return { enabled, message: [storageMessage, notificationMessage, audioMessage].filter(Boolean).join(" "), toggleAlerts, observe, reset };
}
