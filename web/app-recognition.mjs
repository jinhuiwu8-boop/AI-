const audioType = value => String(value ?? '').split(';')[0].trim().toLowerCase();
const nonempty = value => typeof value === 'string' && value.trim().length > 0;
const LOCAL_AUDIO_LIMITS = Object.freeze({ maxAudioBytes: 10485760, maxAudioSeconds: 60 });
const holdMessages = {
  DENIED: '麦克风权限未开启。可在系统设置中允许录音，或使用键盘语音。',
  BUSY: '手机没能读取麦克风。请结束通话或其他录音后再试，也可点文字框用键盘语音。',
  RETRY: '请在允许录音后重新按住说话。',
  SHORT: '说话时间太短，请按住说完再松开。',
  SILENT: '没有听到声音，请靠近手机再说一次。',
  LIMIT: '录音已达时长或大小上限，这段没有发送。请分段说。',
  CANCELLED: '录音已取消，没有发送。',
  CHANNEL: '录音通道还没连上。请重新进入图片开单，或点文字框用键盘语音。',
  UNAVAILABLE: '手机录音未完成。请点开单内容框，用键盘上的麦克风说话。'
};
const photoMessages = {
  CANCELLED: '已取消拍照，原文字已保留。',
  UNAVAILABLE: '未能打开相机。请确认系统相机可用，或粘贴开单内容。',
  EMPTY: '没能看清文字。请对准清晰的横排文字，靠近一点重拍。',
  INVALID: '这张照片无法读取，请重新拍摄。',
  BUSY: '手机正忙，请稍后再拍。',
  FAILED: '提取文字未完成，请重拍或直接输入。'
};

