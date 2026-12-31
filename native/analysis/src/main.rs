//! Single-job worker. The trusted host stages one input in a fresh private
//! directory. There is no network, editor or project API in this protocol.
mod evidence;
use std::env;
use std::path::Path;
use std::process::ExitCode;
use std::sync::atomic::AtomicBool;
use std::time::Instant;

use concat_core::frame::{BYTES_PER_PIXEL, Frame};
use concat_footage::{
    fillers,
    pauses::Pauses,
    people::People,
    picture::{self, Reading, Stretch, Watch},
    reframe,
    shots::Shots,
    sound::Sound,
    words::{Listener, Said},
};
use concat_host::dirs::AppDirs;
use concat_speech::{
    beats,
    transcribe::{Segment, TranscribeRequest, Transcriber},
};
use serde_json::{Value, json};

fn us(t: f64) -> i64 {
    (t * 1_000_000.).round() as i64
}

fn times(spans: &[(f64, f64)]) -> Vec<[i64; 2]> {
    spans.iter().map(|&(a, b)| [us(a), us(b)]).collect()
}

fn progress() -> impl FnMut(f32) {
    let mut last = -1;
    move |fraction| {
        let percent = (100. * fraction.clamp(0., 1.)) as i32;
        if percent > last {
            last = percent;
            println!("{}", json!({"event":"progress","percent":percent}));
        }
    }
}

// Concat deliberately ignores structureless frames to avoid counting an
// exposure change as a cut. Only re-read essentially flat clips. Keep these
// observations separate: they are review candidates, never confirmed edits.
#[derive(Default)]
struct FlatChanges {
    color: Option<[u8; 3]>,
    since: f64,
    pending: Option<f64>,
    candidates: Vec<i64>,
}

impl Watch for FlatChanges {
    type Part = Vec<i64>;
    fn see(&mut self, at: f64, frame: &Frame) {
        let mut pixels = frame.pixels().chunks_exact(BYTES_PER_PIXEL);
        let Some(pixel) = pixels.next() else { return };
        let rgb = [pixel[0], pixel[1], pixel[2]];
        let delta = |p: &[u8]| (0..3).map(|i| p[i].abs_diff(rgb[i])).max().unwrap_or(0);
        if pixels.any(|p| delta(p) > 12) {
            self.color = None;
            self.pending = None;
            return;
        }
        let change = self.color.map(|c| delta(&c));
        if change.is_none_or(|d| d > 10) {
            self.pending =
                (change.is_some_and(|d| d >= 64) && at - self.since >= 0.3).then_some(at);
            self.since = at;
            self.color = Some(rgb);
        }
        if let Some(t) = self.pending
            && at - t >= 0.3
        {
            self.candidates.push(us(t));
            self.pending = None;
        }
    }
    fn part(self) -> Self::Part {
        self.candidates
    }
}

fn shots_json(shots: &Shots, limit: f64, flat: Vec<i64>) -> Value {
    let end = shots.seconds.min(limit);
    let cuts = shots
        .cuts
        .iter()
        .filter(|c| c.at >= 0. && c.at < end)
        .map(|c| {
            json!({
                "atUs":us(c.at),"kind":c.kind,"spanUs":[us(c.span.0.max(0.)),us(c.span.1.min(end))]
            })
        })
        .collect::<Vec<_>>();
    let list = shots
        .shots
        .iter()
        .filter(|s| s.from < end && s.to > s.from)
        .map(|s| {
            json!({
                "sourceUs":[us(s.from),us(s.to.min(end))],"motion":s.motion,"camera":s.camera,
                "brightness":s.brightness,"sharpness":s.sharpness
            })
        })
        .collect::<Vec<_>>();
    json!({"durationUs":us(end),"estimatedDurationUs":us(shots.seconds),"cuts":cuts,"shots":list,
           "flatChangeCandidatesUs":flat})
}

type Outcome = Result<Value, Box<dyn std::error::Error>>;

