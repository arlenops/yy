import { useEffect, useState, type ReactNode } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import {
  Check,
  ChevronRight,
  Copy,
  Download,
  FileText,
  RotateCcw,
} from "lucide-react";
import type { ChatMessage } from "../types";

interface MessageItemProps {
  message: ChatMessage;
  onPreviewImage: (src: string) => void;
  onSaveImage: (src: string, index: number) => void;
  onRegenerate?: () => void;
  canRegenerate?: boolean;
}

function CodeBlock({
  className,
  children,
}: {
  className?: string;
  children: ReactNode;
}) {
  const [copied, setCopied] = useState(false);
  const langMatch = /language-([\w-]+)/.exec(className || "");
  const lang = langMatch?.[1] || "code";
  const rawCode = String(children).replace(/\n$/, "");

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(rawCode);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1600);
    } catch {
      // ignore
    }
  };

  return (
    <div className="yc-codeblock">
      <div className="yc-codeblock-head">
        <span>{lang}</span>
        <button type="button" className="yc-code-copy" onClick={() => void handleCopy()}>
          {copied ? <Check size={12} /> : <Copy size={12} />}
          <span>{copied ? "已复制" : "复制代码"}</span>
        </button>
      </div>
      <pre>
        <code>{rawCode}</code>
      </pre>
    </div>
  );
}

