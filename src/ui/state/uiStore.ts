import { create } from "zustand";

type Theme = "dark" | "light";
export type BottomPanelTab = "terminal" | "changes" | "review";
export type LayoutMode = "ide" | "chat";

interface UiState {
  bottomPanelOpen: boolean;
  bottomPanelTab: BottomPanelTab;
  theme: Theme;
  layoutMode: LayoutMode;
  toggleBottomPanel: () => void;
  openBottomPanel: (tab: BottomPanelTab) => void;
  toggleTheme: () => void;
  setLayoutMode: (mode: LayoutMode) => void;
  toggleLayoutMode: () => void;
}

export const useUiStore = create<UiState>((set) => ({
  bottomPanelOpen: false,
  bottomPanelTab: "terminal",
  theme: "dark",
  layoutMode: "ide",
  toggleBottomPanel: () => set((state) => ({ bottomPanelOpen: !state.bottomPanelOpen })),
  openBottomPanel: (bottomPanelTab) => set({ bottomPanelOpen: true, bottomPanelTab }),
  toggleTheme: () =>
    set((state) => {
      const theme = state.theme === "dark" ? "light" : "dark";
      document.documentElement.dataset.theme = theme;
      return { theme };
    }),
  setLayoutMode: (layoutMode) => set({ layoutMode }),
  toggleLayoutMode: () =>
    set((state) => ({ layoutMode: state.layoutMode === "ide" ? "chat" : "ide" })),
}));