// The native channel accepts only bounded mono PCM16 WAV from the current press.
// It has no URL, file, cookie or generic JavaScript execution capability.
function decodeHoldWave(encoded, limits, BlobType) {
  const max = Math.min(limits.maxAudioBytes, LOCAL_AUDIO_LIMITS.maxAudioBytes);
  if (encoded.length < 60 || encoded.length > Math.ceil(max / 3) * 4 ||
      encoded.length % 4 || !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) throw Error();
  const data = atob(encoded);
  if (data.length > max || data.slice(0, 4) !== 'RIFF' || data.slice(8, 16) !== 'WAVEfmt ' ||
      data.slice(36, 40) !== 'data') throw Error();
  const bytes = new Uint8Array(data.length);
  for (let i = 0; i < data.length; i++) bytes[i] = data.charCodeAt(i);
  const view = new DataView(bytes.buffer), word = offset => view.getUint16(offset, true), size = offset => view.getUint32(offset, true);
  const rate = size(24), frames = size(40) / 2;
  if (size(4) !== bytes.length - 8 || size(16) !== 16 || word(20) !== 1 || word(22) !== 1 ||
      rate < 8000 || rate > 48000 || size(28) !== rate * 2 || word(32) !== 2 || word(34) !== 16 ||
      !Number.isInteger(frames) || size(40) !== bytes.length - 44 || frames < rate / 4 ||
      frames > rate * Math.min(60, limits.maxAudioSeconds ?? 60)) throw Error();
  return new BlobType([bytes], { type: 'audio/wav' });
}
export function validRecognitionStatus(value) {
  return ['JETSON_COMMAND', 'CLOUD_RULES'].includes(value?.provider) && typeof value.configured === 'boolean' && typeof value.text === 'boolean' && typeof value.voice === 'boolean' &&
    (value.provider === 'CLOUD_RULES' || value.configured || !value.text && !value.voice) && (value.reason === null || typeof value.reason === 'string') &&
    Number.isSafeInteger(value.limits?.maxTextChars) && value.limits.maxTextChars > 0 && Number.isSafeInteger(value.limits?.maxAudioBytes) && value.limits.maxAudioBytes > 0 &&
    (value.limits.maxAudioSeconds === undefined || Number.isSafeInteger(value.limits.maxAudioSeconds) && value.limits.maxAudioSeconds > 0) &&
    Array.isArray(value.audioMimeTypes) && (!value.voice || value.audioMimeTypes.length > 0) && value.audioMimeTypes.every(type => nonempty(type) && audioType(type).startsWith('audio/')) &&
    (value.lastVerifiedAt === null || typeof value.lastVerifiedAt === 'string' && Number.isFinite(Date.parse(value.lastVerifiedAt)));
}
export function createAppRecognition(ui, overrides = {}) {
  const localPreview = () => ui.state().data?.testWorkbench?.workspaceId === 'w43-offline-preview';
  const env = { navigator: globalThis.navigator, MediaRecorder: globalThis.MediaRecorder, crypto: globalThis.crypto, Blob: globalThis.Blob, TextEncoder: globalThis.TextEncoder,
    URL: globalThis.URL, fetch: globalThis.fetch?.bind(globalThis),
    setTimeout: globalThis.setTimeout?.bind(globalThis), clearTimeout: globalThis.clearTimeout?.bind(globalThis),
    setInterval: globalThis.setInterval?.bind(globalThis), clearInterval: globalThis.clearInterval?.bind(globalThis),
    window: globalThis.window, document: globalThis.document, now: () => performance.now(), ...overrides };
  const { h, button, notice } = ui;
  const sessions = new WeakMap(); let active = null, status = null, statusLoading = false, statusError = null;
  const applicable = () => { const state = ui.state(); return state.route === 'create' && state.bill?.type === 'SALE' && !state.bill.correction && !state.bill.sourceJobId; };
  const blocked = () => ui.state().busy || Boolean(ui.state().pending);
  const integratedTrial = () => ui.state().data?.mode === 'FIRST_DEVICE_TEST' && Boolean(ui.state().data?.appIntegratedTrial);
  const recognitionTrial = () => Boolean(ui.recognitionTrialScope?.()) &&
    /(?:^|\s)YJZIntegrated\/1(?=\s|$)/.test(env.navigator?.userAgent ?? '');
  const electronicReview = () => recognitionTrial() && ui.canReviewElectronic?.() === true;
  const nativeMic = () => ui.state().data?.mode === 'FIRST_DEVICE_TEST' && /(?:^|\s)YJZMic\/1(?=\s|$)/.test(env.navigator?.userAgent ?? '');
  const nativeMicTrial = () => nativeMic() && !integratedTrial() && !recognitionTrial();
  const recognitionWorkspace = () => ui.isTestWorkbench() || integratedTrial() || recognitionTrial();
  const nativeHold = () => /(?:^|\s)YJZHold\/1(?=\s|$)/.test(env.navigator?.userAgent ?? '');
  const nativePhoto = () => nativeHold() && nativeMic() && /(?:^|\s)YJZPhoto\/1(?=\s|$)/.test(env.navigator?.userAgent ?? '');
  const quickVoice = () => Boolean(env.window?.PointerEvent && recognitionWorkspace() && !nativeMicTrial() &&
    (recognitionTrial() || integratedTrial() || (ui.isTestWorkbench() && status?.voice)));
  const visible = session => applicable() && ui.state().bill === session.bill;
  const redraw = session => { if ((!session && applicable()) || session && visible(session)) ui.rerender(); };
  function getSession() {
    const bill = ui.state().bill;
    if (!applicable()) return null;
    if (!sessions.has(bill)) sessions.set(bill, { bill, text: '', revision: 0, generation: 0, candidate: null, attempt: null, pasteRequest: null, loading: false, message: '', error: '', audio: null, audioUrl: null, player: null, capture: null, consent: null, applied: false });
    return sessions.get(bill);
  }
  function stopPlayback(session) {
    if (!session.player) return;
    try { session.player.pause?.(); session.player.removeAttribute?.('src'); session.player.load?.(); } catch { /* Playback cleanup cannot discard the prepared Blob. */ }
    session.player = null;
  }
  function revokeAudio(session) { stopPlayback(session); if (session.audioUrl) env.URL.revokeObjectURL(session.audioUrl); session.audioUrl = null; }
  function clearTimer(capture) { if (capture.timer !== null) env.clearInterval(capture.timer); capture.timer = null; }
  function releaseCapture(capture) {
    clearTimer(capture);
    // A released finger and a closed microphone are independent events.
    if (!capture.stream || capture.tracksStopped) return;
    capture.tracksStopped = true;
    for (const track of capture.stream.getTracks()) {
      try { track.stop(); } catch { /* Release the other owned tracks as well. */ }
    }
  }
  function microphoneError(error) {
    if (nativeMicTrial()) return '麦克风未允许或无法使用，请检查APP麦克风权限后重试，也可输入文字；原文字和已有录音保留。';
    if (['NotAllowedError', 'SecurityError'].includes(error?.name)) return '麦克风权限未允许，可能受浏览器或系统限制；可使用独立浏览器页面、已有音频或文字。';
    if (['NotFoundError', 'DevicesNotFoundError'].includes(error?.name)) return '未找到可用麦克风；可连接麦克风后重试，或选择已有音频、输入文字。';
    if (['NotReadableError', 'TrackStartError'].includes(error?.name)) return '麦克风当前无法读取；可稍后重试，也可选择已有音频或文字，原文字和已有录音保留。';
    return '录音被浏览器中断或无法启动，原文字和已有音频保留；可重试或选择已有音频。';
  }
  function stopRecording(session, cancel = false) {
    const capture = session.capture; if (!capture) return;
    if (cancel || capture.phase === 'REQUESTING') capture.cancelled = true;
    clearTimer(capture);
    if (capture.phase === 'REQUESTING') { session.capture = null; releaseCapture(capture); session.message = '麦克风申请已取消；迟到的授权不会开始录音。'; return; }
    if (!capture.stopRequested && capture.recorder?.state !== 'inactive') {
      capture.stopRequested = true; capture.phase = 'STOPPING';
      if (!capture.cancelled) session.message = '正在结束录音并准备回放，请稍候；尚未发送识别。';
      try { capture.recorder.stop(); }
      catch { capture.cancelled = true; if (session.capture === capture) { session.capture = null; session.error = '录音结束失败，原文字和已有音频保留；可重录或选择已有音频。'; } releaseCapture(capture); }
    }
    if (capture.cancelled) { releaseCapture(capture); if (session.capture === capture) session.capture = null; }
  }
  function dispose(session, cancelRequests = false) {
    if (session.hold) endHold(session, session.hold, 'CANCELLED', false);
    stopRecording(session, true); revokeAudio(session);
    session.pasteRequest = null;
    if (cancelRequests) { session.generation += 1; session.attempt?.controller?.abort(); session.loading = false; }
  }
  function sync() {
    const current = getSession();
    if (active && (active !== current || !applicable())) {
      cancelPhoto(active, false);
      dispose(active, ui.state().bill !== active.bill || Boolean(active.attempt?.fromHold));
    }
    active = current;
    if (active?.photo && !photoCurrent(active, active.photo)) cancelPhoto(active, false);
  }
  async function loadStatus() {
    if (statusLoading) return;
    statusLoading = true; statusError = null;
    try { const result = await ui.request('/api/app-recognition/status'); if (!validRecognitionStatus(result)) throw new Error('识别状态回执不完整，未开放识别。'); status = result; }
    catch (error) { status = null; statusError = error.message || '暂不能取得识别状态。'; }
    finally { statusLoading = false; redraw(); }
  }
  const allowedType = type => Boolean(status?.audioMimeTypes.some(value => audioType(value) === audioType(type)));
  const hasCapability = kind => status?.[kind === 'TEXT' ? 'text' : 'voice'] === true;
  const localAudioType = type => /^audio\/[a-z0-9][a-z0-9.+-]*$/i.test(audioType(type));
  const localLimits = () => status?.limits ?? LOCAL_AUDIO_LIMITS;
  function setText(session, value, replaceSource = false) {
    if (!visible(session)) return;
    if (replaceSource || session.text !== value) ui.clearAppRecognition(session.bill);
    session.text = value;
    session.photoUndo = null;
    session.autoTranscript = null;
    session.revision += 1;
    session.consent = null;
    session.applied = false;
  }
  async function pasteText(session, control) {
    if (!visible(session) || blocked() || session.loading || session.capture || session.hold || session.photo || session.pasteRequest) return;
    const clipboard = env.navigator?.clipboard;
    const manualPaste = '请长按开单文字框选择“粘贴”，电脑可用 Ctrl+V。';
    if (typeof clipboard?.readText !== 'function') {
      session.error = manualPaste;
      redraw(session);
      env.document?.querySelector('#recognition-order-text')?.focus?.();
      return;
    }
    const currentText = session.text;
    const start = control.selectionStart ?? currentText.length;
    const end = control.selectionEnd ?? start;
    const request = { revision: session.revision };
    session.pasteRequest = request;
    const canUseResult = () => session.pasteRequest === request && request.revision === session.revision &&
      visible(session) && !blocked() && !session.loading && !session.capture;
    let focusInput = false;
    try {
      const pasted = (await clipboard.readText()).replace(/\r\n?/g, '\n');
      if (!canUseResult()) return;
      if (!pasted.trim()) {
        session.error = '剪贴板里没有可用文字，请先复制要开单的内容。';
        return;
      }
      const nextText = currentText.slice(0, start) + pasted + currentText.slice(end);
      setText(session, nextText);
      session.error = '';
      const maxChars = status?.limits.maxTextChars;
      session.message = maxChars && nextText.length > maxChars ? `已粘贴原文，当前识别每次最多${maxChars}字，请分段识别。` : '文字已粘贴，可修改后点击“识别文字”。';
    } catch {
      if (!canUseResult()) return;
      session.error = manualPaste;
      focusInput = true;
    } finally {
      if (session.pasteRequest === request) {
        session.pasteRequest = null;
        redraw(session);
        if (focusInput) env.document?.querySelector('#recognition-order-text')?.focus?.();
      }
    }
  }
  function setAudio(session, blob) {
    if (!blob || typeof blob.arrayBuffer !== 'function' || !Number.isSafeInteger(blob.size) || blob.size <= 0 || !localAudioType(blob.type)) throw new Error('请选择含有效音频格式的非空文件；原文字和明细保留。');
    if (blob.size > localLimits().maxAudioBytes) throw new Error('音频超过当前入口大小技术限制，请缩短或分段；原填写保留。');
    ui.clearAppRecognition(session.bill);
    revokeAudio(session); session.audio = blob; session.revision += 1; session.applied = false; session.consent = null; session.error = ''; session.message = '音频已准备，可本机回放；尚未发送识别。';
  }
  async function startRecording(session) {
    if (blocked() || session.loading || session.capture || env.document?.hidden) return;
    if (!env.navigator?.mediaDevices?.getUserMedia || !env.MediaRecorder) { session.error = nativeMicTrial() ? 'APP录音暂不可用，请检查麦克风权限后重试，也可输入文字。' : '此浏览器不能录音，可选择已有音频或输入文字；真实手机录音仍需实测。'; redraw(session); return; }
    ui.clearAppRecognition(session.bill);
    stopPlayback(session);
    const capture = { phase: 'REQUESTING', recorder: null, stream: null, timer: null, elapsed: 0, chunks: [], tracksStopped: false, cancelled: false, stopRequested: false, bytes: 0 };
    session.capture = capture; session.error = ''; session.message = '正在申请麦克风权限，尚未开始采集；可随时取消。'; redraw(session);
    try {
      capture.stream = await env.navigator.mediaDevices.getUserMedia({ audio: true });
      if (env.document?.hidden || !visible(session) || session.capture !== capture || capture.cancelled || blocked()) { releaseCapture(capture); if (session.capture === capture) { session.capture = null; session.message = '当前单据正在提交或已离开，未开始录音；可稍后重试。'; } return; }
      const mimes = ['audio/webm;codecs=opus', 'audio/ogg;codecs=opus', 'audio/mp4', 'audio/webm', 'audio/ogg'];
      const supported = mimes.filter(type => env.MediaRecorder.isTypeSupported?.(type));
      const mimeType = supported.find(allowedType) ?? supported[0];
      const recorder = new env.MediaRecorder(capture.stream, mimeType ? { mimeType } : undefined);
      capture.recorder = recorder;
      recorder.ondataavailable = event => {
        if (capture.cancelled || session.capture !== capture || !event.data?.size) return;
        capture.chunks.push(event.data); capture.bytes += event.data.size;
        if (capture.bytes > localLimits().maxAudioBytes) { session.error = '录音超过当前入口大小技术限制，已取消本次录音；原填写保留。'; stopRecording(session, true); redraw(session); }
      };
      recorder.onerror = event => { if (session.capture !== capture) { releaseCapture(capture); return; } session.error = microphoneError(event.error); stopRecording(session, true); session.message = ''; redraw(session); };
      recorder.onstop = () => {
        releaseCapture(capture);
        if (session.capture !== capture) return;
        session.capture = null;
        if (!capture.cancelled) {
          try {
            const recordedType = recorder.mimeType || '', chunkTypes = capture.chunks.map(chunk => chunk.type).filter(Boolean);
            const actualType = recordedType || chunkTypes[0] || '';
            if (!localAudioType(actualType) || chunkTypes.some(type => !localAudioType(type) || audioType(type) !== audioType(actualType))) throw new Error('浏览器未提供一致有效的音频格式，原音频保留；可选择已有音频或重录。');
            setAudio(session, new env.Blob(capture.chunks, { type: actualType }));
          } catch (error) { session.error = error.message; }
        }
        redraw(session);
      };
      recorder.start(1000);
      if (session.capture !== capture || capture.cancelled) { if (recorder.state !== 'inactive' && !capture.stopRequested) { capture.stopRequested = true; try { recorder.stop(); } catch { /* This cancelled capture owns no UI state. */ } } releaseCapture(capture); return; }
      capture.phase = 'RECORDING'; session.message = '正在录音；停止后可回放，取消不会发送。';
      capture.timer = env.setInterval(() => {
        if (session.capture !== capture || capture.phase !== 'RECORDING') return;
        capture.elapsed += 1; const clock = env.document?.querySelector('.recognition-timer'); if (visible(session) && clock) clock.textContent = `已录 ${capture.elapsed} 秒`;
        if (capture.elapsed >= (localLimits().maxAudioSeconds ?? LOCAL_AUDIO_LIMITS.maxAudioSeconds)) stopRecording(session);
      }, 1000);
    } catch (error) { releaseCapture(capture); if (session.capture === capture) { session.capture = null; session.error = microphoneError(error); session.message = ''; } }
    finally { redraw(session); }
  }
  // A press owns its pointer and audio until a deliberate release. Never rerender
  // a pressed button: replacing the DOM node would lose Android's pointer capture.
  let phonePort = null;
  const holdScope = () => ui.recognitionTrialScope?.() ?? ui.state().data?.appIntegratedTrial ?? ui.state().data?.testWorkbench;
  const scopeKey = () => {
    const scope = holdScope();
    return JSON.stringify([scope?.workspaceId, scope?.cloudInstanceId]);
  };
  const localRequestId = () => Array.from(env.crypto.getRandomValues(new Uint8Array(16)),
    n => n.toString(16).padStart(2, '0')).join('');

  // The camera runs in a separate activity. Keep only its request ID across
  // that pause. The photo never enters this document or a network request.
  function photoCurrent(session, request) {
    return active === session && session.photo === request && visible(session) &&
      !blocked() && !session.loading && !session.attempt && !session.hold && nativePhoto() &&
      request.customer === session.bill.customerId && request.revision === session.revision &&
      request.scope === scopeKey() && request.fingerprint === ui.billFingerprint() && quickVoice();
  }
  function finishPhoto(session, request, code, paint = true) {
    if (session.photo !== request) return;
    env.clearTimeout(request.deadline);
    session.photo = null;
    if (code) {
      session.message = code === 'CANCELLED' ? photoMessages.CANCELLED : '';
      session.error = code === 'CANCELLED' ? '' : photoMessages[code] || photoMessages.FAILED;
    }
    if (paint) redraw(session);
  }
  function cancelPhoto(session, paint = true, code = 'CANCELLED') {
    const request = session.photo;
    if (!request) return;
    try { phonePort?.postMessage('photo-cancel:' + request.id); } catch { /* Page has closed. */ }
    finishPhoto(session, request, code, paint);
  }
  function resumePhoto() {
    const session = active, request = session?.photo;
    if (!request || !phonePort || env.document?.hidden || request.port === phonePort) return;
    if (!photoCurrent(session, request)) { cancelPhoto(session); return; }
    try {
      request.port = phonePort;
      request.reading = true;
      phonePort.postMessage('photo-read:' + request.id);
      redraw(session);
    } catch { finishPhoto(session, request, 'FAILED'); }
  }
  function takePhoto(session, event) {
    if (!event?.isTrusted || !visible(session) || active !== session || !quickVoice() || blocked() ||
        session.loading || session.attempt || session.hold || session.capture || session.photo ||
        session.pasteRequest || env.document?.hidden) return;
    session.keyboardHelp = false;
    session.error = session.message = '';
    if (!nativePhoto() || !phonePort) {
      session.error = nativePhoto() ? '相机通道还没连上，请重新进入图片开单。' :
        '拍照输入需要新版手机应用。也可在相册提取文字后，点“粘贴文字”。';
      redraw(session); return;
    }
    stopPlayback(session);
    const request = { id: localRequestId(), port: phonePort, revision: session.revision,
      customer: session.bill.customerId, fingerprint: ui.billFingerprint(), scope: scopeKey() };
    session.photo = request;
    request.deadline = env.setTimeout(() => {
      if (session.photo === request) cancelPhoto(session, true, 'FAILED');
    }, 180000);
    try { phonePort.postMessage('photo:' + request.id); redraw(session); }
    catch { finishPhoto(session, request, 'UNAVAILABLE'); }
  }
  function receivePhoto(session, data) {
    const request = session.photo;
    if (!request || request.port !== phonePort) return;
    if (!photoCurrent(session, request)) { cancelPhoto(session); return; }
    if (data === 'photo-started:' + request.id) return;
    const error = 'photo-error:' + request.id + ':';
    if (data.startsWith(error)) {
      const code = data.length < 66 ? data.slice(error.length) : '';
      finishPhoto(session, request, Object.prototype.hasOwnProperty.call(photoMessages, code) ? code : 'FAILED');
      return;
    }
    const result = 'photo-result:' + request.id + ':';
    if (!data.startsWith(result)) return;
    if (data.length > result.length + 16384) { finishPhoto(session, request, 'INVALID'); return; }
    const text = data.slice(result.length).replace(/\r\n?/g, '\n').trim();
    if (!text) { finishPhoto(session, request, 'EMPTY'); return; }
    if (/[\u0000-\u0008\u000b-\u001f\u007f\u202a-\u202e\u2066-\u2069]/.test(text)) {
      finishPhoto(session, request, 'INVALID'); return;
    }
    const prior = session.text;
    const next = prior.trim() ? prior + (prior.endsWith('\n') ? '' : '\n') + text : text;
    finishPhoto(session, request, null, false);
    setText(session, next, true);
    session.photoUndo = { prior, revision: session.revision };
    session.candidate = null;
    session.message = next.length > (status?.limits.maxTextChars ?? Infinity) ?
      '已提取文字。内容较长，请分段识别。' :
      (prior.trim() ? '拍照文字已追加到末尾。' : '已提取文字。') + '核对后点“识别文字”。';
    redraw(session);
    const box = env.document?.querySelector?.('#recognition-order-text');
    if (box && prior.trim()) box.scrollTop = box.scrollHeight;
  }
  function undoPhoto(session, undo) {
    if (!visible(session) || session.photoUndo !== undo || session.revision !== undo.revision ||
        session.loading || session.hold || session.attempt || session.photo || session.pasteRequest || blocked()) return;
    setText(session, undo.prior, true);
    session.message = '已撤销这次拍照输入。';
    session.error = '';
    redraw(session);
  }
  function holdCurrent(session, press) {
    return session.hold === press && active === session && visible(session) && !blocked() &&
      !session.loading && !env.document?.hidden && press.generation === session.generation &&
      press.revision === session.revision && press.customer === session.bill.customerId &&
      press.scope === scopeKey() && quickVoice() && hasCapability('VOICE') &&
      (!press.port || phonePort === press.port);
  }
  function endHold(session, press, reason, paint = true) {
    if (session.hold !== press) return;
    session.hold = null;
    env.clearTimeout(press.deadline);
    env.clearInterval(press.clock);
    press.overlay.hidden = true;
    press.card?.classList.remove('is-holding');
    press.control.removeAttribute('data-speaking');
    if (press.port && reason) {
      try { press.port.postMessage('cancel:' + press.id); } catch { /* The page was revoked. */ }
    }
    if (press.recorder) {
      press.recorder.onstop = press.recorder.ondataavailable = press.recorder.onerror = null;
      try { if (press.recorder.state !== 'inactive') press.recorder.stop(); } catch { /* Release tracks below. */ }
    }
    releaseCapture(press);
    if (reason) {
      const noticeOnly = reason === 'CANCELLED' || reason === 'RETRY';
      session.message = noticeOnly ? holdMessages[reason] : '';
      session.error = noticeOnly ? '' : holdMessages[reason] || holdMessages.UNAVAILABLE;
      session.keyboardHelp = ['DENIED', 'BUSY', 'CHANNEL', 'UNAVAILABLE', 'SILENT'].includes(reason);
    }
    if (paint) redraw(session);
  }
  function acceptHold(session, press, audio) {
    if (!holdCurrent(session, press) || !press.released || press.cancel || press.started == null) {
      endHold(session, press, 'CANCELLED'); return;
    }
    try {
      if (!allowedType(audio.type)) throw Error();
      setAudio(session, audio);
    } catch { endHold(session, press, 'UNAVAILABLE'); return; }
    endHold(session, press, null, false);
    void recognize(session, 'VOICE', true);
  }
  function updateHoldDisplay(press) {
    const seconds = press.started == null ? 0 : Math.floor((env.now() - press.started) / 1000);
    const label = press.released ? '正在处理录音…' : press.cancel ? '松开取消' :
      press.started == null ? '正在打开麦克风…' : '松开识别';
    press.control.dataset.speaking = press.cancel ? 'cancel' : 'live';
    press.overlay.dataset.cancel = String(press.cancel);
    press.caption.textContent = label;
    press.time.textContent = press.started == null ? '请稍候' : press.cancel ? '移回按钮继续' :
      (press.limit - seconds <= 10 ? '还剩 ' + Math.max(0, press.limit - seconds) + ' 秒' :
        '0:' + String(seconds).padStart(2, '0') + ' · 上滑取消');
  }
  function holdReady(session, press) {
    if (press.started != null || press.released) return;
    if (!holdCurrent(session, press)) { endHold(session, press, 'CANCELLED'); return; }
    press.started = env.now();
    env.clearTimeout(press.deadline);
    press.deadline = env.setTimeout(() => endHold(session, press, 'LIMIT'), press.limit * 1000);
    updateHoldDisplay(press);
    press.clock = env.setInterval(() => {
      if (session.hold !== press) return;
      if (!holdCurrent(session, press)) { endHold(session, press, 'CANCELLED'); return; }
      updateHoldDisplay(press);
    }, 250);
  }
  function receivePhone(port, data) {
    const session = active, press = session?.hold;
    if (!session || port !== phonePort || typeof data !== 'string') return;
    if (data.startsWith('photo-')) { receivePhoto(session, data); return; }
    if (!press || press.port !== port) return;
    const separator = data.indexOf(':');
    if (separator < 1 || separator > 7 || data.slice(separator + 1, separator + 33) !== press.id) return;
    if (!holdCurrent(session, press)) { endHold(session, press, 'CANCELLED'); return; }
    if (data === 'started:' + press.id) { holdReady(session, press); return; }
    if (data.startsWith('error:' + press.id + ':')) {
      const code = data.length <= 54 ? data.slice(39) : '';
      endHold(session, press, Object.prototype.hasOwnProperty.call(holdMessages, code) ? code : 'UNAVAILABLE'); return;
    }
    if (data.startsWith('audio:' + press.id + ':') && press.released && press.started != null) {
      try { acceptHold(session, press, decodeHoldWave(data.slice(39), localLimits(), env.Blob)); }
      catch { endHold(session, press, 'UNAVAILABLE'); }
    }
  }
  function detachPhone() {
    if (phonePort) {
      if (active?.hold?.port === phonePort) endHold(active, active.hold, 'CANCELLED', false);
      try { phonePort.onmessage = null; phonePort.close(); } catch { /* WebView already closed. */ }
      phonePort = null;
    }
  }
  env.window?.addEventListener('message', event => {
    if (!nativeHold() || event.data !== 'YJZ_HOLD_PORT_V1' || !event.isTrusted ||
        event.source != null || event.ports?.length !== 1 || env.window.top !== env.window ||
        env.window.location?.href !== 'https://w33-test.jingfeiyunjiuzhang.cn/mobile#create' ||
        !['', 'null', env.window.location.origin].includes(event.origin)) return;
    detachPhone();
    const port = event.ports[0];
    phonePort = port;
    port.onmessage = message => receivePhone(port, message.data);
    port.start?.();
    resumePhoto();
  });
  async function webHold(session, press) {
    const get = constraints => env.navigator.mediaDevices.getUserMedia({ audio: constraints, video: false });
    try {
      // Some Android WebViews grant permission but cannot start the default
      // audio-processing chain. Try a plain mono stream before the device default.
      try {
        press.stream = await get({ channelCount: { ideal: 1 }, echoCancellation: false, noiseSuppression: false, autoGainControl: false });
      } catch (error) {
        if (!['NotReadableError', 'TrackStartError', 'OverconstrainedError'].includes(error?.name) ||
            !holdCurrent(session, press) || press.released) throw error;
        press.stream = await get(true);
      }
      if (!holdCurrent(session, press) || press.released) {
        releaseCapture(press); endHold(session, press, 'CANCELLED'); return;
      }
      const formats = ['audio/webm;codecs=opus', 'audio/mp4', 'audio/ogg;codecs=opus', 'audio/webm', 'audio/ogg'];
      const mimeType = formats.find(type => allowedType(type) && env.MediaRecorder.isTypeSupported?.(type));
      const recorder = press.recorder = new env.MediaRecorder(press.stream, mimeType ? { mimeType } : undefined);
      const chunks = [];
      let bytes = 0;
      recorder.ondataavailable = event => {
        if (session.hold !== press || !event.data?.size) return;
        bytes += event.data.size;
        if (bytes > localLimits().maxAudioBytes) { endHold(session, press, 'LIMIT'); return; }
        chunks.push(event.data);
      };
      recorder.onerror = () => endHold(session, press, 'UNAVAILABLE');
      recorder.onstop = () => {
        if (!press.released || session.hold !== press) { endHold(session, press, 'UNAVAILABLE'); return; }
        const type = recorder.mimeType || chunks[0]?.type;
        if (!bytes || !type || chunks.some(c => c.type && audioType(c.type) !== audioType(type))) {
          endHold(session, press, 'UNAVAILABLE'); return;
        }
        acceptHold(session, press, new env.Blob(chunks, { type }));
      };
      recorder.start(1000);
      holdReady(session, press);
    } catch (error) {
      releaseCapture(press);
      endHold(session, press, ['NotAllowedError', 'SecurityError'].includes(error?.name) ? 'DENIED' :
        ['NotReadableError', 'TrackStartError'].includes(error?.name) ? 'BUSY' : 'UNAVAILABLE');
    }
  }
  function pressStart(session, event, elements) {
    if (!event.isTrusted || event.button !== 0 || event.isPrimary === false || session.hold || session.capture ||
        session.pasteRequest || session.attempt || session.photo || session.loading || blocked() || !visible(session) ||
        !quickVoice() || statusLoading || !hasCapability('VOICE') || env.document?.hidden) return;
    event.preventDefault();
    const control = event.currentTarget;
    const press = { ...elements, control, card: control.closest?.('.speech-card'), pointer: event.pointerId, y: event.clientY, started: null,
      generation: session.generation, revision: session.revision, customer: session.bill.customerId,
      scope: scopeKey(), limit: Math.min(60, localLimits().maxAudioSeconds ?? 60), timer: null };
    session.hold = press;
    session.keyboardHelp = false;
    session.message = session.error = '';
    stopPlayback(session);
    try {
      control.setPointerCapture(event.pointerId);
      press.card?.classList.add('is-holding');
      press.overlay.dataset.dock = event.clientY < 252 ? 'below' : 'above';
      press.overlay.hidden = false;
      updateHoldDisplay(press);
      press.deadline = env.setTimeout(() => endHold(session, press, 'UNAVAILABLE'), 8000);
      if (nativeHold()) {
        if (!phonePort) { endHold(session, press, 'CHANNEL'); return; }
        if (!nativeMic() || !allowedType('audio/wav')) throw Error();
        press.id = localRequestId();
        press.port = phonePort;
        press.port.postMessage('start:' + press.id);
      } else void webHold(session, press);
    } catch { endHold(session, press, 'UNAVAILABLE'); }
  }
  function pressAction(session, event, kind) {
    const press = session.hold;
    if (!press || !event.isTrusted || event.pointerId !== press.pointer || press.released) return;
    if (kind === 'cancel' || !holdCurrent(session, press)) { endHold(session, press, 'CANCELLED'); return; }
    const slide = press.y - event.clientY;
    press.cancel = slide >= 48 || (press.cancel && slide > 25);
    if (kind === 'move') { updateHoldDisplay(press); return; }
    if (press.cancel) { endHold(session, press, 'CANCELLED'); return; }
    const elapsed = press.started == null ? 0 : env.now() - press.started;
    if (elapsed < 350) { endHold(session, press, 'SHORT'); return; }
    if (elapsed >= press.limit * 1000) { endHold(session, press, 'LIMIT'); return; }
    press.released = true;
    env.clearTimeout(press.deadline);
    env.clearInterval(press.clock);
    press.deadline = env.setTimeout(() => endHold(session, press, 'UNAVAILABLE'), 5000);
    updateHoldDisplay(press);
    try {
      if (press.port) press.port.postMessage('stop:' + press.id);
      else press.recorder.stop();
    } catch { endHold(session, press, 'UNAVAILABLE'); }
  }
  async function hashInput(attempt) {
    if (!env.crypto?.subtle || !env.TextEncoder) throw new Error('当前浏览器缺少安全摘要能力，请使用可信本地或HTTPS入口；文字和录音保留。');
    const bytes = attempt.kind === 'TEXT' ? new env.TextEncoder().encode(attempt.text) : await attempt.blob.arrayBuffer();
    const digest = await env.crypto.subtle.digest('SHA-256', bytes);
    return [...new Uint8Array(digest)].map(value => value.toString(16).padStart(2, '0')).join('');
  }
  async function runAttempt(session, attempt) {
    if (!recognitionWorkspace()) return;
    if (nativeMicTrial()) { session.error = '当前试点仅支持本机录音和回放，识别上传尚未开放。'; redraw(session); return; }
    if (blocked() || session.loading || !visible(session) || session.hold || session.photo) return;
    if (attempt.fromHold && (attempt.scope !== scopeKey() || env.document?.hidden)) return;
    const generation = ++session.generation; session.loading = true; session.error = ''; session.message = `正在请求${localPreview() ? '本机' : status?.provider === 'CLOUD_RULES' ? '云端' : status?.provider === 'JETSON_COMMAND' ? 'Jetson' : '服务端'}识别；尚未填入或保存订单。`; session.attempt = attempt;
    const controller = new AbortController(); attempt.controller = controller;
    const timeout = env.setTimeout(() => controller.abort(), quickVoice() && status?.provider === 'CLOUD_RULES' ? 45000 : 660000); redraw(session);
    try {
      attempt.sha256 ??= await hashInput(attempt);
      if (generation !== session.generation || controller.signal.aborted || !recognitionWorkspace()) return;
      if (attempt.fromHold && (!visible(session) || blocked() || env.document?.hidden || attempt.scope !== scopeKey())) {
        session.attempt = null; session.message = '已暂停，录音未上传。'; return;
      }
      let token = ui.state().data.csrfToken;
      if (electronicReview()) {
        if (typeof ui.currentElectronicCsrf !== 'function') throw new Error('请重新打开工作台后再识别。');
        token = await ui.currentElectronicCsrf();
        if (generation !== session.generation || controller.signal.aborted) return;
        if (!visible(session) || blocked() || env.document?.hidden || !electronicReview() ||
            session.attempt !== attempt || attempt.scope !== scopeKey() || attempt.revision !== session.revision ||
            attempt.customerId !== session.bill.customerId || attempt.fingerprint !== ui.billFingerprint()) {
          session.attempt = null;
          session.message = '页面或开单内容已变化，未发送识别。请核对后再点识别。';
          return;
        }
      }
      const headers = { 'X-CSRF-Token': token };
      let body;
      if (attempt.kind === 'TEXT') { headers['Content-Type'] = 'application/json'; body = JSON.stringify({ operationId: attempt.id, text: attempt.text, ...(attempt.customerId ? { customerId: attempt.customerId } : {}) }); }
      else { headers['Content-Type'] = attempt.blob.type; headers['X-Operation-Id'] = attempt.id; if (attempt.customerId) headers['X-Recognition-Customer'] = attempt.customerId; body = attempt.blob; }
      const response = await env.fetch(`/api/app-recognition/${attempt.kind === 'TEXT' ? 'text' : 'voice'}`, { method: 'POST', credentials: 'same-origin', headers, body, signal: controller.signal });
      let envelope; try { envelope = await response.json(); } catch { throw new Error('识别响应尚不能核对，请重试原识别；原填写保留。'); }
      if (!response.ok || envelope.ok !== true) { const error = new Error(envelope.error?.message || '识别未完成，原填写保留。'); error.known = envelope.ok === false && response.status < 500; throw error; }
      const candidate = envelope.data;
      if (candidate?.operationId !== attempt.id || candidate.inputType !== attempt.kind || candidate.inputSha256 !== attempt.sha256 || !ui.validAppRecognition(candidate)) throw new Error('识别回执与当前输入或测试空间不符，未改动本单；可重试原识别。');
      if (generation !== session.generation || !recognitionWorkspace() ||
          (attempt.fromHold && (!visible(session) || attempt.scope !== scopeKey()))) return;
      if (quickVoice() && attempt.kind === 'VOICE' && attempt.revision === session.revision &&
          (!session.text.trim() || session.autoTranscript === session.text)) {
        session.text = session.autoTranscript = candidate.transcript;
      }
      session.candidate = { value: candidate, bill: session.bill, fingerprint: attempt.fingerprint, revision: attempt.revision }; session.attempt = null; session.consent = null; session.applied = false;
      session.message = quickVoice() ? '' : recognitionTrial() ? '已收到识别候选。本单的手工填写保持原样。' : '候选已生成，尚未填入或开单；请查看原文、转写和待核点。';
    } catch (error) { if (generation === session.generation) { session.error = error.name === 'AbortError' ? '等待中断；原识别ID与输入已保留，可重试原识别。' : error.message; session.message = '本次识别未完成；原输入、录音与手工明细保留。下方已有候选仍是上次结果。'; if (error.known) session.attempt = null; } }
    finally { env.clearTimeout(timeout); if (generation === session.generation) { session.loading = false; delete attempt.controller; redraw(session); } }
  }
  async function recognize(session, kind, fromHold = false) {
    if (nativeMicTrial()) { session.error = '当前试点仅支持本机录音和回放，识别上传尚未开放。'; redraw(session); return; }
    if (blocked() || session.loading || session.pasteRequest || session.hold || session.photo) return;
    if (!recognitionWorkspace() || !hasCapability(kind)) { session.error = statusError || status?.reason || '当前识别能力尚未就绪，原填写和录音保留，可继续手工开单。'; redraw(session); return; }
    if (session.attempt) { session.error = '上一识别响应尚待核对，请重试原识别或明确放弃后再发新内容。'; redraw(session); return; }
    try {
      if (kind === 'TEXT' && (!session.text.trim() || session.text.length > status.limits.maxTextChars)) throw new Error(`文字请填写1至${status.limits.maxTextChars}字；这是当前入口技术限制。`);
      if (kind === 'VOICE' && (!session.audio || session.audio.size > status.limits.maxAudioBytes || !allowedType(session.audio.type))) throw new Error('请先准备入口支持的录音或音频；原文字与明细保留。');
      session.photoUndo = null;
      ui.clearAppRecognition(session.bill);
      const attempt = { id: ui.operationId(), kind, text: session.text, blob: kind === 'VOICE' ? session.audio : null, customerId: session.bill.customerId, fingerprint: ui.billFingerprint(), revision: session.revision, fromHold, scope: scopeKey() };
      await runAttempt(session, attempt);
    } catch (error) { session.error = error.message; redraw(session); }
  }
  function fill(session, expected) {
    const electronic = electronicReview();
    if ((recognitionTrial() || ui.isElectronicOnlyPhone?.()) && !electronic) return;
    if (electronic && (session.candidate?.value !== expected || session.applied || session.hold || session.photo ||
        session.pasteRequest || session.capture || session.attempt)) return;
    if (blocked() || session.loading || !visible(session) || !session.candidate || session.candidate.bill !== ui.state().bill) { session.error = '当前不能填入候选，请先核对原提交结果。'; redraw(session); return; }
    const draft = session.bill;
    const alreadyFilled = electronic && (draft.customerId || draft.items.length > 1 ||
      draft.items.some(row => row.skuId || row.unit || row.quantity || row.price || row.candidateProductName));
    const current = ui.billFingerprint(), changed = alreadyFilled || session.candidate.fingerprint !== current || session.candidate.revision !== session.revision;
    if (changed && session.consent !== `${current}:${session.revision}`) { session.consent = `${current}:${session.revision}`; session.message = '原输入或明细已修改。再次点击“确认替换并填入本单”会替换客户与商品，备注、抵扣和抹零保留。'; redraw(session); return; }
    if (ui.applyAppRecognition(session.candidate.value)) {
      session.applied = true; session.error = '';
      session.message = electronic ? '' : '候选已填入，当前价格重新读取；请在下方核对修改，再点击保存。';
      redraw(session);
    }
  }
  function electronicAction(session, value) {
    if (!value.items.length) return notice('未识别到商品，请修改文字重新识别或手工填写。原明细已保留。', 'amber');
    if (session.applied) return notice(value.customerId ? '已填入本单。请核对下方商品、数量、单位和客户价，再勾选保存。' : '已填入商品。请在下方选择客户后核对价格。');
    return h('div', {},
      h('p', { class: 'helper' }, value.customerId ? '填入后按客户和单位重新取价，核对前不会保存。' : '客户尚未确定，填入商品后请手动选择客户。'),
      button(session.consent ? '确认替换并填入本单' : '填入本单', () => fill(session, value), 'full-width',
        { disabled: blocked() || session.loading || Boolean(session.attempt || session.pasteRequest || session.capture) }));
  }
  function trialNameHelp(session, value) {
    // Only offer an explicit correction for an exact display name in the
    // synthetic pilot. A speech hotword alone must never bind a real customer.
    if (!recognitionTrial() || session.loading || value.customerCandidates.length > 1 ||
        value.items.some(row => row.skuId) || session.revision !== session.candidate.revision) return null;
    const spoken = value.transcript.trimStart();
    const matches = ui.state().data.customers.filter(c => c.name?.startsWith('示例·') &&
      c.name.length > 3 && spoken.startsWith(c.name.slice(3)) && c.aliases?.length === 1);
    if (matches.length !== 1) return null;
    const customer = matches[0], alias = customer.aliases[0];
    if (!alias || (value.customerId && value.customerId !== customer.id) ||
        ui.state().data.customers.some(other => other !== customer && (other.name === alias || other.aliases?.includes(alias)))) return null;
    const corrected = alias + spoken.slice(customer.name.slice(3).length);
    return h('div', { class: 'speech-suggestion' },
      h('p', {}, '说的是「' + customer.name + '」吗？'),
      button('用“' + alias + '”重识别', () => {
        if (session.hold || session.loading || session.attempt || blocked() ||
            !visible(session) || session.candidate?.value !== value || session.candidate.revision !== session.revision) return;
        if (session.text.trim() && session.text !== value.transcript) {
          session.error = '文字框已有不同内容，已保留。请直接在文字框修改客户称呼。'; redraw(session); return;
        }
        setText(session, corrected, true); return recognize(session, 'TEXT');
      }, 'secondary small', { disabled: blocked() || !hasCapability('TEXT') || Boolean(session.attempt) }));
  }
  function renderCandidate(session) {
    if (!session.candidate) return null;
    const value = session.candidate.value;
    if (ui.isElectronicOnlyPhone?.()) {
      if (!recognitionTrial() || !ui.validAppRecognition(value)) return null;
      return h('section', { class: 'recognition-candidate', 'aria-label': '识别候选预览' },
        h('h3', {}, session.candidate.revision === session.revision && !session.error ? '识别候选' : '上次识别结果'),
        h('details', { open: !quickVoice() || session.text !== value.transcript }, h('summary', {}, value.inputType === 'VOICE' ? '语音转写' : '识别原文'),
          h('p', { class: 'recognition-transcript' }, value.transcript)),
        quickVoice() && value.inputType === 'VOICE' && session.text !== value.transcript ?
          button('用这段转写替换文字', () => {
            if (blocked() || session.hold || session.loading || session.candidate?.value !== value) return;
            setText(session, value.transcript, true); session.autoTranscript = value.transcript;
            session.candidate.revision = session.revision; redraw(session);
          }, 'ghost small', { disabled: session.loading || blocked() }) : null,
        quickVoice() ? trialNameHelp(session, value) : null,
        h('p', {}, '客户　', ui.byId(ui.state().data.customers, value.customerId)?.name ?? value.customerText ?? '待确认'),
        value.customerCandidates.length > 1 ? notice(value.customerCandidates.map(row => row.name).join('、'), 'amber') : null,
        h('ul', {}, value.items.map(item => h('li', {}, item.productName || '商品待确认', '　',
          String(item.quantity ?? '数量待确认'), item.unit ?? '', item.issues.length ? h('small', {}, item.issues.join('、')) : null))),
        value.issues.length ? notice(value.issues.join('、'), 'amber') : null,
        electronicReview() ? electronicAction(session, value) :
          h('p', { class: 'helper' }, quickVoice() ? '合成试点仅供核对，未开单。' : '本次仅预览合成样例的识别结果。候选不会填入电子单，也不会计入销售。'));
    }
    return h('section', { class: 'recognition-candidate', 'aria-label': '识别候选待人工填入' }, h('h3', {}, '识别候选 · 尚未开单'), h('p', { class: 'helper' }, `${localPreview() ? '本机文字规则' : value.model.device === 'CLOUD' ? '云端文字规则' : 'Jetson文本模型'}：${value.model.text}${value.model.asr ? `；语音转写：${value.model.asr}` : ''}`),
      h('details', { open: true }, h('summary', {}, value.inputType === 'VOICE' ? '查看语音转写（可复制到文字框修正后重识别）' : '查看本次识别原文'), h('p', { class: 'recognition-transcript' }, value.transcript)),
      value.inputType === 'VOICE' ? button('将转写放入文字框修改', () => { setText(session, value.transcript, true); redraw(session); }, 'ghost small', { disabled: session.loading || blocked() }) : null,
      h('p', {}, `客户：${value.customerId ? ui.byId(ui.state().data.customers, value.customerId)?.name ?? '待核' : value.customerText || '待人工选择'}`), value.customerCandidates.length > 1 ? notice(`客户名称有歧义：${value.customerCandidates.map(row => row.name).join('、')}；填入后须人工选择。`, 'amber') : null,
      h('ul', {}, value.items.map(item => h('li', {}, `${item.productName || '待选商品'} · ${item.quantity ?? '待填数量'}${item.unit ?? '待选单位'}`, item.issues.length ? h('small', {}, `；${item.issues.join('；')}`) : null))), value.issues.length ? notice(value.issues.join('；'), 'amber') : null,
      !value.items.length ? notice('未识别到商品，原明细保留；请修改文字重新识别或手工填写。', 'amber') : session.applied ? notice('已填入本单；保存按钮仍由你在下方明确点击。') : button(session.consent ? '确认替换并填入本单' : '填入本单', () => fill(session), '', { disabled: session.loading || blocked() }), h('p', { class: 'helper' }, '只填客户与商品候选；不把转写写入备注，不使用模型价格，不自动保存或打印。'));
  }
  function renderQuick(session, player) {
    const busy = blocked() || session.loading || Boolean(session.pasteRequest || session.photo);
    const available = hasCapability('VOICE') && !statusLoading;
    const canRecord = nativeHold() || Boolean(env.MediaRecorder && env.navigator?.mediaDevices?.getUserMedia);
    const box = h('textarea', { id: 'recognition-order-text', value: session.text, rows: 2, disabled: busy,
      'aria-label': '开单文字', placeholder: '点这里输入或粘贴，例如好运店大罐两瓶',
      on: { input: event => {
        if (session.hold) endHold(session, session.hold, 'CANCELLED', false);
        if (session.photo) cancelPhoto(session, false);
        setText(session, event.target.value);
        session.error = session.message = '';
        session.keyboardHelp = false;
        // Do not rebuild a native input while a Chinese IME is composing.
        const card = event.target.closest?.('.speech-card');
        for (const item of card?.querySelectorAll?.('.recognition-candidate, .speech-error, .recognition-message, .photo-undo') ?? []) item.hidden = true;
      } } });
    const caption = h('strong', {}, '正在打开麦克风…');
    const time = h('span', {}, '请稍候');
    const overlay = h('div', { class: 'speech-overlay', role: 'status', hidden: true },
      h('div', { class: 'speech-hud' },
        h('div', { class: 'speech-wave', 'aria-hidden': 'true' }, Array.from({ length: 7 }, () => h('i'))),
        caption, time));
    const stop = event => pressAction(session, event, 'cancel');
    const hold = h('button', { type: 'button', class: 'speech-hold', 'aria-label': '按住说话',
      'aria-describedby': 'speech-hint', disabled: busy || !available || !canRecord || Boolean(session.attempt),
      on: {
        pointerdown: event => pressStart(session, event, { overlay, caption, time }),
        pointermove: event => pressAction(session, event, 'move'),
        pointerup: event => pressAction(session, event, 'release'),
        pointercancel: stop, lostpointercapture: stop,
        contextmenu: event => event.preventDefault(),
        click: event => { event.preventDefault(); if (!event.detail && !session.hold) box.focus?.(); }
      } }, h('span', { class: 'speech-mic', 'aria-hidden': 'true' }), '按住说话');
    const attempt = session.attempt;
    const photo = session.photo, undo = session.photoUndo;
    return h('section', { class: 'card form-card phone-input-card app-recognition-input speech-card' },
      h('div', { class: 'speech-top' }, h('h2', {}, h('label', { htmlFor: 'recognition-order-text' }, '开单内容')),
        button('粘贴文字', () => pasteText(session, box), 'ghost small', { disabled: busy })),
      box,
      h('div', { class: 'speech-bar' },
        button('拍照输入', event => takePhoto(session, event), 'ghost', { disabled: busy || Boolean(attempt) }),
        hold,
        button('识别文字', () => recognize(session, 'TEXT'), 'secondary',
          { disabled: busy || statusLoading || !hasCapability('TEXT') || Boolean(attempt) })),
      h('p', { id: 'speech-hint', class: 'speech-hint', role: 'status' },
        photo ? (photo.reading ? '正在手机上提取文字…' : '请拍清单据上的文字，照片仅在手机处理。') :
        session.loading ? (attempt?.kind === 'VOICE' ? '正在转写并识别…' : '正在识别文字…') :
          statusLoading ? '正在连接识别服务…' : session.keyboardHelp || !canRecord || !available ?
            '点文字框可用键盘语音，再点“识别文字”。' : '松开识别 · 上滑取消 · 最长 ' + Math.min(60, localLimits().maxAudioSeconds ?? 60) + ' 秒'),
      photo ? button('取消拍照输入', () => { if (photo === session.photo) cancelPhoto(session); }, 'ghost small') : null,
      !session.loading && session.error ? h('div', { class: 'speech-error', role: 'alert' }, session.error) : null,
      !statusLoading && (!available || !hasCapability('TEXT')) ? h('div', { class: 'speech-check' },
        h('span', {}, statusError || (!available ? '语音转写暂不可用' : '文字识别暂不可用')),
        button('重读识别状态', loadStatus, 'ghost small', { disabled: busy })) : null,
      !session.loading && session.message && !session.error ? h('p', { class: 'recognition-message', role: 'status' }, session.message) : null,
      !photo && undo && undo.revision === session.revision ? button('撤销本次拍照输入', () => undoPhoto(session, undo), 'ghost small photo-undo', { disabled: busy }) : null,
      attempt ? h('div', { class: 'phone-input-actions' },
        !session.loading ? button('重试原识别', () => runAttempt(session, attempt), 'secondary', { disabled: busy }) : null,
        button(session.loading ? '停止等待' : '放弃此次识别', () => {
          if (attempt !== session.attempt) return;
          session.generation++; attempt.controller?.abort(); session.attempt = null; session.loading = false;
          session.error = ''; session.message = '已停止等待，未开单。'; redraw(session);
        }, 'ghost small')) : null,
      !session.loading && !photo ? renderCandidate(session) : null,
      player && !session.loading && !photo ? h('details', { class: 'speech-replay' }, h('summary', {}, '回听录音'), player,
        button('移除录音', () => {
          if (session.hold || session.loading || session.attempt) return;
          revokeAudio(session); session.audio = null; redraw(session);
        }, 'ghost small', { disabled: Boolean(attempt) })) : null,
      !session.candidate && recognitionTrial() ? h('p', { class: 'speech-caption' }, electronicReview() ? '合成试点 · 识别后点“填入本单”，核对后保存' : '合成试点 · 只预览，不自动开单') : null,
      overlay);
  }
  function render() {
    sync(); const session = getSession(); if (!session) return null;
    if (ui.isElectronicOnlyPhone?.() && !recognitionTrial()) {
      return notice('当前版本可手工开电子单并将原单保存到相册。文字和语音识别需使用支持该功能的试点版本。');
    }
    if (!status && !statusLoading && !statusError) void loadStatus();
    const unavailable = localPreview() && status?.text ? '文字在本机识别。此处未接语音转写。' : nativeMicTrial() ? '当前试点仅支持本机录音、停止、取消和回放，识别上传尚未开放；可继续手工填写。' : !recognitionWorkspace() ? '当前入口未接识别；本页可继续录音、回放或手工填写。' : status?.provider === 'CLOUD_RULES' ? `${status.text ? '云端文字规则识别可用。' : '云端文字识别暂不可用。'}${status.voice ? '云端语音转写可用。' : '云端语音转写暂不可用；本机录音和回放仍可使用。'}${status.reason || ''}` : !status ? `识别状态暂不可用。${statusError || '请重读识别状态。'}本机录音和回放仍可使用。` : !status.configured ? `文字识别/语音转写等待 Jetson。${status.reason || '识别设备未连接。'}本机录音和回放仍可使用。` : `${!status.text ? '文字识别等待 Jetson。' : ''}${!status.voice ? '语音转写等待 Jetson。' : ''}识别通路已配置；实际模型与手机能力以实测为准。`;
    const capture = session.capture, recording = Boolean(capture);
    if (session.audio && !session.audioUrl && env.URL?.createObjectURL) session.audioUrl = env.URL.createObjectURL(session.audio);
    let player = null;
    if (session.audio) { stopPlayback(session); player = h('audio', { controls: true, src: session.audioUrl, preload: 'metadata', 'aria-label': '本次音频回放' }); session.player = player; }
    if (session.hold) endHold(session, session.hold, 'CANCELLED', false);
    if (quickVoice()) return renderQuick(session, player);
    const textControl = h('textarea', { id: 'recognition-order-text', value: session.text, 'aria-label': '开单文字',
      placeholder: '粘贴客户称呼、商品、数量和单位，可保留换行。', on: { input: event => setText(session, event.target.value) } });
    const inputBusy = blocked() || session.loading || recording || Boolean(session.pasteRequest);
    return h('section', { class: 'card form-card phone-input-card app-recognition-input' }, h('h2', {}, '开单内容'), notice(statusLoading ? '正在读取识别状态；本机录音和回放可使用，文字与手工填写保留。' : unavailable, !status?.text && !status?.voice ? 'amber' : ''),
      textControl, h('div', { class: 'phone-input-actions' },
        button('粘贴文字', () => pasteText(session, textControl), 'ghost', { disabled: inputBusy }),
        button('识别文字', () => recognize(session, 'TEXT'), 'secondary', { disabled: inputBusy || nativeMicTrial() || !recognitionWorkspace() || !hasCapability('TEXT') }),
        button('重读识别状态', loadStatus, 'ghost small', { disabled: statusLoading || session.loading })),
      h('div', { class: 'recognition-audio' }, !env.navigator?.mediaDevices?.getUserMedia || !env.MediaRecorder ? notice(nativeMicTrial() ? 'APP录音暂不可用，请检查麦克风权限后重试，也可输入文字。' : '此浏览器暂不能录音，可选择已有音频或输入文字；真实手机能力仍需实测。', 'amber') : null, h('div', { class: 'phone-input-actions' }, button(recording ? '停止录音' : '开始录音', () => { if (recording) { stopRecording(session); redraw(session); } else return startRecording(session); }, 'secondary', { disabled: recording ? capture.phase === 'STOPPING' : blocked() || session.loading || !env.navigator?.mediaDevices?.getUserMedia || !env.MediaRecorder }), recording ? button('取消录音', () => { stopRecording(session, true); session.message = '本次录音已取消，未发送。'; redraw(session); }, 'ghost small') : null, recording ? h('span', { class: 'recognition-timer', role: 'status' }, capture.phase === 'REQUESTING' ? '等待麦克风权限，尚未开始录音…' : capture.phase === 'STOPPING' ? '正在结束录音并准备回放…' : `已录 ${capture.elapsed} 秒`) : null),
        !nativeMic() ? h('label', { class: 'field recognition-file' }, h('span', {}, '或选择已有音频'), h('input', { type: 'file', accept: 'audio/*', disabled: blocked() || session.loading || recording, on: { change: event => { const file = event.target.files?.[0]; if (!file) return; try { setAudio(session, file); } catch (error) { session.error = error.message; } redraw(session); } } })) : null,
        session.audio ? h('div', {}, player, h('small', { class: 'helper' }, `音频已准备 · ${audioType(session.audio.type)} · ${session.audio.size}字节；尚未自动上传。`), !nativeMicTrial() && hasCapability('VOICE') && !allowedType(session.audio.type) ? notice('此音频可本机回放，当前语音转写入口暂不支持该格式；可改选其他音频或文字。', 'amber') : null, button('识别此音频', () => recognize(session, 'VOICE'), 'secondary', { disabled: blocked() || session.loading || recording || nativeMicTrial() || !recognitionWorkspace() || !hasCapability('VOICE') || !allowedType(session.audio.type) }), button('移除此音频', () => { ui.clearAppRecognition(session.bill); revokeAudio(session); session.audio = null; session.revision += 1; redraw(session); }, 'ghost small', { disabled: session.loading || recording })) : null),
      h('p', { class: 'helper' }, localPreview() ? '仅用于本机测试，识别后请核对数量和单位。' : status ? `当前入口技术限制：文字${status.limits.maxTextChars}字，音频${status.limits.maxAudioBytes}字节，录音${status.limits.maxAudioSeconds ?? LOCAL_AUDIO_LIMITS.maxAudioSeconds}秒自动停止；不是已核实的微信官方上限。` : '本机录音技术限制：10MiB、60秒自动停止；识别状态尚未取得，不代表微信官方上限。'),
      session.message ? h('p', { class: 'recognition-message', role: 'status' }, session.message) : null, session.error ? notice(nativeMicTrial() && /选择|改选|独立浏览器/.test(session.error) ? '本次录音未完成，原文字和已有录音保留；请重录或输入文字。' : session.error, 'amber') : null,
      session.attempt ? h('div', { class: 'phone-input-actions' }, !session.loading ? button('重试原识别（沿用原输入）', () => runAttempt(session, session.attempt), 'secondary', { disabled: blocked() }) : null, button(session.loading ? '停止等待' : '放弃此识别结果', () => { session.generation += 1; session.attempt?.controller?.abort(); session.attempt = null; session.loading = false; session.error = ''; session.message = '已停止本次等待；不撤回设备端已收到的推理，不影响手工单据。'; redraw(session); }, 'ghost small')) : null,
      renderCandidate(session), h('p', { class: 'helper' }, recognitionTrial() && !electronicReview() ? '请使用合成样例。识别仅显示候选，手工电子单可单独填写和保存。' : '识别结果先作候选，本页人工填入后仍需明确保存。未保存文字和录音仅在当前页面会话保留；刷新页面会丢失。'));
  }
  env.window?.addEventListener('pagehide', event => {
    if (active) {
      // Native sends a synthetic pause when the system camera takes focus.
      // A real document departure invalidates the request even in the bfcache.
      if (event?.isTrusted) cancelPhoto(active, false);
      dispose(active, true);
    }
    detachPhone();
  });
  env.window?.addEventListener('blur', () => {
    if (active?.hold && (!active.hold.port || active.hold.started != null)) endHold(active, active.hold, 'CANCELLED');
  });
  env.window?.addEventListener('pageshow', () => { resumePhoto(); if (active) redraw(active); });
  env.document?.addEventListener('visibilitychange', () => {
    if (!env.document.hidden) { resumePhoto(); return; }
    if (active) {
      if (active.hold) endHold(active, active.hold, 'CANCELLED', false);
      stopRecording(active, true); stopPlayback(active); redraw(active);
    }
  });
  return { render, sync, loadStatus };
}
