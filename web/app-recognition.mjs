const audioType = value => String(value ?? '').split(';')[0].trim().toLowerCase();
const nonempty = value => typeof value === 'string' && value.trim().length > 0;
const LOCAL_AUDIO_LIMITS = Object.freeze({ maxAudioBytes: 10485760, maxAudioSeconds: 60 });
export function validRecognitionStatus(value) {
  return value?.provider === 'JETSON_COMMAND' && typeof value.configured === 'boolean' && typeof value.text === 'boolean' && typeof value.voice === 'boolean' &&
    (value.configured || !value.text && !value.voice) && (value.reason === null || typeof value.reason === 'string') &&
    Number.isSafeInteger(value.limits?.maxTextChars) && value.limits.maxTextChars > 0 && Number.isSafeInteger(value.limits?.maxAudioBytes) && value.limits.maxAudioBytes > 0 &&
    (value.limits.maxAudioSeconds === undefined || Number.isSafeInteger(value.limits.maxAudioSeconds) && value.limits.maxAudioSeconds > 0) &&
    Array.isArray(value.audioMimeTypes) && (!value.voice || value.audioMimeTypes.length > 0) && value.audioMimeTypes.every(type => nonempty(type) && audioType(type).startsWith('audio/')) &&
    (value.lastVerifiedAt === null || typeof value.lastVerifiedAt === 'string' && Number.isFinite(Date.parse(value.lastVerifiedAt)));
}
export function createAppRecognition(ui, overrides = {}) {
  const env = { navigator: globalThis.navigator, MediaRecorder: globalThis.MediaRecorder, crypto: globalThis.crypto, Blob: globalThis.Blob, TextEncoder: globalThis.TextEncoder,
    URL: globalThis.URL, fetch: globalThis.fetch?.bind(globalThis),
    setTimeout: globalThis.setTimeout?.bind(globalThis), clearTimeout: globalThis.clearTimeout?.bind(globalThis),
    setInterval: globalThis.setInterval?.bind(globalThis), clearInterval: globalThis.clearInterval?.bind(globalThis),
    window: globalThis.window, document: globalThis.document, ...overrides };
  const { h, button, notice } = ui;
  const sessions = new WeakMap(); let active = null, status = null, statusLoading = false, statusError = null;
  const applicable = () => { const state = ui.state(); return state.route === 'create' && state.bill?.type === 'SALE' && !state.bill.correction && !state.bill.sourceJobId; };
  const blocked = () => ui.state().busy || Boolean(ui.state().pending);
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
    if (!capture.stream || capture.released) return;
    capture.released = true;
    for (const track of capture.stream.getTracks()) {
      try { track.stop(); } catch { /* Release the other owned tracks as well. */ }
    }
  }
  function microphoneError(error) {
    if (['NotAllowedError', 'SecurityError'].includes(error?.name)) return '麦克风权限未允许，可能受浏览器或系统限制；可使用独立浏览器页面、已有音频或文字。';
    if (['NotFoundError', 'DevicesNotFoundError'].includes(error?.name)) return '未找到可用麦克风；可连接麦克风后重试，或选择已有音频、输入文字。';
    if (['NotReadableError', 'TrackStartError'].includes(error?.name)) return '麦克风被占用或无法读取；请关闭占用程序后重试，也可选择已有音频或文字。';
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
    stopRecording(session, true); revokeAudio(session);
    session.pasteRequest = null;
    if (cancelRequests) { session.generation += 1; session.attempt?.controller?.abort(); session.loading = false; }
  }
  function sync() {
    const current = getSession();
    if (active && (active !== current || !applicable())) dispose(active, ui.state().bill !== active.bill);
    active = current;
  }
  async function loadStatus() {
    if (statusLoading) return;
    statusLoading = true; statusError = null;
    try { const result = await ui.request('/api/app-recognition/status'); if (!validRecognitionStatus(result)) throw new Error('识别状态回执不完整，未开放识别。'); status = result; }
    catch (error) { status = null; statusError = error.message || '暂不能取得识别状态。'; }
    finally { statusLoading = false; redraw(); }
  }
  const allowedType = type => Boolean(status?.audioMimeTypes.some(value => audioType(value) === audioType(type)));
  const localAudioType = type => /^audio\/[a-z0-9][a-z0-9.+-]*$/i.test(audioType(type));
  const localLimits = () => status?.limits ?? LOCAL_AUDIO_LIMITS;
  function setText(session, value, replaceSource = false) {
    if (!visible(session)) return;
    if (replaceSource || session.text !== value) ui.clearAppRecognition(session.bill);
    session.text = value;
    session.revision += 1;
    session.consent = null;
    session.applied = false;
  }
  async function pasteText(session, control) {
    if (!visible(session) || blocked() || session.loading || session.capture || session.pasteRequest) return;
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
    if (blocked() || session.loading || session.capture) return;
    if (!env.navigator?.mediaDevices?.getUserMedia || !env.MediaRecorder) { session.error = '此浏览器不能录音，可选择已有音频或输入文字；真实手机录音仍需实测。'; redraw(session); return; }
    ui.clearAppRecognition(session.bill);
    stopPlayback(session);
    const capture = { phase: 'REQUESTING', recorder: null, stream: null, timer: null, elapsed: 0, chunks: [], released: false, cancelled: false, stopRequested: false, bytes: 0 };
    session.capture = capture; session.error = ''; session.message = '正在申请麦克风权限，尚未开始采集；可随时取消。'; redraw(session);
    try {
      capture.stream = await env.navigator.mediaDevices.getUserMedia({ audio: true });
      if (!visible(session) || session.capture !== capture || capture.cancelled || blocked()) { releaseCapture(capture); if (session.capture === capture) { session.capture = null; session.message = '当前单据正在提交或已离开，未开始录音；可稍后重试。'; } return; }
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
      recorder.onerror = event => { if (session.capture !== capture) { releaseCapture(capture); return; } session.error = microphoneError(event.error); stopRecording(session, true); redraw(session); };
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
    } catch (error) { releaseCapture(capture); if (session.capture === capture) { session.capture = null; session.error = microphoneError(error); } }
    finally { redraw(session); }
  }
  async function hashInput(attempt) {
    if (!env.crypto?.subtle || !env.TextEncoder) throw new Error('当前浏览器缺少安全摘要能力，请使用可信本地或HTTPS入口；文字和录音保留。');
    const bytes = attempt.kind === 'TEXT' ? new env.TextEncoder().encode(attempt.text) : await attempt.blob.arrayBuffer();
    const digest = await env.crypto.subtle.digest('SHA-256', bytes);
    return [...new Uint8Array(digest)].map(value => value.toString(16).padStart(2, '0')).join('');
  }
  async function runAttempt(session, attempt) {
    if (blocked() || session.loading || !visible(session)) return;
    const generation = ++session.generation; session.loading = true; session.error = ''; session.message = '正在请求Jetson识别；尚未填入或保存订单。'; session.attempt = attempt;
    const controller = new AbortController(); attempt.controller = controller;
    const timeout = env.setTimeout(() => controller.abort(), 660000); redraw(session);
    try {
      attempt.sha256 ??= await hashInput(attempt);
      if (generation !== session.generation || controller.signal.aborted) return;
      const headers = { 'X-CSRF-Token': ui.state().data.csrfToken };
      let body;
      if (attempt.kind === 'TEXT') { headers['Content-Type'] = 'application/json'; body = JSON.stringify({ operationId: attempt.id, text: attempt.text, ...(attempt.customerId ? { customerId: attempt.customerId } : {}) }); }
      else { headers['Content-Type'] = attempt.blob.type; headers['X-Operation-Id'] = attempt.id; if (attempt.customerId) headers['X-Recognition-Customer'] = attempt.customerId; body = attempt.blob; }
      const response = await env.fetch(`/api/app-recognition/${attempt.kind === 'TEXT' ? 'text' : 'voice'}`, { method: 'POST', credentials: 'same-origin', headers, body, signal: controller.signal });
      let envelope; try { envelope = await response.json(); } catch { throw new Error('识别响应尚不能核对，请重试原识别；原填写保留。'); }
      if (!response.ok || envelope.ok !== true) { const error = new Error(envelope.error?.message || '识别未完成，原填写保留。'); error.known = envelope.ok === false && response.status < 500; throw error; }
      const candidate = envelope.data;
      if (candidate?.operationId !== attempt.id || candidate.inputType !== attempt.kind || candidate.inputSha256 !== attempt.sha256 || !ui.validAppRecognition(candidate)) throw new Error('识别回执与当前输入或测试空间不符，未改动本单；可重试原识别。');
      if (generation !== session.generation) return;
      session.candidate = { value: candidate, bill: session.bill, fingerprint: attempt.fingerprint, revision: attempt.revision }; session.attempt = null; session.consent = null; session.applied = false;
      session.message = '候选已生成，尚未填入或开单；请查看原文、转写和待核点。';
    } catch (error) { if (generation === session.generation) { session.error = error.name === 'AbortError' ? '等待中断；原识别ID与输入已保留，可重试原识别。' : error.message; session.message = '本次识别未完成；原输入、录音与手工明细保留。下方已有候选仍是上次结果。'; if (error.known) session.attempt = null; } }
    finally { env.clearTimeout(timeout); if (generation === session.generation) { session.loading = false; delete attempt.controller; redraw(session); } }
  }
  async function recognize(session, kind) {
    if (blocked() || session.loading || session.pasteRequest) return;
    if (!ui.isTestWorkbench() || !status?.configured || !status[kind === 'TEXT' ? 'text' : 'voice']) { session.error = statusError || status?.reason || '识别设备尚未连接，原填写和录音保留，可继续手工开单。'; redraw(session); return; }
    if (session.attempt) { session.error = '上一识别响应尚待核对，请重试原识别或明确放弃后再发新内容。'; redraw(session); return; }
    try {
      if (kind === 'TEXT' && (!session.text.trim() || session.text.length > status.limits.maxTextChars)) throw new Error(`文字请填写1至${status.limits.maxTextChars}字；这是当前入口技术限制。`);
      if (kind === 'VOICE' && (!session.audio || session.audio.size > status.limits.maxAudioBytes || !allowedType(session.audio.type))) throw new Error('请先准备入口支持的录音或音频；原文字与明细保留。');
      ui.clearAppRecognition(session.bill);
      const attempt = { id: ui.operationId(), kind, text: session.text, blob: kind === 'VOICE' ? session.audio : null, customerId: session.bill.customerId, fingerprint: ui.billFingerprint(), revision: session.revision };
      await runAttempt(session, attempt);
    } catch (error) { session.error = error.message; redraw(session); }
  }
  function fill(session) {
    if (blocked() || session.loading || !visible(session) || !session.candidate || session.candidate.bill !== ui.state().bill) { session.error = '当前不能填入候选，请先核对原提交结果。'; redraw(session); return; }
    const current = ui.billFingerprint(), changed = session.candidate.fingerprint !== current || session.candidate.revision !== session.revision;
    if (changed && session.consent !== `${current}:${session.revision}`) { session.consent = `${current}:${session.revision}`; session.message = '原输入或明细已修改。再次点击“确认替换并填入本单”会替换客户与商品，备注、抵扣和抹零保留。'; redraw(session); return; }
    if (ui.applyAppRecognition(session.candidate.value)) { session.applied = true; session.error = ''; session.message = '候选已填入，当前价格重新读取；请在下方核对修改，再点击保存。'; redraw(session); }
  }
  function renderCandidate(session) {
    if (!session.candidate) return null;
    const value = session.candidate.value;
    return h('section', { class: 'recognition-candidate', 'aria-label': '识别候选待人工填入' }, h('h3', {}, '识别候选 · 尚未开单'), h('p', { class: 'helper' }, `Jetson文本模型：${value.model.text}${value.model.asr ? `；语音模型：${value.model.asr}` : ''}`),
      h('details', { open: true }, h('summary', {}, value.inputType === 'VOICE' ? '查看语音转写（可复制到文字框修正后重识别）' : '查看本次识别原文'), h('p', { class: 'recognition-transcript' }, value.transcript)),
      value.inputType === 'VOICE' ? button('将转写放入文字框修改', () => { setText(session, value.transcript, true); redraw(session); }, 'ghost small', { disabled: session.loading || blocked() }) : null,
      h('p', {}, `客户：${value.customerId ? ui.byId(ui.state().data.customers, value.customerId)?.name ?? '待核' : value.customerText || '待人工选择'}`), value.customerCandidates.length > 1 ? notice(`客户名称有歧义：${value.customerCandidates.map(row => row.name).join('、')}；填入后须人工选择。`, 'amber') : null,
      h('ul', {}, value.items.map(item => h('li', {}, `${item.productName || '待选商品'} · ${item.quantity ?? '待填数量'}${item.unit ?? '待选单位'}`, item.issues.length ? h('small', {}, `；${item.issues.join('；')}`) : null))), value.issues.length ? notice(value.issues.join('；'), 'amber') : null,
      !value.items.length ? notice('未识别到商品，原明细保留；请修改文字重新识别或手工填写。', 'amber') : session.applied ? notice('已填入本单；保存按钮仍由你在下方明确点击。') : button(session.consent ? '确认替换并填入本单' : '填入本单', () => fill(session), '', { disabled: session.loading || blocked() }), h('p', { class: 'helper' }, '只填客户与商品候选；不把转写写入备注，不使用模型价格，不自动保存或打印。'));
  }
  function render() {
    sync(); const session = getSession(); if (!session) return null;
    if (!status && !statusLoading && !statusError) void loadStatus();
    const unavailable = !ui.isTestWorkbench() ? '当前仅真实客户测试工作台接识别；本页可继续录音、回放或手工填写。' : !status?.configured ? `文字识别/语音转写等待 Jetson。${statusError || status?.reason || '识别设备未连接。'}本机录音和回放仍可使用。` : `${!status.text ? '文字识别等待 Jetson。' : ''}${!status.voice ? '语音转写等待 Jetson。' : ''}识别通路已配置；实际模型与手机能力以实测为准。`;
    const capture = session.capture, recording = Boolean(capture);
    if (session.audio && !session.audioUrl && env.URL?.createObjectURL) session.audioUrl = env.URL.createObjectURL(session.audio);
    let player = null;
    if (session.audio) { stopPlayback(session); player = h('audio', { controls: true, src: session.audioUrl, preload: 'metadata', 'aria-label': '本次音频回放' }); session.player = player; }
    const textControl = h('textarea', { id: 'recognition-order-text', value: session.text, 'aria-label': '开单文字',
      placeholder: '粘贴客户称呼、商品、数量和单位，可保留换行。', on: { input: event => setText(session, event.target.value) } });
    const inputBusy = blocked() || session.loading || recording || Boolean(session.pasteRequest);
    return h('section', { class: 'card form-card phone-input-card app-recognition-input' }, h('h2', {}, '开单内容'), notice(statusLoading ? '正在读取识别状态；本机录音和回放可使用，文字与手工填写保留。' : unavailable, !status?.configured ? 'amber' : ''),
      textControl, h('div', { class: 'phone-input-actions' },
        button('粘贴文字', () => pasteText(session, textControl), 'ghost', { disabled: inputBusy }),
        button('识别文字', () => recognize(session, 'TEXT'), 'secondary', { disabled: inputBusy || !ui.isTestWorkbench() || !status?.configured || !status.text }),
        button('重读识别状态', loadStatus, 'ghost small', { disabled: statusLoading || session.loading })),
      h('div', { class: 'recognition-audio' }, !env.navigator?.mediaDevices?.getUserMedia || !env.MediaRecorder ? notice('此浏览器暂不能录音，可选择已有音频或输入文字；真实手机能力仍需实测。', 'amber') : null, h('div', { class: 'phone-input-actions' }, button(recording ? '停止录音' : '开始录音', () => { if (recording) { stopRecording(session); redraw(session); } else return startRecording(session); }, 'secondary', { disabled: recording ? capture.phase === 'STOPPING' : blocked() || session.loading || !env.navigator?.mediaDevices?.getUserMedia || !env.MediaRecorder }), recording ? button('取消录音', () => { stopRecording(session, true); session.message = '本次录音已取消，未发送。'; redraw(session); }, 'ghost small') : null, recording ? h('span', { class: 'recognition-timer', role: 'status' }, capture.phase === 'REQUESTING' ? '等待麦克风权限，尚未开始录音…' : capture.phase === 'STOPPING' ? '正在结束录音并准备回放…' : `已录 ${capture.elapsed} 秒`) : null),
        h('label', { class: 'field recognition-file' }, h('span', {}, '或选择已有音频'), h('input', { type: 'file', accept: 'audio/*', disabled: blocked() || session.loading || recording, on: { change: event => { const file = event.target.files?.[0]; if (!file) return; try { setAudio(session, file); } catch (error) { session.error = error.message; } redraw(session); } } })),
        session.audio ? h('div', {}, player, h('small', { class: 'helper' }, `音频已准备 · ${audioType(session.audio.type)} · ${session.audio.size}字节；尚未自动上传。`), status?.configured && status.voice && !allowedType(session.audio.type) ? notice('此音频可本机回放，当前Jetson转写入口暂不支持该格式；可改选其他音频或文字。', 'amber') : null, button('识别此音频', () => recognize(session, 'VOICE'), 'secondary', { disabled: blocked() || session.loading || recording || !ui.isTestWorkbench() || !status?.configured || !status.voice || !allowedType(session.audio.type) }), button('移除此音频', () => { ui.clearAppRecognition(session.bill); revokeAudio(session); session.audio = null; session.revision += 1; redraw(session); }, 'ghost small', { disabled: session.loading || recording })) : null),
      h('p', { class: 'helper' }, status ? `当前入口技术限制：文字${status.limits.maxTextChars}字，音频${status.limits.maxAudioBytes}字节，录音${status.limits.maxAudioSeconds ?? LOCAL_AUDIO_LIMITS.maxAudioSeconds}秒自动停止；不是已核实的微信官方上限。` : '本机录音技术限制：10MiB、60秒自动停止；识别状态尚未取得，不代表微信官方上限。'),
      session.message ? h('p', { class: 'recognition-message', role: 'status' }, session.message) : null, session.error ? notice(session.error, 'amber') : null,
      session.attempt ? h('div', { class: 'phone-input-actions' }, !session.loading ? button('重试原识别（沿用原输入）', () => runAttempt(session, session.attempt), 'secondary', { disabled: blocked() }) : null, button(session.loading ? '停止等待' : '放弃此识别结果', () => { session.generation += 1; session.attempt?.controller?.abort(); session.attempt = null; session.loading = false; session.error = ''; session.message = '已停止本次等待；不撤回设备端已收到的推理，不影响手工单据。'; redraw(session); }, 'ghost small')) : null,
      renderCandidate(session), h('p', { class: 'helper' }, '识别结果先作候选，本页人工填入后仍需明确保存。未保存文字和录音仅在当前页面会话保留；刷新页面会丢失。'));
  }
  env.window?.addEventListener('pagehide', () => { if (active) dispose(active, true); });
  env.window?.addEventListener('pageshow', () => { if (active) redraw(active); });
  env.document?.addEventListener('visibilitychange', () => { if (env.document.hidden && active) { stopRecording(active, true); stopPlayback(active); redraw(active); } });
  return { render, sync, loadStatus };
}