fn listen(
    dirs: &AppDirs,
    path: &Path,
    stream: u32,
    sound: &Sound,
    id: &str,
    cancel: &AtomicBool,
) -> Outcome {
    let model = dirs.data.join(format!("whisper-models/ggml-{id}.bin"));
    if !matches!(id, "tiny" | "base" | "small") || !model.is_file() {
        return Ok(json!({"status":"unavailable","reason":"missing_whisper_weights"}));
    }
    if sound.speech.is_empty() {
        return Ok(json!({"status":"skipped","reason":"no_detected_speech","words":[]}));
    }
    let engine = Transcriber::new();
    let seconds = sound.seconds;
    // Keep nearby speech together. Only skip long silent gaps, with 500 ms of
    // context on either side. Said coalesces requests less than 8 s apart.
    let mut wanted = Vec::new();
    let mut start = 0.;
    for pair in sound.speech.windows(2) {
        if pair[1].0 - pair[0].1 >= 10. {
            wanted.push((start, pair[0].1 + 0.5));
            start = pair[1].0 - 0.5;
        }
    }
    wanted.push((start, sound.seconds));
    // The host stages only windows from the same source, worker, VAD, language
    // and weights. Replay the recogniser response through Said so settling,
    // word timing and filler detection are identical to uninterrupted runs.
    let resume = Path::new("hearing.json");
    let saved: Vec<([i64; 2], Vec<Segment>)> = if resume.is_file() {
        serde_json::from_reader(std::fs::File::open(resume)?)?
    } else {
        Vec::new()
    };
    let mut listener = Listener {
        model: id,
        language: Some("zh"),
        exact: false,
        listen: &mut |from, window| {
            let range = [us(from), us(from + window)];
            if let Some((_, segments)) = saved.iter().find(|(span, _)| *span == range) {
                println!(
                    "{}",
                    json!({"event":"hearing","sourceUs":range,"reused":true})
                );
                return Ok(segments.clone());
            }
            let spans = sound
                .speech
                .iter()
                .filter_map(|&(a, b)| {
                    let start = (a - from).max(0.);
                    let end = (b - from).min(window);
                    (end > start).then_some((start, end))
                })
                .collect();
            let segments = engine.transcribe(
                dirs,
                &TranscribeRequest {
                    path: path.to_string_lossy().into_owned(),
                    audio_stream: Some(stream),
                    source_start: from,
                    window,
                    model_id: id.into(),
                    language: Some("zh".into()),
                    speech: Some(spans),
                },
                move |stage| {
                    if let concat_speech::JobStage::Working { done, .. } = stage {
                        let fraction = (from + window * f64::from(done.clamp(0., 1.))) / seconds;
                        let percent = 20 + (fraction.clamp(0., 1.) * 79.) as i32;
                        println!("{}", json!({"event":"progress","percent":percent}));
                    }
                },
            )?;
            if resume.is_file() && wanted.len() > 1 {
                println!(
                    "{}",
                    json!({"event":"hearing","sourceUs":range,"segments":segments})
                );
            }
            Ok(segments)
        },
    };
    let said = Said::of(
        dirs,
        path,
        Some(stream),
        sound,
        &wanted,
        &mut listener,
        cancel,
    )?;
    let words = said
        .words
        .iter()
        .map(|w| {
            let start = us(w.start.clamp(0., sound.seconds));
            let end = us(w.end.clamp(0., sound.seconds));
            json!({
                "anchorUs":start,"sourceUs":(end>start).then_some([start,end]),
                "text":w.text,"confidence":w.confidence
            })
        })
        .collect::<Vec<_>>();
    let candidates = fillers::find(&said, sound, Some("zh"))
        .iter()
        .map(|f| {
            json!({
                "kind":format!("{:?}",f.kind),"sourceUs":[us(f.cut.0),us(f.cut.1)]
            })
        })
        .collect::<Vec<_>>();
    Ok(
        json!({"status":"completed","model":id,"language":"zh","words":words,
              "reviewRequired":true,
              "heardUs":times(&said.heard),"wordTimesExact":said.exact,
              "fillerCandidates":candidates}),
    )
}

