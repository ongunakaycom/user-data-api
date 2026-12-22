import { RateLimitInfo } from '../types/user';

const parseEnvInt = (env: string | undefined, fallback: number): number => {
  const value = env ? parseInt(env, 10) : NaN;
  return Number.isFinite(value) && value > 0 ? value : fallback;
};

class RateLimiter {
  private requests: Map<string, RateLimitInfo>;
  private readonly maxRequests: number;
  private readonly maxBurst: number;
  private readonly windowMs: number;
  private readonly burstWindowMs: number;
  private readonly cleanupIntervalMs: number;

  constructor() {
    this.requests = new Map();
    this.maxRequests = parseEnvInt(process.env.RATE_LIMIT_MAX, 10);
    this.maxBurst = parseEnvInt(process.env.RATE_LIMIT_BURST, 5);
    this.windowMs = parseEnvInt(process.env.RATE_LIMIT_WINDOW_MS, 60 * 1000);
    this.burstWindowMs = parseEnvInt(
      process.env.RATE_LIMIT_BURST_WINDOW_MS,
      10 * 1000
    );
    this.cleanupIntervalMs = 5 * 60 * 1000;

    // Periodically drop inactive IP entries so the map cannot grow unbounded.
    const cleanupTimer = setInterval(() => this.cleanup(), this.cleanupIntervalMs);
    if (cleanupTimer.unref) {
      cleanupTimer.unref();
    }
  }

  private cleanup(): void {
    const now = Date.now();
    const maxAge = Math.max(this.windowMs, this.burstWindowMs) * 2;
    for (const [ip, info] of this.requests.entries()) {
      const lastSeen = Math.max(info.resetTime, info.burstResetTime);
      if (now - lastSeen > maxAge) {
        this.requests.delete(ip);
      }
    }
  }

  isRateLimited(ip: string): boolean {
    const now = Date.now();
    const info = this.requests.get(ip) || {
      count: 0,
      burstCount: 0,
      resetTime: now + this.windowMs,
      burstResetTime: now + this.burstWindowMs
    };

    // Reset if window has passed
    if (now > info.resetTime) {
      info.count = 0;
      info.resetTime = now + this.windowMs;
    }

    // Reset burst if window has passed
    if (now > info.burstResetTime) {
      info.burstCount = 0;
      info.burstResetTime = now + this.burstWindowMs;
    }

    // Check limits
    if (info.count >= this.maxRequests || info.burstCount >= this.maxBurst) {
      return true;
    }

    // Update counters
    info.count++;
    info.burstCount++;
    this.requests.set(ip, info);

    return false;
  }

  getRetryAfter(ip: string): number {
    const info = this.requests.get(ip);
    if (!info) {
      return 0;
    }

    const now = Date.now();
    const windowReset = Math.max(0, info.resetTime - now);
    const burstReset = Math.max(0, info.burstResetTime - now);
    return Math.ceil(Math.max(windowReset, burstReset) / 1000);
  }

  getRemainingRequests(ip: string): { remaining: number; burstRemaining: number } {
    const info = this.requests.get(ip);
    if (!info) {
      return { remaining: this.maxRequests, burstRemaining: this.maxBurst };
    }

    const now = Date.now();
    const remaining = now > info.resetTime ? this.maxRequests : this.maxRequests - info.count;
    const burstRemaining = now > info.burstResetTime ? this.maxBurst : this.maxBurst - info.burstCount;

    return { remaining, burstRemaining };
  }
}

export default new RateLimiter();
