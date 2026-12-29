// One door to the models: the model's name says whose API serves it
// (aiProviderOf), and both sides take and give the same items (openai.ts).
import { aiProviderOf } from "../../../../../../frontend/src/utils/aiChatModels";
import { streamClaude } from "./anthropic";
import { streamResponse, type StreamedResponse } from "./openai";

export type ModelRequest = Parameters<typeof streamResponse>[0];

export function streamModel(request: ModelRequest): Promise<StreamedResponse> {
  return aiProviderOf(request.model) === "anthropic" ? streamClaude(request) : streamResponse(request);
}
