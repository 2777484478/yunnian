package integration

import (
	"context"
	"crypto/tls"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/2777484478/yunnian/internal/config"
)

// 本文件是 Harbor 的 **Core 管理接口**客户端。
//
// 为什么另起一个客户端，而不是把 registry_v2.go 扩一扩：
// 两者读的是**两套互不相同的 HTTP 接口**，能拿到的东西也不同 ——
//
//	/v2/（OCI Distribution）  能拿 manifest / digest / 架构；拿不到 tag 的推送时间
//	/api/…（Harbor Core）     能拿 tag 列表；v2 还带推送时间与大小，但列不了别的仓库的 manifest
//
// ⚠️ **Core 接口有两个互不兼容的大版本，路径与能力都不一样**：
//
//	Harbor v2.x  /api/v2.0/…  artifacts?with_tag=true&sort=-push_time
//	                          → tag + **推送时间** + digest + 大小；支持分页
//	Harbor v1.x  /api/…       repositories/{repo}/tags?detail=1
//	                          → 一次返回**全部** tag + manifest；**没有推送时间**，
//	                            只能从 manifest.history 里推出**镜像构建时间**
//
// 版本**自动识别**（见 detect），调用方不必关心路径；但**不能假设"一定有推送时间"**，
// 所以 HarborTag 带 TimeSource，界面必须按它措辞 ——
// 在 v1 上把构建时间显示成"推送时间"就是编数据。
//
// 实测目标仓库为 **Harbor v1.1.2**：/api/v2.0/* 全是 404，/api/systeminfo 返回 200 且
// harbor_version=v1.1.2。（早期 registry_v2.go 文件头把它判断成"只暴露了 registry 组件"，
// 那是错的 —— 真正的区别是版本太老，没有 v2 接口。）
//
// 刻意只做**读**：列项目、列 tag。推送与删除不在平台职责内
// （镜像由各个构建平台自己推），所以这里不提供任何写方法。
type HarborCore struct {
	base string // https://host[:port]，不带尾斜杠；Core 与 registry 可以同端口
	// apiVersion 探测结果："v1" / "v2"；空 = 还没探过（ListTags 会先探一次）。
	apiVersion string
	username   string
	password   string
	client     *http.Client
}

// HarborTag 的时间来源取值。**界面必须按它措辞**，见 HarborTag.TimeSource。
const (
	// HarborTimePush 时间来自 Harbor v2 的 push_time —— 是真的推送时间。
	HarborTimePush = "push"
	// HarborTimeBuild 时间只能取到镜像构建时间（Harbor v1 的上限）。
	HarborTimeBuild = "build"
)

// HarborTag 一个 tag 及其元数据。
type HarborTag struct {
	Name string
	// Digest 只有 Harbor v2 的 artifacts 接口给得出；v1 上为空
	// （那时 digest 要走 registry 通道的 Resolve —— 这正是两条通道并存的原因之一）。
	Digest string
	// Time 与 TimeSource **必须一起看**。
	Time time.Time
	// TimeSource 说明 Time 是什么时间：HarborTimePush / HarborTimeBuild / ""（拿不到）。
	TimeSource string
	Size       int64
}

// HarborCoreProbe 一次 Core 接口探测的结果。
type HarborCoreProbe struct {
	OK bool
	// APIVersion 探测到的 Core 接口版本："v1" / "v2"。
	APIVersion string
	// Version 是 Harbor 版本（systeminfo 给的 harbor_version，如 v1.1.2）。
	Version string
	// AuthMode 是 Harbor 的认证模式（db_auth / ldap_auth / oidc_auth…）。
	AuthMode string
	// ProjectsVisible 当前凭据能看到多少个项目。
	ProjectsVisible int
	// ReposVisible 可见的镜像仓库数 —— 只有 v1 匿名探测给得出（走 /api/search）。
	ReposVisible int
	// Account 本次认证用的账号（配置里的用户名）。匿名可读时为空。
	Account string
	// AuthOK 账号口令是否被接受。**与 OK 分开**：能连上但账号不对是常见状态，
	// 报成一句"连接失败"会让人以为地址写错了。
	AuthOK bool
	// NoPushTime 这个 Harbor 版本给不出 tag 的推送时间（v1 就是）。
	// 调用方据此在界面上把"最新"的判据说清楚，别假装有推送时间。
	NoPushTime bool
	// Message 给人看的一句话。
	Message string
}

// stripHarborEntrySuffix 把"入口地址"里可能被一起填进来的**路径尾巴**削掉。
//
// 为什么必须有这一手：界面上两个字段分别标着「registry 组件地址（走 /v2/）」与
// 「Core API 地址（走 /api/v2.0/）」，于是**用户很可能把那个后缀当成字段的一部分贴进来**。
// 而路径是平台自己拼的，拼出来就是 `/api/v2.0/api/v2.0/systeminfo` 或 `/v2/v2/` —— 全 404，
// 用户看到的是"这地址不是 Harbor 入口 / 地址明明对却连不上"，可问题只出在一个多余的尾巴上。
//
// 三个后缀都削，因为**这一个函数同时服务两个字段**（Core 从 BaseURL 回退时会继承 registry 的尾巴）：
//
//	/api/v2.0  Core v2 的路径前缀
//	/api       Core v1 的路径前缀
//	/v2        registry 的路径前缀
//
// 只削**一次**、且只在末尾**整段**匹配时削：
//
//	https://harbor.example.com/api/v2.0        → https://harbor.example.com
//	https://es-repo.example.com:5000/v2        → https://es-repo.example.com:5000
//	https://gw.example.com/harbor/api          → https://gw.example.com/harbor   （子路径保留）
//	https://gw.example.com/harbor              → 不动
//
// 子路径那一条是关键：网关把 Harbor 挂在 `/harbor` 下时，base 里那段**必须保留**，
// 无脑按最后一个斜杠切会把 `/harbor` 一起切掉。
func stripHarborEntrySuffix(raw string) string {
	s := strings.TrimRight(strings.TrimSpace(raw), "/")
	// 长的排前面：否则 `/api/v2.0` 会先被 `/api` 匹配掉、只剩一个 `/v2.0`。
	for _, suf := range []string{"/api/v2.0", "/api", "/v2"} {
		if len(s) > len(suf) && strings.EqualFold(s[len(s)-len(suf):], suf) {
			return strings.TrimRight(s[:len(s)-len(suf)], "/")
		}
	}
	return s
}

