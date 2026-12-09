//! T-P41-02 验收②：1080p I420 单帧写入（含平面重组 memcpy）p95 ≤ 1ms 基准。
//!
//! 输出 JSONL 到 stdout（每行一个样本：write_us 微秒；末行 summary）。
//! 跑法（junction cwd，需 cargo 全配方 env）：
//! `cargo run --release --example video_ring_bench`
//!
//! 基准口径：模拟 session.rs 解码帧写入路径的全部内存工作——
//! 三平面 stride 重排（逐行拷 Y/U/V 进紧凑 buffer，~3.1MB）+ write_frame
//! （紧凑 buffer → 共享内存槽的 copy_nonoverlapping，~3.1MB），即验收
//! 「单帧写入（含 memcpy）」的完整含义；不含解码本身。

use native_screenshare::nae::video::{
    i420_slot_bytes, video_ring_slot_stride, RingFrame, VideoRingWriter,
};

fn now_us() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_micros() as u64
}

fn main() {
    let (w, h) = (1920u32, 1080u32);
    let slot = i420_slot_bytes(w, h);
    let _stride = video_ring_slot_stride(slot);
    let mut ring = VideoRingWriter::create(w, h).expect("bench ring create");

    // 模拟解码器输出：stride 带对齐填充（1920 → 2048），Y/U/V 三平面。
    let stride_y = 2048usize;
    let stride_uv = 1024usize;
    let ch = (h as usize).div_ceil(2);
    let y = vec![0x40u8; stride_y * h as usize];
    let u = vec![0x80u8; stride_uv * ch];
    let v = vec![0x90u8; stride_uv * ch];
    let mut packed = vec![0u8; slot];

    // 预热 50 帧不计入。
    for seq in 0..600u64 {
        // 逐平面 stride 重排（与 session.rs 热路径一致）。
        let mut off = 0usize;
        for row in 0..h as usize {
            packed[off..off + w as usize].copy_from_slice(&y[row * stride_y..row * stride_y + w as usize]);
            off += w as usize;
        }
        for row in 0..ch {
            packed[off..off + w as usize / 2].copy_from_slice(&u[row * stride_uv..row * stride_uv + w as usize / 2]);
            off += w as usize / 2;
        }
        for row in 0..ch {
            packed[off..off + w as usize / 2].copy_from_slice(&v[row * stride_uv..row * stride_uv + w as usize / 2]);
            off += w as usize / 2;
        }
        let t0 = now_us();
        let got = ring
            .write_frame(&RingFrame { width: w, height: h, timestamp_us: (seq * 33_333) as i64, planes: &packed })
            .expect("bench write");
        let t1 = now_us();
        if seq >= 50 {
            println!("{{\"seq\":{got},\"write_us\":{}}}", t1 - t0);
        }
    }
    println!("{{\"summary\":\"video_ring_bench\",\"frames\":550,\"slot_bytes\":{slot}}}");
}
