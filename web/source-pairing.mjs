// Source administration uses the application's session, CSRF and pending-request
// controller. The challenge response is deliberately kept only in this closure.
export function createSourcePairingPage(ui) {
  const { h, button, notice, badge } = ui;
  const labels = { UNPAIRED: '未配对', WAITING: '等待本人发送', CANDIDATE: '收到验证，待核本人', CONFLICT: '验证来源冲突', ACTIVE: '已允许转单', REVOKED: '已撤销', EXPIRED: '验证已过期' };
  const tokens = new Map();
  const verified = new Set();
  const accountSelections = new Map();
  let view = null, loading = false, error = '', generation = 0, wechatDraft = '';
  const isCurrent = () => ui.state().route === 'sources';
  const redraw = () => { if (isCurrent()) ui.rerender(); };
  const expired = row => row.challenge && (row.challenge.effectiveStatus === 'EXPIRED' || (['WAITING', 'CANDIDATE'].includes(row.challenge.status) && Date.parse(row.challenge.expiresAt) <= Date.now()));
  const verificationKey = row => `${row.registrationId}:${row.challenge?.id}:${row.version}`;
  const blocked = () => loading || Boolean(error) || !view?.configured || ui.state().busy || Boolean(ui.state().pending);
  const controlAttrs = () => ({ disabled: blocked(), 'data-mutation': '', 'data-mutation-blocked': loading || Boolean(error) || !view?.configured });
  const commandButton = (label, action, kind = '', disabled = false) => button(label, action, kind, { disabled: blocked() || disabled, 'data-mutation': '', 'data-mutation-blocked': loading || Boolean(error) || !view?.configured || disabled });

  function validView(value) {
    return value && typeof value.configured === 'boolean' && Array.isArray(value.accounts) && Array.isArray(value.registrations)
      && value.accounts.every(row => typeof row.openKfId === 'string' && typeof row.label === 'string')
      && value.registrations.every(row => typeof row.registrationId === 'string' && typeof row.wechatId === 'string'
        && Object.hasOwn(labels, row.status) && Number.isSafeInteger(row.version) && row.version > 0
        && (!row.challenge || (typeof row.challenge.id === 'string' && typeof row.challenge.status === 'string' && Number.isFinite(Date.parse(row.challenge.expiresAt)))));
  }
  async function load({ force = false } = {}) {
    if (loading && !force) return;
    const sequence = ++generation;
    loading = true; error = ''; redraw();
    try {
      const result = await ui.request('/api/source-pairing');
      if (sequence !== generation) return;
      if (!validView(result)) throw new Error('来源状态不完整，请重新读取。');
      view = result;
      for (const [id, token] of tokens) {
        const row = view.registrations.find(item => item.registrationId === id);
        if (!row || row.challenge?.id !== token.challengeId || !['WAITING', 'CANDIDATE'].includes(row.challenge.status) || expired(row)) tokens.delete(id);
      }
      const currentKeys = new Set(view.registrations.filter(row => row.status === 'CANDIDATE' && !expired(row)).map(verificationKey));
      for (const key of verified) if (!currentKeys.has(key)) verified.delete(key);
    } catch (failure) {
      if (sequence === generation) error = failure.known ? failure.message : '暂时无法读取转单来源，请检查连接后重试。';
    } finally { if (sequence === generation) { loading = false; redraw(); } }
  }
  async function register(event) {
    event.preventDefault();
    if (blocked()) return;
    const wechatId = wechatDraft.trim();
    if (!wechatId) { ui.showMessage('请先填写本人微信号。', true); return; }
    await ui.mutate('/api/source-pairing/register', { operationId: ui.operationId(), wechatId }, '微信号已登记，请生成验证内容。');
  }
  async function issue(row) {
    if (blocked()) return;
    const openKfId = accountSelections.get(row.registrationId) ?? view.accounts[0]?.openKfId;
    if (!view.accounts.some(account => account.openKfId === openKfId)) { ui.showMessage('暂无可用的接收客服，请重新读取。', true); return; }
    tokens.delete(row.registrationId); verified.delete(verificationKey(row));
    await ui.mutate('/api/source-pairing/issue', { registrationId: row.registrationId, openKfId, expectedVersion: row.version }, '验证内容已生成，请交给该微信号本人发送。');
  }
  async function confirm(row) {
    if (blocked() || row.status !== 'CANDIDATE' || expired(row) || !verified.has(verificationKey(row))) return;
    await ui.mutate('/api/source-pairing/confirm', { operationId: ui.operationId(), registrationId: row.registrationId, challengeId: row.challenge.id, expectedVersion: row.version, personVerified: true }, '已允许该微信来源转单。');
  }
  async function revoke(row) {
    if (blocked() || !window.confirm(`确定撤销微信号“${row.wechatId}”的转单许可吗？`)) return;
    await ui.mutate('/api/source-pairing/revoke', { operationId: ui.operationId(), registrationId: row.registrationId, expectedVersion: row.version }, '转单许可已撤销。旧单仍保留。');
  }
  async function observe() {
    if (blocked()) return;
    await ui.mutate('/api/source-pairing/observe', {}, '已核对当前收到的验证消息。');
  }
  function receipt(row) {
    const token = tokens.get(row.registrationId);
    if (!token || token.challengeId !== row.challenge?.id || expired(row)) return null;
    return h('div', { class: 'source-challenge' }, h('strong', {}, '交给该微信号本人发送'),
      h('p', {}, '请本人将以下整段内容发给所选店内企业微信客服，再点击“核对已收到的验证消息”。'),
      h('textarea', { class: 'source-challenge-value', value: token.value, readOnly: true, spellcheck: false, 'aria-label': '本次验证内容', on: { focus: event => event.target.select() } }),
      h('small', {}, `有效至 ${ui.dateText(row.challenge.expiresAt)}。点击内容可全选复制；刷新浏览器后无法取回。`));
  }
  function registrationCard(row) {
    const isExpired = expired(row), status = isExpired && !['ACTIVE', 'REVOKED'].includes(row.status) ? 'EXPIRED' : row.status;
    const token = receipt(row), candidate = status === 'CANDIDATE' && row.challenge?.status === 'CANDIDATE';
    const checked = verified.has(verificationKey(row));
    const account = accountSelections.get(row.registrationId) ?? view.accounts[0]?.openKfId;
    let action;
    if (status === 'ACTIVE') action = h('div', { class: 'source-action-stack' }, h('p', { class: 'helper' }, '该来源已获转单许可。需要重新验证时，请先撤销。'), commandButton('撤销转单许可', () => revoke(row), 'secondary'));
    else {
      const regenerate = Boolean(row.challenge);
      action = h('div', { class: 'source-action-stack' },
        view.accounts.length > 1 ? h('label', { class: 'field' }, h('span', {}, '接收验证的店内客服'), h('select', { value: account, ...controlAttrs(), on: { change: event => accountSelections.set(row.registrationId, event.target.value) } }, view.accounts.map(item => h('option', { value: item.openKfId }, item.label)))) : h('p', { class: 'helper' }, `接收客服：${view.accounts[0]?.label ?? '暂无可用客服'}`),
        status === 'CONFLICT' ? notice('同一验证内容出现多个来源或异常观察，不能确认。请重新生成，并由本人单独发送。', 'amber') : null,
        status === 'EXPIRED' ? notice('本次验证已过期，不能确认。请重新生成后让本人发送新内容。', 'amber') : null,
        !token && ['WAITING', 'CANDIDATE'].includes(status) ? notice('本次验证内容已不在当前页面内存中，不能取回。需要再次发送时，请重新生成，旧内容随即作废。', 'amber') : null,
        token,
        candidate ? h('div', { class: 'source-confirmation' }, notice('已收到平台来源验证。请另行核对这确实是所登记微信号本人，再确认许可。'),
          h('label', { class: 'check-label' }, h('input', { type: 'checkbox', checked, ...controlAttrs(), on: { change: event => { event.target.checked ? verified.add(verificationKey(row)) : verified.delete(verificationKey(row)); redraw(); } } }), '我已通过独立方式核对这是该微信号本人'),
          commandButton('确认允许转单', () => confirm(row), '', !checked)) : null,
        commandButton(regenerate ? '重新生成验证内容（旧内容作废）' : '生成验证内容', () => issue(row), 'secondary', !view.accounts.length));
    }
    return h('section', { class: 'card form-card source-registration' }, h('div', { class: 'source-registration-head' }, h('h2', {}, row.wechatId), badge(labels[status], status === 'ACTIVE' ? '' : 'amber')), action);
  }
  function render() {
    if (!view && !loading && !error) queueMicrotask(() => { void load(); });
    const content = h('div', { class: 'source-pairing-screen' },
      notice('先登记本人微信号，收到验证后再由老板核对本人并确认。微信号由人工填写；平台不会自动提供微信登录号。'),
      h('div', { class: 'source-toolbar' }, button(loading ? '正在读取…' : '重新读取来源状态', () => { void load(); }, 'secondary', { disabled: loading || ui.state().busy }),
        view?.configured ? commandButton('核对已收到的验证消息', () => observe(), 'secondary') : null),
      loading ? h('p', { class: 'source-state', role: 'status' }, '正在读取转单来源状态…') : null,
      error ? notice(`${error} 当前信息不能作为授权依据。`, 'amber') : null);
    if (!view) return content;
    if (!view.configured) {
      content.append(h('section', { class: 'card form-card source-unconfigured' }, h('h2', {}, '企业微信来源绑定待接入'), h('p', { class: 'source-state' }, view.reason || '暂未完成企业微信来源配置，不能登记或授权转单。'), h('p', { class: 'helper' }, '配置并验证真实接收链路后，才可在这里登记微信号。')));
      return content;
    }
    content.append(h('form', { class: 'card form-card source-register-form', on: { submit: register } }, h('h2', {}, '登记转单微信号'),
      h('label', { class: 'field section-spacer' }, h('span', {}, '本人微信号'), h('input', { value: wechatDraft, required: true, maxLength: 128, placeholder: '填写本人实际微信号', autocomplete: 'off', ...controlAttrs(), on: { input: event => { wechatDraft = event.target.value; } } })),
      h('p', { class: 'helper section-spacer' }, '登记后还需本人发送验证内容；登记本身不会取得转单许可。'),
      h('button', { type: 'submit', class: 'btn full-width section-spacer', ...controlAttrs() }, '登记微信号')),
    ...(view.registrations.length ? view.registrations.map(registrationCard) : [ui.empty('尚未登记转单微信号。', 'customers')]),
    notice('验证消息只用于来源配对，不会生成订单或计入销售。撤销保留旧单；当前页面仍是本地老板开发会话，真实生产身份和接收链路需现场核验。'));
    return content;
  }
  async function onMutationSuccess(attempt, result) {
    if (attempt.path === '/api/source-pairing/issue') {
      const id = attempt.payload.registrationId;
      if (result?.registrationId === id && typeof result.challenge?.id === 'string' && typeof result.challengeToken === 'string' && /^DB-SOURCE-[A-Za-z0-9_-]{43}$/.test(result.challengeToken)) {
        tokens.set(id, { challengeId: result.challenge.id, value: result.challengeToken });
      }
    }
    if (attempt.path === '/api/source-pairing/register') wechatDraft = '';
    if (['/api/source-pairing/confirm', '/api/source-pairing/revoke'].includes(attempt.path)) tokens.delete(attempt.payload.registrationId);
    await load({ force: true });
  }
  async function onMutationFailure(attempt) {
    tokens.delete(attempt.payload?.registrationId);
    verified.clear();
    await load({ force: true });
  }
  return Object.freeze({ render, load, onMutationSuccess, onMutationFailure });
}
