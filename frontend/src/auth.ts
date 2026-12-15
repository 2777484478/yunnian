import type { UserRole } from '@/types';
import { authApi, setUnauthorizedHandler, tokenStore } from '@/api';

// ---------------------------------------------------------------------------
// 前端会话门面
//
// 分层：本文件不直接调 fetch，一切经 src/api/auth.ts；它只负责
// 「把会话状态以**同步**方式暴露给路由守卫」——React 路由的守卫必须在首帧
// 就知道有没有登录，否则会先闪一下登录页再跳回来。
// 因此用户信息在 localStorage 里留一份缓存，令牌有效性最终仍由后端裁决
// （任一次请求返回 40100 且续期失败 → 清会话并广播回登录页）。
// ---------------------------------------------------------------------------

/** 会话用户。字段名与页面既有引用保持一致（roleName 等不能改名）。 */
export interface SessionUser {
  /** 头像 URL（`/uploads/avatars/xxx.png`）。空 = 没设过，用姓名首字兜底 */
  avatar?: string;
  phone?: string;
  email?: string;
  id: string;
  username: string;
  name: string;
  role: UserRole;
  roleName: string;
  /** 权限点，含通配形态（`deploy:*`、`*:read`…） */
  permissions: string[];
  loginAt: string;
}

/** 登录页仍需要展示一个可用的入口账号提示（一期为内网演示环境） */
export const DEMO_ACCOUNT = {
  username: 'ops',
  password: 'changeme',
  name: '运维示例',
  role: 'ops' as UserRole,
  roleName: '运维',
};

/** 读取登录态缓存。任何解析异常都按「未登录」处理，避免脏数据把路由卡死。 */
export const getSession = (): SessionUser | null => {
  const raw = tokenStore.getUser() as SessionUser | null;
  return raw && raw.username ? raw : null;
};

export const isLoggedIn = (): boolean => getSession() !== null;

/** 「记住我」勾选状态，用于回填表单 */
export const wasRemembered = (): boolean => tokenStore.getRemember();

/**
 * 登录。成功后写入令牌与用户缓存，返回会话用户。
 * 失败会抛 ApiError（40100 账号或密码错误 / 其他按 message 展示）。
 */
export const login = async (username: string, password: string, remember: boolean): Promise<SessionUser> => {
  const u = await authApi.login(username, password);
  const session: SessionUser = {
    id: u.id,
    username: u.username,
    name: u.name,
    // ⚠️ 头像/邮箱/手机必须带上：之前漏了这一步，头部 Avatar 的 src 一直是空，
    // 上传头像后「头像已更新」的提示出来了，右上角仍是首字兜底圆点（2026-12-15）。
    avatar: u.avatar ?? '',
    email: u.email ?? '',
    phone: u.phone ?? '',
    role: u.roleCode,
    roleName: u.roleName,
    permissions: u.permissions ?? [],
    loginAt: new Date().toISOString(),
  };
  tokenStore.setUser(session);
  tokenStore.setRemember(remember);
  return session;
};

/** 登出：吊销服务端会话并清本地。网络失败也会清本地，不把用户卡在登录态。 */
export const logout = async (): Promise<void> => {
  await authApi.logout();
};

/** 仅清本地（会话已失效时用） */
export const clearSession = (): void => tokenStore.clear();

/**
 * 用服务端数据刷新本地缓存。
 * 应用启动时调一次即可——若令牌已失效，这里会抛 40100，由调用方决定是否跳登录。
 */
export const refreshMe = async (): Promise<SessionUser | null> => {
  try {
    const u = await authApi.me();
    const session: SessionUser = {
      id: u.id,
      username: u.username,
      name: u.name,
      avatar: u.avatar ?? '',
      email: u.email ?? '',
      phone: u.phone ?? '',
      role: u.roleCode,
      roleName: u.roleName,
      permissions: u.permissions ?? [],
      loginAt: getSession()?.loginAt ?? new Date().toISOString(),
    };
    tokenStore.setUser(session);
    return session;
  } catch {
    clearSession();
    return null;
  }
};

// --------------------------------------------------------------------------- 权限判断

/**
 * 前端权限匹配——**必须与后端 auth.Match 语义完全一致**。
 *
 * 两边不一致的后果很具体：前端以为能点、后端返回 40300，用户看到的是
 * "按钮点下去报无权限"，而不是"按钮本来就是灰的"。
 * 后端实现见 internal/auth/auth.go 的 Match，改动时两边一起改。
 *
 * 支持形态：`*` / 精确 / `env:*` / `*:read` / `deploy:test,staging`
 */
