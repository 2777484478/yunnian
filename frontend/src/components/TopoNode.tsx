import React from 'react';
import { Popover } from 'antd';

// ---------------------------------------------------------------------------
// 发布拓扑 · 节点（等距 3D 圆台版）
//
// 视觉取自 release-topology 原型：浮空圆台 + 立体立方体 + 悬浮信息卡。
// **对外契约一个字段都没改**（props / STATE_STYLE / NodeState 全部原样），
// 所以 Topology.tsx 的 1856 行（数据、权限、菜单、SSE 进度、布局）完全不用动 ——
// 这次换的只是"长什么样"，不是"怎么工作"。
//
// 与原圆环版的语义对照（都不能丢）：
//   圆环颜色       → 立方体三面 + 状态点 + 圆台外圈淡光
//   圆环上的进度弧 → 圆台下方那条细横条（就绪率 / 部署进度）
//   圆圈里的文字   → 上方信息卡（cluster / 环境名 / 版本 / 构建号 / 状态）
//   集群角标       → 卡片右上角小标签
// ---------------------------------------------------------------------------

export type NodeState = 'healthy' | 'warning' | 'error' | 'deploying' | 'undeployed' | 'unknown';

export interface StateStyle {
  from: string;
  to: string;
  solid: string;
  label: string;
}

export const STATE_STYLE: Record<NodeState, StateStyle> = {
  healthy: { from: '#5cdbd3', to: '#1890ff', solid: '#13c2c2', label: '运行正常' },
  warning: { from: '#ffd666', to: '#fa8c16', solid: '#faad14', label: '副本未就绪' },
  error: { from: '#ff9c9c', to: '#f5222d', solid: '#ff4d4f', label: '运行异常' },
  deploying: { from: '#91caff', to: '#1677ff', solid: '#1677ff', label: '部署中' },
  undeployed: { from: '#eceff3', to: '#d9dde3', solid: '#c2c7d0', label: '未部署' },
  // 「读不到集群」（未接入 / 凭据无权 / 网络超时）必须与「未部署」分开显示：
  // 前者是"平台不知道"，后者是"确认集群里没有"。都写成"未部署"，
  // 运维会以为自己还没发过，而实际是平台连不上集群——排查方向完全相反。
  unknown: { from: '#eceff3', to: '#d9dde3', solid: '#8c93a0', label: '状态未知' },
};

export interface TopoNodeProps {
  /** 集群标识，如 k8s-prod-01 */
  clusterLabel: string;
  /**
   * 集群角标 —— **不再是云厂商缩写**。
   *
   * 原先这里显示 ALI / HW（阿里云 ACK / 华为云 CCE），但那三个值是前端写死的：
   * kubeconfig 里只有 server / CA / context 名，**给不出云厂商与区域**。
   * 现在角标改说平台真正知道的事：已接入 / 异常 / 未探测 / 未接入（见 clusterBadgeOf）。
   */
  clusterBadge: string;
  envName: string;
  stageLabel: string;
  version?: string;
  buildNo?: string;
  ready: number;
  /**
   * **实例总数**（集群 `status.replicas`，含正在崩溃、还没被回收的那些），
   * 不是期望副本数 —— 口径见 `utils/live.ts` 的 `liveReplicaTotal`。
   *
   * ⚠️ 别改回 `spec.replicas`：滚动卡住时集群里会多出一个反复崩溃的实例，
   * 只按期望显示就写成 `1/1`，把"有一个实例在崩"抹掉。
   */
  total: number;
  state: NodeState;
  /** deploying 时的进度 0-100 */
  progress?: number;
  index: number;
  /** 新增节点入场动画 */
  entering?: boolean;
  active: boolean;
  onActiveChange: (open: boolean) => void;
  menu: React.ReactNode;
  /** 发布波次当前点亮到这个节点（装饰性动画，与真实部署状态无关） */
  waving?: boolean;
}

