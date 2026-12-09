//! T-P40-02 I420/NV12 帧获取与拷贝开销测量 spike（P4-1 前置探测）：
//! 订阅远端视频轨（T-P40-01 同法），对每个解码帧测三条取出路径的单帧耗时：
//!   (1) buffer.as_i420() → I420Buffer::data() 三平面读取（数据获取代价）
//!   (2) buffer.as_nv12() → NV12Buffer::data()（NV12 直传可行性——解码输出恒 I420，
//!       as_nv12 预期恒 None，此处验证并记录）
//!   (3) VideoBuffer::to_i420()（格式转换拷贝——若帧已是 I420 仍会拷，测转换代价）
//!   附加：to_argb(BGRA) 到预分配 dst（renderer 上屏路径代价）
//! 每路径统计 p50/p95 µs（1080p 档），输出 JSONL 到 stdout。
//!
//! NativeBuffer Windows 可得性：libwebrtc 0.3.44 video_frame.rs L574-591
//! native::NativeBuffer 仅 from_cv_pixel_buffer/get_cv_pixel_buffer（macOS/iOS
//! CVPixelBuffer 句柄），无 Windows D3D11 纹理出口——本 example 逐帧检查
//! buffer_type()==Native 的出现并以 as_native() 实测（预期 None/0 帧）。
//!
//! 用法（同 video_subscriber）：
//!   video_frame_probe <ws_url> <token> <expect_identity> <seconds>

use std::collections::HashMap;
use std::time::{Duration, Instant};

use livekit::prelude::*;
use livekit::webrtc::video_frame::{VideoBufferType, VideoFormatType};
use livekit::webrtc::video_stream::native::{NativeVideoStream, NativeVideoStreamOptions};
use tokio_stream::StreamExt;

fn percentile(sorted: &[u64], p: f64) -> u64 {
    if sorted.is_empty() {
        return 0;
    }
    let idx = ((sorted.len() as f64 - 1.0) * p).round() as usize;
    sorted[idx.min(sorted.len() - 1)]
}

fn stat_line(event: &str, res: &str, samples: &[u64]) -> String {
    let mut s = samples.to_vec();
    s.sort_unstable();
    let p50 = percentile(&s, 0.50);
    let p95 = percentile(&s, 0.95);
    let n = s.len();
    format!(
        "{{\"event\":\"{event}\",\"path\":\"{res}\",\"n\":{n},\"p50_us\":{p50},\"p95_us\":{p95}}}"
    )
}

