const BASE_QUESTIONS = require('../public/questions-data.js');

const BASE_MAP = new Map(BASE_QUESTIONS.map((q) => [q.id, q]));

function isValidQuestionId(id) {
  return typeof id === 'string' && BASE_MAP.has(id);
}

function validateEditPayload(id, body) {
  if (!isValidQuestionId(id)) {
    return { error: `Mã câu hỏi không hợp lệ: ${id}` };
  }
  if (!body || typeof body !== 'object') {
    return { error: 'Dữ liệu chỉnh sửa không hợp lệ.' };
  }

  const q = typeof body.q === 'string' ? body.q.trim() : '';
  if (!q || q.length > 2000) {
    return { error: 'Nội dung câu hỏi phải từ 1 đến 2000 ký tự.' };
  }

  if (!Array.isArray(body.opts) || body.opts.length !== 4) {
    return { error: 'Câu hỏi phải có đúng 4 phương án A, B, C, D.' };
  }
  const opts = body.opts.map((o) => (typeof o === 'string' ? o.trim() : ''));
  for (let i = 0; i < 4; i++) {
    if (!opts[i] || opts[i].length > 1000) {
      return { error: `Phương án ${['A', 'B', 'C', 'D'][i]} phải từ 1 đến 1000 ký tự.` };
    }
  }

  const ans = Number(body.ans);
  if (!Number.isInteger(ans) || ans < 0 || ans > 3) {
    return { error: 'Đáp án đúng phải nằm trong khoảng 0 đến 3 (A-D).' };
  }

  const err = Boolean(body.err);

  return {
    value: { q, opts, ans, err }
  };
}

function isIdenticalToBase(id, edit) {
  const base = BASE_MAP.get(id);
  if (!base || !edit) return false;
  return (
    base.q === edit.q &&
    base.ans === edit.ans &&
    Boolean(base.err) === Boolean(edit.err) &&
    Array.isArray(edit.opts) &&
    edit.opts.length === 4 &&
    base.opts.every((opt, i) => opt === edit.opts[i])
  );
}

module.exports = {
  BASE_QUESTIONS,
  BASE_MAP,
  isValidQuestionId,
  validateEditPayload,
  isIdenticalToBase
};