// NewHarborCore 由一份配置构造 Core 客户端。
//
// 地址优先用 CoreAPIURL；**留空则退回 BaseURL**。这不是偷懒：
// Harbor 的常规部署本来就是一个入口同时提供两套协议 ——
// v2 的 Harbor 在同一端口上挂 /v2/ 与 /api/v2.0/，
// 而实测那台 v1.1.2 更是只有一个 nginx 同时挂 /v2/ 与 /api/（都在 :5000）。
// 所以第二个地址是**可选的覆盖项**（给"registry 走独立端口/镜像站"的部署用），不是必填。
//
// 两个都为空时返回 nil —— 调用方据此区分"没配地址"与"配了但连不上"。
//
// 另外两个容错（都是**踩过或几乎踩到**的）：
//   - 填进来的地址若带着 `/api` / `/api/v2.0` / `/v2` 尾巴，先削掉（见 stripHarborEntrySuffix）；
//   - 版本（v1/v2）不靠用户声明，靠 detect() 探测 —— 所以**填的永远是入口地址**，
//     用户不必知道自己的 Harbor 是几代，升级 Harbor 也不用改配置。
func NewHarborCore(cfg config.HarborConfig) *HarborCore {
	base := stripHarborEntrySuffix(cfg.CoreAPIURL)
	if base == "" {
		base = stripHarborEntrySuffix(cfg.BaseURL)
	}
	if base == "" {
		return nil
	}
	timeout := cfg.Timeout.D()
	if timeout <= 0 {
		timeout = 15 * time.Second
	}
	tr := http.DefaultTransport.(*http.Transport).Clone()
	if cfg.Insecure {
		tr.TLSClientConfig = &tls.Config{InsecureSkipVerify: true}
	}
	return &HarborCore{
		base:     base,
		username: strings.TrimSpace(cfg.Username),
		password: cfg.Password,
		client:   &http.Client{Timeout: timeout, Transport: tr},
	}
}

// Name 实现名，用于「集成状态」显示"当前是谁在干活"。
func (c *HarborCore) Name() string { return "harbor-core-api" }

// Base 本客户端实际在问的地址（CoreAPIURL 或退回的 BaseURL）。
func (c *HarborCore) Base() string { return c.base }

// APIVersion 已探测到的接口版本；未探测时为空。
func (c *HarborCore) APIVersion() string { return c.apiVersion }

// harborSysInfo /api[/v2.0]/systeminfo 里我们关心的字段。
type harborSysInfo struct {
	HarborVersion string `json:"harbor_version"`
	AuthMode      string `json:"auth_mode"`
}

// apiPath 当前版本的接口前缀。
func (c *HarborCore) apiPath() string {
	if c.apiVersion == "v1" {
		return "/api"
	}
	return "/api/v2.0"
}

// detect 判断这个地址上的 Harbor Core 是哪一代，顺带把 systeminfo 一起带回来。
//
// 顺序是先 v2 后 v1：v2 上 /api/systeminfo 是 404、v1 上 /api/v2.0/systeminfo 是 404，
// 两者不冲突；v2 是当前主流，先问它能少一次往返。
//
// 只有**两个路径都 404** 才判"这不是 Harbor 管理接口"。401/403 也算"这个版本在"：
// 有的部署把 systeminfo 也保护起来，那时"需要鉴权"是结论、不是地址错。
func (c *HarborCore) detect(ctx context.Context) (string, harborSysInfo, error) {
	var info harborSysInfo
	if c.apiVersion != "" {
		status, err := c.getJSON(ctx, c.apiPath()+"/systeminfo", &info)
		if err != nil {
			return "", info, err
		}
		if status >= 400 {
			return "", info, fmt.Errorf("读取 %s%s/systeminfo 失败：HTTP %d", c.base, c.apiPath(), status)
		}
		return c.apiVersion, info, nil
	}

	if ok, status, err := c.systemInfoAt(ctx, "/api/v2.0", &info); err != nil {
		return "", info, err
	} else if ok {
		c.apiVersion = "v2"
		return "v2", info, nil
	} else if status == http.StatusNotFound {
		// 继续问 v1
	} else {
		// v2 路径上返回了别的错（500 之类）—— 不要顺着去猜 v1，那会把一次故障
		// 翻译成"版本是 v1"，然后所有后续请求都打错路径。
		return "", info, fmt.Errorf("读取 %s/api/v2.0/systeminfo 失败：HTTP %d", c.base, status)
	}

	var v1info harborSysInfo
	if ok, _, err := c.systemInfoAt(ctx, "/api", &v1info); err != nil {
		return "", v1info, err
	} else if ok {
		c.apiVersion = "v1"
		return "v1", v1info, nil
	}
	return "", v1info, nil
}

