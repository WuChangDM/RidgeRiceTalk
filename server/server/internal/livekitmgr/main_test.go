package livekitmgr

import (
	"os"
	"testing"
)

// TestMain 固定节点 IP 探测器：generateConfig 在未显式给 node_ip 时会调用
// 公网探测（多服务、每服务 3 秒超时），单测不应依赖外网。
func TestMain(m *testing.M) {
	detectNodeIPFn = func() (string, error) { return "127.0.0.1", nil }
	os.Exit(m.Run())
}
