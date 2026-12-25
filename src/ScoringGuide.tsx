import {
  useEffect,
  useId,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
} from "react";
import type { LucideIcon } from "lucide-react";
import {
  BookOpen,
  ChevronRight,
  CircleHelp,
  Gauge,
  GitCompareArrows,
  MapPin,
  Repeat,
  Target,
  ThumbsUp,
  Timer,
  UsersRound,
  X,
} from "lucide-react";
import "./scoring-guide.css";

export type ScoringGuideTopic =
  | "address"
  | "repeat"
  | "accuracy"
  | "speed"
  | "balanced"
  | "participation"
  | "recommendation"
  | "compare";

type Page = "overview" | ScoringGuideTopic;

type Topic = {
  id: ScoringGuideTopic;
  label: string;
  hint: string;
  icon: LucideIcon;
};

const TOPICS: Topic[] = [
  {
    id: "address",
    label: "地址与 GPS",
    hint: "每层等权；20 米内 GPS 满分",
    icon: MapPin,
  },
  {
    id: "repeat",
    label: "重复挑战",
    hint: "同一账号多次成功取算术平均",
    icon: Repeat,
  },
  {
    id: "accuracy",
    label: "准确率榜",
    hint: "首选准确率怎么平均",
    icon: Target,
  },
  {
    id: "speed",
    label: "耗时榜",
    hint: "每人中位数，再取中位数",
    icon: Timer,
  },
  {
    id: "balanced",
    label: "综合榜",
    hint: "准确 × 速度的逐图综合分",
    icon: Gauge,
  },
  {
    id: "participation",
    label: "参与榜",
    hint: "不同账号 × 照片组合数",
    icon: UsersRound,
  },
  {
    id: "recommendation",
    label: "推荐榜",
    hint: "每人等权的推荐率",
    icon: ThumbsUp,
  },
  {
    id: "compare",
    label: "同图对比",
    hint: "2–4 个模型只比共同合格照片",
    icon: GitCompareArrows,
  },
];

const PAGES: { id: Page; label: string; icon: LucideIcon }[] = [
  { id: "overview", label: "总览", icon: BookOpen },
  ...TOPICS.map(({ id, label, icon }) => ({ id, label, icon })),
];

function Formula({ children }: { children: ReactNode }) {
  return <div className="scoring-guide__formula">{children}</div>;
}

function Example({ children }: { children: ReactNode }) {
  return (
    <div className="scoring-guide__example">
      <strong>算一算</strong>
      {children}
    </div>
  );
}