export function matchPerm(perms: string[], want: string): boolean {
  const w = want.trim();
  if (!w) return true;
  for (const raw of perms) {
    const p = raw.trim();
    if (!p) continue;
    if (p === '*') return true;
    if (p === w) return true;
    // 模块级通配：env:* → 匹配 env:read / env:write
    if (p.endsWith(':*') && w.startsWith(p.slice(0, -1))) return true;
    // 后缀通配：*:read → 匹配 project:read / build:read
    if (p.startsWith('*:') && w.endsWith(p.slice(1))) return true;
    // 枚举：deploy:test,staging
    const i = p.indexOf(':');
    if (i > 0 && p.slice(i + 1).includes(',')) {
      const module = p.slice(0, i);
      if (p.slice(i + 1).split(',').some((item) => `${module}:${item.trim()}` === w)) return true;
    }
  }
  return false;
}

/** 当前用户是否拥有某权限点 */
export const hasPerm = (code: string): boolean => matchPerm(getSession()?.permissions ?? [], code);

/** 是否拥有任意一个权限点（与后端 RequirePerm 的"或"语义一致） */
export const hasAnyPerm = (...codes: string[]): boolean =>
  codes.length === 0 || codes.some((c) => hasPerm(c));

/**
 * 能否在某环境发起部署。
 * 后端：`POST /deployments` 路由只要求登录，真正的环境权限在 handler 里
 * `requireEnvPerm("deploy", envKey)`（internal/api/handler_guard.go）。
 */
export const canDeployOn = (envKey: string): boolean => hasPerm(`deploy:${envKey}`);

/**
 * 能否重启服务（滚动重建 Pod，不换镜像）。
 *
 * 与 `canDeployOn` **不是同一把锁**（2026-11-10 用户要求把重启独立出来）：
 * 后端 `POST /services/:id/restart` 路由上挂的是 `RequirePerm("deploy:restart")`，
 * 与环境无关；而部署看的是 `deploy:{env}`。于是"只能发测试区、不能重启"
 * 这种组合是配得出来的，前端判据必须与后端逐字一致。
 *
 * `deploy:*`（ops）会通配覆盖它；`deploy:test,staging`（dev）不会。
 */
export const canRestartService = (): boolean => hasPerm('deploy:restart');

/**
 * 环境详情「服务列表」的操作，按功能拆成独立权限点（用户 2026-11-10 拍板：
 * 环境可见范围下面再分功能勾选）。它们与版本发布里的同名操作共用同一批点，
 * 判据与后端路由逐字对应（router.go 的 /services 变更类）。
 */
export const canRedeployService = (): boolean => hasPerm('deploy:redeploy');

/** 能否设置服务参数（PUT /services/:id/params → deploy:params） */
export const canSetParams = (): boolean => hasPerm('deploy:params');

/** 能否取消纳管服务（DELETE /services/:id → deploy:offline） */
export const canOfflineService = (): boolean => hasPerm('deploy:offline');

/** 能否扩缩容服务（POST /services/:id/scale → deploy:scale） */
export const canScaleService = (): boolean => hasPerm('deploy:scale');

/**
 * 能否回滚服务（POST /rollbacks → rollback:execute）。
 *
 * 2026-11-10 起回滚不再叠加 deploy:{env}（后端 createRollback 里的 guardServiceEnv
 * 已去掉），否则「回滚」这个功能勾选还得多配一道部署权，两件事又缠在一起。
 * 所以这里只判 rollback:execute 一个点。
 */
export const canRollback = (): boolean => hasPerm('rollback:execute');

/**
 * 能否查看项目的 K8s 资源定义（Deployment / Service / ConfigMap）。
 *
 * ⚠️ 权限点叫 `k8s:view` 而不是 `k8s:read`：只读角色持的是 `*:read`，
 * 后缀通配会把一切以 `:read` 结尾的点判为满足，那样"普通用户不能看"就落不了地。
 */
export const canViewK8sResources = (): boolean => hasPerm('k8s:view');

/** 能否维护 K8s 资源定义（新增 / 导入 YAML / 编辑 / 删除）。 */
export const canManageK8sResources = (): boolean => hasPerm('k8s:manage');

/**
 * 能否在某环境发起回滚 —— 与 canRollback() 同义。
 *
 * 2026-11-10 起回滚只剩 rollback:execute 一把锁（后端 createRollback 已去掉
 * deploy:{env} 那道），所以这里直接转发 canRollback()，保留带 envKey 的签名
 * 是为了少改调用点。不要再按 envKey 加额外判断。
 */
export const canRollbackOn = (_envKey: string): boolean => canRollback();

// --------------------------------------------------------------------------- 会话失效广播
//
// 令牌彻底失效时（续期也失败），client 会回调这里。用 hash 跳转而不是
// react-router 的 navigate——本模块在 React 树之外，拿不到 navigate。
setUnauthorizedHandler(() => {
  clearSession();
  if (!window.location.hash.startsWith('#/login')) {
    window.location.hash = '#/login';
  }
});
