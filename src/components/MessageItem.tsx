import { useState, type ReactNode } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import {
  Brain,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  Download,
  FileText,
  RotateCcw,
  Sparkles,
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

  return (
    <div className="yc-msg-row is-assistant">
      <div className="yc-assistant-avatar" aria-hidden>
        <img src="/app-icon.png" alt="" />
      </div>
      <div className="yc-assistant-body">
        {message.reasoning && (
          <div className="yc-reasoning-box">
            <button
              type="button"
              className="yc-reasoning-toggle"
              onClick={() => setReasoningOpen((v) => !v)}
            >
              <Brain size={13} />
              <span>{message.isStreaming && !message.content ? "正在深度思考…" : "思考过程"}</span>
              {reasoningOpen ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
            </button>
            {reasoningOpen && <div className="yc-reasoning-content">{message.reasoning}</div>}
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
          <div className="yc-markdown">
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
          </div>
        ) : message.isStreaming && !message.reasoning ? (
          <div className="yc-thinking-line">
            <Sparkles size={14} className="yc-pulse" />
            <span>{message.kind === "image" ? "正在创作图片，请稍候…" : "正在生成回答…"}</span>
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