// systemInfoAt 问一次某个前缀下的 systeminfo。
// 返回的 status 只在**不 ok** 时才有意义（调用方要据此区分 404 与故障）。
func (c *HarborCore) systemInfoAt(ctx context.Context, prefix string, out *harborSysInfo) (bool, int, error) {
	status, err := c.getJSON(ctx, prefix+"/systeminfo", out)
	if err != nil {
		return false, status, err
	}
	switch status {
	case http.StatusOK:
		return true, status, nil
	case http.StatusUnauthorized, http.StatusForbidden:
		// 版本在，只是要鉴权；凭据是否被接受交给后面的读探测判断。
		return true, status, nil
	default:
		return false, status, nil
	}
}

// Ping 探一次 Core 接口。**不做"能连上就算通"的判断**，两步都过了才算：
//
//	① systeminfo        —— 证明这个地址上确实是 Harbor Core，并定出 v1 还是 v2（404 是最常见的坑）
//	② 读一次列表        —— 证明凭据被接受、且真的能读到东西
//
// 两步的失败原因必须分开说：地址不是 Harbor 入口会 404，账号错会是 401 ——
// 合成一句"连接失败"，用户只能靠猜。
func (c *HarborCore) Ping(ctx context.Context) (*HarborCoreProbe, error) {
	res := &HarborCoreProbe{Account: c.username}

	ver, info, err := c.detect(ctx)
	if err != nil {
		return nil, err
	}
	if ver == "" {
		res.Message = fmt.Sprintf("%s 上没有 Harbor 管理接口（/api/v2.0/systeminfo 与 /api/systeminfo 都返回 404）："+
			"要么这个地址不是 Harbor 的入口（只填了 registry 的话，把 Harbor 的访问地址补上），"+
			"要么这套仓库不是 Harbor", c.base)
		return res, nil
	}
	res.APIVersion = ver
	res.Version = info.HarborVersion
	res.AuthMode = info.AuthMode
	res.NoPushTime = ver == "v1"

	if ver == "v1" {
		return c.pingReadV1(ctx, res)
	}
	return c.pingReadV2(ctx, res)
}

// pingReadV2 用 Harbor v2 的 projects 接口验证凭据与可读性。
func (c *HarborCore) pingReadV2(ctx context.Context, res *HarborCoreProbe) (*HarborCoreProbe, error) {
	var out struct {
		Total int `json:"total"`
	}
	status, err := c.getJSON(ctx, "/api/v2.0/projects?page_size=1", &out)
	if err != nil {
		return nil, err
	}
	switch {
	case status == http.StatusUnauthorized:
		res.Message = "Harbor 拒绝了这组账号密码（HTTP 401），请检查用户名与密码（建议用只读 robot 账号）"
		return res, nil
	case status == http.StatusForbidden:
		res.Message = "账号密码被接受，但没有读取项目的权限（HTTP 403）：robot 账号请至少给「项目 › 只读」"
		return res, nil
	case status == http.StatusNotFound:
		res.Message = fmt.Sprintf("%s 上自称 v2，但没有 /api/v2.0/projects（HTTP 404）", c.base)
		return res, nil
	case status >= 400:
		res.Message = fmt.Sprintf("读取项目列表失败：HTTP %d", status)
		return res, nil
	}

	res.AuthOK, res.OK = true, true
	res.ProjectsVisible = out.Total
	res.Message = fmt.Sprintf("已连通 %s（%s，v2 接口），可见 %d 个项目：tag 带推送时间",
		harborVersionPhrase(res.Version), harborAccountPhrase(res.Account), res.ProjectsVisible)
	return res, nil
}

// pingReadV1 用 Harbor v1 的接口验证可读性。
//
// v1 的 /api/projects **必须鉴权**，没配账号时一律 401 —— 但"没配账号"不等于"地址不对"：
// 公开项目在 v1 上可以匿名读 /api/search。所以两条路分开走，
// 否则最常见的"先不配账号试一下"会被一句 401 指到错方向去。
func (c *HarborCore) pingReadV1(ctx context.Context, res *HarborCoreProbe) (*HarborCoreProbe, error) {
	if c.username == "" {
		var out struct {
			Project    []json.RawMessage `json:"project"`
			Repository []json.RawMessage `json:"repository"`
		}
		status, err := c.getJSON(ctx, "/api/search?q=", &out)
		if err != nil {
			return nil, err
		}
		if status >= 400 {
			res.Message = fmt.Sprintf("读取 %s/api/search 失败：HTTP %d", c.base, status)
			return res, nil
		}
		res.AuthOK, res.OK = true, true
		res.ProjectsVisible = len(out.Project)
		res.ReposVisible = len(out.Repository)
		res.Message = fmt.Sprintf("已连通 %s（匿名只读）：可见 %d 个公开项目 / %d 个镜像仓库%s",
			harborVersionPhrase(res.Version), res.ProjectsVisible, res.ReposVisible, harborV1NoPushTimeNote)
		return res, nil
	}

	var projects []json.RawMessage
	status, err := c.getJSON(ctx, "/api/projects", &projects)
	if err != nil {
		return nil, err
	}
	switch {
	case status == http.StatusUnauthorized:
		res.Message = "Harbor 拒绝了这组账号密码（HTTP 401），请检查用户名与密码（建议用只读账号）"
		return res, nil
	case status == http.StatusForbidden:
		res.Message = "账号密码被接受，但没有读取项目的权限（HTTP 403）：至少给它「项目 › 只读」"
		return res, nil
	case status >= 400:
		res.Message = fmt.Sprintf("读取项目列表失败：HTTP %d", status)
		return res, nil
	}

	res.AuthOK, res.OK = true, true
	res.ProjectsVisible = len(projects)
	res.Message = fmt.Sprintf("已连通 %s（账号 %s），可见 %d 个项目%s",
		harborVersionPhrase(res.Version), res.Account, res.ProjectsVisible, harborV1NoPushTimeNote)
	return res, nil
}

