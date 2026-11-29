'use client';

export type RegistrationMode = 'invite_only' | 'approval' | 'open';

export interface UserProfile {
  id: number;
  username: string;
  email?: string;
  display_name: string;
  plant_product?: string;
  role: 'admin' | 'user';
  status: 'active' | 'pending' | 'disabled';
  allowed_plants?: string[] | null;
  daily_ai_count?: number;
  last_login_at?: string | null;
  created_at?: string;
}

export type AuthUser = UserProfile;

export interface ActiveDeviceSession {
  id: string;
  device_type: 'desktop' | 'mobile';
  device_label: string;
  created_at: string;
  last_seen_at: string;
  expires_at: string;
  is_current: boolean;
}

export interface AuthStatusResponse {
  authenticated: boolean;
  user: UserProfile | null;
  registration_mode: RegistrationMode;
  daily_ai_limit: number;
  has_server_gemini?: boolean;
  google_client_id?: string;
  local_dev_bypass?: boolean;
}

export interface AdminUserSummary extends UserProfile {
  email?: string;
  signup_source?: string;
  workspace_count: number;
  workspace_bytes: number;
  active_desktop_sessions?: number;
  active_mobile_sessions?: number;
}

export interface InviteCodeItem {
  code: string;
  memo: string;
  max_uses: number;
  used_count: number;
  expires_at: string | null;
  is_active: boolean;
  created_at: string;
  created_by_name?: string;
}

export type FeedbackCategory = 'bug' | 'calc' | 'feature' | 'ux';
export type FeedbackStatus = 'new' | 'in_progress' | 'done';

export interface BetaFeedbackItem {
  id: number;
  user_id: number | null;
  username: string;
  email: string;
  category: FeedbackCategory;
  page_path: string;
  device_type: string;
  lang: string;
  unit_preset: string;
  message: string;
  status: FeedbackStatus;
  admin_note: string;
  created_at: string;
}

const ACTIVE_UID_KEY = '__chemplant_active_uid__';
const REMEMBER_PREF_KEY = '__chemplant_remember_pref__';
const REMEMBER_MODE_KEY = '__chemplant_remember_mode__';
const TAB_ALIVE_SESSION_KEY = '__chemplant_tab_alive__';
const TRACKED_PREFIXES = [
  'chemplant-',
  'electro-pfd-',
  'chempro_sim_handoff_',
  'CHEMPRO_GEMINI_KEY',
  'chemeng_unit_prefs_',
  'chemeng_tag_standard_',
  'chemeng_lang_',
];

export function isTrackedWorkspaceKey(key: string): boolean {
  return TRACKED_PREFIXES.some(prefix => key.startsWith(prefix));
}

let syncInterceptorInstalled = false;
let suppressInterceptor = false;
let originalSetItem: ((key: string, value: string) => void) | null = null;
let originalRemoveItem: ((key: string) => void) | null = null;

const pendingWrites = new Map<string, string | null>();
const debounceTimers = new Map<string, number>();
let syncListener: ((state: 'idle' | 'saving' | 'saved' | 'error', errMsg?: string) => void) | null = null;

export function setWorkspaceSyncListener(
  cb: ((state: 'idle' | 'saving' | 'saved' | 'error', errMsg?: string) => void) | null
): void {
  syncListener = cb;
}

function getRawSetItem(): (key: string, value: string) => void {
  if (originalSetItem) return originalSetItem;
  return (k, v) => window.localStorage.setItem(k, v);
}

function getRawRemoveItem(): (key: string) => void {
  if (originalRemoveItem) return originalRemoveItem;
  return k => window.localStorage.removeItem(k);
}

export function purgeUserLocalStorageKeys(): void {
  if (typeof window === 'undefined') return;
  suppressInterceptor = true;
  try {
    const keys: string[] = [];
    for (let i = 0; i < window.localStorage.length; i++) {
      const k = window.localStorage.key(i);
      if (k && (isTrackedWorkspaceKey(k) || k === ACTIVE_UID_KEY)) {
        keys.push(k);
      }
    }
    const rm = getRawRemoveItem();
    for (const k of keys) {
      rm.call(window.localStorage, k);
    }
  } finally {
    suppressInterceptor = false;
  }
}