function OverviewPage({ go }: { go: (page: Page) => void }) {
  return (
    <>
      <h3 className="scoring-guide__first">评分说明总览</h3>
      <p>
        这里说明排行榜上每个分数是怎么算出来的。准确率、耗时和综合这三类打分榜单都遵循同一条主线：
        <strong>先按账号、再按照片，两级等权</strong>
        ；数字只来自公开照片上的已保存挑战，由服务器按上传者保存的答案自动算出。
      </p>
      <div className="scoring-guide__cards">
        {TOPICS.map(({ id, label, hint, icon: Icon }) => (
          <button
            key={id}
            type="button"
            className="scoring-guide__card"
            data-scoring-topic={id}
            onClick={() => go(id)}
          >
            <Icon aria-hidden="true" />
            <span>
              <strong>{label}</strong>
              <small>{hint}</small>
            </span>
            <ChevronRight aria-hidden="true" />
          </button>
        ))}
      </div>
      <h3>先记住这几条</h3>
      <ul>
        <li>
          <strong>两级平均：</strong>
          同一账号在同一张照片、同一服务及同一模型身份下的所有成功识别，首选得分取算术平均，是“这个人的分数”；这张照片上各账号的分数等权平均，是“单图分”；各张照片等权平均，是“总分”。
        </li>
        <li>
          <strong>模型身份：</strong>
          普通服务按服务商和模型名区分。第三方中转还会区分规范化后的接收端地址和协议：自填中转的已保存挑战用不透明短标记记录身份，不同接收端或协议即使模型同名也分开统计；同一地址写成根域、带
          <code>/v1</code> 或完整 <code>/chat/completions</code>
           会先归一为同一接收端；界面只显示可读模型名，不显示内部的 relay 身份标记。使用站点默认中转时沿用服务商和模型名，不生成自定义标记。首页临时推理只在内存中按接收端、协议和模型名分组，不上榜。
        </li>
        <li>
          <strong>自动计分：</strong>
          上传者保存照片时填写的答案只用于服务器评分，不会公开。照片公开后，这张照片上所有已保存的成功挑战会自动计入准确率、耗时和综合榜；新增记录也会自动重算。服务器不核验真实拍摄位置。
        </li>
        <li>
          <strong>计入范围：</strong>
          全站准确率、耗时、综合榜自动统计所有公开照片上的成绩，1 张起算，没有额外开关或门槛。私密照片只计入上传者自己的「我的评分」，不会出现在全站榜。
        </li>
        <li>
          <strong>并列：</strong>
          按四舍五入后的展示精度比大小，一样就并列；照片数、次数只决定谁排在前面，不改变名次。
        </li>
        <li>
          <strong>临时推理不上榜：</strong>
          首页识别只在当前页面显示；同图、同服务、同模型身份的重复成功也按首选均分算。要保留历史，请先保存照片，再到详情页挑战。
        </li>
        <li>
          <strong>统计周期：</strong>
          可选全部时间、最近 7 天或 30 天。参与看首次成功时间，推荐看投票时间，耗时只统计期内请求；准确率与综合按该图该模型评分所含的最近一次成功时间筛选，保留整份评分，不截取部分重试。
        </li>
      </ul>
      <p className="scoring-guide__note">
        选择上方主题即可单独查看计算方法和例子。
      </p>
    </>
  );
}

