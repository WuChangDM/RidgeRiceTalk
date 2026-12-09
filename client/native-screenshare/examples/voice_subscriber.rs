//! T28 订阅端验证（双开实测的 Rust 替代）：以独立身份连接房间，订阅
//! {uid}:voice-native 发布的麦克风轨，统计收到的音频帧数。
//!
//! 用法（token 由 Node 冒烟脚本本地签好传入）：
//!   voice_subscriber <ws_url> <token> <expect_identity> <seconds>
//!
//! 通过线：在 seconds 内收到 expect_identity 的 Audio 轨订阅成功且帧数 ≥ 期望。

use std::time::{Duration, Instant};

use livekit::prelude::*;
use livekit::webrtc::audio_stream::native::NativeAudioStream;
use tokio_stream::StreamExt;

#[tokio::main(flavor = "current_thread")]
async fn main() {
    let args: Vec<String> = std::env::args().collect();
    if args.len() < 5 {
        eprintln!("usage: voice_subscriber <url> <token> <expect_identity> <seconds>");
        std::process::exit(2);
    }
    let url = &args[1];
    let token = &args[2];
    let expect_identity = &args[3];
    let budget = Duration::from_secs(args[4].parse().unwrap_or(30));

    let (room, mut events) = match Room::connect(url, token, RoomOptions::default()).await {
        Ok(r) => r,
        Err(e) => {
            eprintln!("[SUB] connect failed: {e}");
            std::process::exit(1);
        }
    };
    println!("[SUB] connected identity={}", room.local_participant().identity());

    let deadline = Instant::now() + budget;
    let mut sink: Option<NativeAudioStream> = None;
    let mut got_track_from = String::new();
    let mut frames: u64 = 0;

    while Instant::now() < deadline {
        tokio::select! {
            ev = events.recv() => {
                match ev {
                    Some(RoomEvent::TrackSubscribed {
                        track: RemoteTrack::Audio(at),
                        publication: _,
                        participant,
                    }) => {
                        println!("[SUB] audio track subscribed from={}", participant.identity());
                        got_track_from = participant.identity().0.clone();
                        let s = NativeAudioStream::new(at.rtc_track(), 48000, 1);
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
                frames += 1;
                if let Some(f) = frame {
                    if frames == 1 {
                        println!("[SUB] first audio frame: rate={} samples={}", f.sample_rate, f.samples_per_channel);
                    }
                }
                if frames >= 100 {
                    break;
                }
            }
        }
    }

    let _ = room.close().await;
    println!(
        "[SUB] done from={got_track_from} frames={frames}"
    );
    if got_track_from == *expect_identity && frames >= 100 {
        println!("T28-SUB-OK");
    } else {
        eprintln!("T28-SUB-FAIL (from={got_track_from} frames={frames})");
        std::process::exit(1);
    }
}
