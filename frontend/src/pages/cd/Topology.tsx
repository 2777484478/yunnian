import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Alert,
  App as AntApp,
  AutoComplete,
  Button,
  Descriptions,
  Drawer,
  Empty,
  Form,
  Input,
  InputNumber,
  Modal,
  Progress,
  Segmented,
  Select,
  Space,
  Switch,
  Tag,
  Timeline,
  Tooltip,
  Typography,
} from 'antd';
import type { FormInstance } from 'antd';
import {
  AppstoreOutlined,
  ClusterOutlined,
  CloudServerOutlined,
  ExclamationCircleFilled,
  FileTextOutlined,
  GithubOutlined,
  HistoryOutlined,
  NodeIndexOutlined,
  ReloadOutlined,
  RocketOutlined,
  RollbackOutlined,
  SettingOutlined,
  SlidersOutlined,
  ThunderboltOutlined,
} from '@ant-design/icons';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { PageHeader, SectionCard } from '@/components/ui';
import DeployRiskBanner from '@/components/DeployRiskBanner';
import { LogPanel } from '@/components/LogPanel';
import BatchDeployWizard from '@/components/BatchDeployWizard';
import { STATE_STYLE, TopoNode } from '@/components/TopoNode';
import type { NodeState } from '@/components/TopoNode';
import {
  clusterBadgeOf,
  clusterKeyOf,
  gateOf,
  groupByStage,
  isOwnCluster,
  sortByStage,
  stageOf,
  versionViewOf,
} from '@/config/topology';
import { ApiError, clusterApi, deployApi, environmentApi, imageApi, projectApi, rollbackApi, serviceApi, topologyApi } from '@/api';
import type { DeployCreated } from '@/api';
import AutoRefreshButton from '@/components/AutoRefreshButton';
import ImageSourcePicker from '@/components/ImageSourcePicker';
import type { ImageChoice } from '@/components/ImageSourcePicker';
import { useApi } from '@/hooks/useApi';
import { useAutoRefresh, useAutoRefreshPref } from '@/hooks/useAutoRefresh';
import { useLogStream } from '@/hooks/useLogStream';
import { liveFallbackText, liveReplicaTotal, liveState, liveStatusWord } from '@/utils/live';
import type {
  DeployRecord,
  DeployVersion,
  Environment,
  EnvService,
  ImageRecord,
  K8sCluster,
  Project,
  ServiceStatus,
} from '@/types';

const { Text } = Typography;

// --------------------------------------------------------------------------- 类型

/** 某个项目在某个环境的运行态（未部署时是 EMPTY_RT） */
type Runtime = {
  tag: string;
  image: string;
  /** 期望副本数（`spec.replicas`）。表单预填"当前副本数"用的是它 —— 那是"想要几个"。 */
  replicas: number;
  /** 就绪数。 */
  ready: number;
  /**
   * **实例总数**（`status.replicas`，含正在崩溃、还没被回收的那些）。
   *
   * 圆圈上显示 `就绪/实例` 用的是它而不是 `replicas`：滚动卡住时集群里会多出一个
   * 反复崩溃的实例，只按期望显示就会写成 `1/1`，把"有一个实例在崩"抹掉 ——
   * 用户在自己的运维面板里看到的是 `1/2`。口径见 `utils/live.ts` 的 `liveReplicaTotal`。
   */
  total: number;
  status: ServiceStatus | 'undeployed' | 'unknown';
  progress: number;
};

type ActionType =
  | 'deploy'
  | 'redeploy'
  | 'rollback'
  | 'logs'
  | 'podlog'
  | 'scale'
  | 'params'
  | 'offline';

const EMPTY_RT: Runtime = {
  tag: '',
  image: '',
  replicas: 0,
  ready: 0,
  total: 0,
  status: 'undeployed',
  progress: 0,
};

/**
 * 圆圈要显示的值：**优先取集群实时状态**。
 *
 * 平台库里的 replicas / status / tag 是"平台期望"——纳管时按默认值写入，
 * 之后只有部署成功才更新，直接拿来显示就会出现"平台说 2/2、集群里只有 1/1"。
 *
 * 读不到集群时**不回退到库里的值**：那正是要消掉的假数据。
 * 改为 unknown，让圆圈如实说"状态未知"。
 */
const runtimeOf = (svc: EnvService | undefined, envLoaded = true): Runtime => {
  // 该环境的**服务清单本身**还没读到 —— 这是"不知道"，不是"没部署"。
  // 少了这一条，慢集群会让所有圆圈谎报「未部署」（2026-11-27）。
  if (!envLoaded) return { ...EMPTY_RT, status: 'unknown' };
  if (!svc) return EMPTY_RT;
  const live = svc.live;
  // ① 读到了：字段即事实
  if (live && live.available && live.exists) {
    return {
      tag: live.tag,
      image: live.image,
      replicas: live.replicas,
      ready: live.readyReplicas,
      // 圆圈上的 `就绪/实例` 用这个（见 Runtime.total 的说明）。
      total: liveReplicaTotal(live),
      // 状态词转换与「环境详情」表格共用同一个函数（@/utils/live），
      // 两处各写一套迟早会出现"圆圈说运行中、表格说异常"。
      status: liveStatusWord(live.status),
      progress: live.status === 'progressing' ? 60 : 0,
    };
  }
  // ② 确认集群里没有这个工作负载 —— 说"未部署"是准确的
  if (live && live.available && !live.exists) return EMPTY_RT;
  // ③ 没读到（未接入 / 权限 / 网络）—— 不能假装成"未部署"
  return { ...EMPTY_RT, status: 'unknown' };
};

/** 该节点是否算"已经部署过"（用于顶部统计与分组计数）。未知不算。 */
const isDeployed = (n: Runtime) => n.status !== 'undeployed' && n.status !== 'unknown';

/**
 * 部署单在「拓扑 · 部署记录」时间线里的三件套：圆点色 / 标签色 / 标签文案。
 *
 * 三个值必须**同时**认得出同一个状态词，所以集中在一处 —— 分开写迟早出现
 * "圆点说中断、标签说进行中"这种自相矛盾的界面。
 *
 * 原先这里只认 failed / success 两档，其余全走蓝色「进行中」的兜底分支，
 * 于是两类单子被说成了假话：
 *   - `interrupted`（平台重启打断，这条记录永远不会再动）→ 显示「进行中」；
 *   - `pending_approval`（根本还没开始跑，审批人可能明天才点）→ 显示「进行中」。
 * 后者不是偶发错误行：待审批是常态，也就是说这个时间线一直在把"没开始"说成"在跑"。
 */
const RECORD_STATUS: Record<string, { dot: string; tag: string; text: string }> = {
  pending_approval: { dot: 'gray', tag: 'gold', text: '待审批' },
  queued: { dot: 'blue', tag: 'default', text: '排队中' },
  progressing: { dot: 'blue', tag: 'processing', text: '部署中' },
  success: { dot: 'green', tag: 'success', text: '成功' },
  failed: { dot: 'red', tag: 'error', text: '失败' },
  rolled_back: { dot: 'purple', tag: 'purple', text: '已回滚' },
  canceled: { dot: 'gray', tag: 'default', text: '已取消' },
  interrupted: { dot: '#fa8c16', tag: 'orange', text: '已中断' },
};

/** 认不出的状态词**原样显示**，不兜底成"进行中"——兜底等于替后端猜一个状态。 */
const recordStatus = (s: string) => RECORD_STATUS[s] ?? { dot: 'blue', tag: 'default', text: s || '—' };

/**
 * 时间线上的耗时文案。
 *
 * ⚠️ 原来的写法是 `d.duration ? … : '进行中'`：只要 duration 为 0 就说"进行中"。
 * 中断单的耗时可能确实是 0（重启太快，还没来得及记录），于是一条**已经终结**的单子
 * 又被说成在跑。只有真正处于 live 状态才配得上"进行中"，其余一律如实写 `—`。
 */
const recordDurationText = (d: DeployRecord): string => {
  if (d.duration) return `${d.duration}s`;
  if (d.status === 'progressing' || d.status === 'queued') return '进行中';
  return '—';
};

/**
 * 表单里"当前副本数"的预填值。
 *
 * **读不到集群时不给数字**。早期一律 `n.replicas || 2`，而未知态的 replicas 恒为 0
 * → 表单预填 2。用户只是想换个版本，一点提交副本数就被从 5 悄悄改成 2
 * （后端按提交值执行，不会"保持原样"）。宁可留空要求用户确认，也不给编出来的默认值。
 */
const prefilledReplicas = (n: Runtime): number | undefined =>
  n.status === 'unknown' || n.status === 'undeployed' || !n.replicas ? undefined : n.replicas;

const runtimeState = (n: Runtime): NodeState => {
  // unknown 的判断必须在最前：它是"平台不知道"，与"未部署"（确认没有）不是一回事。
  if (n.status === 'unknown') return 'unknown';
  if (n.status === 'undeployed') return 'undeployed';
  if (n.status === 'deploying') return 'deploying';
  if (n.status === 'error' || n.status === 'stopped') return 'error';
  if (n.total && n.ready < n.total) return 'warning';
  return 'healthy';
};

const LEGEND: { state: NodeState; label: string }[] = [
  { state: 'healthy', label: '运行正常' },
  { state: 'deploying', label: '部署中' },
  { state: 'warning', label: '副本未就绪' },
  { state: 'error', label: '运行异常' },
  { state: 'undeployed', label: '未部署' },
  { state: 'unknown', label: '状态未知' },
];

/** 正在执行的一次编排（部署 / 重新部署 / 回滚），用于驱动圆圈动画与日志面板 */
interface Flow {
  envKey: string;
  /** SSE 地址 */
  url: string;
  /** 面板标题 */
  title: string;
  /** 目标版本（用于圆圈上立刻显示"要变成什么版本"） */
  tag: string;
  image: string;
  replicas: number;
  /** 成功后提示语 */
  doneText: string;
}

// --------------------------------------------------------------------------- 环境实际连的集群

// isOwnCluster 已提到 `@/config/topology`（环境列表 / 环境详情 / 发布拓扑三处共用）。

/** 把一组值收敛成"去重后的唯一值"，用于按组汇总时如实说明"有几个不同的值"。 */
const uniqOf = <T,>(list: readonly T[]): T[] => [...new Set(list)];

/** 环境实际连的**那一个**集群的展示信息，见 `envClusterView`。 */
interface EnvClusterView {
  /** 是否自带 kubeconfig */
  own: boolean;
  /** 平台注册表记录。**只有 own=false 时才可信** —— 见 `envClusterView` 的注释 */
  reg?: K8sCluster;
  /** K8s 版本（取不到为空串） */
  version: string;
  /** 节点数（取不到为 null） */
  nodes: number | null;
  /** 集群角标文案 */
  badge: string;
}

// --------------------------------------------------------------------------- 回滚目标版本

/**
 * 回滚目标版本选择器。
 *
 * **为什么必须单独成一个组件、并由调用方用 `key={serviceId}` 挂载**：
 * `useApi` 在依赖变化时刻意**不清空旧 `data`**（那是为"轮询静默刷新"设计的，
 * 见 `hooks/useApi.ts` 的注释）。常驻的 hook 实例于是会出现
 * 「`options` 是当前服务的、`value` 却是上一个服务的」，而下拉里还残留上一个服务的
 * option 节点 —— 最糟的不是难看，是那个 `value` 会被 `submitRollback` 原样发给后端。
 * 用 `key` 重挂载后，换服务＝全新实例：`data` 从 `null` 起步，预选只可能落在
 * **本服务的数据**上；`Select` 连同它的下拉 portal 一起重建，不残留旧节点。
 */