function AddressPage() {
  return (
    <>
      <h3 className="scoring-guide__first">
        一个候选的得分 = 地址分与 GPS 分取高
      </h3>
      <p>
        每次识别会返回若干候选（首选 + 备选）。每个候选分别算
        <strong>地址分</strong>和<strong>GPS 分</strong>，取两者中
        <strong>较高</strong>的一个作为该候选的得分，不叠加。无法计算的项按 0 分处理。
      </p>

      <h3>答案里的 GPS 从哪来</h3>
      <ul>
        <li>
          <strong>原图 GPS 只读：</strong>
          照片自带有效 EXIF GPS
          时，读取后锁定为「照片 GPS」，不能手动修改或移除，也不受遮挡、修改或清空地址、联网查址的影响，也不提供「移除坐标」；更换照片会重新读取新照片的位置。
        </li>
        <li>
          <strong>无 GPS 时手填地址：</strong>
          只保存、只按地址计分，不会生成坐标，因此没有 GPS 分。
        </li>
        <li>
          <strong>地图查址带入：</strong>
          无 GPS
          时，只有在地图上选点、单独同意把该点坐标发给 OpenStreetMap
          Nominatim 查址、看到具体地址并确认后，才会同时带入地址和「地图 GPS」。只选点、取消、关闭或查址失败都不写入。
        </li>
        <li>
          <strong>修改地图地址：</strong>
          修改地址值、删除层级或粘贴导入地址会解除地图坐标关联，保留当前地址并仅按地址计分，可重新选点；仅改层级名称或添加空层级不影响。原图「照片
          GPS」不受地址修改影响。
        </li>
      </ul>

      <h3>地址分：每层等权</h3>
      <Formula>地址分 = 命中层数 ÷ 有效层数 × 100</Formula>
      <ul>
        <li>只算答案里填了值的层级——留空的层不进分母，也不算命中。</li>
        <li>
          按层级名称（以及常见别名）判断是哪一类：国家、省、市、区县、街道、门牌、邮编、地标、完整地址……
          只把同一类的答案层和预测层配对。名称认不出来时，按行号位置配对。
        </li>
        <li>
          比较前会归一化：全半角、大小写、声调、空格、标点不计；常见行政后缀与别名视为相同（如“浙江省
          / 浙江”、“中国 / China”）。
        </li>
        <li>
          模型没给这一层的预测，算未命中。完整地址优先比对模型返回的整行，缺失时才把其余层拼起来比较；完整地址只算一层。
        </li>
      </ul>
      <Example>
        <p>
          答案 4 层：浙江省 / 杭州市 / 西湖区 / 文三路 100
          号。模型只错 1 层 → 命中 3 ÷ 4 层 → 地址分 <b>75 分</b>
          。每层一样重，不是按字数算。
        </p>
      </Example>

      <h3>GPS 分：Haversine 距离 + 对数刻度</h3>
      <p>
        双方都有有效 WGS84 经纬度（纬度 ±90、经度 ±180 以内）时，先算球面大圆距离（Haversine，地球半径
        6,371,008.8 米）：
      </p>
      <Formula>
        d = 2 × 6371008.8 × asin(√( sin²((φ₂−φ₁)/2) + cos φ₁ · cos φ₂ ·
        sin²((λ₂−λ₁)/2) ))
      </Formula>
      <p>其中 φ 是纬度、λ 是经度（换算成弧度）。然后：</p>
      <ul>
        <li>d ≤ 20 米 → GPS 分 100。</li>
        <li>
          d &gt; 20 米 → 100 − 20 × log10(d ÷ 20)；最低 0 分，最高 99.9
          分（略超 20 米不会拿满分）。
        </li>
      </ul>
      <ul className="scoring-guide__tiers" aria-label="GPS 分数档位">
        <li>20 米 100 分</li>
        <li>200 米 80 分</li>
        <li>2 公里 60 分</li>
        <li>20 公里 40 分</li>
        <li>200 公里 20 分</li>
        <li>2000 公里 0 分</li>
      </ul>
      <p>
        “每远 10 倍，扣 20 分”，中间按对数连续递减。坐标只要有一方缺失或无效，就没有
        GPS 分；只有 GPS 答案而模型没给有效坐标，得 0 分。
      </p>

      <h3>首选、最佳候选与信心</h3>
      <ul>
        <li>
          <strong>首选</strong>：模型按返回顺序的第 1 个候选（不是分数最高的那个）。首选准确率用每次识别的
          <strong>首选得分</strong>。
        </li>
        <li>
          <strong>最佳候选</strong>
          ：同一次识别所有候选里最高的得分。只用于参考数字“含备选的最佳均值”，不用于榜单主分。
        </li>
        <li>
          <strong>信心（confidence）</strong>
          ：模型自己填的 0–1 把握，不计入任何得分——不参与地址分、GPS 分或名次。参与榜里的“平均信心”见参与榜。
        </li>
      </ul>
      <Example>
        <p>
          答案 4 层，模型首选命中 3 层 → 地址分 75 分。预测坐标离答案 1.2
          公里：GPS 分 = 100 − 20 × log10(1200 ÷ 20) ≈ 64.4 分。取较高 →
          <b>首选得分 75 分</b>。如果只答对 2 层（50 分），则用 64.4 分的 GPS 分。
        </p>
      </Example>
    </>
  );
}

