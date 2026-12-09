# 贡献指南

感谢您对 RidgeRiceTalk 的关注！本文档指导如何参与项目开发。

## 开发环境搭建

### 系统要求

- **Go**：1.25+（推荐 1.25.10）
- **Node.js**：20+（用于前端构建）
- **PostgreSQL**：16+（生产数据库，开发可用 SQLite）
- **FFmpeg**：6+（音频处理）
- **Git**：2.30+

### 本地启动

```bash
# 1. 克隆仓库
git clone https://github.com/<your-fork>/ridgericetalk.git
cd ridgericetalk

# 2. 后端依赖
cd server
go mod download

# 3. 配置环境变量
cp .env.example .env
# 按需修改 .env（数据库连接、LiveKit 等）

# 4. 启动后端（开发模式）
go run cmd/server/main.go
# 或使用启动脚本
./scripts/start-server.sh      # Linux/macOS
./scripts/start-server.ps1     # Windows

# 5. 前端开发（可选；网页版 voice 已归档停更，仅管理后台）
cd ../web/admin && npm ci && npm run dev    # Admin 前端
```

### 数据库迁移

```bash
# 应用所有迁移
go run cmd/migrate/main.go up

# 回滚最后一次迁移
go run cmd/migrate/main.go down 1

# 查看当前版本
go run cmd/migrate/main.go version
```

## 提交规范

项目遵循 [Conventional Commits](https://www.conventionalcommits.org/) 规范：

```
<type>(<scope>): <description>

[optional body]

[optional footer]
```

### Type

| Type | 说明 |
|------|------|
| `feat` | 新功能 |
| `fix` | Bug 修复 |
| `docs` | 文档变更 |
| `style` | 代码格式（不影响功能） |
| `refactor` | 重构（非新增功能、非修复） |
| `perf` | 性能优化 |
| `test` | 测试相关 |
| `chore` | 构建/工具/依赖变更 |
| `ci` | CI 配置变更 |
| `revert` | 回滚提交 |

### 示例

```
feat(voice): add noise suppression toggle
fix(admin): correct user list pagination
docs(deploy): update bare-metal section
chore(deps): bump livekit-go-sdk to v1.8.2
```

## PR 流程

1. **Fork** 仓库到您的 GitHub 账户
2. **创建分支**：`git checkout -b feat/your-feature`（从 `develop` 或 `main`）
3. **提交变更**：遵循上述提交规范，保持 commit 粒度合理
4. **推送分支**：`git push origin feat/your-feature`
5. **创建 PR**：目标分支为 `develop`（或 `main`），填写 PR 模板
6. **代码审查**：等待维护者 review，及时响应反馈
7. **合并**：审查通过后合并

### PR 要求

- ✅ 通过所有 CI 检查（lint、test、build）
- ✅ 新功能需附带测试（`*_test.go`）
- ✅ 修改 API 需同步更新 `openapi.yaml`
- ✅ 破坏性变更需在 PR 描述中标注 `BREAKING CHANGE`
- ✅ 保持 diff 粒度合理（单 PR 聚焦单一目的）

## 测试要求

```bash
# 后端测试
cd server
go test ./...                    # 全部测试
go test ./internal/auth/... -v   # 指定包
go test -race ./...              # 竞态检测

# 前端构建验证（网页版 voice 已归档停更，仅 admin）
cd web/admin && npm run build
```

## 代码风格

- **Go**：遵循 [Effective Go](https://go.dev/doc/effective_go)，使用 `gofmt` / `goimports`
- **前端**：TypeScript + ESLint + Prettier
- **Shell**：`shellcheck` 校验
- **YAML**：2 空格缩进

## 目录结构

```
ridgericetalk/
├── server/             # Go 后端
│   ├── cmd/            # 入口（server、migrate）
│   ├── internal/       # 内部包（auth、channel、voice 等）
│   ├── features/       # 功能模块（whiteboard、minigames 等）
│   ├── middleware/     # Gin 中间件
│   └── scripts/        # 部署/启动脚本
├── web/
│   ├── admin/          # Admin 前端（网页版 voice 已归档 2026-09-09）
│   └── shared/         # 跨端共享代码源
├── 文档/               # 项目文档
└── .github/workflows/  # CI/CD
```

## 联系方式

- **Bug 报告 / 功能建议**：[GitHub Issues](https://github.com/your-org/ridgericetalk/issues)
- **安全问题**：参见 [SECURITY.md](SECURITY.md)
- **讨论**：[GitHub Discussions](https://github.com/your-org/ridgericetalk/discussions)

---

再次感谢您的贡献！
