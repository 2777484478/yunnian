import { http } from './client';
import { unwrapList } from './shape';

// ---------------------------------------------------------------------------
// 定时任务
//
// 它**不是第二套 CI/CD**：到点只是替用户"点一下按钮" —— 建一张普通的构建单
// 或部署单，后面的排队、失败通知、超时判定全部走现成链路。
//
// 所以这里所有接口都很轻：没有日志、没有进度，只有一个"建单结果"。
// 想看执行过程请点任务里的「上次构建 / 上次部署」跳到对应记录页。
// ---------------------------------------------------------------------------

/** 任务类型：build = 定时构建，deploy = 定时部署，inspect = 定时 AI 巡检。 */
export type ScheduleTaskType = 'build' | 'deploy' | 'inspect';

/** 定时部署发哪个版本。 */
export type ScheduleImageSource = 'fixed' | 'latest';

/**
 * 一个目标：对哪个项目做、用什么分支 / 版本。
 *
 * 一条任务可以有多个目标（批量），这是真实用法 ——
 * "部署发布的时候怎么可能只有 1 个服务"（用户原话 2026-10-29）。
 */
export interface ScheduleTarget {
  projectKey: string;
  /** build：平台自建构建的分支；Jenkins 项目里它是要传给 Jenkins 的值 */
  branch?: string;
  /** build + Jenkins：分支落到哪个参数名（如 git_branch） */
  branchParam?: string;
  /** deploy：指定版本号（Harbor 标签）；留空 = 每次执行时取 Harbor 最新 */
  imageTag?: string;
  /** deploy + fixed：平台构建记录 id */
  imageRecordId?: string;
}

export interface ScheduleTask {
  id: string;
  name: string;
  taskType: ScheduleTaskType;
  /** **完整**目标清单，至少 1 条 */
  targets: ScheduleTarget[];
  /** 第一个目标的 projectKey（后端镜像列，只用于兼容与筛选，别拿它当全部） */
  projectKey: string;
  /** 只有 deploy 任务有值 */
  envKey: string;
  /** 标准 5 字段 cron（分 时 日 月 周）；一次性任务为空串 */
  cron: string;
  /** 一次性任务的执行时间（RFC3339）；为空/undefined 表示周期任务 */
  runAt?: string | null;
  enabled: boolean;

  /** build：第一个目标的分支（镜像列） */
  branch: string;
  /** build：Jenkins 参数 / 平台构建参数 */
  buildParams?: Record<string, string>;

  /** deploy：兼容字段（旧版 fixed/latest）；新版按每个目标的 imageTag 判断：空=Harbor 最新，非空=指定版本 */
  imageSource: ScheduleImageSource | '';
  /** deploy：具体版本（平台 tag 或仓库标签） */
  imageTag: string;
  /** deploy：平台构建记录 id（fixed 且来自平台构建时有值） */
  imageRecordId: string;
  /** deploy：空 = 保持服务当前副本数 */
  replicas?: number | null;

  remark: string;

  /** 下次执行时间（RFC3339）。停用 / 表达式非法时为 null */
  nextRunAt?: string | null;
  lastRunAt?: string | null;
  /** success / partial / failed / skipped / missed / running */
  lastStatus: string;
  lastError: string;
  /** 累计错过次数（服务停机期间到点但没跑）。跑成功一次会归零 */
  missedCount: number;
  lastBuildId: string;
  lastDeployId: string;

  createdAt: string;
  updatedAt: string;
}

/** 新建 / 编辑入参。 */
export interface ScheduleInput {
  name: string;
  taskType: ScheduleTaskType;
  /** 目标清单（批量）。旧接口仍接受 projectKey 单目标写法，此处一律用 targets */
  targets: ScheduleTarget[];
  envKey?: string;
  /** 周期任务的 cron（一次性任务不传） */
  cron?: string;
  /** 一次性任务的执行时间（YYYY-MM-DD HH:mm:ss）；传了即一次性任务 */
  runAt?: string;
  enabled?: boolean;
  buildParams?: Record<string, string>;
  imageSource?: ScheduleImageSource;
  replicas?: number | null;
  remark?: string;
}

/** cron 预览结果：校验表达式 + 接下来 5 次执行时间。 */
export interface SchedulePreview {
  valid: boolean;
  error: string;
  next: string[];
}

export const scheduleApi = {
  list: async (q?: { taskType?: string; projectKey?: string }): Promise<ScheduleTask[]> =>
    unwrapList<ScheduleTask>(
      await http.get<ScheduleTask[]>('/schedules', {
        taskType: q?.taskType || undefined,
        projectKey: q?.projectKey || undefined,
      }),
    ),
  get: (id: string) => http.get<ScheduleTask>(`/schedules/${id}`),
  create: (body: ScheduleInput) => http.post<ScheduleTask>('/schedules', body),
  update: (id: string, body: ScheduleInput) => http.put<ScheduleTask>(`/schedules/${id}`, body),
  remove: (id: string) => http.del(`/schedules/${id}`),
  setEnabled: (id: string, enabled: boolean) =>
    http.post<ScheduleTask>(`/schedules/${id}/enabled`, { enabled }),
  /** 立即执行一次（调试用）。不会推进下次计划时间。 */
  runNow: (id: string) => http.post<ScheduleTask>(`/schedules/${id}/run`, {}),
  /** 校验 cron 并预览。纯计算，不落库。 */
  preview: (cron: string) => http.get<SchedulePreview>('/schedules/preview', { cron }),
};
