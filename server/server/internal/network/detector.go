// Package network provides network environment detection for the server,
// including local addresses, public IP, IPv6, and UPnP capability.
package network

import (
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"regexp"
	"strings"
	"time"
)

// DetectionResult contains the detected network environment information.
type DetectionResult struct {
	LocalIPv4s    []string `json:"localIpv4s"`
	LocalIPv6s    []string `json:"localIpv6s"`
	PublicIPv4    string   `json:"publicIpv4"`
	PublicIPv6    string   `json:"publicIpv6"`
	UPnPSupported bool     `json:"upnpSupported"`
	UPnPError     string   `json:"upnpError,omitempty"`
}

// defaultPublicIPServices 是公网 IPv4 探测服务列表（按可达性排序）。
// FIX-20261208-01：此前只请求 api.ipify.org —— 国内网络常不可达，探测失败后
// 管理后台“自动探测网络”回退到本机内网网卡地址，进而把内网 IP + HTTPS 写进
// server-state.json，客户端收到 https://<内网IP>:8080 的不可用地址（真机实证）。
// 现改为多服务依次尝试，优先国内可直连的端点；每个请求单独超时。
// 返回格式兼容：纯文本 IP、JSON {"ip":...}、Cloudflare cdn-cgi/trace 的
// key=value 行、ipip.net 的中文句子 —— 均由 extractPublicIPv4 统一解析。
var defaultPublicIPServices = []string{
	"https://ipv4.icanhazip.com",
	"https://ifconfig.co/ip",
	"https://api.ip.sb/ip",
	"https://ip-api.com/line/?fields=query",
	"https://api.ipify.org?format=json",
	"https://ifconfig.me/ip",
	"https://www.cloudflare.com/cdn-cgi/trace",
	"https://myip.ipip.net",
}

// publicIPRequestTimeout 是单个探测服务的超时。多服务串行，总耗时上限
// 约为 len(services) × timeout；3 秒足以覆盖国内直连服务，也不会让后台
// “自动探测网络”按钮等太久。
const publicIPRequestTimeout = 3 * time.Second

var ipv4Pattern = regexp.MustCompile(`\b((?:[0-9]{1,3}\.){3}[0-9]{1,3})\b`)

// Detector detects network environment.
type Detector struct {
	publicIPURLs []string
	httpClient   *http.Client
}

// NewDetector creates a new network detector.
func NewDetector() *Detector {
	return &Detector{
		publicIPURLs: append([]string(nil), defaultPublicIPServices...),
		httpClient: &http.Client{
			Timeout: publicIPRequestTimeout,
		},
	}
}

// NewDetectorWithURL creates a detector with a single custom public IP
// detection URL. Used by tests and by deployments that pin one endpoint.
func NewDetectorWithURL(url string) *Detector {
	d := NewDetector()
	d.publicIPURLs = []string{url}
	return d
}

// Detect runs all network detection checks.
func (d *Detector) Detect() (*DetectionResult, error) {
	result := &DetectionResult{}

	localAddrs, err := getLocalAddresses()
	if err != nil {
		return nil, fmt.Errorf("get local addresses: %w", err)
	}
	result.LocalIPv4s = localAddrs.v4
	result.LocalIPv6s = localAddrs.v6

	publicIPv4, err := d.detectPublicIPv4()
	if err != nil {
		result.PublicIPv4 = ""
	} else {
		result.PublicIPv4 = publicIPv4
	}

	publicIPv6, err := detectPublicIPv6()
	if err != nil {
		result.PublicIPv6 = ""
	} else {
		result.PublicIPv6 = publicIPv6
	}

	upnpSupported, upnpErr := detectUPnP()
	result.UPnPSupported = upnpSupported
	if upnpErr != nil {
		result.UPnPError = upnpErr.Error()
	}

	return result, nil
}

type localAddressResult struct {
	v4 []string
	v6 []string
}

func getLocalAddresses() (*localAddressResult, error) {
	interfaces, err := net.Interfaces()
	if err != nil {
		return nil, err
	}
	result := &localAddressResult{}
	for _, iface := range interfaces {
		if iface.Flags&net.FlagUp == 0 {
			continue
		}
		if iface.Flags&net.FlagLoopback != 0 {
			continue
		}
		addrs, err := iface.Addrs()
		if err != nil {
			continue
		}
		for _, addr := range addrs {
			ipnet, ok := addr.(*net.IPNet)
			if !ok {
				continue
			}
			if ipnet.IP.IsLoopback() {
				continue
			}
			if ipnet.IP.To4() != nil {
				result.v4 = append(result.v4, ipnet.IP.String())
			} else {
				result.v6 = append(result.v6, ipnet.IP.String())
			}
		}
	}
	return result, nil
}

// detectPublicIPv4 依次尝试 publicIPURLs，返回第一个解析出的公网 IPv4。
// 单个服务失败只记录并继续；全部失败时返回最后一个错误（便于排查）。
func (d *Detector) detectPublicIPv4() (string, error) {
	if len(d.publicIPURLs) == 0 {
		return "", fmt.Errorf("no public IP service configured")
	}
	var lastErr error
	for _, url := range d.publicIPURLs {
		ip, err := d.detectPublicIPv4From(url)
		if err == nil {
			return ip, nil
		}
		lastErr = err
	}
	if lastErr == nil {
		lastErr = fmt.Errorf("all public IP services failed")
	}
	return "", lastErr
}

