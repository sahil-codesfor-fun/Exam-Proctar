import axios from 'axios';

const getBaseUrl = () => {
  // If explicitly configured in environment (e.g. .env or cloud build)
  if (import.meta.env.VITE_API_BASE_URL) {
    return import.meta.env.VITE_API_BASE_URL.replace(/\/+$/, '');
  }

  if (typeof window !== 'undefined') {
    // In local development without a reverse proxy, point directly to backend port 5003
    const isLocal = window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1';
    if (isLocal && (window.location.port === '5173' || window.location.port === '5174')) {
      return `${window.location.protocol}//${window.location.hostname}:5003/api`;
    }
    // In production or behind reverse proxy (e.g. Nginx on university/production server)
    return `${window.location.origin}/api`;
  }

  return '/api';
};

const api = axios.create({
  baseURL: getBaseUrl(),
  headers: { 'Content-Type': 'application/json' },
});

// ── Server Clock Offset Sync ─────────────────────────────────────────────────
let serverClockOffsetMs = 0;

export const syncServerTime = (serverTimeInput) => {
  if (!serverTimeInput) return;
  const serverMs = new Date(serverTimeInput).getTime();
  if (!isNaN(serverMs)) {
    serverClockOffsetMs = serverMs - Date.now();
  }
};

export const getServerNow = () => Date.now() + serverClockOffsetMs;

// ── In-Memory Request Cache & In-Flight Promise Deduplication ────────────────
const memoryCache = new Map();
const inFlightRequests = new Map();
const DEFAULT_CACHE_TTL = 10000; // 10 seconds

export const clearApiCache = () => {
  memoryCache.clear();
};

api.clearCache = clearApiCache;

// Interceptor: Add Authorization header & Cache Handling
api.interceptors.request.use((config) => {
  const token = localStorage.getItem('token');
  if (token) config.headers.Authorization = `Bearer ${token}`;

  const method = (config.method || 'get').toLowerCase();

  // If this is a mutation request (POST, PUT, PATCH, DELETE), invalidate cache
  if (['post', 'put', 'patch', 'delete'].includes(method)) {
    memoryCache.clear();
  }

  return config;
});

// Custom wrapper for cached GET requests
const originalGet = api.get.bind(api);
api.get = function (url, config = {}) {
  const bypassCache = config.cache === false || (typeof url === 'string' && url.includes('t='));
  const cacheKey = `${url}_${JSON.stringify(config.params || {})}`;
  const now = Date.now();

  if (!bypassCache) {
    // 1. Return cached response if valid
    if (memoryCache.has(cacheKey)) {
      const { timestamp, ttl, data } = memoryCache.get(cacheKey);
      if (now - timestamp < ttl) {
        return Promise.resolve(JSON.parse(JSON.stringify(data)));
      }
      memoryCache.delete(cacheKey);
    }

    // 2. Return in-flight request if identical GET is already active
    if (inFlightRequests.has(cacheKey)) {
      return inFlightRequests.get(cacheKey);
    }
  }

  // 3. Execute request and store in cache
  const requestPromise = originalGet(url, config)
    .then((response) => {
      if (!bypassCache && response.status >= 200 && response.status < 300) {
        const ttl = config.ttl || DEFAULT_CACHE_TTL;
        memoryCache.set(cacheKey, { timestamp: Date.now(), ttl, data: response });
      }
      return response;
    })
    .finally(() => {
      inFlightRequests.delete(cacheKey);
    });

  if (!bypassCache) {
    inFlightRequests.set(cacheKey, requestPromise);
  }

  return requestPromise;
};

api.interceptors.response.use(
  res => {
    const serverTime = res.data?.serverTime || res.data?.data?.serverTime || res.headers?.date;
    if (serverTime) syncServerTime(serverTime);
    return res;
  },
  err => {
    if (err.response?.status === 401) {
      if (err.response?.data?.code === 'SESSION_REPLACED') {
        document.exitFullscreen?.().catch(() => {});
        alert(err.response?.data?.message || 'You were logged out because your account was signed in from another device.');
      }
      localStorage.removeItem('token');
      localStorage.removeItem('role');

      const requestUrl = err.config?.url || '';
      if (requestUrl.includes('superadmin')) {
        window.location.href = '/superadmin/login';
      } else {
        window.location.href = '/';
      }
    }
    return Promise.reject(err);
  }
);

export default api;