async function sendWorkspaceKeyUpdate(key: string, value: string | null, keepalive = false): Promise<void> {
  if (value === null) {
    const res = await fetch(`/api/workspaces/${encodeURIComponent(key)}`, {
      method: 'DELETE',
      credentials: 'include',
      keepalive,
    });
    if (!res.ok && res.status !== 404) {
      throw new Error(`HTTP ${res.status}`);
    }
    return;
  }
  const res = await fetch(`/api/workspaces/${encodeURIComponent(key)}`, {
    method: 'PUT',
    credentials: 'include',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ payload_json: value }),
    keepalive,
  });
  if (!res.ok) {
    throw new Error(`HTTP ${res.status}`);
  }
}

function scheduleKeySync(key: string, value: string | null): void {
  if (typeof window === 'undefined' || suppressInterceptor) return;
  if (!isTrackedWorkspaceKey(key)) return;
  // 너무 큰 일회성 키나 임시 핸드오프가 아니면 동기화
  pendingWrites.set(key, value);
  syncListener?.('saving');
  const existing = debounceTimers.get(key);
  if (existing) window.clearTimeout(existing);
  const timerId = window.setTimeout(async () => {
    debounceTimers.delete(key);
    const val = pendingWrites.get(key);
    if (val === undefined) return;
    pendingWrites.delete(key);
    try {
      await sendWorkspaceKeyUpdate(key, val);
      if (pendingWrites.size === 0 && debounceTimers.size === 0) {
        syncListener?.('saved');
      }
    } catch (err) {
      syncListener?.('error', err instanceof Error ? err.message : '동기화 오류');
    }
  }, 750);
  debounceTimers.set(key, timerId);
}

export async function flushPendingWorkspaceSyncs(keepalive = false): Promise<void> {
  if (typeof window === 'undefined') return;
  for (const [, timerId] of debounceTimers.entries()) {
    window.clearTimeout(timerId);
  }
  debounceTimers.clear();
  const entries = Array.from(pendingWrites.entries());
  pendingWrites.clear();
  if (entries.length === 0) return;
  syncListener?.('saving');
  try {
    await Promise.all(entries.map(([k, v]) => sendWorkspaceKeyUpdate(k, v, keepalive)));
    syncListener?.('saved');
  } catch (err) {
    syncListener?.('error', err instanceof Error ? err.message : '저장 동기화 오류');
  }
}

export function installStorageSyncInterceptor(): void {
  if (typeof window === 'undefined' || syncInterceptorInstalled) return;
  syncInterceptorInstalled = true;
  const proto = Object.getPrototypeOf(window.localStorage);
  originalSetItem = proto.setItem;
  originalRemoveItem = proto.removeItem;

  proto.setItem = function patchedSetItem(key: string, value: string) {
    originalSetItem!.call(this, key, value);
    if (this === window.localStorage && !suppressInterceptor) {
      scheduleKeySync(String(key), String(value));
    }
  };

  proto.removeItem = function patchedRemoveItem(key: string) {
    originalRemoveItem!.call(this, key);
    if (this === window.localStorage && !suppressInterceptor) {
      scheduleKeySync(String(key), null);
    }
  };

  window.addEventListener('beforeunload', () => {
    if (pendingWrites.size > 0) {
      void flushPendingWorkspaceSyncs(true);
    }
  });
}

export async function hydrateUserWorkspaceFromServer(userId: number): Promise<void> {
  if (typeof window === 'undefined') return;
  const res = await fetch('/api/workspaces', { credentials: 'include' });
  if (!res.ok) {
    throw new Error(`워크스페이스 불러오기 실패 (${res.status})`);
  }
  const data = (await res.json()) as {
    items?: Array<{ workspace_key: string; payload_json: string; updated_at: string }>;
  };
  const items = data.items ?? [];

  // 다른 사용자(또는 비로그인 잔여) 로컬 캐시가 섞이지 않도록 먼저 정리 후 서버 데이터 주입
  purgeUserLocalStorageKeys();
  suppressInterceptor = true;
  try {
    const rawSet = getRawSetItem();
    rawSet.call(window.localStorage, ACTIVE_UID_KEY, String(userId));
    for (const row of items) {
      if (row.workspace_key && typeof row.payload_json === 'string') {
        try {
          rawSet.call(window.localStorage, row.workspace_key, row.payload_json);
        } catch {
          // localStorage 용량 초과 방어
        }
      }
    }
  } finally {
    suppressInterceptor = false;
  }

  installStorageSyncInterceptor();
}