export const TopoNode: React.FC<TopoNodeProps> = ({
  clusterLabel,
  clusterBadge,
  envName,
  stageLabel,
  version,
  buildNo,
  ready,
  total,
  state,
  progress = 0,
  index,
  entering,
  active,
  onActiveChange,
  menu,
  waving,
}) => {
  const rawId = React.useId();
  const gid = `topo-${rawId.replace(/[^a-zA-Z0-9]/g, '')}`;
  const st = STATE_STYLE[state];

  const deployed = state !== 'undeployed' && state !== 'unknown';
  const hollow = state === 'undeployed' || state === 'unknown';
  /** 横条比例：部署中看构建进度，其余看副本就绪度（分母是**实例总数**，见 prop total） */
  const ratio = !deployed ? 0 : state === 'deploying' ? progress / 100 : total ? ready / total : 0;
  const percent = Math.max(0, Math.min(100, Math.round(ratio * 100)));
  /** 圆台外圈那层淡光：未部署/未知时不发光（灰盘不该有强调） */
  const glow = hollow ? 'transparent' : `${st.solid}38`;
  /**
   * 立方体三面的颜色。
   *
   * `STATE_STYLE` 里 undeployed / unknown 的 from-to 是 #eceff3→#d9dde3，
   * 那是给**圆形描边**定的浅灰；直接用成立方体的面，白底上几乎看不出体积，
   * 五个节点像五个幽灵。这里单独给灰色态加深一档，保留"没部署"的低调，
   * 但让立方体仍然立得住。
   */
  /**
   * 立方体三面。
   *
   * 原型用的是固定的一套蓝（左中蓝 / 右深蓝 / 顶浅蓝）—— 那是它的视觉主体，
   * 之前我直接拿状态色（青/灰）当卦面，整片图就散了。这里改成：
   * **正常态沿用原型蓝**，只有异常 / 未就绪 / 未部署才换色，
   * 这样 90% 的时间画面和原型一致，出问题时又能一眼看出来。
   */
  const cube = hollow
    ? { l: '#dde3ea', r: '#b3bccb', t: '#f0f4f9' }
    : state === 'healthy'
      ? { l: '#89b1f2', r: '#4f83dd', t: '#c2daf9' }
      : { l: st.from, r: st.to, t: '#ffffff' };

  return (
    <Popover
      open={active}
      onOpenChange={onActiveChange}
      trigger="click"
      // 卡片在节点上方，菜单向右展开不会被卡片挡住；
      // 向下会盖住圆台且与下一行的卡片打架，所以固定 right。
      placement="right"
      arrow={false}
      rootClassName="yn-topo-pop"
      styles={{ body: { padding: 0, background: 'transparent', boxShadow: 'none' } }}
      content={menu}
    >
      {/* 节点是「以中心点为原点」的 0×0 容器，内部三层用绝对定位向四周展开。
          这是原型 release-topology 的做法：位置由场景统一给出（left/top），
          节点自己只管把圆台、立方体、卡片摆在中心点周围 ——
          所以卡片能悬浮在很远的上方，而不会像 flex 布局那样挤在一起。 */}
      <div
        className={[
          'yn-topo-node',
          `yn-topo-node--${state}`,
          active ? 'is-active' : '',
          waving ? 'is-wave' : '',
          entering ? 'yn-topo-node--enter' : '',
        ]
          .filter(Boolean)
          .join(' ')}
        style={
          {
            animationDelay: `${Math.min(index, 8) * 80}ms`,
            '--i': index,
          } as React.CSSProperties
        }
      >
        {/* ---------------------------------------------------------- 信息卡 */}
        <div className="yn-card">
          <div className="yn-card__top">
            <span className="yn-card__cluster" title={clusterLabel}>
              {clusterLabel}
            </span>
            <span className={`yn-card__badge ${hollow ? 'is-off' : 'is-on'}`}>{clusterBadge}</span>
          </div>

          <div className="yn-card__name" title={envName}>
            {envName}
          </div>

          <div className="yn-card__ver">
            {/* 未部署时不显示 "v—"：那一行只在有真实版本时才承载信息。
                状态未知也不写"未部署"——那会把"读不到"说成"没有"。 */}
            {deployed ? (
              <>
                <b>{version || '—'}</b>
                {buildNo ? <span>{buildNo}</span> : null}
              </>
            ) : (
              <em>{state === 'undeployed' ? '未部署' : '—'}</em>
            )}
          </div>

          <div className="yn-card__st">
            <i style={{ background: st.solid, boxShadow: hollow ? 'none' : `0 0 0 3px ${st.solid}26` }} />
            <span>
              {st.label}
              {deployed && total ? ` ${ready}/${total}` : ''}
            </span>
            <em>{stageLabel}</em>
          </div>

          {/* 部署中才有：构建进度细条（原来的"圆环弧"换到卡片里，更直观） */}
          {state === 'deploying' ? (
            <div className="yn-card__bar">
              <span style={{ width: `${percent}%`, background: st.solid }} />
            </div>
          ) : null}
        </div>

        {/* 浮动层：只有**圆台 + 立方体 + 就绪条**在呼吸，卡片是静止的。
            原型就是这个结构（.floater 包 pad+icon，card 在外面）——
            之前我把浮动加在整个节点上，卡片跟着上下晃，读起来很累。 */}
        <div className="yn-floater">
          <div className="yn-floater__inner">
          {/* -------------------------------------------------------- 立方体 */}
        <div className="yn-cube" aria-hidden="true">
          <svg viewBox="0 12 100 97" xmlns="http://www.w3.org/2000/svg">
            <g stroke="#ffffff" strokeOpacity={0.85} strokeWidth={1.3} strokeLinejoin="round">
              <path d="M13 36 L50 58 L50 101 L13 79 Z" fill={cube.l} />
              <path d="M87 36 L50 58 L50 101 L87 79 Z" fill={cube.r} />
              <path d="M50 14 L87 36 L50 58 L13 36 Z" fill={cube.t} />
            </g>
            <g stroke="#ffffff" strokeOpacity={0.62} strokeWidth={1.8} strokeLinecap="round">
              <path d="M19 48 L34 57" />
              <path d="M19 61 L34 70" />
              <path d="M19 74 L34 83" />
            </g>
            <circle cx="70" cy="52" r="2" fill="#ffffff" fillOpacity={0.9} />
            <circle cx="70" cy="62" r="1.6" fill="#ffffff" fillOpacity={0.55} />
          </svg>
        </div>

        {/* ---------------------------------------------------------- 圆台 */}
        <div className="yn-pad">
          <span className="yn-pad__ripple r1" />
          <span className="yn-pad__ripple r2" />
          <span className="yn-pad__shadow" />
          <span className="yn-pad__side" />
          {/*
            ⚠️ 这里**不能**用内联 boxShadow —— 它会把 .yn-pad__top 里那三条
            inset（盘面内阴影 + 高光）整体顶掉，盘面就成了一张纯白纸。
            外圈光改用 CSS 变量，由样式表拼在 box-shadow 最后一项。
          */}
          <span
            className="yn-pad__top"
            style={{ ['--pad-glow' as string]: glow } as React.CSSProperties}
          />
          {/* 立方体投在盘面上的影子（原型 .icon-shadow）。少了它盘面是平的，
              中间那块灰蓝凹陷就是它。 */}
          <span className="yn-pad__icon-shadow" aria-hidden="true" />
        </div>

          {/* ----------------------------------------- 就绪率 / 进度（替代圆环弧） */}
          <div className="yn-meter" aria-hidden="true">
            <span style={{ width: `${percent}%`, background: hollow ? 'transparent' : st.solid }} />
          </div>
          </div>
        </div>
      </div>
    </Popover>
  );
};

