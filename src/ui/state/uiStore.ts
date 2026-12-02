import { create } from "zustand";

type Theme = "dark" | "light";
export type BottomPanelTab = "terminal" | "changes" | "review";

interface UiState {
  bottomPanelOpen: boolean;
  bottomPanelTab: BottomPanelTab;
  theme: Theme;
  toggleBottomPanel: () => void;
  openBottomPanel: (tab: BottomPanelTab) => void;
  toggleTheme: () => void;
}

export const useUiStore = create<UiState>((set) => ({
  bottomPanelOpen: false,
  bottomPanelTab: "terminal",
  theme: "dark",
  toggleBottomPanel: () => set((state) => ({ bottomPanelOpen: !state.bottomPanelOpen })),
  openBottomPanel: (bottomPanelTab) => set({ bottomPanelOpen: true, bottomPanelTab }),
  toggleTheme: () =>
    set((state) => {
      const theme = state.theme === "dark" ? "light" : "dark";
      document.documentElement.dataset.theme = theme;
      return { theme };
    }),
}));
