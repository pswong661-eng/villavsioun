(function () {
  'use strict';

  var STATUS = {
    idle: 'Ready',
    connecting: 'Connecting',
    listening: 'Listening',
    speaking: 'Speaking',
    reconnecting: 'Reconnecting',
    ended: 'Ended',
  };

  var state = {
    open: false,
    phase: 'idle',
    muted: false,
    session: null,
    transport: null,
    mediaStream: null,
    audioContext: null,
    micAnalyser: null,
    remoteAnalyser: null,
    raf: 0,
    receiveTask: null,
    ending: false,
    reconnecting: false,
    interactionId: '',
    authToken: '',
    sdk: null,
    generation: 0,
    transcriptTurns: [],
    callStartedAt: 0,
    callEndedAt: 0,
    loggedInteractionId: '',
  };

  var els = {};

  function $(id) {
    return document.getElementById(id);
  }

  function setStatus(phase) {
    state.phase = phase;
    if (!els.statusLabel) return;
    els.statusLabel.textContent = STATUS[phase] || phase;
    els.status.classList.toggle('is-live', phase === 'listening' || phase === 'speaking');
  }

  function showError(message) {
    els.error.textContent = message;
    els.error.classList.add('is-visible');
  }

  function clearError() {
    els.error.textContent = '';
    els.error.classList.remove('is-visible');
  }

  function appendTranscript(source, text) {
    if (!text) return;
    var line = document.createElement('p');
    line.textContent = (source === 'user' ? 'You: ' : 'Concierge: ') + text;
    els.transcript.appendChild(line);
    els.transcript.scrollTop = els.transcript.scrollHeight;
    state.transcriptTurns.push({
      role: source === 'user' ? 'guest' : 'concierge',
      text: String(text),
    });
  }

  function resetCallLogState() {
    state.transcriptTurns = [];
    state.callStartedAt = 0;
    state.callEndedAt = 0;
    state.loggedInteractionId = '';
  }

  function freezeCallDuration() {
    if (state.callStartedAt && !state.callEndedAt) state.callEndedAt = Date.now();
  }

  function callStillActive() {
    return Boolean(
      state.interactionId &&
      !state.callEndedAt &&
      (state.phase === 'connecting' ||
        state.phase === 'listening' ||
        state.phase === 'speaking' ||
        state.phase === 'reconnecting')
    );
  }

  function callDurationSec() {
    if (!state.callStartedAt) return 0;
    var endedAt = state.callEndedAt || Date.now();
    return Math.max(0, Math.floor((endedAt - state.callStartedAt) / 1000));
  }

  function guestTranscriptText() {
    var parts = [];
    for (var i = 0; i < state.transcriptTurns.length; i += 1) {
      if (state.transcriptTurns[i].role === 'guest') parts.push(state.transcriptTurns[i].text);
    }
    return parts.join(' ').trim();
  }

  function fullTranscriptText() {
    var parts = [];
    for (var i = 0; i < state.transcriptTurns.length; i += 1) {
      parts.push(state.transcriptTurns[i].text);
    }
    return parts.join(' ').trim();
  }

  function languageFromLocale(locale) {
    var value = String(locale || '').toLowerCase();
    if (value.indexOf('th') === 0) return 'Thai';
    if (value.indexOf('lo') === 0) return 'Lao';
    if (value.indexOf('zh') === 0) return 'Chinese';
    if (value.indexOf('en') === 0 || !value) return 'English';
    try {
      var name = new Intl.DisplayNames(['en'], { type: 'language' }).of(value.split('-')[0]);
      if (name) return name;
    } catch (err) {
      // Fall through to English when the locale cannot be named.
    }
    return 'English';
  }

  function detectLanguage() {
    var text = guestTranscriptText() || fullTranscriptText();
    if (/[\u0E00-\u0E7F]/.test(text)) return 'Thai';
    if (/[\u0E80-\u0EFF]/.test(text)) return 'Lao';
    if (/[\u3400-\u9FFF\uF900-\uFAFF]/.test(text)) return 'Chinese';
    return languageFromLocale(navigator.language || navigator.userLanguage || 'en');
  }

  function summarizeDevice(ua) {
    var value = String(ua || '');
    var mobile = /Mobi|Android|iPhone|iPad|iPod/i.test(value);
    var kind = mobile ? 'Mobile' : 'Desktop';
    var browser = 'Browser';
    if (/Edg\//.test(value)) browser = 'Edge';
    else if (/SamsungBrowser\//.test(value)) browser = 'Samsung';
    else if (/Firefox\//.test(value)) browser = 'Firefox';
    else if (/Chrome\//.test(value) || /CriOS\//.test(value)) browser = 'Chrome';
    else if (/Safari\//.test(value)) browser = 'Safari';
    return kind + ' ' + browser;
  }

  function formatTranscript() {
    var lines = [];
    for (var i = 0; i < state.transcriptTurns.length; i += 1) {
      var turn = state.transcriptTurns[i];
      lines.push((turn.role === 'guest' ? 'Guest: ' : 'Concierge: ') + turn.text);
    }
    return lines.join('\n');
  }

  function firstGuestQuestion() {
    for (var i = 0; i < state.transcriptTurns.length; i += 1) {
      if (state.transcriptTurns[i].role === 'guest') {
        return String(state.transcriptTurns[i].text || '').trim().slice(0, 240);
      }
    }
    return '';
  }

  function countTurns(role) {
    var count = 0;
    for (var i = 0; i < state.transcriptTurns.length; i += 1) {
      if (state.transcriptTurns[i].role === role) count += 1;
    }
    return count;
  }

  var MAX_LOG_BODY_BYTES = 60 * 1024;

  function utf8ByteLength(text) {
    var value = String(text || '');
    if (typeof TextEncoder === 'function') {
      return new TextEncoder().encode(value).length;
    }
    return unescape(encodeURIComponent(value)).length;
  }

  function truncateUtf8(text, maxBytes) {
    var value = String(text || '');
    if (maxBytes <= 0) return '';
    if (utf8ByteLength(value) <= maxBytes) return value;
    var low = 0;
    var high = value.length;
    while (low < high) {
      var mid = Math.ceil((low + high) / 2);
      if (utf8ByteLength(value.slice(0, mid)) <= maxBytes) low = mid;
      else high = mid - 1;
    }
    if (low > 0) {
      var code = value.charCodeAt(low - 1);
      if (code >= 0xd800 && code <= 0xdbff) low -= 1;
    }
    return value.slice(0, low);
  }

  function serializeCallLog(payload) {
    var body = JSON.stringify(payload);
    if (utf8ByteLength(body) <= MAX_LOG_BODY_BYTES) return body;
    var transcript = String(payload.transcript || '');
    while (transcript && utf8ByteLength(body) > MAX_LOG_BODY_BYTES) {
      transcript = truncateUtf8(transcript, Math.max(0, utf8ByteLength(transcript) - 1024));
      payload.transcript = transcript;
      body = JSON.stringify(payload);
    }
    return body;
  }

  function sendCallLog(endReason) {
    try {
      var interactionId = state.interactionId;
      if (!interactionId) return;
      if (state.loggedInteractionId === interactionId) return;
      var durationSec = callDurationSec();
      if (durationSec < 1 && state.transcriptTurns.length === 0) {
        if (state.callEndedAt) state.loggedInteractionId = interactionId;
        return;
      }
      state.loggedInteractionId = interactionId;
      var payload = {
        session_id: interactionId,
        duration_sec: durationSec,
        end_reason: endReason,
        language: detectLanguage(),
        guest_turns: countTurns('guest'),
        ai_turns: countTurns('concierge'),
        first_guest_question: firstGuestQuestion(),
        transcript: formatTranscript(),
        page_url: location.href,
        device: summarizeDevice(navigator.userAgent),
      };
      fetch('/api/log-call', {
        method: 'POST',
        keepalive: true,
        headers: {
          'Content-Type': 'application/json',
          'X-Villa-Concierge': '1',
        },
        body: serializeCallLog(payload),
      }).catch(function () {});
    } catch (err) {
      // Logging must never interrupt the voice UI.
    }
  }

  function rmsFromAnalyser(analyser) {
    if (!analyser) return 0;
    var data = new Uint8Array(analyser.fftSize);
    analyser.getByteTimeDomainData(data);
    var sum = 0;
    for (var i = 0; i < data.length; i += 1) {
      var v = (data[i] - 128) / 128;
      sum += v * v;
    }
    return Math.sqrt(sum / data.length);
  }

  function drawOrb() {
    var canvas = els.canvas;
    if (!canvas) return;
    var ctx = canvas.getContext('2d');
    var w = canvas.width;
    var h = canvas.height;
    var mic = rmsFromAnalyser(state.micAnalyser);
    var remote = rmsFromAnalyser(state.remoteAnalyser);
    var level = Math.min(1, Math.max(mic, remote) * 3.2);
    ctx.clearRect(0, 0, w, h);
    var cx = w / 2;
    var cy = h / 2;
    var radius = 46 + level * 22;
    var gradient = ctx.createRadialGradient(cx - 12, cy - 16, 8, cx, cy, radius + 18);
    gradient.addColorStop(0, 'rgba(255, 244, 230, 0.95)');
    gradient.addColorStop(0.45, 'rgba(212, 163, 115, 0.85)');
    gradient.addColorStop(1, 'rgba(212, 163, 115, 0.05)');
    ctx.beginPath();
    ctx.fillStyle = gradient;
    ctx.arc(cx, cy, radius, 0, Math.PI * 2);
    ctx.fill();

    var bars = els.wave.querySelectorAll('span');
    for (var b = 0; b < bars.length; b += 1) {
      var wobble = 8 + Math.abs(Math.sin(Date.now() / 180 + b)) * (10 + level * 28);
      bars[b].style.height = wobble + 'px';
    }

    var scale = 1 + level * 0.08;
    els.orb.style.transform = 'scale(' + scale.toFixed(3) + ')';
    state.raf = window.requestAnimationFrame(drawOrb);
  }

  function startVisualiser() {
    if (state.raf) return;
    drawOrb();
  }

  function stopVisualiser() {
    if (state.raf) window.cancelAnimationFrame(state.raf);
    state.raf = 0;
    if (els.orb) els.orb.style.transform = '';
  }

  async function ensureAudioContext() {
    var Ctx = window.AudioContext || window.webkitAudioContext;
    if (!Ctx) return;
    if (!state.audioContext) state.audioContext = new Ctx();
    if (state.audioContext.state === 'suspended') {
      await state.audioContext.resume();
    }
  }

  function connectAnalyser(stream, kind) {
    if (!state.audioContext || !stream) return;
    try {
      var source = state.audioContext.createMediaStreamSource(stream);
      var analyser = state.audioContext.createAnalyser();
      analyser.fftSize = 256;
      source.connect(analyser);
      if (kind === 'mic') state.micAnalyser = analyser;
      else state.remoteAnalyser = analyser;
    } catch (err) {
      console.warn('Audio visualiser unavailable', err);
    }
  }

  function unlockPlayback() {
    var audio = els.remoteAudio;
    audio.setAttribute('playsinline', '');
    audio.setAttribute('webkit-playsinline', '');
    audio.autoplay = true;
    audio.muted = false;
    // Chrome can leave play() pending forever when the element has no source yet.
    // The click gesture still helps Safari once remote tracks arrive.
    try {
      var playResult = audio.play();
      if (playResult && typeof playResult.catch === 'function') {
        playResult.catch(function () {});
      }
    } catch (err) {
      // Ignore autoplay rejection before the remote stream is attached.
    }
  }

  async function loadSdk() {
    if (state.sdk) return state.sdk;
    state.sdk = await import('/js/vendor/gemini-live.mjs');
    return state.sdk;
  }

  async function requestMic() {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      var unsupported = new Error('This browser cannot use the microphone.');
      unsupported.code = 'mic_unsupported';
      throw unsupported;
    }
    try {
      return await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        },
      });
    } catch (err) {
      var denied = new Error('Microphone permission is needed to talk with the concierge.');
      denied.code = 'mic_denied';
      throw denied;
    }
  }

  function isCurrentCall(generation) {
    return state.generation === generation && state.open && !state.ending;
  }

  function stopStream(stream) {
    if (!stream) return;
    stream.getTracks().forEach(function (track) {
      track.stop();
    });
  }

  function resetTransport() {
    if (!state.transport) return;
    try {
      if (typeof state.transport.close === 'function') state.transport.close();
    } catch (err) {
      // Ignore transport cleanup errors between calls.
    }
    state.transport = null;
  }

  async function createServerSession() {
    var controller = typeof AbortController === 'function' ? new AbortController() : null;
    var timer = controller ? window.setTimeout(function () { controller.abort(); }, 25000) : 0;
    var response;
    try {
      response = await fetch('/api/live-session', {
        method: 'POST',
        headers: {
          Accept: 'application/json',
          'X-Villa-Concierge': '1',
        },
        signal: controller ? controller.signal : undefined,
      });
    } finally {
      if (timer) window.clearTimeout(timer);
    }
    var payload = {};
    try {
      payload = await response.json();
    } catch (err) {
      payload = {};
    }
    if (!response.ok) {
      var error = new Error(payload.message || 'The concierge could not start.');
      error.status = response.status;
      error.code = payload.error || 'session_failed';
      throw error;
    }
    return payload;
  }

  function friendlyError(err) {
    if (!err) return 'The concierge could not start. Please try again shortly.';
    if (err.code === 'mic_denied') {
      return 'Please allow microphone access, then tap Call AI Concierge again.';
    }
    if (err.code === 'mic_unsupported') {
      return 'This browser cannot start a voice conversation. Please use the Email, Airbnb, or Trip.com buttons instead.';
    }
    if (err.status === 429 || err.code === 'rate_limited') {
      return 'The concierge is busy just now. Please wait a little while, or use the Email button.';
    }
    if (err.status === 503 || err.code === 'missing_api_key') {
      return 'The concierge is not available just now. Please use the Email, Airbnb, or Trip.com buttons.';
    }
    if (err.status === 403) {
      return 'The concierge can only start from the Villa Visoun website.';
    }
    if (!navigator.onLine) {
      return 'You appear to be offline. Please reconnect and try again.';
    }
    if (err.name === 'AbortError' || err.code === 'ABORT_ERR') {
      return 'The concierge took too long to start. Please try again.';
    }
    return err.message || 'The connection dropped. Please try again.';
  }

  async function abandonSession(session) {
    if (!session) return;
    try {
      await session.complete();
    } catch (err) {
      try {
        session.detach();
      } catch (detachErr) {
        // Ignore cleanup errors for a session that is no longer current.
      }
    }
  }

  async function connectSession(isReconnect, generation) {
    var sdk = await loadSdk();
    if (generation && !isCurrentCall(generation)) return;
    var ai = new sdk.GoogleGenAI({ apiKey: state.authToken, apiVersion: 'v1beta' });
    if (!isReconnect || !state.transport) {
      resetTransport();
      state.transport = new sdk.InteractionWebRTCTransport({
        mediaStream: state.mediaStream,
        audioElement: els.remoteAudio,
      });
    } else {
      state.transport.setAudioElement(els.remoteAudio);
    }

    var session = await ai.interactions.connect(
      state.interactionId,
      { transport: state.transport, api_version: 'v1beta' },
      { timeout_ms: 30000 }
    );
    if (generation && !isCurrentCall(generation)) {
      await abandonSession(session);
      return;
    }
    state.session = session;
    if (!state.callStartedAt) state.callStartedAt = Date.now();
    if (state.muted) session.transport.setAudioEnabled(false);
    setStatus('listening');
    if (!isReconnect) {
      await session.send(
        'The guest just opened the Villa Visoun website concierge. Please greet them warmly now in one or two short sentences, then wait for them to speak.'
      );
    }
    if (generation && state.generation !== generation) {
      // A newer call may already own global state. Only abandon this session.
      if (state.session === session) {
        await endCall(false);
      } else {
        await abandonSession(session);
      }
      return;
    }
    listen(session, generation);
  }

  async function listen(session, generation) {
    var transcripts = {};
    try {
      for await (var event of session.receive()) {
        if (state.session !== session || (generation && state.generation !== generation)) {
          if (state.session !== session) await abandonSession(session);
          break;
        }
        if (!event || !event.event_type) continue;
        var type = event.event_type;
        if (type === 'interaction.requires_reconnection') {
          setStatus('reconnecting');
          state.reconnecting = true;
          try {
            session.detach();
          } catch (err) {
            // The receive loop will end after detach.
          }
          break;
        }
        if (type === 'output.audio.start') setStatus('speaking');
        if (type === 'output.audio.stop' || type === 'output.interrupted') setStatus('listening');
        if (type === 'interaction.status_update' && event.status === 'idle') setStatus('listening');
        if (type === 'interaction.status_update' && event.status === 'in_progress' && state.phase !== 'speaking') {
          setStatus('listening');
        }
        if (type === 'output.transcript.start') {
          transcripts[event.transcript_id] = { source: event.source || 'model', parts: [] };
        } else if (
          type === 'output.transcript.delta' &&
          event.transcription_type !== 'interim' &&
          event.text &&
          transcripts[event.transcript_id]
        ) {
          transcripts[event.transcript_id].parts.push(event.text);
        } else if (type === 'output.transcript.stop') {
          var entry = transcripts[event.transcript_id];
          if (entry) {
            appendTranscript(entry.source, entry.parts.join(''));
            delete transcripts[event.transcript_id];
          }
        } else if (type === 'error') {
          showError('The concierge hit a problem. Please end the conversation and try again.');
        } else if (type === 'interaction.completed') {
          setStatus('ended');
          freezeCallDuration();
          sendCallLog('session_completed');
        } else if (type === 'interaction.cancelled') {
          setStatus('ended');
          freezeCallDuration();
          sendCallLog('session_cancelled');
        }
      }
    } catch (err) {
      if (state.session === session && (!generation || state.generation === generation) && !state.ending && !state.reconnecting) {
        showError(friendlyError(err));
        setStatus('ended');
        freezeCallDuration();
        sendCallLog('connection_error');
      }
    }

    if (state.session === session && (!generation || state.generation === generation) && state.reconnecting && !state.ending) {
      state.reconnecting = false;
      try {
        await connectSession(true, state.generation);
      } catch (err) {
        if (!generation || state.generation === generation) {
          showError('The connection dropped. Please end the conversation and try again.');
          setStatus('ended');
          freezeCallDuration();
          sendCallLog('connection_error');
        }
      }
      return;
    }

    if (
      state.session === session &&
      (!generation || state.generation === generation) &&
      !state.ending &&
      !state.reconnecting
    ) {
      freezeCallDuration();
      sendCallLog(state.phase === 'ended' ? 'session_completed' : 'connection_error');
    }
  }

  function stopTracks() {
    if (!state.mediaStream) return;
    state.mediaStream.getTracks().forEach(function (track) {
      track.stop();
    });
    state.mediaStream = null;
  }

  async function endCall(closeDrawer, endReason) {
    freezeCallDuration();
    sendCallLog(endReason || (closeDrawer ? 'drawer_closed' : 'user_ended'));
    state.ending = true;
    state.reconnecting = false;
    state.generation += 1;
    var session = state.session;
    state.session = null;
    if (session) {
      try {
        await session.complete();
      } catch (err) {
        try {
          session.detach();
        } catch (detachErr) {
          // Ignore cleanup errors after the guest ends the call.
        }
      }
    }
    stopTracks();
    resetTransport();
    if (els.remoteAudio) els.remoteAudio.srcObject = null;
    stopVisualiser();
    setStatus('ended');
    els.mute.disabled = true;
    els.mute.textContent = 'Mute';
    if (closeDrawer) close();
    state.ending = false;
  }

  function openDrawer() {
    state.open = true;
    els.overlay.classList.add('is-open');
    els.overlay.setAttribute('aria-hidden', 'false');
    document.body.style.overflow = 'hidden';
    document.body.classList.add('concierge-open');
    els.close.focus();
  }

  function close() {
    state.open = false;
    els.overlay.classList.remove('is-open');
    els.overlay.setAttribute('aria-hidden', 'true');
    document.body.style.overflow = '';
    document.body.classList.remove('concierge-open');
  }

  async function startCall() {
    if (state.phase === 'connecting' || state.phase === 'listening' || state.phase === 'speaking' || state.phase === 'reconnecting') {
      openDrawer();
      return;
    }
    clearError();
    els.transcript.innerHTML = '';
    els.mute.disabled = false;
    els.mute.textContent = 'Mute';
    state.muted = false;
    state.ending = false;
    resetCallLogState();
    state.interactionId = '';
    state.generation += 1;
    var generation = state.generation;
    resetTransport();
    openDrawer();
    setStatus('connecting');
    startVisualiser();

    try {
      unlockPlayback();
      await ensureAudioContext();
      if (!isCurrentCall(generation)) return;
      var stream = await requestMic();
      if (!isCurrentCall(generation)) {
        stopStream(stream);
        return;
      }
      state.mediaStream = stream;
      connectAnalyser(state.mediaStream, 'mic');
      var sessionInfo = await createServerSession();
      if (!isCurrentCall(generation)) return;
      state.interactionId = sessionInfo.interactionId;
      state.authToken = sessionInfo.authToken;
      await connectSession(false, generation);
      if (!isCurrentCall(generation)) return;
      window.setTimeout(function () {
        if (!isCurrentCall(generation)) return;
        if (els.remoteAudio && els.remoteAudio.srcObject) {
          connectAnalyser(els.remoteAudio.srcObject, 'remote');
          els.remoteAudio.play().catch(function () {});
        }
      }, 400);
    } catch (err) {
      if (state.generation !== generation) return;
      showError(friendlyError(err));
      await endCall(false, 'connection_error');
    }
  }

  function toggleMute() {
    if (!state.session || !state.session.transport) return;
    state.muted = !state.muted;
    state.session.transport.setAudioEnabled(!state.muted);
    els.mute.textContent = state.muted ? 'Unmute' : 'Mute';
  }

  function bind() {
    els.overlay = $('concierge-overlay');
    els.status = $('concierge-status');
    els.statusLabel = $('concierge-status-label');
    els.error = $('concierge-error');
    els.orb = $('concierge-orb');
    els.canvas = $('concierge-orb-canvas');
    els.wave = $('concierge-wave');
    els.mute = $('concierge-mute');
    els.end = $('concierge-end');
    els.close = $('concierge-close');
    els.transcript = $('concierge-transcript');
    els.transcriptToggle = $('concierge-transcript-toggle');
    els.remoteAudio = $('concierge-remote-audio');

    document.querySelectorAll('[data-concierge-open]').forEach(function (button) {
      button.addEventListener('click', function () {
        startCall();
      });
    });

    var hero = document.querySelector('.hero');
    var floatBtn = document.querySelector('.concierge-float');
    if (hero && floatBtn && 'IntersectionObserver' in window) {
      var observer = new IntersectionObserver(function (entries) {
        var heroVisible = entries.some(function (entry) { return entry.isIntersecting; });
        floatBtn.classList.toggle('is-visible', !heroVisible);
      }, { threshold: 0.18 });
      observer.observe(hero);
    } else if (floatBtn) {
      floatBtn.classList.add('is-visible');
    }

    els.mute.addEventListener('click', toggleMute);
    els.end.addEventListener('click', function () {
      endCall(false, 'user_ended');
    });
    els.close.addEventListener('click', function () {
      endCall(true, 'drawer_closed');
    });
    els.overlay.addEventListener('click', function (event) {
      if (event.target === els.overlay) endCall(true, 'drawer_closed');
    });
    els.transcriptToggle.addEventListener('click', function () {
      var open = els.transcript.classList.toggle('is-open');
      els.transcriptToggle.textContent = open ? 'Hide transcript' : 'Show transcript';
    });
    document.addEventListener('keydown', function (event) {
      if (event.key === 'Escape' && state.open) endCall(true, 'drawer_closed');
    });
    window.addEventListener('pagehide', function () {
      freezeCallDuration();
      sendCallLog('page_hidden');
    });
    window.addEventListener('pageshow', function (event) {
      if (!event.persisted || !callStillActive()) return;
      // bfcache restore can continue the same call, so a later end may log again.
      state.loggedInteractionId = '';
    });
    window.addEventListener('offline', function () {
      if (state.open && state.phase !== 'ended' && state.phase !== 'idle') {
        showError('The network connection dropped. Please reconnect and try again.');
        setStatus('reconnecting');
      }
    });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', bind);
  } else {
    bind();
  }
})();
