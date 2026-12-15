export function ok(res, data, message, status = 200) {
  return res.status(status).json({ success: true, data, ...(message ? { message } : {}) });
}

export function fail(res, status, message, extra = {}) {
  return res.status(status).json({ success: false, message, ...extra });
}