function RepeatPage() {
  return (
    <>
      <h3 className="scoring-guide__first">
        同一个账号的多次成功识别，取算术平均
      </h3>
      <p>
        同一账号、同一张已保存照片、同一服务及同一模型身份下的
        <strong>所有成功识别</strong>，首选得分全部计入，取
        <strong>算术平均</strong>
        作为这个人在该图该模型的分数。不取最好的一次，也不只取第一次。
      </p>
      <Example>
        <p>
          账号 A 在同一张照片、同一模型成功 3 次，首选得分 80%、60%、100% → A =
          (80 + 60 + 100) ÷ 3 = 80%。账号 B 只成功 1 次得 90% → 这张图的准确率 =
          (80 + 90) ÷ 2 = 85%。
        </p>
      </Example>
      <h3>哪些算、哪些不算</h3>
      <ul>
        <li>失败、报错、没有返回候选的识别不计入。只有成功的识别才进平均。</li>
        <li>
          和耗时有关的统计（耗时榜、综合榜）只看<strong>有计时</strong>
          的成功识别：旧数据没有计时就不参与，不补造时间。准确率榜不要求有计时，所有成功识别都算。
        </li>
        <li>
          “最佳候选”也是每次先取所有候选中的最高分，再按完全相同的“个人 → 照片 → 总分”规则平均；只作参考，不是榜单主分。
        </li>
        <li>
          未保存的临时推理不上榜，只在当前页面显示；页面上同一张图、同一服务、同一模型身份的重复成功，同样按首选得分取算术平均。
        </li>
        <li>
          参与榜对同模型同图重复另有规定：只按不同的“账号 × 照片”组合计一次（见参与榜）。
        </li>
      </ul>
      <h3>两级等权</h3>
      <p>
        个人的分数算好后，这张照片上<strong>每个账号的分数等权平均</strong>得单图分，再把
        <strong>每张照片等权平均</strong>
        得总分。账号多、次数多都不会更重。
      </p>
      <Example>
        <p>
          照片 1：账号 A 三次平均 80%，账号 B 一次 90% → 单图准确率 (80 + 90) ÷ 2 =
          85%。另外两张单图准确率 60%、80% → 总榜 (85 + 60 + 80) ÷ 3 = 75%。
        </p>
      </Example>
    </>
  );
}

function AccuracyPage() {
  return (
    <>
      <h3 className="scoring-guide__first">首选准确率榜</h3>
      <p>
        <strong>总分 = 所有合格照片的单图准确率等权平均。</strong>
        单图准确率怎么来：
      </p>
      <ol>
        <li>
          这个账号在这张照片、同一服务及模型身份下的所有成功识别，首选得分取算术平均 →
          这个账号的分数。
        </li>
        <li>这张照片上所有账号的分数等权平均 → 单图首选准确率。</li>
        <li>所有合格照片的单图准确率等权平均 → 总榜分数。</li>
      </ol>
      <Example>
        <p>
          照片 1：账号 A 两次首选分 70、90 → 80；账号 B 一次 100 → 单图准确率 = (80 +
          100) ÷ 2 = 90%。照片 2、3 的准确率为 60%、75% → 总榜 = (90 + 60 + 75) ÷ 3 = 75%。
        </p>
      </Example>

      <h3>计入范围</h3>
      <ul>
        <li>
          所有<strong>公开照片</strong>上的已保存成功挑战自动计入，<b>1 张就能参榜</b>。只有 1 张时，全站分数就是这张照片的分数，不代表模型的普遍表现。私密照片不进入全站榜，只计入上传者自己的「我的评分」。
        </li>
        <li>
          单图准确率榜同样自动生效：公开照片所在页的本图榜会按同一套算法显示这张照片上的成绩，不需要单独开启。
        </li>
        <li>
          准确率由服务器用上传者保存的答案计算，新增成功记录会自动计入；平均用未舍入的分数，展示时四舍五入到 1 位小数。平台不核验真实地点。
        </li>
      </ul>

      <h3>详情里的辅助数字</h3>
      <ul>
        <li>
          <strong>覆盖照片</strong>：计入的照片数。<strong>共 N 条推理</strong>
          ：计入的成功识别条数。
        </li>
        <li>
          <strong>含备选的最佳均值</strong>
          ：把每次识别的最高候选分按同一套“个人 → 照片 → 总分”平均，只作参考。
        </li>
        <li>
          <strong>标准差（离散度）</strong>：各张照片的单图准确率与总分的总体标准差 σ =
          √(Σ(xᵢ − x̄)² ÷ n)。n 是照片数，不是人数。
        </li>
        <li>
          <strong>满分照片</strong>：单图准确率恰好 100% 的照片数。
          <strong>首选得分分布</strong>把单图准确率分成“低于 25% / 25% 至 &lt;50% /
          50% 至 &lt;75% / 75% 至 &lt;100% / 100%”五档计数。
        </li>
        <li>
          <strong>信心不计分</strong>：模型自报 confidence 不参与准确率，见参与榜的“平均信心”。
        </li>
      </ul>
      <p className="scoring-guide__note">
        名次按四舍五入到 1 位小数的展示值比较，相等即并列。并列时照片数多、次数多的排前面——只决定展示顺序，不改变名次。
      </p>
    </>
  );
}

