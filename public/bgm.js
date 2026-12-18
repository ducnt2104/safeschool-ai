(() => {
  'use strict';

  let audioCtx = null;
  let masterGain = null;
  let schedulerTimer = null;
  let noiseSource = null;
  let playing = false;
  let currentTrack = 'christmas';
  let currentVolume = 0.25;
  let stepIdx = 0;

  const NOTE_HZ = {
    C4: 261.63,
    D4: 293.66,
    E4: 329.63,
    F4: 349.23,
    G4: 392.0,
    A4: 440.0,
    B4: 493.88,
    C5: 523.25,
    D5: 587.33,
    E5: 659.25,
    F5: 698.46,
    G5: 783.99,
    A5: 880.0,
    G3: 196.0,
    A3: 220.0,
    F3: 174.61,
    C3: 130.81,
  };

  // Giai điệu Giáng sinh nhẹ nhàng kiểu hộp nhạc ấm (chỉ nốt dịu, nhịp chậm 520ms/nốt)
  const CHRISTMAS_SEQ = [
    ['E5', 'C4'],
    ['E5', 'G4'],
    ['E5', null],
    ['E5', 'C4'],
    ['E5', 'G4'],
    ['E5', null],
    ['E5', 'F4'],
    ['G5', 'C4'],
    ['C5', 'G3'],
    ['D5', 'B4'],
    ['E5', 'C4'],
    [null, null],
    ['F5', 'F3'],
    ['F5', 'A4'],
    ['F5', 'C4'],
    ['F5', null],
    ['F5', 'G3'],
    ['E5', 'C4'],
    ['E5', 'G4'],
    ['E5', null],
    ['D5', 'G3'],
    ['D5', 'B4'],
    ['E5', 'G4'],
    ['D5', 'G3'],
    ['G5', 'C4'],
    [null, 'G4'],
  ];

  // Piano thư giãn (Cadd9 - G/B - Am7 - Fmaj7 arpeggio nhẹ)
  const PIANO_SEQ = [
    ['C4', 'C3'],
    ['G4', null],
    ['D5', null],
    ['E5', 'G4'],
    ['B4', 'G3'],
    ['G4', null],
    ['D5', null],
    ['G5', 'B4'],
    ['A4', 'A3'],
    ['E5', null],
    ['G5', null],
    ['C5', 'E4'],
    ['F4', 'F3'],
    ['C5', null],
    ['E5', null],
    ['A5', 'C4'],
  ];

  function ensureContext() {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return null;
    if (!audioCtx || audioCtx.state === 'closed') {
      audioCtx = new AudioCtx();
      masterGain = audioCtx.createGain();
      masterGain.gain.setValueAtTime(0.0001, audioCtx.currentTime);
      masterGain.connect(audioCtx.destination);
    }
    if (audioCtx.state === 'suspended') {
      audioCtx.resume().catch(() => {});
    }
    return audioCtx;
  }

  function playSoftTone(freq, durationSec, { type = 'sine', gainPeak = 0.14, attack = 0.03 } = {}) {
    if (!audioCtx || !masterGain || !freq) return;
    const now = audioCtx.currentTime;
    const osc = audioCtx.createOscillator();
    const filter = audioCtx.createBiquadFilter();
    const noteGain = audioCtx.createGain();

    osc.type = type;
    osc.frequency.setValueAtTime(freq, now);

    filter.type = 'lowpass';
    filter.frequency.setValueAtTime(1600, now);

    noteGain.gain.setValueAtTime(0.0001, now);
    noteGain.gain.exponentialRampToValueAtTime(Math.max(0.001, gainPeak), now + attack);
    noteGain.gain.exponentialRampToValueAtTime(0.0001, now + durationSec);

    osc.connect(filter);
    filter.connect(noteGain);
    noteGain.connect(masterGain);

    osc.start(now);
    osc.stop(now + durationSec + 0.04);
  }

  function startRainLoop() {
    if (!audioCtx || !masterGain) return;
    stopRainLoop();
    const sampleRate = audioCtx.sampleRate || 44100;
    const length = sampleRate * 3;
    const buffer = audioCtx.createBuffer(1, length, sampleRate);
    const data = buffer.getChannelData(0);

    // Tạo tiếng mưa nâu/hồng dịu (Brown/Pink noise lọc mềm, không chói)
    let lastOut = 0;
    for (let i = 0; i < length; i += 1) {
      const white = Math.random() * 2 - 1;
      lastOut = (lastOut + 0.03 * white) / 1.03;
      data[i] = lastOut * 1.9;
    }

    const src = audioCtx.createBufferSource();
    src.buffer = buffer;
    src.loop = true;

    const lp = audioCtx.createBiquadFilter();
    lp.type = 'lowpass';
    lp.frequency.setValueAtTime(950, audioCtx.currentTime);

    const hp = audioCtx.createBiquadFilter();
    hp.type = 'highpass';
    hp.frequency.setValueAtTime(180, audioCtx.currentTime);

    const rainGain = audioCtx.createGain();
    rainGain.gain.setValueAtTime(0.28, audioCtx.currentTime);

    src.connect(hp);
    hp.connect(lp);
    lp.connect(rainGain);
    rainGain.connect(masterGain);
    src.start();
    noiseSource = src;
  }

  function stopRainLoop() {
    if (noiseSource) {
      try {
        noiseSource.stop();
        noiseSource.disconnect();
      } catch {}
      noiseSource = null;
    }
  }

  function stopTimersOnly() {
    if (schedulerTimer) {
      window.clearInterval(schedulerTimer);
      schedulerTimer = null;
    }
    stopRainLoop();
  }

  function runCurrentTrack() {
    stopTimersOnly();
    stepIdx = 0;

    if (currentTrack === 'lofi_rain') {
      startRainLoop();
      const lofiPads = [
        ['C4', 'G4'],
        ['B4', 'G3'],
        ['A4', 'E4'],
        ['F4', 'C4'],
      ];
      const tickRain = () => {
        if (!playing) return;
        const pair = lofiPads[stepIdx % lofiPads.length];
        stepIdx += 1;
        if (pair[0]) playSoftTone(NOTE_HZ[pair[0]], 3.2, { type: 'sine', gainPeak: 0.045, attack: 0.45 });
        if (pair[1]) playSoftTone(NOTE_HZ[pair[1]], 3.2, { type: 'triangle', gainPeak: 0.025, attack: 0.55 });
      };
      tickRain();
      schedulerTimer = window.setInterval(tickRain, 3200);
      return;
    }

    const seq = currentTrack === 'piano' ? PIANO_SEQ : CHRISTMAS_SEQ;
    const intervalMs = currentTrack === 'piano' ? 680 : 540;
    const isMusicBox = currentTrack === 'christmas';

    const tick = () => {
      if (!playing) return;
      const [lead, bass] = seq[stepIdx % seq.length];
      stepIdx += 1;
      if (lead && NOTE_HZ[lead]) {
        playSoftTone(NOTE_HZ[lead], isMusicBox ? 0.95 : 1.5, {
          type: 'sine',
          gainPeak: isMusicBox ? 0.14 : 0.12,
          attack: isMusicBox ? 0.015 : 0.04,
        });
      }
      if (bass && NOTE_HZ[bass]) {
        playSoftTone(NOTE_HZ[bass], 1.7, {
          type: 'triangle',
          gainPeak: 0.065,
          attack: 0.05,
        });
      }
    };
    tick();
    schedulerTimer = window.setInterval(tick, intervalMs);
  }

  function applyGain(volumePct) {
    const clamped = Math.max(0, Math.min(100, Number(volumePct) || 0));
    currentVolume = clamped / 100;
    if (audioCtx && masterGain && audioCtx.state !== 'closed') {
      const target = Math.max(0.0001, currentVolume * 0.48);
      try {
        masterGain.gain.cancelScheduledValues(audioCtx.currentTime);
        masterGain.gain.setTargetAtTime(target, audioCtx.currentTime, 0.05);
      } catch {}
    }
  }

  function start(track = currentTrack, volumePct = 25) {
    const ctx = ensureContext();
    if (!ctx) return false;
    currentTrack = track || 'christmas';
    playing = true;
    applyGain(volumePct);
    runCurrentTrack();
    return true;
  }

  function setTrack(track) {
    currentTrack = track || 'christmas';
    if (playing) {
      runCurrentTrack();
    }
  }

  function setVolume(volumePct) {
    applyGain(volumePct);
  }

  function stop() {
    playing = false;
    stopTimersOnly();
    if (audioCtx && masterGain && audioCtx.state !== 'closed') {
      try {
        masterGain.gain.cancelScheduledValues(audioCtx.currentTime);
        masterGain.gain.setValueAtTime(0.0001, audioCtx.currentTime);
      } catch {}
      try {
        audioCtx.close().catch(() => {});
      } catch {}
    }
    audioCtx = null;
    masterGain = null;
  }

  function resumeIfSuspended() {
    if (playing && audioCtx && audioCtx.state === 'suspended') {
      audioCtx.resume().catch(() => {});
    }
  }

  window.SafeSchoolBGM = {
    start,
    stop,
    setTrack,
    setVolume,
    resumeIfSuspended,
    isPlaying: () => playing,
  };
})();
