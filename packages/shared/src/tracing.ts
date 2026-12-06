import { randomUUID } from 'crypto';
import type { Request, Response, NextFunction } from 'express';

declare global {
  namespace Express {
    interface Request {
      traceId: string;
    }
  }
}

export function generateTraceId(): string {
  return `tr-${randomUUID()}`;
}

export function traceMiddleware(serviceName: string) {
  return (req: Request, res: Response, next: NextFunction): void => {
    const incoming = req.header('x-trace-id');
    const traceId = incoming && incoming.trim().length > 0 ? incoming.trim() : generateTraceId();
    req.traceId = traceId;
    res.setHeader('X-Trace-Id', traceId);
    res.setHeader('X-Service-Name', serviceName);
    next();
  };
}

export function logWithTrace(
  service: string,
  traceId: string,
  message: string,
  meta?: Record<string, unknown>
): void {
  const entry = {
    ts: new Date().toISOString(),
    service,
    traceId,
    message,
    ...(meta ? { meta } : {}),
  };
  if (process.env.LOG_FORMAT === 'json') {
    console.log(JSON.stringify(entry));
  } else {
    const metaStr = meta ? ` ${JSON.stringify(meta)}` : '';
    console.log(`[${service}] [${traceId}] ${message}${metaStr}`);
  }
}
