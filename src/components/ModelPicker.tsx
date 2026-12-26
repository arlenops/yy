import { useEffect, useMemo, useRef, useState } from "react";
import { Check, ChevronDown, RefreshCw, Search } from "lucide-react";
import {
  inferModelGroup,
  type ImageSizeOption,
  type ModelGroupKey,
  type ReasoningEffort,
  type YycodeModel,
} from "../types";

interface ModelPickerProps {
  models: YycodeModel[];
  selectedModel: string;
  onSelectModel: (id: string) => void;
  loading: boolean;
  onRefresh: () => void;
  reasoningEffort: ReasoningEffort;
  onChangeReasoningEffort: (effort: ReasoningEffort) => void;
  imageSize: ImageSizeOption;
  onChangeImageSize: (size: ImageSizeOption) => void;
  disabled?: boolean;
}

const GROUP_TABS: Array<{ key: ModelGroupKey; label: string }> = [
  { key: "all", label: "全部" },
  { key: "gpt", label: "GPT" },
  { key: "claude", label: "Claude" },
  { key: "gemini", label: "Gemini" },
  { key: "draw", label: "画图" },
];

const EFFORT_OPTIONS: Array<{ value: ReasoningEffort; label: string }> = [
  { value: "auto", label: "自动" },
  { value: "low", label: "低" },
  { value: "medium", label: "中" },
  { value: "high", label: "高" },
];

const SIZE_OPTIONS: Array<{ value: ImageSizeOption; label: string }> = [
  { value: "1024x1024", label: "1:1 方图" },
  { value: "1536x1024", label: "横屏" },
  { value: "1024x1536", label: "竖屏" },
];

export function ModelPicker({
  models,
  selectedModel,
  onSelectModel,
  loading,
  onRefresh,
  reasoningEffort,
  onChangeReasoningEffort,
  imageSize,
  onChangeImageSize,
  disabled,
}: ModelPickerProps) {
  const [open, setOpen] = useState(false);
  const [tab, setTab] = useState<ModelGroupKey>("all");
  const [query, setQuery] = useState("");
  const rootRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!open) return;
    const onDown = (event: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(event.target as Node)) {
        setOpen(false);
      }
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") setOpen(false);
    };
    window.addEventListener("mousedown", onDown);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("mousedown", onDown);
      window.removeEventListener("keydown", onKey);
    };
  }, [open]);

  const currentModelObj = useMemo(
    () => models.find((m) => m.id === selectedModel) ?? null,
    [models, selectedModel],
  );
  const currentGroup = currentModelObj
    ? inferModelGroup(currentModelObj)
    : inferModelGroup({ id: selectedModel, group: "" });
  const isImageModel = currentGroup === "draw";

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return models.filter((m) => {
      const grp = inferModelGroup(m);
      if (tab !== "all" && grp !== tab) return false;
      if (
        q &&
        !m.id.toLowerCase().includes(q) &&
        !(m.displayName || "").toLowerCase().includes(q)
      ) {
        return false;
      }
      return true;
    });
  }, [models, query, tab]);

  const displayLabel = currentModelObj?.displayName || selectedModel || "选择模型";
  const subLabel = isImageModel
    ? SIZE_OPTIONS.find((s) => s.value === imageSize)?.label ?? ""
    : reasoningEffort !== "auto"
      ? EFFORT_OPTIONS.find((e) => e.value === reasoningEffort)?.label ?? ""
      : "";

  return (
    <div className="yc-model-picker" ref={rootRef}>
      <button
        type="button"
        className="yc-model-trigger"
        disabled={disabled}
        onClick={() => setOpen((v) => !v)}
        aria-haspopup="dialog"
        aria-expanded={open}
      >
        <span className={`yc-model-dot is-${currentGroup}`} />
        <span className="yc-model-trigger-name">{displayLabel}</span>
        {subLabel && <span className="yc-model-trigger-sub">{subLabel}</span>}
        <ChevronDown size={13} className="yc-model-trigger-caret" />
      </button>

      {open && (
        <div className="yc-model-popover" role="dialog" aria-label="选择模型">
          <div className="yc-model-search-row">
            <Search size={14} className="yc-model-search-icon" />
            <input
              className="yc-model-search"
              placeholder="搜索模型…"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              autoFocus
            />
            <button
              type="button"
              className="yc-icon-btn"
              onClick={onRefresh}
              disabled={loading}
              title="刷新模型列表"
            >
              <RefreshCw size={13} className={loading ? "yc-spin" : ""} />
            </button>
          </div>

          <div className="yc-model-tabs">
            {GROUP_TABS.map((g) => (
              <button
                key={g.key}
                type="button"
                className={`yc-model-tab${tab === g.key ? " is-active" : ""}`}
                onClick={() => setTab(g.key)}
              >
                {g.label}
              </button>
            ))}
          </div>

          <div className="yc-model-list">
            {filtered.length === 0 ? (
              <div className="yc-model-empty">
                {loading ? "正在加载模型…" : "该分组暂无可用模型"}
              </div>
            ) : (
              filtered.map((m) => {
                const active = m.id === selectedModel;
                const grp = inferModelGroup(m);
                return (
                  <button
                    key={m.id}
                    type="button"
                    className={`yc-model-item${active ? " is-selected" : ""}`}
                    onClick={() => {
                      onSelectModel(m.id);
                      setOpen(false);
                    }}
                  >
                    <span className="yc-model-item-left">
                      <span className={`yc-model-dot is-${grp}`} />
                      <span className="yc-model-item-name">
                        {m.displayName || m.id}
                      </span>
                    </span>
                    {active && <Check size={14} className="yc-model-check" />}
                  </button>
                );
              })
            )}
          </div>

          <div className="yc-model-footer">
            {isImageModel ? (
              <>
                <div className="yc-model-footer-label">画幅比例</div>
                <div className="yc-pill-row">
                  {SIZE_OPTIONS.map((opt) => (
                    <button
                      key={opt.value}
                      type="button"
                      className={`yc-pill${imageSize === opt.value ? " is-active" : ""}`}
                      onClick={() => onChangeImageSize(opt.value)}
                    >
                      {opt.label}
                    </button>
                  ))}
                </div>
              </>
            ) : (
              <>
                <div className="yc-model-footer-label">推理强度</div>
                <div className="yc-pill-row">
                  {EFFORT_OPTIONS.map((opt) => (
                    <button
                      key={opt.value}
                      type="button"
                      className={`yc-pill${reasoningEffort === opt.value ? " is-active" : ""}`}
                      onClick={() => onChangeReasoningEffort(opt.value)}
                    >
                      {opt.label}
                    </button>
                  ))}
                </div>
              </>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
