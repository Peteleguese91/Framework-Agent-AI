import { useState } from "react";
import { KnowledgePanel } from "../../memory/KnowledgePanel";
import { VoicePanel } from "../../voice/VoicePanel";
import { useModelStore } from "../../models/modelStore";
import { useUiStore } from "../state/uiStore";
import { KiriLogo } from "./KiriLogo";

interface SystemSettingsProps {
  onClose: () => void;
}

type SettingsTab = "general" | "ai" | "voice" | "memory";

const MENU_ITEMS: Array<{ id: SettingsTab; icon: string; label: string; desc: string }> = [
  { id: "general", icon: "🎨", label: "Generale", desc: "Aspetto, tema e layout" },
  { id: "ai", icon: "🤖", label: "Assistente AI", desc: "Modello e intelligenza" },
  { id: "voice", icon: "🎙️", label: "Voce e Audio", desc: "Microfono e parlato" },
  { id: "memory", icon: "🧠", label: "Memoria", desc: "Contesto e strumenti" },
];

export function SystemSettings({ onClose }: SystemSettingsProps) {
  const [activeTab, setActiveTab] = useState<SettingsTab>("general");
  const openModelSettings = useModelStore((state) => state.openSettings);
  const toggleTheme = useUiStore((state) => state.toggleTheme);
  const theme = useUiStore((state) => state.theme);
  const layoutMode = useUiStore((state) => state.layoutMode);
  const setLayoutMode = useUiStore((state) => state.setLayoutMode);

  const currentItem = MENU_ITEMS.find((item) => item.id === activeTab) ?? MENU_ITEMS[0];

  return (
    <div
      className="control-center-backdrop"
      role="presentation"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <section className="kiri-settings-modal" role="dialog" aria-modal="true" aria-label="Impostazioni di Kiri">
        <aside className="kiri-settings-sidebar">
          <div className="kiri-settings-brand">
            <KiriLogo size={22} />
            <div>
              <strong>Kiri</strong>
              <small>Impostazioni</small>
            </div>
          </div>

          <nav className="kiri-settings-nav" aria-label="Menu impostazioni">
            {MENU_ITEMS.map((item) => (
              <button
                key={item.id}
                type="button"
                className={`kiri-settings-nav-item${activeTab === item.id ? " is-active" : ""}`}
                onClick={() => setActiveTab(item.id)}
              >
                <span className="kiri-settings-nav-icon">{item.icon}</span>
                <span className="kiri-settings-nav-text">
                  <strong>{item.label}</strong>
                  <small>{item.desc}</small>
                </span>
              </button>
            ))}
          </nav>
        </aside>

        <div className="kiri-settings-content">
          <header className="kiri-settings-header">
            <div>
              <h3>{currentItem.label}</h3>
              <p>{currentItem.desc}</p>
            </div>
            <button type="button" className="kiri-settings-close" onClick={onClose} aria-label="Chiudi impostazioni">
              ×
            </button>
          </header>

          <div className="kiri-settings-body">
            {activeTab === "general" ? (
              <div className="kiri-settings-cards">
                <div className="kiri-settings-card">
                  <div>
                    <strong>Tema interfaccia</strong>
                    <p>Scegli tra tema scuro (riposante) e tema chiaro.</p>
                  </div>
                  <button type="button" className="control-action" onClick={toggleTheme}>
                    {theme === "dark" ? "Passa a tema chiaro" : "Passa a tema scuro"}
                  </button>
                </div>

                <div className="kiri-settings-card">
                  <div>
                    <strong>Modalità vista</strong>
                    <p>Passa tra l&apos;ambiente completo IDE e la vista solo Chat.</p>
                  </div>
                  <button
                    type="button"
                    className="control-action"
                    onClick={() => setLayoutMode(layoutMode === "ide" ? "chat" : "ide")}
                  >
                    {layoutMode === "ide" ? "Passa a Chat" : "Passa a IDE"}
                  </button>
                </div>
              </div>
            ) : null}

            {activeTab === "ai" ? (
              <div className="kiri-settings-cards">
                <div className="kiri-settings-card">
                  <div>
                    <strong>Modello AI attivo</strong>
                    <p>Configura il provider, le chiavi API o i modelli locali per Kiri.</p>
                  </div>
                  <button
                    type="button"
                    className="control-action"
                    onClick={() => {
                      onClose();
                      openModelSettings();
                    }}
                  >
                    Configura modello
                  </button>
                </div>
              </div>
            ) : null}

            {activeTab === "voice" ? (
              <div className="kiri-settings-panel-wrap">
                <VoicePanel />
              </div>
            ) : null}

            {activeTab === "memory" ? (
              <div className="kiri-settings-panel-wrap">
                <KnowledgePanel />
              </div>
            ) : null}
          </div>
        </div>
      </section>
    </div>
  );
}
