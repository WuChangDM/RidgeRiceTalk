package auth

import (
	"os"
	"path/filepath"
	"runtime"
	"testing"
	"time"

	"ridgericetalk/internal/config"
	"ridgericetalk/internal/model"
	"ridgericetalk/tests/testutil"
)

// DES-20261205-01 S6（审计 F-06/F-07）：bootstrap token 文件路径、吊销与轮换。

// newBootstrapSvc 建一个 LocalDataPath 指向临时目录的 auth 服务（隔离磁盘副作用）。
func newBootstrapSvc(t *testing.T) (*Service, *config.Config, string) {
	t.Helper()
	dir := t.TempDir()
	cfg := testConfig()
	cfg.LocalDataPath = dir
	svc := NewService(testutil.MustSetupTestDB(), cfg)
	return svc, cfg, filepath.Join(dir, ".bootstrap_token")
}

func validTokenCount(t *testing.T, s *Service) int64 {
	t.Helper()
	ok, err := s.GetBootstrapStatus()
	if err != nil {
		t.Fatalf("GetBootstrapStatus: %v", err)
	}
	if !ok {
		return 0
	}
	var n int64
	now := time.Now().UTC()
	if err := s.db.Model(&model.AdminBootstrapToken{}).
		Where("used = ? AND (expires_at IS NULL OR expires_at > ?)", false, now).
		Count(&n).Error; err != nil {
		t.Fatalf("count: %v", err)
	}
	return n
}

// 性质 1（F-07 第三重）：token 被使用后，明文文件必须真的被删除 —— 且删的是
// LocalDataPath 下的那个文件（此前写死 "./storage/…"，部署目录下永远删不到）。
func TestBootstrapToken_FileRemovedOnUse_AtConfiguredDataPath(t *testing.T) {
	svc, _, tokenFile := newBootstrapSvc(t)

	tok, err := svc.CreateBootstrapToken()
	if err != nil {
		t.Fatalf("CreateBootstrapToken: %v", err)
	}
	if err := os.WriteFile(tokenFile, []byte(tok), 0600); err != nil {
		t.Fatalf("write token file: %v", err)
	}
	// 哨兵：旧实现会误删的相对路径位置（若它与配置路径不同）—— 必须原样保留
	legacyPath := filepath.Join(".", "storage", ".bootstrap_token")
	legacyTouched := false
	if rp, err := filepath.Abs(legacyPath); err == nil {
		if rp != tokenFile {
			_ = os.MkdirAll(filepath.Dir(rp), 0700)
			if err := os.WriteFile(rp, []byte("sentinel"), 0600); err == nil {
				legacyTouched = true
				defer func() { _ = os.Remove(rp) }()
			}
		}
	}

	if err := svc.ValidateBootstrapToken(tok); err != nil {
		t.Fatalf("ValidateBootstrapToken: %v", err)
	}
	if _, err := os.Stat(tokenFile); !os.IsNotExist(err) {
		t.Fatalf("token file should be removed after use, stat err = %v", err)
	}
	if legacyTouched {
		if b, err := os.ReadFile(legacyPath); err != nil || string(b) != "sentinel" {
			t.Errorf("ValidateBootstrapToken must not touch the legacy relative path; got %q, %v", string(b), err)
		}
	}
}

// 性质 2（核心不变量）：文件**存在**时，轮换函数必须零动作 ——
// 正常重启绝不能把一枚仍然有效的 token 吊销掉。
func TestBootstrapToken_RotateNoopWhenFileExists(t *testing.T) {
	svc, _, tokenFile := newBootstrapSvc(t)

	tok, err := svc.CreateBootstrapToken()
	if err != nil {
		t.Fatalf("CreateBootstrapToken: %v", err)
	}
	if err := os.WriteFile(tokenFile, []byte(tok), 0600); err != nil {
		t.Fatalf("write: %v", err)
	}
	before := validTokenCount(t, svc)

	newTok, revoked, done, err := svc.RotateBootstrapTokenIfFileMissing()
	if err != nil || done || revoked != 0 || newTok != "" {
		t.Fatalf("expected no-op, got newTok=%q revoked=%d done=%v err=%v", newTok, revoked, done, err)
	}
	if got := validTokenCount(t, svc); got != before {
		t.Fatalf("valid token count changed: %d -> %d", before, got)
	}
	// 原 token 仍然可用（未被吊销）
	if err := svc.VerifyBootstrapToken(tok); err != nil {
		t.Fatalf("original token must stay valid when file exists: %v", err)
	}
}

