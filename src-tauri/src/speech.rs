//! Read-aloud audio for the listen player.
//!
//! WKWebView's `speechSynthesis` only wraps `AVSpeechSynthesizer.speak`: no duration,
//! no seek, rate fixed per utterance, and only low-quality system voices. The same
//! synthesizer's offline `write` path renders far faster than realtime and reports
//! word markers, so each chunk of a note becomes a WAV file plus word timings that
//! the webview plays with a real media clock.

use serde::Serialize;
use tauri::{ipc::Channel, AppHandle, Manager, Window};

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct SpeechVoice {
    id: String,
    name: String,
    language: String,
    /// 1 default, 2 enhanced, 3 premium.
    quality: isize,
    /// The voice macOS uses for its current language.
    is_default: bool,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase", tag = "kind")]
#[cfg_attr(not(target_os = "macos"), expect(dead_code, reason = "only the macOS renderer sends events"))]
pub enum SpeechEvent {
    /// `words` is flat `[start, length, ms]` triples: UTF-16 range in the chunk text and its start time.
    Chunk { index: usize, path: String, duration: f64, words: Vec<u64> },
    Failed { message: String },
    Done,
}

#[tauri::command]
pub fn speech_voices() -> Vec<SpeechVoice> {
    platform::voices()
}

/// Renders `texts` in order, sending each finished chunk on `on_event`. Returns the
/// render's generation for `speech_stop`. Each window owns one render and its own
/// files; a new render in the same window cancels its previous one.
#[tauri::command]
pub fn speech_render(
    app: AppHandle,
    window: Window,
    texts: Vec<String>,
    voice: Option<String>,
    on_event: Channel<SpeechEvent>,
) -> Result<u64, String> {
    if texts.is_empty() {
        return Err("Nothing to read.".into());
    }
    let owner = window.label().to_string();
    let folder: String = owner.chars().map(|c| if c.is_ascii_alphanumeric() { c } else { '_' }).collect();
    let dir = app.path().app_cache_dir().map_err(|e| e.to_string())?.join("listen").join(folder);
    platform::supersede(&app, &owner);
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    app.asset_protocol_scope()
        .allow_directory(&dir, false)
        .map_err(|e| e.to_string())?;
    platform::render(&app, owner, texts, voice, dir, on_event)
}

/// Cancels render `generation` if it is still its window's latest, so a late stop from
/// a closed player can't cancel the render a newer one started.
#[tauri::command]
pub fn speech_stop(app: AppHandle, window: Window, generation: u64) {
    platform::stop(&app, window.label(), generation);
}

#[cfg(target_os = "macos")]
mod platform {
    use super::{SpeechEvent, SpeechVoice};
    use block2::RcBlock;
    use objc2::rc::Retained;
    use objc2::runtime::NSObjectProtocol;
    use objc2::{define_class, msg_send, sel, AllocAnyThread, ClassType};
    use objc2_avf_audio::{
        AVAudioBuffer, AVAudioCommonFormat, AVAudioPCMBuffer, AVSpeechBoundary,
        AVSpeechSynthesisMarker, AVSpeechSynthesisMarkerMark, AVSpeechSynthesisVoice,
        AVSpeechSynthesizer, AVSpeechSynthesizerDelegate, AVSpeechUtterance,
    };
    use objc2_foundation::{NSArray, NSObject, NSString};
    use std::cell::RefCell;
    use std::collections::HashMap;
    use std::path::PathBuf;
    use std::ptr::NonNull;
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::sync::{mpsc, Mutex};
    use tauri::{ipc::Channel, AppHandle};

    /// Unique id for every render. Callbacks carry theirs and drop data for any render
    /// no longer running.
    static NEXT_GENERATION: AtomicU64 = AtomicU64::new(1);
    /// The render each window is currently playing from.
    static LATEST: Mutex<Option<HashMap<String, u64>>> = Mutex::new(None);

    fn is_latest(owner: &str, generation: u64) -> bool {
        LATEST.lock().unwrap().as_ref().and_then(|latest| latest.get(owner)) == Some(&generation)
    }

    struct Rendered {
        index: usize,
        pcm: Vec<i16>,
        sample_rate: f64,
        /// `(start, length, frame)` per spoken word.
        words: Vec<(usize, usize, u64)>,
    }

    /// One render in flight. Lives on the main thread, where AppKit's run loop
    /// delivers the synthesizer's buffer, marker and delegate callbacks.
    struct Job {
        synth: Retained<AVSpeechSynthesizer>,
        _delegate: Retained<FinishDelegate>,
        voice: Option<Retained<AVSpeechSynthesisVoice>>,
        texts: Vec<String>,
        current: Rendered,
        writer: mpsc::Sender<Rendered>,
    }

    thread_local! {
        /// Running renders by generation, at most one per window.
        static JOBS: RefCell<HashMap<u64, Job>> = RefCell::new(HashMap::new());
    }

    define_class!(
        #[unsafe(super(NSObject))]
        #[name = "ChatGSDSpeechFinishDelegate"]
        struct FinishDelegate;

        unsafe impl NSObjectProtocol for FinishDelegate {}

        unsafe impl AVSpeechSynthesizerDelegate for FinishDelegate {
            #[unsafe(method(speechSynthesizer:didFinishSpeechUtterance:))]
            fn did_finish(&self, synthesizer: &AVSpeechSynthesizer, _utterance: &AVSpeechUtterance) {
                finish_chunk(synthesizer);
            }
        }
    );

    impl FinishDelegate {
        fn new() -> Retained<Self> {
            unsafe { msg_send![Self::alloc(), init] }
        }
    }

    pub fn voices() -> Vec<SpeechVoice> {
        let system = unsafe { AVSpeechSynthesisVoice::voiceWithLanguage(None) }
            .map(|voice| unsafe { voice.identifier() }.to_string());
        let voices = unsafe { AVSpeechSynthesisVoice::speechVoices() };
        voices
            .iter()
            .filter_map(|voice| {
                let id = unsafe { voice.identifier() }.to_string();
                // Siri voices are listed but an utterance given one plays the default voice, and
                // the `speech.synthesis.voice` set is the novelty voices (Bells, Bubbles...).
                if id.starts_with("com.apple.siri.") || id.starts_with("com.apple.speech.synthesis.voice.") {
                    return None;
                }
                Some(SpeechVoice {
                    is_default: system.as_deref() == Some(id.as_str()),
                    id,
                    name: unsafe { voice.name() }.to_string(),
                    language: unsafe { voice.language() }.to_string(),
                    quality: unsafe { voice.quality() }.0,
                })
            })
            .collect()
    }

    /// Ends the window's current render before its files are replaced.
    pub fn supersede(app: &AppHandle, owner: &str) {
        let previous = LATEST.lock().unwrap().get_or_insert_with(HashMap::new).remove(owner);
        if let Some(generation) = previous {
            end_job(app, generation);
        }
    }

    pub fn render(
        app: &AppHandle,
        owner: String,
        texts: Vec<String>,
        voice: Option<String>,
        dir: PathBuf,
        channel: Channel<SpeechEvent>,
    ) -> Result<u64, String> {
        // The marker-reporting `write` arrived in macOS 13; the app still launches on older systems.
        if !AVSpeechSynthesizer::class().responds_to(sel!(writeUtterance:toBufferCallback:toMarkerCallback:)) {
            return Err("Listening needs macOS 13 or later.".into());
        }
        let generation = NEXT_GENERATION.fetch_add(1, Ordering::SeqCst);
        LATEST.lock().unwrap().get_or_insert_with(HashMap::new).insert(owner.clone(), generation);
        let (writer, rendered) = mpsc::channel::<Rendered>();
        let writer_app = app.clone();
        let writer_owner = owner.clone();
        std::thread::spawn(move || write_chunks(&writer_app, &writer_owner, generation, dir, rendered, channel));
        app.run_on_main_thread(move || {
            if !is_latest(&owner, generation) {
                return;
            }
            let synth = unsafe { AVSpeechSynthesizer::new() };
            let delegate = FinishDelegate::new();
            unsafe { synth.setDelegate(Some(objc2::runtime::ProtocolObject::from_ref(&*delegate))) };
            let voice = voice.and_then(|id| unsafe {
                AVSpeechSynthesisVoice::voiceWithIdentifier(&NSString::from_str(&id))
            });
            let job = Job {
                synth,
                _delegate: delegate,
                voice,
                texts,
                current: Rendered { index: 0, pcm: Vec::new(), sample_rate: 0.0, words: Vec::new() },
                writer,
            };
            JOBS.with(|jobs| jobs.borrow_mut().insert(generation, job));
            start_chunk(generation);
        })
        .map_err(|e| e.to_string())?;
        Ok(generation)
    }

    pub fn stop(app: &AppHandle, owner: &str, generation: u64) {
        let mut latest = LATEST.lock().unwrap();
        let latest = latest.get_or_insert_with(HashMap::new);
        if latest.get(owner) != Some(&generation) {
            return;
        }
        latest.remove(owner);
        end_job(app, generation);
    }

    fn end_job(app: &AppHandle, generation: u64) {
        let _ = app.run_on_main_thread(move || {
            // Taken out first: stopping may call back into the delegate.
            let job = JOBS.with(|jobs| jobs.borrow_mut().remove(&generation));
            if let Some(job) = job {
                unsafe { job.synth.stopSpeakingAtBoundary(AVSpeechBoundary::Immediate) };
            }
        });
    }

    fn start_chunk(generation: u64) {
        let Some((synth, utterance)) = JOBS.with(|jobs| {
            let jobs = jobs.borrow();
            let job = jobs.get(&generation)?;
            let text = NSString::from_str(&job.texts[job.current.index]);
            let utterance = unsafe { AVSpeechUtterance::speechUtteranceWithString(&text) };
            unsafe { utterance.setVoice(job.voice.as_deref()) };
            Some((job.synth.clone(), utterance))
        }) else {
            return;
        };
        let on_buffer = RcBlock::new(move |buffer: NonNull<AVAudioBuffer>| {
            append_buffer(generation, unsafe { buffer.as_ref() });
        });
        let on_markers = RcBlock::new(move |markers: NonNull<NSArray<AVSpeechSynthesisMarker>>| {
            append_markers(generation, unsafe { markers.as_ref() });
        });
        // Called with no `JOBS` borrow held: AVFoundation may deliver callbacks re-entrantly.
        unsafe {
            synth.writeUtterance_toBufferCallback_toMarkerCallback(
                &utterance,
                RcBlock::as_ptr(&on_buffer),
                RcBlock::as_ptr(&on_markers),
            );
        }
    }

    fn with_current(generation: u64, f: impl FnOnce(&mut Rendered)) {
        JOBS.with(|jobs| {
            if let Some(job) = jobs.borrow_mut().get_mut(&generation) {
                f(&mut job.current);
            }
        });
    }

    fn append_buffer(generation: u64, buffer: &AVAudioBuffer) {
        let Some(pcm) = buffer.downcast_ref::<AVAudioPCMBuffer>() else { return };
        let frames = unsafe { pcm.frameLength() } as usize;
        if frames == 0 {
            return;
        }
        let format = unsafe { pcm.format() };
        let sample_rate = unsafe { format.sampleRate() };
        let common = unsafe { format.commonFormat() };
        with_current(generation, |current| {
            current.sample_rate = sample_rate;
            // Channel 0 only: the synthesizer renders mono.
            unsafe {
                if common == AVAudioCommonFormat::PCMFormatFloat32 {
                    let data = pcm.floatChannelData();
                    if data.is_null() {
                        return;
                    }
                    let samples = std::slice::from_raw_parts((*data).as_ptr(), frames);
                    current.pcm.extend(samples.iter().map(|s| (s.clamp(-1.0, 1.0) * i16::MAX as f32) as i16));
                } else if common == AVAudioCommonFormat::PCMFormatInt16 {
                    let data = pcm.int16ChannelData();
                    if data.is_null() {
                        return;
                    }
                    current.pcm.extend_from_slice(std::slice::from_raw_parts((*data).as_ptr(), frames));
                }
            }
        });
    }

    fn append_markers(generation: u64, markers: &NSArray<AVSpeechSynthesisMarker>) {
        with_current(generation, |current| {
            // Markers arrive just before the buffer holding their audio, so the frames
            // rendered so far place each word within one buffer (tens of milliseconds).
            // `byteSampleOffset` resets mid-utterance and is not usable as an absolute time.
            let frame = current.pcm.len() as u64;
            for marker in markers.iter() {
                if unsafe { marker.mark() } != AVSpeechSynthesisMarkerMark::Word {
                    continue;
                }
                let range = unsafe { marker.textRange() };
                current.words.push((range.location, range.length, frame));
            }
        });
    }

    fn finish_chunk(synthesizer: &AVSpeechSynthesizer) {
        let next = JOBS.with(|jobs| {
            let mut jobs = jobs.borrow_mut();
            let (&generation, job) = jobs.iter_mut().find(|(_, job)| std::ptr::eq(&*job.synth, synthesizer))?;
            let index = job.current.index + 1;
            let done = std::mem::replace(
                &mut job.current,
                Rendered { index, pcm: Vec::new(), sample_rate: 0.0, words: Vec::new() },
            );
            // A closed writer has failed and cancelled the render; stop synthesizing for it.
            if job.writer.send(done).is_err() || index >= job.texts.len() {
                // Dropping the job drops the writer's sender, which ends its stream.
                jobs.remove(&generation);
                return None;
            }
            Some(generation)
        });
        if let Some(generation) = next {
            start_chunk(generation);
        }
    }

    fn write_chunks(
        app: &AppHandle,
        owner: &str,
        generation: u64,
        dir: PathBuf,
        rendered: mpsc::Receiver<Rendered>,
        channel: Channel<SpeechEvent>,
    ) {
        let fail = |message: String| {
            let _ = channel.send(SpeechEvent::Failed { message });
            stop(app, owner, generation);
        };
        for chunk in rendered {
            if !is_latest(owner, generation) {
                return;
            }
            if chunk.pcm.is_empty() || chunk.sample_rate <= 0.0 {
                return fail("The voice produced no audio. Choose another voice in the player.".into());
            }
            let path = dir.join(format!("{generation}-{}.wav", chunk.index));
            if let Err(e) = std::fs::write(&path, wav(&chunk.pcm, chunk.sample_rate as u32)) {
                return fail(format!("Couldn't save the audio: {e}"));
            }
            let words = chunk
                .words
                .iter()
                .flat_map(|&(start, length, frame)| {
                    [start as u64, length as u64, frame * 1000 / chunk.sample_rate as u64]
                })
                .collect();
            let _ = channel.send(SpeechEvent::Chunk {
                index: chunk.index,
                path: path.to_string_lossy().into_owned(),
                duration: chunk.pcm.len() as f64 / chunk.sample_rate,
                words,
            });
        }
        if is_latest(owner, generation) {
            let _ = channel.send(SpeechEvent::Done);
        }
    }

    /// 16-bit mono PCM WAV.
    fn wav(samples: &[i16], sample_rate: u32) -> Vec<u8> {
        let data_len = (samples.len() * 2) as u32;
        let mut out = Vec::with_capacity(44 + data_len as usize);
        out.extend_from_slice(b"RIFF");
        out.extend_from_slice(&(36 + data_len).to_le_bytes());
        out.extend_from_slice(b"WAVEfmt ");
        out.extend_from_slice(&16u32.to_le_bytes());
        out.extend_from_slice(&1u16.to_le_bytes()); // PCM
        out.extend_from_slice(&1u16.to_le_bytes()); // mono
        out.extend_from_slice(&sample_rate.to_le_bytes());
        out.extend_from_slice(&(sample_rate * 2).to_le_bytes());
        out.extend_from_slice(&2u16.to_le_bytes());
        out.extend_from_slice(&16u16.to_le_bytes());
        out.extend_from_slice(b"data");
        out.extend_from_slice(&data_len.to_le_bytes());
        for sample in samples {
            out.extend_from_slice(&sample.to_le_bytes());
        }
        out
    }
}

#[cfg(not(target_os = "macos"))]
mod platform {
    use super::{SpeechEvent, SpeechVoice};
    use std::path::PathBuf;
    use tauri::{ipc::Channel, AppHandle};

    pub fn voices() -> Vec<SpeechVoice> {
        Vec::new()
    }

    pub fn supersede(_app: &AppHandle, _owner: &str) {}

    pub fn render(
        _app: &AppHandle,
        _owner: String,
        _texts: Vec<String>,
        _voice: Option<String>,
        _dir: PathBuf,
        _channel: Channel<SpeechEvent>,
    ) -> Result<u64, String> {
        Err("Listening is only available on macOS.".into())
    }

    pub fn stop(_app: &AppHandle, _owner: &str, _generation: u64) {}
}
