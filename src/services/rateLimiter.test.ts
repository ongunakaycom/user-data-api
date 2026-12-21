import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import rateLimiter from './rateLimiter';

const freshIp = (suffix: string) => `127.0.0.1-test-${suffix}`;

describe('rateLimiter', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('allows requests up to the burst limit and blocks the next one', () => {
    const ip = freshIp('burst');
    for (let i = 0; i < 5; i += 1) {
      expect(rateLimiter.isRateLimited(ip)).toBe(false);
    }
    expect(rateLimiter.isRateLimited(ip)).toBe(true);
    expect(rateLimiter.getRetryAfter(ip)).toBeGreaterThan(0);
  });

  it('tracks each IP separately', () => {
    const ipA = freshIp('a');
    const ipB = freshIp('b');
    for (let i = 0; i < 10; i += 1) {
      rateLimiter.isRateLimited(ipA);
    }
    expect(rateLimiter.isRateLimited(ipA)).toBe(true);
    expect(rateLimiter.isRateLimited(ipB)).toBe(false);
  });

  it('reports remaining requests', () => {
    const ip = freshIp('remaining');
    rateLimiter.isRateLimited(ip);
    const { remaining, burstRemaining } = rateLimiter.getRemainingRequests(ip);
    expect(remaining).toBe(9);
    expect(burstRemaining).toBe(4);
  });

  it('resets counters after the window passes', () => {
    const ip = freshIp('window');
    for (let i = 0; i < 5; i += 1) {
      rateLimiter.isRateLimited(ip);
    }
    expect(rateLimiter.isRateLimited(ip)).toBe(true);

    vi.advanceTimersByTime(11_000); // past burst window and rate-limit window
    for (let i = 0; i < 5; i += 1) {
      expect(rateLimiter.isRateLimited(ip)).toBe(false);
    }
    expect(rateLimiter.isRateLimited(ip)).toBe(true);
  });
});
