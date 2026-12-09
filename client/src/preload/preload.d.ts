declare global {
    interface Window {
        electronAPI: {
            minimizeWindow: () => void;
            maximizeWindow: () => void;
            closeWindow: () => void;
            /** B2/M13 外链出口：主进程校验 http/https 白名单后 shell.openExternal */
            openExternal: (url: string) => Promise<{ ok: boolean }>;
            sendNotification: (title: string, body: string) => void;
            loadServers: () => Promise<{
                id: string;
                name: string;
                url: string;
            }[]>;
            saveServers: (servers: {
                id: string;
                name: string;
                url: string;
            }[]) => Promise<void>;
            loadCreds: () => Promise<Record<string, {
                email?: string;
                password?: string;
                token?: string;
                refreshToken?: string;
                rememberMe?: boolean;
                autoLogin?: boolean;
            }>>;
            saveCreds: (creds: Record<string, unknown>) => Promise<void>;
            clearCreds: (serverUrl: string) => Promise<void>;
            getLoginItemSettings: () => Promise<{
                openAtLogin: boolean;
            }>;
            setLoginItem: (openAtLogin: boolean) => Promise<void>;
            /** S-2 多设备标识：本机设备信息（hostname 作 deviceName，登录/refresh 时上报） */
            getDeviceInfo: () => Promise<{
                hostname: string;
                platform: string;
            }>;
            onWindowStateChanged: (callback: (state: string) => void) => () => void;
            onOpenSettings: (callback: () => void) => () => void;
            onGlobalShortcut: (callback: (action: string) => void) => () => void;
            onTrayToggleMic: (callback: () => void) => () => void;
            onTrayToggleSpeaker: (callback: () => void) => () => void;
            isWireGuardAvailable: () => Promise<boolean>;
            getWireGuardStatus: () => Promise<{
                installed: boolean;
                running: boolean;
                localIp?: string;
                error?: string;
            }>;
            connectWireGuard: (config: unknown) => Promise<{
                success: boolean;
                error?: string;
            }>;
            disconnectWireGuard: () => Promise<{
                success: boolean;
                error?: string;
            }>;
            getWireGuardDiagnostics: () => Promise<string>;
            // EasyTier Virtual Network（DES-2026-0731-02）
            isEasyTierAvailable: () => Promise<boolean>;
            /**
             * 查询连接状态。除 running/pid/virtualIp 外，可能包含链路质量字段
             * （natType/link/peers）——全部可选，"软呈现"：缺失即不渲染。
             */
            getEasyTierStatus: () => Promise<{
                running: boolean;
                pid?: number;
                virtualIp?: string;
                error?: string;
                /** 本机 NAT 类型（UDP），可能缺失 */
                natType?: string;
                /** 本机链路质量摘要，可能缺失 */
                link?: {
                    natType?: string;
                    tcpNatType?: string;
                    rxBps?: number;
                    txBps?: number;
                    peerCount?: number;
                };
                /** 各 peer 的链路质量，可能缺失 */
                peers?: Array<{
                    peerId?: number;
                    hostname?: string;
                    ip?: string;
                    latMs?: number;
                    lossRate?: number;
                    cost?: number;
                    tunnelProto?: string;
                    natType?: string;
                    rxBps?: number;
                    txBps?: number;
                    rxBytes?: number;
                    txBytes?: number;
                }>;
            }>;
            connectEasyTier: (config: unknown) => Promise<{
                success: boolean;
                error?: string;
            }>;
            disconnectEasyTier: () => Promise<{
                success: boolean;
                error?: string;
            }>;
            getEasyTierDiagnostics: () => Promise<string>;
            selectDirectory: () => Promise<string | null>;
            readDirectoryFiles: (dirPath: string) => Promise<{ name: string; size: number; mtime: string }[]>;
            readLocalFile: (dirPath: string, fileName: string) => Promise<Uint8Array | null>;
            writeFileToPath: (dirPath: string, fileName: string, data: ArrayBuffer) => Promise<boolean>;
            remoteControl: {
                start: () => Promise<{ active: boolean }>;
                stop: () => Promise<{ active: boolean }>;
                status: () => Promise<{ active: boolean }>;
                move: (x: number, y: number) => Promise<void>;
                button: (button: 'left' | 'right' | 'middle', isDown: boolean) => Promise<void>;
                scroll: (deltaY: number) => Promise<void>;
                keyTap: (keyCode: number) => Promise<void>;
                keyEvent: (keyCode: number, isDown: boolean) => Promise<void>;
                onEnded: (callback: (reason: string) => void) => () => void;
            };
        };
    }
}
export {};
