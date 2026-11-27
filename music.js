// Music player: a round button that stretches into a small player for the
// tracks listed in music/tracks.json and for audio files the visitor opens.
// The spectrum of what is playing is published as `window.musicSpectrum`; the
// dot background reads it every frame and turns into a graphic equalizer.
(() => {
  const root = document.querySelector('#music');
  if (!root) return;

  const controls = root.closest('.controls');
  const toggle = root.querySelector('#music-toggle');
  const panel = root.querySelector('#music-panel');
  const title = root.querySelector('#music-title');
  const playButton = root.querySelector('#music-play');
  const nextButton = root.querySelector('#music-next');
  const fileButton = root.querySelector('#music-file');
  const fileInput = root.querySelector('#music-input');
  const status = document.querySelector('#music-status');

  // ---------------------------------------------------------------- spectrum

  // 30 bands, roughly a third of an octave each, like a 30-band graphic EQ.
  const BANDS = 30;
  const LOW_HZ = 32;
  const HIGH_HZ = 16000;
  const BAND_STEP = Math.pow(HIGH_HZ / LOW_HZ, 1 / (BANDS - 1));
  // Bass needs narrow FFT bins, treble needs a short window to stay on the beat,
  // so the two halves of the spectrum are measured with different FFT sizes.
  const SPLIT_HZ = 300;
  const LOW_FFT = 4096;
  const HIGH_FFT = 2048;

  const RANGE_DB = 40;          // level difference between an empty and a full bar
  const HEADROOM = 0.92;        // where the loudest band sits once gain has settled
  const GAIN_FLOOR_DB = -60;    // quieter material than this is not boosted further
  const GAIN_ATTACK = 0.04;     // seconds
  const GAIN_RELEASE_DB = 1.5;  // per second
  const ATTACK = 0.012;         // seconds for a bar to rise
  const RELEASE = 0.16;         // seconds for a bar to fall
  const PEAK_HOLD = 0.4;        // seconds a peak marker stays before falling
  const PEAK_GRAVITY = 2.4;

  const levels = new Float32Array(BANDS);
  const peaks = new Float32Array(BANDS);
  const peakHold = new Float32Array(BANDS);
  const peakSpeed = new Float32Array(BANDS);
  const bandDecibels = new Float32Array(BANDS);

  const audio = new Audio();
  audio.preload = 'auto';

  let analysis = null; // { context, taps, bands }
  let analysisFailed = false;
  let reference = GAIN_FLOOR_DB;

  // FFT bin k covers k ± 0.5; returns how much of each bin lies inside the band.
  function bandWeights(lowHz, highHz, hzPerBin, binCount) {
    const from = lowHz / hzPerBin;
    const to = highHz / hzPerBin;
    const first = Math.max(1, Math.floor(from + 0.5)); // bin 0 is DC
    const last = Math.min(binCount - 1, Math.floor(to + 0.5));
    const weights = [];
    for (let bin = first; bin <= last; bin++) {
      weights.push(Math.max(0, Math.min(to, bin + 0.5) - Math.max(from, bin - 0.5)));
    }
    return { first, weights };
  }

  // Routes the audio element through analysers on its way to the speakers.
  // Must first run inside a click so the browser lets the context start.
  function connectAnalysis() {
    if (analysis) {
      if (analysis.context.state !== 'running') analysis.context.resume().catch(() => {});
      return;
    }
    if (analysisFailed) return;
    let context = null;
    try {
      context = new (window.AudioContext || window.webkitAudioContext)();
      const source = context.createMediaElementSource(audio);
      source.connect(context.destination);
      const taps = [LOW_FFT, HIGH_FFT].map(size => {
        const analyser = context.createAnalyser();
        analyser.fftSize = size;
        analyser.smoothingTimeConstant = 0; // bars get their own attack / release below
        source.connect(analyser);
        return {
          analyser,
          hzPerBin: context.sampleRate / size,
          decibels: new Float32Array(analyser.frequencyBinCount),
          power: new Float32Array(analyser.frequencyBinCount),
        };
      });
      const bands = [];
      const edge = Math.sqrt(BAND_STEP);
      for (let band = 0; band < BANDS; band++) {
        const center = LOW_HZ * Math.pow(BAND_STEP, band);
        const tap = taps[center < SPLIT_HZ ? 0 : 1];
        bands.push({
          tap,
          ...bandWeights(center / edge, center * edge, tap.hzPerBin, tap.power.length),
        });
      }
      analysis = { context, taps, bands };
      if (context.state !== 'running') context.resume().catch(() => {});
    } catch (error) {
      // Without Web Audio the element still plays, just with no equalizer.
      analysisFailed = true;
      if (context) context.close().catch(() => {});
    }
  }

  // Called by the scene once per rendered frame.
  function update(dt) {
    const live = analysis;
    if (live) {
      for (const tap of live.taps) {
        tap.analyser.getFloatFrequencyData(tap.decibels);
        for (let bin = 0; bin < tap.power.length; bin++) {
          tap.power[bin] = Math.pow(10, tap.decibels[bin] / 10); // -Infinity -> 0
        }
      }
      let top = -Infinity;
      for (let band = 0; band < BANDS; band++) {
        const { tap, first, weights } = live.bands[band];
        let power = 0;
        for (let i = 0; i < weights.length; i++) power += tap.power[first + i] * weights[i];
        const decibels = 10 * Math.log10(power);
        bandDecibels[band] = decibels;
        if (decibels > top) top = decibels;
      }
      // Slow automatic gain: only the overall scale adapts to the track's
      // loudness, the shape of the spectrum is shown exactly as measured.
      if (top > reference) reference += (top - reference) * (1 - Math.exp(-dt / GAIN_ATTACK));
      else reference = Math.max(GAIN_FLOOR_DB, top, reference - GAIN_RELEASE_DB * dt);
    }

    for (let band = 0; band < BANDS; band++) {
      let target = 0;
      if (live) {
        target = HEADROOM + (bandDecibels[band] - reference) / RANGE_DB;
        target = target > 0 ? Math.min(target, 1) : 0; // also maps silence (-Infinity) to 0
      }
      const level = levels[band];
      const rate = target > level ? ATTACK : RELEASE;
      const next = level + (target - level) * (1 - Math.exp(-dt / rate));
      levels[band] = next < 0.0005 ? 0 : next;

      if (levels[band] >= peaks[band]) {
        peaks[band] = levels[band];
        peakHold[band] = PEAK_HOLD;
        peakSpeed[band] = 0;
      } else if (peakHold[band] > 0) {
        peakHold[band] -= dt;
      } else {
        peakSpeed[band] += PEAK_GRAVITY * dt;
        peaks[band] = Math.max(levels[band], peaks[band] - peakSpeed[band] * dt);
      }
    }
  }

  const spectrum = { bands: BANDS, levels, peaks, active: false, update };
  window.musicSpectrum = spectrum;

  // ---------------------------------------------------------------- playlist

  const MANIFEST = 'music/tracks.json';
  const EMPTY_TITLE = '음원 파일을 열어 보세요';
  const UNPLAYABLE = '이 음원은 재생할 수 없어요.';

  const playlist = []; // { title, url, file?, converting?, converted?, broken? }
  let index = 0;       // track shown in the player
  let loaded = -1;     // track the audio element currently holds
  let wanted = false;  // the visitor asked for playback
  let statusTimer = 0;

  function say(text, duration) {
    if (!status) return;
    clearTimeout(statusTimer);
    if (text) status.textContent = text;
    status.toggleAttribute('data-visible', Boolean(text));
    if (text && duration) statusTimer = setTimeout(say, duration, '');
  }

  function titleFromName(name) {
    const base = name.split(/[\\/]/).pop().replace(/\.[^.]+$/, '');
    try {
      return decodeURIComponent(base);
    } catch (error) {
      return base;
    }
  }

  // Manifest entries are "file.mp3" or { "title": "…", "file": "file.mp3" },
  // with paths relative to the music/ folder.
  function readManifest(list, base) {
    const tracks = [];
    if (!Array.isArray(list)) return tracks;
    for (const entry of list) {
      const file = typeof entry === 'string' ? entry : entry && entry.file;
      if (typeof file !== 'string' || !file) continue;
      let url;
      try {
        url = new URL(file, base).href;
      } catch (error) {
        continue;
      }
      const name = entry && typeof entry.title === 'string' && entry.title.trim();
      tracks.push({ title: name || titleFromName(file), url });
    }
    return tracks;
  }

  function sync() {
    const track = playlist[index];
    title.textContent = track ? track.title : EMPTY_TITLE;
    title.title = track ? track.title : '';
    root.toggleAttribute('data-empty', !track);
    root.toggleAttribute('data-playing', wanted);
    playButton.setAttribute('aria-label', wanted ? '일시정지' : '재생');
    playButton.title = wanted ? '일시정지' : '재생';
    nextButton.hidden = playlist.length < 2;
    spectrum.active = wanted;
  }

  function select(next) {
    index = next;
    sync();
  }

  function play() {
    const track = playlist[index];
    if (!track) return;
    connectAnalysis();
    if (track.converting) {
      // The conversion starts the track itself once it is done.
      wanted = true;
      sync();
      return;
    }
    if (track.broken) {
      wanted = false;
      sync();
      say(UNPLAYABLE, 5000);
      return;
    }
    if (loaded !== index) {
      loaded = index;
      // Other origins must opt in via CORS, or the analyser would silence them.
      const external = !track.url.startsWith('blob:') && new URL(track.url).origin !== location.origin;
      if (external) audio.crossOrigin = 'anonymous';
      else audio.removeAttribute('crossorigin');
      audio.src = track.url;
    }
    wanted = true;
    sync();
    say('');
    audio.play().catch(error => {
      // AbortError only means another track or a pause took over, and a
      // track being converted is started again once it is ready.
      // A format the browser cannot play also fires an error event, which
      // converts the track; Firefox rejects play() before that event.
      if (error && error.name === 'AbortError') return;
      if (track.converting) return;
      if (error && error.name === 'NotSupportedError' && !track.converted) return;
      wanted = false;
      sync();
    });
  }

  function pause() {
    wanted = false;
    audio.pause();
    sync();
  }

  function next() {
    if (playlist.length < 2) return;
    select((index + 1) % playlist.length);
    if (wanted) play();
  }

  // Pickers often report no MIME type (FLAC and Opus on iOS and Android in
  // particular), so the extension decides when the type is missing.
  const AUDIO_TYPES = {
    mp3: 'audio/mpeg', mp2: 'audio/mpeg', mpga: 'audio/mpeg',
    m4a: 'audio/mp4', m4b: 'audio/mp4', m4r: 'audio/mp4', m4p: 'audio/mp4', alac: 'audio/mp4',
    mp4: 'video/mp4', m4v: 'video/mp4', mov: 'video/quicktime', '3gp': 'audio/3gpp', '3g2': 'audio/3gpp2',
    aac: 'audio/aac', adts: 'audio/aac',
    flac: 'audio/flac',
    wav: 'audio/wav', wave: 'audio/wav', bwf: 'audio/wav', w64: 'audio/wav', rf64: 'audio/wav',
    ogg: 'audio/ogg', oga: 'audio/ogg', opus: 'audio/ogg', spx: 'audio/ogg',
    weba: 'audio/webm', webm: 'audio/webm', mka: 'audio/x-matroska', mkv: 'video/x-matroska',
    aif: 'audio/aiff', aiff: 'audio/aiff', aifc: 'audio/aiff',
    caf: 'audio/x-caf',
    amr: 'audio/amr', awb: 'audio/amr-wb',
    au: 'audio/basic', snd: 'audio/basic',
    ac3: 'audio/ac3', eac3: 'audio/eac3', dts: 'audio/vnd.dts',
    wma: 'audio/x-ms-wma', wmv: 'video/x-ms-wmv', asf: 'video/x-ms-asf',
    ape: 'audio/x-ape', wv: 'audio/x-wavpack', tta: 'audio/x-tta', tak: 'audio/x-tak',
    mpc: 'audio/x-musepack', dsf: 'audio/x-dsf', dff: 'audio/x-dff',
    ra: 'audio/x-realaudio', rm: 'audio/x-pn-realaudio', voc: 'audio/x-voc',
    avi: 'video/x-msvideo', flv: 'video/x-flv', ts: 'video/mp2t', mts: 'video/mp2t',
  };
  const GENERIC_TYPES = /^(application\/octet-stream|binary\/octet-stream|application\/x-unknown)?$/i;

  function extensionOf(name) {
    const match = /\.([^.\\/]+)$/.exec(name);
    return match ? match[1].toLowerCase() : '';
  }

  function isAudioFile(file) {
    if (/^(audio|video)\//i.test(file.type)) return true;
    if (!GENERIC_TYPES.test(file.type) && !/^application\/(ogg|vnd\.rn-realmedia)/i.test(file.type)) return false;
    return Object.prototype.hasOwnProperty.call(AUDIO_TYPES, extensionOf(file.name));
  }

  // Safari cannot play a blob URL whose blob has no type, so the file gets one.
  function typedFile(file) {
    const ext = extensionOf(file.name);
    const type = (Object.prototype.hasOwnProperty.call(AUDIO_TYPES, ext) && AUDIO_TYPES[ext])
      || (GENERIC_TYPES.test(file.type) ? '' : file.type);
    return type && type !== file.type ? file.slice(0, file.size, type) : file;
  }

  function addFiles(files) {
    const first = playlist.length;
    let skipped = 0;
    for (const file of files) {
      if (!isAudioFile(file)) {
        skipped++;
        continue;
      }
      playlist.push({ title: titleFromName(file.name), url: URL.createObjectURL(typedFile(file)), file });
    }
    if (skipped) say(skipped === files.length ? '음원 파일이 아니에요.' : '음원이 아닌 파일은 건너뛰었어요.', 5000);
    if (playlist.length === first) return;
    select(first);
    play();
  }

  // ---------------------------------------------------------------- conversion

  // When the browser cannot play a file itself, it is turned into plain PCM
  // WAV, which every browser plays: first with the browser's own decoder,
  // then, for codecs the browser lacks (ALAC, AIFF, WMA, APE, WavPack, DSD…),
  // with ffmpeg compiled to WebAssembly, downloaded only when first needed.
  const FFMPEG_CORE = 'https://cdn.jsdelivr.net/npm/@ffmpeg/core@0.12.10/dist/umd/ffmpeg-core';

  function playbackRate() {
    return analysis ? analysis.context.sampleRate : 48000;
  }

  function encodeWav(buffer) {
    const channels = buffer.numberOfChannels;
    const frames = buffer.length;
    const bytes = frames * channels * 2;
    const view = new DataView(new ArrayBuffer(44 + bytes));
    const text = (offset, value) => {
      for (let i = 0; i < value.length; i++) view.setUint8(offset + i, value.charCodeAt(i));
    };
    text(0, 'RIFF');
    view.setUint32(4, 36 + bytes, true);
    text(8, 'WAVE');
    text(12, 'fmt ');
    view.setUint32(16, 16, true);
    view.setUint16(20, 1, true); // integer PCM
    view.setUint16(22, channels, true);
    view.setUint32(24, buffer.sampleRate, true);
    view.setUint32(28, buffer.sampleRate * channels * 2, true);
    view.setUint16(32, channels * 2, true);
    view.setUint16(34, 16, true);
    text(36, 'data');
    view.setUint32(40, bytes, true);
    const data = [];
    for (let channel = 0; channel < channels; channel++) data.push(buffer.getChannelData(channel));
    let offset = 44;
    for (let frame = 0; frame < frames; frame++) {
      for (let channel = 0; channel < channels; channel++) {
        const sample = Math.max(-1, Math.min(1, data[channel][frame]));
        view.setInt16(offset, sample < 0 ? sample * 0x8000 : sample * 0x7fff, true);
        offset += 2;
      }
    }
    return new Blob([view.buffer], { type: 'audio/wav' });
  }

  async function decodeWithBrowser(bytes) {
    const Offline = window.OfflineAudioContext || window.webkitOfflineAudioContext;
    const context = analysis ? analysis.context : new Offline(2, 1, playbackRate());
    const buffer = await new Promise((resolve, reject) => {
      // Older Safari only has the callback form and returns nothing.
      const promise = context.decodeAudioData(bytes, resolve, reject);
      if (promise && promise.catch) promise.catch(reject);
    });
    if (!buffer || !buffer.length) throw new Error('empty');
    return encodeWav(buffer);
  }

  // Runs in a worker so a long conversion does not freeze the page.
  const FFMPEG_WORKER = `
    let core = null;
    self.onmessage = async ({ data }) => {
      try {
        if (!core) {
          importScripts(data.core + '.js');
          const urls = btoa(JSON.stringify({ wasmURL: data.core + '.wasm', workerURL: '' }));
          core = await self.createFFmpegCore({ mainScriptUrlOrBlob: data.core + '.js#' + urls });
        }
        core.FS.writeFile('input', new Uint8Array(data.input));
        core.exec('-i', 'input', '-map', '0:a:0', '-vn', '-sn', '-dn',
          '-c:a', 'pcm_s16le', '-ar', String(data.rate), '-f', 'wav', 'output.wav');
        const ok = core.ret === 0;
        core.reset();
        try { core.FS.unlink('input'); } catch (error) {}
        if (!ok) throw new Error('ffmpeg could not decode the file');
        const output = core.FS.readFile('output.wav');
        core.FS.unlink('output.wav');
        self.postMessage({ output }, [output.buffer]);
      } catch (error) {
        self.postMessage({ error: String(error && error.message || error) });
      }
    };
  `;

  let ffmpegWorker = null;
  let ffmpegQueue = Promise.resolve();

  function decodeWithFFmpeg(bytes) {
    const job = ffmpegQueue.then(() => new Promise((resolve, reject) => {
      if (!ffmpegWorker) {
        const url = URL.createObjectURL(new Blob([FFMPEG_WORKER], { type: 'text/javascript' }));
        ffmpegWorker = new Worker(url);
        URL.revokeObjectURL(url);
      }
      const worker = ffmpegWorker;
      const done = () => {
        worker.onmessage = null;
        worker.onerror = null;
      };
      worker.onmessage = ({ data }) => {
        done();
        if (data.error) reject(new Error(data.error));
        else resolve(new Blob([data.output], { type: 'audio/wav' }));
      };
      worker.onerror = event => {
        // A crashed worker (out of memory, failed download) starts over next time.
        done();
        event.preventDefault();
        worker.terminate();
        if (ffmpegWorker === worker) ffmpegWorker = null;
        reject(new Error(event.message || 'ffmpeg worker failed'));
      };
      worker.postMessage({ core: FFMPEG_CORE, input: bytes, rate: playbackRate() }, [bytes]);
    }));
    ffmpegQueue = job.catch(() => {});
    return job;
  }

  async function sourceOf(track) {
    if (track.file) return track.file;
    const response = await fetch(track.url);
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return response.blob();
  }

  async function convert(track) {
    track.converting = true;
    say('이 형식은 변환해서 재생할게요…');
    try {
      const source = await sourceOf(track);
      let wav = null;
      try {
        wav = await decodeWithBrowser(await source.arrayBuffer());
      } catch (error) {
        say(ffmpegWorker ? '변환하는 중이에요…' : '변환 도구를 불러오는 중이에요… (처음 한 번, 약 30MB)');
        wav = await decodeWithFFmpeg(await source.arrayBuffer());
      }
      if (track.url.startsWith('blob:')) URL.revokeObjectURL(track.url);
      track.url = URL.createObjectURL(wav);
      track.converted = true;
      say('');
    } catch (error) {
      track.broken = true;
    }
    track.converting = false;
    if (playlist[index] !== track) return;
    if (track.broken) {
      wanted = false;
      sync();
      say(UNPLAYABLE, 5000);
    } else if (wanted) {
      play();
    }
  }

  audio.addEventListener('ended', () => {
    if (index + 1 < playlist.length) {
      select(index + 1);
      play();
    } else {
      wanted = false;
      select(0);
    }
  });

  // Keep in step with media keys and other controls outside the page.
  audio.addEventListener('play', () => {
    if (wanted) return;
    wanted = true;
    sync();
  });
  audio.addEventListener('pause', () => {
    if (!wanted || audio.ended) return;
    wanted = false;
    sync();
  });

  audio.addEventListener('error', () => {
    if (loaded < 0) return;
    const track = playlist[loaded];
    loaded = -1;
    if (track && !track.converted) {
      convert(track);
      return;
    }
    wanted = false;
    sync();
    say(UNPLAYABLE, 5000);
  });

  // ---------------------------------------------------------------- interface

  let open = false;

  function setOpen(next) {
    open = next;
    root.toggleAttribute('data-open', open);
    if (controls) controls.classList.toggle('music-open', open);
    panel.inert = !open;
    const label = open ? '음악 플레이어 닫기' : '음악 플레이어 열기';
    toggle.setAttribute('aria-expanded', String(open));
    toggle.setAttribute('aria-label', label);
    toggle.title = label;
  }

  toggle.addEventListener('click', () => {
    connectAnalysis(); // the first click is the gesture browsers want for audio
    setOpen(!open);
  });

  playButton.addEventListener('click', () => {
    if (!playlist.length) fileInput.click();
    else if (wanted) pause();
    else play();
  });

  nextButton.addEventListener('click', next);

  fileButton.addEventListener('click', () => fileInput.click());

  fileInput.addEventListener('change', () => {
    addFiles(Array.from(fileInput.files || []));
    fileInput.value = ''; // lets the same file be picked again
  });

  root.addEventListener('keydown', event => {
    if (event.key !== 'Escape' || !open) return;
    setOpen(false);
    toggle.focus({ preventScroll: true });
  });

  document.addEventListener('pointerdown', event => {
    if (open && !root.contains(event.target)) setOpen(false);
  });

  setOpen(false);
  sync();

  fetch(MANIFEST)
    .then(response => (response.ok ? response.json() : []))
    .then(list => {
      const tracks = readManifest(list, new URL(MANIFEST, document.baseURI));
      if (!tracks.length) return;
      // Hosted tracks come first, ahead of anything the visitor already opened.
      playlist.unshift(...tracks);
      if (loaded >= 0) loaded += tracks.length;
      index = playlist.length > tracks.length ? index + tracks.length : 0;
      sync();
    })
    .catch(() => {
      // No manifest: the player still works with files the visitor opens.
    });
})();
