import { useRef, useState } from "react";
import { useWorkspaceStore } from "../../project/workspaceStore";
import { analyze, ocr } from ".";
import { TechIcon } from "../../ui/components/TechIcon";

export function VisionPanel({ onClose }: { onClose:()=>void }) {
  const workspace = useWorkspaceStore((state) => state.workspace);
  const [path, setPath] = useState("");
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [result, setResult] = useState("");
  const [error, setError] = useState("");
  const run = async (mode: "ocr"|"analyze") => {
    setError("");
    try {
      const value = mode === "ocr" ? await ocr(path, workspace?.root) : await analyze({ path, workspaceRoot: workspace?.root });
      setResult(typeof value === "string" ? value : JSON.stringify(value, null, 2));
    } catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)); }
  };
  return <div className="browser-backdrop" onClick={onClose}><section className="browser-panel" aria-label="Vision OCR" onClick={(event)=>event.stopPropagation()}>
    <header><div><small>VISION</small><h2>OCR &amp; image analysis</h2></div><button onClick={onClose}>×</button></header>
    <p className="kiri-tool-desc">Estrae testo (OCR) o analizza il contenuto visivo di un&apos;immagine locale tramite il motore AI.</p>
    <label>Image path
      <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
        <input aria-label="Image path" placeholder="Image file path" value={path} onChange={(event) => setPath(event.target.value)} style={{ flex: 1 }} />
        <input
          ref={fileInputRef}
          type="file"
          accept="image/*"
          style={{ display: "none" }}
          onChange={(e) => {
            const file = e.target.files?.[0] as (File & { path?: string }) | undefined;
            if (file) setPath(file.path ?? file.name);
          }}
        />
        <button
          type="button"
          onClick={() => fileInputRef.current?.click()}
          title="Seleziona immagine"
          aria-label="Seleziona immagine"
          style={{ display: "inline-flex", alignItems: "center", gap: 4, padding: "6px 10px", borderRadius: 8, border: "1px solid rgba(56, 189, 248, 0.35)", background: "rgba(15, 23, 42, 0.8)", color: "#fff", cursor: "pointer", fontWeight: 700 }}
        >
          <TechIcon name="picture" size={20} />
          <span>+</span>
        </button>
      </div>
    </label>
    <div className="browser-actions"><button aria-label="Run OCR extraction" onClick={() => void run("ocr")}>Run OCR</button><button aria-label="Analyze image" onClick={() => void run("analyze")}>Analyze</button></div>
    {result ? <pre>{result}</pre> : null}{error ? <p role="alert">{error}</p> : null}
  </section></div>;
}