export async function saveAllLocalWorkspacesToServer(): Promise<number> {
  if (typeof window === 'undefined') return 0;
  await flushPendingWorkspaceSyncs();
  const batch: Array<{ workspace_key: string; payload_json: string }> = [];
  for (let i = 0; i < window.localStorage.length; i++) {
    const k = window.localStorage.key(i);
    if (!k || !isTrackedWorkspaceKey(k)) continue;
    const v = window.localStorage.getItem(k);
    if (typeof v === 'string') {
      batch.push({ workspace_key: k, payload_json: v });
    }
  }
  if (batch.length === 0) return 0;
  syncListener?.('saving');
  const res = await fetch('/api/workspaces/batch', {
    method: 'POST',
    credentials: 'include',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ items: batch }),
  });
  if (!res.ok) {
    syncListener?.('error', `HTTP ${res.status}`);
    throw new Error(`일괄 저장 실패 (${res.status})`);
  }
  syncListener?.('saved');
  return batch.length;
}

export async function fetchAuthStatus(): Promise<AuthStatusResponse> {
  try {
    const res = await fetch('/api/auth/status', {
      credentials: 'include',
      cache: 'no-store',
    });
    if (res.status === 404) {
      const isLocalNextDev =
        typeof window !== 'undefined' &&
        (window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1') &&
        window.location.port !== '8090';
      if (isLocalNextDev) {
        return {
          authenticated: true,
          local_dev_bypass: true,
          registration_mode: 'invite_only',
          daily_ai_limit: 20,
          user: {
            id: 0,
            username: 'local-dev',
            display_name: '로컬 개발자',
            role: 'admin',
            status: 'active',
            allowed_plants: null,
          },
        };
      }
      throw new Error('인증 API 서버 응답 없음');
    }
    if (!res.ok) {
      throw new Error(`인증 상태 확인 오류 (${res.status})`);
    }
    return (await res.json()) as AuthStatusResponse;
  } catch (err) {
    throw err instanceof Error ? err : new Error('인증 서버 연결 실패');
  }
}

export function getRememberMePreference(): boolean {
  if (typeof window === 'undefined') return true;
  try {
    return window.localStorage.getItem(REMEMBER_PREF_KEY) !== '0';
  } catch {
    return true;
  }
}

export function setRememberMePreference(rememberMe: boolean): void {
  if (typeof window === 'undefined') return;
  try {
    getRawSetItem().call(window.localStorage, REMEMBER_PREF_KEY, rememberMe ? '1' : '0');
  } catch {
    // ignore storage quota / privacy errors
  }
}

export function markClientSessionMode(rememberMe: boolean): void {
  if (typeof window === 'undefined') return;
  setRememberMePreference(rememberMe);
  try {
    getRawSetItem().call(
      window.localStorage,
      REMEMBER_MODE_KEY,
      rememberMe ? 'persistent' : 'ephemeral'
    );
    window.sessionStorage.setItem(TAB_ALIVE_SESSION_KEY, '1');
  } catch {
    // ignore
  }
}

export function isEphemeralSessionExpiredOnBoot(): boolean {
  if (typeof window === 'undefined') return false;
  try {
    const mode = window.localStorage.getItem(REMEMBER_MODE_KEY);
    if (mode !== 'ephemeral') return false;
    return window.sessionStorage.getItem(TAB_ALIVE_SESSION_KEY) !== '1';
  } catch {
    return false;
  }
}

export async function loginWithPassword(
  username: string,
  password: string,
  rememberMe = true
): Promise<{
  user: UserProfile;
  device_type?: 'desktop' | 'mobile';
  evicted_previous_device?: boolean;
}> {
  const res = await fetch('/api/auth/login', {
    method: 'POST',
    credentials: 'include',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, password, remember_me: rememberMe }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.detail || '아이디 또는 비밀번호가 올바르지 않습니다.');
  }
  markClientSessionMode(rememberMe);
  return data;
}

