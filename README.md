# 📊 User Data API - High-Performance User Management System

A robust, scalable REST API built with TypeScript and Express for managing user data with advanced caching, rate limiting, and queue processing capabilities. This API demonstrates enterprise-grade backend architecture patterns and best practices.

---

## ✨ Key Features

| Feature | Description |
|---------|-------------|
| 🚀 **High Performance** | Bounded in-memory cache with TTL and request coalescing (single instance) |
| 🔒 **Rate Limiting** | Per-IP fixed-window + burst throttling with `Retry-After` |
| 📦 **Queue Processing** | Bounded in-memory work queue (single instance) |
| 🛡️ **Type Safety** | Full TypeScript implementation |
| 📊 **Scalable Architecture** | Modular design with separation of concerns |

---

## 🏗️ Architecture

```
user-data-api/
├── src/
│   ├── controllers/     # Request handlers & business logic
│   │   ├── cacheController.ts
│   │   └── userController.ts
│   ├── routes/          # API route definitions
│   │   ├── cacheRoutes.ts
│   │   └── userRoutes.ts
│   ├── services/        # Core business logic & external services
│   │   ├── cacheService.ts    # Bounded in-memory cache (TTL, oldest-entry eviction)
│   │   ├── queueService.ts    # Bounded in-memory work queue
│   │   ├── rateLimiter.ts     # Request throttling
│   │   └── userService.ts     # User data operations
│   ├── types/           # TypeScript type definitions
│   │   └── user.ts
│   └── index.ts         # Application entry point
```

---

## 🛠️ Tech Stack

- **Runtime**: Node.js **v22.12 or higher** (CI and local verification use Node 24; Vitest 5 requires `^22.12.0 || ^24.0.0`)
- **Language**: TypeScript
- **Framework**: Express.js
- **Cache**: Single-instance, in-memory `Map` — bounded to 1000 entries, 60s TTL, oldest-entry eviction (`ioredis` is installed as a placeholder for a future distributed layer but is **not used yet**)
- **Queue**: Single-instance, in-memory FIFO queue — bounded to 1000 tasks (no Bull/Redis; Bull was removed)
- **Package Manager**: pnpm (v10)
- **Build Tool**: TypeScript Compiler (tsc)

---

## 📋 Prerequisites

- Node.js **v22.12 or higher** (Node 24 recommended)
- pnpm v10 or higher
- Redis/Valkey is **not required** to run this API today; `REDIS_URL` is reserved for a future distributed cache/queue layer

---

## 🚀 Getting Started

### Installation

```bash
# Clone the repository
git clone https://github.com/ongunakaycom/user-data-api.git
cd user-data-api

# Install dependencies
pnpm install

# Set up environment variables
cp .env.example .env
# Edit .env with your configuration
```

### Configuration

Copy `.env.example` to `.env` and adjust:

```env
PORT=3000
NODE_ENV=development
CORS_ORIGIN=http://localhost:5173
REDIS_URL=redis://localhost:6379
RATE_LIMIT_WINDOW_MS=60000
RATE_LIMIT_MAX=100
RATE_LIMIT_BURST=5
RATE_LIMIT_BURST_WINDOW_MS=10000
```

Rate limiting is driven by the `RATE_LIMIT_*` environment variables. Cache TTL (60s) and cache/queue bounds are compile-time defaults in `cacheService.ts`/`queueService.ts` today. `REDIS_URL` is reserved but not consumed yet.

### Running the Application

```bash
# Development mode with hot reload
pnpm dev

# Build for production
pnpm build

# Production mode
pnpm start
```

---

## 📡 API Endpoints

### User Routes
| Method | Endpoint | Description | Rate Limited |
|--------|----------|-------------|--------------|
| GET | `/users` | List all users | Yes |
| GET | `/users/:id` | Get user by ID | Yes |
| POST | `/users` | Create new user | Yes |
| PUT | `/users/:id` | Update user | Yes |
| DELETE | `/users/:id` | Delete user | Yes |

### Cache Routes
| Method | Endpoint | Description |
|--------|----------|-------------|
| GET | `/cache/status` | Get cache statistics |
| DELETE | `/cache` | Clear entire cache |
| DELETE | `/cache/:key` | Clear specific cache key |