function SpeedPage() {
  return (
    <>
      <h3 className="scoring-guide__first">识别耗时榜</h3>
      <p>
        耗时的比较对象是“一张照片上这个模型的典型耗时”，越小越好。计算分三步：
      </p>
      <ol>
        <li>
          <strong>每个账号自己取中位数</strong>
          ：把他在这张图、这个模型下所有有计时的成功识别的耗时排序，取中位数。
        </li>
        <li>
          <strong>单图时间</strong>
          ：把这张照片上每个账号的中位数再取一次中位数（不是平均）。
        </li>
        <li>
          <strong>总榜分数</strong>：把每张合格照片的单图时间等权平均。
        </li>
      </ol>
      <p>
        中位数的取法：奇数个取正中一个；偶数个取中间两个的平均。
      </p>
      <Example>
        <p>
          同一图同一模型：账号 A 的 3 次计时 800 / 900 / 1000 → 中位 900；账号 B 的
          2 次 700 / 1100 → 900；账号 C 的 1 次 1200 → 1200。单图时间 =
          median(900, 900, 1200) = 900 毫秒。另两图为 1100、1000 毫秒 → 总榜 = (900 + 1100 + 1000)
          ÷ 3 = 1000 毫秒。
        </p>
      </Example>

      <h3>耗时怎么量、哪些算</h3>
      <ul>
        <li>
          <strong>从请求开始到模型响应返回</strong>
          为止（毫秒）；含网络耗时，不含本地图片预处理。
        </li>
        <li>只认有效、正数的耗时。旧数据没有计时的记录不参与，不补造时间。</li>
        <li>
          所有公开照片上有计时的成功识别自动计入，单图和全站计时榜都无需额外设置。只有一次计时时，公开值就是那次耗时；重试不增加人数。
        </li>
      </ul>
      <p className="scoring-guide__note">
        名次按四舍五入到整毫秒的展示值比较（越小越好），相等即并列；照片数、次数只决定展示顺序。耗时条长度为本榜最快耗时除以该模型耗时，越快越长，不影响得分。
      </p>
    </>
  );
}

function BalancedPage() {
  return (
    <>
      <h3 className="scoring-guide__first">准确 · 速度综合榜</h3>
      <p>
        综合分用一把尺子：先<strong>逐张照片</strong>算一个 0–100
        的分数，再把所有合格照片等权平均。单张照片只取
        <strong>有计时的同一批成功识别</strong>
        ，用和准确率榜、耗时榜相同的规则，在这批记录里算出：
      </p>
      <ul>
        <li>A = 同批记录的单图首选准确率（0–100 的百分数，按账号 → 图等权平均）；</li>
        <li>t = 同批记录的单图时间（毫秒，按账号中位数 → 中位数）。</li>
      </ul>
      <Formula>综合分 = A × (0.8 + 0.2 × 10000 ÷ (10000 + t))</Formula>
      <ul>
        <li>
          t 越接近 0，系数越接近 1（拿满准确率）；t = 10000 毫秒时系数 0.9；t =
          30000 毫秒时 0.85；t 再大也最多扣到 0.8 倍。
        </li>
        <li>必须先逐张照片算好综合分再等权平均，不能先平均 A 和 t 再套公式。</li>
        <li>
          A 只用同批有计时的记录算，不是全部准确率；同批 = 同一批有计时的成功识别同时用来算
          A 与 t。
        </li>
      </ul>
      <Example>
        <p>
          某图：同批有计时记录按规则得 A = 80%、t = 1000 毫秒 → 系数 = 0.8 + 0.2 ×
          10000 ÷ 11000 ≈ 0.9818 → 78.5 分。另一张 A = 90%、t = 20000 毫秒 → 系数 ≈
          0.8667 → 78.0 分。第三张 75 分，按未舍入的综合分算总榜约为 77.2 分。
        </p>
      </Example>

      <h3>计入范围</h3>
      <p>
        公开照片上同时有准确率和计时记录时，1 张照片即可计算综合分，无需额外设置。综合榜自动统计所有公开照片。私密照片只计入上传者自己的「我的评分」。
      </p>
      <p className="scoring-guide__note">
        显示 1 位小数，四舍五入相等即并列。详情里的“平均准确率”“平均耗时”是各照片 A、t
        的等权平均，只帮助理解。
      </p>
    </>
  );
}

