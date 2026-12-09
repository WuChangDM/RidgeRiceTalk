//! T-P43-01 验收①基准：I420 → NV12 双纹理上传耗时。
//!
//! 输出 JSONL 到 stdout（每行一帧样本；末行 summary）。
//! 跑法（devns junction cwd，cargo 全配方 env）：
//! `cargo run --release --example video_d3d_bench`
//!
//! 基准口径（对齐 video_ring_bench 的「纯上传」语义）：
//! - 帧数据（合成 I420，含 stride）在计时外预生成——样本只计
//!   `upload_i420_staging`（Map/Unmap+交织+CopySubresourceRegion 全链）
//!   与 `upload_i420_subresource`（重组+UpdateSubresource）；
//! - 两分辨率：1920x1080 与 3840x2160，各 N=120 帧（凑 p95 尾部）；
//! - 判据（卡面验收①）：1080p staging p95 ≤ 2000µs、4K staging p95 ≤ 6000µs；
//! - 末尾跑验收②：第二设备 OpenSharedResource1 打开 Y/UV（exit 0 判据）。
//!
//! 合成帧纹理 Loads（防优化器折叠）：每帧对写入字节做可变偏移扰动。

use native_screenshare::nae::video_d3d::{
    open_shared_textures, D3dUploadDevice, Nv12Uploader,
};

fn now_us() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_micros() as u64
}

fn pct(values: &mut [u64], p: f64) -> u64 {
    values.sort_unstable();
    if values.is_empty() {
        return 0;
    }
    let idx = ((values.len() as f64 - 1.0) * p).round() as usize;
    values[idx.min(values.len() - 1)]
}

/// 合成 I420 帧（带 stride 头距：stride = width + 32 模拟解码器对齐）。
/// 返回 (y, u, v, (stride_y, stride_u, stride_v))。
type SynthFrame = (Vec<u8>, Vec<u8>, Vec<u8>, (u32, u32, u32));
fn synth_i420(w: usize, h: usize, frame: usize) -> SynthFrame {
    let sy = w + 32;
    let su = w.div_ceil(2) + 16;
    let sv = su;
    let uv_h = h.div_ceil(2);
    let mut y = vec![0u8; sy * h];
    let mut u = vec![0u8; su * uv_h];
    let mut v = vec![0u8; sv * uv_h];
    // 可变内容（每帧不同；写读都触碰——防折叠）
    for row in 0..h {
        for col in 0..w {
            y[row * sy + col] = ((row + col + frame) % 251) as u8;
        }
    }
    for row in 0..uv_h {
        for col in 0..w.div_ceil(2) {
            u[row * su + col] = ((row + col * 2 + frame) % 241) as u8;
            v[row * sv + col] = ((row * 3 + col + frame) % 233) as u8;
        }
    }
    (y, u, v, (sy as u32, su as u32, sv as u32))
}

fn bench_resolution(dev: &D3dUploadDevice, w: usize, h: usize, n: usize, label: &str) {
    let mut up = Nv12Uploader::new(dev, w as u32, h as u32).expect("uploader 创建");
    let mut staging_us: Vec<u64> = Vec::with_capacity(n);
    let mut subres_us: Vec<u64> = Vec::with_capacity(n);

    for frame in 0..n {
        let (y, u, v, strides) = synth_i420(w, h, frame);
        // staging 通道
        let t0 = std::time::Instant::now();
        up.upload_i420_staging(dev, &y, &u, &v, strides).expect("staging 上传失败");
        staging_us.push(t0.elapsed().as_micros() as u64);
        // subresource 通道
        let t1 = std::time::Instant::now();
        up.upload_i420_subresource(dev, &y, &u, &v, strides).expect("subresource 上传失败");
        subres_us.push(t1.elapsed().as_micros() as u64);
        // 控制台进度（每 60 帧）
        if (frame + 1) % 60 == 0 {
            eprintln!("[{label}] frame {}/{}", frame + 1, n);
        }
    }
    // 末帧 flush（GPU 异步——CopySubresourceRegion/UpdateSubresource 排队；
    // 基准口径是 API 提交耗时，同 T-P41-02 ring_bench 的写路径口径）
    unsafe { dev.context().Flush() };

    let st_p50 = pct(&mut staging_us, 0.50);
    let st_p95 = pct(&mut staging_us, 0.95);
    let sr_p50 = pct(&mut subres_us, 0.50);
    let sr_p95 = pct(&mut subres_us, 0.95);
    println!(
        r#"{{"event":"summary","res":"{label}","w":{w},"h":{h},"n":{n},"staging_p50_us":{st_p50},"staging_p95_us":{st_p95},"subres_p50_us":{sr_p50},"subres_p95_us":{sr_p95}}}"#
    );
    // 句柄出口（每分辨率一次；供验收②）
    let (hy, huv) = up.shared_handles();
    println!(
        r#"{{"event":"handles","res":"{label}","y_handle":"0x{:x}","uv_handle":"0x{:x}","y_valid": {},"uv_valid":{}}}"#,
        hy.0 as usize, huv.0 as usize, !hy.is_invalid() as i32, !huv.is_invalid() as i32
    );
}

fn main() {
    println!(r#"{{"event":"bench_start","ts_us":{}}}"#, now_us());
    let dev = D3dUploadDevice::new().expect("D3D11 硬件设备不可用——本基准必须 GPU 在场");
    println!(
        r#"{{"event":"device","removed":{}}}"#,
        dev.is_device_removed() as i32
    );

    // 验收①基准：两分辨率
    bench_resolution(&dev, 1920, 1080, 120, "1080p");
    bench_resolution(&dev, 3840, 2160, 120, "4K");

    // 验收②：第二设备 OpenSharedResource1（双纹理）
    let dev2 = D3dUploadDevice::new().expect("第二 D3D11 设备");
    let mut up = Nv12Uploader::new(&dev, 64, 32).expect("句柄验证 uploader");
    let (y, u, v, s) = synth_i420(64, 32, 0);
    up.upload_i420_staging(&dev, &y, &u, &v, s).expect("上传");
    let (hy, huv) = up.shared_handles();
    let (ty, tuv) = open_shared_textures(&dev2, (hy, huv)).expect("第二设备 OpenSharedResource1 失败");
    println!(
        r#"{{"event":"open_shared_ok","y_ptr":"0x{:x}","uv_ptr":"0x{:x}"}}"#,
        std::ptr::from_ref(&ty) as usize, std::ptr::from_ref(&tuv) as usize
    );
    // KeyedMutex 往返
    up.lock_y(1000).expect("lock Y");
    up.unlock_y().expect("unlock Y");
    println!(r#"{{"event":"keyed_mutex_ok"}}"#);
    println!(r#"{{"event":"bench_done","ts_us":{}}}"#, now_us());
}
