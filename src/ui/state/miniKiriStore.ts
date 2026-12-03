import { create } from "zustand";

export type MiniKiriMode = "idle" | "scanning";

export interface SelectionBounds {
  top: number;
  left: number;
  width: number;
  height: number;
}

interface MiniKiriState {
  isActive: boolean;
  mode: MiniKiriMode;
  selectionBounds: SelectionBounds | null;
  selectedCode: string;
  setActive: (isActive: boolean) => void;
  setScanning: (selectionBounds: SelectionBounds, selectedCode: string) => void;
  setIdle: () => void;
}

export const useMiniKiriStore = create<MiniKiriState>((set) => ({
  isActive: false,
  mode: "idle",
  selectionBounds: null,
  selectedCode: "",
  setActive: (isActive) =>
    set((state) => ({
      isActive,
      mode: isActive ? state.mode : "idle",
      selectionBounds: isActive ? state.selectionBounds : null,
      selectedCode: isActive ? state.selectedCode : "",
    })),
  setScanning: (selectionBounds, selectedCode) =>
    set({
      mode: "scanning",
      selectionBounds,
      selectedCode,
    }),
  setIdle: () =>
    set((state) =>
      state.mode === "idle" && state.selectionBounds === null && state.selectedCode === ""
        ? state
        : { mode: "idle", selectionBounds: null, selectedCode: "" },
    ),
}));