function ParticipationPage() {
  return (
    <>
      <h3 className="scoring-guide__first">参与榜</h3>
      <p>
        参与榜的分数 = <strong>成功挑战次数</strong>
        ：同一模型身份下，不同的“账号 × 照片”组合的数量。
      </p>
      <ul>
        <li>同一账号在同一张照片上、用同一个模型身份不管成功多少次，只算 1 次。</li>
        <li>同一模型身份下，换账号或换照片才新增 1 个组合；同名模型经不同第三方中转接收端或协议属于不同模型身份，分别统计。</li>
        <li>只统计公开照片上的成功挑战，并按所选统计周期（记录创建时间）筛选。</li>
      </ul>
      <Example>
        <p>
          账号甲在照片 1 成功 3 次、照片 2 成功 1 次；账号乙在照片 1 成功 1 次 →
          组合是 甲×照1、甲×照2、乙×照1 → <b>3 次</b>。重复挑战不会把它变成 5。
        </p>
      </Example>
      <h3>详情里的数字</h3>
      <ul>
        <li>
          <strong>参与人数</strong>：参与挑战的不同账号数。
        </li>
        <li>
          <strong>平均信心</strong>
          ：先把同一账号同图同模型各次首选的信心 × 100 求平均，再对各个“账号 × 照片”组合等权平均。它是模型的自我估计，不是正确率，也不计入任何分数。
        </li>
        <li>分数相同按展示值并列；照片数与次数只决定展示顺序。</li>
      </ul>
    </>
  );
}

function RecommendationPage() {
  return (
    <>
      <h3 className="scoring-guide__first">推荐榜</h3>
      <p>
        推荐榜按<strong>每人等权</strong>
        ：对每个投过票的人，先算他推荐的比例，再把这些人的比例算术平均。
      </p>
      <ol>
        <li>
          某人的推荐比例 = 他给这个模型的“推荐”照片数 ÷ 他评价过的照片数。
        </li>
        <li>所有人的推荐比例等权平均 × 100 → 推荐率。</li>
      </ol>
      <Example>
        <p>
          账号甲对模型 M 评价了 4 张照片，其中 3 张推荐 → 75%；账号乙只评价 1
          张并推荐 → 100%。推荐率 = (75% + 100%) ÷ 2 = <b>87.5%</b>，不是总票数
          4 ÷ 5 = 80%。
        </p>
      </Example>
      <ul>
        <li>
          只算公开照片、该账号用过（有结果）的模型的有效票。上传者不能给自己的照片投票。
        </li>
        <li>不是总推荐票 ÷ 总票数；只评价了一张的人也算一份。</li>
        <li>
          详情：投票 N 人 = 评价过的账号数；N 票中推荐 X 票。同一照片同一模型身份每人一票，再点可撤回。
        </li>
      </ul>
    </>
  );
}

function ComparePage() {
  return (
    <>
      <h3 className="scoring-guide__first">同图模型对比</h3>
      <p>
        在榜单里勾选 2–4
        个不同模型身份后比较；第三方中转的接收端或协议不同，即使模型同名也作为不同条目分别列出。对比
        <strong>只取共同合格照片</strong>
        ：对所选模型都合格的照片（该榜要求的有效记录都有）。任何一个模型在这张照片上没有该榜的有效记录，这张照片就不参与比较。
      </p>
      <ol>
        <li>对每张共同照片，用该榜的同一套规则给每个模型算单图分数。</li>
        <li>
          按该榜的展示精度比较：只有唯一最优的模型在该张“单独胜出” +1（耗时越短越好，其余越高越好）；若并列最优，每个并列模型都记“并列第一”
          +1，没人记单独胜出。
        </li>
        <li>每个模型显示的分数、覆盖照片等，都只用这些共同照片重算。</li>
      </ol>
      <p>
        有 1 张共同合格照片即可对比。先按周期筛选并取交集；照片太少时结果不能代表总体水平。
      </p>
      <Example>
        <p>
          选 3 个模型，有 4 张共同合格照片。某张上 A = 81.2、B = 81.2、C = 70.0 →
          A、B 并列第一（各 +1），不算单独胜出；另一张只有 C 最高 → C 单独胜出 +1。
          最后看“单独胜出 X 张 · 并列第一 Y 张”。
        </p>
      </Example>
    </>
  );
}

