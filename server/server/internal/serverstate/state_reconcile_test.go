package serverstate

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"

	"ridgericetalk/internal/config"
)

// TestDefaultNetworkConfigUsesPublicAddress verifies FIX-20261208-01: the
// pre-bootstrap defaults follow the deployment address instead of hardcoding
// HTTPS, so /server/info never advertises https://<private-ip>:443.
func TestDefaultNetworkConfigUsesPublicAddress(t *testing.T) {
	t.Setenv("RRT_PUBLIC_ADDRESS", "http://203.0.113.10:8080")
	t.Setenv("RRT_LIVEKIT_PUBLIC_URL", "ws://203.0.113.10:7880")

	nc := DefaultNetworkConfig()
	if nc.ExternalHost != "203.0.113.10" {
		t.Fatalf("expected host from RRT_PUBLIC_ADDRESS, got %q", nc.ExternalHost)
	}
	if nc.UseHTTPS {
		t.Fatal("expected HTTP scheme from RRT_PUBLIC_ADDRESS")
	}
	if nc.ExternalHTTPPort != 8080 {
		t.Fatalf("expected HTTP port 8080, got %d", nc.ExternalHTTPPort)
	}
	if nc.ExternalLiveKitWSPort != 7880 {
		t.Fatalf("expected LiveKit WS port 7880, got %d", nc.ExternalLiveKitWSPort)
	}
}

func TestHostFromPublicAddress(t *testing.T) {
	cases := []struct {
		addr       string
		wantHost   string
		wantScheme string
		wantPort   int
		wantOK     bool
	}{
		{"http://203.0.113.10:8080", "203.0.113.10", "http", 8080, true},
		{"https://voice.example.com", "voice.example.com", "https", 0, true},
		{"203.0.113.10:9090", "203.0.113.10", "http", 9090, true},
		{"", "", "", 0, false},
		{"   ", "", "", 0, false},
	}
	for _, tc := range cases {
		host, scheme, port, ok := HostFromPublicAddress(tc.addr)
		if ok != tc.wantOK || host != tc.wantHost || scheme != tc.wantScheme || port != tc.wantPort {
			t.Errorf("HostFromPublicAddress(%q) = (%q,%q,%d,%v), want (%q,%q,%d,%v)",
				tc.addr, host, scheme, port, ok, tc.wantHost, tc.wantScheme, tc.wantPort, tc.wantOK)
		}
	}
}

// TestReconcilePublicAddressFromStaleState reproduces the field failure:
// server-state.json persisted the private NIC address with useHttps=true while
// .env.production says http://<public>:8080. NewManager must correct host,
// scheme and default ports, and persist the correction.
func TestReconcilePublicAddressFromStaleState(t *testing.T) {
	tmp := t.TempDir()
	stale := persistedState{
		Initialized: true,
		Network: NetworkConfig{
			ExternalHost:           "10.0.0.8",
			ExternalHTTPPort:       443,
			ExternalLiveKitWSPort:  443,
			ExternalMediaUDPPort:   7882,
			ExternalAdminPort:      9090,
			ExternalLiveKitTCPPort: 7881,
			UseHTTPS:               true,
			WebVoiceEnabled:        true,
			ClientAccessEnabled:    true,
		},
	}
	data, err := json.MarshalIndent(stale, "", "  ")
	if err != nil {
		t.Fatalf("marshal stale state: %v", err)
	}
	if err := os.WriteFile(filepath.Join(tmp, "server-state.json"), data, 0o600); err != nil {
		t.Fatalf("write stale state: %v", err)
	}

	cfg := config.DefaultConfig()
	cfg.LocalDataPath = tmp
	cfg.PublicAddress = "http://203.0.113.10:8080"
	cfg.LiveKitPublicURL = "ws://203.0.113.10:7880"

	m, err := NewManager(cfg)
	if err != nil {
		t.Fatalf("new manager: %v", err)
	}
	nc := m.Network()
	if nc.ExternalHost != "203.0.113.10" {
		t.Fatalf("expected reconciled host, got %q", nc.ExternalHost)
	}
	if nc.UseHTTPS {
		t.Fatal("expected reconciled useHttps=false")
	}
	if nc.ExternalHTTPPort != 8080 {
		t.Fatalf("expected reconciled HTTP port 8080, got %d", nc.ExternalHTTPPort)
	}
	if nc.ExternalLiveKitWSPort != 7880 {
		t.Fatalf("expected reconciled LiveKit WS port 7880, got %d", nc.ExternalLiveKitWSPort)
	}

	// Correction must be persisted so /server/info and the admin panel agree
	// after the next restart even if RRT_PUBLIC_ADDRESS changes later.
	reloaded, err := NewManager(cfg)
	if err != nil {
		t.Fatalf("reload manager: %v", err)
	}
	if reloaded.Network().ExternalHost != "203.0.113.10" {
		t.Fatalf("expected persisted reconciled host, got %q", reloaded.Network().ExternalHost)
	}
}

// TestReconcileKeepsExplicitPublicHost verifies an admin-configured public
// host/domain is not overwritten by RRT_PUBLIC_ADDRESS.
func TestReconcileKeepsExplicitPublicHost(t *testing.T) {
	tmp := t.TempDir()
	state := persistedState{
		Initialized: true,
		Network: NetworkConfig{
			ExternalHost:           "voice.example.com",
			ExternalHTTPPort:       443,
			ExternalLiveKitWSPort:  443,
			ExternalMediaUDPPort:   7882,
			ExternalAdminPort:      9090,
			ExternalLiveKitTCPPort: 7881,
			UseHTTPS:               true,
			WebVoiceEnabled:        true,
			ClientAccessEnabled:    true,
		},
	}
	data, _ := json.MarshalIndent(state, "", "  ")
	if err := os.WriteFile(filepath.Join(tmp, "server-state.json"), data, 0o600); err != nil {
		t.Fatalf("write state: %v", err)
	}

	cfg := config.DefaultConfig()
	cfg.LocalDataPath = tmp
	cfg.PublicAddress = "http://203.0.113.10:8080"

	m, err := NewManager(cfg)
	if err != nil {
		t.Fatalf("new manager: %v", err)
	}
	if got := m.Network().ExternalHost; got != "voice.example.com" {
		t.Fatalf("explicit public host must be kept, got %q", got)
	}
}
