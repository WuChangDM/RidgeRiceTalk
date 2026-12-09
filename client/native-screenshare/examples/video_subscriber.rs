//! T-P40-01 视频订阅/解码回调 spike（P4-1 前置探测）：以独立身份连接房间，
//! 订阅远端视频轨（screen-quality 单轨），用 libwebrtc 0.3.44 的
//! NativeVideoStream 建解码 sink，逐帧记录 buffer 类型/分辨率/时间戳/帧间隔，
//! 输出 JSONL 到 stdout。
//!
//! 用法（token 由 Node 冒烟脚本或服务端 /api/voice/token 签好传入）：
//!   video_subscriber <ws_url> <token> <expect_identity> <seconds>
//!
//! 输出事件流（JSONL，每行一个 JSON 对象）：
//!   {"event":"connected", identity:...}
//!   {"event":"track_subscribed", from:..., kind:"video", track_name:...}
//!   {"event":"frame", seq:N, buffer_type:"I420|NV12|Native|...", w, h,
//!    ts_us, gap_us}                       // gap_us=与上一帧间隔
//!   {"event":"first_frame", join_to_first_ms, ...}
//!   {"event":"summary", frames, buffer_type_dist:{...}, gap_p50_us, gap_p95_us, ...}
//!
//! 注意：WBS 卡面提到的 `vt.subscribe_timing_events()` 在 libwebrtc 0.3.44 中
//! 不存在（grep 全 src/ 零命中，2026-11-22 现场核实）——首帧管线打点改用本机
//! Instant 计时（connect→track_subscribed→first_frame 三点），缺口已记录。

use std::collections::HashMap;
use std::time::{Duration, Instant};

use livekit::prelude::*;
use livekit::webrtc::video_stream::native::{NativeVideoStream, NativeVideoStreamOptions};
use livekit::webrtc::video_frame::VideoBufferType;
use tokio_stream::StreamExt;

fn percentile(sorted: &[u64], p: f64) -> u64 {
    if sorted.is_empty() {
        return 0;
    }
    let idx = ((sorted.len() as f64 - 1.0) * p).round() as usize;
    sorted[idx.min(sorted.len() - 1)]
}