// harborV1NoPushTimeNote 是 v1 能力的硬边界，必须在每次"已连通 v1"的结论里出现 ——
// 否则用户会以为拿得到推送时间，然后在"最新 tag"上被一个按构建时间排的列表误导。
//
// 这段会被**原样**渲染到页面上（不是 Markdown），所以别写 `**加粗**` / `_斜体_` 这类标记，
// 那会连星号一起显示出来 —— 项目里踩过这个坑。
const harborV1NoPushTimeNote = "；注意：v1 接口不提供 tag 推送时间，" +
	"只能给出镜像构建时间（tag 名另有 registry 通道可读）"

func harborVersionPhrase(v string) string {
	if strings.TrimSpace(v) == "" {
		return "Harbor（版本未知）"
	}
	return "Harbor " + v
}

func harborAccountPhrase(account string) string {
	if strings.TrimSpace(account) == "" {
		return "匿名只读"
	}
	return "账号 " + account
}

// HarborRepoRef 仓库检索结果里的一条。
type HarborRepoRef struct {
	// FullName 是「项目/仓库」全名，如 escloud/aioai。
	FullName string
	// ProjectName 是 Harbor 的 project（= FullName 的第一段）。
	ProjectName string
	// TagCount 仓库里的 tag 数（v1 叫 tags_count、v2 叫 artifact_count，这里抹平）。
	TagCount int
}

// SearchRepos 按关键字检索仓库。两个版本的**返回结构不同**，这里抹平成一种：
//
//	v1  /api/search?q=        {repository:[{repository_name, project_name, tags_count}]}
//	v2  /api/v2.0/search?q=   {repository:[{name, project_name, artifact_count}]}
//
// 用途只有一个：**在平台还不认识某个项目时，找出它对应哪个仓库**。
// 所以这里只做检索、不做匹配判断 —— "到底该用哪一个"留给调用方，因为它才知道
// 上下文（比如"末段必须等于项目标识"），而猜错会去读别人的仓库。
//
// q 为空时 v1 会把**全部**仓库倒出来（实测 187 条），调用方要自己节制。
func (c *HarborCore) SearchRepos(ctx context.Context, keyword string) ([]HarborRepoRef, error) {
	if _, _, err := c.detect(ctx); err != nil {
		return nil, err
	}
	if c.apiVersion == "" {
		return nil, fmt.Errorf("%s 上没有 Harbor 管理接口（/api/v2.0/systeminfo 与 /api/systeminfo 都返回 404）：无法检索仓库", c.base)
	}
	var out struct {
		Repository []struct {
			RepositoryName string `json:"repository_name"` // v1
			TagsCount      int    `json:"tags_count"`      // v1
			Name           string `json:"name"`            // v2
			ArtifactCount  int    `json:"artifact_count"`  // v2
			ProjectName    string `json:"project_name"`
		} `json:"repository"`
	}
	path := c.apiPath() + "/search?q=" + url.QueryEscape(strings.TrimSpace(keyword))
	status, err := c.getJSON(ctx, path, &out)
	if err != nil {
		return nil, err
	}
	switch {
	case status == http.StatusUnauthorized || status == http.StatusForbidden:
		return nil, fmt.Errorf("检索 Harbor 仓库被拒绝（HTTP %d）：检查账号权限", status)
	case status >= 400:
		return nil, fmt.Errorf("检索 Harbor 仓库失败：HTTP %d", status)
	}
	refs := make([]HarborRepoRef, 0, len(out.Repository))
	for _, r := range out.Repository {
		full := strings.TrimSpace(r.RepositoryName)
		if full == "" {
			full = strings.TrimSpace(r.Name)
		}
		if full == "" {
			continue
		}
		n := r.TagsCount
		if r.ArtifactCount > 0 {
			n = r.ArtifactCount
		}
		ref := HarborRepoRef{FullName: full, ProjectName: r.ProjectName, TagCount: n}
		if ref.ProjectName == "" {
			// 有的版本不回收项目名，就从全名里第一段取。
			if p, _, err := SplitImageRepo(full); err == nil {
				ref.ProjectName = p
			}
		}
		refs = append(refs, ref)
	}
	return refs, nil
}

