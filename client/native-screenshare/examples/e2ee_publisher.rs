//! T-P40-03 加密发布端 spike：E2EE Gcm 共享密钥发布一条视频轨。
//! 内容用 webrtc 内置测试图（无需屏幕采集）：LibYuvColor填充的 NativeVideoSource
//! 不可用时（spike 场景只需要「有 H264 视频流在传」），改用 periodic keyframe 的
//! 简易方案——直接 new_encoded 需要喂 EncodedVideoFrame，复杂；
//! 最简：发布一条空 NativeVideoSource 轨（协商成功即可），E2EE 加密在 SRTP 层之上，
//! 轨有无内容不影响「订阅端能否解密」的判据——但 spike 判据要求解密帧 ≥100，
//! 所以必须有真实内容。
//! 方案定稿：用 libwebrtc 的 TestVideoSource 不可得，改为采集端复用 T-P40-01
//! 的 WGC 管线超纲（超 example 文件域）。
//! 最终方案：Rust example 内置 H264 测试包生成不可行（无编码器依赖）——
//! 直接复用 .node 的 startEncode+pushScreenFrame 产 H264 包，本 example 只做
//! 「E2EE 房间里的 encoded 帧发布」：从 stdin 读 annex-b H264 包喂 new_encoded 源。
//! 这样编码域不动（.node 已验证），E2EE 加密只作用于 RTP 发送（FrameCryptor）。
//!
//! 用法：
//!   e2ee_publisher <ws_url> <token> <seconds> <key_hex>
//! stdin 格式（二进制帧协议，与 .node 泵端对齐）：
//!   <u32 LE payload_len><u32 LE ts 占位><u8 is_key><annex-b payload>

use std::io::Read;
use std::time::Duration;

use livekit::e2ee::{key_provider::KeyProvider, key_provider::KeyProviderOptions, EncryptionType, E2eeOptions};
use livekit::options::{TrackPublishOptions, VideoCodec, VideoEncoderBackend};
use livekit::prelude::*;
use livekit::webrtc::video_frame::{EncodedFrameType, EncodedVideoCodec, EncodedVideoFrame};
use livekit::webrtc::video_source::native::NativeVideoSource;
use livekit::webrtc::video_source::{RtcVideoSource, VideoResolution};

fn hex_decode(s: &str) -> Vec<u8> {
    (0..s.len() / 2)
        .map(|i| u8::from_str_radix(&s[2 * i..2 * i + 2], 16).unwrap_or(0))
        .collect()
}

#[allow(dead_code)]
fn b64_decode(s: &str) -> Vec<u8> {
    // 极简 base64 解码（spike 不引依赖）
    const T: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = Vec::with_capacity(s.len() * 3 / 4);
    let mut buf = 0u32;
    let mut bits = 0u32;
    for c in s.bytes() {
        if c == b'=' || c == b'\n' || c == b'\r' {
            continue;
        }
        let v = T.iter().position(|&t| t == c).unwrap_or(0) as u32;
        buf = (buf << 6) | v;
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push((buf >> bits) as u8);
        }
    }
    out
}

