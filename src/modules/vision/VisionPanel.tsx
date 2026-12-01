import { useState } from "react";
import { useWorkspaceStore } from "../../project/workspaceStore";
import { analyze, ocr } from ".";

export function VisionPanel({ onClose }: { onClose:()=>void }) {
  const workspace = useWorkspaceStore((state) => state.workspace);
  const [path, setPath] = useState("");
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
    <header><div><small>VISION</small><h2>OCR & image analysis</h2></div><button onClick={onClose}>×</button></header>
    <label>Image path<input aria-label="Image path" placeholder="Image file path" value={path} onChange={(event) => setPath(event.target.value)} /></label>
    <div className="browser-actions"><button aria-label="Run OCR extraction" onClick={() => void run("ocr")}>Run OCR</button><button aria-label="Analyze image" onClick={() => void run("analyze")}>Analyze</button></div>
    {result ? <pre>{result}</pre> : null}{error ? <p role="alert">{error}</p> : null}
  </section></div>;
}