#[tokio::main]
async fn main() {
    let args: Vec<String> = std::env::args().collect();
    if args.len() < 5 {
        eprintln!("usage: video_frame_probe <url> <token> <expect_identity> <seconds>");
        std::process::exit(2);
    }
    let url = &args[1];
    let token = &args[2];
    let expect_identity = &args[3];
    let budget = Duration::from_secs(args[4].parse().unwrap_or(30));

    let (room, mut events) = match Room::connect(url, token, RoomOptions::default()).await {
        Ok(r) => r,
        Err(e) => {
            eprintln!("[PROBE] connect failed: {e}");
            std::process::exit(1);
        }
    };
    let identity = room.local_participant().identity();
    println!("{{\"event\":\"connected\",\"identity\":\"{}\"}}", identity.0);

    let deadline = Instant::now() + budget;
    let mut sink: Option<NativeVideoStream> = None;

    let mut seq: u64 = 0;
    let mut first_frame: Option<Instant> = None;
    // 三路径 + to_argb 采样（µs）
    let mut t_i420_read: Vec<u64> = Vec::new();
    let mut t_nv12_try: Vec<u64> = Vec::new();
    let mut t_to_i420: Vec<u64> = Vec::new();
    let mut t_to_argb: Vec<u64> = Vec::new();
    // 1080p BGRA dst 预分配（1920*1080*4 + 余量）
    let mut argb_dst = vec![0u8; 1920 * 1080 * 4 + 4096];
    // Native 帧计数与 as_native() 命中计数
    let mut native_frames: u64 = 0;
    let mut native_handle_hits: u64 = 0;
    let mut type_dist: HashMap<String, u64> = HashMap::new();
    let mut nv12_some_hits: u64 = 0;
    // 720p 降采样探针：每 N 帧用 to_argb 到 720p dst 测缩放路径（dst 尺寸不同即缩放）
    let mut dst720 = vec![0u8; 1280 * 720 * 4 + 4096];
    let mut t_argb_720: Vec<u64> = Vec::new();

    while Instant::now() < deadline {
        tokio::select! {
            ev = events.recv() => {
                match ev {
                    Some(RoomEvent::TrackSubscribed {
                        track: RemoteTrack::Video(vt),
                        ..
                    }) => {
                        println!("{{\"event\":\"track_subscribed\"}}");
                        sink = Some(NativeVideoStream::with_options(
                            vt.rtc_track(),
                            NativeVideoStreamOptions { queue_size_frames: Some(1) },
                        ));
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
                if let Some(f) = frame {
                    if first_frame.is_none() {
                        first_frame = Some(Instant::now());
                        println!(
                            "{{\"event\":\"first_frame\",\"join_to_first_ms\":{}}}",
                            t0_ms()
                        );
                    }
                    seq += 1;
                    let buffer = f.buffer.as_ref();
                    let bt = match buffer.buffer_type() {
                        VideoBufferType::I420 => "I420",
                        VideoBufferType::I420A => "I420A",
                        VideoBufferType::I422 => "I422",
                        VideoBufferType::I444 => "I444",
                        VideoBufferType::I010 => "I010",
                        VideoBufferType::NV12 => "NV12",
                        VideoBufferType::Native => "Native",
                        _ => "Other",
                    };
                    *type_dist.entry(bt.to_string()).or_insert(0) += 1;
                    let w = buffer.width();
                    let h = buffer.height();

                    // (1) as_i420 + 三平面 data 读取
                    let t0 = Instant::now();
                    if let Some(i420) = buffer.as_i420() {
                        let (d_y, d_u, d_v) = i420.data();
                        let (s_y, s_u, s_v) = i420.strides();
                        // 模拟消费端读取：首尾字节各触一次（防优化器折叠）
                        let touch = d_y.first().copied().unwrap_or(0)
                            + d_y.last().copied().unwrap_or(0)
                            + d_u.first().copied().unwrap_or(0)
                            + d_v.last().copied().unwrap_or(0)
                            + (s_y + s_u + s_v) as u8;
                        std::hint::black_box(touch);
                        t_i420_read.push(t0.elapsed().as_micros() as u64);
                    }
                    // (2) as_nv12 可得性（解码输出恒 I420 → 预期 None）
                    let t1 = Instant::now();
                    if buffer.as_nv12().is_some() {
                        nv12_some_hits += 1;
                    }
                    t_nv12_try.push(t1.elapsed().as_micros() as u64);
                    // (3) to_i420 转换拷贝
                    let t2 = Instant::now();
                    let conv = buffer.to_i420();
                    t_to_i420.push(t2.elapsed().as_micros() as u64);
                    let _ = std::hint::black_box(&conv);
                    // (4) to_argb BGRA 全帧
                    let dst_len = (w as usize * h as usize * 4).min(argb_dst.len());
                    let t3 = Instant::now();
                    buffer.to_argb(VideoFormatType::BGRA, &mut argb_dst[..dst_len], w * 4, w as i32, h as i32);
                    t_to_argb.push(t3.elapsed().as_micros() as u64);
                    // (5) 720p 缩放路径（每 10 帧测一次，dst 小于源即缩放）
                    if seq.is_multiple_of(10) {
                        let dw = 1280u32;
                        let dh = 720u32;
                        let t5 = Instant::now();
                        buffer.to_argb(VideoFormatType::BGRA, &mut dst720[..], dw * 4, dw as i32, dh as i32);
                        t_argb_720.push(t5.elapsed().as_micros() as u64);
                    }
                    // Native 可得性逐帧检查
                    if buffer.buffer_type() == VideoBufferType::Native {
                        native_frames += 1;
                        if buffer.as_native().is_some() {
                            native_handle_hits += 1;
                        }
                    }
                    if seq.is_multiple_of(300) {
                        println!("{{\"event\":\"progress\",\"seq\":{seq},\"w\":{w},\"h\":{h}}}");
                    }
                }
            }
            _ = tokio::time::sleep(Duration::from_millis(100)) => {
                if Instant::now() >= deadline {
                    break;
                }
            }
        }
    }

    println!("{}", stat_line("stat", "i420_read", &t_i420_read));
    println!("{}", stat_line("stat", "nv12_try", &t_nv12_try));
    println!("{}", stat_line("stat", "to_i420", &t_to_i420));
    println!("{}", stat_line("stat", "to_argb_bgra_1080", &t_to_argb));
    println!("{}", stat_line("stat", "to_argb_bgra_720_scale", &t_argb_720));
    println!(
        "{{\"event\":\"nv12_some_hits\",\"count\":{nv12_some_hits}}}"
    );
    println!(
        "{{\"event\":\"native_availability\",\"native_frames\":{native_frames},\"as_native_some\":{native_handle_hits},\"api_surface\":\"video_frame.rs L574-591: NativeBuffer only from_cv_pixel_buffer/get_cv_pixel_buffer (macOS/iOS CVPixelBuffer), no Windows D3D11 export\"}}"
    );
    for (k, v) in &type_dist {
        println!("{{\"event\":\"buffer_type_dist\",\"type\":\"{k}\",\"count\":{v}}}");
    }

    let _ = room.close().await;
    let from_ok = expect_identity.is_empty();
    if from_ok && t_to_i420.len() >= 1000 && t_i420_read.len() >= 1000 {
        println!("T-P40-02-OK samples={}", t_to_i420.len());
    } else {
        eprintln!(
            "T-P40-02-FAIL i420_n={} toi420_n={} (need>=1000 each, expect_identity={expect_identity})",
            t_i420_read.len(),
            t_to_i420.len()
        );
        std::process::exit(1);
    }
}

fn t0_ms() -> u64 {
    // 首帧时刻相对进程启动（简化：此处只记相对值供判读连接→首帧量级）
    use std::sync::OnceLock;
    static T0: OnceLock<Instant> = OnceLock::new();
    let t0 = *T0.get_or_init(Instant::now);
    t0.elapsed().as_millis() as u64
}
