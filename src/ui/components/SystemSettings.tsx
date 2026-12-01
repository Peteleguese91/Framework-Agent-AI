import { KnowledgePanel } from "../../memory/KnowledgePanel";
import { VoicePanel } from "../../voice/VoicePanel";
import { useModelStore } from "../../models/modelStore";
import { useUiStore } from "../state/uiStore";

interface SystemSettingsProps { onClose: () => void; }

export function SystemSettings({ onClose }: SystemSettingsProps) {
  const openModelSettings = useModelStore((state) => state.openSettings);
  const toggleTheme = useUiStore((state) => state.toggleTheme);
  return <div className="control-center-backdrop" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose(); }}>
    <section className="control-center" role="dialog" aria-modal="true" aria-label="System settings">
      <header>
        <div><small>GRAVITYFORGE // CONTROL CENTER</small><h2>System configuration</h2></div>
        <button onClick={onClose} aria-label="Close system settings">×</button>
      </header>
      <div className="control-center-grid">
        <section className="control-center-section">
          <div className="control-section-heading"><span>01</span><div><small>INTELLIGENCE</small><strong>Model runtime</strong></div></div>
          <p>Provider, local runtime, context window and model capabilities.</p>
          <button className="control-action" onClick={() => { onClose(); openModelSettings(); }}>Configure model</button>
        </section>
        <section className="control-center-section">
          <div className="control-section-heading"><span>02</span><div><small>INTERFACE</small><strong>Display system</strong></div></div>
          <p>Switch interface contrast while preserving the neural HUD layout.</p>
          <button className="control-action" onClick={toggleTheme}>Toggle display theme</button>
        </section>
        <section className="control-center-section control-center-wide">
          <div className="control-section-heading"><span>03</span><div><small>VOICE CHANNEL</small><strong>Audio and speech</strong></div></div>
          <VoicePanel />
        </section>
        <section className="control-center-section control-center-wide">
          <div className="control-section-heading"><span>04</span><div><small>CONTEXT NETWORK</small><strong>Memory · MCP</strong></div></div>
          <KnowledgePanel />
        </section>
      </div>
    </section>
  </div>;
}
