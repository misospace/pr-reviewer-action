import type { NormalizedModelResponse } from "./types.js";

type ThinkingBlock =
  | { type: "thinking"; thinking: string; signature: string }
  | { type: "redacted_thinking"; data: string };

export type AnthropicReplayBlock = ThinkingBlock
  | { type: "text"; text: string }
  | { type: "tool_use"; id: string };

export function readThinkingBlock(block: Record<string, unknown>): ThinkingBlock | undefined {
  if (block.type === "thinking" && typeof block.thinking === "string"
      && typeof block.signature === "string" && block.signature !== "") {
    return { type: "thinking", thinking: block.thinking, signature: block.signature };
  }
  if (block.type === "redacted_thinking" && typeof block.data === "string" && block.data !== "") {
    return { type: "redacted_thinking", data: block.data };
  }
  return undefined;
}

// A side channel, not part of response serialization or diagnostic inspection.
const replay = new WeakMap<NormalizedModelResponse, readonly AnthropicReplayBlock[]>();

export function attachAnthropicReplay(response: NormalizedModelResponse, wireBlocks: readonly Record<string, unknown>[]): void {
  if (response.error || !response.toolCalls.length) return;
  const blocks: AnthropicReplayBlock[] = [];
  for (const block of wireBlocks) {
    if (block.type === "text" && typeof block.text === "string") blocks.push({ type: "text", text: block.text });
    else if (block.type === "tool_use" && typeof block.id === "string") blocks.push({ type: "tool_use", id: block.id });
    else {
      const thinking = readThinkingBlock(block);
      // Never replay a subset of the provider's signed turn.
      if (thinking === undefined) return;
      blocks.push(thinking);
    }
  }
  if (!blocks.some((b) => b.type === "thinking" || b.type === "redacted_thinking")) return;
  replay.set(response, blocks);
}

export function takeAnthropicReplay(response: NormalizedModelResponse): readonly AnthropicReplayBlock[] | undefined {
  const blocks = replay.get(response);
  replay.delete(response);
  return blocks;
}