// ListProjects 列 Harbor 上**所有项目**（给「Harbor 项目」下拉用）。
//
// v2：/api/v2.0/projects —— 标准列表接口，服务端分页、X-Total-Count 给总数。
// v1：没有对应的列表接口，只能从 search 的仓库全名里把 project 段抽出来去重。
//
//	这是**推断**而非查询，但 v1 上确实没有更权威的来源；抽不出来就返回空，
//	让调用方退回默认值，不编一个不存在的项目名。
func (c *HarborCore) ListProjects(ctx context.Context) ([]string, error) {
	if _, _, err := c.detect(ctx); err != nil {
		return nil, err
	}

	switch c.apiVersion {
	case "v2":
		// 一次拿 100 个：Harbor 上的 project 通常是个位数量级，这里不做翻页
		path := "/api/v2.0/projects?page=1&page_size=100"
		var rows []struct {
			Name string `json:"name"`
		}
		status, _, err := c.getJSONWithTotal(ctx, path, &rows)
		if err != nil {
			return nil, err
		}
		switch {
		case status == http.StatusUnauthorized || status == http.StatusForbidden:
			return nil, fmt.Errorf("读取 Harbor 项目列表被拒绝（HTTP %d）：检查账号权限", status)
		case status >= 400:
			return nil, fmt.Errorf("读取 Harbor 项目列表失败：HTTP %d", status)
		}
		out := make([]string, 0, len(rows))
		for _, r := range rows {
			if n := strings.TrimSpace(r.Name); n != "" {
				out = append(out, n)
			}
		}
		return out, nil

	case "v1":
		all, err := c.SearchRepos(ctx, "")
		if err != nil {
			return nil, err
		}
		seen := map[string]struct{}{}
		out := make([]string, 0, 4)
		for _, r := range all {
			n := strings.TrimSpace(r.ProjectName)
			if n == "" {
				continue
			}
			if _, ok := seen[n]; ok {
				continue
			}
			seen[n] = struct{}{}
			out = append(out, n)
		}
		return out, nil

	default:
		return nil, fmt.Errorf("%s 上没有 Harbor 管理接口：无法读取项目列表", c.base)
	}
}

// ListRepositories 列某个 Harbor project 下的**全部仓库**。
//
// 为什么要它（2026-10-20 用户提"加一个读取 harbor 项目的所有接口，点击显示所有项目"）：
// 早先只能"先选平台项目 → 再去查它对应的仓库"，用户想直接看仓库里有什么，
// 得先在脑子里做一次"项目 ↔ 仓库"的映射，还得祈祷 image_name 拼对了。
// 这个接口直接把 project 下的仓库列出来（含**平台根本不认识**的镜像）。
//
// v2 走标准分页接口 /projects/{p}/repositories（带 X-Total-Count）；
// v1 没有对应的分页接口，用 search 倒全部再本地过滤+切页。
func (c *HarborCore) ListRepositories(ctx context.Context, project string, page, pageSize int) ([]HarborRepoRef, int, error) {
	project = strings.Trim(strings.TrimSpace(project), "/")
	if project == "" {
		return nil, 0, fmt.Errorf("缺少 Harbor 项目名")
	}
	if _, _, err := c.detect(ctx); err != nil {
		return nil, 0, err
	}
	if page <= 0 {
		page = 1
	}
	if pageSize <= 0 || pageSize > 100 {
		pageSize = 100
	}

	switch c.apiVersion {
	case "v2":
		path := fmt.Sprintf("/api/v2.0/projects/%s/repositories?page=%d&page_size=%d",
			url.PathEscape(project), page, pageSize)
		var rows []struct {
			Name          string `json:"name"` // 完整名，如 escloud/userv2
			ArtifactCount int    `json:"artifact_count"`
		}
		status, total, err := c.getJSONWithTotal(ctx, path, &rows)
		if err != nil {
			return nil, 0, err
		}
		switch {
		case status == http.StatusNotFound:
			return nil, 0, fmt.Errorf("Harbor 里没有 %q 这个项目（HTTP 404）", project)
		case status == http.StatusUnauthorized || status == http.StatusForbidden:
			return nil, 0, fmt.Errorf("读取 Harbor 项目 %q 的仓库列表被拒绝（HTTP %d）：检查账号权限", project, status)
		case status >= 400:
			return nil, 0, fmt.Errorf("读取 Harbor 项目 %q 的仓库列表失败：HTTP %d", project, status)
		}
		refs := make([]HarborRepoRef, 0, len(rows))
		for _, r := range rows {
			full := strings.TrimSpace(r.Name)
			if full == "" {
				continue
			}
			refs = append(refs, HarborRepoRef{FullName: full, ProjectName: project, TagCount: r.ArtifactCount})
		}
		if total >= 0 {
			return refs, total, nil
		}
		return refs, len(refs), nil

	case "v1":
		// v1 只有 search：q 为空 = 全部仓库。倒全部后本地按 project 过滤、再切页。
		all, err := c.SearchRepos(ctx, "")
		if err != nil {
			return nil, 0, err
		}
		mine := make([]HarborRepoRef, 0, len(all))
		for _, r := range all {
			if strings.EqualFold(r.ProjectName, project) {
				mine = append(mine, r)
			}
		}
		total := len(mine)
		start := (page - 1) * pageSize
		if start >= total {
			return []HarborRepoRef{}, total, nil
		}
		end := start + pageSize
		if end > total {
			end = total
		}
		return mine[start:end], total, nil

	default:
		return nil, 0, fmt.Errorf("%s 上没有 Harbor 管理接口（/api/v2.0/systeminfo 与 /api/systeminfo 都返回 404）：无法列出仓库", c.base)
	}
}

