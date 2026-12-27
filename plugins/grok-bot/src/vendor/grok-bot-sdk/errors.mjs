const CODES=new Set(['SDK_ERROR','MISSING_ACCESS_TOKEN','RPC_FAILED','ACCOUNT_AUTH_FAILED','INVALID_ROSTER_RESPONSE','INVALID_BOT_RECORD','BOT_ID_REQUIRED','NOT_A_ROOM','MESSAGE_INVALID','SEND_UNCONFIRMED','SEND_REFUSED','CURSOR_INVALID','CURSOR_SCOPE_MISMATCH','STREAM_CONNECTION_FAILED','STREAM_RPC_ERROR','STREAM_FRAME_TOO_LARGE','STREAM_UNEXPECTED_EOF','STREAM_COMPRESSION_UNSUPPORTED','STREAM_FLAGS_INVALID','STREAM_INVALID_JSON','STREAM_END_INVALID','STREAM_INVALID_RESPONSE','STREAM_PROTOCOL_ERROR','STREAM_CANCELLED']);
export class SDKError extends Error{
  constructor(code,httpStatus,response={}){super(CODES.has(code)?code:'SDK_ERROR');this.name='SDKError';this.code=this.message;if(Number.isInteger(httpStatus))this.httpStatus=httpStatus;this.serverCode=safeErrorText(response.code || '');this.detail=safeErrorText(response.detail || '');this.retrySafe=[401,429].includes(httpStatus);}
}

export function safeErrorText(value) {
  return String(value ?? '').replace(/(?:set-cookie|cookie)\s*["']?\s*[:=][^\r\n]*/gi, 'cookie=[redacted]').replace(/Bearer\s+[^\s,;"']+/gi, 'Bearer [redacted]').replace(/((?:access[_-]?token|refresh[_-]?token|token|cookie|authorization|secret)\s*["']?\s*[:=]\s*["']?)[^\s,;"'}]+/gi, '$1[redacted]').replace(/eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)?/g, '[redacted]').slice(0, 500);
}
export function sdkErrorPayload(err) {
  const code = safeErrorText(err?.code || 'SDK_ERROR');
  const httpStatus = Number.isInteger(err?.httpStatus) ? err.httpStatus : null;
  const serverCode = safeErrorText(err?.serverCode || '');
  const detail = safeErrorText(err?.detail || '');
  return {code, httpStatus, serverCode, detail, message: `发送失败：${code}${httpStatus ? ' · HTTP ' + httpStatus : ''}${serverCode ? ' · ' + serverCode : ''}${detail ? ' · ' + detail : ''}。请检查登录或稍后重试。`};
}