// 性质 3（F-07 死路的修复点）：文件缺失 + DB 有有效 token →
// 旧 token 被吊销（不可再验证）、新 token 写入文件且可用。
// 这正是「泄漏处置：删文件 + 重启」指引承诺的行为。
func TestBootstrapToken_RotateWhenFileMissing_RevokesOldAndIssuesNew(t *testing.T) {
	svc, _, tokenFile := newBootstrapSvc(t)

	leaked, err := svc.CreateBootstrapToken()
	if err != nil {
		t.Fatalf("CreateBootstrapToken: %v", err)
	}
	// 模拟管理员按指引删除了文件（不写文件即等价于「文件不在」）

	newTok, revoked, done, err := svc.RotateBootstrapTokenIfFileMissing()
	if err != nil || !done {
		t.Fatalf("expected rotation, got done=%v err=%v", done, err)
	}
	if revoked != 1 {
		t.Fatalf("expected exactly 1 revoked, got %d", revoked)
	}
	if newTok == "" || newTok == leaked {
		t.Fatalf("expected a fresh non-empty token; newTok empty=%v sameAsLeaked=%v", newTok == "", newTok == leaked)
	}
	// 旧（泄漏的）token 已失效
	if err := svc.VerifyBootstrapToken(leaked); err == nil {
		t.Fatal("leaked token must NOT verify after rotation")
	}
	// 新 token 可验证、可使用
	if err := svc.VerifyBootstrapToken(newTok); err != nil {
		t.Fatalf("new token must verify: %v", err)
	}
	// 文件内容就是新 token，权限 0600
	b, err := os.ReadFile(tokenFile)
	if err != nil {
		t.Fatalf("read token file: %v", err)
	}
	if string(b) != newTok {
		t.Fatalf("token file content mismatch")
	}
	// 权限 0600：Windows 不实现 Unix 权限位（Go 的 0600 在 Windows 上由系统决定，
	// 实测为 0666），该断言只在类 Unix 平台有意义。
	if runtime.GOOS != "windows" {
		if fi, err := os.Stat(tokenFile); err != nil || fi.Mode().Perm() != 0600 {
			t.Errorf("token file perm = %v, err = %v; want 0600", fi.Mode().Perm(), err)
		}
	} else {
		t.Log("permission-bit check skipped on windows (not implemented by the OS)")
	}
	// DB 中有效 token 恰为 1 枚（旧的已吊销）
	if got := validTokenCount(t, svc); got != 1 {
		t.Fatalf("expected exactly 1 valid token after rotation, got %d", got)
	}
	// 用掉新 token 后文件再次被删除
	if err := svc.ValidateBootstrapToken(newTok); err != nil {
		t.Fatalf("use new token: %v", err)
	}
	if _, err := os.Stat(tokenFile); !os.IsNotExist(err) {
		t.Fatalf("token file should be removed after use, stat err = %v", err)
	}
}

// 性质 4：多枚有效 token + 文件缺失 → 全部吊销，只留一枚新的。
func TestBootstrapToken_RotateRevokesAllValidTokens(t *testing.T) {
	svc, _, tokenFile := newBootstrapSvc(t)

	var olds []string
	for i := 0; i < 3; i++ {
		tok, err := svc.CreateBootstrapToken()
		if err != nil {
			t.Fatalf("CreateBootstrapToken #%d: %v", i, err)
		}
		olds = append(olds, tok)
	}
	_ = tokenFile
	_, revoked, done, err := svc.RotateBootstrapTokenIfFileMissing()
	if err != nil || !done || revoked != 3 {
		t.Fatalf("expected 3 revoked, got revoked=%d done=%v err=%v", revoked, done, err)
	}
	for i, old := range olds {
		if err := svc.VerifyBootstrapToken(old); err == nil {
			t.Errorf("old token #%d must be revoked", i)
		}
	}
	if got := validTokenCount(t, svc); got != 1 {
		t.Fatalf("expected 1 valid token, got %d", got)
	}
}