function PageContent({
  page,
  go,
}: {
  page: Page;
  go: (page: Page) => void;
}) {
  switch (page) {
    case "overview":
      return <OverviewPage go={go} />;
    case "address":
      return <AddressPage />;
    case "repeat":
      return <RepeatPage />;
    case "accuracy":
      return <AccuracyPage />;
    case "speed":
      return <SpeedPage />;
    case "balanced":
      return <BalancedPage />;
    case "participation":
      return <ParticipationPage />;
    case "recommendation":
      return <RecommendationPage />;
    case "compare":
      return <ComparePage />;
  }
}

export function ScoringGuide({
  topic,
  label = "评分计算说明",
}: {
  topic?: ScoringGuideTopic;
  label?: string;
}) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const [visible,setVisible] = useState(false);
  const [page, setPage] = useState<Page>(topic ?? "overview");
  const id = useId();
  const titleId = `${id}-title`;
  const dialogId = `${id}-dialog`;

  function open() {
    setPage(topic ?? "overview");
    setVisible(true);
  }
  useEffect(() => { if (visible) dialogRef.current?.showModal(); }, [visible]);
  useEffect(() => {
    if (visible) dialogRef.current?.querySelector('.scoring-guide__tabs [aria-pressed="true"]')?.scrollIntoView({block:"nearest",inline:"nearest"});
  }, [page,visible]);

  function close() {
    dialogRef.current?.close();
  }

  function handleBackdropClick(e: ReactMouseEvent<HTMLDialogElement>) {
    if (e.target === e.currentTarget) close();
  }

  return (
    <>
      <button
        type="button"
        className="scoring-guide-trigger"
        data-scoring-guide-trigger=""
        aria-haspopup="dialog"
        aria-controls={dialogId}
        onClick={open}
      >
        <CircleHelp aria-hidden="true" />
        <span>{label}</span>
      </button>
      {visible && <dialog
        ref={dialogRef}
        id={dialogId}
        className="scoring-guide"
        aria-labelledby={titleId}
        data-scoring-guide-dialog=""
        data-scoring-page={page}
        onClick={handleBackdropClick}
        onClose={() => setVisible(false)}
      >
        <header className="scoring-guide__head">
          <div>
            <h2 id={titleId}>
              <BookOpen aria-hidden="true" />
              评分计算说明
            </h2>
            <p className="scoring-guide__lede">
              每个上榜分数怎么来：先按账号、再按照片，两级等权。
            </p>
          </div>
          <button
            type="button"
            className="scoring-guide__close"
            aria-label="关闭评分计算说明"
            autoFocus
            onClick={close}
          >
            <X aria-hidden="true" />
          </button>
        </header>
        <nav className="scoring-guide__tabs" aria-label="评分说明主题">
          {PAGES.map(({ id: pageId, label: pageLabel, icon: Icon }) => (
            <button
              key={pageId}
              type="button"
              data-scoring-topic={pageId}
              aria-pressed={page === pageId}
              onClick={() => setPage(pageId)}
            >
              <Icon aria-hidden="true" />
              {pageLabel}
            </button>
          ))}
        </nav>
        <div className="scoring-guide__body" key={page}>
          <PageContent page={page} go={setPage} />
        </div>
        <footer className="scoring-guide__foot">
          <span>准确率由服务器按上传者保存的答案自动计算，平台不核验真实地点。</span>
          <button
            type="button"
            className="scoring-guide__done"
            onClick={close}
          >
            关闭
          </button>
        </footer>
      </dialog>}
    </>
  );
}