// ListTags 列出某个仓库的 tag。
//
// project 与 repo 必须分开给：Harbor 的 project 是路径第一段，repo 是其余部分。
// 例：镜像 `es-repo:5000/escloud/aioai` → project=escloud, repo=aioai。
//
// 返回的 total 是**真实全量条数**：
//   - v1 没有服务端分页，一次拿全，total 就是全部（分页在本地切）；
//   - v2 走服务端分页，一页之外的拿不到，所以 total 只报"本页条数"
//     —— 拿一页当"全部"是这两个接口上最容易犯的错，调用方必须按返回值判断能不能翻页。
func (c *HarborCore) ListTags(ctx context.Context, project, repo string, page, pageSize int) ([]HarborTag, int, error) {
	project = strings.Trim(strings.TrimSpace(project), "/")
	repo = strings.Trim(strings.TrimSpace(repo), "/")
	if project == "" || repo == "" {
		return nil, 0, fmt.Errorf("仓库路径不完整（project=%q repo=%q）", project, repo)
	}
	if _, _, err := c.detect(ctx); err != nil {
		return nil, 0, err
	}
	switch c.apiVersion {
	case "v1":
		return c.listTagsV1(ctx, project, repo, page, pageSize)
	case "v2":
		return c.listTagsV2(ctx, project, repo, page, pageSize)
	default:
		return nil, 0, fmt.Errorf("%s 上没有 Harbor 管理接口（/api/v2.0/systeminfo 与 /api/systeminfo 都返回 404）：无法列出 tag", c.base)
	}
}

// listTagsV2 走 Harbor v2 的 artifacts 接口（带推送时间、支持服务端分页）。
func (c *HarborCore) listTagsV2(ctx context.Context, project, repo string, page, pageSize int) ([]HarborTag, int, error) {
	if page <= 0 {
		page = 1
	}
	if pageSize <= 0 || pageSize > 100 {
		pageSize = 100 // Harbor v2 的 page_size 上限
	}

	// Harbor 要求 repository 名整体再编码一次（含其中的斜杠），
	// 否则形如 `escloud/sub/app` 的仓库会被当成三段路径、404。
	path := fmt.Sprintf("/api/v2.0/projects/%s/repositories/%s/artifacts?page=%d&page_size=%d&with_tag=true&sort=-push_time",
		url.PathEscape(project), url.PathEscape(repo), page, pageSize)

	var artifacts []struct {
		Digest string `json:"digest"`
		Size   int64  `json:"size"`
		Tags   []struct {
			Name     string          `json:"name"`
			PushTime json.RawMessage `json:"push_time"`
		} `json:"tags"`
	}
	status, total, err := c.getJSONWithTotal(ctx, path, &artifacts)
	if err != nil {
		return nil, 0, err
	}
	switch {
	case status == http.StatusNotFound:
		return nil, 0, fmt.Errorf("Harbor 里没有 %s/%s 这个仓库（HTTP 404）", project, repo)
	case status == http.StatusUnauthorized || status == http.StatusForbidden:
		return nil, 0, fmt.Errorf("读取 %s/%s 的 tag 被拒绝（HTTP %d）：检查账号权限", project, repo, status)
	case status >= 400:
		return nil, 0, fmt.Errorf("读取 %s/%s 的 tag 失败：HTTP %d", project, repo, status)
	}

	out := make([]HarborTag, 0, len(artifacts))
	for _, a := range artifacts {
		for _, t := range a.Tags {
			if t.Name == "" {
				continue
			}
			item := HarborTag{Name: t.Name, Digest: a.Digest, Size: a.Size}
			if ts, ok := harborTime(t.PushTime); ok {
				item.Time, item.TimeSource = ts, HarborTimePush
			}
			out = append(out, item)
		}
	}
	// ⚠️ total 优先用 X-Total-Count（真实全量）；拿不到才退回本页条数。
	// 早先一律 len(out)，分页器会把"本页 100 条"当成"总共 100 条"。
	if total >= 0 {
		return out, total, nil
	}
	return out, len(out), nil
}

