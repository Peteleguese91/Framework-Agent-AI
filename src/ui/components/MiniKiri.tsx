import { useEffect, useRef, useState } from "react";
import { useEditorStore } from "../../editor/editorStore";
import { useModelStore } from "../../models/modelStore";
import { useVoiceStore } from "../../voice/voiceStore";
import { KiriLogo } from "./KiriLogo";

export function MiniKiri() {
  const activePath = useEditorStore((s) => s.activePath);
  const selection = useEditorStore((s) => s.selection);
  const send = useModelStore((s) => s.send);
  const generating = useModelStore((s) => s.generating);
  const voiceStatus = useVoiceStore((s) => s.status);

  const [locked, setLocked] = useState(false);
  const [isDragging, setIsDragging] = useState(false);
  const [listening, setListening] = useState(false);
  const [pos, setPos] = useState({ x: 320, y: 120 });
  const recognitionRef = useRef<{ stop: () => void } | null>(null);
  const isSpeaking = generating || voiceStatus === "speaking" || listening;



  const selectionText = selection?.text ?? "";
  const selectionLines = selection ? `${selection.lines} ${selection.lines === 1 ? "riga" : "righe"}` : null;

  // Follow highlighted/selected lines in Monaco Editor when unlocked
  useEffect(() => {
    if (!activePath || !selection || locked) return;
    setPos({
      x: Math.min(Math.max(12, selection.left + 14), window.innerWidth - 195),
      y: Math.min(Math.max(48, selection.top - 4), window.innerHeight - 70),
    });
  }, [activePath, selection, locked]);

  if (!activePath) return null;

  const onMouseDown = (e: React.MouseEvent<HTMLDivElement>) => {
    if (locked) return;
    if ((e.target as HTMLElement).closest("button")) return;
    e.preventDefault();
    setIsDragging(true);
    const startX = e.clientX;
    const startY = e.clientY;
    const origX = pos.x;
    const origY = pos.y;

    const onMouseMove = (moveEvent: MouseEvent) => {
      const dx = moveEvent.clientX - startX;
      const dy = moveEvent.clientY - startY;
      setPos({
        x: Math.min(Math.max(8, origX + dx), window.innerWidth - 190),
        y: Math.min(Math.max(48, origY + dy), window.innerHeight - 60),
      });
    };

    const onMouseUp = () => {
      setIsDragging(false);
      window.removeEventListener("mousemove", onMouseMove);
      window.removeEventListener("mouseup", onMouseUp);
    };

    window.addEventListener("mousemove", onMouseMove);
    window.addEventListener("mouseup", onMouseUp);
  };

  const operateOnSelection = (action: "Spiega" | "Ottimizza" | "Correggi") => {
    if (!selectionText) return;
    void send(`${action} queste righe da ${activePath}:\n\`\`\`\n${selectionText}\n\`\`\``);
  };

  const toggleVoiceCommand = () => {
    if (listening) {
      recognitionRef.current?.stop();
      recognitionRef.current = null;
      setListening(false);
      return;
    }

    const SpeechRec =
      (window as unknown as { SpeechRecognition?: new () => unknown; webkitSpeechRecognition?: new () => unknown })
        .SpeechRecognition ||
      (window as unknown as { webkitSpeechRecognition?: new () => unknown }).webkitSpeechRecognition;

    if (!SpeechRec) return;

    const rec = new SpeechRec() as {
      lang: string;
      interimResults: boolean;
      maxAlternatives: number;
      onresult: ((e: { results: ArrayLike<ArrayLike<{ transcript: string }>> }) => void) | null;
      onerror: (() => void) | null;
      onend: (() => void) | null;
      start: () => void;
      stop: () => void;
    };

    rec.lang = "it-IT";
    rec.interimResults = false;
    rec.maxAlternatives = 1;

    rec.onresult = (event) => {
      const transcript = event.results[0]?.[0]?.transcript?.trim();
      if (!transcript) return;
      if (selectionText) {
        void send(`${transcript}\n\nRighe selezionate da ${activePath}:\n\`\`\`\n${selectionText}\n\`\`\``);
      } else {
        void send(`${transcript} (file: ${activePath})`);
      }
    };

    rec.onerror = () => setListening(false);
    rec.onend = () => {
      recognitionRef.current = null;
      setListening(false);
    };

    recognitionRef.current = rec;
    setListening(true);
    rec.start();
  };

  return (
    <div
      className={`mini-kiri${locked ? " is-locked" : ""}${isDragging ? " is-dragging" : ""}`}
      style={{ left: pos.x, top: pos.y }}
      onMouseDown={onMouseDown}
      role="region"
      aria-label="Mini Kiri"
    >
      <div className="mini-kiri-header">
        <span className="mini-kiri-brand">
          <span
            className={`mini-kiri-orb${isSpeaking ? " is-speaking" : ""}${listening ? " is-listening" : ""}`}
            aria-hidden="true"
          >
            <i />
            <i />
          </span>
          <span className={`mini-kiri-waves${isSpeaking ? " is-speaking" : ""}`} aria-hidden="true">
            <i />
            <i />
            <i />
            <i />
          </span>
        </span>
        <span className="mini-kiri-status">
          {listening ? "Ascolto…" : selectionLines ?? "Pronto"}
        </span>
        <button
          type="button"
          className={`mini-kiri-mic${listening ? " is-listening" : ""}`}
          onClick={toggleVoiceCommand}
          title={listening ? "Ferma ascolto vocale" : "Comando vocale su righe evidenziate"}
          aria-label={listening ? "Ferma ascolto vocale" : "Attiva comando vocale"}
        >
          {listening ? "🔴" : "🎙️"}
        </button>
        <button
          type="button"
          className="mini-kiri-lock"
          onClick={() => setLocked((v) => !v)}
          title={locked ? "Sblocca movimento Mini Kiri" : "Blocca posizione Mini Kiri"}
          aria-label={locked ? "Sblocca Mini Kiri" : "Blocca Mini Kiri"}
        >
          {locked ? "🔒" : "🔓"}
        </button>
      </div>
      {selectionText ? (
        <div className="mini-kiri-actions">
          <button type="button" onClick={() => operateOnSelection("Spiega")}>Spiega</button>
          <button type="button" onClick={() => operateOnSelection("Ottimizza")}>Ottimizza</button>
          <button type="button" onClick={() => operateOnSelection("Correggi")}>Correggi</button>
        </div>
      ) : null}
    </div>
  );
}
