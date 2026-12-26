import { useState, type FormEvent } from "react";
import { ArrowRight, ExternalLink, Loader2 } from "lucide-react";
import { openExternalUrl } from "../services/api";

interface LoginScreenProps {
  portalUrl: string;
  onLogin: (code: string) => Promise<void>;
}

export function LoginScreen({ portalUrl, onLogin }: LoginScreenProps) {
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const handlePaste = async () => {
    try {
      const text = await navigator.clipboard.readText();
      if (text.trim()) {
        setCode(text.trim().toUpperCase());
        setError("");
      }
    } catch {
      setError("无法读取剪贴板，请直接按 Cmd/Ctrl + V 粘贴");
    }
  };

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    const trimmed = code.trim().toUpperCase();
    if (!trimmed) {
      setError("请输入 YY 开头的一次性配对码");
      return;
    }
    setBusy(true);
    setError("");
    try {
      await onLogin(trimmed);
    } catch (err) {
      setError(err instanceof Error ? err.message : "登录失败，请检查配对码后重试");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="yc-login-page">
      <div className="yc-drag-strip" />
      <form className="yc-login-card" onSubmit={(e) => void handleSubmit(e)}>
        <div className="yc-login-logo">
          <img src="/app-icon.png" alt="YYcode" />
        </div>
        <h1 className="yc-login-title">欢迎使用 YYcode</h1>
        <p className="yc-login-subtitle">输入会员中心生成的一次性配对码即可开始使用</p>

        <div className="yc-login-field-head">
          <label htmlFor="yc-pair-input">配对码</label>
          <button
            type="button"
            className="yc-link-btn"
            onClick={() => void openExternalUrl(portalUrl)}
          >
            前往获取配对码 <ExternalLink size={11} />
          </button>
        </div>

        <div className="yc-login-input-row">
          <input
            id="yc-pair-input"
            className="yc-login-input"
            value={code}
            onChange={(e) => {
              setCode(e.target.value.toUpperCase());
              if (error) setError("");
            }}
            placeholder="YY-XXXX-XXXX"
            autoComplete="off"
            spellCheck={false}
            disabled={busy}
            autoFocus
          />
          <button
            type="button"
            className="yc-btn-secondary"
            onClick={() => void handlePaste()}
            disabled={busy}
          >
            粘贴
          </button>
        </div>

        <div className="yc-login-tip">
          无需填写 API Key，积分余额与网页端会员中心实时同步。
        </div>

        {error && (
          <div className="yc-login-error" role="alert">
            {error}
          </div>
        )}

        <button type="submit" className="yc-login-submit" disabled={busy}>
          {busy ? (
            <>
              <Loader2 size={16} className="yc-spin" /> 正在连接…
            </>
          ) : (
            <>
              登录并进入 <ArrowRight size={16} />
            </>
          )}
        </button>
      </form>
    </div>
  );
}