const RollbackTargetField: React.FC<{
  serviceId?: string;
  /** 平台库里的当前版本（后端判"回滚到当前版本是无操作"用的就是它，必须同口径） */
  currentImage: string;
  form: FormInstance;
  /**
   * 把"有没有可选目标"报给调用方，用来禁用「确认回滚」。
   *
   * 这个状态只有本组件知道（它才持有版本列表），而禁用的是 Modal 的 footer 按钮，
   * 所以必须往上提一格。**不能只看"表单里有没有值"**：无可选目标时预选会落到
   * "当前版本"上，表单照样有值、必填规则照样过，按钮也就照样能点 ——
   * 而后端 `CreateRollback` 在 `target.Image == svc.CurrentImage` 时必定拒
   * （`目标版本与当前版本相同，无需回滚`）。留着可点就是"能勾选但后端必然拒"。
   */
  onNoTargetChange?: (noTarget: boolean) => void;
}> = ({ serviceId, currentImage, form, onNoTargetChange }) => {
  const versionsApi = useApi(() => serviceApi.versions(serviceId!), [serviceId], {
    enabled: !!serviceId,
  });

  // 默认选第一个「与当前版本不同」的版本（回滚到当前版本是空操作）。
  // 本组件的 data 一定属于本服务，所以这里不需要再防串台，只需要防覆盖用户的选择。
  useEffect(() => {
    const list = versionsApi.data;
    if (!list) return;
    if (form.getFieldValue('image')) return;
    const first = list.find((v) => v.image !== currentImage) ?? list[0];
    if (first) form.setFieldsValue({ image: first.image });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [versionsApi.data]);

  const list: DeployVersion[] = versionsApi.data ?? [];
  /**
   * 该服务的部署记录**全是同一个 tag**（= 只部署过一个版本）。
   *
   * 这时的"选不中"是对的：后端默认回滚分支查的是 `image <> currentImage`，
   * 同样查不到、会返 `StateConflict("找不到可回滚的历史版本")`。
   * 但只给一列灰条，用户得到的信息是"坏了"，而不是"这个服务没有第二个版本"——
   * 所以要把话说出来（原先 9 条全灰却不解释，是这一处最大的问题）。
   */
  const noTarget = list.length > 0 && list.every((v) => v.image === currentImage);

  // 报给调用方（禁用「确认回滚」）。`onNoTargetChange` 在父级用 `useCallback` 固定，
  // 所以这个 effect 只在 noTarget 真的变化时跑，不会来回抖。
  useEffect(() => {
    onNoTargetChange?.(noTarget);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [noTarget]);

  return (
    <Form.Item
      name="image"
      label="目标版本"
      rules={[{ required: true, message: '请选择要回滚到的版本' }]}
      extra={noTarget ? '该服务只部署过这一个版本，没有可回退的历史目标。' : undefined}
    >
      <Select
        placeholder="从历史部署版本中选择"
        loading={versionsApi.loading}
        notFoundContent={
          versionsApi.loading ? '加载中…' : noTarget ? '没有可回退的历史版本' : '该服务没有历史版本可回滚'
        }
        options={list.map((h, i) => ({
          value: h.image,
          disabled: h.image === currentImage,
          label: `${h.tag}  ·  ${(h.deployedAt || '').slice(5, 16)}  ·  ${h.operator || '—'}${
            h.image === currentImage ? '（当前版本）' : h.status === 'failed' ? '（上次失败）' : i === 0 ? '（最近一次）' : ''
          }`,
        }))}
      />
    </Form.Item>
  );
};

// --------------------------------------------------------------------------- 页面

/** 上次在发布拓扑里选过的项目（key）。命名与 `yn.autorefresh.*` 保持一致。 */
const TOPO_PROJECT_KEY = 'yn.topo.project';

/** 读上次选过的项目。存储不可用（隐私模式）时返回空串，由调用方兜底。 */
function readLastProject(): string {
  try {
    return localStorage.getItem(TOPO_PROJECT_KEY) ?? '';
  } catch {
    return '';
  }
}

const Topology: React.FC = () => {
  const { message } = AntApp.useApp();
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();

  /**
   * 把后端的拒绝理由如实展示给用户。
   *
   * 与 EnvironmentDetail 同因：client.ts 抛 ApiError 但自己不弹提示，不 catch
   * 就是一个未处理的 rejection —— 圆圈菜单点了没反应、也不说为什么。
   * 而这些接口的拒绝理由很具体（HPA 接管 / 正在部署中 / 集群里没有这个工作负载 /
   * 该项目在本环境尚未纳管），丢掉就等于让用户反复试同一个必然失败的操作。
   */
  const fail = (e: unknown, fallback: string) =>
    message.error(e instanceof ApiError ? e.message : fallback);

  const [projectKey, setProjectKey] = useState<string>('');
  const [activeEnv, setActiveEnv] = useState<string | null>(null);
  const [action, setAction] = useState<{ type: ActionType; envKey: string } | null>(null);
  /**
   * 回滚弹窗里"没有任何可回退的历史目标"（该服务只部署过一个 tag）。
   *
   * 由 `RollbackTargetField` 上报（只有它持有版本列表），用来把「确认回滚」置灰 ——
   * 否则表单里有"当前版本"这个值、必填也过，按钮能点，而后端必定拒。
   */
  const [rollbackNoTarget, setRollbackNoTarget] = useState(false);
  const onRollbackNoTargetChange = useCallback((v: boolean) => setRollbackNoTarget(v), []);
  const [batchOpen, setBatchOpen] = useState(false);
  const [flowOpen, setFlowOpen] = useState(false);
  const [flow, setFlow] = useState<Flow | null>(null);
  const canvasRef = useRef<HTMLDivElement>(null);
  const [scrollHint, setScrollHint] = useState({ left: false, right: false });

  const [deployForm] = Form.useForm();
  const [rollbackForm] = Form.useForm();
  const [scaleForm] = Form.useForm();
  const [syncing, setSyncing] = useState(false);

  // ------------------------------------------------------------------ 取数
  const projectsApi = useApi(() => projectApi.list({ pageSize: 200 }), []);
  const projects: Project[] = useMemo(() => projectsApi.data?.list ?? [], [projectsApi.data]);

  // 默认选中第一个项目（而不是硬编码某个 key —— 真实数据里那个 key 不一定存在）
  /**
   * 选中的项目要**记得住**。
   *
   * 原先每次进这一页（或刷新）都弹回 `projects[0]` —— 发布完回来想看刚才那个服务，
   * 又被甩到默认项目上，得再选一次。项目是这一页的**主语**，丢了主语等于丢了上下文。
   *
   * 三个来源，优先级从高到低：
   *   1. URL 的 `?project=`：可分享、可刷新、从别处跳进来能带上下文；
   *   2. 上次选过的（localStorage）：日常"发完回来看一眼"走这条；
   *   3. 第一个项目：兜底，且**必须校验 key 仍然存在**（项目可能刚被删）。
   */
  /** 把 URL 里的 `?project=` 对齐到 `key`（replace，不堆历史 —— 翻项目不该让"返回"按好几次）。 */
  const syncUrlProject = (key: string) => {
    if ((searchParams.get('project') ?? '') === key) return;
    const next = new URLSearchParams(searchParams);
    if (key) next.set('project', key);
    else next.delete('project');
    setSearchParams(next, { replace: true });
  };

  const pickProject = (key: string) => {
    setProjectKey(key);
    try {
      localStorage.setItem(TOPO_PROJECT_KEY, key);
    } catch {
      // 隐私模式 / 存储被禁：记不住就不记，不影响这一页能用
    }
    syncUrlProject(key);
  };

  /**
   * 决定"现在该看哪个项目"，并把 URL 对齐过去。
   *
   * ⚠️ 必须监听 `urlProject`：HashRouter 下**只改 hash 不会重新挂载组件**，
   * 如果只在"没选过"时才读 URL，那么"已经在拓扑页、又点了一个带 ?project= 的链接"
   * 就会被静默忽略（实测：地址栏换了参数，选中的项目原地不动）。
   */
  const urlProject = searchParams.get('project') ?? '';
  useEffect(() => {
    if (!projects.length) return;
    const known = (k: string) => !!k && projects.some((p) => p.key === k);
    const next = known(urlProject)
      ? urlProject
      : known(projectKey)
        ? projectKey // 已经选好了，URL 只是没跟上
        : known(readLastProject())
          ? readLastProject()
          : projects[0].key;
    if (next !== projectKey) {
      pickProject(next);
      return;
    }
    // 走到这里说明选中的就是它，但 URL 里可能是个失效/不存在的 key —— 顺手纠正，
    // 否则地址栏会一直显示一个平台根本不认识的项目（分享出去就是坏链接）。
    if (urlProject !== next) syncUrlProject(next);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projects, urlProject, projectKey]);

  // 发布拓扑按「可部署环境」取圈：后端 visibility=deploy 按 deploy:<env> 过滤。
  // 这样勾了哪些可部署环境、拓扑就展示哪些圈；没勾的环境不展示、也找不到发布入口。
  const envsApi = useApi(() => environmentApi.list({ pageSize: 100, visibility: 'deploy' }), []);
  const envList = useMemo(() => sortByStage(envsApi.data?.list ?? []), [envsApi.data]);

  // 已接入的集群。**集群信息不再由前端编造** —— 原先拓扑上的云厂商/区域/可用区
  // 是 config/topology.ts 里写死的三条，而 kubeconfig 根本给不出这些字段。
  // 现在只显示平台真正读得到的：标识 / K8s 版本 / 节点数 / 连通状态；
  // 环境里填的集群标识对不上任何已接入集群时，如实标"未接入"，而不是编一个厂商名。
  const clustersApi = useApi(() => clusterApi.list(), []);
  const clusterByKey = useMemo(() => {
    const m = new Map<string, K8sCluster>();
    (clustersApi.data ?? []).forEach((c) => m.set(clusterKeyOf(c.key), c));
    return m;
  }, [clustersApi.data]);

  /**
   * 环境 → **它实际连的那个集群**的信息。
   *
   * 原先这里只有 `clusterOfEnv(env.cluster)`：拿环境里填的**字符串标识**去平台集群注册表
   * 匹配一条记录，然后把那条记录的 K8s 版本 / 节点数 / 连通状态当成这个环境的集群。
   * 对环境**自带 kubeconfig** 的形态，这个前提是错的 —— 后端 `clusterRefOf` 在这种情况下
   * **绕过平台集群表**、直接用环境自己那份凭据（那句注释的原话：
   * 「自带凭据的环境会被拿平台集群的凭据去读——拿到的是另一个集群的数据，而且看不出错」）。
   * 也就是说 `env.cluster` 此时只是个**名字标签**，注册表里同名的记录是**另一个集群**。
   *
   * 实测（2026-10-09）：环境 `test-152` 自带凭据、实际集群 v1.23.10，拓扑却显示注册表里
   * `cluster-local` 的 v1.22.12 —— 环境管理页显示的 v1.23.10 才是对的（那是后端
   * `SyncEnvironment` 从**它自己那份凭据**指向的集群读回来写进 `environment.cluster_version`
   * 的）。版本号只是最显眼的一处：同一份错数据还被用来显示节点数、命名空间数与
   * 「已接入 / 未接入」角标 —— **对象整个是错的**。
   *
   * 所以：自带凭据时**只认环境自己的同步结果**，一个字段都不向注册表借；
   * 引用平台集群时照旧用注册表（那才是有凭据、真探过的那一条）。
   */
  const envClusterView = (env: Environment): EnvClusterView => {
    if (isOwnCluster(env)) {
      // `lastSyncAt` 为空 = 从来没同步过这个环境，集群值不是"没有"而是"还没问过"。
      // 与 `SyncEnvironment` 一起写入的 `cluster_version` / `node_count` 是同一批数据，
      // 所以拿它当"读过这个集群没有"的判据。读到之前一律显示"—"，不拿 0 充数。
      const synced = !!env.lastSyncAt;
      return {
        own: true,
        version: synced ? env.clusterVersion || '' : '',
        nodes: synced && typeof env.nodes === 'number' ? env.nodes : null,
        // 角标**不能**沿用「已接入 / 未接入」：那问的是"这个集群在平台注册表里吗"，
        // 而自带凭据的环境压根不走平台集群接入 —— 回答这个问题本身就是答错了对象。
        badge: '自带凭据',
      };
    }
    const reg = clusterByKey.get(clusterKeyOf(env.cluster));
    return {
      own: false,
      reg,
      version: reg?.k8sVersion ?? '',
      nodes: typeof reg?.nodes === 'number' ? reg.nodes : null,
      badge: clusterRegistryKnown ? clusterBadgeOf(reg?.status) : '未知',
    };
  };

  /**
   * 集群注册表到底读到没有 —— 只区分「读到了（可能是空表）」与「没读到」。
   *
   * 为什么必须区分：`未接入` 是一句**断言**（"这些集群确实没在平台里注册"），
   * 但把 `GET /clusters` 请求失败与"注册表为空"混为一谈时，这句断言是没有依据的
   * —— 我们只是没读到，不是读到了空。
   *
   * 这一个区别现在尤其要紧：/clusters 尚未实现，**整页环境全部处于"没读到"的状态**，
   * 若不区分，用户看到的 5 个"未接入"会被理解成"这 5 个集群真的没接入"，
   * 与事实（集群接入功能还没有后端）相反。
   */
  const clusterRegistryKnown = !clustersApi.error;

  /** 集群角标：读不到注册表时不冒充结论，显示中性值 */
  const badgeOf = (cluster?: K8sCluster): string =>
    clusterRegistryKnown ? clusterBadgeOf(cluster?.status) : '未知';

  // 本页**不再有"新建环境"的入口**（用户 2026-09-29 定）：环境的唯一写入口是
  // 「CD 环境部署 › 环境管理」，拓扑只负责"看"。原先这里各自维护一套建环境表单，
  // 字段很快就与那边漂移了（这里多出发布阶段/链路序号/独立 kubeconfig，那边则多出
  // 纳管项目/环境变量），同一个实体两套口径必然对不上。
  //

  // 每个环境下的服务实例。拓扑要同时看"所有环境 × 当前项目"，
  // 所以需要跨环境的服务清单；环境数量是个位数，逐个取比让后端加聚合接口更直接。
  const envKeys = useMemo(() => envList.map((e) => e.key).sort().join(','), [envList]);
  /**
   * 每个环境的服务清单**各自加载、各自落 state**。
   *
   * 为什么不一个 useApi 拉全部（原来那样）：
   * `Promise.all(keys.map(...))` 要等**最慢的那个**，期间 `svcMap` 全空，
   * 5 个圆圈全部落进 `runtimeOf(undefined)` → 显示「未部署」。
   * 而"未部署"是一句**断言**（这个环境确实没纳管这个项目），数据没到就说
   * 这句话是错的 —— 2026-11-27 用户看到的就是整页「已覆盖 0/5」。
   *
   * 现在：快的环境 0.3 秒就把自己的圆圈点亮，挂掉的那个单独显示「状态未知」。
   */
  const [svcByEnv, setSvcByEnv] = useState<Record<string, EnvService[]>>({});
  const [loadedEnvs, setLoadedEnvs] = useState<Set<string>>(new Set());
  const [svcLoading, setSvcLoading] = useState(false);
  const [svcUpdatedAt, setSvcUpdatedAt] = useState<number | null>(null);
  const [svcSilentErr, setSvcSilentErr] = useState<string | null>(null);
  const svcPendingRef = useRef(false);
  const [svcTick, setSvcTick] = useState(0);

  const reloadServices = useCallback(
    (silent: boolean) => {
      const keys = envKeys ? envKeys.split(',') : [];
      if (!keys.length || svcPendingRef.current) return;
      svcPendingRef.current = true;
      if (!silent) setSvcLoading(true);
      let done = 0;
      let firstErr = '';
      for (const k of keys) {
        void (async () => {
          try {
            const list = await environmentApi.services(k);
            setSvcByEnv((prev) => ({ ...prev, [k]: list }));
            // **只有读成功**才记进 loadedEnvs：读失败的环境绝不能算"已加载"，
            // 否则它的每个圆圈都会从"状态未知"退回"未部署"——又变成谎报。
            setLoadedEnvs((prev) => new Set(prev).add(k));
          } catch (e) {
            if (!firstErr) firstErr = e instanceof Error ? e.message : '读取失败';
          } finally {
            done += 1;
            if (done === keys.length) {
              svcPendingRef.current = false;
              setSvcLoading(false);
              setSvcUpdatedAt(Date.now());
              setSvcSilentErr(firstErr || null);
            }
          }
        })();
      }
    },
    [envKeys],
  );

  useEffect(() => {
    // 换项目/环境时先清空：否则会短暂显示上一个项目的服务清单
    setSvcByEnv({});
    setLoadedEnvs(new Set());
    reloadServices(false);
    // reloadServices 依赖 envKeys，放进来会因函数标识变化重复触发
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [envKeys, svcTick]);

  const allServices: EnvService[] = useMemo(
    () => Object.values(svcByEnv).flat(),
    [svcByEnv],
  );

  /**
   * 某个环境的服务清单读到了没有。
   *
   * 必须**按环境**判：用一个全局 known 的话，一个集群超时会把另外四个环境的
   * 部署入口一起灰掉（"未纳管"也是一句断言，不能拿别人的失败去说它）。
   */
  const envServicesKnown = (envKey: string) => loadedEnvs.has(envKey);

  /** envKey → projectKey → 服务实例 */
  const svcMap = useMemo(() => {
    const m: Record<string, Record<string, EnvService>> = {};
    for (const s of allServices) {
      if (!m[s.envKey]) m[s.envKey] = {};
      m[s.envKey][s.projectKey] = s;
    }
    return m;
  }, [allServices]);

  const imagesApi = useApi(() => imageApi.list({ projectKey, pageSize: 50 }), [projectKey], {
    enabled: !!projectKey,
  });
  const images: ImageRecord[] = useMemo(() => imagesApi.data?.list ?? [], [imagesApi.data]);
  const latest = images[0];

  const project = useMemo(() => projects.find((p) => p.key === projectKey), [projects, projectKey]);

  const refreshAll = () => {
    projectsApi.refresh();
    envsApi.refresh();
    setSvcTick((t) => t + 1);
    imagesApi.refresh();
  };

  /**
   * 自动刷新（默认每 5 秒）。
   *
   * 圆圈上的每个数字都来自**别处**：副本数与就绪数由 K8s 收敛、镜像 tag 由部署
   * 执行器推、集群角标由连通性探测更新。页面自己不会变 —— 不自动刷新，用户看到
   * 的就是一张"进来那一刻"的照片，得手动刷新才知道某个环境的实例是被拉起还是崩了。
   *
   * 走 refreshSilent 而不是 refresh：每 5 秒闪一次加载遮罩比不刷新更难受；后台那一拍
   * 失败也不会把整页打成错误态（否则一次网络抖动 = 拓扑消失），只在刷新控件里留一句原因。
   *
   * projectsApi **不参与轮询**：项目清单是纳管时写入的，不是运行态，几小时不变一次；
   * 每 5 秒拉 200 条去重渲染项目下拉，纯属白烧。用户改完项目从这里跳走再回来即可。
   *
   * 页面切到后台会暂停、切回来立刻补一次（见 useAutoRefresh）。
   */
  // scope='cd'：与「环境详情」共用一个键，但不共用 CI 项目列表那个全局键
  const [autoRefreshMs, setAutoRefreshMs] = useAutoRefreshPref(5000, 'cd');
  useAutoRefresh({
    enabled: autoRefreshMs !== null,
    intervalMs: autoRefreshMs ?? 5000,
    onTick: () => {
      envsApi.refreshSilent();
      // 拓扑是全环境的服务清单（N 个环境 = N 个请求），所以这里也更不该按 3 秒打
      reloadServices(true);
      clustersApi.refreshSilent();
      imagesApi.refreshSilent();
    },
    // 任一请求还在飞就跳过这一拍，避免慢后端下滚出一串在飞请求
    isBusy: () =>
      envsApi.pendingRef.current ||
      svcPendingRef.current ||
      clustersApi.pendingRef.current ||
      imagesApi.pendingRef.current,
  });

  // ------------------------------------------------------------------ 编排流
  // 一次只允许一个编排在跑（同项目多环境并发发布不做：圆圈动画与日志面板都是单实例）。
  const stream = useLogStream(flow?.url ?? null, { enabled: !!flow });

  useEffect(() => {
    if (!flow || !stream.ended) return;
    const f = flow;
    setFlow(null);
    refreshAll();
    if (stream.endReason === 'finished') {
      message.success(f.doneText);
    } else {
      message.warning(`执行未成功（${stream.endReason}），请在部署记录中查看详情`);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [stream.ended]);

  /** 节点运行态：集群实时状态（读不到则为未知） + 正在进行的编排覆盖 */
  const nodeOf = (envKey: string): Runtime => {
    const svc = svcMap[envKey]?.[projectKey];
    const base = runtimeOf(svc, loadedEnvs.has(envKey));

    if (flow && flow.envKey === envKey && !stream.ended) {
      const p = stream.status?.progress ?? 0;
      return {
        tag: flow.tag || base.tag,
        image: flow.image || base.image,
        replicas: flow.replicas || base.replicas,
        ready: Math.floor(((flow.replicas || base.replicas) * p) / 100),
        // 部署中：按用户提交的期望数展示（此时集群里还没有那批新实例）。
        total: flow.replicas || base.total,
        status: 'deploying',
        progress: p,
      };
    }
    return base;
  };

  /** 该项目在某环境下的集群实时状态（未纳管、或接口未回时为空）。 */
  const liveOfEnv = (envKey: string) => svcMap[envKey]?.[projectKey]?.live ?? null;

  // ------------------------------------------------------------------ 画布滚动提示
  const syncScrollHint = () => {
    const el = canvasRef.current;
    if (!el) return;
    const left = el.scrollLeft > 4;
    const right = el.scrollLeft + el.clientWidth < el.scrollWidth - 4;
    setScrollHint((prev) => (prev.left === left && prev.right === right ? prev : { left, right }));
  };

  useEffect(() => {
    syncScrollHint();
    const onResize = () => syncScrollHint();
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [envList.length, projectKey, allServices.length]);

  const stats = useMemo(() => {
    const list = envList.map((e) => nodeOf(e.key));
    const deployed = list.filter(isDeployed).length;
    const bad = list.filter((n) => ['error', 'stopped'].includes(String(n.status))).length;
    const busy = list.filter((n) => n.status === 'deploying').length;
    return { deployed, bad, busy, total: envList.length };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [envList, svcMap, projectKey, flow, stream.status, stream.ended]);

  // ------------------------------------------------------------------ 操作入口
  const actionEnv = action ? envList.find((e) => e.key === action.envKey) : undefined;
  const actionSvc = action ? svcMap[action.envKey]?.[projectKey] : undefined;
  const actionRt = action ? nodeOf(action.envKey) : EMPTY_RT;
  // 抽屉里展示资源规格时同样只认集群实时值：同一次预览里"镜像"取自集群、
  // "资源"取自平台库，两处口径不一致必然对不上（改了规格没重新部署时最明显）。
  const actionLive = actionSvc ? liveState(actionSvc) : null;
  const actionResFallback = actionSvc ? liveFallbackText(actionSvc) : '—';

  const openAction = (type: ActionType, envKey: string) => {
    setActiveEnv(null);
    const n = nodeOf(envKey);
    if (type === 'deploy') {
      deployForm.setFieldsValue({
        imageChoice: undefined,
        replicas: prefilledReplicas(n),
        note: '',
      });
    }
    if (type === 'rollback') {
      rollbackForm.setFieldsValue({ image: undefined, reason: '' });
    }
    if (type === 'scale') {
      scaleForm.setFieldsValue({ replicas: prefilledReplicas(n), reason: '' });
    }
    setAction({ type, envKey });
  };

  const closeAction = () => setAction(null);

  // 当前动作对应的服务实例 id（多数变更接口要它）
  const actionSvcId = actionSvc?.id;

  // ---------------------------------------------------------------- 变更类接口
  const startFlow = (f: Flow) => {
    setFlow(f);
    setFlowOpen(true);
  };

  const submitDeploy = async () => {
    const v = await deployForm.validateFields();
    if (!actionEnv) return;
    // 后端 `CreateDeployment` 第一步就是 `serviceByEnvProject(env.ID, proj.ID)`，
    // 查不到直接 `NotFoundf("该环境尚未纳管此项目：请先在环境详情里关联该项目")`，
    // **全链路没有任何"部署时自动建实例"的分支**（旧注释这么写过，是假的，已改）。
    // 所以"没纳管也能发"不成立：菜单那一侧必须同样置灰，见 renderNode 的 gate()。
    const choice = v.imageChoice as ImageChoice | undefined;
    if (!choice) {
      message.warning('请选择要部署的镜像');
      return;
    }
    // 「平台构建」与「仓库标签」二选一：只把选中那条来源发出去。
    // 两个都发会被后端 checkImageSource 拒掉。
    const imagePart =
      choice.source === 'platform'
        ? { imageSource: 'platform' as const, imageRecordId: choice.imageRecordId }
        : { imageSource: 'registry' as const, registryTag: choice.registryTag };
    let created: DeployCreated;
    try {
      created = await deployApi.create({
        envKey: actionEnv.key,
        projectKey,
        ...imagePart,
        replicas: Number(v.replicas),
        strategy: 'RollingUpdate',
        remark: v.note,
        idempotencyKey: `topo-${actionEnv.key}-${projectKey}-${choice.source}-${choice.tag}-${Date.now()}`,
      });
    } catch (e) {
      // 建单这一步最可能被拒：该环境尚未纳管此项目 / 已有进行中部署单 / 仓库里没有这个镜像。
      // 后端是唯一裁决者，它的原话必须原样送到用户眼前，且不能关掉弹窗把参数丢掉。
      fail(e, '发起部署失败');
      return;
    }
    closeAction();
    startFlow({
      envKey: actionEnv.key,
      url: deployApi.stream(created.id),
      title: `部署 ${projectKey} → ${actionEnv.name}`,
      tag: choice.tag,
      image: choice.image,
      replicas: Number(v.replicas),
      doneText: `${project?.name ?? projectKey} 已发布到${actionEnv.name}（${choice.tag}）`,
    });
  };

  const submitRedeploy = async () => {
    if (!actionEnv || !actionSvcId) return;
    let created: DeployCreated;
    try {
      created = await topologyApi.redeploy(actionSvcId);
    } catch (e) {
      fail(e, '发起重新部署失败');
      return;
    }
    closeAction();
    startFlow({
      envKey: actionEnv.key,
      url: deployApi.stream(created.id),
      title: `重新部署 ${projectKey} → ${actionEnv.name}`,
      tag: actionRt.tag,
      image: actionRt.image,
      replicas: actionRt.replicas,
      doneText: `${actionEnv.name} 已按当前版本完成滚动重启`,
    });
  };

  const submitRollback = async () => {
    const v = await rollbackForm.validateFields();
    if (!actionEnv || !actionSvcId) return;
    let rb: Awaited<ReturnType<typeof topologyApi.createRollback>>;
    try {
      rb = await topologyApi.createRollback({
        serviceId: actionSvcId,
        toImage: v.image,
        reason: v.reason,
        triggerType: 'manual',
      });
    } catch (e) {
      fail(e, '发起回滚失败');
      return;
    }
    closeAction();
    startFlow({
      envKey: actionEnv.key,
      url: rollbackApi.stream(rb.id),
      title: `回滚 ${projectKey} → ${actionEnv.name}`,
      tag: String(v.image).split(':').pop() ?? '',
      image: v.image,
      replicas: actionRt.replicas || 1,
      doneText: `${actionEnv.name} 已回滚至 ${String(v.image).split(':').pop()}`,
    });
  };

  const submitScale = async () => {
    const v = await scaleForm.validateFields();
    if (!actionEnv || !actionSvcId) return;
    try {
      await topologyApi.scale(actionSvcId, Number(v.replicas), v.reason || undefined);
    } catch (e) {
      fail(e, '调整副本数失败');
      return; // 菜单与弹窗都留着，改一下就能重试
    }
    closeAction();
    message.success(`${actionEnv.name} 副本数已调整为 ${v.replicas}`);
    refreshAll();
  };

  const submitOffline = async () => {
    if (!actionEnv || !actionSvcId) return;
    try {
      await topologyApi.remove(actionSvcId);
    } catch (e) {
      fail(e, '取消纳管失败');
      return;
    }
    closeAction();
    message.success(
      `${project?.name ?? projectKey} 已从${actionEnv.name}取消纳管（集群里的服务未受影响）`,
    );
    refreshAll();
  };

  const syncAllClusters = async () => {
    if (!envList.length) return;
    setSyncing(true);
    const failed: string[] = [];
    for (const e of envList) {
      try {
        await environmentApi.sync(e.key);
      } catch {
        failed.push(e.name);
      }
    }
    setSyncing(false);
    refreshAll();
    if (failed.length) message.warning(`${failed.join('、')} 同步失败`);
    else message.success(`已同步 ${envList.length} 个环境的实时状态`);
  };

  // ---------------------------------------------------------------- 抽屉数据（按需）
  // 这三份数据只在对应抽屉打开时才请求，避免拓扑首屏打一堆无关接口。
  const timelineApi = useApi(
    () => deployApi.list({ envKey: action!.envKey, projectKey, pageSize: 8 }),
    [action?.envKey, projectKey],
    { enabled: action?.type === 'logs' && !!projectKey },
  );

  // 回滚目标版本的取数**不在这一层**：它必须随 `serviceId` 重新挂载，
  // 否则 `useApi` 不清旧 data 的特性会让上一个项目的版本串进来。
  // 见 `RollbackTargetField`（挂在回滚 Modal 里，带 `key`）。

  const paramHistApi = useApi(() => serviceApi.paramHistory(actionSvc!.id), [actionSvc?.id], {
    enabled: action?.type === 'params' && !!actionSvc,
  });

  const podsApi = useApi(() => serviceApi.pods(actionSvc!.id), [actionSvc?.id], {
    enabled: action?.type === 'podlog' && !!actionSvc,
  });
  const [podName, setPodName] = useState('');
  useEffect(() => {
    const list = podsApi.data ?? [];
    if (action?.type === 'podlog' && !podName && list.length) setPodName(list[0].name);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [podsApi.data, action]);

  const podLogUrl =
    action?.type === 'podlog' && actionSvc && podName ? serviceApi.podLogStream(actionSvc.id, podName, 500) : null;
  const [logPaused, setLogPaused] = useState(false);
  const podLogs = useLogStream(podLogUrl, { enabled: !!podLogUrl, paused: logPaused });
  // 换 Pod（URL 变化）时回到"追踪中"：新开的日志窗不该继承上次的暂停状态。
  useEffect(() => {
    setLogPaused(false);
  }, [podLogUrl]);

  // 回滚目标版本的**预选**也随组件走（见 RollbackTargetField）：
  // 留在这里就会用"上一个项目的旧 data"先在 `action?.type` 变化时跑一次，
  // 把错的值写进表单，而真数据回来时又被 `getFieldValue('image')` 的守卫挡掉。

  // ------------------------------------------------------------------ 节点渲染
  const renderNode = (env: Environment, index: number) => {
    const n = nodeOf(env.key);
    const st = runtimeState(n);
    const vv = versionViewOf(n.tag);
    // 这个环境**实际连的**集群（自带凭据时不是注册表里那条同名记录），见 envClusterView。
    const cv = envClusterView(env);
    const stage = stageOf(env);
    const undeployed = st === 'undeployed';
    const disabledItem = 'yn-topo-menu__item yn-topo-menu__item--disabled';
    const item = 'yn-topo-menu__item';
    /**
     * 该项目在**本环境**是否已纳管（= service_instances 里有行）。
     *
     * 必须单独判一次：`gate()` 原先只看权限，于是"没纳管"的项目照样点得动「部署新版」，
     * 一路填完表单 → 提交 → 才吃后端 404「该环境尚未纳管此项目」。
     * 这正是"能勾选 ≠ 后端受理"那类假承诺，而且它恰好挡在用户建完环境的下一步上。
     */
    const linked = !!svcMap[env.key]?.[projectKey];

    // ⚠️ 拓扑这里**不判任何功能权限**（用户 2026-11-10 拍板）：
    // 这个环境的圈能画出来，就说明它在「发布拓扑可见范围」（deploy:{env}）里，
    // 圈里的一切操作就都该可用 —— 权限只决定"哪些环境有圈"，不决定"圈里哪几项能点"。
    // 这里只判**状态**：集群读不到 / 项目未纳管 / 该环境未部署。
    //
    // 后端对应的是 /topology/... 那组接口（只认 deploy:{env}），与环境详情
    // /services/:id/xxx（认功能点）是两条路径，互不影响。
    const clusterOpsBlocked = st === 'unknown';
    const gate = (t: ActionType) => {
      if (clusterOpsBlocked && t !== 'logs' && t !== 'params') return disabledItem;
      if (t === 'deploy' && envServicesKnown(env.key) && !linked) return disabledItem;
      if (undeployed && t !== 'deploy') return disabledItem;
      return item;
    };

    /** 菜单项右侧那句小字：说明为什么可点 / 为什么灰。 */
    const kbd = (text: string) => (clusterOpsBlocked ? '状态未知' : text);

    const menu = (
      <div className="yn-topo-menu">
        <div className="yn-topo-menu__head">
          <div className="yn-topo-menu__title">
            <span className="yn-topo-node__dot" style={{ background: STATE_STYLE[st].solid }} />
            {env.name}
            <Tag
              style={{ marginLeft: 'auto', marginInlineEnd: 0 }}
              color={
                st === 'healthy'
                  ? 'success'
                  : st === 'error'
                    ? 'error'
                    : st === 'deploying'
                      ? 'processing'
                      : st === 'warning'
                        ? 'warning'
                        : 'default'
              }
            >
              {STATE_STYLE[st].label}
            </Tag>
          </div>
          <div className="yn-topo-menu__sub">
            {clusterKeyOf(env.cluster)} · ns/{env.namespace}
            {cv.own
              ? // 自带凭据：值来自环境自己的同步结果（不是注册表里同名集群的探测值），
                // 所以必须**标明凭据来源** —— 否则用户会问"为什么这里的版本与
                // 「系统管理 › 集群接入」里那条同名记录不一样"。
                `${cv.version ? ` · ${cv.version}` : ''}${
                  cv.nodes !== null ? ` · ${cv.nodes} 节点` : ''
                } · 自带凭据`
              : cv.reg
                ? `${cv.reg.k8sVersion ? ` · ${cv.reg.k8sVersion}` : ''}${
                    cv.reg.nodes !== null ? ` · ${cv.reg.nodes} 节点` : ''
                  }`
                : clusterRegistryKnown
                  ? ' · 该集群尚未接入平台'
                  : ' · 集群列表读取失败，未能确认接入状态'}
          </div>
          <div className="yn-topo-menu__sub">
            {st === 'unknown' ? '读取不到集群状态，无法确认当前镜像版本' : n.image || '尚未部署任何镜像版本'}
          </div>
          {/* 状态未知必须给出原因：只说"未知"等于把用户丢在死路口，
              而这些原因（未接入 / 凭据无权 / 网络不通）指向完全不同的排查方向。 */}
          {st === 'unknown' ? (
            <div className="yn-topo-menu__sub" style={{ color: '#ff6a00' }}>
              {liveOfEnv(env.key)?.message || '读取不到集群状态'}
            </div>
          ) : null}
          {/* 置灰必须给出路，而且是**能点的**出路：只说"未纳管"不说去哪儿纳，
              等于把用户丢在死路口。?link=1 让详情页直接弹开纳管弹窗。 */}
          {envServicesKnown(env.key) && !linked ? (
            <div
              className="yn-topo-menu__sub"
              style={{ color: '#ff6a00', cursor: 'pointer' }}
              onClick={() => navigate(`/cd/environments/${env.key}?link=1`)}
            >
              该项目尚未纳管到本环境 —— 点此去纳管后即可发布
            </div>
          ) : null}
        </div>

        <div
          className={gate('deploy') === item ? `${item} ${item}--primary` : disabledItem}
          onClick={gate('deploy') === item ? () => openAction('deploy', env.key) : undefined}
        >
          <span className="yn-topo-menu__icon">
            <RocketOutlined />
          </span>
          部署新版
          <span className="yn-topo-menu__kbd">
            {kbd(envServicesKnown(env.key) && !linked ? '未纳管' : '主操作')}
          </span>
        </div>
        <div className={gate('redeploy')} onClick={gate('redeploy') === item ? () => openAction('redeploy', env.key) : undefined}>
          <span className="yn-topo-menu__icon">
            <ReloadOutlined />
          </span>
          重新部署
          <span className="yn-topo-menu__kbd">{kbd('当前版本')}</span>
        </div>
        <div className={gate('rollback')} onClick={gate('rollback') === item ? () => openAction('rollback', env.key) : undefined}>
          <span className="yn-topo-menu__icon">
            <RollbackOutlined />
          </span>
          回滚到历史版本
        </div>
        <div className="yn-topo-menu__sep" />
        <div className={gate('logs')} onClick={gate('logs') === item ? () => openAction('logs', env.key) : undefined}>
          <span className="yn-topo-menu__icon">
            <HistoryOutlined />
          </span>
          检视 Log 历程
        </div>
        <div className={gate('podlog')} onClick={gate('podlog') === item ? () => openAction('podlog', env.key) : undefined}>
          <span className="yn-topo-menu__icon">
            <FileTextOutlined />
          </span>
          查看 Pod 日志
        </div>
        <div className="yn-topo-menu__sep" />
        <div className={gate('scale')} onClick={gate('scale') === item ? () => openAction('scale', env.key) : undefined}>
          <span className="yn-topo-menu__icon">
            <SlidersOutlined />
          </span>
          设定副本数
        </div>
        <div className={gate('params')} onClick={gate('params') === item ? () => openAction('params', env.key) : undefined}>
          <span className="yn-topo-menu__icon">
            <SettingOutlined />
          </span>
          预览参数
        </div>
        <div className="yn-topo-menu__sep" />
        <div
          className={gate('offline') === item ? `${item} ${item}--danger` : disabledItem}
          onClick={gate('offline') === item ? () => openAction('offline', env.key) : undefined}
        >
          <span className="yn-topo-menu__icon">
            <CloudServerOutlined />
          </span>
          取消纳管
        </div>
      </div>
    );

    return (
      <TopoNode
        key={env.key}
        clusterLabel={clusterKeyOf(env.cluster)}
        clusterBadge={cv.badge}
        envName={env.name}
        stageLabel={stage.stage}
        version={vv.version}
        buildNo={vv.build}
        ready={n.ready}
        total={n.total}
        state={st}
        progress={n.progress}
        index={index}
        entering={false}
        active={activeEnv === env.key}
        onActiveChange={(open) => setActiveEnv(open ? env.key : null)}
        menu={menu}
        waving={wave.active === env.key}
      />
    );
  };

  /**
   * 按发布阶段（stageOrder）把环境分组：**一个阶段 = 一列**。
   *
   * 之前是所有环境被一条链串起来（每个节点前插一个箭头），于是 stageOrder 相同的
   * 两个环境看起来也成了"先发 A、再发 B"。但相同 stageOrder 表达的是**同一阶段的两个
   * 环境、彼此并列**（比如阿里云预生产 + gcp 预生产），不该有箭头、也不该有先后。
   *
   * 现在它们在同一列里**上下堆叠**；列与列之间才横向连接。
   *
   * 前提：envs 已按 stage 排序（`sortByStage`），同序号的必然相邻 —— 所以这里
   * 只比较"相邻两项"即可，不需要 Map 聚合（Map 还会打乱同序号内部的相对顺序）。
   *
   * 收口到 `config/topology.ts` 的 `groupByStage`：批量发布的"对比环境"要用同一份
   * 行序对齐，两处不能各自理解"同一阶段"。
   */
  const groupByStageOrder = (envs: Environment[]): Environment[][] => groupByStage(envs);

  /**
   * 场景尺寸与行位。
   *
   * 这一套数值直接取自 release-topology 原型（1240 宽、首行 y=304、行距 314）。
   * 原型是**固定画布 + 整体缩放**的插画式布局，不是流式排版 ——
   * 上一版我按 flex 排，节点挤成一团，完全不是那个空间感。
   */
  const ROW_Y0 = 304;
  const ROW_GAP = 314;

  /**
   * 场景宽度**随列数增长**，而不是写死 1240。
   *
   * 写死的话环境一多（比如 8 个 → 4 列），列间距被均分到 300 出头，
   * 而卡片本身就有 232 宽 —— 直接压在一起，页面就变形了。
   * 现在列间距固定 420（卡片 232 + 两侧各 94 的呼吸空间），
   * 列多了场景变宽、整体缩放比变小，比例不变。
   */
  const colCount = useMemo(() => {
    if (!envList.length) return 1;
    const orders = new Set<number>();
    envList.forEach((e) => orders.add(stageOf(e).order));
    return Math.max(1, orders.size);
  }, [envList]);
  /**
   * 列间距固定 360（卡片 232 + 两侧各 64 呼吸），场景宽度按列数算：
   *
   *   1 列 → 376      2 列 → 736      3 列 → 1096
   *
   * ⚠️ 这里**不能**写 `max(1240, ...)`。之前有那个下限，只看到 2 个阶段
   * （比如权限受限、只有 3 个环境的账号）时，场景仍是 1240 宽，
   * 间距被摊成 (1240-376)/1 = 864px —— 两列一个贴最左、一个贴最右，
   * 中间空出一大片（2026-12-08 用户用 chenchaoe 账号看到的就是这个）。
   * 列少就该窄，靠下面 fit() 的居中补齐左右留白。
   */
  const COL_GAP = 360;
  const SCENE_W = colCount <= 1 ? 376 : 376 + (colCount - 1) * COL_GAP;

  /**
   * 场景整体缩放。
   */
  /**
   * 视差：网格与节点反向位移，制造"隔着一层玻璃看场景"的纵深。
   *
   * 绑在场景的 onMouseMove 上而不是 window —— 场景是**条件渲染**的，
   * 用 effect 去绑 window 时 ref 往往还是 null（首屏走 loading 分支），
   * 事件永远挂不上，表现为"代码在、效果没有"。合成事件不受这个时序影响。
   */
  /**
   * 发布波次（装饰动画）。
   *
   * 原型每 ~9 秒演一遍：节点依次点亮 1s → 光球沿连线飞 1.15s → 全灭 → 停 2.4s。
   * 这里**只做视觉**，不写任何库、不碰任何状态 —— 它不解说"正在部署"，
   * 只是让链路看起来是活的。真部署进度仍然由 SSE 驱动的 progress 表达。
   */
  const [wave, setWave] = useState<{ active: string | null; seq: number }>({
    active: null,
    seq: 0,
  });
  /** 光球的两个 SVG 元素（由 rAF 直接改属性，不走 React 状态） */
  const waveHaloRef = useRef<SVGCircleElement>(null);
  const waveCoreRef = useRef<SVGCircleElement>(null);
  /**
   * 每列（发布阶段）**第一个**环境 —— 波次按这个顺序点亮。
   *
   * ⚠️ 必须和 renderChain 里连线用的 `groups[i][0]` 是同一个口径。
   * 之前这里用 Map 另算了一遍，结果连线连的是上排（aliyun），
   * 波次却点亮了下排（gcp）—— 光球从上排飞过、点亮的却是下面那个节点。
   */
  const waveSeq = useMemo(
    // 直接复用渲染用的同一份分组（`groupByStage`），取每列第一个。
    // 之前这里自己用 Map 重算了一遍，两套顺序不一致 ——
    // 连线连的是上排（aliyun），波次却点亮下排（gcp），光球和亮点完全错位。
    () => groupByStage(envList).map((g) => g[0]?.key).filter(Boolean),
    [envList],
  );
  const waveSeqKey = waveSeq.join(',');

  useEffect(() => {
    if (!waveSeqKey) return;
    let cancelled = false;
    const seq = waveSeqKey.split(',');
    const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
    /** 原型 travel()：一段 1.15s，rAF 线性推进（匀速），两端淡出 */
    const FLY_MS = 1150;

    const travel = (linkIdx: number) =>
      new Promise<void>((resolve) => {
        const path = document.querySelector<SVGPathElement>(
          `.yn-topo__links-layer path[data-link-path="${linkIdx}"]`,
        );
        const halo = waveHaloRef.current;
        const core = waveCoreRef.current;
        if (!path || !halo || !core) return resolve();
        const len = path.getTotalLength();
        const t0 = performance.now();

        const step = (now: number) => {
          // 线性 p：匀速。这里**不要**改缓动，原型就是 (now-t0)/ms
          const p = Math.min(1, (now - t0) / FLY_MS);
          const pt = path.getPointAtLength(len * p);
          const a = Math.sin(Math.PI * p) * 0.95; // 两端淡出
          halo.setAttribute('cx', String(pt.x));
          halo.setAttribute('cy', String(pt.y));
          halo.setAttribute('opacity', (a * 0.9).toFixed(2));
          core.setAttribute('cx', String(pt.x));
          core.setAttribute('cy', String(pt.y));
          core.setAttribute('opacity', a.toFixed(2));
          if (p < 1) {
            // eslint-disable-next-line @typescript-eslint/no-use-before-define
            raf = requestAnimationFrame(step);
          } else {
            halo.setAttribute('opacity', '0');
            core.setAttribute('opacity', '0');
            resolve();
          }
        };
        let raf = requestAnimationFrame(step);
      });

    (async () => {
      await sleep(1200);
      while (!cancelled) {
        for (let i = 0; i < seq.length; i++) {
          if (cancelled) return;
          // 点亮 → 停 1s → 飞下一段（原型顺序就是"先亮再飞"）
          setWave((w) => ({ active: seq[i], seq: w.seq + 1 }));
          await sleep(1000);
          if (cancelled) return;
          if (i < seq.length - 1) await travel(i);
        }
        if (cancelled) return;
        await sleep(1500);
        if (cancelled) return;
        setWave((w) => ({ active: null, seq: w.seq + 1 }));
        await sleep(2400);
      }
    })();

    return () => {
      cancelled = true;
      waveHaloRef.current?.setAttribute('opacity', '0');
      waveCoreRef.current?.setAttribute('opacity', '0');
      setWave((w) => ({ active: null, seq: w.seq + 1 }));
    };
  }, [waveSeqKey]);

  /**
   * 连线上的常驻流动光点。
   *
   * 原型是 3 颗白点沿同一条曲线匀速漂移，2.4s 一圈、相位各错 1/3，
   * 到两端时透明度和半径同时收敛 —— 所以看着是"光珠从 A 滚到 B"而不是硬切。
   * 用 rAF 直接改 SVG 属性，不走 React 状态（每帧 setState 会拖垮整页）。
   */
  useEffect(() => {
    const svg = document.querySelector<SVGSVGElement>('.yn-topo__links-layer');
    if (!svg) return;
    const paths = Array.from(svg.querySelectorAll<SVGPathElement>('path[data-link-path]'));
    const dots = Array.from(svg.querySelectorAll<SVGCircleElement>('circle[data-flow-dot]'));
    if (!paths.length || !dots.length) return;

    // ⚠️ 用**序号**建索引，不要用数组下标：data-flow-dot 记的是连线的 i（1、2…），
    // 而 querySelectorAll 的下标是 0、1 —— 直接 paths[li] 会让第二条线之后全部落空，
    // 表现为"第一条线有光珠、后面几条不动"。
    const pathByI = new Map<number, { el: SVGPathElement; len: number }>();
    paths.forEach((p) => {
      const i = Number(p.dataset.linkPath);
      pathByI.set(i, { el: p, len: p.getTotalLength() });
    });
    let raf = 0;
    const t0 = performance.now();
    const PERIOD = 2400;

    const tick = (now: number) => {
      const t = now - t0;
      dots.forEach((d) => {
        const li = Number(d.dataset.flowDot);
        const k = Number(d.dataset.phase);
        const entry = pathByI.get(li);
        if (!entry || !entry.len) return;
        const path = entry.el;
        const len = entry.len;
        const p = ((t / PERIOD + k / 3) % 1 + 1) % 1;
        const pt = path.getPointAtLength(len * p);
        const fade = Math.sin(Math.PI * p);
        d.setAttribute('cx', pt.x.toFixed(1));
        d.setAttribute('cy', pt.y.toFixed(1));
        d.setAttribute('opacity', (fade * 0.95).toFixed(2));
        d.setAttribute('r', (2.2 + fade * 0.9).toFixed(2));
      });
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [envList.length, projectKey, waveSeqKey]);

  const sceneRef = useRef<HTMLDivElement>(null);
  const resetParallax = () => {
    const el = sceneRef.current;
    if (!el) return;
    el.style.setProperty('--par-x', '0');
    el.style.setProperty('--par-y', '0');
  };
  const onSceneMouseMove = (e: React.MouseEvent<HTMLDivElement>) => {
    const el = sceneRef.current;
    if (!el) return;
    const r = el.getBoundingClientRect();
    if (!r.width || !r.height) return;
    el.style.setProperty('--par-x', String(((e.clientX - r.left) / r.width - 0.5) * 2));
    el.style.setProperty('--par-y', String(((e.clientY - r.top) / r.height - 0.5) * 2));
  };
  const [sceneScale, setSceneScale] = useState(1);
  useEffect(() => {
    /**
     * 按**实际容器宽度**算缩放，不再用 `window.innerWidth - 280` 估算。
     *
     * 估算是保守值（侧边栏 + padding 取了个上限），实测容器 1148 而估算只有
     * 1010 —— 差 138px，场景永远差一截铺不满，右侧就空一块。
     *
     * 上限 0.82：**不铺满**（用户明确要过这个尺寸，铺满会显得挤、且第二行要滚动）。
     * 精确量宽度仍然保留 —— 它保证 5 列这类宽场景能缩到刚好装下，不会溢出。
     * 下限 0.45 兜住环境很多的情况。
     */
    const fit = () => {
      // 每次都重新取 ref：首屏 effect 执行时容器还没挂载（环境列表没回来，
      // renderChain 返回 null），提前捕获的 el 会一直是 null —— 缩放就停在初始值 1。
      const node = sceneRef.current;
      if (!node) return;
      // 用 rect.width 而不是 clientWidth：后者可能把 padding/滚动条算进来
      const avail = node.getBoundingClientRect().width - 24;
      if (avail <= 0) return;
      setSceneScale(Math.max(0.45, Math.min(0.82, avail / SCENE_W)));
    };

    fit();
    // 首屏 ref 为空时用 rAF 补几次（约 20 帧），之后靠 ResizeObserver 兜底
    let tries = 0;
    const retry = () => {
      fit();
      if (tries++ < 20) requestAnimationFrame(retry);
    };
    requestAnimationFrame(retry);

    const ro = new ResizeObserver(fit);
    ro.observe(document.body); // body 一直存在，容器晚挂载也能被覆盖到
    window.addEventListener('resize', fit);
    return () => {
      ro.disconnect();
      window.removeEventListener('resize', fit);
    };
  }, [SCENE_W, envList.length]);

  const renderChain = (envs: Environment[]) => {
    const groups = groupByStageOrder(envs);
    if (!groups.length) return null;

    const maxRows = Math.max(...groups.map((g) => g.length));
    const sceneH = ROW_Y0 + (maxRows - 1) * ROW_GAP + 230;

    /** 列位置：1 列居中，多列从 188 起按固定间距排（间距见外层 COL_GAP） */
    const colX = (i: number) => (colCount <= 1 ? SCENE_W / 2 : 188 + i * COL_GAP);
    const rowY = (r: number) => ROW_Y0 + r * ROW_GAP;

    // 等距网格与光晕已挪到 .yn-topo__scene-outer 的 ::before / ::after 上
    // （纯 CSS，铺满容器）。原因：画在场景内部时，场景比容器窄，右侧整片是白的。

    // 阶段之间的连线：连两列的第一行（原型也是只连上排）
    const links: { ax: number; bx: number; y: number; gate: string; active: boolean; i: number; d: string }[] = [];
    for (let i = 1; i < groups.length; i++) {
      const head = groups[i][0];
      const ax = colX(i - 1);
      const bx = colX(i);
      const y = rowY(0);
      const sx = ax + 100;
      const ex = bx - 100;
      links.push({
        ax,
        bx,
        y,
        gate: gateOf(head),
        active: groups[i].some((e) => isDeployed(nodeOf(e.key))),
        i,
        d: `M ${sx} ${y} C ${sx + 70} ${y - 3}, ${ex - 70} ${y + 3}, ${ex} ${y}`,
      });
    }

    return (
      <div
        ref={sceneRef}
        onMouseMove={onSceneMouseMove}
        onMouseLeave={resetParallax}
        className="yn-topo__scene-outer"
        style={{ height: sceneH * sceneScale }}
      >
        <div
          className="yn-topo__scene"
          /* 不做水平居中 —— 链路语义是**自左向右**展开：
             1 列时第一个节点就落在左侧固定位置，右侧留白；
             之前居中会让"只有一个环境"的账号看到一节悬在画面中间。 */
          style={{ width: SCENE_W, height: sceneH, transform: `scale(${sceneScale})` }}
        >
          {/* 连线：三层（光晕 / 渐变主线 / 流动虚线）+ 起点终点圆点与箭头 */}
          <svg className="yn-topo__links-layer" width={SCENE_W} height={sceneH}>
            <defs>
              <linearGradient id="yn-link-grad" gradientUnits="userSpaceOnUse" x1="0" y1="0" x2={SCENE_W} y2="0">
                <stop offset="0%" stopColor="#34d399" />
                <stop offset="45%" stopColor="#38bdf8" />
                <stop offset="100%" stopColor="#2563eb" />
              </linearGradient>
              {/* 光球外圈：原型用 feGaussianBlur 3 模糊纯色圆，而不是径向渐变 */}
              <filter id="yn-link-blur" x="-20%" y="-200%" width="140%" height="500%">
                <feGaussianBlur stdDeviation="4" />
              </filter>
              <filter id="yn-wave-blur" x="-40%" y="-200%" width="180%" height="500%">
                <feGaussianBlur stdDeviation="3" />
              </filter>
              <filter id="yn-dot-glow" x="-300%" y="-300%" width="700%" height="700%">
                <feGaussianBlur stdDeviation="2.4" result="b" />
                <feMerge>
                  <feMergeNode in="b" />
                  <feMergeNode in="SourceGraphic" />
                </feMerge>
              </filter>
            </defs>
            {links.map((l, idx) => {
              /**
               * 端点内缩 100：圆台半径 93，所以线两端各距盘边 7px —— 贴着盘，
               * 不留空档。线的长短完全由列间距（COL_GAP）决定：
               * 336 - 200 = 136，两个圆台靠近后线自然变短。
               *
               * ⚠️ 之前把"缩短"理解成了缩线本身（内缩 122），结果是线悬在两盘中间
               * 不贴边。用户要的是**缩图形间距**，不是缩线。
               *
               * 用 L（直线）而不是 C（原来有 ±3px 起伏）。光球走 getPointAtLength，直线同样适用。
               */
              const sx = l.ax + 100;
              const ex = l.bx - 100;
              const d = `M ${sx} ${l.y} L ${ex} ${l.y}`;
              // 未激活的链路（下游环境还没部署）压到 0.65 而不是 0.4：
              // 0.4 时底下的 2.4px 实线几乎看不见，箭头也发灰，整条线像"断了"。
              // 原型三条线一样亮，这里只留一点差异。
              return (
                <g key={`lk${l.i}`} opacity={l.active ? 1 : 0.65}>
                  {/* 光带：原型 .link-glow = 10px 宽 #93c5fd + 0.16 透明 + blur(4) */}
                  <path
                    d={d}
                    fill="none"
                    stroke="#93c5fd"
                    strokeWidth={10}
                    opacity={0.16}
                    strokeLinecap="round"
                    filter="url(#yn-link-blur)"
                  />
                  {/* 底：渐变实线 2.4（原型 .link-base） */}
                  <path
                    d={d}
                    fill="none"
                    stroke="url(#yn-link-grad)"
                    strokeWidth={2.4}
                    strokeLinecap="round"
                    /* ⚠️ 用数组下标 idx，不是 l.i —— l.i 从 1 开始（连线序号），
                       而 travel(i) 传的是 0 起的分段号，错位会让第一段直接跳过 */
                    data-link-path={idx}
                  />
                  {/*
                    流动段：原型 .link-flow 用的是**同一条渐变** + 3.2 宽 + dasharray「5 15」，
                    不是白色细虚线 —— 这才是截图里那种"一串渐变胶囊在爬"的效果。
                    之前我做成 1.8px 白虚线，整条线看着发灰、发虚。
                  */}
                  <path
                    d={d}
                    fill="none"
                    stroke="url(#yn-link-grad)"
                    strokeWidth={3.2}
                    strokeLinecap="round"
                    strokeDasharray="5 15"
                    opacity={0.9}
                    className="yn-topo__link-flow"
                  />
                  {/* 常驻流动光点：每条连线 3 颗，2.4s 一圈、相位错开 —— 位置由 rAF 驱动 */}
                  {[0, 1, 2].map((k) => (
                    <circle
                      key={`fd${l.i}-${k}`}
                      r={3}
                      fill="#ffffff"
                      opacity={0}
                      filter="url(#yn-dot-glow)"
                      data-flow-dot={l.i}
                      data-phase={k}
                    />
                  ))}
                  <circle cx={sx} cy={l.y} r={4} fill="#34d399" />
                  <circle cx={sx} cy={l.y} r={7.5} fill="#34d399" opacity={0.16} />
                  {/* 箭头：原型是 9×10 实心三角 + 末端 r=3.4 圆点，两点合起来才像"飞镖" */}
                  <polygon points={`${ex},${l.y} ${ex - 9},${l.y - 5} ${ex - 9},${l.y + 5}`} fill="#2563eb" />
                  <circle cx={ex} cy={l.y} r={3.4} fill="#2563eb" />
                </g>
              );
            })}
          {/*
            波次光球 —— 尺寸与运动**逐字对着原型**（app.js renderLinks / travel）：

              <circle id="halo"  r="14"  fill="#60a5fa" filter="blur(3)"/>
              <circle id="core"  r="4.6" fill="#ffffff" stroke="#2563eb" stroke-width="2"/>

            之前的版本把 core 做成 r=19（直径是原型 4 倍多），还用 animateMotion
            逐段重建、段间加了停顿 —— 所以又大又不匀速（2026-12-08 用户指出）。
            现在由 rAF 线性驱动，位置和透明度都直接改属性，和原型一致。

            ⚠️ 必须画在 svg 内部：写在 </svg> 之后会被当成 HTML 未知标签，根本不渲染。
          */}
          <circle ref={waveHaloRef} r={14} fill="#60a5fa" filter="url(#yn-wave-blur)" opacity="0" className="yn-topo__wave-halo" />
          <circle
            ref={waveCoreRef}
            r={4.6}
            fill="#ffffff"
            stroke="#2563eb"
            strokeWidth={2}
            opacity="0"
            className="yn-topo__wave-dot"
          />
          </svg>

          {/* 连线上的「需审批 / 直接发布」标签已按用户要求去掉（2026-12-08）。
              gate 值仍保留在 links 里，若以后要恢复，加回这段即可。 */}

          {/* 节点：外层只负责定位到 (列, 行)，节点自己是 0×0 的中心点容器。
              整层包一个 div，鼠标移动时与网格反向位移（视差）。 */}
          <div className="yn-topo__nodes-layer">
            {groups.map((group, gi) =>
              group.map((env, ri) => (
                <div key={env.key} style={{ position: 'absolute', left: colX(gi), top: rowY(ri) }}>
                  {renderNode(env, gi * 10 + ri)}
                </div>
              )),
            )}
          </div>
        </div>
      </div>
    );
  };

  // ------------------------------------------------------------------ 首屏状态
  const pageError = envsApi.error || projectsApi.error;
  const loading = projectsApi.loading || envsApi.loading;

  return (
    <>
      <PageHeader
        breadcrumb={[{ title: 'CD 环境部署' }, { title: '发布拓扑' }]}
        title="发布拓扑"
        subTitle="RELEASE TOPOLOGY"
        description="以环境为节点呈现项目在各集群的发布链路；圆圈即部署实例，点击可执行部署、回滚、扩缩容等操作。"
        tags={
          <Tag color="blue" style={{ marginInlineStart: 4 }}>
            图形化视图
          </Tag>
        }
        extra={
          <Space>
            {/* 与右边「同步状态」不是一回事，两个都要留：自动刷新只是**重新读一遍**
                （纯 GET，不改任何东西）；同步状态是让后端去集群核对并把差异**写回
                平台库**（纳管关系、实例清单那些），有副作用、也不能每 5 秒来一次。 */}
            <AutoRefreshButton
              value={autoRefreshMs}
              onChange={setAutoRefreshMs}
              updatedAt={svcUpdatedAt}
              errorText={svcSilentErr ?? undefined}
            />
            <Tooltip title="重新读取各环境与服务的实际状态">
              <Button icon={<ReloadOutlined />} loading={syncing} onClick={syncAllClusters} disabled={!envList.length}>
                同步状态
              </Button>
            </Tooltip>
          </Space>
        }
      />

      {pageError ? (
        <Alert
          type="error"
          showIcon
          style={{ marginBottom: 16 }}
          message="拓扑数据加载失败"
          description={pageError.message}
          action={
            <Button size="small" onClick={refreshAll}>
              重试
            </Button>
          }
        />
      ) : null}

      {/* 控制条 */}
      <div className="yn-topo__bar">
        <div className="yn-topo__bar-left">
          <div className="yn-topo__picker">
            <span className="yn-topo__picker-label">项目</span>
            <Select
              showSearch
              style={{ width: 300 }}
              placeholder={projectsApi.loading ? '加载项目…' : '选择项目'}
              value={projectKey || undefined}
              onChange={pickProject}
              optionFilterProp="search"
              suffixIcon={<AppstoreOutlined style={{ color: '#b5bac4' }} />}
              options={projects.map((p) => ({
                value: p.key,
                search: `${p.name} ${p.key}`,
                label: (
                  <Space size={8}>
                    <Tag
                      color={p.type === 'frontend' ? 'blue' : 'purple'}
                      style={{ marginInlineEnd: 0, transform: 'scale(.86)' }}
                    >
                      {p.type === 'frontend' ? '前端' : '后端'}
                    </Tag>
                    <span>{p.name}</span>
                    <Text className="yn-mono" type="secondary" style={{ fontSize: 11 }}>
                      {p.key}
                    </Text>
                  </Space>
                ),
              }))}
            />
          </div>

          <Tooltip title="一次勾选多个微服务，读取最新构建版本后排队发布">
            <Button
              type="primary"
              icon={<RocketOutlined />}
              className="yn-topo__batch-btn"
              onClick={() => setBatchOpen(true)}
            >
              批量发布
            </Button>
          </Tooltip>

          {flow ? (
            <Button icon={<FileTextOutlined />} onClick={() => setFlowOpen(true)}>
              执行中：{flow.title}
            </Button>
          ) : null}
        </div>

        <div className="yn-topo__bar-right">
          <div className="yn-topo__legend">
            {LEGEND.map((l) => (
              <span key={l.state}>
                {l.state === 'undeployed' || l.state === 'unknown' ? (
                  <i className="hollow" />
                ) : (
                  <i style={{ background: STATE_STYLE[l.state].solid }} />
                )}
                {l.label}
              </span>
            ))}
          </div>
        </div>
      </div>

      {/* 项目元信息 */}
      {project ? (
        <div className="yn-topo__meta">
          {/*
            当前项目名：放在最前并加重显示，因为这一条是「你在看哪个项目」的唯一答案 ——
            拓扑页一眼扫过去就是一堆圆圈，项目认错了后面全白看。
            原先此处显示的是「负责人」（已按用户要求去掉）：负责人回答不了"我在看哪个项目"，
            切换项目时它还是同一个值，反而占着最该放项目名的注意力。
          */}
          <div className="yn-topo__meta-item">
            <b className="yn-topo__meta-project">{project.name}</b>
          </div>
          <div className="yn-topo__meta-item">
            <GithubOutlined style={{ color: '#8c8c95' }} />
            <b>{project.gitUrl || '—'}</b>
          </div>
          <div className="yn-topo__meta-item">
            默认分支 <span className="yn-topo__meta-tag">{project.defaultBranch}</span>
          </div>
          <div className="yn-topo__meta-item">
            最新镜像 <span className="yn-topo__meta-tag">{latest?.tag ?? '—'}</span>
          </div>
          <div className="yn-topo__meta-spacer" />
          <div className="yn-topo__meta-item">
            已覆盖环境 <b>{stats.deployed}</b> / {stats.total}
            {/* 「读取中」只在**还没读完**时出现：每个环境各自加载，
                先回来的先算进覆盖率，挂掉的那个不算（它显示"状态未知"）。 */}
            {svcLoading ? (
              <span style={{ marginLeft: 6, color: '#8c8c95', fontSize: 12 }}>读取中…</span>
            ) : null}
          </div>
          {stats.busy ? (
            <div className="yn-topo__meta-item">
              <ThunderboltOutlined style={{ color: '#1677ff' }} /> 进行中 <b>{stats.busy}</b>
            </div>
          ) : null}
          {stats.bad ? (
            <div className="yn-topo__meta-item">
              <ExclamationCircleFilled style={{ color: '#ff4d4f' }} /> 异常{' '}
              <b style={{ color: '#ff4d4f' }}>{stats.bad}</b>
            </div>
          ) : null}
        </div>
      ) : null}

      {/* 画布 */}
      {!envList.length && !loading ? (
        <SectionCard bodyStyle={{ padding: 48 }}>
          {/* 拓扑只做展示，建环境在环境管理 —— 这里给条路，别让用户在空页面上白找按钮 */}
          <Empty description="还没有环境。发布拓扑只做展示，环境在「环境管理」里创建">
            <Button type="primary" onClick={() => navigate('/cd/environments')}>
              去环境管理新建
            </Button>
          </Empty>
        </SectionCard>
      ) : !projectKey && !loading ? (
        <SectionCard bodyStyle={{ padding: 48 }}>
          <Empty description="还没有可发布的项目，请先在「CI 镜像构建 › 项目管理」创建项目" />
        </SectionCard>
      ) : (
        <div className="yn-topo__canvas-wrap">
          <div className="yn-topo__canvas" ref={canvasRef} onScroll={syncScrollHint}>
            <div className="yn-topo__canvas-head">
              <span>{`发布链路 · 按发布阶段从左到右排列，同阶段的环境上下堆叠（共 ${envList.length} 个环境）`}</span>
              <span className="yn-topo__flow">
                研发提交 → 自测 → 预发 → 灰度 → 生产
                <span className="yn-topo__flow-rail" />
              </span>
            </div>

            {renderChain(envList)}
          </div>
          {scrollHint.right ? <div className="yn-topo__fade yn-topo__fade--right" /> : null}
          {scrollHint.left ? <div className="yn-topo__fade yn-topo__fade--left" /> : null}
        </div>
      )}

      {/* ------------------------------------------------------------ 编排执行日志 */}
      <Drawer
        open={flowOpen}
        onClose={() => setFlowOpen(false)}
        width={760}
        title={
          <Space>
            <ThunderboltOutlined style={{ color: '#1677ff' }} />
            {flow?.title ?? '执行日志'}
            {flow && !stream.ended ? <Tag color="processing">实时输出中</Tag> : null}
          </Space>
        }
        styles={{ body: { padding: 16, background: '#f4f6f9' } }}
      >
        {flow ? (
          <>
            <SectionCard bodyStyle={{ padding: '14px 20px' }} style={{ marginBottom: 12 }}>
              <Space direction="vertical" size={6} style={{ width: '100%' }}>
                <Space size={10}>
                  <Text type="secondary" style={{ fontSize: 12 }}>
                    目标版本
                  </Text>
                  <span className="yn-mono">{flow.tag || '—'}</span>
                  <Text type="secondary" style={{ fontSize: 12 }}>
                    副本
                  </Text>
                  <b>{flow.replicas}</b>
                  {stream.status?.stage ? <Tag>{stream.status.stage}</Tag> : null}
                </Space>
                <Progress
                  percent={stream.status?.progress ?? 0}
                  size="small"
                  status={stream.ended ? 'success' : 'active'}
                  strokeColor="#1677ff"
                />
              </Space>
            </SectionCard>
            {stream.error ? <Alert type="warning" showIcon style={{ marginBottom: 12 }} message={stream.error} /> : null}
            <LogPanel
              lines={stream.lines}
              height={380}
              streaming={false}
              live={!stream.ended}
              emptyText="等待日志输出…"
              title={flow.title}
            />
          </>
        ) : (
          <Empty description="当前没有正在执行的任务" />
        )}
      </Drawer>

      {/* ------------------------------------------------------------ 部署新版 */}
      <Modal
        open={action?.type === 'deploy'}
        title={
          <Space size={8}>
            <RocketOutlined style={{ color: '#1677ff' }} />
            部署新版 · {actionEnv?.name}
          </Space>
        }
        okText="提交部署"
        cancelText="取消"
        width={580}
        onCancel={closeAction}
        onOk={submitDeploy}
      >
        {/* 风险条放在**最上面**：它是"提交前要知道的事"，
            藏在表单下面等于没做。算不出来时它自己什么都不渲染，不拦人。 */}
        <div style={{ marginTop: 16 }}>
          <DeployRiskBanner projectKey={projectKey} envKey={actionEnv?.key} active={action?.type === 'deploy'} />
        </div>
        <Form form={deployForm} layout="vertical" style={{ marginTop: 8 }}>
          <Form.Item
            name="imageChoice"
            label="选择镜像"
            rules={[{ required: true, message: '请选择要部署的镜像' }]}
          >
            <ImageSourcePicker projectKey={projectKey} />
          </Form.Item>
          <Form.Item
            name="replicas"
            label="副本数"
            rules={[{ required: true, message: '请输入副本数' }]}
            extra={
              prefilledReplicas(actionRt) === undefined
                ? '读取不到集群当前副本数，请手动填写后再提交'
                : undefined
            }
          >
            <InputNumber min={1} max={50} style={{ width: 160 }} />
          </Form.Item>
          <Form.Item
            name="note"
            label="变更说明"
            rules={actionEnv?.needApproval ? [{ required: true, message: '需审批的环境必须填写变更说明' }] : []}
          >
            <Input.TextArea rows={2} placeholder="例如：修复订单超时未自动关闭的问题" maxLength={200} showCount />
          </Form.Item>
        </Form>
        {actionEnv?.needApproval ? (
          <Alert
            type="warning"
            showIcon
            message={`${actionEnv.name}为受控环境，提交后需 ${actionEnv.approvers.join('、') || '指定审批人'} 审批通过才会执行`}
          />
        ) : (
          <Alert type="info" showIcon message="该环境为免审批环境，提交后立即执行滚动更新" />
        )}
      </Modal>

      {/* ------------------------------------------------------------ 重新部署 */}
      <Modal
        open={action?.type === 'redeploy'}
        title={
          <Space size={8}>
            <ReloadOutlined style={{ color: '#1677ff' }} />
            重新部署 · {actionEnv?.name}
          </Space>
        }
        okText="确认滚动重启"
        width={520}
        onCancel={closeAction}
        onOk={submitRedeploy}
      >
        <p style={{ marginTop: 12, color: '#5c6470' }}>
          将使用当前镜像版本对该环境执行一次滚动更新，Pod 逐个重建，服务不中断。
        </p>
        <Descriptions column={1} size="small" bordered style={{ marginTop: 12 }}>
          <Descriptions.Item label="当前版本">
            <Text className="yn-mono">{actionRt.tag || '—'}</Text>
          </Descriptions.Item>
          <Descriptions.Item label="副本数">
            {prefilledReplicas(actionRt) === undefined ? (
              <Text type="secondary">{actionSvc ? liveFallbackText(actionSvc) : '—'}</Text>
            ) : (
              `${actionRt.replicas} 个（就绪 ${actionRt.ready}）`
            )}
          </Descriptions.Item>
          <Descriptions.Item label="滚动策略">maxSurge 25% / maxUnavailable 0</Descriptions.Item>
        </Descriptions>
      </Modal>

      {/* ------------------------------------------------------------ 回滚 */}
      <Modal
        open={action?.type === 'rollback'}
        title={
          <Space size={8}>
            <RollbackOutlined style={{ color: '#fa8c16' }} />
            回滚 · {actionEnv?.name}
          </Space>
        }
        okText="确认回滚"
        okButtonProps={{ danger: true, disabled: rollbackNoTarget }}
        width={580}
        onCancel={closeAction}
        onOk={submitRollback}
      >
        <Alert
          type="warning"
          showIcon
          style={{ margin: '12px 0 16px' }}
          message="回滚会以选中版本重建全部 Pod，并记录操作审计"
        />
        <Form form={rollbackForm} layout="vertical">
          {/* `key={actionSvcId}` 是这次修复的关键：换服务即重挂载，版本列表与预选值
              都不可能从上一次残留（原先靠 `destroyOnClose` 是补不上的，Modal 没开也
              不影响 hook 里那份旧 data）。 */}
          <RollbackTargetField
            key={actionSvcId ?? 'none'}
            serviceId={actionSvcId}
            currentImage={actionRt.image}
            form={rollbackForm}
            onNoTargetChange={onRollbackNoTargetChange}
          />
          <Form.Item name="reason" label="回滚原因" rules={[{ required: true, message: '回滚原因必填' }]}>
            <Input.TextArea rows={2} placeholder="例如：新版本下单接口错误率飙升，先回滚止血" maxLength={512} showCount />
          </Form.Item>
        </Form>
      </Modal>

      {/* ------------------------------------------------------------ 设定副本数 */}
      <Modal
        open={action?.type === 'scale'}
        title={
          <Space size={8}>
            <SlidersOutlined style={{ color: '#1677ff' }} />
            设定副本数 · {actionEnv?.name}
          </Space>
        }
        okText="应用"
        width={480}
        onCancel={closeAction}
        onOk={submitScale}
      >
        <Form form={scaleForm} layout="vertical" style={{ marginTop: 16 }}>
          <Form.Item
            name="replicas"
            label="副本数"
            rules={[{ required: true, message: '请输入副本数' }]}
            extra={
              prefilledReplicas(actionRt) === undefined
                ? '读取不到集群当前副本数，请手动填写'
                : '生产环境建议不低于 3'
            }
          >
            <InputNumber min={0} max={200} style={{ width: 160 }} />
          </Form.Item>
          <Form.Item name="reason" label="变更原因">
            <Input placeholder="如：大促前扩容" maxLength={255} />
          </Form.Item>
        </Form>
      </Modal>

      {/* ------------------------------------------------------------ 预览参数 */}
      <Modal
        open={action?.type === 'params'}
        title={
          <Space size={8}>
            <SettingOutlined style={{ color: '#1677ff' }} />
            预览参数 · {actionEnv?.name}
          </Space>
        }
        // ⚠️ 必须有 onCancel：antd 的右上角 X、Esc、点遮罩**全靠它**触发。
        // 不写的话这三个关闭方式全部无响应 —— 只有底部的「关闭」按钮能用，
        // 用户点了 X 会以为页面卡住了（2026-10-19 用户报的就是这个）。
        onCancel={closeAction}
        footer={<Button onClick={closeAction}>关闭</Button>}
        width={760}
      >
        <Descriptions column={2} size="small" bordered style={{ marginTop: 12 }}>
          <Descriptions.Item label="集群">{actionEnv ? clusterKeyOf(actionEnv.cluster) : '—'}</Descriptions.Item>
          <Descriptions.Item label="命名空间">{actionEnv?.namespace ?? '—'}</Descriptions.Item>
          <Descriptions.Item label="入口域名">{actionSvc?.entrypoint ?? '—'}</Descriptions.Item>
          <Descriptions.Item label="镜像" span={2}>
            {actionLive ? (
              <Text className="yn-mono" style={{ fontSize: 12 }}>
                {actionLive.image || '—'}
              </Text>
            ) : (
              <Text type="secondary" style={{ fontSize: 12 }}>
                {actionResFallback}
              </Text>
            )}
          </Descriptions.Item>
          <Descriptions.Item label="CPU 请求 / 上限">
            {actionLive ? `${actionLive.cpuRequest || '—'} / ${actionLive.cpuLimit || '—'}` : actionResFallback}
          </Descriptions.Item>
          <Descriptions.Item label="内存请求 / 上限">
            {actionLive ? `${actionLive.memRequest || '—'} / ${actionLive.memLimit || '—'}` : actionResFallback}
          </Descriptions.Item>
          <Descriptions.Item label="配置与密钥" span={2}>
            {(actionSvc?.configMaps ?? []).map((c) => (
              <Tag key={c} className="yn-mono">
                {c}
              </Tag>
            ))}
            {(actionSvc?.secrets ?? []).map((s) => (
              <Tag key={s} color="orange" className="yn-mono">
                {s}
              </Tag>
            ))}
            {!actionSvc?.configMaps?.length && !actionSvc?.secrets?.length ? <Text type="secondary">—</Text> : null}
          </Descriptions.Item>
        </Descriptions>
        <div style={{ marginTop: 14, fontSize: 12.5, color: '#5c6470', marginBottom: 6 }}>
          环境变量（密钥类已脱敏）
        </div>
        <div className="yn-topo__envvars">
          <div>
            {(actionSvc?.envVars ?? actionEnv?.vars ?? []).length ? (
              (actionSvc?.envVars ?? actionEnv?.vars ?? []).map((v) => (
                <div key={v.key} style={{ display: 'flex', gap: 12, fontSize: 12.5, lineHeight: 2 }} className="yn-mono">
                  <span style={{ width: 220, color: '#5c6470' }}>{v.key}</span>
                  <span style={{ color: v.secret ? '#fa8c16' : '#2c313a' }}>
                    {v.secret ? '••••••••（已加密）' : v.value}
                  </span>
                </div>
              ))
            ) : (
              <Text type="secondary" style={{ fontSize: 12.5 }}>
                未配置环境变量
              </Text>
            )}
          </div>
        </div>

        <div style={{ marginTop: 18, fontSize: 12.5, color: '#5c6470', marginBottom: 6 }}>参数变更历史</div>
        {paramHistApi.loading ? (
          <Text type="secondary">正在加载…</Text>
        ) : (paramHistApi.data ?? []).length ? (
          <Timeline
            items={(paramHistApi.data ?? []).slice(0, 5).map((p) => ({
              color: 'blue',
              children: (
                <div>
                  <div style={{ fontSize: 13 }}>
                    <b>第 {p.version} 次变更</b>
                    {p.note ? <span style={{ color: '#5c6470' }}> · {p.note}</span> : null}
                  </div>
                  <div style={{ fontSize: 12, color: '#9aa0aa', marginTop: 3 }}>
                    {p.changedAt} · {p.changedBy || '—'}
                    {p.diff?.length ? ` · ${p.diff.join('；')}` : ''}
                  </div>
                </div>
              ),
            }))}
          />
        ) : (
          <Text type="secondary" style={{ fontSize: 12.5 }}>
            暂无参数变更记录
          </Text>
        )}
      </Modal>

      {/* ------------------------------------------------------------ 取消纳管 */}
      <Modal
        open={action?.type === 'offline'}
        title={
          <Space size={8}>
            <ExclamationCircleFilled style={{ color: '#ff4d4f' }} />
            取消纳管 · {actionEnv?.name}
          </Space>
        }
        okText="确认取消纳管"
        okButtonProps={{ danger: true }}
        width={520}
        onCancel={closeAction}
        onOk={submitOffline}
      >
        {/* ⚠️ 这段原先写的是「将删除 …的 Deployment 与 Service，该环境将不再提供访问」——
            两句都不是事实：不但 Deployment/Service 从来没被删过，2026-10-14 起连副本事
            都不再改了。文案比行为更"狠"，用户就不敢用这个功能。 */}
        <Alert
          type="warning"
          showIcon
          style={{ marginTop: 12 }}
          message={`只解除平台对 ${actionEnv?.namespace}/${projectKey} 的纳管，集群里的服务不受影响`}
        />
        <p style={{ marginTop: 14, color: '#5c6470' }}>
          平台会删掉自己下发的变更单（AppRelease）并移除服务实例记录；Deployment 的镜像与副本数
          <b>保持不变</b>，业务不中断。停止服务请用「设定副本数」显式改成 0。
        </p>
        <p style={{ marginTop: 8, color: '#5c6470' }}>
          不会删除镜像与构建记录；想再次接管，重新纳管并部署一次即可。
        </p>
      </Modal>

      {/* ------------------------------------------------------------ Log 历程 */}
      <Drawer
        open={action?.type === 'logs'}
        onClose={closeAction}
        width={600}
        title={
          <Space size={8}>
            <HistoryOutlined style={{ color: '#1677ff' }} />
            {project?.name ?? projectKey} · {actionEnv?.name} 部署历程
          </Space>
        }
      >
        {timelineApi.loading ? (
          <Text type="secondary">正在加载部署记录…</Text>
        ) : (timelineApi.data?.list ?? []).length ? (
          <Timeline
            items={(timelineApi.data?.list ?? []).map((d: DeployRecord) => ({
              color: recordStatus(d.status).dot,
              children: (
                <div>
                  <div className="yn-topo__logline">
                    <b>部署单 {d.deployNo}</b>
                    <Tag color={recordStatus(d.status).tag} style={{ marginInlineEnd: 0 }}>
                      {recordStatus(d.status).text}
                    </Tag>
                  </div>
                  <div style={{ fontSize: 12, color: '#9aa0aa', marginTop: 4 }}>
                    {d.startedAt} · {d.operator || '—'} · 耗时 {recordDurationText(d)}
                  </div>
                  <div className="yn-mono" style={{ fontSize: 11.5, color: '#b5bac4', marginTop: 3 }}>
                    {d.image}
                  </div>
                </div>
              ),
            }))}
          />
        ) : (
          <Empty description="该环境还没有部署记录" />
        )}
      </Drawer>

      {/* ------------------------------------------------------------ Pod 日志 */}
      <Drawer
        open={action?.type === 'podlog'}
        onClose={closeAction}
        width={800}
        title={
          <Space size={8}>
            <FileTextOutlined style={{ color: '#1677ff' }} />
            {projectKey} · {actionEnv?.name} Pod 日志
          </Space>
        }
      >
        <Space style={{ marginBottom: 12 }} wrap>
          <Select
            size="small"
            style={{ width: 300 }}
            value={podName || undefined}
            onChange={setPodName}
            loading={podsApi.loading}
            placeholder={podsApi.loading ? '加载中…' : '选择 Pod'}
            options={(podsApi.data ?? []).map((p) => ({ value: p.name, label: `${p.name}（${p.status}）` }))}
            notFoundContent="该服务当前没有运行中的 Pod"
          />
          {podLogUrl && !podLogs.ended ? (
            <Tag color={logPaused ? 'default' : 'processing'}>
              {logPaused ? '已暂停追踪' : '自动追踪中'}
            </Tag>
          ) : null}
          <Tag className="yn-mono" style={{ marginInlineStart: 8 }}>
            {clusterKeyOf(actionEnv?.cluster ?? '')} / {actionEnv?.namespace}
          </Tag>
        </Space>
        {podLogs.error ? <Alert type="warning" showIcon style={{ marginBottom: 12 }} message={podLogs.error} /> : null}
        <LogPanel
          height={480}
          title={`pod: ${podName || '<pod>'}`}
          lines={podLogs.lines}
          live={!!podLogUrl && !podLogs.ended}
          paused={logPaused}
          onPausedChange={setLogPaused}
          buffered={podLogs.buffered}
          emptyText={podName ? '暂无日志输出…' : '请先选择一个 Pod'}
        />
      </Drawer>


      {/* ------------------------------------------------------------ 批量发布 */}
      {/* 发布由 BatchDeployWizard 提交真实部署单（POST /deployments），
          日志来自后端 SSE；这里只负责在批次结束后刷新拓扑节点状态。 */}
      <BatchDeployWizard
        open={batchOpen}
        onClose={() => setBatchOpen(false)}
        // 默认带上"用户当前正在看的那个环境"：批量发布最常见的起点就是
        // "我在看测试区的拓扑，想把这一批服务一起发上去"。
        // 用 envList[0] 会让用户每次都先手动改一次环境。
        defaultEnvKey={activeEnv ?? envList[0]?.key}
        onServiceDeployed={() => {
          refreshAll();
        }}
        onCompleted={() => {
          refreshAll();
          message.success('批量发布批次已完成，拓扑节点已同步最新状态');
        }}
      />
    </>
  );
};

export default Topology;