// 性质 5：轮换不触碰「已使用」与「已过期」的历史行（它们本来就不算有效；
// 过期行不应被改写，保持审计可读）。
func TestBootstrapToken_RotateLeavesUsedAndExpiredRowsAlone(t *testing.T) {
	svc, _, _ := newBootstrapSvc(t)

	// 已使用
	used, err := svc.CreateBootstrapToken()
	if err != nil {
		t.Fatalf("create used: %v", err)
	}
	if err := svc.ValidateBootstrapToken(used); err != nil {
		t.Fatalf("consume: %v", err)
	}
	var usedRow model.AdminBootstrapToken
	if err := svc.db.Where("used = ?", true).First(&usedRow).Error; err != nil {
		t.Fatalf("load used row: %v", err)
	}
	usedExpiry := *usedRow.ExpiresAt

	// 已过期（未使用）
	expired, err := svc.CreateBootstrapToken()
	if err != nil {
		t.Fatalf("create expired: %v", err)
	}
	past := time.Now().UTC().Add(-48 * time.Hour)
	if err := svc.db.Model(&model.AdminBootstrapToken{}).
		Where("token_hash <> ?", usedRow.TokenHash).
		Updates(map[string]interface{}{"expires_at": past}).Error; err != nil {
		t.Fatalf("force expire: %v", err)
	}
	var expiredRow model.AdminBootstrapToken
	if err := svc.db.Where("token_hash <> ?", usedRow.TokenHash).First(&expiredRow).Error; err != nil {
		t.Fatalf("load expired row: %v", err)
	}
	expiredExpiry := *expiredRow.ExpiresAt

	// 此时无有效 token：轮换（文件缺失）吊销 0 枚，发 1 枚新的
	_, revoked, done, err := svc.RotateBootstrapTokenIfFileMissing()
	if err != nil || !done {
		t.Fatalf("expected rotation, done=%v err=%v", done, err)
	}
	if revoked != 0 {
		t.Fatalf("expected 0 revoked (no valid tokens existed), got %d", revoked)
	}
	if err := svc.db.First(&usedRow, "id = ?", usedRow.ID).Error; err != nil {
		t.Fatalf("reload used: %v", err)
	}
	if !usedRow.ExpiresAt.Equal(usedExpiry) {
		t.Errorf("used row expiry was modified")
	}
	if err := svc.db.First(&expiredRow, "id = ?", expiredRow.ID).Error; err != nil {
		t.Fatalf("reload expired: %v", err)
	}
	if !expiredRow.ExpiresAt.Equal(expiredExpiry) {
		t.Errorf("expired row expiry was modified")
	}
	if err := svc.VerifyBootstrapToken(expired); err == nil {
		t.Error("expired token must not verify")
	}
}

// 性质 6：非默认 LocalDataPath —— 写/删/轮换都以它为准（部署脚本的 STORAGE_DIR 可自定义）。
func TestBootstrapToken_RespectsCustomLocalDataPath(t *testing.T) {
	svc, cfg, tokenFile := newBootstrapSvc(t)
	if cfg.LocalDataPath == "./storage" {
		t.Fatal("test setup must use a non-default LocalDataPath")
	}
	if got := svc.bootstrapTokenFile(); got != tokenFile {
		t.Fatalf("bootstrapTokenFile = %q, want %q", got, tokenFile)
	}
	tok, err := svc.CreateBootstrapToken()
	if err != nil {
		t.Fatalf("create: %v", err)
	}
	if err := svc.ValidateBootstrapToken(tok); err != nil {
		t.Fatalf("use: %v", err)
	}
	// 用掉之后不应有任何文件落在默认相对路径上
	if _, err := os.Stat(filepath.Join(".", "storage", ".bootstrap_token")); err == nil {
		_ = os.Remove(filepath.Join(".", "storage", ".bootstrap_token"))
		t.Error("a token file appeared under the default relative path despite custom LocalDataPath")
	}
}