#[tokio::main]
async fn main() {
    let args: Vec<String> = std::env::args().collect();
    if args.len() < 5 {
        eprintln!("usage: video_subscriber <url> <token> <expect_identity> <seconds>");
        std::process::exit(2);
    }
    let url = &args[1];
    let token = &args[2];
    let expect_identity = &args[3];
    let budget = Duration::from_secs(args[4].parse().unwrap_or(60));

    let t_start = Instant::now();
    let (room, mut events) = match Room::connect(url, token, RoomOptions::default()).await {
        Ok(r) => r,
        Err(e) => {
            eprintln!("[SUB] connect failed: {e}");
            std::process::exit(1);
        }
    };
    let identity = room.local_participant().identity();
    println!(
        "{}",
        serde_json_string(&serde_json_obj(&[
            ("event", "connected".into()),
            ("identity", identity.0.clone()),
            ("connect_ms", (t_start.elapsed().as_millis() as i64).to_string()),
        ]))
    );

    let deadline = Instant::now() + budget;
    let mut sink: Option<NativeVideoStream> = None;
    let mut got_track_from = String::new();
    let mut got_track_name = String::new();
    let mut t_subscribed: Option<Instant> = None;

    let mut seq: u64 = 0;
    let mut first_frame: Option<Instant> = None;
    let mut last_frame_at: Option<Instant> = None;
    let mut gaps_us: Vec<u64> = Vec::new();
    let mut type_dist: HashMap<String, u64> = HashMap::new();
    let mut last_w: u32 = 0;
    let mut last_h: u32 = 0;

    while Instant::now() < deadline {
        tokio::select! {
            ev = events.recv() => {
                match ev {
                    Some(RoomEvent::TrackSubscribed {
                        track: RemoteTrack::Video(vt),
                        publication,
                        participant,
                    }) => {
                        got_track_from = participant.identity().0.clone();
                        got_track_name = publication.name();
                        t_subscribed = Some(Instant::now());
                        println!(
                            "{}",
                            serde_json_string(&serde_json_obj(&[
                                ("event", "track_subscribed".into()),
                                ("from", got_track_from.clone()),
                                ("track_name", got_track_name.clone()),
                                ("after_connect_ms", (t_start.elapsed().as_millis() as i64).to_string()),
                            ]))
                        );
                        let s = NativeVideoStream::with_options(
                            vt.rtc_track(),
                            NativeVideoStreamOptions { queue_size_frames: Some(1) },
                        );
                        sink = Some(s);
                    }
                    Some(RoomEvent::Disconnected { .. }) => {
                        eprintln!("[SUB] disconnected");
                        break;
                    }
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
                if let Some(f) = frame {
                    seq += 1;
                    let now = Instant::now();
                    if first_frame.is_none() {
                        first_frame = Some(now);
                        let join_to_first = t_start.elapsed().as_millis() as i64;
                        let sub_to_first = t_subscribed
                            .map(|t| t.elapsed().as_millis() as i64)
                            .unwrap_or(-1);
                        println!(
                            "{}",
                            serde_json_string(&serde_json_obj(&[
                                ("event", "first_frame".into()),
                                ("join_to_first_ms", join_to_first.to_string()),
                                ("subscribe_to_first_ms", sub_to_first.to_string()),
                            ]))
                        );
                    }
                    if let Some(last) = last_frame_at {
                        gaps_us.push(last.elapsed().as_micros() as u64);
                    }
                    last_frame_at = Some(now);

                    let buffer = f.buffer.as_ref();
                    let bt = match buffer.buffer_type() {
                        VideoBufferType::I420 => "I420",
                        VideoBufferType::I420A => "I420A",
                        VideoBufferType::I422 => "I422",
                        VideoBufferType::I444 => "I444",
                        VideoBufferType::I010 => "I010",
                        VideoBufferType::NV12 => "NV12",
                        VideoBufferType::Native => "Native",
                        // non_exhaustive：上游加新变体时不崩 spike，归 Other 供判读
                        _ => "Other",
                    };
                    *type_dist.entry(bt.to_string()).or_insert(0) += 1;
                    last_w = buffer.width();
                    last_h = buffer.height();
                    let ts_us = f.timestamp_us;
                    println!(
                        "{}",
                        serde_json_string(&serde_json_obj(&[
                            ("event", "frame".into()),
                            ("seq", seq.to_string()),
                            ("buffer_type", bt.to_string()),
                            ("w", last_w.to_string()),
                            ("h", last_h.to_string()),
                            ("ts_us", ts_us.to_string()),
                        ]))
                    );
                }
            }
            // deadline 轮询分支：帧流空转（静态屏无帧/无订阅者）时 select! 挂在
            // frame 分支不返回，须独立轮询才能按时收尾出 summary。
            _ = tokio::time::sleep(Duration::from_millis(100)) => {
                if Instant::now() >= deadline {
                    break;
                }
            }
        }
    }

    gaps_us.sort_unstable();
    let dist_str: Vec<(String, String)> = type_dist
        .iter()
        .map(|(k, v)| (k.clone(), v.to_string()))
        .collect();
    println!(
        "{}",
        serde_json_string(&serde_json_obj(&[
            ("event", "summary".into()),
            ("from", got_track_from.clone()),
            ("track_name", got_track_name.clone()),
            ("frames", seq.to_string()),
            ("w", last_w.to_string()),
            ("h", last_h.to_string()),
            ("gap_p50_us", percentile(&gaps_us, 0.50).to_string()),
            ("gap_p95_us", percentile(&gaps_us, 0.95).to_string()),
        ]))
    );
    // buffer_type 分布展开为独立行（简易 KV，避免嵌套 JSON 手拼）
    for (k, v) in dist_str {
        println!(
            "{}",
            serde_json_string(&serde_json_obj(&[
                ("event", "buffer_type_dist".into()),
                ("type", k),
                ("count", v),
            ]))
        );
    }

    let _ = room.close().await;
    // expect_identity 空串 = 不校验来源（编排脚本自行从 summary.from 判读）；
    // 非空 = 必须精确匹配（直连调试用）。
    let from_ok = expect_identity.is_empty() || &got_track_from == expect_identity;
    if from_ok && seq >= 1500 {
        println!("T-P40-01-OK frames={seq}");
    } else {
        eprintln!(
            "T-P40-01-FAIL from={got_track_from} frames={seq} (expect_identity={expect_identity}, need>=1500)"
        );
        std::process::exit(1);
    }
}

// —— 极简 JSON 对象拼装（value 全部为字符串，调用方已 tostring）——
// 避免 spike 引入 serde_json 依赖（Cargo.toml 文件域最小化）。
fn serde_json_obj(pairs: &[(&str, String)]) -> String {
    let inner: Vec<String> = pairs
        .iter()
        .map(|(k, v)| format!("\"{}\":\"{}\"", k, escape(v)))
        .collect();
    format!("{{{}}}", inner.join(","))
}

fn serde_json_string(body: &str) -> String {
    body.to_string()
}

fn escape(s: &str) -> String {
    s.replace('\\', "\\\\").replace('"', "\\\"")
}
