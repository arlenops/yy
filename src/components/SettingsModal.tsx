import { useState } from "react";
import {
  ExternalLink,
  Info,
  LogOut,
  RefreshCw,
  SlidersHorizontal,
  Trash2,
  User,
  X,
} from "lucide-react";
import type { AppSettings, AuthStatus, ThemeMode } from "../types";
import { formatPoints } from "../utils/storage";
import { openExternalUrl } from "../services/api";

export type SettingsTab = "general" | "account" | "about";

interface SettingsModalProps {
  initialTab: SettingsTab;
  settings: AppSettings;
  auth: AuthStatus;
  modelsCount: number;
  onUpdateSettings: (next: AppSettings) => void;
  onRefreshBalance: () => Promise<void>;
  onRefreshModels: () => Promise<void>;
  onClearHistory: () => void;
  onLogout: () => Promise<void>;
  onClose: () => void;
}

const THEME_OPTIONS: Array<{ value: ThemeMode; label: string }> = [
  { value: "dark", label: "深色" },
  { value: "light", label: "浅色" },
  { value: "system", label: "跟随系统" },
];

export function SettingsModal({
  initialTab,
  settings,
  auth,
  modelsCount,
  onUpdateSettings,
  onRefreshBalance,
  onRefreshModels,
  onClearHistory,
  onLogout,
  onClose,
}: SettingsModalProps) {
  const [tab, setTab] = useState<SettingsTab>(initialTab);
  const [refreshing, setRefreshing] = useState(false);

  const handleRefreshAll = async () => {
    setRefreshing(true);
    try {
      await Promise.all([onRefreshBalance(), onRefreshModels()]);
    } finally {
      setRefreshing(false);
    }
  };

  return (
    <div
      className="yc-modal-backdrop"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="yc-modal" role="dialog" aria-label="设置">
        <div className="yc-modal-head">
          <h2>设置</h2>
          <button type="button" className="yc-icon-btn" onClick={onClose} aria-label="关闭">
            <X size={16} />
          </button>
        </div>

        <div className="yc-modal-body">
          <nav className="yc-settings-nav">
            <button
              type="button"
              className={`yc-settings-nav-item${tab === "general" ? " is-active" : ""}`}
              onClick={() => setTab("general")}
            >
              <SlidersHorizontal size={15} />
              <span>常规与外观</span>
            </button>
            <button
              type="button"
              className={`yc-settings-nav-item${tab === "account" ? " is-active" : ""}`}
              onClick={() => setTab("account")}
            >
              <User size={15} />
              <span>账号与算力</span>
            </button>
            <button
              type="button"
              className={`yc-settings-nav-item${tab === "about" ? " is-active" : ""}`}
              onClick={() => setTab("about")}
            >
              <Info size={15} />
              <span>关于 YYcode</span>
            </button>
          </nav>

          <div className="yc-settings-content">
            {tab === "general" && (
              <>
                <div className="yc-setting-row">
                  <div>
                    <div className="yc-setting-title">界面主题</div>
                    <div className="yc-setting-desc">选择适合你的明暗配色</div>
                  </div>
                  <div className="yc-pill-row">
                    {THEME_OPTIONS.map((opt) => (
                      <button
                        key={opt.value}
                        type="button"
                        className={`yc-pill${settings.theme === opt.value ? " is-active" : ""}`}
                        onClick={() => onUpdateSettings({ ...settings, theme: opt.value })}
                      >
                        {opt.label}
                      </button>
                    ))}
                  </div>
                </div>

                <div className="yc-setting-row">
                  <div>
                    <div className="yc-setting-title">消息字号</div>
                    <div className="yc-setting-desc">调整对话内容的文字大小（{settings.fontSize}px）</div>
                  </div>
                  <input
                    type="range"
                    min={13}
                    max={18}
                    step={1}
                    value={settings.fontSize}
                    onChange={(e) =>
                      onUpdateSettings({ ...settings, fontSize: Number(e.target.value) })
                    }
                  />
                </div>

                <div className="yc-setting-block">
                  <div className="yc-setting-title">默认系统提示词（可选）</div>
                  <div className="yc-setting-desc">会在每次对话开始时自动附带，例如要求回答更简洁</div>
                  <textarea
                    className="yc-setting-textarea"
                    rows={3}
                    value={settings.systemPrompt}
                    placeholder="留空即可使用模型默认风格…"
                    onChange={(e) =>
                      onUpdateSettings({ ...settings, systemPrompt: e.target.value })
                    }
                  />
                </div>

                <div className="yc-setting-row">
                  <div>
                    <div className="yc-setting-title">清空本地对话记录</div>
                    <div className="yc-setting-desc">仅删除当前电脑保存的历史聊天与图片缓存</div>
                  </div>
                  <button
                    type="button"
                    className="yc-btn-danger"
                    onClick={() => {
                      if (window.confirm("确定清空所有本地聊天记录吗？此操作无法撤销。")) {
                        onClearHistory();
                      }
                    }}
                  >
                    <Trash2 size={13} /> 清空记录
                  </button>
                </div>
              </>
            )}

            {tab === "account" && (
              <>
                <div className="yc-account-card">
                  <div className="yc-account-top">
                    <span className="yc-avatar-circle">
                      {(auth.username || "会").slice(0, 1).toUpperCase()}
                    </span>
                    <div>
                      <div className="yc-account-name">{auth.username || "会员"}</div>
                      <div className="yc-account-sub">已连接 YYcode 算力中心 · 可用 {modelsCount} 个模型</div>
                    </div>
                  </div>
                  <div className="yc-account-stats">
                    <div>
                      <span>可用积分</span>
                      <strong>{formatPoints(auth.balancePoints)}</strong>
                    </div>
                    <div>
                      <span>累计消耗</span>
                      <strong>{formatPoints(auth.usedPoints)}</strong>
                    </div>
                  </div>
                </div>

                <div className="yc-setting-actions-row">
                  <button
                    type="button"
                    className="yc-btn-primary"
                    onClick={() => void openExternalUrl(auth.rechargeUrl)}
                  >
                    充值积分 / 兑换卡密 <ExternalLink size={13} />
                  </button>
                  <button
                    type="button"
                    className="yc-btn-secondary"
                    onClick={() => void handleRefreshAll()}
                    disabled={refreshing}
                  >
                    <RefreshCw size={13} className={refreshing ? "yc-spin" : ""} /> 同步余额与模型
                  </button>
                </div>

                <div className="yc-setting-row">
                  <div>
                    <div className="yc-setting-title">退出当前账号</div>
                    <div className="yc-setting-desc">退出后需重新输入配对码登录</div>
                  </div>
                  <button type="button" className="yc-btn-danger" onClick={() => void onLogout()}>
                    <LogOut size={13} /> 退出登录
                  </button>
                </div>
              </>
            )}

            {tab === "about" && (
              <div className="yc-about-box">
                <img src="/app-icon.png" alt="YYcode" className="yc-about-logo" />
                <h3>YYcode 桌面端</h3>
                <div className="yc-about-ver">版本 1.0.0</div>
                <p>
                  简洁高效的 AI 桌面助手。支持 GPT、Claude、Gemini 多模型对话与文档图片解析，以及 AI 文生图与改图。
                </p>
                <button
                  type="button"
                  className="yc-btn-secondary"
                  onClick={() => void openExternalUrl(auth.portalUrl)}
                >
                  打开会员中心 <ExternalLink size={13} />
                </button>
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
