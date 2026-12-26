import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { openUrl } from "@tauri-apps/plugin-opener";
import type {
  AuthStatus,
  ImageGenerateResult,
  StreamEvent,
  YycodeModel,
} from "../types";

export function isTauriRuntime(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

export async function yycodeAuthStatus(): Promise<AuthStatus> {
  if (!isTauriRuntime()) {
    return {
      authenticated: false,
      username: null,
      balancePoints: 0,
      usedPoints: 0,
      rechargeUrl: "https://chat.dkai.top/list/#/home?yycode=1",
      portalUrl: "https://chat.dkai.top/list/#/home?yycode=1",
    };
  }
  return invoke<AuthStatus>("yycode_auth_status");
}

export async function yycodePairLogin(code: string): Promise<AuthStatus> {
  if (!isTauriRuntime()) {
    throw new Error("请在 YYcode 桌面客户端中登录");
  }
  return invoke<AuthStatus>("yycode_pair_login", { code });
}

export async function yycodeRefreshBalance(): Promise<AuthStatus> {
  return invoke<AuthStatus>("yycode_refresh_balance");
}

export async function yycodeFetchModels(): Promise<{
  groups: string[];
  models: YycodeModel[];
}> {
  if (!isTauriRuntime()) {
    return { groups: ["gpt", "claude", "gemini", "draw"], models: [] };
  }
  return invoke<{ groups: string[]; models: YycodeModel[] }>("yycode_fetch_models");
}

export async function yycodeLogout(): Promise<void> {
  if (!isTauriRuntime()) return;
  return invoke("yycode_logout");
}

export async function yycodeChatStream(
  requestId: string,
  payload: {
    model: string;
    messages: Array<{ role: string; content: unknown }>;
    reasoningEffort?: string | null;
  },
): Promise<void> {
  return invoke("yycode_chat_stream", { requestId, payload });
}

export async function yycodeChatCancel(requestId: string): Promise<void> {
  if (!isTauriRuntime()) return;
  return invoke("yycode_chat_cancel", { requestId });
}

export async function yycodeGenerateImage(payload: {
  model: string;
  prompt: string;
  size: string;
  referenceImages: Array<{ dataUrl: string; mimeType: string; name: string }>;
}): Promise<ImageGenerateResult> {
  return invoke<ImageGenerateResult>("yycode_generate_image", { payload });
}

export async function yycodeSaveImage(
  source: string,
  defaultName?: string,
): Promise<string | null> {
  return invoke<string | null>("yycode_save_image", {
    source,
    defaultName: defaultName ?? null,
  });
}

export async function openExternalUrl(url: string): Promise<void> {
  if (isTauriRuntime()) {
    await openUrl(url);
    return;
  }
  window.open(url, "_blank", "noopener,noreferrer");
}

export function onStreamEvent(cb: (evt: StreamEvent) => void): Promise<UnlistenFn> {
  if (!isTauriRuntime()) return Promise.resolve(() => {});
  return listen<StreamEvent>("yycode-stream", (e) => cb(e.payload));
}

export function onBalanceRefresh(cb: () => void): Promise<UnlistenFn> {
  if (!isTauriRuntime()) return Promise.resolve(() => {});
  return listen("yycode-balance-refresh", () => cb());
}

export function onMenuEvent(
  eventName: "yycode-menu-new-chat" | "yycode-menu-about" | "yycode-menu-settings",
  cb: () => void,
): Promise<UnlistenFn> {
  if (!isTauriRuntime()) return Promise.resolve(() => {});
  return listen(eventName, () => cb());
}
