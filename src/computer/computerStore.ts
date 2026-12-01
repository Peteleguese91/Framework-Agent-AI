import { create } from "zustand";
import { computerApi, type ComputerStatus } from "./computerApi";

interface ComputerStore { status: ComputerStatus | null; busy: boolean; error: string | null; initialize: () => Promise<void>; enable: () => Promise<void>; disable: () => Promise<void>; stop: () => Promise<void> }
const message = (error: unknown) => error instanceof Error ? error.message : String(error);
let operation = 0;
export const useComputerStore = create<ComputerStore>((set) => ({
  status: null, busy: false, error: null,
  initialize: async () => { const id = ++operation; try { const status = await computerApi.status(); if (id === operation) set({ status, error: null }); } catch (error) { if (id === operation) set({ error: message(error) }); } },
  enable: async () => { const id = ++operation; set({ busy: true, error: null }); try { const status = await computerApi.enable(); if (id === operation) set({ status }); } catch (error) { if (id === operation) set({ error: message(error) }); } finally { if (id === operation) set({ busy: false }); } },
  disable: async () => { const id = ++operation; set({ busy: true }); try { await computerApi.disable(); const status = await computerApi.status(); if (id === operation) set({ status, error: null }); } catch (error) { if (id === operation) set({ error: message(error) }); } finally { if (id === operation) set({ busy: false }); } },
  stop: async () => { const id = ++operation; set({ busy: true }); try { await computerApi.stop(); const status = await computerApi.status(); if (id === operation) set({ status, error: null }); } catch (error) { if (id === operation) set({ error: message(error) }); } finally { if (id === operation) set({ busy: false }); } },
}));