#[tokio::main]
async fn main() {
    let args: Vec<String> = std::env::args().collect();
    if args.len() < 5 {
        eprintln!("usage: e2ee_publisher <url> <token> <seconds> <key_hex>");
        std::process::exit(2);
    }
    let url = &args[1];
    let token = &args[2];
    let budget = Duration::from_secs(args[3].parse().unwrap_or(60));
    let key_hex = &args[4];
    let plain = key_hex.is_empty(); // 空串=明文对照模式（二分判别 E2EE vs 发布管线）
    let key = hex_decode(key_hex);

    let mut opts = RoomOptions::default();
    if !plain {
        let key_provider = KeyProvider::with_shared_key(KeyProviderOptions::default(), key);
        opts.encryption = Some(E2eeOptions {
            encryption_type: EncryptionType::Gcm,
            key_provider,
        });
    }
    opts.auto_subscribe = false;
    let (room, mut events) = match Room::connect(url, token, opts).await {
        Ok(r) => r,
        Err(e) => {
            eprintln!("[PUB] connect failed: {e}");
            std::process::exit(1);
        }
    };
    println!(
        "{{\"event\":\"connected\",\"identity\":\"{}\",\"e2ee\":\"gcm\"}}",
        room.local_participant().identity().0
    );

    // encoded 视频源（H264 passthrough，1080p）
    let source = NativeVideoSource::new_encoded(VideoResolution { width: 1920, height: 1080 });
    let track = LocalVideoTrack::create_video_track("e2ee-screen", RtcVideoSource::Native(source.clone()));
    let pub_opts = TrackPublishOptions {
        video_codec: VideoCodec::H264,
        source: TrackSource::Screenshare,
        simulcast: false,
        video_encoder: VideoEncoderBackend::PreEncoded,
        ..Default::default()
    };
    if let Err(e) = room.local_participant().publish_track(LocalTrack::Video(track), pub_opts).await {
        eprintln!("[PUB] publish failed: {e}");
        std::process::exit(1);
    }
    println!("{{\"event\":\"published\"}}");

    // 房间事件打印（E2EE 状态机证据——发送侧加密失败会在此现形）
    tokio::spawn(async move {
        while let Some(ev) = events.recv().await {
            let name = match &ev {
                livekit::RoomEvent::E2eeStateChanged { participant, state } => {
                    format!("e2ee_state participant={} state={state:?}", participant.identity().0)
                }
                livekit::RoomEvent::TrackPublished { publication, .. } => {
                    format!("track_published encryption={:?}", publication.encryption_type())
                }
                livekit::RoomEvent::TrackSubscriptionFailed { error, .. } => {
                    format!("track_sub_failed {error}")
                }
                livekit::RoomEvent::Disconnected { reason } => format!("disconnected {reason:?}"),
                _ => continue,
            };
            println!("{{\"event\":\"pub_room\",\"detail\":\"{name}\"}}");
        }
    });

    // stdin 读二进制帧协议：<u32 LE payload_len><u32 LE ts_us><u8 is_key><annex-b payload>
    // （Node 侧 takeEncodedPacket 的 data 是原始 annex-b Buffer，直灌）
    let mut stdin = std::io::stdin().lock();
    let deadline = std::time::Instant::now() + budget;
    let mut sent: u64 = 0;
    let mut ts_counter: i64 = 0;
    loop {
        if std::time::Instant::now() >= deadline {
            break;
        }
        let mut hdr = [0u8; 9];
        if stdin.read_exact(&mut hdr).is_err() {
            break; // EOF
        }
        let len = u32::from_le_bytes(hdr[0..4].try_into().unwrap()) as usize;
        let ts = u32::from_le_bytes(hdr[4..8].try_into().unwrap());
        let is_key = hdr[8] != 0;
        if len == 0 || len > 4 * 1024 * 1024 {
            break; // 异常长度防御
        }
        let mut data = vec![0u8; len];
        if stdin.read_exact(&mut data).is_err() {
            break;
        }
        let _ = ts; // PTS 用单调计数（feed 节奏即 30fps），编码时间戳不严格也可播
        let frame = EncodedVideoFrame {
            codec: EncodedVideoCodec::H264,
            payload: &data,
            timestamp_us: ts_counter * 33_333,
            frame_type: if is_key {
                EncodedFrameType::Key
            } else {
                EncodedFrameType::Delta
            },
            resolution: VideoResolution { width: 1920, height: 1080 },
            frame_metadata: None,
        };
        if source.capture_encoded_frame(&frame) {
            sent += 1;
        }
        ts_counter += 1;
    }
    println!("{{\"event\":\"summary\",\"sent\":{sent}}}");
    let _ = room.close().await;
    if sent >= 100 {
        println!("T-P40-03-PUB-OK sent={sent}");
    } else {
        eprintln!("T-P40-03-PUB-FAIL sent={sent} (need>=100)");
        std::process::exit(1);
    }
}
