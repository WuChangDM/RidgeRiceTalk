//! T-P40-03 RTP 转发能力 + E2EE 视频轨探测 spike（P4-1 前置探测）：
//! (1) RTP/编码域转发：**结论走源码证据链**（见 rtp_conclusion 事件）——
//!    libwebrtc-0.3.44 rtp_receiver.rs L23-46 全导出 = track/stream_ids/streams/
//!    parameters，无 encoded frame sink；且 RtcVideoTrack（video_track.rs L26-31
//!    media_stream_track! 宏）仅 id/enabled/set_enabled/state，无 receiver 访问器；
//!    livekit-0.8.2 RtcSession::subscriber()（rtc_session.rs L889）返回的
//!    PeerTransport 在私有 mod peer_transport（rtc_engine/mod.rs L44）——
//!    **应用侧不可达 RtpReceiver**，parameters() 实测在 livekit 集成下不可行，
//!    本 example 以 API 面清点代替（验收④以源码行号链+结论事件落 JSONL）。
//! (2) E2EE 视频面：RoomOptions { encryption: Some(E2eeOptions {
//!     encryption_type: Gcm, key_provider: with_shared_key }) } 连加密发布端
//!     （两端同 key），验证 H264 单层视频轨 TrackSubscribed+解密帧可收（≥100 帧），
//!     记录 RoomEvent::E2eeStateChanged 事件序列（mod.rs L248-251）。
//!
//! 用法：
//!   e2ee_video_probe <ws_url> <token> <expect_identity> <seconds> [key_hex]

use std::time::{Duration, Instant};

use livekit::prelude::*;
use livekit::e2ee::{key_provider::KeyProvider, key_provider::KeyProviderOptions, EncryptionType, E2eeOptions};
use livekit::RoomOptions;
use livekit::webrtc::video_stream::native::{NativeVideoStream, NativeVideoStreamOptions};
use tokio_stream::StreamExt;

fn hex_decode(s: &str) -> Vec<u8> {
    (0..s.len() / 2)
        .map(|i| u8::from_str_radix(&s[2 * i..2 * i + 2], 16).unwrap_or(0))
        .collect()
}

#[tokio::main]
async fn main() {
    let args: Vec<String> = std::env::args().collect();
    if args.len() < 5 {
        eprintln!("usage: e2ee_video_probe <url> <token> <expect_identity> <seconds> [key_hex]");
        std::process::exit(2);
    }
    let url = &args[1];
    let token = &args[2];
    let _expect = &args[3];
    let budget = Duration::from_secs(args[4].parse().unwrap_or(40));
    let key_hex = args.get(5).cloned().unwrap_or_default();
    let plain = key_hex.is_empty(); // 空串=明文对照模式
    let key = hex_decode(&key_hex);

    // RoomOptions 是 non_exhaustive：结构体更新语法起手 Default 再改字段
    let mut opts = RoomOptions::default();
    if !plain {
        let key_provider = KeyProvider::with_shared_key(KeyProviderOptions::default(), key);
        opts.encryption = Some(E2eeOptions {
            encryption_type: EncryptionType::Gcm,
            key_provider,
        });
    }
    let t_start = Instant::now();
    let (room, mut events) = match Room::connect(url, token, opts).await {
        Ok(r) => r,
        Err(e) => {
            eprintln!("[PROBE] connect failed: {e}");
            std::process::exit(1);
        }
    };
    println!(
        "{{\"event\":\"connected\",\"identity\":\"{}\",\"e2ee\":\"gcm-shared-key\",\"connect_ms\":{}}}",
        room.local_participant().identity().0,
        t_start.elapsed().as_millis()
    );

    let deadline = Instant::now() + budget;
    let mut sink: Option<NativeVideoStream> = None;
    let mut seq: u64 = 0;
    let mut e2ee_events: Vec<String> = Vec::new();
    let mut subscribed = false;
    let mut fc_dumped = false;

    while Instant::now() < deadline {
        tokio::select! {
            ev = events.recv() => {
                match ev {
                    Some(RoomEvent::TrackSubscribed {
                        track: RemoteTrack::Video(vt),
                        publication,
                        participant,
                    }) => {
                        println!(
                            "{{\"event\":\"track_subscribed\",\"from\":\"{}\",\"track\":\"{}\",\"encryption_type\":\"{:?}\"}}",
                            participant.identity().0,
                            publication.name(),
                            publication.encryption_type(),
                        );
                        subscribed = true;
                        // (1) RTP 结论事件（源码证据链，验收②/④落 JSONL）
                        println!(
                            "{{\"event\":\"rtp_conclusion\",\"encoded_frame_sink\":\"none\",\"evidence\":\"libwebrtc-0.3.44 rtp_receiver.rs L23-46(track/stream_ids/streams/parameters only); RtcVideoTrack video_track.rs L26-31 no receiver accessor; livekit-0.8.2 rtc_engine/mod.rs L44 mod peer_transport private + rtc_session.rs L889 subscriber() type not exported — RtpReceiver unreachable from app code; capture_encoded_frame publish-side only (NativeVideoSource::new_encoded)\"}}"
                        );
                        sink = Some(NativeVideoStream::with_options(
                            vt.rtc_track(),
                            NativeVideoStreamOptions { queue_size_frames: Some(1) },
                        ));
                    }
                    Some(RoomEvent::E2eeStateChanged { participant, state }) => {
                        let line = format!(
                            "{{\"event\":\"e2ee_state_changed\",\"participant\":\"{}\",\"state\":\"{state:?}\"}}",
                            participant.identity().0
                        );
                        println!("{line}");
                        e2ee_events.push(line);
                    }
                    Some(RoomEvent::Disconnected { .. }) => break,
                    _ => {}
                }
            }
            frame = async {
                loop {
                    match sink.as_mut() {
                        Some(s) => break s.next().await,
                        None => tokio::time::sleep(Duration::from_millis(20)).await,
                    }
                }
            } => {
                if frame.is_some() {
                    seq += 1;
                    if seq == 1 {
                        println!(
                            "{{\"event\":\"first_frame\",\"join_to_first_ms\":{}}}",
                            t_start.elapsed().as_millis()
                        );
                    }
                }
            }
            _ = tokio::time::sleep(Duration::from_millis(100)) => {
                // 订阅后一次性诊断：frame_cryptors 注册表状态（观测接收侧 cryptor 是否建起）
                if subscribed && !fc_dumped && t_start.elapsed() > Duration::from_millis(3000) {
                    fc_dumped = true;
                    for ((pid, sid), fc) in room.e2ee_manager().frame_cryptors() {
                        println!(
                            "{{\"event\":\"fc_diag\",\"participant\":\"{}\",\"track\":\"{}\",\"enabled\":{},\"key_index\":{}}}",
                            pid.0, sid, fc.enabled(), fc.key_index()
                        );
                    }
                    let n = room.e2ee_manager().frame_cryptors().len();
                    println!("{{\"event\":\"fc_diag_count\",\"n\":{n}}}");
                }
                if Instant::now() >= deadline {
                    break;
                }
            }
        }
    }

    println!(
        "{{\"event\":\"summary\",\"frames\":{seq},\"e2ee_events\":{},\"subscribed\":{}}}",
        e2ee_events.len(),
        subscribed
    );
    let _ = room.close().await;
    if subscribed && seq >= 100 {
        println!("T-P40-03-OK frames={seq} e2ee_events={}", e2ee_events.len());
    } else {
        eprintln!(
            "T-P40-03-FAIL frames={seq} (need>=100) subscribed={subscribed} e2ee_events={}",
            e2ee_events.len()
        );
        std::process::exit(1);
    }
}
