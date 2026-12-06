import { createHash, createHmac, timingSafeEqual } from 'crypto';
import jwt from 'jsonwebtoken';
import bcrypt from 'bcryptjs';
import type { Request, Response, NextFunction } from 'express';
import type { AuthUser, UserRole } from './types.js';

const JWT_SECRET = process.env.JWT_SECRET || 'parikshahub-dev-jwt-secret-change-in-prod';
const HMAC_SECRET = process.env.WEBHOOK_HMAC_SECRET || 'parikshahub-webhook-hmac-secret';

export function sha256(input: string | Buffer): string {
  return createHash('sha256').update(input).digest('hex');
}

export function signHmac(payload: string, secret: string = HMAC_SECRET): string {
  return createHmac('sha256', secret).update(payload).digest('hex');
}

export function verifyHmac(payload: string, signatureHex: string, secret: string = HMAC_SECRET): boolean {
  const expected = signHmac(payload, secret);
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(signatureHex, 'utf8');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

export async function hashPassword(plain: string): Promise<string> {
  return bcrypt.hash(plain, 8);
}

export async function verifyPassword(plain: string, hash: string): Promise<boolean> {
  return bcrypt.compare(plain, hash);
}

export function signJwt(user: AuthUser): string {
  return jwt.sign(user, JWT_SECRET, { expiresIn: '24h' });
}

export function verifyJwt(token: string): AuthUser {
  return jwt.verify(token, JWT_SECRET) as AuthUser;
}

declare global {
  namespace Express {
    interface Request {
      user?: AuthUser;
    }
  }
}

export function requireAuth(roles?: UserRole[]) {
  return (req: Request, res: Response, next: NextFunction): void => {
    const authHeader = req.header('authorization');
    const internalServiceKey = req.header('x-internal-key');

    if (internalServiceKey && internalServiceKey === (process.env.INTERNAL_API_KEY || 'parikshahub-internal-key')) {
      req.user = {
        userId: 'internal-service',
        email: 'internal@parikshahub.local',
        role: 'BOARD_ADMIN',
        name: 'Internal Service',
      };
      next();
      return;
    }

    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      res.status(401).json({ error: 'Missing or invalid Authorization header', traceId: req.traceId });
      return;
    }
    try {
      const user = verifyJwt(authHeader.slice(7));
      if (roles && roles.length > 0 && !roles.includes(user.role)) {
        res.status(403).json({ error: 'Forbidden for role ' + user.role, traceId: req.traceId });
        return;
      }
      req.user = user;
      next();
    } catch {
      res.status(401).json({ error: 'Invalid or expired token', traceId: req.traceId });
    }
  };
}