const SIGNUP_SOURCE_STORAGE_KEY = 'chemplant_signup_source_v1';
const AUTO_INVITE_STORAGE_KEY = 'chemplant_auto_invite_v1';

/**
 * Automatically captures first-touch traffic source (URL ?ref / ?utm_source / ?invite or document.referrer)
 * into localStorage so that even if a visitor browses as Guest before registering, their exact origin is preserved.
 */
export function captureAndGetSignupSource(): string {
  if (typeof window === 'undefined') return 'direct';
  try {
    const params = new URLSearchParams(window.location.search);
    const paramInvite = (params.get('invite') || params.get('code') || '').trim().toUpperCase();
    if (paramInvite) {
      window.localStorage.setItem(AUTO_INVITE_STORAGE_KEY, paramInvite);
    }

    const paramSrc = (
      params.get('utm_source') ||
      params.get('ref') ||
      params.get('src') ||
      params.get('source') ||
      ''
    ).trim().toLowerCase();

    if (paramSrc) {
      const normalized = paramSrc.slice(0, 48);
      window.localStorage.setItem(SIGNUP_SOURCE_STORAGE_KEY, normalized);
      return normalized;
    }

    if (paramInvite) {
      const fromInv = paramInvite.includes('REDDIT')
        ? 'reddit'
        : paramInvite.includes('HN')
          ? 'hackernews'
          : `invite:${paramInvite.toLowerCase()}`;
      window.localStorage.setItem(SIGNUP_SOURCE_STORAGE_KEY, fromInv);
      return fromInv;
    }

    const existing = (window.localStorage.getItem(SIGNUP_SOURCE_STORAGE_KEY) || '').trim();
    if (existing && existing !== 'direct') {
      return existing;
    }

    const rawRef = (document.referrer || '').trim();
    if (rawRef) {
      try {
        const host = new URL(rawRef).hostname.toLowerCase().replace(/^www\./, '');
        if (host && host !== window.location.hostname.toLowerCase().replace(/^www\./, '')) {
          let detected = host;
          if (host.includes('reddit.com') || host === 'redd.it') detected = 'reddit';
          else if (host.includes('ycombinator.com')) detected = 'hackernews';
          else if (host.includes('linkedin.com') || host === 'lnkd.in') detected = 'linkedin';
          else if (host.includes('google.')) detected = 'google';
          else if (host.includes('naver.')) detected = 'naver';
          else if (host.includes('youtube.') || host === 'youtu.be') detected = 'youtube';
          else if (host.includes('github.com')) detected = 'github';
          else if (host === 'x.com' || host.includes('twitter.com') || host === 't.co') detected = 'x_twitter';
          else if (host.includes('bing.com')) detected = 'bing';
          else if (host.includes('chatgpt.com') || host.includes('openai.com')) detected = 'chatgpt';
          else if (host.includes('perplexity.ai')) detected = 'perplexity';
          const clean = detected.slice(0, 60);
          window.localStorage.setItem(SIGNUP_SOURCE_STORAGE_KEY, clean);
          return clean;
        }
      } catch {
        // ignore invalid referrer URL
      }
    }

    if (!existing) {
      window.localStorage.setItem(SIGNUP_SOURCE_STORAGE_KEY, 'direct');
    }
    return existing || 'direct';
  } catch {
    return 'direct';
  }
}

export function getStoredAutoInviteCode(): string | undefined {
  if (typeof window === 'undefined') return undefined;
  try {
    const v = (window.localStorage.getItem(AUTO_INVITE_STORAGE_KEY) || '').trim().toUpperCase();
    return v || undefined;
  } catch {
    return undefined;
  }
}

export async function registerUserAccount(payload: {
  username?: string;
  email?: string;
  password: string;
  display_name?: string;
  plant_product?: string;
  invite_code?: string;
  signup_source?: string;
  remember_me?: boolean;
}): Promise<{
  status: 'active' | 'pending';
  message: string;
  user?: UserProfile;
  device_type?: 'desktop' | 'mobile';
  evicted_previous_device?: boolean;
}> {
  const res = await fetch('/api/auth/register', {
    method: 'POST',
    credentials: 'include',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.detail || '가입 요청에 실패했습니다.');
  }
  if (data.status === 'active') {
    markClientSessionMode(payload.remember_me ?? true);
  }
  return data;
}