export function MessageItem({
  message,
  onPreviewImage,
  onSaveImage,
  onRegenerate,
  canRegenerate,
}: MessageItemProps) {
  const [copied, setCopied] = useState(false);
  const [reasoningOpen, setReasoningOpen] = useState(false);
  const [elapsedSec, setElapsedSec] = useState(0);

  const isWaitingForContent = Boolean(
    message.isStreaming && !message.content && !message.error && !(message.images?.length),
  );

  useEffect(() => {
    if (!isWaitingForContent) return;
    const start = message.thinkingStartedAt || message.createdAt || Date.now();
    const tick = () => {
      setElapsedSec(Math.max(0, Math.floor((Date.now() - start) / 1000)));
    };
    tick();
    const timer = window.setInterval(tick, 250);
    return () => window.clearInterval(timer);
  }, [isWaitingForContent, message.createdAt, message.thinkingStartedAt]);

  const handleCopyText = async () => {
    const text = message.content || "";
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1600);
    } catch {
      // ignore
    }
  };

  if (message.role === "user") {
    return (
      <div className="yc-msg-row is-user">
        <div className="yc-user-bubble">
          {message.attachments && message.attachments.length > 0 && (
            <div className="yc-msg-attachments">
              {message.attachments.map((att) =>
                att.kind === "image" && att.dataUrl ? (
                  <img
                    key={att.id}
                    src={att.dataUrl}
                    alt={att.name}
                    className="yc-msg-thumb"
                    onClick={() => onPreviewImage(att.dataUrl!)}
                  />
                ) : (
                  <div key={att.id} className="yc-file-chip">
                    <FileText size={13} />
                    <span>{att.name}</span>
                  </div>
                ),
              )}
            </div>
          )}
          {message.content && <div className="yc-user-text">{message.content}</div>}
        </div>
      </div>
    );
  }

  const hasReasoning = Boolean(message.reasoning && message.reasoning.trim().length > 0);
  const thoughtSeconds = message.thinkingDurationMs
    ? Math.max(1, Math.round(message.thinkingDurationMs / 1000))
    : 0;
  const showCompletedThoughtLine =
    !isWaitingForContent && (hasReasoning || (message.kind !== "image" && thoughtSeconds >= 1));

  const shimmerLabel =
    message.kind === "image"
      ? elapsedSec >= 1
        ? `正在生成图片 · ${elapsedSec}s`
        : "正在生成图片…"
      : elapsedSec >= 1
        ? `正在思考 · ${elapsedSec}s`
        : "正在思考…";

  return (
    <div className="yc-msg-row is-assistant">
      <div className="yc-assistant-body">
        {isWaitingForContent && (
          <div className="yc-codex-thought">
            {hasReasoning ? (
              <>
                <button
                  type="button"
                  className="yc-codex-thought-toggle"
                  onClick={() => setReasoningOpen((v) => !v)}
                  aria-expanded={!reasoningOpen}
                >
                  <span className="yc-codex-shimmer">{shimmerLabel}</span>
                  <ChevronRight
                    size={13}
                    className={`yc-codex-chevron${!reasoningOpen ? " is-open" : ""}`}
                  />
                </button>
                {!reasoningOpen && (
                  <div className="yc-codex-thought-body">{message.reasoning}</div>
                )}
              </>
            ) : (
              <div className="yc-codex-thinking-row">
                <span className="yc-codex-shimmer">{shimmerLabel}</span>
              </div>
            )}
          </div>
        )}

        {showCompletedThoughtLine && (
          <div className="yc-codex-thought">
            {hasReasoning ? (
              <>
                <button
                  type="button"
                  className="yc-codex-thought-toggle is-done"
                  onClick={() => setReasoningOpen((v) => !v)}
                  aria-expanded={reasoningOpen}
                >
                  <span>
                    {thoughtSeconds >= 1 ? `已思考 ${thoughtSeconds} 秒` : "思考过程"}
                  </span>
                  <ChevronRight
                    size={13}
                    className={`yc-codex-chevron${reasoningOpen ? " is-open" : ""}`}
                  />
                </button>
                {reasoningOpen && (
                  <div className="yc-codex-thought-body">{message.reasoning}</div>
                )}
              </>
            ) : (
              <div className="yc-codex-thought-done-label">
                已思考 {thoughtSeconds} 秒
              </div>
            )}
          </div>
        )}

        {message.error ? (
          <div className="yc-msg-error" role="alert">
            {message.error}
          </div>
        ) : null}

        {message.images && message.images.length > 0 && (
          <div className="yc-image-grid">
            {message.images.map((src, idx) => (
              <div key={`${message.id}_img_${idx}`} className="yc-gen-image-card">
                <img
                  src={src}
                  alt={`生成图片 ${idx + 1}`}
                  onClick={() => onPreviewImage(src)}
                />
                <button
                  type="button"
                  className="yc-gen-image-save"
                  onClick={() => onSaveImage(src, idx)}
                  title="保存图片到本地"
                >
                  <Download size={13} />
                  <span>保存</span>
                </button>
              </div>
            ))}
          </div>
        )}

        {message.content ? (
          <div className={`yc-markdown${message.isStreaming ? " is-streaming" : ""}`}>
            <ReactMarkdown
              remarkPlugins={[remarkGfm]}
              components={{
                pre({ children }) {
                  return <>{children}</>;
                },
                code({ className, children, ...props }) {
                  const isBlock = Boolean(className) || String(children).includes("\n");
                  if (isBlock) {
                    return <CodeBlock className={className}>{children}</CodeBlock>;
                  }
                  return (
                    <code className="yc-inline-code" {...props}>
                      {children}
                    </code>
                  );
                },
                img({ src, alt }) {
                  if (!src) return null;
                  return (
                    <span className="yc-gen-image-card yc-md-image-card">
                      <img
                        src={src}
                        alt={alt || "图片"}
                        onClick={() => onPreviewImage(src)}
                      />
                      <button
                        type="button"
                        className="yc-gen-image-save"
                        onClick={() => onSaveImage(src, 0)}
                        title="保存图片到本地"
                      >
                        <Download size={13} />
                        <span>保存</span>
                      </button>
                    </span>
                  );
                },
              }}
            >
              {message.content}
            </ReactMarkdown>
            {message.isStreaming && <span className="yc-stream-dot" aria-hidden />}
          </div>
        ) : null}

        {!message.isStreaming && (
          <div className="yc-msg-actions">
            {message.model && <span className="yc-msg-model-tag">{message.model}</span>}
            {message.content && (
              <button
                type="button"
                className="yc-msg-action-btn"
                onClick={() => void handleCopyText()}
                title="复制内容"
              >
                {copied ? <Check size={13} /> : <Copy size={13} />}
                <span>{copied ? "已复制" : "复制"}</span>
              </button>
            )}
            {canRegenerate && onRegenerate && (
              <button
                type="button"
                className="yc-msg-action-btn"
                onClick={onRegenerate}
                title="重新生成"
              >
                <RotateCcw size={13} />
                <span>重试</span>
              </button>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
