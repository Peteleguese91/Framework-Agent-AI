import { useAgentStore } from "../agent/agentStore";
import { useModelStore } from "../models/modelStore";

export const normalizeEmergencyCommand = (text: string) => text.trim().replace(/[.!?,;:]+$/u, "").toLocaleLowerCase();
export const isEmergencyCommand = (text: string) => ["stop", "fermati", "annulla", "cancel", "mute", "muto"].includes(normalizeEmergencyCommand(text));

function waitForModel(): Promise<string> {
  const current = useModelStore.getState();
  const asText = (content: typeof current.messages[number]["content"]) => typeof content === "string" ? content : content?.filter((part) => part.type === "text").map((part) => part.text).join("\n") ?? "";
  if (!current.generating) return Promise.resolve(asText(current.messages.at(-1)?.content ?? ""));
  return new Promise((resolve) => {
    const unsubscribe = useModelStore.subscribe((state) => {
      if (state.generating) return;
      unsubscribe(); resolve(state.messages.at(-1)?.role === "assistant" ? asText(state.messages.at(-1)?.content ?? "") : "");
    });
  });
}

export async function dispatchVoiceText(text: string, onFirstToken?: () => void, onDelta?: (delta: string) => void): Promise<string> {
  const agent = useAgentStore.getState();
  if (agent.mode !== "ASK") {
    await agent.start(text);
    return useAgentStore.getState().task?.finalResult ?? "";
  }
  let first = true;
  let emittedLength = 0;
  const unsubscribe = useModelStore.subscribe((state) => {
    const content = state.messages.at(-1)?.role === "assistant" ? state.messages.at(-1)?.content : "";
    const value = typeof content === "string" ? content : "";
    if (value.length > emittedLength) { onDelta?.(value.slice(emittedLength)); emittedLength = value.length; }
    if (first && value) { first = false; onFirstToken?.(); }
  });
  await useModelStore.getState().send(text);
  const result = await waitForModel(); unsubscribe(); return result;
}