// listTagsV1 走 Harbor v1 的 tags?detail=1（一次给全部，但没有推送时间）。
func (c *HarborCore) listTagsV1(ctx context.Context, project, repo string, page, pageSize int) ([]HarborTag, int, error) {
	if page <= 0 {
		page = 1
	}
	if pageSize <= 0 {
		pageSize = 50
	}
	// v1 的 tags 接口没有分页参数（实测传 page/page_size 也被忽略），一次返回全部 ——
	// 所以这里的分页是**本地切**，total 也就是真实全量。这对调用方是好事：
	// 不会出现 v2 那种"只知道这一页有多少"的不确定。
	//
	// 仓库名要**原样带上斜杠**：v1 的 route 认整段（实测 `escloud/nginx` 与
	// `escloud%2Fnginx` 都通，但编成 %2F 属于碰巧，不依赖它）。
	path := "/api/repositories/" + project + "/" + repo + "/tags?detail=1"
	var raw []struct {
		Tag      string          `json:"tag"`
		Manifest json.RawMessage `json:"manifest"`
	}
	status, err := c.getJSON(ctx, path, &raw)
	if err != nil {
		return nil, 0, err
	}
	// ⚠️ detail=1 会逐个取每个 tag 的 manifest；只要仓库里有一个 tag 的 manifest 取不到
	// （Harbor v1 会回 404 MANIFEST_UNKNOWN），整个 tags?detail=1 就 404。
	// 此时仓库和其余 tag 都正常（不带 detail 的 tags 接口能返回全部 tag 名），
	// 不能据此说"仓库不存在" —— 2026-12-30 实测 escloud/esclientservice 就是这种：
	// docker pull 正常、search 能看到（tags_count=64），detail=1 却 404。
	if status == http.StatusNotFound {
		var names []string
		ns, nerr := c.getJSON(ctx, "/api/repositories/"+project+"/"+repo+"/tags", &names)
		if nerr != nil {
			return nil, 0, nerr
		}
		switch {
		case ns == http.StatusNotFound:
			return nil, 0, fmt.Errorf("Harbor 里没有 %s/%s 这个仓库（HTTP 404）", project, repo)
		case ns == http.StatusUnauthorized || ns == http.StatusForbidden:
			return nil, 0, fmt.Errorf("读取 %s/%s 的 tag 被拒绝（HTTP %d）：检查账号权限", project, repo, ns)
		case ns >= 400:
			return nil, 0, fmt.Errorf("读取 %s/%s 的 tag 失败：HTTP %d", project, repo, ns)
		}
		out := make([]HarborTag, 0, len(names))
		for _, n := range names {
			if n = strings.TrimSpace(n); n != "" {
				out = append(out, HarborTag{Name: n})
			}
		}
		// 没有 manifest → 没有构建时间；sortTagsByTime 会退回按 tag 名倒序
		sortTagsByTime(out)
		total := len(out)
		start := (page - 1) * pageSize
		if start >= total {
			return []HarborTag{}, total, nil
		}
		end := start + pageSize
		if end > total {
			end = total
		}
		return out[start:end], total, nil
	}
	switch {
	case status == http.StatusUnauthorized || status == http.StatusForbidden:
		return nil, 0, fmt.Errorf("读取 %s/%s 的 tag 被拒绝（HTTP %d）：检查账号权限", project, repo, status)
	case status >= 400:
		return nil, 0, fmt.Errorf("读取 %s/%s 的 tag 失败：HTTP %d", project, repo, status)
	}

	out := make([]HarborTag, 0, len(raw))
	for _, t := range raw {
		if t.Tag == "" {
			continue
		}
		item := HarborTag{Name: t.Tag}
		if ts, ok := builtAtFromV1Manifest(t.Manifest); ok {
			item.Time, item.TimeSource = ts, HarborTimeBuild
		}
		out = append(out, item)
	}
	sortTagsByTime(out)

	total := len(out)
	start := (page - 1) * pageSize
	if start >= total {
		return nil, total, nil
	}
	end := start + pageSize
	if end > total {
		end = total
	}
	return out[start:end], total, nil
}

// builtAtFromV1Manifest 从 v1 的 manifest 里取**镜像构建时间**。
//
// 取 history 的**第一个**元素：schemaVersion=1 的 history 与 fsLayers 同序 ——
// **顶层在最前**，也就是构建时最后写下的那层 config，它的 created 就是这版镜像的构建时间。
//
// ⚠️ **这里我一开始取反了（取的是最后一个 = 最底层 = 基础镜像），而且没察觉。**
// 当时只看"有值、格式对"，没做那个能拆穿它的检查：**同一仓库的多个 tag 会不会给出同一个时间**。
// 实测（2026-10-14，aio-mcp-server 35 个 tag）：
//
//	history[0]  08-19 → 10-13 逐版变化   ← 这才是每版自己的构建时间
//	history[-1] 恒为 2026-06-27          ← 基础镜像，与这一版无关
//
// 所以调用方看到"所有 tag 时间相同"要立刻怀疑取错了层 —— 那正是静默错误的典型特征。
//
// 两种编码都要认：schemaVersion=1 把这一层塞在 v1Compatibility 字符串里，
// schemaVersion=2 是直接一个 created 字段。
//
// 另外**只看第一层，不向后找"第一个有时间的那层"**：往后找会把基础镜像的构建时间
// 当成这版镜像的（实测那台仓库的基础层是 2026-06-27，会给出一个差几个月的时间）。
// 拿不到就返回 false，界面显示"—"，不编。
//
// ⚠️ 它是**构建时间**，不是推送时间 —— 一份很久以前构建的镜像今天被推上来，
// 这里给的是很久以前。调用方绝不能把它当推送时间显示（见 HarborTimeBuild）。
func builtAtFromV1Manifest(raw json.RawMessage) (time.Time, bool) {
	if len(raw) == 0 {
		return time.Time{}, false
	}
	var m struct {
		History []struct {
			Created         string `json:"created"`
			V1Compatibility string `json:"v1Compatibility"`
		} `json:"history"`
	}
	if err := json.Unmarshal(raw, &m); err != nil || len(m.History) == 0 {
		return time.Time{}, false
	}
	head := m.History[0]

	var candidates []string
	if head.V1Compatibility != "" {
		var inner struct {
			Created string `json:"created"`
		}
		if err := json.Unmarshal([]byte(head.V1Compatibility), &inner); err == nil {
			candidates = append(candidates, inner.Created)
		}
	}
	candidates = append(candidates, head.Created)

	for _, c := range candidates {
		ts, err := time.Parse(time.RFC3339, c)
		if err != nil {
			continue
		}
		// 早于 Unix 纪元的时间是垃圾值（Docker 对某些镜像会写 0001-01-01），
		// 宁可给空，也不给一个看着像时间的假时间。
		if ts.Before(time.Unix(0, 0)) {
			return time.Time{}, false
		}
		return ts, true
	}
	return time.Time{}, false
}

