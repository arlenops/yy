export type ThemeMode = "system" | "dark" | "light";

export type ReasoningEffort = "auto" | "low" | "medium" | "high";

export type ImageSizeOption = "1024x1024" | "1536x1024" | "1024x1536";

export type ModelGroupKey = "all" | "gpt" | "claude" | "gemini" | "draw";

export interface AuthStatus {
  authenticated: boolean;
  username: string | null;
  balancePoints: number;
  usedPoints: number;
  rechargeUrl: string;
  portalUrl: string;
}

export interface YycodeModel {
  id: string;
  group: string;
  displayName: string;
  billingType: string;
  inputPer1mPts: number;
  outputPer1mPts: number;
  perCallPts: number;
}

export interface Attachment {
  id: string;
  kind: "image" | "text";
  name: string;
  mimeType: string;
  size: number;
  dataUrl?: string;
  textContent?: string;
}

export interface ChatMessage {
  id: string;
  role: "user" | "assistant";
  content: string;
  reasoning?: string;
  images?: string[];
  attachments?: Attachment[];
  model?: string;
  kind?: "chat" | "image";
  createdAt: number;
  error?: string;
  isStreaming?: boolean;
  thinkingStartedAt?: number;
  thinkingDurationMs?: number;
}

export interface Conversation {
  id: string;
  title: string;
  kind: "chat" | "image";
  pinned: boolean;
  model: string;
  messages: ChatMessage[];
  createdAt: number;
  updatedAt: number;
}

export interface AppSettings {
  theme: ThemeMode;
  fontSize: number;
  systemPrompt: string;
  reasoningEffort: ReasoningEffort;
  imageSize: ImageSizeOption;
  lastModel: string;
}

export interface StreamEvent {
  requestId: string;
  kind: "delta" | "reasoning" | "done" | "error";
  text?: string;
  error?: string;
}

export interface ImageGenerateResult {
  images: string[];
  text?: string | null;
}

export const DEFAULT_PORTAL_URL = "https://chat.dkai.top/list/#/home?yycode=1";

export const DEFAULT_SETTINGS: AppSettings = {
  theme: "dark",
  fontSize: 15,
  systemPrompt: "",
  reasoningEffort: "auto",
  imageSize: "1024x1024",
  lastModel: "",
};

export function inferModelGroup(model: Pick<YycodeModel, "id" | "group">): Exclude<ModelGroupKey, "all"> {
  const g = (model.group || "").toLowerCase();
  const id = model.id.toLowerCase();
  if (
    g === "draw" ||
    g === "image" ||
    id.includes("image") ||
    id.includes("dall-e") ||
    id.includes("flux") ||
    id.includes("imagen")
  ) {
    return "draw";
  }
  if (g === "claude" || id.startsWith("claude")) return "claude";
  if (g === "gemini" || id.startsWith("gemini")) return "gemini";
  return "gpt";
}
