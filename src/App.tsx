import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ClipboardEvent,
  type DragEvent,
  type KeyboardEvent,
} from "react";
import {
  ArrowUp,
  Code2,
  FileText,
  Image as ImageIcon,
  LogOut,
  MessageSquare,
  Moon,
  PanelLeft,
  Paperclip,
  Pin,
  PinOff,
  Plus,
  RefreshCw,
  Search,
  Settings,
  Square,
  Sun,
  Trash2,
  X,
} from "lucide-react";
import {
  isTauriRuntime,
  onBalanceRefresh,
  onMenuEvent,
  onStreamEvent,
  openExternalUrl,
  yycodeAuthStatus,
  yycodeChatCancel,
  yycodeChatStream,
  yycodeFetchModels,
  yycodeGenerateImage,
  yycodeLogout,
  yycodePairLogin,
  yycodeRefreshBalance,
  yycodeSaveImage,
} from "./services/api";
import {
  createId,
  formatPoints,
  loadConversations,
  loadSettings,
  makeConversationTitle,
  readFileAsAttachment,
  saveConversations,
  saveSettings,
} from "./utils/storage";
import {
  DEFAULT_PORTAL_URL,
  inferModelGroup,
  type AppSettings,
  type Attachment,
  type AuthStatus,
  type ChatMessage,
  type Conversation,
  type YycodeModel,
} from "./types";
import { LoginScreen } from "./components/LoginScreen";
import { ModelPicker } from "./components/ModelPicker";
import { MessageItem } from "./components/MessageItem";
import { SettingsModal, type SettingsTab } from "./components/SettingsModal";
import { ImageLightbox } from "./components/ImageLightbox";

const isMac = typeof navigator !== "undefined" && /Mac/i.test(navigator.userAgent);

function takeSafeChunk(str: string, maxUnits: number): { head: string; tail: string } {
  if (!str) return { head: "", tail: "" };
  const cps = Array.from(str);
  if (cps.length <= maxUnits) {
    return { head: str, tail: "" };
  }
  return {
    head: cps.slice(0, maxUnits).join(""),
    tail: cps.slice(maxUnits).join(""),
  };
}

function buildOpenAIMessages(
  history: ChatMessage[],
  systemPrompt: string,
): Array<{ role: string; content: unknown }> {
  const out: Array<{ role: string; content: unknown }> = [];
  if (systemPrompt.trim()) {
    out.push({ role: "system", content: systemPrompt.trim() });
  }
  for (const msg of history) {
    if (msg.error && !msg.content) continue;
    if (msg.role === "user") {
      const textParts: string[] = [];
      const imgUrls: string[] = [];
      if (msg.attachments?.length) {
        for (const att of msg.attachments) {
          if (att.kind === "image" && att.dataUrl) {
            imgUrls.push(att.dataUrl);
          } else if (att.kind === "text" && att.textContent) {
            textParts.push(`【文件：${att.name}】\n\`\`\`\n${att.textContent}\n\`\`\``);
          }
        }
      }
      if (msg.content.trim()) {
        textParts.push(msg.content.trim());
      }
      const combined = textParts.join("\n\n");
      if (imgUrls.length > 0) {
        const parts: Array<Record<string, unknown>> = [];
        if (combined) parts.push({ type: "text", text: combined });
        for (const url of imgUrls) {
          parts.push({ type: "image_url", image_url: { url } });
        }
        out.push({ role: "user", content: parts });
      } else {
        out.push({ role: "user", content: combined });
      }
    } else if (msg.content.trim()) {
      out.push({ role: "assistant", content: msg.content });
    }
  }
  return out;
}