export async function loginWithGoogle(
  credential: string,
  rememberMe = true,
  signupSource?: string
): Promise<{
  ok: boolean;
  is_new_user?: boolean;
  user?: UserProfile;
  device_type?: 'desktop' | 'mobile';
}> {
  const res = await fetch('/api/auth/google', {
    method: 'POST',
    credentials: 'include',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      credential,
      remember_me: rememberMe,
      signup_source: signupSource || '',
    }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.detail || 'Google 로그인에 실패했습니다.');
  }
  markClientSessionMode(rememberMe);
  return data;
}

export async function fetchMySessions(): Promise<ActiveDeviceSession[]> {
  const res = await fetch('/api/auth/sessions', {
    credentials: 'include',
    cache: 'no-store',
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.detail || '활성 기기 목록 조회 실패');
  }
  return Array.isArray(data.sessions) ? (data.sessions as ActiveDeviceSession[]) : [];
}

export async function revokeMySession(sessionId: string): Promise<void> {
  const res = await fetch(`/api/auth/sessions/${encodeURIComponent(sessionId)}`, {
    method: 'DELETE',
    credentials: 'include',
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.detail || '세션 해제 실패');
  }
}

export async function logoutAccount(): Promise<void> {
  try {
    await flushPendingWorkspaceSyncs(true);
  } catch {
    // ignore
  }
  try {
    await fetch('/api/auth/logout', { method: 'POST', credentials: 'include' });
  } catch {
    // ignore
  }
  purgeUserLocalStorageKeys();
  if (typeof window !== 'undefined') {
    try {
      getRawRemoveItem().call(window.localStorage, REMEMBER_MODE_KEY);
    } catch {
      // ignore
    }
    window.sessionStorage.clear();
  }
}

export async function changeMyPassword(currentPassword: string, newPassword: string): Promise<void> {
  const res = await fetch('/api/auth/change-password', {
    method: 'POST',
    credentials: 'include',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ current_password: currentPassword, new_password: newPassword }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.detail || '비밀번호 변경 실패');
}

export async function deleteMyAccount(password: string): Promise<void> {
  const res = await fetch('/api/auth/delete-account', {
    method: 'POST',
    credentials: 'include',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ password }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.detail || '회원 탈퇴 처리 실패');
}

// ── Admin API ──────────────────────────────────────────────────────────
export async function adminFetchOverview(): Promise<{
  registration_mode: RegistrationMode;
  daily_ai_limit: number;
  has_gemini_key: boolean;
  google_client_id?: string;
  users: AdminUserSummary[];
  invites: InviteCodeItem[];
}> {
  const res = await fetch('/api/admin/overview', { credentials: 'include', cache: 'no-store' });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.detail || '관리자 정보 조회 실패');
  return data;
}