// --------------------------------------------------------------------------- 链路连接段

export interface TopoLinkProps {
  /** 流转门禁：自动晋级 / 需审批 … */
  gate: string;
  color: string;
  /** 目标环境是否已部署（未部署则链路虚化） */
  active: boolean;
  index: number;
}

/**
 * 阶段之间的连线。
 *
 * 原版是一条实色细线 + 一个流动光点；这一版改成**绿→蓝渐变 + 流动虚线**，
 * 与原型一致。`active=false`（目标环境还没发过）时整条线降为灰色虚线，
 * 语义与原版一致：链路的"亮"代表这一步真的发生过。
 */
export const TopoLink: React.FC<TopoLinkProps> = ({ gate, color, active, index }) => {
  const uid = React.useId().replace(/[^a-zA-Z0-9]/g, '');
  const gid = `lk-${uid}`;
  const tone = active ? color : '#d9dde3';

  return (
    <div
      className={`yn-topo-link ${active ? 'is-active' : ''}`}
      style={{ animationDelay: `${Math.min(index, 8) * 80 + 40}ms` }}
    >
      <span
        className="yn-topo-link__gate"
        style={{ color: active ? color : '#a8adb6', borderColor: `${tone}55` }}
      >
        {gate}
      </span>
      <span className="yn-topo-link__track">
        <svg width="100%" height="14" preserveAspectRatio="none" aria-hidden="true">
          <defs>
            {/* ⚠️ 必须 userSpaceOnUse：水平线的 bounding box 高度是 0，
                默认的 objectBoundingBox 会让渐变退化成透明 —— 线画了却看不见，
                排查起来像"z-index 被挡住"，实际是渐变没渲染。 */}
            <linearGradient id={gid} gradientUnits="userSpaceOnUse" x1="0" y1="0" x2="100%" y2="0">
              <stop offset="0%" stopColor={active ? '#34d399' : tone} />
              <stop offset="45%" stopColor={active ? '#38bdf8' : tone} />
              <stop offset="100%" stopColor={active ? '#2563eb' : tone} />
            </linearGradient>
          </defs>
          <line
            x1="0"
            y1="7"
            x2="100%"
            y2="7"
            stroke={`url(#${gid})`}
            strokeWidth={active ? 2.2 : 1.5}
            strokeLinecap="round"
            strokeDasharray={active ? undefined : '4 5'}
          />
          {active ? (
            <line
              x1="0"
              y1="7"
              x2="100%"
              y2="7"
              stroke="#ffffff"
              strokeWidth={2.2}
              strokeLinecap="round"
              strokeDasharray="4 16"
              opacity={0.9}
              className="yn-topo-link__dash"
            />
          ) : null}
        </svg>
      </span>
    </div>
  );
};

export default TopoNode;