// detectPublicIPv4From 请求单个服务并解析响应。非 200、空响应、解析不出
// 合法公网 IPv4 均视为失败。
func (d *Detector) detectPublicIPv4From(url string) (string, error) {
	resp, err := d.httpClient.Get(url)
	if err != nil {
		return "", err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return "", fmt.Errorf("unexpected status: %d", resp.StatusCode)
	}
	body, err := io.ReadAll(io.LimitReader(resp.Body, 4096))
	if err != nil && len(body) == 0 {
		return "", fmt.Errorf("read body: %w", err)
	}
	ip := extractPublicIPv4(string(body))
	if ip == "" {
		return "", fmt.Errorf("no public IPv4 in response")
	}
	return ip, nil
}

// extractPublicIPv4 从探测服务的响应体中提取第一个合法公网 IPv4。
// 兼容 JSON / 纯文本 / key=value / 中文句子四类返回格式；拒绝私网、
// 回环、链路本地、组播与未指定地址，避免把错误页里的地址当成公网 IP。
func extractPublicIPv4(body string) string {
	trimmed := strings.TrimSpace(body)
	if trimmed == "" {
		return ""
	}
	if strings.HasPrefix(trimmed, "{") {
		var v struct {
			IP string `json:"ip"`
		}
		if err := json.Unmarshal([]byte(trimmed), &v); err == nil {
			if ip := parsePublicIPv4(v.IP); ip != "" {
				return ip
			}
		}
	}
	for _, candidate := range ipv4Pattern.FindAllString(trimmed, -1) {
		if ip := parsePublicIPv4(candidate); ip != "" {
			return ip
		}
	}
	return ""
}

func parsePublicIPv4(s string) string {
	ip := net.ParseIP(strings.TrimSpace(s))
	if ip == nil {
		return ""
	}
	v4 := ip.To4()
	if v4 == nil {
		return ""
	}
	if ip.IsLoopback() || ip.IsPrivate() || ip.IsLinkLocalUnicast() ||
		ip.IsLinkLocalMulticast() || ip.IsMulticast() || ip.IsUnspecified() {
		return ""
	}
	return v4.String()
}

func detectPublicIPv6() (string, error) {
	// For MVP, detect the first non-loopback, non-link-local IPv6 address.
	interfaces, err := net.Interfaces()
	if err != nil {
		return "", err
	}
	for _, iface := range interfaces {
		if iface.Flags&net.FlagUp == 0 || iface.Flags&net.FlagLoopback != 0 {
			continue
		}
		addrs, err := iface.Addrs()
		if err != nil {
			continue
		}
		for _, addr := range addrs {
			ipnet, ok := addr.(*net.IPNet)
			if !ok {
				continue
			}
			ip := ipnet.IP
			if ip.To4() != nil || ip.IsLoopback() || ip.IsLinkLocalUnicast() || ip.IsLinkLocalMulticast() {
				continue
			}
			return ip.String(), nil
		}
	}
	return "", fmt.Errorf("no public IPv6 address found")
}

// Strategy represents a recommended connectivity / tunneling strategy.
type Strategy struct {
	Method   string `json:"method"`   // upnp | ddns | frp | cloudflare_tunnel | tailscale
	Priority int    `json:"priority"` // 1 = highest
	Reason   string `json:"reason"`   // human-readable explanation
}

// RecommendStrategies returns a prioritized list of connectivity strategies
// based on the detection result. Priority order:
//   - UPnP (public IP + UPnP available)
//   - DDNS (public IP, no UPnP)
//   - FRP / Cloudflare Tunnel (no public IP)
//   - Tailscale (P2P, always offered as a fallback)
func RecommendStrategies(result *DetectionResult) []Strategy {
	strategies := make([]Strategy, 0)
	priority := 1
	hasPublicIPv4 := result != nil && result.PublicIPv4 != ""

	if hasPublicIPv4 && result.UPnPSupported {
		strategies = append(strategies, Strategy{
			Method:   "upnp",
			Priority: priority,
			Reason:   "UPnP 可用，自动端口映射",
		})
		priority++
	} else if hasPublicIPv4 {
		strategies = append(strategies, Strategy{
			Method:   "ddns",
			Priority: priority,
			Reason:   "有公网 IP，可使用 DDNS 绑定域名直连",
		})
		priority++
	} else {
		strategies = append(strategies, Strategy{
			Method:   "frp",
			Priority: priority,
			Reason:   "无公网 IP，可使用 FRP 反向代理穿透",
		})
		priority++
		strategies = append(strategies, Strategy{
			Method:   "cloudflare_tunnel",
			Priority: priority,
			Reason:   "无公网 IP，可使用 Cloudflare Tunnel 免费穿透",
		})
		priority++
	}

	// Tailscale 作为 P2P 方案始终可用
	strategies = append(strategies, Strategy{
		Method:   "tailscale",
		Priority: priority,
		Reason:   "Tailscale 提供 P2P 直连，适合小规模私有部署",
	})

	return strategies
}
