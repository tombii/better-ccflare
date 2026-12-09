# Security Documentation

**Last Security Review**: October 27, 2025

This document outlines the security considerations, practices, and recommendations for the better-ccflare load balancer system.

## ⚠️ Critical Security Notice

**IMPORTANT**: better-ccflare is designed for local development and trusted environments. The current implementation has several security limitations:

1. **No Authentication**: All API endpoints and the dashboard are publicly accessible
2. **Network Exposure**: Server binds to all interfaces (0.0.0.0) by default
3. **Plaintext Token Storage**: OAuth tokens are stored unencrypted in SQLite
4. **No HTTPS**: Communication is over HTTP without TLS encryption
5. **Full Request Logging**: All request/response payloads are stored (up to 10MB for streaming)

**Recommended Usage**: 
- Run only in isolated, trusted networks
- Use firewall rules to restrict access to localhost
- Implement reverse proxy with authentication for production use
- Regularly rotate OAuth tokens
- Monitor access logs for unauthorized usage

## ⚠️ Immediate Security Actions Required

Based on the latest security review, the following critical issues require immediate attention:

1. **No Authentication**: All endpoints are publicly accessible. Implement API key authentication immediately.
2. **Network Exposure**: Server binds to 0.0.0.0. Use firewall rules or bind to localhost only.
3. **Plaintext Tokens**: OAuth tokens stored unencrypted. Implement AES-256-GCM encryption.
4. **No CORS Protection**: Server does not set any CORS headers, allowing requests from any origin.

## Table of Contents

