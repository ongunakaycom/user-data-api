import { Request, Response, NextFunction } from 'express';

declare global {
  namespace Express {
    interface Request {
      validatedId?: number;
    }
  }
}

export interface ValidatedRequest extends Request {
  validatedId?: number;
}

const ID_REGEX = /^\d+$/;

/**
 * Linear-time email validation (no backtracking-capable regular expressions).
 * Rejects whitespace, requires exactly one "@", non-empty local part <= 64
 * chars, and a dotted domain with non-empty labels and length <= 253 chars.
 */
const isValidEmail = (value: string): boolean => {
  if (value.length < 3 || value.length > 254) {
    return false;
  }

  const at = value.indexOf('@');
  if (at <= 0 || at !== value.lastIndexOf('@')) {
    return false;
  }

  const local = value.slice(0, at);
  const domain = value.slice(at + 1);
  if (local.length > 64 || domain.length === 0 || domain.length > 253) {
    return false;
  }

  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    // space, tab, LF, VT, FF, CR
    if (code === 32 || (code >= 9 && code <= 13)) {
      return false;
    }
  }

  if (domain.startsWith('.') || domain.endsWith('.') || !domain.includes('.')) {
    return false;
  }

  for (const label of domain.split('.')) {
    if (label.length === 0) {
      return false;
    }
  }

  return true;
};

export const validateUserId = (
  req: ValidatedRequest,
  res: Response,
  next: NextFunction
): void => {
  const raw = req.params.id;
  if (!raw || !ID_REGEX.test(raw)) {
    res.status(400).json({ error: 'Invalid user ID' });
    return;
  }

  const id = Number(raw);
  if (!Number.isInteger(id) || id <= 0) {
    res.status(400).json({ error: 'Invalid user ID' });
    return;
  }

  req.validatedId = id;
  next();
};

export const validateCreateUser = (
  req: Request,
  res: Response,
  next: NextFunction
): void => {
  const { name, email } = req.body as { name?: unknown; email?: unknown };

  if (typeof name !== 'string' || !name.trim()) {
    res.status(400).json({ error: 'Name is required and must be a non-empty string' });
    return;
  }

  if (typeof email !== 'string') {
    res.status(400).json({ error: 'Email is required and must be a valid email address' });
    return;
  }
  const normalizedEmail = email.trim();
  if (!isValidEmail(normalizedEmail)) {
    res.status(400).json({ error: 'Email is required and must be a valid email address' });
    return;
  }

  (req.body as { name: string; email: string }).name = name.trim();
  (req.body as { name: string; email: string }).email = normalizedEmail.toLowerCase();
  next();
};

export const validateUpdateUser = (
  req: ValidatedRequest,
  res: Response,
  next: NextFunction
): void => {
  const { name, email } = req.body as { name?: unknown; email?: unknown };
  const updates: { name?: string; email?: string } = {};

  if (name !== undefined) {
    if (typeof name !== 'string' || !name.trim()) {
      res.status(400).json({ error: 'Name must be a non-empty string' });
      return;
    }
    updates.name = name.trim();
  }

  if (email !== undefined) {
    if (typeof email !== 'string') {
      res.status(400).json({ error: 'Email must be a valid email address' });
      return;
    }
    const normalizedEmail = email.trim();
    if (!isValidEmail(normalizedEmail)) {
      res.status(400).json({ error: 'Email must be a valid email address' });
      return;
    }
    updates.email = normalizedEmail.toLowerCase();
  }

  req.body = updates;
  next();
};
