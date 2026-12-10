// 인증: 비밀번호 해시(scrypt)와 세션 토큰. 외부 패키지 없이 node:crypto만 쓴다.
import { scrypt, randomBytes, timingSafeEqual, createHash } from 'node:crypto';
import { promisify } from 'node:util';

const scryptAsync = promisify(scrypt);
const KEYLEN = 64;

export async function hashPassword(pw) {
  const salt = randomBytes(16);
  const key = await scryptAsync(pw, salt, KEYLEN);
  return `scrypt$${salt.toString('hex')}$${key.toString('hex')}`;
}

export async function verifyPassword(pw, stored) {
  const [alg, salt, hash] = String(stored).split('$');
  if (alg !== 'scrypt' || !salt || !hash) return false;
  const key = await scryptAsync(pw, Buffer.from(salt, 'hex'), KEYLEN);
  const want = Buffer.from(hash, 'hex');
  return want.length === key.length && timingSafeEqual(key, want);
}

// 없는 이메일로 로그인해도 비밀번호 확인과 같은 시간이 들게 하는 가짜 해시(응답 시간으로 가입 여부를 알아내지 못하게)
export const DUMMY_HASH = await hashPassword('dummy-password-for-timing');

// 쿠키에는 무작위 토큰을 주고, DB에는 그 SHA-256만 둔다
export const newToken = () => randomBytes(32).toString('base64url');
export const tokenHash = (t) => createHash('sha256').update(t).digest('hex');

export const SESSION_DAYS = 14;

export function readCookie(req, name) {
  for (const part of (req.headers.cookie ?? '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return null;
}

// shortcut: 서버 한 대의 메모리에만 센다. 재시작하면 초기화되고 서버가 여러 대면 합쳐지지 않는다. 여러 대로 늘리면 DB·Redis로 옮긴다
export function makeLimiter(max = 5, windowMs = 10 * 60 * 1000) {
  const hits = new Map();
  const fresh = (k, now) => (hits.get(k) ?? []).filter((t) => now - t < windowMs);
  return {
    blocked: (k, now = Date.now()) => fresh(k, now).length >= max,
    fail: (k, now = Date.now()) => { hits.set(k, [...fresh(k, now), now]); if (hits.size > 5000) hits.clear(); },
    reset: (k) => hits.delete(k),
  };
}