---

## 💡 Core Services

> **⚠️ Single-instance, in-memory (bounded)**
>
> Cache, queue, and rate-limiter state live in the Node.js process memory of **one** instance:
>
> | Component | Bound | Eviction / reset |
> |---|---|---|
> | Cache (`cacheService.ts`) | 1000 entries max | 60s TTL, oldest-entry eviction; cleared on restart |
> | Queue (`queueService.ts`) | 1000 pending tasks max | New work is rejected with `Queue full`; drained in FIFO order |
> | Rate limiter (`rateLimiter.ts`) | One bucket per client IP, cleaned every 5 min | In-process counters; reset on restart |
>
> There is **no sharing between replicas** and no Redis/Valkey backing yet. Running multiple instances behind a load balancer gives each replica its own cache, queue, and rate-limit budget. Distributed Redis/Valkey caching, a shared queue, and an edge cache (see `apps/edge-rust` in Phase 2) are required before this service can be horizontally scaled with shared state.

### Cache Service
- Single-instance in-memory `Map` with per-entry TTL (60s)
- Bounded size (1000 entries) with oldest-entry eviction
- Deduplication of concurrent requests for the same user ID (pending-request coalescing)
- Cache statistics via `GET /cache/status`

### Queue Service
- Single-instance in-memory FIFO queue, bounded to 1000 tasks
- Tasks are rejected with `Queue full` once the bound is reached
- No persistence: queued work is lost if the process exits

### Rate Limiter
- Per-IP fixed window plus a short burst window
- Configurable via `RATE_LIMIT_*` environment variables
- Returns `429` with a `Retry-After` header
- **Not distributed**: counters are per process and not shared across replicas

---

## 🧪 Testing

```bash
# Run unit tests (vitest)
pnpm test
```

Tests require Node **v22.12+** (Vitest 5 engine requirement). CI runs them on Node 24 with `pnpm install --frozen-lockfile`, `pnpm run lint`, `pnpm run build`, `pnpm run test`, and `pnpm audit`.

---

## 📈 Performance Optimizations

- **In-memory caching** with TTL-based eviction, bounded to 1000 entries
- **Deduplication** (singleflight) of concurrent requests for the same user ID
- **Burst-aware rate limiting** per client IP, with periodic cleanup of inactive IPs
- Bounds exist so a single instance cannot grow without limit; they are **not** a distributed cache — see the callout under [Core Services](#-core-services)

---

## 🔐 Security Features

- Rate limiting per IP with burst window and `Retry-After` responses
- Request validation (user IDs, required fields, email format)
- CORS configuration with an explicit origin allowlist (`CORS_ORIGIN`, comma-separated; wildcards are ignored and unset means same-origin only)
- Global error handler that avoids leaking stack traces in production
- Dependency vulnerability scanning via `pnpm audit` in CI

> Note: this service uses single-instance, in-memory cache and queue implementations with hard bounds (see the callout under [Core Services](#-core-services)). Helmet.js, response compression, and SQL-injection countermeasures are not implemented (there is no SQL database). Secrets are never hard-coded; configure everything through environment variables.

---

## 🤝 Contributing

Contributions are welcome! Please follow these steps:

1. Fork the repository
2. Create a feature branch (`git checkout -b feature/AmazingFeature`)
3. Commit changes (`git commit -m 'Add AmazingFeature'`)
4. Push to branch (`git push origin feature/AmazingFeature`)
5. Open a Pull Request

---

## 📄 License

This project is licensed under the MIT License - see the [LICENSE](LICENSE) file for details.

---

## 📬 Contact & Support

**Ongun Akay** - Senior Full-Stack Developer

- 🌐 **Website**: [ongunakay.com](https://ongunakay.com)
- 💼 **LinkedIn**: [linkedin.com/in/ongunakay](https://linkedin.com/in/ongunakay)
- 🧑‍💻 **GitHub**: [github.com/ongunakaycom](https://github.com/ongunakaycom)
- 📧 **Email**: [info@ongunakay.com](mailto:info@ongunakay.com)

---

## 🙏 Acknowledgments

- Inspired by enterprise API design patterns
- Thanks to the open-source community for amazing tools