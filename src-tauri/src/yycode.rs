use std::collections::HashMap;
use std::fs;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::{Duration, Instant};

use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;
use base64::Engine;
use futures_util::StreamExt;
use reqwest::multipart::{Form, Part};
use reqwest::StatusCode;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, State};
use tauri_plugin_dialog::DialogExt;
use tokio::sync::Mutex;
use tokio::task::AbortHandle;

pub const DEFAULT_API_BASE_URL: &str = "https://yycode.dkai.top";
pub const DEFAULT_PORTAL_URL: &str = "https://chat.dkai.top/list/#/home?yycode=1";

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PersistedSession {
    pub device_id: String,
    pub refresh_token: String,
    pub username: String,
}

#[derive(Debug, Clone)]
pub struct CachedAccessToken {
    pub token: String,
    pub expires_at: Instant,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct YycodeAuthStatus {
    pub authenticated: bool,
    pub username: Option<String>,
    pub balance_points: f64,
    pub used_points: f64,
    pub recharge_url: String,
    pub portal_url: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct YycodeModelItem {
    pub id: String,
    #[serde(default)]
    pub group: String,
    #[serde(default)]
    pub display_name: String,
    #[serde(default)]
    pub billing_type: String,
    #[serde(default)]
    pub input_per_1m_pts: f64,
    #[serde(default)]
    pub output_per_1m_pts: f64,
    #[serde(default)]
    pub per_call_pts: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct YycodeModelsResponse {
    pub groups: Vec<String>,
    pub models: Vec<YycodeModelItem>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatStreamPayload {
    pub model: String,
    pub messages: Vec<Value>,
    #[serde(default)]
    pub reasoning_effort: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StreamEvent {
    pub request_id: String,
    pub kind: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReferenceImageInput {
    pub data_url: String,
    #[serde(default)]
    pub mime_type: String,
    #[serde(default)]
    pub name: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImageGeneratePayload {
    pub model: String,
    pub prompt: String,
    #[serde(default = "default_image_size")]
    pub size: String,
    #[serde(default)]
    pub reference_images: Vec<ReferenceImageInput>,
}

fn default_image_size() -> String {
    "1024x1024".to_string()
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImageGenerateResponse {
    pub images: Vec<String>,
    pub text: Option<String>,
}

pub struct YycodeState {
    pub session_path: PathBuf,
    pub api_base_url: String,
    pub portal_url: String,
    pub http_client: reqwest::Client,
    pub session: Mutex<Option<PersistedSession>>,
    pub access_token: Mutex<Option<CachedAccessToken>>,
    pub active_streams: Mutex<HashMap<String, AbortHandle>>,
}

impl YycodeState {
    pub fn new(data_dir: PathBuf) -> Self {
        let api_base_url = std::env::var("YYCODE_API_BASE_URL")
            .unwrap_or_else(|_| DEFAULT_API_BASE_URL.to_string())
            .trim_end_matches('/')
            .to_string();
        let portal_url = std::env::var("YYCODE_PORTAL_URL")
            .unwrap_or_else(|_| DEFAULT_PORTAL_URL.to_string());
        let session_path = data_dir.join("yycode-session.json");
        let persisted = read_session_file(&session_path);
        let http_client = reqwest::Client::builder()
            .connect_timeout(Duration::from_secs(15))
            .timeout(Duration::from_secs(300))
            .build()
            .unwrap_or_else(|_| reqwest::Client::new());

        Self {
            session_path,
            api_base_url,
            portal_url,
            http_client,
            session: Mutex::new(persisted),
            access_token: Mutex::new(None),
            active_streams: Mutex::new(HashMap::new()),
        }
    }

    pub async fn ensure_valid_access_token(&self, force_refresh: bool) -> Result<(String, String), String> {
        let (device_id, refresh_token) = {
            let guard = self.session.lock().await;
            let Some(sess) = guard.as_ref() else {
                return Err("请先使用配对码登录 YYcode".to_string());
            };
            (sess.device_id.clone(), sess.refresh_token.clone())
        };

        if !force_refresh {
            let tok_guard = self.access_token.lock().await;
            if let Some(cached) = tok_guard.as_ref() {
                if cached.expires_at > Instant::now() + Duration::from_secs(120) {
                    return Ok((cached.token.clone(), device_id));
                }
            }
        }

        let url = format!("{}/client/v1/auth/refresh", self.api_base_url);
        let resp = self
            .http_client
            .post(url)
            .json(&json!({
                "refreshToken": refresh_token,
                "deviceId": device_id,
            }))
            .send()
            .await
            .map_err(|_| "连接服务器失败，请检查网络后重试".to_string())?;

        let status = resp.status();
        let body: Value = resp
            .json()
            .await
            .map_err(|_| "服务器响应异常，请稍后重试".to_string())?;
        if !status.is_success() || body.get("code").and_then(|v| v.as_i64()) != Some(200) {
            self.clear_local_session().await;
            let msg = body
                .get("msg")
                .and_then(|v| v.as_str())
                .unwrap_or("登录已过期，请重新配对登录");
            return Err(msg.to_string());
        }

        let data = body.get("data").unwrap_or(&body);
        let new_access = data
            .get("accessToken")
            .and_then(|v| v.as_str())
            .ok_or_else(|| "缺少访问令牌".to_string())?
            .to_string();
        let new_refresh = data
            .get("refreshToken")
            .and_then(|v| v.as_str())
            .unwrap_or(&refresh_token)
            .to_string();
        let ttl = data
            .get("expiresInSec")
            .and_then(|v| v.as_u64())
            .unwrap_or(900);

        {
            let mut guard = self.session.lock().await;
            if let Some(sess) = guard.as_mut() {
                sess.refresh_token = new_refresh;
                let _ = write_session_file(&self.session_path, sess);
            }
        }
        *self.access_token.lock().await = Some(CachedAccessToken {
            token: new_access.clone(),
            expires_at: Instant::now() + Duration::from_secs(ttl),
        });
        Ok((new_access, device_id))
    }

    pub async fn clear_local_session(&self) {
        *self.session.lock().await = None;
        *self.access_token.lock().await = None;
        let _ = fs::remove_file(&self.session_path);
        let mut streams = self.active_streams.lock().await;
        for (_, handle) in streams.drain() {
            handle.abort();
        }
    }

    pub async fn fetch_me_inner(&self) -> Result<YycodeAuthStatus, String> {
        for attempt in 0..2 {
            let (token, device_id) = self.ensure_valid_access_token(attempt == 1).await?;
            let url = format!("{}/client/v1/me", self.api_base_url);
            let resp = self
                .http_client
                .get(url)
                .header("Authorization", format!("Bearer {token}"))
                .header("X-Device-Id", &device_id)
                .send()
                .await
                .map_err(|_| "获取余额失败，请检查网络".to_string())?;
            if resp.status() == StatusCode::UNAUTHORIZED && attempt == 0 {
                continue;
            }
            let body: Value = resp.json().await.map_err(|_| "响应解析失败".to_string())?;
            if body.get("code").and_then(|v| v.as_i64()) != Some(200) {
                let msg = body
                    .get("msg")
                    .and_then(|v| v.as_str())
                    .unwrap_or("获取余额失败");
                return Err(msg.to_string());
            }
            let data = body.get("data").unwrap_or(&body);
            return Ok(YycodeAuthStatus {
                authenticated: true,
                username: data
                    .get("username")
                    .and_then(|v| v.as_str())
                    .map(str::to_string),
                balance_points: data
                    .get("balancePoints")
                    .and_then(|v| v.as_f64())
                    .unwrap_or(0.0),
                used_points: data
                    .get("usedPoints")
                    .and_then(|v| v.as_f64())
                    .unwrap_or(0.0),
                recharge_url: data
                    .get("rechargeUrl")
                    .and_then(|v| v.as_str())
                    .unwrap_or(&self.portal_url)
                    .to_string(),
                portal_url: self.portal_url.clone(),
            });
        }
        Err("登录已失效，请重新配对".to_string())
    }

    pub async fn fetch_models_inner(&self) -> Result<YycodeModelsResponse, String> {
        for attempt in 0..2 {
            let (token, device_id) = self.ensure_valid_access_token(attempt == 1).await?;
            let url = format!("{}/client/v1/models", self.api_base_url);
            let resp = self
                .http_client
                .get(url)
                .header("Authorization", format!("Bearer {token}"))
                .header("X-Device-Id", &device_id)
                .send()
                .await
                .map_err(|_| "拉取模型列表失败".to_string())?;
            if resp.status() == StatusCode::UNAUTHORIZED && attempt == 0 {
                continue;
            }
            let status = resp.status();
            let raw = resp.text().await.unwrap_or_default();
            if !status.is_success() {
                return Err(extract_api_error(status, &raw));
            }
            let body: Value = serde_json::from_str(&raw).map_err(|_| "响应解析失败".to_string())?;
            let data = body.get("data").unwrap_or(&body);
            let groups: Vec<String> = data
                .get("groups")
                .and_then(|v| serde_json::from_value(v.clone()).ok())
                .unwrap_or_else(|| {
                    vec![
                        "gpt".to_string(),
                        "claude".to_string(),
                        "gemini".to_string(),
                        "draw".to_string(),
                    ]
                });
            let models: Vec<YycodeModelItem> = data
                .get("models")
                .and_then(|v| serde_json::from_value(v.clone()).ok())
                .unwrap_or_default();
            return Ok(YycodeModelsResponse { groups, models });
        }
        Err("登录已失效，请重新配对".to_string())
    }
}

fn read_session_file(path: &PathBuf) -> Option<PersistedSession> {
    let raw = fs::read_to_string(path).ok()?;
    serde_json::from_str(&raw).ok()
}

fn write_session_file(path: &PathBuf, session: &PersistedSession) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        let _ = fs::create_dir_all(parent);
    }
    let data = serde_json::to_string(session).map_err(|err| err.to_string())?;
    fs::write(path, data).map_err(|err| err.to_string())?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(path, fs::Permissions::from_mode(0o600));
    }
    Ok(())
}

pub fn extract_api_error(status: StatusCode, raw: &str) -> String {
    if let Ok(val) = serde_json::from_str::<Value>(raw) {
        if let Some(msg) = val
            .pointer("/error/message")
            .and_then(|v| v.as_str())
            .filter(|s| !s.trim().is_empty())
        {
            return sanitize_error_text(msg);
        }
        if let Some(msg) = val
            .get("msg")
            .and_then(|v| v.as_str())
            .filter(|s| !s.trim().is_empty())
        {
            return sanitize_error_text(msg);
        }
    }
    match status {
        StatusCode::UNAUTHORIZED => "登录状态已失效，请重新配对登录".to_string(),
        StatusCode::PAYMENT_REQUIRED => "可用积分不足，请前往会员中心充值".to_string(),
        StatusCode::TOO_MANY_REQUESTS => "请求过于频繁，请稍后再试".to_string(),
        StatusCode::FORBIDDEN => "当前账号无权调用该模型".to_string(),
        s if s.is_server_error() => "YYcode 服务暂时繁忙，请稍后重试".to_string(),
        _ => "请求失败，请稍后重试".to_string(),
    }
}

fn sanitize_error_text(msg: &str) -> String {
    let lower = msg.to_lowercase();
    if lower.contains("newapi") || lower.contains("new-api") || lower.contains("oneapi") || lower.contains("sk-") {
        return "服务暂时繁忙，请稍后重试".to_string();
    }
    msg.trim().to_string()
}

pub fn parse_sse_data(data: &str) -> (Option<String>, Option<String>, bool) {
    let trimmed = data.trim();
    if trimmed.is_empty() {
        return (None, None, false);
    }
    if trimmed == "[DONE]" {
        return (None, None, true);
    }
    let Ok(val) = serde_json::from_str::<Value>(trimmed) else {
        return (None, None, false);
    };
    let mut text = String::new();
    let mut reasoning = String::new();

    if let Some(choices) = val.get("choices").and_then(|v| v.as_array()) {
        if let Some(choice) = choices.first() {
            if let Some(delta) = choice.get("delta") {
                if let Some(r) = delta
                    .get("reasoning_content")
                    .or_else(|| delta.get("reasoning"))
                    .or_else(|| delta.get("thinking"))
                {
                    extract_content_text(r, &mut reasoning);
                }
                if let Some(c) = delta.get("content") {
                    extract_content_text(c, &mut text);
                }
            } else if let Some(msg) = choice.get("message") {
                if let Some(r) = msg
                    .get("reasoning_content")
                    .or_else(|| msg.get("reasoning"))
                    .or_else(|| msg.get("thinking"))
                {
                    extract_content_text(r, &mut reasoning);
                }
                if let Some(c) = msg.get("content") {
                    extract_content_text(c, &mut text);
                }
            }
        }
    }

    (
        if text.is_empty() { None } else { Some(text) },
        if reasoning.is_empty() {
            None
        } else {
            Some(reasoning)
        },
        false,
    )
}

fn longest_tag_prefix_len(s: &str, tag: &str) -> usize {
    let max_len = s.len().min(tag.len().saturating_sub(1));
    for len in (1..=max_len).rev() {
        let start = s.len() - len;
        if s.is_char_boundary(start) && &s[start..] == &tag[..len] {
            return len;
        }
    }
    0
}

#[derive(Default)]
struct ThinkTagSplitter {
    in_think: bool,
    pending: String,
}

impl ThinkTagSplitter {
    fn push(&mut self, input: &str) -> (Option<String>, Option<String>) {
        self.pending.push_str(input);
        let mut content = String::new();
        let mut reasoning = String::new();

        loop {
            if !self.in_think {
                if let Some(idx) = self.pending.find("<think>") {
                    content.push_str(&self.pending[..idx]);
                    self.pending.drain(..idx + "<think>".len());
                    self.in_think = true;
                } else {
                    let keep = longest_tag_prefix_len(&self.pending, "<think>");
                    let emit_end = self.pending.len() - keep;
                    if emit_end > 0 {
                        content.push_str(&self.pending[..emit_end]);
                        self.pending.drain(..emit_end);
                    }
                    break;
                }
            } else if let Some(idx) = self.pending.find("</think>") {
                reasoning.push_str(&self.pending[..idx]);
                self.pending.drain(..idx + "</think>".len());
                self.in_think = false;
            } else {
                let keep = longest_tag_prefix_len(&self.pending, "</think>");
                let emit_end = self.pending.len() - keep;
                if emit_end > 0 {
                    reasoning.push_str(&self.pending[..emit_end]);
                    self.pending.drain(..emit_end);
                }
                break;
            }
        }

        (
            if content.is_empty() { None } else { Some(content) },
            if reasoning.is_empty() { None } else { Some(reasoning) },
        )
    }

    fn flush(&mut self) -> (Option<String>, Option<String>) {
        if self.pending.is_empty() {
            return (None, None);
        }
        let rest = std::mem::take(&mut self.pending);
        if self.in_think {
            (None, Some(rest))
        } else {
            (Some(rest), None)
        }
    }
}

fn emit_stream_chunk(
    app: &AppHandle,
    request_id: &str,
    splitter: &mut ThinkTagSplitter,
    text: Option<String>,
    reasoning: Option<String>,
) {
    if let Some(r) = reasoning {
        let _ = app.emit(
            "yycode-stream",
            StreamEvent {
                request_id: request_id.to_string(),
                kind: "reasoning".to_string(),
                text: Some(r),
                error: None,
            },
        );
    }
    if let Some(t) = text {
        let (clean_text, inline_reasoning) = splitter.push(&t);
        if let Some(r) = inline_reasoning {
            let _ = app.emit(
                "yycode-stream",
                StreamEvent {
                    request_id: request_id.to_string(),
                    kind: "reasoning".to_string(),
                    text: Some(r),
                    error: None,
                },
            );
        }
        if let Some(c) = clean_text {
            let _ = app.emit(
                "yycode-stream",
                StreamEvent {
                    request_id: request_id.to_string(),
                    kind: "delta".to_string(),
                    text: Some(c),
                    error: None,
                },
            );
        }
    }
}

fn extract_content_text(val: &Value, out: &mut String) {
    match val {
        Value::String(s) => out.push_str(s),
        Value::Array(arr) => {
            for item in arr {
                if let Some(s) = item.get("text").and_then(|v| v.as_str()) {
                    out.push_str(s);
                }
            }
        }
        _ => {}
    }
}

pub fn extract_images_from_text(text: &str) -> Vec<String> {
    let mut out = Vec::new();
    let bytes = text.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        if text[i..].starts_with("![") {
            if let Some(close_bracket) = text[i..].find("](") {
                let start_url = i + close_bracket + 2;
                if let Some(close_paren) = text[start_url..].find(')') {
                    let url = text[start_url..start_url + close_paren].trim();
                    if url.starts_with("http://")
                        || url.starts_with("https://")
                        || url.starts_with("data:image/")
                    {
                        if !out.iter().any(|existing: &String| existing == url) {
                            out.push(url.to_string());
                        }
                    }
                    i = start_url + close_paren + 1;
                    continue;
                }
            }
        }
        if text[i..].starts_with("data:image/") {
            let rest = &text[i..];
            let end = rest
                .find(|c: char| c.is_whitespace() || c == ')' || c == '"' || c == '\'' || c == '>')
                .unwrap_or(rest.len());
            let candidate = rest[..end].trim();
            if candidate.contains(";base64,") && !out.iter().any(|existing| existing == candidate) {
                out.push(candidate.to_string());
            }
            i += end.max(1);
            continue;
        }
        let ch = text[i..].chars().next().unwrap_or(' ');
        i += ch.len_utf8();
    }
    out
}

fn decode_data_url(data_url: &str) -> Result<(Vec<u8>, String), String> {
    let trimmed = data_url.trim();
    if !trimmed.starts_with("data:") {
        return Err("无效的图片数据格式".to_string());
    }
    let (meta, b64) = trimmed
        .split_once(',')
        .ok_or_else(|| "图片数据缺少内容".to_string())?;
    let mime = meta
        .trim_start_matches("data:")
        .split(';')
        .next()
        .filter(|s| !s.is_empty())
        .unwrap_or("image/png")
        .to_string();
    let bytes = BASE64_STANDARD
        .decode(b64.trim())
        .map_err(|_| "图片 Base64 解码失败".to_string())?;
    Ok((bytes, mime))
}

fn mime_to_ext(mime: &str) -> &'static str {
    let lower = mime.to_lowercase();
    if lower.contains("jpeg") || lower.contains("jpg") {
        "jpg"
    } else if lower.contains("webp") {
        "webp"
    } else if lower.contains("gif") {
        "gif"
    } else {
        "png"
    }
}

fn is_hard_client_error(status: StatusCode) -> bool {
    matches!(
        status,
        StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN | StatusCode::PAYMENT_REQUIRED | StatusCode::TOO_MANY_REQUESTS
    )
}

#[tauri::command]
pub async fn yycode_auth_status(state: State<'_, Arc<YycodeState>>) -> Result<YycodeAuthStatus, String> {
    let has_session = state.session.lock().await.is_some();
    if !has_session {
        return Ok(YycodeAuthStatus {
            authenticated: false,
            username: None,
            balance_points: 0.0,
            used_points: 0.0,
            recharge_url: state.portal_url.clone(),
            portal_url: state.portal_url.clone(),
        });
    }
    match state.fetch_me_inner().await {
        Ok(status) => Ok(status),
        Err(err) => {
            let still_has = state.session.lock().await.is_some();
            if !still_has {
                Ok(YycodeAuthStatus {
                    authenticated: false,
                    username: None,
                    balance_points: 0.0,
                    used_points: 0.0,
                    recharge_url: state.portal_url.clone(),
                    portal_url: state.portal_url.clone(),
                })
            } else {
                let username = state.session.lock().await.as_ref().map(|s| s.username.clone());
                let _ = err;
                Ok(YycodeAuthStatus {
                    authenticated: true,
                    username,
                    balance_points: 0.0,
                    used_points: 0.0,
                    recharge_url: state.portal_url.clone(),
                    portal_url: state.portal_url.clone(),
                })
            }
        }
    }
}

#[tauri::command]
pub async fn yycode_pair_login(
    state: State<'_, Arc<YycodeState>>,
    code: String,
) -> Result<YycodeAuthStatus, String> {
    let trimmed = code.trim().to_uppercase();
    if trimmed.is_empty() {
        return Err("请输入配对码".to_string());
    }
    let device_id = {
        let existing = state.session.lock().await.as_ref().map(|s| s.device_id.clone());
        existing.unwrap_or_else(|| uuid::Uuid::new_v4().to_string())
    };
    let device_name = std::env::consts::OS.to_string();
    let url = format!("{}/client/v1/auth/pair", state.api_base_url);
    let resp = state
        .http_client
        .post(url)
        .json(&json!({
            "code": trimmed,
            "deviceId": device_id,
            "deviceName": device_name,
        }))
        .send()
        .await
        .map_err(|_| "连接服务器失败，请检查网络".to_string())?;
    let status = resp.status();
    let body: Value = resp.json().await.map_err(|_| "服务器响应异常".to_string())?;
    if !status.is_success() || body.get("code").and_then(|v| v.as_i64()) != Some(200) {
        let msg = body
            .get("msg")
            .and_then(|v| v.as_str())
            .unwrap_or("配对码无效或已过期");
        return Err(msg.to_string());
    }
    let data = body.get("data").unwrap_or(&body);
    let access_token = data
        .get("accessToken")
        .and_then(|v| v.as_str())
        .ok_or_else(|| "缺少访问令牌".to_string())?
        .to_string();
    let refresh_token = data
        .get("refreshToken")
        .and_then(|v| v.as_str())
        .ok_or_else(|| "缺少会话凭证".to_string())?
        .to_string();
    let username = data
        .get("username")
        .and_then(|v| v.as_str())
        .unwrap_or("会员")
        .to_string();
    let ttl = data
        .get("expiresInSec")
        .and_then(|v| v.as_u64())
        .unwrap_or(900);

    let sess = PersistedSession {
        device_id,
        refresh_token,
        username: username.clone(),
    };
    write_session_file(&state.session_path, &sess)?;
    *state.session.lock().await = Some(sess);
    *state.access_token.lock().await = Some(CachedAccessToken {
        token: access_token,
        expires_at: Instant::now() + Duration::from_secs(ttl),
    });

    match state.fetch_me_inner().await {
        Ok(me) => Ok(me),
        Err(_) => Ok(YycodeAuthStatus {
            authenticated: true,
            username: Some(username),
            balance_points: 0.0,
            used_points: 0.0,
            recharge_url: state.portal_url.clone(),
            portal_url: state.portal_url.clone(),
        }),
    }
}

#[tauri::command]
pub async fn yycode_refresh_balance(
    state: State<'_, Arc<YycodeState>>,
) -> Result<YycodeAuthStatus, String> {
    state.fetch_me_inner().await
}

#[tauri::command]
pub async fn yycode_fetch_models(
    state: State<'_, Arc<YycodeState>>,
) -> Result<YycodeModelsResponse, String> {
    state.fetch_models_inner().await
}

#[tauri::command]
pub async fn yycode_logout(state: State<'_, Arc<YycodeState>>) -> Result<(), String> {
    if let Ok((token, device_id)) = state.ensure_valid_access_token(false).await {
        let url = format!("{}/client/v1/auth/logout", state.api_base_url);
        let _ = state
            .http_client
            .post(url)
            .header("Authorization", format!("Bearer {token}"))
            .header("X-Device-Id", device_id)
            .send()
            .await;
    }
    state.clear_local_session().await;
    Ok(())
}

#[tauri::command]
pub async fn yycode_chat_cancel(
    state: State<'_, Arc<YycodeState>>,
    request_id: String,
) -> Result<(), String> {
    if let Some(handle) = state.active_streams.lock().await.remove(&request_id) {
        handle.abort();
    }
    Ok(())
}

#[tauri::command]
pub async fn yycode_chat_stream(
    app: AppHandle,
    state: State<'_, Arc<YycodeState>>,
    request_id: String,
    payload: ChatStreamPayload,
) -> Result<(), String> {
    let state_clone = Arc::clone(&state);
    let app_clone = app.clone();
    let req_id_clone = request_id.clone();

    let join = tokio::spawn(async move {
        let result = run_chat_stream(&app_clone, &state_clone, &req_id_clone, payload).await;
        state_clone.active_streams.lock().await.remove(&req_id_clone);
        match result {
            Ok(()) => {
                let _ = app_clone.emit(
                    "yycode-stream",
                    StreamEvent {
                        request_id: req_id_clone,
                        kind: "done".to_string(),
                        text: None,
                        error: None,
                    },
                );
            }
            Err(err) => {
                let _ = app_clone.emit(
                    "yycode-stream",
                    StreamEvent {
                        request_id: req_id_clone,
                        kind: "error".to_string(),
                        text: None,
                        error: Some(err),
                    },
                );
            }
        }
        let _ = app_clone.emit("yycode-balance-refresh", ());
    });

    state
        .active_streams
        .lock()
        .await
        .insert(request_id, join.abort_handle());
    Ok(())
}

async fn run_chat_stream(
    app: &AppHandle,
    state: &YycodeState,
    request_id: &str,
    payload: ChatStreamPayload,
) -> Result<(), String> {
    let mut use_effort = payload
        .reasoning_effort
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty() && *s != "auto")
        .map(str::to_string);
    let mut refreshed = false;

    loop {
        let (token, device_id) = state.ensure_valid_access_token(refreshed).await?;
        let mut body = json!({
            "model": payload.model,
            "messages": payload.messages,
            "stream": true,
        });
        if let Some(ref eff) = use_effort {
            if let Some(obj) = body.as_object_mut() {
                obj.insert("reasoning_effort".to_string(), Value::String(eff.clone()));
            }
        }
        let url = format!("{}/v1/chat/completions", state.api_base_url);
        let resp = state
            .http_client
            .post(url)
            .header("Authorization", format!("Bearer {token}"))
            .header("X-Device-Id", &device_id)
            .header("Accept", "text/event-stream")
            .header("Accept-Encoding", "identity")
            .header("Cache-Control", "no-cache")
            .json(&body)
            .send()
            .await
            .map_err(|_| "连接 AI 服务失败，请检查网络后重试".to_string())?;

        let status = resp.status();
        if status == StatusCode::UNAUTHORIZED && !refreshed {
            refreshed = true;
            continue;
        }
        if !status.is_success() {
            let raw = resp.text().await.unwrap_or_default();
            if status == StatusCode::BAD_REQUEST && use_effort.is_some() {
                let lower = raw.to_lowercase();
                if lower.contains("reasoning") || lower.contains("effort") || lower.contains("unknown") {
                    use_effort = None;
                    continue;
                }
            }
            return Err(extract_api_error(status, &raw));
        }

        let content_type = resp
            .headers()
            .get(reqwest::header::CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .unwrap_or("")
            .to_lowercase();

        let mut splitter = ThinkTagSplitter::default();
        if content_type.contains("application/json") {
            let raw = resp.text().await.unwrap_or_default();
            let (text, reasoning, _) = parse_sse_data(&raw);
            emit_stream_chunk(app, request_id, &mut splitter, text, reasoning);
            let (rem_t, rem_r) = splitter.flush();
            if let Some(r) = rem_r {
                let _ = app.emit(
                    "yycode-stream",
                    StreamEvent {
                        request_id: request_id.to_string(),
                        kind: "reasoning".to_string(),
                        text: Some(r),
                        error: None,
                    },
                );
            }
            if let Some(t) = rem_t {
                let _ = app.emit(
                    "yycode-stream",
                    StreamEvent {
                        request_id: request_id.to_string(),
                        kind: "delta".to_string(),
                        text: Some(t),
                        error: None,
                    },
                );
            }
            return Ok(());
        }

        let mut stream = resp.bytes_stream();
        let mut buffer = String::new();
        let mut saw_done = false;

        while let Some(chunk_res) = stream.next().await {
            let chunk = chunk_res.map_err(|_| "流式接收中断，请重试".to_string())?;
            let chunk_str = String::from_utf8_lossy(&chunk);
            buffer.push_str(&chunk_str);

            while let Some(pos) = buffer.find('\n') {
                let line = buffer[..pos].trim_end_matches('\r').to_string();
                buffer.drain(..=pos);
                let trimmed = line.trim();
                if !trimmed.starts_with("data:") {
                    continue;
                }
                let data = trimmed.trim_start_matches("data:").trim();
                let (text, reasoning, is_done) = parse_sse_data(data);
                emit_stream_chunk(app, request_id, &mut splitter, text, reasoning);
                if is_done {
                    saw_done = true;
                    break;
                }
            }
            if saw_done {
                break;
            }
        }

        let tail = buffer.trim();
        if !saw_done && tail.starts_with("data:") {
            let data = tail.trim_start_matches("data:").trim();
            let (text, reasoning, _) = parse_sse_data(data);
            emit_stream_chunk(app, request_id, &mut splitter, text, reasoning);
        }
        let (rem_t, rem_r) = splitter.flush();
        if let Some(r) = rem_r {
            let _ = app.emit(
                "yycode-stream",
                StreamEvent {
                    request_id: request_id.to_string(),
                    kind: "reasoning".to_string(),
                    text: Some(r),
                    error: None,
                },
            );
        }
        if let Some(t) = rem_t {
            let _ = app.emit(
                "yycode-stream",
                StreamEvent {
                    request_id: request_id.to_string(),
                    kind: "delta".to_string(),
                    text: Some(t),
                    error: None,
                },
            );
        }
        return Ok(());
    }
}

#[tauri::command]
pub async fn yycode_generate_image(
    app: AppHandle,
    state: State<'_, Arc<YycodeState>>,
    payload: ImageGeneratePayload,
) -> Result<ImageGenerateResponse, String> {
    let prompt = payload.prompt.trim().to_string();
    if prompt.is_empty() {
        return Err("请输入画面描述".to_string());
    }

    let primary = if payload.reference_images.is_empty() {
        call_images_generations(&state, &payload.model, &prompt, &payload.size).await
    } else {
        call_images_edits(&state, &payload.model, &prompt, &payload.size, &payload.reference_images).await
    };

    let result = match primary {
        Ok(res) if !res.images.is_empty() => Ok(res),
        Ok(res) => match call_chat_image_fallback(&state, &payload.model, &prompt, &payload.reference_images).await {
            Ok(fb) if !fb.images.is_empty() => Ok(fb),
            _ => Ok(res),
        },
        Err((status, msg)) => {
            if is_hard_client_error(status) {
                Err(msg)
            } else {
                call_chat_image_fallback(&state, &payload.model, &prompt, &payload.reference_images)
                    .await
                    .map_err(|_| msg)
            }
        }
    };

    let _ = app.emit("yycode-balance-refresh", ());
    result
}

async fn call_images_generations(
    state: &YycodeState,
    model: &str,
    prompt: &str,
    size: &str,
) -> Result<ImageGenerateResponse, (StatusCode, String)> {
    for attempt in 0..2 {
        let (token, device_id) = state
            .ensure_valid_access_token(attempt == 1)
            .await
            .map_err(|e| (StatusCode::UNAUTHORIZED, e))?;
        let url = format!("{}/v1/images/generations", state.api_base_url);
        let resp = state
            .http_client
            .post(url)
            .header("Authorization", format!("Bearer {token}"))
            .header("X-Device-Id", &device_id)
            .json(&json!({
                "model": model,
                "prompt": prompt,
                "n": 1,
                "size": size,
            }))
            .send()
            .await
            .map_err(|_| (StatusCode::BAD_GATEWAY, "连接生图服务失败，请稍后重试".to_string()))?;

        let status = resp.status();
        if status == StatusCode::UNAUTHORIZED && attempt == 0 {
            continue;
        }
        let raw = resp.text().await.unwrap_or_default();
        if !status.is_success() {
            return Err((status, extract_api_error(status, &raw)));
        }
        return Ok(parse_images_response(&raw));
    }
    Err((StatusCode::UNAUTHORIZED, "登录已失效，请重新配对".to_string()))
}

async fn call_images_edits(
    state: &YycodeState,
    model: &str,
    prompt: &str,
    size: &str,
    refs: &[ReferenceImageInput],
) -> Result<ImageGenerateResponse, (StatusCode, String)> {
    for attempt in 0..2 {
        let (token, device_id) = state
            .ensure_valid_access_token(attempt == 1)
            .await
            .map_err(|e| (StatusCode::UNAUTHORIZED, e))?;
        let mut form = Form::new()
            .text("model", model.to_string())
            .text("prompt", prompt.to_string())
            .text("n", "1".to_string())
            .text("size", size.to_string());

        for (idx, img) in refs.iter().enumerate() {
            let (bytes, decoded_mime) = decode_data_url(&img.data_url)
                .map_err(|e| (StatusCode::BAD_REQUEST, e))?;
            let mime = if img.mime_type.trim().is_empty() {
                decoded_mime
            } else {
                img.mime_type.clone()
            };
            let ext = mime_to_ext(&mime);
            let filename = if img.name.trim().is_empty() {
                format!("image_{idx}.{ext}")
            } else {
                img.name.clone()
            };
            let part = Part::bytes(bytes)
                .file_name(filename)
                .mime_str(&mime)
                .map_err(|_| (StatusCode::BAD_REQUEST, "不支持的图片格式".to_string()))?;
            let field_name = if refs.len() > 1 { "image[]" } else { "image" };
            form = form.part(field_name, part);
        }

        let url = format!("{}/v1/images/edits", state.api_base_url);
        let resp = state
            .http_client
            .post(url)
            .header("Authorization", format!("Bearer {token}"))
            .header("X-Device-Id", &device_id)
            .multipart(form)
            .send()
            .await
            .map_err(|_| (StatusCode::BAD_GATEWAY, "连接改图服务失败，请稍后重试".to_string()))?;

        let status = resp.status();
        if status == StatusCode::UNAUTHORIZED && attempt == 0 {
            continue;
        }
        let raw = resp.text().await.unwrap_or_default();
        if !status.is_success() {
            return Err((status, extract_api_error(status, &raw)));
        }
        return Ok(parse_images_response(&raw));
    }
    Err((StatusCode::UNAUTHORIZED, "登录已失效，请重新配对".to_string()))
}

async fn call_chat_image_fallback(
    state: &YycodeState,
    model: &str,
    prompt: &str,
    refs: &[ReferenceImageInput],
) -> Result<ImageGenerateResponse, String> {
    let mut parts: Vec<Value> = vec![json!({ "type": "text", "text": prompt })];
    for img in refs {
        parts.push(json!({
            "type": "image_url",
            "image_url": { "url": img.data_url }
        }));
    }
    let content = if refs.is_empty() {
        Value::String(prompt.to_string())
    } else {
        Value::Array(parts)
    };

    for attempt in 0..2 {
        let (token, device_id) = state.ensure_valid_access_token(attempt == 1).await?;
        let url = format!("{}/v1/chat/completions", state.api_base_url);
        let resp = state
            .http_client
            .post(url)
            .header("Authorization", format!("Bearer {token}"))
            .header("X-Device-Id", &device_id)
            .json(&json!({
                "model": model,
                "messages": [{ "role": "user", "content": content }],
                "stream": false,
            }))
            .send()
            .await
            .map_err(|_| "连接生图服务失败".to_string())?;
        let status = resp.status();
        if status == StatusCode::UNAUTHORIZED && attempt == 0 {
            continue;
        }
        let raw = resp.text().await.unwrap_or_default();
        if !status.is_success() {
            return Err(extract_api_error(status, &raw));
        }
        let (text_opt, _, _) = parse_sse_data(&raw);
        let text = text_opt.unwrap_or_default();
        let images = extract_images_from_text(&text);
        if !images.is_empty() {
            return Ok(ImageGenerateResponse {
                images,
                text: None,
            });
        }
        return Ok(ImageGenerateResponse {
            images: vec![],
            text: if text.trim().is_empty() {
                None
            } else {
                Some(text)
            },
        });
    }
    Err("登录已失效，请重新配对".to_string())
}

fn parse_images_response(raw: &str) -> ImageGenerateResponse {
    let mut images = Vec::new();
    let mut revised_prompt: Option<String> = None;
    if let Ok(val) = serde_json::from_str::<Value>(raw) {
        if let Some(arr) = val.get("data").and_then(|v| v.as_array()) {
            for item in arr {
                if let Some(b64) = item.get("b64_json").and_then(|v| v.as_str()).filter(|s| !s.is_empty()) {
                    images.push(format!("data:image/png;base64,{b64}"));
                } else if let Some(u) = item.get("url").and_then(|v| v.as_str()).filter(|s| !s.is_empty()) {
                    images.push(u.to_string());
                }
                if revised_prompt.is_none() {
                    revised_prompt = item
                        .get("revised_prompt")
                        .and_then(|v| v.as_str())
                        .map(|s| s.trim().to_string())
                        .filter(|s| !s.is_empty());
                }
            }
        }
    }
    ImageGenerateResponse {
        images,
        text: revised_prompt,
    }
}

#[tauri::command]
pub async fn yycode_save_image(
    app: AppHandle,
    state: State<'_, Arc<YycodeState>>,
    source: String,
    default_name: Option<String>,
) -> Result<Option<String>, String> {
    let (bytes, ext) = if source.starts_with("data:") {
        let (b, mime) = decode_data_url(&source)?;
        (b, mime_to_ext(&mime).to_string())
    } else if source.starts_with("http://") || source.starts_with("https://") {
        let resp = state
            .http_client
            .get(&source)
            .send()
            .await
            .map_err(|_| "下载图片失败，请稍后重试".to_string())?;
        if !resp.status().is_success() {
            return Err("下载图片失败".to_string());
        }
        let mime = resp
            .headers()
            .get(reqwest::header::CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .unwrap_or("image/png")
            .to_string();
        let b = resp
            .bytes()
            .await
            .map_err(|_| "读取图片内容失败".to_string())?
            .to_vec();
        (b, mime_to_ext(&mime).to_string())
    } else {
        return Err("不支持的图片来源".to_string());
    };

    let suggested = default_name
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| format!("yycode-image.{ext}"));

    let app_for_dialog = app.clone();
    let ext_for_dialog = ext.clone();
    let picked = tokio::task::spawn_blocking(move || {
        app_for_dialog
            .dialog()
            .file()
            .set_file_name(&suggested)
            .add_filter("图片文件", &[ext_for_dialog.as_str(), "png", "jpg", "webp"])
            .blocking_save_file()
    })
    .await
    .map_err(|_| "打开保存对话框失败".to_string())?;

    let Some(file_path) = picked else {
        return Ok(None);
    };
    let path = file_path
        .into_path()
        .map_err(|_| "无效的保存路径".to_string())?;
    tokio::fs::write(&path, bytes)
        .await
        .map_err(|err| format!("保存文件失败：{err}"))?;
    Ok(Some(path.to_string_lossy().to_string()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn extract_api_error_prefers_message_and_scrubs_internal_terms() {
        let err = extract_api_error(
            StatusCode::BAD_REQUEST,
            r#"{"error":{"message":"可用积分不足，请前往会员中心充值"}}"#,
        );
        assert_eq!(err, "可用积分不足，请前往会员中心充值");

        let scrubbed = extract_api_error(
            StatusCode::BAD_GATEWAY,
            r#"{"error":{"message":"newapi channel 5 failed with sk-abc"}}"#,
        );
        assert_eq!(scrubbed, "服务暂时繁忙，请稍后重试");
    }

    #[test]
    fn parse_sse_data_handles_content_reasoning_and_done() {
        let (t, r, done) = parse_sse_data(
            r#"{"choices":[{"delta":{"reasoning_content":"先分析","content":"你好"}}]}"#,
        );
        assert_eq!(r.as_deref(), Some("先分析"));
        assert_eq!(t.as_deref(), Some("你好"));
        assert!(!done);

        let (t2, r2, done2) = parse_sse_data("[DONE]");
        assert!(t2.is_none());
        assert!(r2.is_none());
        assert!(done2);

        let (t3, r3, done3) = parse_sse_data(
            r#"{"choices":[{"delta":{"thinking":"claude思考","content":"正文"}}]}"#,
        );
        assert_eq!(r3.as_deref(), Some("claude思考"));
        assert_eq!(t3.as_deref(), Some("正文"));
        assert!(!done3);
    }

    #[test]
    fn think_tag_splitter_handles_split_chunks_and_utf8() {
        let mut s = ThinkTagSplitter::default();
        let (c1, r1) = s.push("前缀<thi");
        assert_eq!(c1.as_deref(), Some("前缀"));
        assert!(r1.is_none());

        let (c2, r2) = s.push("nk>思考内容</thi");
        assert!(c2.is_none());
        assert_eq!(r2.as_deref(), Some("思考内容"));

        let (c3, r3) = s.push("nk>正式回答");
        assert_eq!(c3.as_deref(), Some("正式回答"));
        assert!(r3.is_none());

        let (cf, rf) = s.flush();
        assert!(cf.is_none());
        assert!(rf.is_none());
    }

    #[test]
    fn extract_images_from_text_finds_markdown_and_data_urls() {
        let sample = "好的：\n![cat](https://example.com/a.png)\n还有 data:image/png;base64,iVBORw0KGgo=";
        let imgs = extract_images_from_text(sample);
        assert_eq!(
            imgs,
            vec![
                "https://example.com/a.png".to_string(),
                "data:image/png;base64,iVBORw0KGgo=".to_string(),
            ]
        );
    }
}
