export interface LogEntry {
  ts: string;
  level: 'info' | 'warn' | 'error';
  scope: string;
  message: string;
  detail?: string;
}

const MAX_LOGS = 100;
const logBuffer: LogEntry[] = [];

if (typeof window !== 'undefined') {
  (window as unknown as { __nearwaveLogs?: LogEntry[] }).__nearwaveLogs = logBuffer;
}

export function describeError(err: unknown): string {
  if (err instanceof Error) {
    const base = `${err.name || 'Error'}: ${err.message || '(no message)'}`;
    return err.stack ? `${base}\n${err.stack}` : base;
  }
  if (typeof err === 'object' && err !== null) {
    const anyErr = err as { name?: unknown; message?: unknown };
    if (anyErr.name || anyErr.message) {
      return `${String(anyErr.name ?? 'Error')}: ${String(anyErr.message ?? '')}`;
    }
    try {
      return JSON.stringify(err);
    } catch {
      return String(err);
    }
  }
  return String(err);
}

function pushEntry(level: LogEntry['level'], scope: string, message: string, detail?: string): void {
  const entry: LogEntry = {
    ts: new Date().toISOString().slice(11, 23),
    level,
    scope,
    message,
    ...(detail ? { detail } : {}),
  };
  logBuffer.push(entry);
  if (logBuffer.length > MAX_LOGS) {
    logBuffer.shift();
  }
}

export function logInfo(scope: string, message: string, detail?: unknown): void {
  const detailStr = detail !== undefined ? describeError(detail) : undefined;
  pushEntry('info', scope, message, detailStr);
  if (detail !== undefined) {
    console.info(`[NearWave][${scope}] ${message}`, detail);
  } else {
    console.info(`[NearWave][${scope}] ${message}`);
  }
}

export function logWarn(scope: string, message: string, detail?: unknown): void {
  const detailStr = detail !== undefined ? describeError(detail) : undefined;
  pushEntry('warn', scope, message, detailStr);
  if (detail !== undefined) {
    console.warn(`[NearWave][${scope}] ${message}`, detail);
  } else {
    console.warn(`[NearWave][${scope}] ${message}`);
  }
}

export function logError(scope: string, message: string, err?: unknown): void {
  const detailStr = err !== undefined ? describeError(err) : undefined;
  pushEntry('error', scope, message, detailStr);
  if (err !== undefined) {
    console.error(`[NearWave][${scope}] ${message}`, err);
  } else {
    console.error(`[NearWave][${scope}] ${message}`);
  }
}

export function getLogs(): readonly LogEntry[] {
  return logBuffer;
}

export function clearLogs(): void {
  logBuffer.length = 0;
}

export function formatLogsText(): string {
  return logBuffer
    .map((e) => {
      const head = `${e.ts} [${e.level.toUpperCase()}][${e.scope}] ${e.message}`;
      return e.detail ? `${head}\n  ${e.detail.replace(/\n/g, '\n  ')}` : head;
    })
    .join('\n');
}

export async function inspectMediaEnvironment(scope: string): Promise<void> {
  if (typeof window === 'undefined' || typeof navigator === 'undefined') return;
  const info: Record<string, unknown> = {
    isSecureContext: window.isSecureContext,
    origin: window.location?.origin,
    hasMediaDevices: Boolean(navigator.mediaDevices),
    hasGetUserMedia: typeof navigator.mediaDevices?.getUserMedia === 'function',
    hasAudioWorklet: typeof AudioWorkletNode !== 'undefined',
  };

  if (navigator.permissions && typeof navigator.permissions.query === 'function') {
    for (const permName of ['microphone', 'camera'] as const) {
      try {
        const res = await navigator.permissions.query({ name: permName as PermissionName });
        info[`perm_${permName}`] = res.state;
      } catch {
        info[`perm_${permName}`] = 'unsupported';
      }
    }
  }

  logInfo(scope, 'Media environment', JSON.stringify(info));
}
