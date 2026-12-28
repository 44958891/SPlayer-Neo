use super::*;
use crate::decoder::buffer::{AudioChunk, Shared};
use crate::dsp::fft::FftAnalyzer;
use std::sync::Arc;

/// 构造测试源：按给定声道数推送交错样本并标记输出 EOF
fn test_source(channels: u16, samples: Vec<f32>) -> DecoderSource {
    let shared = Shared::new(1_000, channels);
    shared.push_output(AudioChunk {
        normalization_gain: 1.0,
        stem_samples: None,
        player_samples: samples,
        fft_samples: Vec::new(),
        source_sample_count: 8,
    });
    shared.mark_output_eof();
    DecoderSource::new(shared, Arc::new(FftAnalyzer::new()))
}

/// 单声道 16bit 独占格式
fn format_16_mono() -> ExclusiveFormat {
    ExclusiveFormat {
        sample_rate: 1_000,
        channels: 1,
        container_bits: 16,
        valid_bits: 16,
    }
}

/// 将字节缓冲解码为 i16 样本序列
fn i16_samples(buffer: &[u8]) -> Vec<i16> {
    buffer
        .chunks_exact(2)
        .map(|chunk| i16::from_le_bytes([chunk[0], chunk[1]]))
        .collect()
}

#[test]
fn pcm16_roundtrip_preserves_every_sample_at_unity_gain() {
    for sample in i16::MIN..=i16::MAX {
        assert_eq!(
            convert_sample(f32::from(sample) / 32_768.0, 1.0, 16),
            i32::from(sample)
        );
    }
}

#[test]
fn pcm24_roundtrip_preserves_every_sample_at_unity_gain() {
    for sample in -8_388_608..=8_388_607 {
        assert_eq!(convert_sample(sample as f32 / 8_388_608.0, 1.0, 24), sample);
    }
}

#[test]
fn pcm_conversion_clips_without_wrapping_and_applies_gain() {
    for (bits, min, max) in [
        (16, -32_768, 32_767),
        (24, -8_388_608, 8_388_607),
        (32, i32::MIN, i32::MAX),
    ] {
        assert_eq!(convert_sample(-2.0, 1.0, bits), min);
        assert_eq!(convert_sample(2.0, 1.0, bits), max);
        assert_eq!(convert_sample(1.0, 0.0, bits), 0);
    }
    assert_eq!(convert_sample(0.5, 0.5, 16), 8192);
    assert_eq!(convert_sample(-0.5, 0.5, 24), -2_097_152);
}

/// 有效位深写入容器时保持在高位，打包 24bit 三个字节即完整样本；符号位落在正确字节
#[test]
fn fill_buffer_places_valid_bits_in_the_container_high_bits() {
    for (container_bits, expected) in [
        (24, [0x00, 0x00, 0x40, 0x00, 0x00, 0xC0].as_slice()),
        (
            32,
            [0x00, 0x00, 0x00, 0x40, 0x00, 0x00, 0x00, 0xC0].as_slice(),
        ),
    ] {
        let mut source = test_source(1, vec![0.5, -0.5]);
        let mut buffer = [0u8; 8];
        let format = ExclusiveFormat {
            sample_rate: 1_000,
            channels: 1,
            container_bits,
            valid_bits: 24,
        };
        let bytes = container_bits as usize / 8 * 2;
        fill_buffer(
            &mut buffer[..bytes],
            &mut source,
            &mut None,
            1.0,
            false,
            &format,
        );
        assert_eq!(&buffer[..bytes], expected);
    }
}

/// 首个缓冲直接使用目标增益，不从占位值渐变灌入满音量
#[test]
fn fill_buffer_first_buffer_applies_target_gain_directly() {
    let mut source = test_source(1, vec![1.0; 4]);
    let mut buffer = [0u8; 8];
    fill_buffer(
        &mut buffer,
        &mut source,
        &mut None,
        0.5,
        false,
        &format_16_mono(),
    );
    assert_eq!(i16_samples(&buffer), [16384; 4]);
}

/// 静音缓冲填零且不推进增益状态，恢复后立即对齐当前目标音量
#[test]
fn fill_buffer_silence_resets_gain_state_and_recovery_matches_target() {
    let mut source = test_source(1, vec![1.0; 4]);
    let format = format_16_mono();
    let mut gain = Some(1.0);
    let mut muted = [1u8; 8];
    fill_buffer(&mut muted, &mut source, &mut gain, 1.0, true, &format);
    assert!(muted.iter().all(|byte| *byte == 0));
    assert_eq!(gain, None);

    let mut buffer = [0u8; 8];
    fill_buffer(&mut buffer, &mut source, &mut gain, 0.25, false, &format);
    assert_eq!(i16_samples(&buffer), [8192; 4]);
    assert_eq!(gain, Some(0.25));
}

/// 运行中的音量变化在缓冲内从上一目标线性过渡到新目标，末帧精确落在目标值
#[test]
fn fill_buffer_ramps_linearly_from_previous_target_to_new_target() {
    let mut source = test_source(1, vec![1.0; 8]);
    let format = format_16_mono();
    let mut gain = None;
    let mut full = [0u8; 8];
    fill_buffer(&mut full, &mut source, &mut gain, 1.0, false, &format);
    assert_eq!(i16_samples(&full), [32767; 4]);
    assert_eq!(gain, Some(1.0));

    let mut ramped = [0u8; 8];
    fill_buffer(&mut ramped, &mut source, &mut gain, 0.0, false, &format);
    assert_eq!(i16_samples(&ramped), [24576, 16384, 8192, 0]);
    assert_eq!(gain, Some(0.0));
}

/// 同一音频帧内所有声道使用相同增益，避免立体声像在渐变中漂移
#[test]
fn fill_buffer_applies_identical_gain_to_every_channel_of_a_frame() {
    let samples = [1.0, -1.0, 1.0, -1.0, 1.0, -1.0, 1.0, -1.0];
    let mut source = test_source(2, samples.to_vec());
    let format = ExclusiveFormat {
        sample_rate: 1_000,
        channels: 2,
        container_bits: 16,
        valid_bits: 16,
    };
    let mut gain = Some(1.0);
    let mut buffer = [0u8; 16];
    fill_buffer(&mut buffer, &mut source, &mut gain, 0.0, false, &format);
    for frame in buffer.chunks_exact(4) {
        let left = i16::from_le_bytes([frame[0], frame[1]]);
        let right = i16::from_le_bytes([frame[2], frame[3]]);
        assert_eq!(left, -right);
    }
}