export async function adminUpdateSettings(patch: {
  registration_mode?: RegistrationMode;
  daily_ai_limit?: number;
  gemini_api_key?: string;
  google_client_id?: string;
}): Promise<void> {
  const res = await fetch('/api/admin/settings', {
    method: 'PUT',
    credentials: 'include',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(patch),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.detail || '설정 변경 실패');
}

export async function adminCreateUser(payload: {
  username?: string;
  email?: string;
  display_name: string;
  password: string;
  role: 'admin' | 'user';
  allowed_plants?: string[] | null;
}): Promise<{ ok?: boolean; user_id?: number; user?: UserProfile }> {
  const res = await fetch('/api/admin/users', {
    method: 'POST',
    credentials: 'include',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.detail || '사용자 생성 실패');
  return data;
}

export async function adminRevokeUserSessions(
  userId: number
): Promise<{ ok: boolean; revoked_count: number }> {
  const res = await fetch(`/api/admin/users/${userId}/revoke-sessions`, {
    method: 'POST',
    credentials: 'include',
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.detail || '사용자 세션 강제 로그아웃 실패');
  return data;
}

export async function adminUpdateUser(
  userId: number,
  patch: {
    status?: 'active' | 'pending' | 'disabled';
    role?: 'admin' | 'user';
    new_password?: string;
    reset_workspace?: boolean;
    allowed_plants?: string[] | null;
  }
): Promise<void> {
  const res = await fetch(`/api/admin/users/${userId}`, {
    method: 'PATCH',
    credentials: 'include',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(patch),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.detail || '사용자 수정 실패');
}

export async function adminDeleteUser(userId: number): Promise<void> {
  const res = await fetch(`/api/admin/users/${userId}`, {
    method: 'DELETE',
    credentials: 'include',
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.detail || '사용자 삭제 실패');
}

export async function adminCreateInviteCode(payload: {
  code?: string;
  memo: string;
  max_uses: number;
  expires_days?: number | null;
}): Promise<{ code: string }> {
  const res = await fetch('/api/admin/invites', {
    method: 'POST',
    credentials: 'include',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.detail || '초대코드 생성 실패');
  return data;
}

export async function adminToggleInviteCode(code: string, isActive: boolean): Promise<void> {
  const res = await fetch(`/api/admin/invites/${encodeURIComponent(code)}`, {
    method: 'PATCH',
    credentials: 'include',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ is_active: isActive }),
  });
  if (!res.ok) throw new Error('초대코드 변경 실패');
}

// ── Beta Feedback API ──────────────────────────────────────────────────
export async function submitBetaFeedback(payload: {
  category: FeedbackCategory;
  message: string;
  page_path: string;
  lang: string;
  unit_preset: string;
  attachment_name?: string;
  attachment_base64?: string;
}): Promise<{ ok: boolean; id: number; attachment_saved?: string }> {
  const res = await fetch('/api/feedback', {
    method: 'POST',
    credentials: 'include',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.detail || '피드백 접수에 실패했습니다.');
  return data as { ok: boolean; id: number };
}

export async function adminListFeedback(): Promise<BetaFeedbackItem[]> {
  const res = await fetch('/api/admin/feedback', {
    credentials: 'include',
    cache: 'no-store',
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.detail || '피드백 목록 조회 실패');
  return Array.isArray(data.items) ? (data.items as BetaFeedbackItem[]) : [];
}

export async function adminUpdateFeedback(
  id: number,
  patch: { status?: FeedbackStatus; admin_note?: string }
): Promise<BetaFeedbackItem> {
  const res = await fetch(`/api/admin/feedback/${id}`, {
    method: 'PATCH',
    credentials: 'include',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(patch),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.detail || '피드백 상태 변경 실패');
  return data.item as BetaFeedbackItem;
}

// ── Privacy-Safe Interop & Missing-Component Gap Telemetry ──────────────
export type InteropGapSourceType =
  | 'bkp'
  | 'inp'
  | 'xlsx'
  | 'property_db_search'
  | 'component_search';

export async function reportInteropGaps(payload: {
  source_type: InteropGapSourceType;
  unmapped_components?: string[];
  unsupported_blocks?: string[];
  connection_warnings?: string[];
  missing_searches?: string[];
}): Promise<void> {
  if (typeof window === 'undefined') return;
  const clean = (arr?: string[]) =>
    (arr ?? []).map(s => (typeof s === 'string' ? s.trim() : '')).filter(Boolean);
  const unmapped_components = clean(payload.unmapped_components);
  const unsupported_blocks = clean(payload.unsupported_blocks);
  const connection_warnings = clean(payload.connection_warnings);
  const missing_searches = clean(payload.missing_searches);
  if (
    unmapped_components.length === 0 &&
    unsupported_blocks.length === 0 &&
    connection_warnings.length === 0 &&
    missing_searches.length === 0
  ) {
    return;
  }
  try {
    await fetch('/api/telemetry/interop-gaps', {
      method: 'POST',
      credentials: 'include',
      keepalive: true,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        source_type: payload.source_type,
        unmapped_components,
        unsupported_blocks,
        connection_warnings,
        missing_searches,
      }),
    });
  } catch {
    // Fire-and-forget telemetry: never throw
  }
}
