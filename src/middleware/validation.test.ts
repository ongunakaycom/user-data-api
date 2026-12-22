import { describe, it, expect } from 'vitest';
import { validateUserId, validateCreateUser, validateUpdateUser } from './validation';

type MockReq = Partial<Record<string, any>> & { params: Record<string, string>; body: any };

const mockRes = () => {
  const res: any = {};
  res.status = (code: number) => {
    res.statusCode = code;
    return res;
  };
  res.json = (data: any) => {
    res.jsonBody = data;
    return res;
  };
  return res;
};

describe('validation middleware', () => {
  describe('validateUserId', () => {
    it('rejects non-numeric ids', () => {
      const req: MockReq = { params: { id: 'abc' }, body: {} };
      const res = mockRes();
      const nextCalls: string[] = [];
      validateUserId(req as any, res as any, () => nextCalls.push('next'));
      expect(res.statusCode).toBe(400);
      expect(res.jsonBody.error).toBe('Invalid user ID');
      expect(nextCalls).toHaveLength(0);
    });

    it('rejects zero and negative ids', () => {
      const res = mockRes();
      const nextCalls: string[] = [];
      validateUserId({ params: { id: '0' }, body: {} } as any, res as any, () => nextCalls.push('next'));
      expect(res.statusCode).toBe(400);
      expect(nextCalls).toHaveLength(0);
    });

    it('accepts numeric ids and attaches validatedId', () => {
      const req: MockReq = { params: { id: '42' }, body: {} };
      const res = mockRes();
      const nextCalls: string[] = [];
      validateUserId(req as any, res as any, () => nextCalls.push('next'));
      expect(res.statusCode).toBeUndefined();
      expect((req as any).validatedId).toBe(42);
      expect(nextCalls).toEqual(['next']);
    });
  });

  describe('validateCreateUser', () => {
    it('rejects missing name or email', () => {
      const req: MockReq = { params: {}, body: { name: 'A' } };
      const res = mockRes();
      validateCreateUser(req as any, res as any, () => {});
      expect(res.statusCode).toBe(400);
    });

    it('rejects invalid email', () => {
      const req: MockReq = { params: {}, body: { name: 'A', email: 'not-an-email' } };
      const res = mockRes();
      validateCreateUser(req as any, res as any, () => {});
      expect(res.statusCode).toBe(400);
    });

    it('rejects pathological long inputs without backtracking', () => {
      const evil = '!@!.'.repeat(20_000); // 80k chars, would stress a backtracking regex
      const req: MockReq = { params: {}, body: { name: 'A', email: evil } };
      const res = mockRes();
      const started = Date.now();
      validateCreateUser(req as any, res as any, () => {});
      expect(res.statusCode).toBe(400);
      expect(Date.now() - started).toBeLessThan(100);
    });

    it('rejects emails with inner whitespace or malformed domains', () => {
      for (const email of ['a b@example.com', 'a@example', 'a@.com', 'a@example.', '@example.com', 'a@b..c']) {
        const req: MockReq = { params: {}, body: { name: 'A', email } };
        const res = mockRes();
        validateCreateUser(req as any, res as any, () => {});
        expect(res.statusCode, email).toBe(400);
      }
    });

    it('accepts and normalizes valid input', () => {
      const req: MockReq = { params: {}, body: { name: '  John ', email: 'JOHN@Example.COM' } };
      const res = mockRes();
      const nextCalls: string[] = [];
      validateCreateUser(req as any, res as any, () => nextCalls.push('next'));
      expect(nextCalls).toEqual(['next']);
      expect(req.body.name).toBe('John');
      expect(req.body.email).toBe('john@example.com');
    });
  });

  describe('validateUpdateUser', () => {
    it('rejects invalid name or email when provided', () => {
      let req: MockReq = { params: {}, body: { name: '' } };
      let res = mockRes();
      validateUpdateUser(req as any, res as any, () => {});
      expect(res.statusCode).toBe(400);

      req = { params: {}, body: { email: 'nope' } };
      res = mockRes();
      validateUpdateUser(req as any, res as any, () => {});
      expect(res.statusCode).toBe(400);
    });

    it('normalizes a valid email update', () => {
      const req: MockReq = { params: {}, body: { email: '  JANE@Example.COM ' } };
      const res = mockRes();
      validateUpdateUser(req as any, res as any, () => {});
      expect(req.body).toEqual({ email: 'jane@example.com' });
    });

    it('passes through only provided fields', () => {
      const req: MockReq = { params: {}, body: { name: '  Jane ', extra: 'ignored' } };
      const res = mockRes();
      const nextCalls: string[] = [];
      validateUpdateUser(req as any, res as any, () => nextCalls.push('next'));
      expect(nextCalls).toEqual(['next']);
      expect(req.body).toEqual({ name: 'Jane' });
    });

    it('accepts an empty body', () => {
      const req: MockReq = { params: {}, body: {} };
      const res = mockRes();
      const nextCalls: string[] = [];
      validateUpdateUser(req as any, res as any, () => nextCalls.push('next'));
      expect(nextCalls).toEqual(['next']);
      expect(req.body).toEqual({});
    });
  });
});