// sortTagsByTime 把**有时间的排前面**（时间倒序），没时间的按名字倒序垫后。
//
// 为什么没时间时用名字倒序：版本号形如 1.2.0.3406，同一个前缀下倒序能把大号排前，
// 比正序更接近"新的在前"的直觉。它**只是兜底**，不代表任何时间语义 ——
// 界面必须标明这一列到底是什么。
func sortTagsByTime(tags []HarborTag) {
	sort.SliceStable(tags, func(i, j int) bool {
		a, b := tags[i], tags[j]
		ak, bk := !a.Time.IsZero(), !b.Time.IsZero()
		if ak != bk {
			return ak
		}
		if ak && !a.Time.Equal(b.Time) {
			return a.Time.After(b.Time)
		}
		return a.Name > b.Name
	})
}

// harborTime 解析 Harbor 的时间字段，两种编码都认：
// v2 的 artifacts 接口给 RFC3339 字符串（"2026-10-14T02:27:54.855Z"），
// 个别版本/网关会退化成 unix 秒。解析不出来就返回 false，绝不拿当前时间凑。
func harborTime(raw json.RawMessage) (time.Time, bool) {
	if len(raw) == 0 {
		return time.Time{}, false
	}
	var s string
	if json.Unmarshal(raw, &s) == nil && strings.TrimSpace(s) != "" {
		if ts, err := time.Parse(time.RFC3339, s); err == nil {
			return ts, true
		}
	}
	var n float64
	if json.Unmarshal(raw, &n) == nil && n > 0 {
		return time.Unix(int64(n), 0), true
	}
	return time.Time{}, false
}

// getJSON 发一次 GET 并把 JSON 解到 out。返回 HTTP 状态码 ——
// 401/403/404 都是**有信息量的答案**，不能笼统当错误丢掉。
// getJSONWithTotal 同 getJSON，但额外带出 X-Total-Count。
//
// 为什么需要它：Harbor v2 的分页接口把**真实总数**放在这个响应头里，
// 而响应体只有当前页。早先 `listTagsV2` 拿 len(out) 当 total ——
// 那其实是"本页条数"，分页器会以为只有一页（v2.15 上尤其明显）。
func (c *HarborCore) getJSONWithTotal(ctx context.Context, path string, out any) (int, int, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, c.base+path, nil)
	if err != nil {
		return 0, 0, fmt.Errorf("构造请求失败：%w", err)
	}
	req.Header.Set("Accept", "application/json")
	if c.username != "" || c.password != "" {
		req.SetBasicAuth(c.username, c.password)
	}
	resp, err := c.client.Do(req)
	if err != nil {
		return 0, 0, UpstreamError("Harbor", err)
	}
	defer resp.Body.Close()

	body, _ := io.ReadAll(io.LimitReader(resp.Body, 8<<20))
	total := -1
	if v := strings.TrimSpace(resp.Header.Get("X-Total-Count")); v != "" {
		if n, perr := strconv.Atoi(v); perr == nil {
			total = n
		}
	}
	if resp.StatusCode >= 400 {
		return resp.StatusCode, total, nil
	}
	if out == nil {
		return resp.StatusCode, total, nil
	}
	if err := json.Unmarshal(body, out); err != nil {
		return resp.StatusCode, total, fmt.Errorf("解析 %s 的响应失败（不是 Harbor JSON？）：%w", path, err)
	}
	return resp.StatusCode, total, nil
}

func (c *HarborCore) getJSON(ctx context.Context, path string, out any) (int, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, c.base+path, nil)
	if err != nil {
		return 0, fmt.Errorf("构造请求失败：%w", err)
	}
	req.Header.Set("Accept", "application/json")
	if c.username != "" || c.password != "" {
		req.SetBasicAuth(c.username, c.password)
	}
	resp, err := c.client.Do(req)
	if err != nil {
		return 0, UpstreamError("Harbor", err)
	}
	defer resp.Body.Close()

	body, _ := io.ReadAll(io.LimitReader(resp.Body, 8<<20))
	if resp.StatusCode >= 400 {
		return resp.StatusCode, nil // 状态码本身就是结论，交给调用方翻译
	}
	if out == nil {
		return resp.StatusCode, nil
	}
	if err := json.Unmarshal(body, out); err != nil {
		return resp.StatusCode, fmt.Errorf("解析 %s 的响应失败（不是 Harbor JSON？）：%w", path, err)
	}
	return resp.StatusCode, nil
}

// SplitImageRepo 把镜像路径拆成 (project, repo)。
//
// `es-repo:5000/escloud/aioai` → (escloud, aioai)；
// `es-repo:5000/escloud/sub/aioai` → (escloud, sub/aioai)。
// 少于两段（没有项目名）时返回错误，而不是猜一个 —— 猜错会去读别的项目的仓库。
func SplitImageRepo(imagePath string) (string, string, error) {
	p := strings.Trim(strings.TrimSpace(imagePath), "/")
	if i := strings.IndexByte(p, ':'); i >= 0 && !strings.Contains(p[:i], "/") {
		p = p[i+1:] // 去掉 registry 的 host:port
	}
	i := strings.IndexByte(p, '/')
	if i <= 0 || i == len(p)-1 {
		return "", "", fmt.Errorf("镜像路径 %q 里没有「项目/仓库」两段，无法定位 Harbor 仓库", imagePath)
	}
	return p[:i], p[i+1:], nil
}
