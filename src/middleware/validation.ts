import { Request, Response, NextFunction } from 'express';

const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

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
  if (!EMAIL_REGEX.test(normalizedEmail)) {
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
    if (typeof email !== 'string' || !EMAIL_REGEX.test(email)) {
      res.status(400).json({ error: 'Email must be a valid email address' });
      return;
    }
    updates.email = email.trim().toLowerCase();
  }

  req.body = updates;
  next();
};