fn run() -> Outcome {
    let args: Vec<_> = env::args().skip(1).collect();
    let [action, extension, model, rest @ ..] = args.as_slice() else {
        return Err("expected action, extension, model".into());
    };
    if extension.is_empty()
        || extension.len() > 12
        || !extension.bytes().all(|b| b.is_ascii_alphanumeric())
    {
        return Err("invalid extension".into());
    }
    let input = format!("input.{extension}");
    let path = Path::new(&input);
    if !path.symlink_metadata()?.is_file() {
        return Err("not a staged file".into());
    }
    let dirs = AppDirs::under(&env::current_dir()?);
    let info = concat_media::probe(path)?;
    let cancel = AtomicBool::new(false);
    let mut progress = progress();
    let threads = std::thread::available_parallelism().map_or(2, |n| n.get().min(4));
    let video = info.video.as_ref();
    let limit = info.duration.map_or(f64::INFINITY, |d| d.as_f64());
    let audio = info.audio.as_ref();
    let mut output = json!({
        "durationUs":info.duration.map(|t| us(t.as_f64())),
        "video":video.map(|v| json!({"stream":v.index,"width":v.width,"height":v.height,
            "codec":v.codec,"signal":format!("{:?}",v.signal),
            "fps":[v.frame_rate.fps().numerator(),v.frame_rate.fps().denominator()]})),
        "audio":audio.map(|a| json!({"stream":a.index,"rate":a.sample_rate,"channels":a.channels,"codec":a.codec})),
        "audioStreams":info.audio_streams.len(),
    });
    progress(0.);
    let result = match action.as_str() {
        "probe" => json!({"status":"completed"}),
        "timestamps" if video.is_some() => evidence::timestamps(path, &mut progress, limit)?,
        "picture" if rest.len() == 1 => {
            evidence::picture(path, info.require_video()?, rest[0].parse()?)?
        }
        "sound" if rest.len() == 2 => evidence::sound(
            path,
            audio.ok_or("no audio")?.index,
            rest[0].parse()?,
            rest[1].parse()?,
        )?,
        "shots" | "framing" => {
            if let Some(v) = video {
                if action == "shots" {
                    let shots =
                        Shots::of(&dirs, path, threads, &cancel, &mut |p| progress(p * 0.9))?;
                    if shots.shots.is_empty() || shots.seconds <= 0. {
                        return Err("no decoded shots".into());
                    }
                    let flat = if shots.cuts.is_empty()
                        && shots.shots.iter().all(|s| s.sharpness < 0.005)
                    {
                        let (reading, seconds) = Reading::of(path, 32, threads)?;
                        picture::read(
                            path,
                            reading,
                            &[Stretch::WHOLE],
                            seconds,
                            &|_| FlatChanges::default(),
                            &cancel,
                            &mut |p| progress(0.9 + p * 0.1),
                        )?
                        .into_iter()
                        .flatten()
                        .filter(|t| *t >= 0 && *t < us(limit))
                        .collect()
                    } else {
                        Vec::new()
                    };
                    shots_json(&shots, limit, flat)
                } else {
                    let (people, shots) = People::of(&dirs, path, threads, &cancel, &mut progress)?;
                    if v.height == 0 || v.width == 0 || shots.seconds <= 0. {
                        return Err("invalid picture".into());
                    }
                    let crop = reframe::plan(
                        &shots,
                        &people,
                        v.width as f64 / v.height as f64,
                        9. / 16.,
                        0.,
                        shots.seconds.min(limit),
                    );
                    let samples = people.samples.iter().filter(|s| s.at < limit).map(|sample| json!({
                        "atUs":us(sample.at),"personCandidates":sample.people,"centre":crop.centre(sample.at)
                    })).collect::<Vec<_>>();
                    json!({"target":[9,16],"size":crop.size,"samples":samples,"shotCount":shots.shots.len(),
                           "reviewRequired":true,"trackingScope":"shot"})
                }
            } else {
                json!({"status":"skipped","reason":"no_video_stream"})
            }
        }
        "vad" | "whisper" | "beats" => {
            if let Some(a) = audio {
                if action == "beats" {
                    let found =
                        beats::analyse_file(path, Some(a.index as usize), &cancel, &mut progress)?;
                    let marks = found
                        .beats
                        .iter()
                        .map(|b| {
                            json!({
                                "atUs":us(b.time),"confidence":b.confidence,"downbeat":b.downbeat
                            })
                        })
                        .collect::<Vec<_>>();
                    json!({"durationUs":us(found.seconds),"tempo":found.tempo,"beats":marks,
                           "downbeatsRequireReview":true})
                } else {
                    let mut activity = |p| progress(if action == "whisper" { 0.2 * p } else { p });
                    // The host only restores this state when content, stream
                    // and the VAD implementation match the original run.
                    let saved = Path::new("activity.json");
                    let mut sound = if action == "whisper" && saved.is_file() {
                        serde_json::from_slice::<Sound>(&std::fs::read(saved)?)?
                    } else {
                        Sound::of(&dirs, path, Some(a.index), &cancel, &mut activity)?
                    };
                    if sound.seconds <= 0. {
                        return Err("empty audio stream".into());
                    }
                    // Silero quantises to windows. Its final end can fall beyond
                    // the last decoded sample. Never propose that tail as a cut.
                    sound.seconds = sound.seconds.min(limit);
                    let end = sound.seconds;
                    sound.speech.retain_mut(|(a, b)| {
                        *a = a.max(0.);
                        *b = b.min(end);
                        *b > *a
                    });
                    if action == "vad" {
                        std::fs::File::create_new(saved).and_then(|mut f| {
                            use std::io::Write;
                            f.write_all(&serde_json::to_vec(&sound)?)
                        })?;
                        let gaps = Pauses::default().find(&sound, 0., sound.seconds);
                        json!({"durationUs":us(sound.seconds),"speechUs":times(&sound.speech),
                               "speechLevelDb":sound.speech_level(),"pauseCandidatesUs":times(&gaps)})
                    } else {
                        listen(&dirs, path, a.index, &sound, model, &cancel)?
                    }
                }
            } else {
                json!({"status":"skipped","reason":"no_audio_stream"})
            }
        }
        _ => return Err("unknown action".into()),
    };
    output["result"] = result;
    if output["result"]["status"].is_null() {
        output["result"]["status"] = json!("completed");
    }
    progress(1.);
    Ok(output)
}

fn main() -> ExitCode {
    if env::args().nth(1).as_deref() == Some("--version") {
        println!("vite-cut-analysis {}-alpha.2", env!("CARGO_PKG_VERSION"));
        return ExitCode::SUCCESS;
    }
    let start = Instant::now();
    match run() {
        Ok(data) => {
            println!(
                "{}",
                json!({"event":"result","elapsedMs":start.elapsed().as_millis(),"data":data})
            );
            ExitCode::SUCCESS
        }
        Err(error) => {
            println!("{}", json!({"event":"error","message":error.to_string()}));
            ExitCode::FAILURE
        }
    }
}
