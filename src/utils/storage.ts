import {
  DEFAULT_SETTINGS,
  type AppSettings,
  type Attachment,
  type Conversation,
} from "../types";

const CONV_KEY = "yycode_desktop_conversations_v1";
const SETTINGS_KEY = "yycode_desktop_settings_v1";

const TEXT_EXTENSIONS = new Set([
  "txt",
  "md",
  "markdown",
  "json",
  "csv",
  "tsv",
  "xml",
  "yaml",
  "yml",
  "toml",
  "ini",
  "log",
  "js",
  "jsx",
  "ts",
  "tsx",
  "mjs",
  "cjs",
  "py",
  "go",
  "rs",
  "java",
  "kt",
  "c",
  "cc",
  "cpp",
  "h",
  "hpp",
  "cs",
  "php",
  "rb",
  "swift",
  "sql",
  "sh",
  "zsh",
  "bat",
  "ps1",
  "html",
  "htm",
  "css",
  "scss",
  "less",
  "vue",
  "svelte",
]);

export function createId(prefix = "id"): string {
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

export function loadConversations(): Conversation[] {
  try {
    const raw = localStorage.getItem(CONV_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (item): item is Conversation =>
        item &&
        typeof item === "object" &&
        typeof item.id === "string" &&
        Array.isArray(item.messages),
    );
  } catch {
    return [];
  }
}

function slimForStorage(conversations: Conversation[]): Conversation[] {
  // 保留最近 60 条会话；如遇大图超限会在 catch 中进一步裁剪 base64 数据
  return conversations.slice(0, 60).map((conv) => ({
    ...conv,
    messages: conv.messages.map((m) => ({ ...m, isStreaming: false })),
  }));
}

export function saveConversations(conversations: Conversation[]): void {
  const slim = slimForStorage(conversations);
  try {
    localStorage.setItem(CONV_KEY, JSON.stringify(slim));
  } catch {
    try {
      // 超出 localStorage 配额时移除旧的 base64 图片预览数据，保留文字记录
      const withoutBigImages = slim.map((conv, idx) => ({
        ...conv,
        messages: conv.messages.map((m) => ({
          ...m,
          images:
            idx > 4
              ? m.images?.filter((u) => !u.startsWith("data:"))
              : m.images,
          attachments: m.attachments?.map((a) =>
            a.kind === "image" && idx > 2 ? { ...a, dataUrl: undefined } : a,
          ),
        })),
      }));
      localStorage.setItem(CONV_KEY, JSON.stringify(withoutBigImages));
    } catch {
      // 忽略极端配额异常，确保界面不崩溃
    }
  }
}

export function loadSettings(): AppSettings {
  try {
    const raw = localStorage.getItem(SETTINGS_KEY);
    if (!raw) return { ...DEFAULT_SETTINGS };
    const parsed = JSON.parse(raw) as Partial<AppSettings>;
    return {
      theme:
        parsed.theme === "light" || parsed.theme === "dark" || parsed.theme === "system"
          ? parsed.theme
          : DEFAULT_SETTINGS.theme,
      fontSize:
        typeof parsed.fontSize === "number" && parsed.fontSize >= 13 && parsed.fontSize <= 18
          ? parsed.fontSize
          : DEFAULT_SETTINGS.fontSize,
      systemPrompt: typeof parsed.systemPrompt === "string" ? parsed.systemPrompt : "",
      reasoningEffort:
        parsed.reasoningEffort === "low" ||
        parsed.reasoningEffort === "medium" ||
        parsed.reasoningEffort === "high"
          ? parsed.reasoningEffort
          : "auto",
      imageSize:
        parsed.imageSize === "1536x1024" || parsed.imageSize === "1024x1536"
          ? parsed.imageSize
          : "1024x1024",
      lastModel: typeof parsed.lastModel === "string" ? parsed.lastModel : "",
    };
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

export function saveSettings(settings: AppSettings): void {
  try {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
  } catch {
    // ignore storage errors
  }
}

export function makeConversationTitle(prompt: string, kind: "chat" | "image"): string {
  const cleaned = prompt.replace(/\s+/g, " ").trim();
  if (!cleaned) {
    return kind === "image" ? "新图片生成" : "新对话";
  }
  const max = 22;
  const shortened = cleaned.length > max ? `${cleaned.slice(0, max)}…` : cleaned;
  return kind === "image" && !shortened.startsWith("图片") ? `图片 · ${shortened}` : shortened;
}

export function isTextFile(file: File): boolean {
  if (file.type.startsWith("text/")) return true;
  if (file.type === "application/json" || file.type === "application/xml") return true;
  const ext = file.name.split(".").pop()?.toLowerCase() ?? "";
  return TEXT_EXTENSIONS.has(ext);
}

function readAsDataUrl(file: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ""));
    reader.onerror = () => reject(new Error("读取图片失败"));
    reader.readAsDataURL(file);
  });
}

async function compressImageIfNeeded(file: File): Promise<{ dataUrl: string; mimeType: string }> {
  const rawUrl = await readAsDataUrl(file);
  if (file.size <= 1.8 * 1024 * 1024 || file.type === "image/gif") {
    return { dataUrl: rawUrl, mimeType: file.type || "image/png" };
  }
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error("load failed"));
      el.src = rawUrl;
    });
    const maxDim = 1920;
    const scale = Math.min(1, maxDim / Math.max(img.width, img.height));
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(img.width * scale));
    canvas.height = Math.max(1, Math.round(img.height * scale));
    const ctx = canvas.getContext("2d");
    if (!ctx) return { dataUrl: rawUrl, mimeType: file.type || "image/png" };
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
    const outMime = file.type === "image/png" && file.size <= 3.5 * 1024 * 1024 ? "image/png" : "image/jpeg";
    const compressed = canvas.toDataURL(outMime, 0.88);
    return { dataUrl: compressed, mimeType: outMime };
  } catch {
    return { dataUrl: rawUrl, mimeType: file.type || "image/png" };
  }
}

export async function readFileAsAttachment(file: File): Promise<Attachment> {
  if (file.type.startsWith("image/")) {
    if (file.size > 15 * 1024 * 1024) {
      throw new Error(`图片「${file.name}」超过 15 MB 限制`);
    }
    const { dataUrl, mimeType } = await compressImageIfNeeded(file);
    return {
      id: createId("att"),
      kind: "image",
      name: file.name || "图片.png",
      mimeType,
      size: file.size,
      dataUrl,
    };
  }
  if (isTextFile(file)) {
    if (file.size > 512 * 1024) {
      throw new Error(`文本文件「${file.name}」超过 512 KB，请精简后再上传`);
    }
    const textContent = await file.text();
    return {
      id: createId("att"),
      kind: "text",
      name: file.name || "文档.txt",
      mimeType: file.type || "text/plain",
      size: file.size,
      textContent,
    };
  }
  throw new Error(`暂不支持「${file.name}」格式，请上传图片或文本/代码文件`);
}

export function formatPoints(val: number): string {
  if (!Number.isFinite(val)) return "0.000000";
  return val.toFixed(6);
}
