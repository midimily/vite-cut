//! Source evidence, always measured from Concat's media origin. Timeline
//! preview_frame is a composite and cannot establish a source timestamp.
use super::{Outcome, us};
use concat_core::time::Rational;
use concat_media::{
    AudioDecoder, AudioOptions, DecodeOptions, Decoder, FrameSource, VideoStream, jpeg,
};
use serde_json::json;
use std::{fs::File, io::Write, path::Path};

pub fn timestamps(path: &Path, progress: &mut dyn FnMut(f32), seconds: f64) -> Outcome {
    // Do not use at_a_glance: non-reference pictures matter for a VFR source.
    let opts = DecodeOptions::default().in_software().scaled_to(16, 16);
    let mut decoder = Decoder::open(path, &opts)?;
    let mut pts = Vec::new();
    while decoder.next_frame()?.is_some() {
        let time = decoder.position().ok_or("missing frame PTS")?.as_f64();
        let point = us(time);
        if point < 0 || pts.last() == Some(&point) {
            continue;
        }
        if pts.last().is_some_and(|&prev| prev > point) {
            return Err("non-monotonic source PTS".into());
        }
        pts.push(point);
        if pts.len() > 2_000_000 {
            return Err("source exceeds PTS budget".into());
        }
        if seconds > 0. && pts.len() % 100 == 0 {
            progress((time / seconds) as f32);
        }
    }
    if pts.is_empty() {
        return Err("no displayed frames".into());
    }
    Ok(json!({"frameUs":pts}))
}

pub fn picture(path: &Path, video: &VideoStream, at: u64) -> Outcome {
    // Half a microsecond covers the rounding of an exact PTS to index units.
    let t = i64::try_from(at)
        .ok()
        .and_then(|v| v.checked_mul(2))
        .and_then(|v| v.checked_add(1))
        .ok_or("time overflow")?;
    let (w, h) = concat_footage::picture::shape(video.width, video.height, 1024);
    let opts = DecodeOptions::default()
        .in_software()
        .scaled_to(w, h)
        .starting_at(Rational::new(t, 2_000_000));
    let mut decoder = Decoder::open(path, &opts)?;
    let frame = decoder
        .next_frame()?
        .ok_or("no frame at the requested time")?;
    let pts = decoder.position().ok_or("missing frame PTS")?;
    let shown = us(pts.as_f64());
    if shown < 0 || shown > at as i64 {
        return Err("seek advanced past evidence".into());
    }
    File::create_new("evidence.jpg")?.write_all(&jpeg(&frame, 3)?)?;
    Ok(
        json!({"atUs":shown,"pts":[pts.numerator(),pts.denominator()],
              "width":frame.width(),"height":frame.height(),"hdrSource":decoder.color().is_hdr()}),
    )
}

pub fn sound(path: &Path, stream: u32, from: u64, to: u64) -> Outcome {
    if to <= from || to - from > 30_000_000 {
        return Err("invalid audio window".into());
    }
    let length = (to - from) as f64 / 1e6;
    let opts = AudioOptions {
        stream: Some(stream as usize),
        start: Some(from as f64 / 1e6),
        duration: Some(length),
        channels: 1,
        rate: 16000,
        ..AudioOptions::default()
    };
    let mut reader = AudioDecoder::open(path, &opts)?;
    let count = ((to - from) * 16000 / 1_000_000) as usize;
    let mut pcm = Vec::with_capacity(count * 2);
    while pcm.len() < count * 2 {
        let Some(samples) = reader.next_i16()? else {
            break;
        };
        for value in samples.into_iter().take(count - pcm.len() / 2) {
            pcm.extend(value.to_le_bytes());
        }
    }
    if pcm.is_empty() {
        return Err("no audio in the requested range".into());
    }
    let mut out = File::create_new("evidence.pcm")?;
    out.write_all(&pcm)?;
    Ok(json!({"startUs":from,"samples":pcm.len()/2,"rate":16000}))
}