1. [Security Overview](#security-overview)
2. [Threat Model](#threat-model)
3. [OAuth Token Security](#oauth-token-security)
4. [Rate Limit Handling](#rate-limit-handling)
5. [Network Security](#network-security)
6. [Data Privacy](#data-privacy)
7. [Access Control](#access-control)
8. [Security Best Practices](#security-best-practices)
9. [Vulnerability Disclosure](#vulnerability-disclosure)
10. [Common Security Pitfalls](#common-security-pitfalls)

## Security Overview

better-ccflare is a load balancer proxy that manages multiple OAuth accounts to distribute requests to the Claude API. The system handles sensitive authentication tokens and request/response data, requiring careful security considerations.

### Key Security Components

- **OAuth Token Management**: Handles refresh tokens, access tokens, and token rotation using the official Anthropic OAuth flow
- **Request Proxying**: Forwards API requests with authentication headers, with fallback to unauthenticated mode
- **Data Storage**: SQLite database storing account credentials and request history
- **Network Binding**: Server binds to all interfaces (0.0.0.0) on port 8080 by default
- **Request/Response Logging**: Full payload storage for debugging and analytics with streaming response capture
- **Asynchronous DB Operations**: Non-blocking database writes for improved performance

## Threat Model

### Assets to Protect

1. **OAuth Tokens**: Refresh tokens and access tokens for Claude API access
2. **Request Data**: User prompts and API request payloads
3. **Response Data**: Claude's responses containing potentially sensitive information
4. **Account Metadata**: Usage statistics, rate limit information, and priority data

### Threat Actors

1. **External Attackers**: Attempting to access the proxy from outside the local network
2. **Local Malicious Software**: Processes on the same machine trying to access stored tokens
3. **Supply Chain Attacks**: Compromised dependencies or packages
4. **Insider Threats**: Users with legitimate access misusing the system

### Attack Vectors

1. **Network Exposure**: Proxy accidentally exposed to public internet
2. **Database Access**: Direct access to SQLite database file
3. **Token Theft**: Extraction of OAuth tokens from storage or memory
4. **Request Interception**: MITM attacks on API requests
5. **Log File Access**: Unauthorized access to request/response logs

## OAuth Token Security

### Current Implementation

#### Token Storage
```typescript
// packages/database/src/migrations.ts
CREATE TABLE IF NOT EXISTS accounts (
    id TEXT PRIMARY KEY,
    refresh_token TEXT NOT NULL,  // Stored in plaintext
    access_token TEXT,             // Stored in plaintext
    expires_at INTEGER
)
```

**Security Concern**: Tokens are currently stored in plaintext in the SQLite database.

#### OAuth Flow Implementation
```typescript
// packages/providers/src/providers/anthropic/oauth.ts
// Uses PKCE (Proof Key for Code Exchange) for enhanced security
generateAuthUrl(config: OAuthConfig, pkce: PKCEChallenge): string {
    url.searchParams.set("code_challenge", pkce.challenge);
    url.searchParams.set("code_challenge_method", "S256");
    // ...
}

// Session-based OAuth flow with secure verifier storage
// packages/database/src/migrations.ts
CREATE TABLE IF NOT EXISTS oauth_sessions (
    id TEXT PRIMARY KEY,
    account_name TEXT NOT NULL,
    verifier TEXT NOT NULL,  // PKCE verifier stored securely
    mode TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL  // Auto-cleanup of expired sessions
)

// Scopes requested from Anthropic
scopes: ["org:create_api_key", "user:profile", "user:inference"]
```

**Security Strengths**: 
- Implements PKCE flow for protection against authorization code interception
- Uses SHA256 for code challenge generation
- Requests minimal necessary scopes

#### Token Refresh Pattern
```typescript
// packages/proxy/src/proxy.ts
async function refreshAccessTokenSafe(account: Account, ctx: ProxyContext): Promise<string> {
    // Prevents token refresh stampede with in-flight tracking
    if (!ctx.refreshInFlight.has(account.id)) {
        const refreshPromise = ctx.provider.refreshToken(account, ctx.runtime.clientId)
            .then((result: TokenRefreshResult) => {
                ctx.dbOps.updateAccountTokens(account.id, result.accessToken, result.expiresAt);
                return result.accessToken;
            })
            .finally(() => {
                ctx.refreshInFlight.delete(account.id);
            });
        ctx.refreshInFlight.set(account.id, refreshPromise);
    }
    return ctx.refreshInFlight.get(account.id)!;
}
```

**Security Strengths**: 
- Implements stampede prevention to avoid multiple concurrent refresh attempts
- Automatic token rotation before expiry
- In-memory tracking of ongoing refresh operations

### Future Improvements

#### 1. Token Encryption at Rest
```typescript
// Proposed implementation
interface EncryptedToken {
    iv: string;
    encryptedData: string;
    authTag: string;
}

async function encryptToken(token: string, key: Buffer): Promise<EncryptedToken> {
    const iv = crypto.randomBytes(16);
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
    const encrypted = Buffer.concat([cipher.update(token, 'utf8'), cipher.final()]);
    const authTag = cipher.getAuthTag();
    
    return {
        iv: iv.toString('base64'),
        encryptedData: encrypted.toString('base64'),
        authTag: authTag.toString('base64')
    };
}
```

#### 2. Key Management
- Use environment variable for encryption key: `better-ccflare_ENCRYPTION_KEY`
- Implement key derivation from master password
- Consider integration with OS keychain/credential store

#### 3. Token Rotation
- Implement automatic token rotation before expiry
- Add configurable rotation intervals
- Log rotation events for audit trail

## Rate Limit Handling

### Current Implementation

The system implements sophisticated rate limit detection and handling:

```typescript
// packages/providers/src/providers/anthropic/provider.ts
parseRateLimit(response: Response): RateLimitInfo {
    const statusHeader = response.headers.get("anthropic-ratelimit-unified-status");
    const resetHeader = response.headers.get("anthropic-ratelimit-unified-reset");
    
    // Distinguishes between hard limits (blocking) and soft warnings
    const isRateLimited = HARD_LIMIT_STATUSES.has(statusHeader || "") || response.status === 429;
    
    return {
        isRateLimited,
        resetTime: resetHeader ? Number(resetHeader) * 1000 : undefined,
        statusHeader: statusHeader || undefined,
        remaining: remainingHeader ? Number(remainingHeader) : undefined
    };
}
```

### Protection Mechanisms

1. **Account Quarantine**: Rate-limited accounts are automatically excluded from rotation
2. **Reset Time Tracking**: Precise tracking of when accounts become available again
3. **Soft vs Hard Limits**: Differentiates between warnings and actual blocks
4. **Failover Strategy**: Automatically tries next available account on rate limit

## Network Security

### Current Configuration

#### Default Binding
```typescript
// apps/server/src/server.ts
const server = serve({
    port: runtime.port,  // Port 8080 by default
    async fetch(req) {
        // Handle requests
    }
});
```

**Security Concern**: The server binds to port 8080 on all interfaces (0.0.0.0) by default, potentially exposing it to the network.

### Recommended Configuration

#### 1. Network Isolation
**Important**: The server currently binds to all network interfaces. To secure the deployment:

```bash
# Use firewall rules to restrict access
sudo ufw allow from 127.0.0.1 to any port 8080
sudo ufw deny 8080

# Or use iptables
iptables -A INPUT -p tcp --dport 8080 -s 127.0.0.1 -j ACCEPT
iptables -A INPUT -p tcp --dport 8080 -j DROP
```

**✅ Implemented**: Server now supports the `BETTER_CCFLARE_HOST` environment variable for binding configuration:
```typescript
// Implemented in apps/server/src/server.ts:480
const hostname = process.env.BETTER_CCFLARE_HOST || "0.0.0.0"; // Allow binding configuration
const serverConfig = {
    port: runtime.port,
    hostname,
    idleTimeout: NETWORK.IDLE_TIMEOUT_MAX,
    // ... rest of configuration
};
```

**Usage Examples**:
```bash
# Bind to localhost only (secure)
export BETTER_CCFLARE_HOST=127.0.0.1
bun start

# Bind to all interfaces (default - insecure)
export BETTER_CCFLARE_HOST=0.0.0.0
bun start

# Bind to specific network interface
export BETTER_CCFLARE_HOST=192.168.1.100
bun start
```

#### 2. Reverse Proxy Setup
```nginx
# Nginx configuration example
server {
    listen 443 ssl http2;
    server_name better-ccflare.internal;
    
    ssl_certificate /path/to/cert.pem;
    ssl_certificate_key /path/to/key.pem;
    
    location / {
        proxy_pass http://127.0.0.1:8080;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        
        # Security headers
        add_header X-Content-Type-Options nosniff;
        add_header X-Frame-Options DENY;
        add_header X-XSS-Protection "1; mode=block";
    }
}
```

#### 3. TLS/HTTPS Setup
- Use TLS termination at reverse proxy level
- Ensure strong cipher suites (TLS 1.2+)
- Implement HSTS headers
- Consider mutual TLS for additional security

## Data Privacy

### Request/Response Logging

#### Current Implementation
```typescript
// packages/proxy/src/proxy.ts
// Standard responses
const payload = {
    request: {
        headers: Object.fromEntries(req.headers.entries()),
        body: requestBody ? "[streamed]" : null  // Request bodies marked as streamed
    },
    response: {
        status: response.status,
        headers: Object.fromEntries(response.headers.entries()),
        body: responseBody ? Buffer.from(responseBody).toString("base64") : null
    }
};

// Streaming responses (current implementation)
// packages/proxy/src/response-handler.ts
if (isStream && response.body) {
    // Clone response for background analytics consumption
    const analyticsClone = response.clone();
    
    (async () => {
        try {
            const reader = analyticsClone.body?.getReader();
            if (!reader) return;
            
            while (true) {
                const { value, done } = await reader.read();
                if (done) break;
                if (value) {
                    // Send chunks to worker for processing
                    const chunkMsg: ChunkMessage = {
                        type: "chunk",
                        requestId,
                        data: value,
                    };
                    ctx.usageWorker.postMessage(chunkMsg);
                }
            }
        } catch (err) {
            // Handle errors...
        }
    })();
    
    // Return original response untouched
    return response;
}
```

**Privacy Concerns**:
- Full request/response bodies are stored, potentially containing sensitive information
- Streaming responses are cloned and processed chunk by chunk in background workers
- Chunks are accumulated in memory without explicit size limits in the worker process
- Request bodies are encoded as base64 in logs
- Error payloads include full error details and request metadata
- Asynchronous writes may delay data persistence

**Recent Improvements (October 2025)**:
- **Sensitive Data Redaction**: Error logging now automatically redacts API keys, tokens, passwords, and other sensitive patterns before logging
- **Object Redaction**: Recursive redaction of objects with sensitive fields (value, apiKey, password, token)
- **Pattern-based Redaction**: String-based redaction using regex patterns for sensitive data in error messages

### Storage Security Considerations

1. **Base64 Encoding**: Request/response bodies are Base64 encoded; **optional AES-256-GCM encryption at rest is available** via the `PAYLOAD_ENCRYPTION_KEY` environment variable (see [Payload Encryption at Rest](#payload-encryption-at-rest) below)
2. **Auth Header Stripping**: `authorization`, `x-api-key`, and `cookie` headers are stripped from persisted request payloads (`sanitizeRequestHeaders` in `packages/http-common/src/headers.ts`) so analytics rows never contain client credentials
3. **Database File Access**: SQLite database file can be read by any process with file system access — encryption at rest mitigates this when enabled
4. **Body-Content Credential Masking (optional)**: When the **Credential masking** setting is enabled (off by default), API keys, access keys and OAuth tokens are replaced with `[REDACTED]` in request bodies before they are forwarded upstream **and** in stored request/response payload bodies. Non-credential PII is still **not** masked (see [Credential Masking](#credential-masking))
5. **Unlimited Retention**: No automatic cleanup of old request payloads (configurable via `DATA_RETENTION_DAYS`)

### Payload Encryption at Rest

When `PAYLOAD_ENCRYPTION_KEY` is set to a 64-character hex string (32 bytes / AES-256), every payload row is encrypted with AES-256-GCM before being written to `request_payloads.payload`.

**Format**: a flags byte followed by `iv ‖ ciphertext ‖ authTag`, where the 12-byte IV is generated per-encryption with `crypto.getRandomValues`. The body is stored as raw bytes — there is no base64 layer — so an encrypted payload is no larger than the compressed JSON it wraps, plus 29 bytes of IV and auth tag.

**Properties**:
- **Authenticated**: GCM's auth tag detects tampering — wrong-key or modified-ciphertext reads throw rather than returning garbage
- **Backward compatible**: Rows written before the binary format used `enc:` + base64(iv ‖ ciphertext ‖ authTag) in the `json` column; they remain readable and age out through the normal payload retention sweep
- **Per-row IV**: Identical plaintexts produce different ciphertexts
- **Loud failures**: Decrypting an encrypted row without a key configured throws (operator must notice misconfiguration)
- **Bun worker safe**: the payload codec self-initializes, so workers (which have isolated module scopes) cannot accidentally write plaintext

**Key management**:
- Generate with `openssl rand -hex 32`
- Back up the key alongside the database — losing it makes encrypted rows unreadable
- Rotation requires a re-encrypt migration (not yet built)
- The key is read from `process.env.PAYLOAD_ENCRYPTION_KEY` once per process and once per Bun worker

**Threat model coverage**:
- ✅ Stolen DB file (laptop, backup, container layer): payloads unreadable without the key
- ✅ Read access to the SQLite file by another local user: same
- ❌ Compromised process: the key is in process memory; encryption-at-rest is not a defense against memory dumps

### Credential Masking

Body-content credential masking is an optional setting, **off by default**. When enabled, recognised credentials are replaced with `[REDACTED]` in request bodies before dispatch and in stored payload bodies.

**Setting**:
- Toggle on the dashboard **Settings** page, or via `GET` / `POST` `/api/config/credential-masking` (`{"enabled": true}`)
- Persisted in the config file (`credential_masking_enabled`)
- Takes effect immediately; no restart required

**Enforcement**:
- The parsed request body is masked at ingress, before dispatch. This covers every provider, including the `CCFLARE_PASSTHROUGH_ON_EMPTY_POOL` path.
- The stored request body inherits the masked inbound buffer.
- Stored response bodies are masked in the payload finalizer before compression/encryption.

**What is detected**:
- Shape patterns: PEM private keys, JWTs, `sk-ant-`/`sk-`, Google `AIza`, AWS `AKIA`/`ASIA` key IDs, GitHub `gh*_`/`github_pat_`, Slack `xox*`, HuggingFace `hf_`, `npm_`, GitLab `glpat-`, Stripe `sk_live_`, and `Bearer` tokens.
- Credential-named JSON keys: `apiKey`, `access_token`, `refresh_token`, `client_secret`, `password`, `private_key`, `aws_secret_access_key`, `authorization`, and similar.
- Usage counters such as `input_tokens`, `output_tokens` and `max_tokens` are explicitly **not** matched.

**Limits**:
- Heuristics only: novel credential formats, or shapeless secrets stored under an unrecognised key name, pass through.
- Only string values and string content are masked.
- An unparseable (non-JSON) request body cannot be masked at ingress.
- Response bodies are assumed to be textual JSON/SSE; a binary body would be UTF-8 round-tripped.
- While enabled, the model sees `[REDACTED]` instead of the real secret, so tasks that need the real value will fail.

**Not a substitute for encryption**: credential masking does not protect non-credential content, and it is not a replacement for `PAYLOAD_ENCRYPTION_KEY`, which protects all payload content at rest.

### PII Considerations

1. **User Prompts**: May contain personal information, proprietary code, or confidential data
2. **API Keys**: Redacted from stored payloads when credential masking is enabled, and from logs via the existing redaction
3. **Response Content**: Claude's responses may echo back sensitive information

### Log Retention

#### Current State
- No automatic log rotation or cleanup
- Request payloads stored indefinitely in SQLite database
- File logs written to disk without rotation

#### Recommended Practices

1. **Implement Log Rotation**
```typescript
// Proposed log rotation configuration
interface LogRotationConfig {
    maxAge: number;        // Days to retain logs
    maxSize: number;       // Max size per log file in MB
    compress: boolean;     // Compress old logs
    deleteOnRotate: boolean; // Delete after rotation
}
```

2. **Data Minimization**
- Add option to disable request/response body logging
- Implement selective logging based on endpoint
- Add data redaction for sensitive patterns

3. **Cleanup Commands**
```bash
# Add to CLI
bun cli cleanup --older-than 30d
bun cli cleanup --type requests --force
```

## Access Control

### Current State
- **No authentication required**: All endpoints are publicly accessible when network-reachable
- **Dashboard**: Accessible without authentication at `/dashboard`
- **API endpoints**: All `/api/*` endpoints are unprotected
- **No CORS headers**: The server does not set any CORS headers, effectively allowing requests from any origin
- **No rate limiting**: Individual clients can make unlimited requests to API endpoints
- **Proxy endpoint**: The `/v1/*` proxy endpoint has no authentication (relies on OAuth tokens for upstream authentication)

### Security Implications
1. **Data Exposure**: Anyone with network access can view account information, request logs, and analytics
2. **Configuration Changes**: Unprotected configuration endpoints allow unauthorized strategy changes
3. **Account Management**: Account addition/removal endpoints are exposed
4. **Resource Exhaustion**: No rate limiting can lead to DoS vulnerabilities

### Recommended Authentication Implementation

#### 1. API Key Authentication
```typescript
// ✅ IMPLEMENTED: API key authentication with timing attack prevention
// Location: packages/types/src/api-key.ts:85-114
async verifyApiKey(apiKey: string, hashedKey: string): Promise<boolean> {
    try {
        const [salt, hash] = hashedKey.split(":");
        if (!salt || !hash) {
            return false;
        }

        const candidateHash = this.crypto
            .scryptSync(apiKey, salt, 64)
            .toString("hex");

        // Length validation before timing-safe comparison
        if (candidateHash.length !== hash.length) {
            return false;
        }

        // Constant-time comparison to prevent timing attacks
        const candidateBuffer = Buffer.from(candidateHash, "utf8");
        const storedBuffer = Buffer.from(hash, "utf8");

        return this.crypto.timingSafeEqual(candidateBuffer, storedBuffer);
    } catch (error) {
        console.error(
            "API key verification error:",
            error instanceof Error ? error.message : "Unknown error",
        );
        return false;
    }
}
```

#### 2. Dashboard Authentication
- Implement session-based authentication
- Add rate limiting on login attempts
- Consider OAuth integration for SSO

#### 3. Role-Based Access Control
```typescript
enum Permission {
    VIEW_DASHBOARD = 'dashboard.view',
    MANAGE_ACCOUNTS = 'accounts.manage',
    VIEW_LOGS = 'logs.view',
    MAKE_REQUESTS = 'api.request'
}

interface User {
    id: string;
    username: string;
    permissions: Permission[];
}
```

## Security Best Practices

### Deployment Checklist

- [ ] **Network Configuration**
  - [ ] ✅ Bind server to localhost only using `BETTER_CCFLARE_HOST=127.0.0.1`
  - [ ] Configure firewall rules
  - [ ] Set up reverse proxy with TLS
  - [ ] Disable unnecessary network services

- [ ] **Token Security**
  - [ ] Store encryption key securely (environment variable or secret manager)
  - [ ] Implement token encryption at rest
  - [ ] Regular token rotation schedule
  - [ ] Monitor for token leaks in logs

- [ ] **Access Control**
  - [ ] Implement authentication for all endpoints
  - [ ] Use strong, unique API keys
  - [ ] Enable audit logging
  - [ ] Regular access reviews

- [ ] **Data Protection**
  - [ ] Configure log rotation
  - [ ] Implement data retention policies
  - [ ] Regular database backups
  - [ ] Encrypt sensitive backups

- [ ] **Monitoring**
  - [ ] Set up alerts for suspicious activity
  - [ ] Monitor rate limit patterns
  - [ ] Track authentication failures
  - [ ] Regular security audits

### Development Practices

1. **Dependency Management**
   - Regular dependency updates: `bun update`
   - Security audit: `bun audit`
   - Lock file verification
   - Supply chain security checks

2. **Code Security**
   - Input validation on all endpoints
   - Output encoding for web responses
   - Parameterized database queries (already implemented)
   - Secure random number generation for IDs

3. **Error Handling**
   - Avoid exposing stack traces in production
   - Generic error messages to users
   - Detailed error logging internally
   - Rate limit error responses

## Vulnerability Disclosure

### Reporting Process

1. **Discovery**: If you discover a security vulnerability, please report it responsibly
2. **Contact**: Email security concerns to the project maintainers
3. **Information to Include**:
   - Description of the vulnerability
   - Steps to reproduce
   - Potential impact
   - Suggested fixes (if any)

### Response Timeline

- **Acknowledgment**: Within 48 hours
- **Initial Assessment**: Within 7 days
- **Fix Development**: Based on severity
- **Disclosure**: Coordinated with reporter

### Severity Levels

1. **Critical**: Token exposure, RCE, authentication bypass
2. **High**: Data exposure, privilege escalation
3. **Medium**: Information disclosure, DoS
4. **Low**: Minor information leaks

## Common Security Pitfalls

### 1. Exposed Development Instance
**Risk**: Running better-ccflare with default settings exposes it to the network
**Mitigation**: Always bind to localhost in development

### 2. Token in Logs
**Risk**: OAuth tokens appearing in debug logs
**Mitigation**: ✅ **FIXED** - Implemented comprehensive log sanitization with automatic redaction of sensitive patterns (API keys, tokens, passwords) in `packages/http-common/src/responses.ts`

### 3. Shared Database Access
**Risk**: Multiple users accessing the same SQLite database
**Mitigation**: Implement proper file permissions, consider client/server database

### 4. Unencrypted Backups
**Risk**: Database backups containing plaintext tokens
**Mitigation**: Encrypt backups, secure backup storage

### 5. Insufficient Rate Limiting
**Risk**: Single client overwhelming the proxy
**Mitigation**: Implement per-client rate limiting

### 6. CORS Misconfiguration
**Risk**: Dashboard API accessible from unauthorized origins (currently no CORS headers are set)
**Mitigation**: Implement CORS headers:
```typescript
// Recommended implementation in server.ts or API router
function addSecurityHeaders(response: Response): Response {
    const headers = new Headers(response.headers);
    headers.set('Access-Control-Allow-Origin', process.env.ALLOWED_ORIGINS || 'http://localhost:8080');
    headers.set('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
    headers.set('Access-Control-Allow-Headers', 'Content-Type, X-API-Key');
    headers.set('Access-Control-Max-Age', '86400');
    headers.set('X-Content-Type-Options', 'nosniff');
    headers.set('X-Frame-Options', 'DENY');
    headers.set('X-XSS-Protection', '1; mode=block');
    headers.set('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
    
    return new Response(response.body, {
        status: response.status,
        statusText: response.statusText,
        headers
    });
}
```

### 7. Dependency Vulnerabilities
**Risk**: Known vulnerabilities in dependencies
**Mitigation**: Regular updates, security scanning

### 8. Weak Randomness
**Risk**: Predictable IDs or tokens
**Mitigation**: Use crypto.randomUUID() and crypto.getRandomValues()

### 9. Regular Expression Denial of Service (ReDoS)
**Risk**: Complex regex patterns causing catastrophic backtracking on malicious inputs
**Mitigation**: ✅ **FIXED** - Replaced polynomial regex with deterministic string-based parsing for system reminder removal in `packages/ui-common/src/parsers/parse-conversation.ts:50-78`

### 10. Streaming Response Capture
**Risk**: Large streaming responses consuming excessive memory/storage
**Mitigation**: Implement size limits in worker chunk accumulation; monitor memory usage for large streams

### 11. Asynchronous Database Writes
**Risk**: Data loss if application crashes before async writes complete
**Mitigation**: Graceful shutdown handlers ensure queue is flushed

### 12. Timing Attacks on API Key Verification
**Risk**: Attackers could use timing differences in string comparison to brute-force API keys
**Mitigation**: ✅ **FIXED** - Implemented constant-time comparison using `crypto.timingSafeEqual()` with proper length validation and error handling in `packages/types/src/api-key.ts:85-114`

**Implementation Details**:
- Uses `crypto.timingSafeEqual()` for constant-time hash comparison
- Length validation before comparison to optimize performance
- Explicit UTF-8 encoding in Buffer conversion
- Comprehensive error handling with secure fallback
- Test coverage in `__tests__/api-auth.test.ts` including edge cases

## Recent Security Updates

### Critical Security Fixes (October 28, 2025)
- **Timing Attack Prevention**: Implemented constant-time comparison for API key verification using `crypto.timingSafeEqual()` to prevent brute-force attacks via timing analysis (`packages/types/src/api-key.ts:85-114`)
- **API Key Verification Security**: Added length validation, explicit encoding, comprehensive error handling, and extensive test coverage for timing attack prevention (`__tests__/api-auth.test.ts`)

### Critical Security Fixes (October 27, 2025)
- **ReDoS Vulnerability Fix**: Replaced polynomial regex with deterministic string-based approach for system reminder parsing in `packages/ui-common/src/parsers/parse-conversation.ts:50-78`
- **Sensitive Data Logging Fix**: Added comprehensive redaction for API keys, tokens, passwords, and other sensitive patterns in error logs (`packages/http-common/src/responses.ts:42-83`)
- **GitHub Actions Security**: Implemented principle of least privilege in workflow permissions (`.github/workflows/release.yml`, `.github/workflows/docker-publish.yml`)
- **Code Injection Prevention**: Fixed potential code injection vulnerabilities in Docker publishing workflow

### Response Header Sanitization (July 2025)
- **Change**: Added `sanitizeProxyHeaders` utility function
- **Security Benefit**: Removes hop-by-hop headers (content-encoding, content-length, transfer-encoding) to prevent header injection attacks
- **Implementation**: Applied in Anthropic provider's `prepareProxyResponse` method

### Streaming Response Processing (Current)
- **Change**: Streaming responses are cloned and processed in background workers
- **Security Consideration**: Chunks are accumulated in memory without explicit size limits, though processed incrementally
- **Implementation**: Uses Response.clone() to avoid blocking the original stream
- **Recommendation**: Implement memory monitoring and chunk size limits in worker

### Session-Based OAuth Flow
- **Change**: Migrated from direct account creation to session-based OAuth endpoints
- **Security Benefit**: Improved PKCE flow with session management
- **Implementation**: Stores verifier securely in oauth_sessions table with expiration

### Agent-Based Model Selection
- **Feature**: Added ability to override model selection based on agent preferences
- **Security Consideration**: Model modifications are tracked in request metadata
- **Implementation**: Intercepts and modifies request body before proxying

### Asynchronous Database Writer
- **Change**: Introduced AsyncDbWriter for non-blocking database operations
- **Security Consideration**: Ensures request payloads are persisted even under high load
- **Implementation**: Queue-based system with graceful shutdown handling

### Unauthenticated Fallback Mode
- **Feature**: System can operate without any configured accounts
- **Security Implication**: Requests are forwarded to Claude API without authentication
- **Use Case**: Testing or environments where users provide their own API keys

## Security Roadmap

### ✅ Phase 1: Authentication & Access Control (Priority: CRITICAL)
- ~~Implement API key authentication middleware~~
- Add rate limiting per client/IP
- Implement CORS headers with proper origin restrictions
- Add audit logging for all API access

### Phase 2: Token Encryption (Priority: High)
- Implement AES-256-GCM encryption for stored tokens
- Add key management system (environment variable or OS keychain)
- Migration tool for existing plaintext tokens
- Secure key rotation mechanism

### Phase 3: Network Hardening (Priority: High)
- Add HOST binding configuration (localhost by default)
- TLS support in proxy server
- Certificate pinning for API calls
- IP allowlisting capability

### Phase 4: Memory & Resource Protection (Priority: Medium)
- Implement streaming response size limits
- Add memory monitoring for worker processes
- Request body size validation
- Database size management and rotation

### Phase 5: Advanced Security (Priority: Low)
- Hardware security module (HSM) integration
- Multi-factor authentication
- Anomaly detection system
- Security scanning integration

## Environment Variables

### Security-Related Environment Variables

```bash
# Logging and Debugging
LOG_LEVEL=INFO                  # Set to ERROR in production
LOG_FORMAT=json                 # Use json for structured logging
better-ccflare_DEBUG=0            # Set to 1 only for debugging

# Configuration
better-ccflare_CONFIG_PATH=/path/to/config.json  # Custom config location
CLIENT_ID=your-client-id       # OAuth client ID

# Server Configuration
PORT=8080                      # Server port
BETTER_CCFLARE_HOST=0.0.0.0   # Server binding host (use 127.0.0.1 for localhost-only)
LB_STRATEGY=session           # Load balancing strategy

# Retry Configuration
RETRY_ATTEMPTS=3              # Number of retry attempts
RETRY_DELAY_MS=1000          # Initial retry delay
RETRY_BACKOFF=2              # Backoff multiplier
SESSION_DURATION_MS=18000000 # Session duration (5 hours)
```

### Security Considerations for Environment Variables

1. **Never commit `.env` files** containing sensitive values
2. **Use secret management** tools in production (e.g., HashiCorp Vault, AWS Secrets Manager)
3. **Restrict file permissions** on environment files: `chmod 600 .env`
4. **Audit environment access** in containerized deployments

## Security Monitoring and Detection

### Logging and Auditing

#### Current Logging Capabilities
- All API requests are logged with timestamps and response codes
- Request/response payloads are stored for analysis
- Account usage and rate limit events are tracked
- Error conditions are logged with details

#### Recommended Monitoring
1. **Access Patterns**
   - Monitor for unusual request volumes
   - Track access from unexpected IP addresses
   - Detect repeated failed requests
   - Watch for configuration changes

2. **Token Usage**
   - Monitor token refresh frequency
   - Detect unusual account switching patterns
   - Track rate limit exhaustion events
   - Alert on authentication failures

3. **System Health**
   - Database size growth
   - Memory usage patterns
   - Response time anomalies
   - Error rate spikes

### Security Event Detection

```bash
# Example monitoring queries

# Find requests from non-localhost IPs (requires reverse proxy logs)
grep -v "127.0.0.1\|::1" access.log

# Monitor for high request volumes
sqlite3 better-ccflare.db "SELECT COUNT(*) as count, account_used 
FROM requests 
WHERE timestamp > strftime('%s', 'now', '-1 hour') * 1000 
GROUP BY account_used 
ORDER BY count DESC"

# Check for configuration changes
sqlite3 better-ccflare.db "SELECT * FROM audit_log WHERE action LIKE '%config%'"
```

### Incident Response

1. **Suspected Token Compromise**
   - Immediately pause affected accounts via API
   - Rotate OAuth tokens through Anthropic console
   - Review request logs for unauthorized usage
   - Update tokens in better-ccflare

2. **Unauthorized Access**
   - Implement firewall rules immediately
   - Review all recent API requests
   - Check for data exfiltration
   - Consider rotating all tokens

3. **Rate Limit Abuse**
   - Identify source of excessive requests
   - Implement IP-based blocking
   - Review load balancing strategy
   - Consider implementing request queuing

## Security Testing & Auditing

### Running Security Checks

1. **Dependency Audit**
```bash
# Check for known vulnerabilities in dependencies
bun audit

# Update dependencies to latest secure versions
bun update
```

2. **Code Security Analysis**
```bash
# Run linting with security rules
bun run lint

# Type checking can catch security issues
bun run typecheck
```

3. **Manual Security Checklist**
- [ ] Verify no hardcoded credentials in code
- [ ] Check for exposed sensitive endpoints
- [ ] Review error messages for information leakage
- [ ] Test rate limiting effectiveness
- [ ] Verify token rotation works correctly
- [ ] Check database file permissions
- [ ] Review log files for sensitive data

### Security Testing Commands

```bash
# Test unauthorized access (should fail in secured setup)
curl http://localhost:8080/api/accounts

# Test CORS headers (should be restricted)
curl -H "Origin: http://evil.com" \
     -H "Access-Control-Request-Method: GET" \
     -H "Access-Control-Request-Headers: X-Requested-With" \
     -X OPTIONS \
     http://localhost:8080/api/accounts

# Check for exposed internal headers
curl -I http://localhost:8080/api/health
```

## Conclusion

Security is an ongoing process. This documentation should be reviewed and updated regularly as the system evolves and new threats emerge. All contributors should familiarize themselves with these security considerations and follow the best practices outlined above.

### Key Takeaways
1. **better-ccflare prioritizes functionality over security** - suitable for development, not production
2. **Network isolation is critical** - always restrict access to trusted networks
3. **Token security requires enhancement** - implement encryption for production use
4. **Authentication is missing** - all endpoints are currently public
5. **Monitoring is essential** - regular review of logs can detect security issues early
6. **Regular updates needed** - keep dependencies and documentation current

### Immediate Actions for Production Use
1. Implement authentication middleware before exposing to any network
2. Bind server to localhost only
3. Set up reverse proxy with TLS
4. Encrypt OAuth tokens in database
5. Implement rate limiting
6. Add security headers (CORS, CSP, etc.)

For security-related questions or concerns, please refer to the vulnerability disclosure process or contact the project maintainers directly.