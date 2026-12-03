import { createHash } from 'node:crypto';
import { DomainError } from '../shared/errors.mjs';

const preparedMessages = {
  SUBMIT_INTENT: '销售已保存，原打印任务正在提交；请查看该任务，不能自动重印。',
  SPOOLER_ACCEPTED: '销售已保存，原打印任务已交打印队列；实际出纸待人工确认。',
  UNCERTAIN: '销售已保存，原打印结果未知；请人工检查出纸，本次没有重新打印。',
  PAPER_CONFIRMED: '销售已保存，原打印任务已有人工出纸确认。',
  PAPER_NOT_PRINTED: '销售已保存，原打印任务已人工确认未出纸；如需打印，请使用订单详情的重新打印。',
  FAILED_BEFORE_SPOOL: '销售已保存，设备报告原任务在提交前失败；如需打印，请使用订单详情的重新打印。',
};
const publicFailureCodes = new Set(['PRINT_DOCUMENT_FAILED', 'PRINT_DOCUMENT_REQUIRED', 'PRINT_PENDING',
  'PRINT_REVIEW_REQUIRED', 'INVALID_PRINT_STATE', 'LEGACY_PRINT_OPERATION', 'IDEMPOTENCY_CONFLICT',
  'ORDER_VERSION_CONFLICT', 'ORDER_SNAPSHOT_MISSING', 'INVALID_INPUT', 'FORBIDDEN']);

const result = (order, directSubmission) => ({ ...structuredClone(order), directSubmission });
const changed = order => result(order, {
  status: 'ORDER_CHANGED', code: 'ORDER_VERSION_CONFLICT',
  message: '销售已保存，订单后来已被更正；已显示当前版本，请在订单详情人工处理打印。',
});
const failure = (order, error, attempt) => result(order, {
  status: 'PRINT_PREPARATION_FAILED',
  ...(attempt?.id ? { printAttemptId: attempt.id } : {}),
  code: error instanceof DomainError && publicFailureCodes.has(error.code) ? error.code : 'PRINT_PREPARATION_FAILED',
  message: '销售已保存，打印待准备；请到订单详情继续处理，不要重新开销售单。',
});
function prepared(order, attempt) {
  if (attempt?.document?.mimeType !== 'application/pdf') return null;
  let message = preparedMessages[attempt.status];
  let code = `PRINT_${attempt.status}`;
  if (attempt.status === 'PENDING_DEVICE') {
    const uncalibrated = attempt.document.calibrationStatus !== 'VALIDATED';
    code = uncalibrated ? 'CALIBRATION_REQUIRED' : 'PRINT_PENDING_DEVICE';
    message = uncalibrated
      ? '销售已保存，打印PDF与1份任务已准备；套打坐标待校准，尚未提交设备。'
      : '销售已保存，打印PDF与1份任务已准备，等待设备提交；实际出纸待人工确认。';
  }
  if (!message) return null;
  return result(order, { status: 'PRINT_PREPARED', printAttemptId: attempt.id, code, message });
}

/** Compose two existing synchronous transactions; retain no process-local retry state. */
export function createDirectSaleService({ business, printing }) {
  function attemptFor(order) {
    return printing.list().filter(attempt => attempt.orderId === order.id
      && attempt.revision === order.revision && attempt.status !== 'SUPERSEDED').at(-1);
  }
  return {
    submit(input, actor) {
      if (!input || typeof input !== 'object' || Array.isArray(input)) {
        throw new DomainError('INVALID_INPUT', '开单参数无效');
      }
      if (Object.hasOwn(input, 'sourceJobId') || Object.hasOwn(input, 'candidateVersion')) {
        throw new DomainError('APP_DIRECT_SOURCE_FORBIDDEN', 'APP直接开单不能关联历史识别任务');
      }
      // This enforces authorization, price/zero rules and the original content/actor
      // signature even on retries. Its persisted result is the original revision.
      const original = business.createSale(input, actor);
      let order = business.getOrder(original.id);
      if (order.revision !== original.revision) return changed(order);
      if (original.mode === 'ELECTRONIC') return result(order, {
        status: 'ELECTRONIC_SAVED', message: '电子销售单已保存，已计入销售额。',
      });

      let attempt, error;
      try {
        attempt = attemptFor(order);
        const ready = prepared(order, attempt);
        if (ready) return ready;
        if (attempt && attempt.status !== 'PENDING_DEVICE') {
          return failure(order, new DomainError('PRINT_DOCUMENT_REQUIRED', '原任务不能自动补造打印文档', 409), attempt);
        }
        // The hash keeps the second ID stable and bounded without exposing input.
        const operationId = 'app-direct-print:' + createHash('sha256')
          .update(JSON.stringify([input.operationId, original.id, original.revision])).digest('hex');
        printing.queue({ operationId, orderId: original.id, expectedRevision: original.revision }, actor);
      } catch (caught) { error = caught; }

      // queue's idempotent response can be old. Always report current persisted
      // state, including a task that succeeded before its response was lost.
      order = business.getOrder(original.id);
      if (order.revision !== original.revision) return changed(order);
      try {
        attempt = attemptFor(order);
        const ready = prepared(order, attempt);
        if (ready) return ready;
      } catch (caught) { error ??= caught; }
      return failure(order, error, attempt);
    },
  };
}