export default function App() {
  const inTauri = useMemo(() => isTauriRuntime(), []);
  const [authLoading, setAuthLoading] = useState(inTauri);
  const [auth, setAuth] = useState<AuthStatus>({
    authenticated: false,
    username: null,
    balancePoints: 0,
    usedPoints: 0,
    rechargeUrl: DEFAULT_PORTAL_URL,
    portalUrl: DEFAULT_PORTAL_URL,
  });

  const [settings, setSettings] = useState<AppSettings>(() => loadSettings());
  const [conversations, setConversations] = useState<Conversation[]>(() => loadConversations());
  const [activeConvId, setActiveConvId] = useState<string | null>(null);
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [searchQuery, setSearchQuery] = useState("");
  const [kindFilter, setKindFilter] = useState<"all" | "chat" | "image">("all");

  const [models, setModels] = useState<YycodeModel[]>([]);
  const [modelsLoading, setModelsLoading] = useState(false);
  const [selectedModel, setSelectedModel] = useState<string>(() => loadSettings().lastModel);

  const [draft, setDraft] = useState("");
  const [attachments, setAttachments] = useState<Attachment[]>([]);
  const [isDragging, setIsDragging] = useState(false);
  const [generatingConvId, setGeneratingConvId] = useState<string | null>(null);
  const [activeRequestId, setActiveRequestId] = useState<string | null>(null);

  const [settingsModal, setSettingsModal] = useState<SettingsTab | null>(null);
  const [lightboxSrc, setLightboxSrc] = useState<string | null>(null);
  const [toast, setToast] = useState<{ text: string; kind: "info" | "error" | "ok" } | null>(null);
  const [balanceRefreshing, setBalanceRefreshing] = useState(false);

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const messagesScrollRef = useRef<HTMLDivElement | null>(null);
  const isNearBottomRef = useRef(true);
  const streamTargetRef = useRef<{ requestId: string; convId: string; msgId: string } | null>(null);
  const streamQueueRef = useRef<{
    pendingDelta: string;
    pendingReasoning: string;
    finished: boolean;
    rafId: number | null;
  }>({
    pendingDelta: "",
    pendingReasoning: "",
    finished: false,
    rafId: null,
  });
  const lastBalanceFetchRef = useRef(0);

  const resetStreamQueue = useCallback(() => {
    const q = streamQueueRef.current;
    if (q.rafId !== null) {
      window.cancelAnimationFrame(q.rafId);
      q.rafId = null;
    }
    q.pendingDelta = "";
    q.pendingReasoning = "";
    q.finished = false;
  }, []);

  const showToast = useCallback((text: string, kind: "info" | "error" | "ok" = "info") => {
    setToast({ text, kind });
    window.setTimeout(() => {
      setToast((prev) => (prev?.text === text ? null : prev));
    }, 2600);
  }, []);

  // Theme resolution
  useEffect(() => {
    const apply = () => {
      const resolved =
        settings.theme === "system"
          ? window.matchMedia("(prefers-color-scheme: light)").matches
            ? "light"
            : "dark"
          : settings.theme;
      document.documentElement.dataset.theme = resolved;
    };
    apply();
    if (settings.theme !== "system") return;
    const mq = window.matchMedia("(prefers-color-scheme: light)");
    mq.addEventListener("change", apply);
    return () => mq.removeEventListener("change", apply);
  }, [settings.theme]);

  useEffect(() => {
    document.documentElement.style.setProperty("--yc-msg-font-size", `${settings.fontSize}px`);
    saveSettings(settings);
  }, [settings]);

  useEffect(() => {
    saveConversations(conversations);
  }, [conversations]);

  const updateSettings = useCallback((next: AppSettings) => {
    setSettings(next);
  }, []);

  const refreshModels = useCallback(async () => {
    if (!inTauri) return;
    setModelsLoading(true);
    try {
      const resp = await yycodeFetchModels();
      const list = resp.models || [];
      setModels(list);
      setSelectedModel((prev) => {
        if (prev && list.some((m) => m.id === prev)) return prev;
        const firstChat = list.find((m) => inferModelGroup(m) !== "draw");
        const picked = firstChat?.id || list[0]?.id || prev;
        if (picked) {
          setSettings((s) => (s.lastModel === picked ? s : { ...s, lastModel: picked }));
        }
        return picked;
      });
    } catch {
      // Keep last known models
    } finally {
      setModelsLoading(false);
    }
  }, [inTauri]);

  const refreshBalance = useCallback(async () => {
    if (!inTauri) return;
    const now = Date.now();
    if (now - lastBalanceFetchRef.current < 1500) return;
    lastBalanceFetchRef.current = now;
    setBalanceRefreshing(true);
    try {
      const next = await yycodeRefreshBalance();
      setAuth(next);
    } catch {
      // Ignore transient errors
    } finally {
      setBalanceRefreshing(false);
    }
  }, [inTauri]);

  // Initial auth bootstrap
  useEffect(() => {
    if (!inTauri) {
      setAuthLoading(false);
      return;
    }
    let alive = true;
    void (async () => {
      try {
        const status = await yycodeAuthStatus();
        if (!alive) return;
        setAuth(status);
        if (status.authenticated) {
          void refreshModels();
        }
      } catch {
        // stay on login screen
      } finally {
        if (alive) setAuthLoading(false);
      }
    })();
    return () => {
      alive = false;
    };
  }, [inTauri, refreshModels]);

  // Balance refresh on window focus / backend emit
  useEffect(() => {
    if (!auth.authenticated) return;
    let unlistenBalance: (() => void) | null = null;
    void onBalanceRefresh(() => {
      lastBalanceFetchRef.current = 0;
      void refreshBalance();
    }).then((fn) => {
      unlistenBalance = fn;
    });

    const onFocus = () => {
      if (Date.now() - lastBalanceFetchRef.current > 5000) {
        void refreshBalance();
      }
    };
    const onVisibility = () => {
      if (document.visibilityState === "visible") onFocus();
    };
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      unlistenBalance?.();
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [auth.authenticated, refreshBalance]);

  // Streaming event listener with adaptive 60fps typewriter drain
  useEffect(() => {
    const scheduleDrain = () => {
      const q = streamQueueRef.current;
      if (q.rafId !== null) return;

      const step = () => {
        q.rafId = null;
        const target = streamTargetRef.current;
        if (!target) {
          q.pendingDelta = "";
          q.pendingReasoning = "";
          q.finished = false;
          return;
        }

        let rSlice = "";
        if (q.pendingReasoning) {
          const rLen = Array.from(q.pendingReasoning).length;
          const rStep = Math.max(3, Math.ceil(rLen / 5));
          const { head, tail } = takeSafeChunk(q.pendingReasoning, rStep);
          rSlice = head;
          q.pendingReasoning = tail;
        }

        let dSlice = "";
        if (q.pendingDelta) {
          const dLen = Array.from(q.pendingDelta).length;
          // 短包/突发响应按 1~2 字符丝滑吐字，长文积压时自适应加速保持零滞后
          const dStep = dLen <= 36 ? 1 : Math.max(2, Math.ceil(dLen / 8));
          const { head, tail } = takeSafeChunk(q.pendingDelta, dStep);
          dSlice = head;
          q.pendingDelta = tail;
        }

        const shouldFinish = q.finished && !q.pendingDelta && !q.pendingReasoning;

        if (rSlice || dSlice || shouldFinish) {
          setConversations((prev) =>
            prev.map((c) =>
              c.id !== target.convId
                ? c
                : {
                    ...c,
                    updatedAt: Date.now(),
                    messages: c.messages.map((m) => {
                      if (m.id !== target.msgId) return m;
                      const nextContent = dSlice ? m.content + dSlice : m.content;
                      const nextReasoning = rSlice ? (m.reasoning || "") + rSlice : m.reasoning;
                      let nextDuration = m.thinkingDurationMs;
                      if (
                        dSlice &&
                        !m.content &&
                        !nextDuration &&
                        m.thinkingStartedAt
                      ) {
                        nextDuration = Math.max(0, Date.now() - m.thinkingStartedAt);
                      }
                      if (shouldFinish && !nextDuration && m.thinkingStartedAt) {
                        nextDuration = Math.max(0, Date.now() - m.thinkingStartedAt);
                      }
                      return {
                        ...m,
                        content: nextContent,
                        reasoning: nextReasoning,
                        thinkingDurationMs: nextDuration,
                        isStreaming: shouldFinish ? false : m.isStreaming,
                      };
                    }),
                  },
            ),
          );
        }

        if (shouldFinish) {
          q.finished = false;
          streamTargetRef.current = null;
          setActiveRequestId(null);
          setGeneratingConvId(null);
          return;
        }

        if (q.pendingDelta || q.pendingReasoning || q.finished) {
          q.rafId = window.requestAnimationFrame(step);
        }
      };

      q.rafId = window.requestAnimationFrame(step);
    };

    let unlisten: (() => void) | null = null;
    void onStreamEvent((evt) => {
      const target = streamTargetRef.current;
      if (!target || target.requestId !== evt.requestId) return;

      if (evt.kind === "delta" && evt.text) {
        streamQueueRef.current.pendingDelta += evt.text;
        scheduleDrain();
      } else if (evt.kind === "reasoning" && evt.text) {
        streamQueueRef.current.pendingReasoning += evt.text;
        scheduleDrain();
      } else if (evt.kind === "error") {
        resetStreamQueue();
        setConversations((prev) =>
          prev.map((c) =>
            c.id !== target.convId
              ? c
              : {
                  ...c,
                  messages: c.messages.map((m) =>
                    m.id === target.msgId
                      ? { ...m, isStreaming: false, error: evt.error || "生成失败，请重试" }
                      : m,
                  ),
                },
          ),
        );
        streamTargetRef.current = null;
        setActiveRequestId(null);
        setGeneratingConvId(null);
      } else if (evt.kind === "done") {
        streamQueueRef.current.finished = true;
        scheduleDrain();
      }
    }).then((fn) => {
      unlisten = fn;
    });
    return () => {
      unlisten?.();
      resetStreamQueue();
    };
  }, [resetStreamQueue]);

  const handleNewChat = useCallback(() => {
    setActiveConvId(null);
    setDraft("");
    setAttachments([]);
    textareaRef.current?.focus();
  }, []);

  // Native menu shortcuts
  useEffect(() => {
    const cleanups: Array<() => void> = [];
    void onMenuEvent("yycode-menu-new-chat", handleNewChat).then((fn) => cleanups.push(fn));
    void onMenuEvent("yycode-menu-about", () => setSettingsModal("about")).then((fn) =>
      cleanups.push(fn),
    );
    void onMenuEvent("yycode-menu-settings", () => setSettingsModal("general")).then((fn) =>
      cleanups.push(fn),
    );
    return () => {
      cleanups.forEach((fn) => fn());
    };
  }, [handleNewChat]);

  const activeConv = useMemo(
    () => conversations.find((c) => c.id === activeConvId) ?? null,
    [activeConvId, conversations],
  );

  // Smooth jitter-free auto-scroll only when user is near bottom
  const lastMsg = activeConv?.messages[activeConv.messages.length - 1];
  useEffect(() => {
    const el = messagesScrollRef.current;
    if (!el || !isNearBottomRef.current) return;
    el.scrollTop = el.scrollHeight;
  }, [activeConv?.id, activeConv?.messages.length, lastMsg?.content, lastMsg?.reasoning, lastMsg?.images?.length]);

  // Auto-resize textarea
  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 180)}px`;
  }, [draft]);

  const currentModelObj = useMemo(
    () => models.find((m) => m.id === selectedModel) ?? null,
    [models, selectedModel],
  );
  const currentGroup = currentModelObj
    ? inferModelGroup(currentModelObj)
    : inferModelGroup({ id: selectedModel, group: "" });
  const isImageModel = currentGroup === "draw";

  const handleSelectModel = useCallback((id: string) => {
    setSelectedModel(id);
    setSettings((prev) => ({ ...prev, lastModel: id }));
    if (activeConvId) {
      setConversations((prev) =>
        prev.map((c) => (c.id === activeConvId ? { ...c, model: id } : c)),
      );
    }
  }, [activeConvId]);

  const handleLogin = async (code: string) => {
    const status = await yycodePairLogin(code);
    setAuth(status);
    if (status.authenticated) {
      showToast("登录成功，欢迎使用 YYcode", "ok");
      void refreshModels();
    }
  };

  const handleLogout = async () => {
    await yycodeLogout();
    setSettingsModal(null);
    setModels([]);
    setAuth({
      authenticated: false,
      username: null,
      balancePoints: 0,
      usedPoints: 0,
      rechargeUrl: auth.portalUrl || DEFAULT_PORTAL_URL,
      portalUrl: auth.portalUrl || DEFAULT_PORTAL_URL,
    });
  };

  const addFiles = useCallback(
    async (files: FileList | File[]) => {
      const list = Array.from(files);
      for (const file of list) {
        try {
          const att = await readFileAsAttachment(file);
          setAttachments((prev) => [...prev, att].slice(0, 8));
        } catch (err) {
          showToast(err instanceof Error ? err.message : "添加附件失败", "error");
        }
      }
    },
    [showToast],
  );

  const handlePaste = (e: ClipboardEvent<HTMLTextAreaElement>) => {
    const items = e.clipboardData?.items;
    if (!items) return;
    const files: File[] = [];
    for (let i = 0; i < items.length; i += 1) {
      const item = items[i];
      if (item.kind === "file") {
        const f = item.getAsFile();
        if (f) files.push(f);
      }
    }
    if (files.length > 0) {
      void addFiles(files);
    }
  };

  const handleDrop = (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    setIsDragging(false);
    if (e.dataTransfer?.files?.length) {
      void addFiles(e.dataTransfer.files);
    }
  };

  const runAssistantTurn = useCallback(
    async (
      convId: string,
      historyBeforeAssistant: ChatMessage[],
      modelId: string,
      turnKind: "chat" | "image",
      promptText: string,
      refAttachments: Attachment[],
    ) => {
      const assistantMsgId = createId("msg");
      const now = Date.now();
      const assistantPlaceholder: ChatMessage = {
        id: assistantMsgId,
        role: "assistant",
        content: "",
        model: modelId,
        kind: turnKind,
        createdAt: now,
        isStreaming: true,
        thinkingStartedAt: now,
      };
      isNearBottomRef.current = true;
      setConversations((prev) =>
        prev.map((c) =>
          c.id === convId
            ? {
                ...c,
                model: modelId,
                updatedAt: Date.now(),
                messages: [...historyBeforeAssistant, assistantPlaceholder],
              }
            : c,
        ),
      );
      setGeneratingConvId(convId);

      if (turnKind === "image") {
        try {
          const refImages = refAttachments
            .filter((a) => a.kind === "image" && a.dataUrl)
            .map((a) => ({
              dataUrl: a.dataUrl!,
              mimeType: a.mimeType,
              name: a.name,
            }));
          const res = await yycodeGenerateImage({
            model: modelId,
            prompt: promptText || "请生成一张高清精美的图片",
            size: settings.imageSize,
            referenceImages: refImages,
          });
          setConversations((prev) =>
            prev.map((c) =>
              c.id !== convId
                ? c
                : {
                    ...c,
                    updatedAt: Date.now(),
                    messages: c.messages.map((m) =>
                      m.id === assistantMsgId
                        ? {
                            ...m,
                            isStreaming: false,
                            images: res.images || [],
                            content:
                              res.text ||
                              (res.images?.length ? "" : "未收到图片结果，请换个描述或模型重试。"),
                          }
                        : m,
                    ),
                  },
            ),
          );
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          setConversations((prev) =>
            prev.map((c) =>
              c.id !== convId
                ? c
                : {
                    ...c,
                    messages: c.messages.map((m) =>
                      m.id === assistantMsgId
                        ? { ...m, isStreaming: false, error: msg }
                        : m,
                    ),
                  },
            ),
          );
        } finally {
          setGeneratingConvId(null);
        }
        return;
      }

      const requestId = createId("req");
      resetStreamQueue();
      streamTargetRef.current = { requestId, convId, msgId: assistantMsgId };
      setActiveRequestId(requestId);
      try {
        await yycodeChatStream(requestId, {
          model: modelId,
          messages: buildOpenAIMessages(historyBeforeAssistant, settings.systemPrompt),
          reasoningEffort: settings.reasoningEffort === "auto" ? null : settings.reasoningEffort,
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        streamTargetRef.current = null;
        setActiveRequestId(null);
        setGeneratingConvId(null);
        setConversations((prev) =>
          prev.map((c) =>
            c.id !== convId
              ? c
              : {
                  ...c,
                  messages: c.messages.map((m) =>
                    m.id === assistantMsgId
                      ? { ...m, isStreaming: false, error: msg }
                      : m,
                  ),
                },
          ),
        );
      }
    },
    [settings.imageSize, settings.reasoningEffort, settings.systemPrompt],
  );

  const handleSend = async () => {
    const text = draft.trim();
    if ((!text && attachments.length === 0) || generatingConvId) return;
    if (!selectedModel) {
      showToast("暂无可用模型，请点击刷新模型列表", "error");
      return;
    }

    const turnKind: "chat" | "image" = isImageModel ? "image" : "chat";
    const userMsg: ChatMessage = {
      id: createId("msg"),
      role: "user",
      content: text,
      attachments: attachments.length > 0 ? [...attachments] : undefined,
      createdAt: Date.now(),
    };

    const currentAttachments = [...attachments];
    setDraft("");
    setAttachments([]);

    let convId = activeConvId;
    let historyBefore: ChatMessage[] = [];
    if (!convId || !conversations.some((c) => c.id === convId)) {
      convId = createId("conv");
      const newConv: Conversation = {
        id: convId,
        title: makeConversationTitle(text || currentAttachments[0]?.name || "", turnKind),
        kind: turnKind,
        pinned: false,
        model: selectedModel,
        messages: [userMsg],
        createdAt: Date.now(),
        updatedAt: Date.now(),
      };
      setConversations((prev) => [newConv, ...prev]);
      setActiveConvId(convId);
      historyBefore = [userMsg];
    } else {
      const target = conversations.find((c) => c.id === convId)!;
      historyBefore = [...target.messages, userMsg];
      setConversations((prev) =>
        prev.map((c) =>
          c.id === convId
            ? {
                ...c,
                kind: target.messages.length === 0 ? turnKind : c.kind,
                updatedAt: Date.now(),
                messages: historyBefore,
              }
            : c,
        ),
      );
    }

    await runAssistantTurn(convId, historyBefore, selectedModel, turnKind, text, currentAttachments);
  };

  const handleStop = async () => {
    const reqId = activeRequestId;
    const target = streamTargetRef.current;
    resetStreamQueue();
    streamTargetRef.current = null;
    setActiveRequestId(null);
    setGeneratingConvId(null);
    if (reqId) {
      await yycodeChatCancel(reqId);
    }
    if (target) {
      setConversations((prev) =>
        prev.map((c) =>
          c.id !== target.convId
            ? c
            : {
                ...c,
                messages: c.messages.map((m) =>
                  m.id === target.msgId ? { ...m, isStreaming: false } : m,
                ),
              },
        ),
      );
    }
  };

  const handleRegenerate = async (convId: string, assistantIdx: number) => {
    if (generatingConvId) return;
    const conv = conversations.find((c) => c.id === convId);
    if (!conv) return;
    const historyBefore = conv.messages.slice(0, assistantIdx);
    const lastUser = [...historyBefore].reverse().find((m) => m.role === "user");
    const turnKind = inferModelGroup({ id: selectedModel, group: "" }) === "draw" ? "image" : "chat";
    await runAssistantTurn(
      convId,
      historyBefore,
      selectedModel || conv.model,
      turnKind,
      lastUser?.content || "",
      lastUser?.attachments || [],
    );
  };

  const handleSaveImage = async (src: string, idx = 0) => {
    try {
      const saved = await yycodeSaveImage(src, `YYcode-${Date.now()}-${idx + 1}.png`);
      if (saved) showToast("图片已保存", "ok");
    } catch (err) {
      showToast(err instanceof Error ? err.message : "保存图片失败", "error");
    }
  };

  const handleKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      void handleSend();
    }
  };

  const toggleThemeQuick = () => {
    const isLightNow = document.documentElement.dataset.theme === "light";
    updateSettings({ ...settings, theme: isLightNow ? "dark" : "light" });
  };

  const applyQuickPrompt = (prompt: string, preferDraw = false) => {
    if (preferDraw) {
      const drawModel = models.find((m) => inferModelGroup(m) === "draw");
      if (drawModel) handleSelectModel(drawModel.id);
    }
    setDraft(prompt);
    textareaRef.current?.focus();
  };

  const filteredConversations = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return conversations
      .filter((c) => {
        if (kindFilter !== "all" && c.kind !== kindFilter) return false;
        if (!q) return true;
        return (
          c.title.toLowerCase().includes(q) ||
          c.messages.some((m) => m.content.toLowerCase().includes(q))
        );
      })
      .sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.updatedAt - a.updatedAt);
  }, [conversations, kindFilter, searchQuery]);

  const pinnedList = filteredConversations.filter((c) => c.pinned);
  const recentList = filteredConversations.filter((c) => !c.pinned);

  const togglePin = (id: string) => {
    setConversations((prev) => prev.map((c) => (c.id === id ? { ...c, pinned: !c.pinned } : c)));
  };

  const deleteConv = (id: string) => {
    setConversations((prev) => prev.filter((c) => c.id !== id));
    if (activeConvId === id) setActiveConvId(null);
  };

  if (authLoading) {
    return (
      <div className="yc-login-page">
        <div className="yc-loading-brand">
          <img src="/app-icon.png" alt="YYcode" />
          <span>正在启动 YYcode…</span>
        </div>
      </div>
    );
  }

  if (inTauri && !auth.authenticated) {
    return <LoginScreen portalUrl={auth.portalUrl} onLogin={handleLogin} />;
  }

  const isLightTheme =
    settings.theme === "light" ||
    (settings.theme === "system" &&
      typeof window !== "undefined" &&
      window.matchMedia("(prefers-color-scheme: light)").matches);

  const renderConvItem = (conv: Conversation) => (
    <div
      key={conv.id}
      className={`yc-conv-item${conv.id === activeConvId ? " is-active" : ""}`}
      onClick={() => {
        setActiveConvId(conv.id);
        if (conv.model && models.some((m) => m.id === conv.model)) {
          setSelectedModel(conv.model);
        }
      }}
    >
      <div className="yc-conv-main">
        {conv.kind === "image" && <span className="yc-conv-badge">图片</span>}
        <span className="yc-conv-title">{conv.title}</span>
      </div>
      <div className="yc-conv-actions" onClick={(e) => e.stopPropagation()}>
        <button
          type="button"
          className="yc-icon-btn sm"
          onClick={() => togglePin(conv.id)}
          title={conv.pinned ? "取消置顶" : "置顶"}
        >
          {conv.pinned ? <PinOff size={12} /> : <Pin size={12} />}
        </button>
        <button
          type="button"
          className="yc-icon-btn sm danger"
          onClick={() => deleteConv(conv.id)}
          title="删除对话"
        >
          <Trash2 size={12} />
        </button>
      </div>
    </div>
  );

  return (
    <div
      className={`yc-shell${isMac ? " is-mac" : ""}${sidebarOpen ? "" : " is-sidebar-collapsed"}`}
      onDragOver={(e) => {
        e.preventDefault();
        setIsDragging(true);
      }}
      onDragLeave={(e) => {
        if (e.currentTarget === e.target) setIsDragging(false);
      }}
      onDrop={handleDrop}
    >
      {toast && <div className={`yc-toast is-${toast.kind}`}>{toast.text}</div>}

      {isDragging && (
        <div className="yc-drop-overlay">
          <Paperclip size={26} />
          <span>松开即可添加图片或文档</span>
        </div>
      )}

      {/* Left Sidebar */}
      {sidebarOpen && (
        <aside className="yc-sidebar">
          <div className="yc-sidebar-top">
            <div className="yc-brand-mark">
              <img src="/app-icon.png" alt="YYcode" />
              <span>YYcode</span>
            </div>
            <button
              type="button"
              className="yc-icon-btn"
              onClick={() => setSidebarOpen(false)}
              title="收起侧边栏"
            >
              <PanelLeft size={16} />
            </button>
          </div>

          <button type="button" className="yc-new-chat-btn" onClick={handleNewChat}>
            <Plus size={15} />
            <span>新聊天</span>
          </button>

          <div className="yc-sidebar-search">
            <Search size={13} className="yc-search-icon" />
            <input
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="搜索聊天记录…"
            />
            {searchQuery && (
              <button
                type="button"
                className="yc-icon-btn sm"
                onClick={() => setSearchQuery("")}
              >
                <X size={12} />
              </button>
            )}
          </div>

          <div className="yc-filter-tabs">
            {(
              [
                { key: "all", label: "全部" },
                { key: "chat", label: "对话" },
                { key: "image", label: "画图" },
              ] as const
            ).map((f) => (
              <button
                key={f.key}
                type="button"
                className={`yc-filter-tab${kindFilter === f.key ? " is-active" : ""}`}
                onClick={() => setKindFilter(f.key)}
              >
                {f.label}
              </button>
            ))}
          </div>

          <div className="yc-conv-scroll">
            {pinnedList.length > 0 && (
              <div className="yc-conv-group">
                <div className="yc-conv-group-label">置顶</div>
                {pinnedList.map(renderConvItem)}
              </div>
            )}
            <div className="yc-conv-group">
              {recentList.length > 0 && <div className="yc-conv-group-label">最近</div>}
              {recentList.map(renderConvItem)}
            </div>
            {filteredConversations.length === 0 && (
              <div className="yc-conv-empty">
                {searchQuery ? "未找到匹配的聊天记录" : "还没有聊天记录，开始提问吧"}
              </div>
            )}
          </div>

          {/* Sidebar Footer: Balance + Account */}
          <div className="yc-sidebar-footer">
            <div className="yc-balance-bar">
              <div className="yc-balance-info">
                <span className="yc-balance-label">积分</span>
                <span className="yc-balance-num">{formatPoints(auth.balancePoints)}</span>
                <button
                  type="button"
                  className="yc-icon-btn sm"
                  onClick={() => {
                    lastBalanceFetchRef.current = 0;
                    void refreshBalance();
                  }}
                  title="刷新积分"
                >
                  <RefreshCw size={12} className={balanceRefreshing ? "yc-spin" : ""} />
                </button>
              </div>
              <button
                type="button"
                className="yc-recharge-btn"
                onClick={() => void openExternalUrl(auth.rechargeUrl)}
              >
                充值
              </button>
            </div>
            <div className="yc-user-bar">
              <button
                type="button"
                className="yc-user-btn"
                onClick={() => setSettingsModal("account")}
                title="查看账号与算力"
              >
                <span className="yc-avatar-circle sm">
                  {(auth.username || "Y").slice(0, 1).toUpperCase()}
                </span>
                <span className="yc-user-name">{auth.username || "未登录预览"}</span>
              </button>
              <div className="yc-user-actions">
                <button
                  type="button"
                  className="yc-icon-btn"
                  onClick={toggleThemeQuick}
                  title={isLightTheme ? "切换深色主题" : "切换浅色主题"}
                >
                  {isLightTheme ? <Moon size={14} /> : <Sun size={14} />}
                </button>
                <button
                  type="button"
                  className="yc-icon-btn"
                  onClick={() => setSettingsModal("general")}
                  title="设置"
                >
                  <Settings size={14} />
                </button>
                {inTauri && (
                  <button
                    type="button"
                    className="yc-icon-btn"
                    onClick={() => void handleLogout()}
                    title="退出登录"
                  >
                    <LogOut size={14} />
                  </button>
                )}
              </div>
            </div>
          </div>
        </aside>
      )}

      {/* Main Content */}
      <main className="yc-main">
        <header className="yc-topbar">
          <div className="yc-topbar-left">
            {!sidebarOpen && (
              <>
                <button
                  type="button"
                  className="yc-icon-btn"
                  onClick={() => setSidebarOpen(true)}
                  title="展开侧边栏"
                >
                  <PanelLeft size={16} />
                </button>
                <button
                  type="button"
                  className="yc-icon-btn"
                  onClick={handleNewChat}
                  title="新聊天"
                >
                  <Plus size={16} />
                </button>
              </>
            )}
            <span className="yc-topbar-title">
              {activeConv ? activeConv.title : "新聊天"}
            </span>
          </div>
          <div className="yc-topbar-right">
            <span className="yc-topbar-mode-pill">
              {isImageModel ? (
                <>
                  <ImageIcon size={12} /> 画图模式
                </>
              ) : (
                <>
                  <MessageSquare size={12} /> 对话模式
                </>
              )}
            </span>
          </div>
        </header>

        <section className="yc-stage">
          {!activeConv || activeConv.messages.length === 0 ? (
            <div className="yc-welcome">
              <div className="yc-welcome-logo">
                <img src="/app-icon.png" alt="YYcode" />
              </div>
              <h1>今天想做点什么？</h1>
              <p>支持 GPT、Claude、Gemini 多模型对话、文档分析与 AI 生图改图</p>
              <div className="yc-quick-grid">
                <button
                  type="button"
                  className="yc-quick-card"
                  onClick={() => applyQuickPrompt("帮我写一个简洁美观的个人网页 HTML，支持深浅色切换")}
                >
                  <Code2 size={16} className="yc-quick-icon gpt" />
                  <div>
                    <strong>写代码 / 查 Bug</strong>
                    <span>生成代码、解释报错与优化</span>
                  </div>
                </button>
                <button
                  type="button"
                  className="yc-quick-card"
                  onClick={() => fileInputRef.current?.click()}
                >
                  <FileText size={16} className="yc-quick-icon gemini" />
                  <div>
                    <strong>读文档 / 看图片</strong>
                    <span>拖入图片或文本文件直接提问</span>
                  </div>
                </button>
                <button
                  type="button"
                  className="yc-quick-card"
                  onClick={() =>
                    applyQuickPrompt("画一只戴着宇航员头盔的橘猫，电影光影，超清细节", true)
                  }
                >
                  <ImageIcon size={16} className="yc-quick-icon draw" />
                  <div>
                    <strong>AI 生图 / 改图</strong>
                    <span>文生图或上传图片融合重绘</span>
                  </div>
                </button>
              </div>
            </div>
          ) : (
            <div
              className="yc-messages-scroll"
              ref={messagesScrollRef}
              onScroll={(e) => {
                const el = e.currentTarget;
                isNearBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 140;
              }}
            >
              <div className="yc-messages-inner">
                {activeConv.messages.map((msg, idx) => (
                  <MessageItem
                    key={msg.id}
                    message={msg}
                    onPreviewImage={setLightboxSrc}
                    onSaveImage={(src, imgIdx) => void handleSaveImage(src, imgIdx)}
                    canRegenerate={
                      msg.role === "assistant" &&
                      idx === activeConv.messages.length - 1 &&
                      !generatingConvId
                    }
                    onRegenerate={() => void handleRegenerate(activeConv.id, idx)}
                  />
                ))}
              </div>
            </div>
          )}

          {/* Composer */}
          <div className="yc-composer-wrap">
            <div className="yc-composer">
              {attachments.length > 0 && (
                <div className="yc-att-preview-row">
                  {attachments.map((att) => (
                    <div key={att.id} className="yc-att-item">
                      {att.kind === "image" && att.dataUrl ? (
                        <img src={att.dataUrl} alt={att.name} />
                      ) : (
                        <div className="yc-att-file">
                          <FileText size={14} />
                          <span>{att.name}</span>
                        </div>
                      )}
                      <button
                        type="button"
                        className="yc-att-remove"
                        onClick={() =>
                          setAttachments((prev) => prev.filter((item) => item.id !== att.id))
                        }
                        aria-label="移除附件"
                      >
                        <X size={11} />
                      </button>
                    </div>
                  ))}
                </div>
              )}

              <textarea
                ref={textareaRef}
                className="yc-composer-input"
                rows={1}
                value={draft}
                onChange={(e) => setDraft(e.target.value)}
                onKeyDown={handleKeyDown}
                onPaste={handlePaste}
                placeholder={
                  isImageModel
                    ? "描述你想生成的画面，或上传参考图进行改图…"
                    : "随心输入，Shift + Enter 换行…"
                }
              />

              <div className="yc-composer-bar">
                <div className="yc-composer-bar-left">
                  <input
                    ref={fileInputRef}
                    type="file"
                    multiple
                    accept="image/*,.txt,.md,.json,.csv,.xml,.yaml,.yml,.log,.js,.ts,.tsx,.jsx,.py,.go,.rs,.java,.html,.css,.sql"
                    hidden
                    onChange={(e) => {
                      if (e.target.files?.length) {
                        void addFiles(e.target.files);
                        e.target.value = "";
                      }
                    }}
                  />
                  <button
                    type="button"
                    className="yc-icon-btn"
                    onClick={() => fileInputRef.current?.click()}
                    title="上传图片或文档"
                  >
                    <Paperclip size={16} />
                  </button>
                  <ModelPicker
                    models={models}
                    selectedModel={selectedModel}
                    onSelectModel={handleSelectModel}
                    loading={modelsLoading}
                    onRefresh={() => void refreshModels()}
                    reasoningEffort={settings.reasoningEffort}
                    onChangeReasoningEffort={(effort) =>
                      updateSettings({ ...settings, reasoningEffort: effort })
                    }
                    imageSize={settings.imageSize}
                    onChangeImageSize={(size) =>
                      updateSettings({ ...settings, imageSize: size })
                    }
                  />
                </div>

                {generatingConvId ? (
                  <button
                    type="button"
                    className="yc-send-btn is-stop"
                    onClick={() => void handleStop()}
                    title="停止生成"
                  >
                    <Square size={12} fill="currentColor" />
                  </button>
                ) : (
                  <button
                    type="button"
                    className="yc-send-btn"
                    disabled={!draft.trim() && attachments.length === 0}
                    onClick={() => void handleSend()}
                    title="发送 (Enter)"
                  >
                    <ArrowUp size={16} strokeWidth={2.4} />
                  </button>
                )}
              </div>
            </div>
            <div className="yc-composer-hint">
              {isImageModel
                ? "支持文生图与参考图重绘，点击生成图片可预览或保存到本地"
                : "内容由 AI 生成，请注意甄别关键信息"}
            </div>
          </div>
        </section>
      </main>

      {settingsModal && (
        <SettingsModal
          initialTab={settingsModal}
          settings={settings}
          auth={auth}
          modelsCount={models.length}
          onUpdateSettings={updateSettings}
          onRefreshBalance={async () => {
            lastBalanceFetchRef.current = 0;
            await refreshBalance();
          }}
          onRefreshModels={refreshModels}
          onClearHistory={() => {
            setConversations([]);
            setActiveConvId(null);
            showToast("已清空本地对话记录", "ok");
          }}
          onLogout={handleLogout}
          onClose={() => setSettingsModal(null)}
        />
      )}

      {lightboxSrc && (
        <ImageLightbox
          src={lightboxSrc}
          onSave={() => void handleSaveImage(lightboxSrc, 0)}
          onClose={() => setLightboxSrc(null)}
        />
      )}
    </div>
  );
}
