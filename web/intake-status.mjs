// Read-only, safe projection of the intake queue. Never submits a worker action.
export function createIntakeStatusPanel(ui) {
  const { h, button, notice, badge } = ui;
  const countKeys = ['readyText', 'waitingMedia', 'held', 'blocked', 'authorizationChanged', 'timeBoundary', 'notAuthorized', 'unsupported', 'delivered'];
  const statuses = new Set(['READY_TEXT', 'WAITING_MEDIA', 'HELD', 'BLOCKED', 'AUTHORIZATION_CHANGED', 'AUTH_TIME_BOUNDARY', 'NOT_AUTHORIZED', 'UNSUPPORTED']);
  const messageTypes = { TEXT: '文字', IMAGE: '图片', VOICE: '语音', UNKNOWN: '类型待核' };
  const limit = 20;
  let result = null, loading = false, error = '', stale = false, requestedOffset = 0, generation = 0;
  const isCurrent = () => ui.state().route === 'pending';
  const redraw = () => { if (isCurrent()) ui.rerender(); };
  const nonnegative = value => Number.isSafeInteger(value) && value >= 0;
  const validTime = value => typeof value === 'string' && Number.isFinite(Date.parse(value));
  function valid(value, offset) {
    return value && typeof value.configured === 'boolean' && validTime(value.checkedAt)
      && value.counts && countKeys.every(key => nonnegative(value.counts[key]))
      && nonnegative(value.total) && value.offset === offset && value.limit === limit
      && (value.nextOffset === null || (nonnegative(value.nextOffset) && value.nextOffset > offset && value.nextOffset < value.total))
      && Array.isArray(value.items) && value.items.length <= limit && value.items.length <= value.total
      && value.items.every(item => typeof item?.id === 'string' && statuses.has(item.status)
        && Object.hasOwn(messageTypes, item.messageType) && ['statusLabel', 'reasonLabel', 'advice', 'sourceLabel', 'messagePreview'].every(key => typeof item[key] === 'string')
        && Array.from(item.messagePreview).length <= 240 && (item.firstSeenAt === null || validTime(item.firstSeenAt)))
      && (value.configured || (value.total === 0 && value.items.length === 0 && countKeys.every(key => value.counts[key] === 0)));
  }
  async function load({ offset = requestedOffset, force = false } = {}) {
    if (loading && !force) return;
    if (!nonnegative(offset)) return;
    const sequence = ++generation;
    requestedOffset = offset; loading = true; error = '';
    if (result) stale = true;
    redraw();
    try {
      const response = await ui.request(`/api/intake/status?${new URLSearchParams({ offset: String(offset), limit: String(limit) })}`);
      if (sequence !== generation) return;
      if (!valid(response, offset)) { const failure = new Error('收单状态不完整，本次未完成读取，请重试。'); failure.known = true; throw failure; }
      result = response; stale = !isCurrent();
    } catch (failure) {
      if (sequence === generation) {
        error = failure.known ? failure.message : '暂时无法读取收单状态，请检查连接后重试。';
        if (result) stale = true;
      }
    } finally {
      if (sequence === generation) { loading = false; redraw(); }
    }
  }
  function markStale() { if (result) stale = true; }
  function itemCard(item) {
    const media = ['IMAGE', 'VOICE'].includes(item.messageType);
    return h('article', { class: 'intake-wait-item' },
      h('div', { class: 'intake-wait-head' }, h('h3', {}, item.sourceLabel), badge(item.statusLabel, 'amber')),
      h('p', { class: 'intake-wait-meta' }, `${messageTypes[item.messageType]} · ${item.firstSeenAt ? `接收于 ${ui.dateText(item.firstSeenAt)}` : '接收时间待核'}`),
      h('p', { class: 'intake-wait-reason' }, item.reasonLabel), h('p', { class: 'intake-wait-advice' }, '处理建议：', item.advice),
      media ? notice(`${messageTypes[item.messageType]}消息：媒体链路尚未接完，不能据此认定已识别。`) : item.messagePreview
        ? h('div', { class: 'intake-message-preview' }, h('small', {}, '原文摘录'), h('p', {}, item.messagePreview))
        : h('p', { class: 'helper' }, '原文暂不可展示，请按原因核对。'),
      ['AUTHORIZATION_CHANGED', 'NOT_AUTHORIZED'].includes(item.status) ? button('核对转单来源 ›', () => ui.navigate('sources'), 'ghost') : null);
  }
  function counts() {
    const values = result.counts;
    const other = values.blocked + values.authorizationChanged + values.timeBoundary + values.notAuthorized + values.unsupported;
    return h('div', { class: 'intake-wait-counts' },
      h('div', { class: 'intake-count-grid' }, [['待收单', values.readyText], ['图片 / 语音等待', values.waitingMedia], ['待归属', values.held], ['其他需核查', other]].map(([label, count]) => h('div', {}, h('span', {}, label), h('strong', {}, count)))),
      h('p', { class: 'helper intake-count-detail' }, `需核查 ${values.blocked} · 授权变化 ${values.authorizationChanged} · 时间待核 ${values.timeBoundary} · 未授权 ${values.notAuthorized} · 类型待接 ${values.unsupported}`),
      h('p', { class: 'helper' }, `已进入收单 ${values.delivered} 条，仍须按批次完成识别及人工确认。`));
  }
  function render() {
    if (!result && !loading && !error) queueMicrotask(() => { void load(); });
    const panel = h('section', { class: 'card form-card intake-status-panel', 'aria-label': '收单等待状态' },
      h('div', { class: 'intake-panel-heading' }, h('div', {}, h('h2', {}, '收单等待状态'), h('p', { class: 'helper' }, '这些消息尚未完成收单；不会自动确认、计销或打印。')),
        button(loading ? '读取中…' : '刷新等待状态', () => { void load(); }, 'secondary small', { disabled: loading })),
      h('div', { class: 'intake-load-state', role: 'status', 'aria-live': 'polite' },
        loading ? notice(result ? '正在读取，下方暂保留上次结果，本次读取尚未完成。' : '正在读取收单等待状态…', 'amber') : null,
        error ? notice(`${error}${result ? ' 下方为上次结果，不能代表当前状态。' : ' 本次尚未取得收单状态。'}`, 'amber') : null));
    if (!result) return panel;
    panel.append(h('p', { class: 'intake-checked-time' }, `${stale || loading || error ? '上次读取' : '读取时间'}：${ui.dateText(result.checkedAt)}`));
    if (stale && !loading && !error) panel.append(notice('这是上次读取的状态；请刷新后再核对当前等待原因。', 'amber'));
    if (!result.configured) {
      panel.append(notice(typeof result.reason === 'string' ? result.reason : '企业微信收单状态尚未配置，暂不能读取实际等待消息。', 'amber'));
      return panel;
    }
    panel.append(counts());
    if (!result.items.length) panel.append(ui.empty(result.total ? '当前页暂无等待消息，可返回上一页或刷新。' : '暂时没有等待消息。已收单的消息继续在批次中核对。', 'pending'));
    else panel.append(h('div', { class: 'intake-wait-list' }, result.items.map(itemCard)));
    const start = result.items.length ? result.offset + 1 : 0;
    const end = result.offset + result.items.length;
    panel.append(h('div', { class: 'intake-pagination' },
      button('上一页', () => { void load({ offset: Math.max(0, result.offset - result.limit) }); }, 'secondary small', { disabled: loading || result.offset === 0 }),
      h('span', {}, result.items.length ? `${start}–${end} / ${result.total}` : `共 ${result.total} 条`),
      button('下一页', () => { if (result.nextOffset !== null) void load({ offset: result.nextOffset }); }, 'secondary small', { disabled: loading || result.nextOffset === null })));
    return panel;
  }
  return Object.freeze({ render, load, markStale });
}
