// End-to-end encrypted multi-transport multiplayer sync for Goban.
// Supports:
//   1. local-ws  — same-origin RFC 6455 WebSocket (/ws?room=...) via server.mjs
//   2. wss-relay — pure-JS MQTT 3.1.1 over WSS public brokers (works behind carrier NATs)
//   3. broadcast — same-device BroadcastChannel (instant two-tab sync)
//
// E2EE: Web Crypto AES-128/256-GCM when crypto.subtle is available (HTTPS/localhost),
// with automatic pure-JS ChaCha20 + HMAC-SHA256 fallback on plain HTTP LAN IPs
// (where iOS Safari disables window.crypto.subtle).
// Zero external dependencies.

export const DEFAULT_WSS_BROKERS = Object.freeze([
  'wss://broker.hivemq.com:8884/mqtt',
  'wss://broker.emqx.io:8084/mqtt',
]);

const SHARE_WORDS = Object.freeze([
  'KAYA', 'SUMI', 'HANA', 'SORA', 'KAZE', 'TAKI', 'YAMA', 'MORI',
  'KOMA', 'DAME', 'GOTE', 'KIRI', 'NAMI', 'YUKI', 'TSUK', 'AOKI',
]);

const STATIC_HOST_RE = /(?:^|\.)(?:github\.io|pages\.dev|vercel\.app|netlify\.app|surge\.sh|cloudfront\.net|gitlab\.io)$/i;

const HEARTBEAT_MS = 5000;
const PEER_TIMEOUT_MS = 15000;
const HOVER_MIN_INTERVAL_MS = 100; // max 10Hz
const MAX_SEEN_IDS = 512;
const LOCAL_WS_CONNECT_TIMEOUT_MS = 2200;
const MQTT_CONNECT_TIMEOUT_MS = 6500;
const MQTT_KEEPALIVE_SEC = 25;
const MQTT_PING_INTERVAL_MS = 16000;

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

// --- Base64url helpers ---

function bytesToBase64Url(bytes) {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  const b64 = typeof btoa === 'function'
    ? btoa(binary)
    : Buffer.from(bytes).toString('base64');
  return b64.replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}

function base64UrlToBytes(str) {
  const clean = String(str).trim().replaceAll('-', '+').replaceAll('_', '/');
  const padded = clean + '='.repeat((4 - (clean.length % 4)) % 4);
  if (typeof atob === 'function') {
    const binary = atob(padded);
    const out = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
    return out;
  }
  return new Uint8Array(Buffer.from(padded, 'base64'));
}

function bytesToHex(bytes) {
  let out = '';
  for (let i = 0; i < bytes.length; i++) out += bytes[i].toString(16).padStart(2, '0');
  return out;
}

function concatBytes(...arrays) {
  let total = 0;
  for (const arr of arrays) total += arr.length;
  const out = new Uint8Array(total);
  let off = 0;
  for (const arr of arrays) {
    out.set(arr, off);
    off += arr.length;
  }
  return out;
}

function constantTimeEqual(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

function randomBytes(length) {
  const out = new Uint8Array(length);
  const c = globalThis.crypto;
  if (c && typeof c.getRandomValues === 'function') {
    c.getRandomValues(out);
    return out;
  }
  // Last-resort fallback for exotic environments without crypto.getRandomValues
  for (let i = 0; i < length; i++) {
    out[i] = (Math.random() * 256) | 0;
  }
  return out;
}

function hasSubtleCrypto() {
  return Boolean(
    globalThis.crypto &&
    globalThis.crypto.subtle &&
    typeof globalThis.crypto.subtle.importKey === 'function' &&
    typeof globalThis.crypto.subtle.encrypt === 'function' &&
    typeof globalThis.crypto.subtle.decrypt === 'function'
  );
}

// --- Pure-JS SHA-256 (FIPS 180-4) ---

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

function rotr32(v, n) {
  return (v >>> n) | (v << (32 - n));
}

export function sha256(input) {
  const bytes = input instanceof Uint8Array ? input : textEncoder.encode(String(input));
  const len = bytes.length;
  const bitLen = len * 8;
  const paddedLen = Math.ceil((len + 9) / 64) * 64;
  const buf = new Uint8Array(paddedLen);
  buf.set(bytes);
  buf[len] = 0x80;
  const dv = new DataView(buf.buffer);
  dv.setUint32(paddedLen - 8, Math.floor(bitLen / 0x100000000), false);
  dv.setUint32(paddedLen - 4, bitLen >>> 0, false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;
  const w = new Uint32Array(64);

  for (let off = 0; off < paddedLen; off += 64) {
    for (let i = 0; i < 16; i++) w[i] = dv.getUint32(off + i * 4, false);
    for (let i = 16; i < 64; i++) {
      const s0 = rotr32(w[i - 15], 7) ^ rotr32(w[i - 15], 18) ^ (w[i - 15] >>> 3);
      const s1 = rotr32(w[i - 2], 17) ^ rotr32(w[i - 2], 19) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }

    let a = h0; let b = h1; let c = h2; let d = h3;
    let e = h4; let f = h5; let g = h6; let h = h7;

    for (let i = 0; i < 64; i++) {
      const S1 = rotr32(e, 6) ^ rotr32(e, 11) ^ rotr32(e, 25);
      const ch = (e & f) ^ (~e & g);
      const t1 = (h + S1 + ch + SHA256_K[i] + w[i]) >>> 0;
      const S0 = rotr32(a, 2) ^ rotr32(a, 13) ^ rotr32(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const t2 = (S0 + maj) >>> 0;

      h = g; g = f; f = e; e = (d + t1) >>> 0;
      d = c; c = b; b = a; a = (t1 + t2) >>> 0;
    }

    h0 = (h0 + a) >>> 0; h1 = (h1 + b) >>> 0; h2 = (h2 + c) >>> 0; h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0; h5 = (h5 + f) >>> 0; h6 = (h6 + g) >>> 0; h7 = (h7 + h) >>> 0;
  }

  const out = new Uint8Array(32);
  const odv = new DataView(out.buffer);
  odv.setUint32(0, h0, false); odv.setUint32(4, h1, false);
  odv.setUint32(8, h2, false); odv.setUint32(12, h3, false);
  odv.setUint32(16, h4, false); odv.setUint32(20, h5, false);
  odv.setUint32(24, h6, false); odv.setUint32(28, h7, false);
  return out;
}

export function hmacSha256(keyBytes, dataBytes) {
  let k = keyBytes;
  if (k.length > 64) k = sha256(k);
  const ipad = new Uint8Array(64);
  const opad = new Uint8Array(64);
  ipad.fill(0x36);
  opad.fill(0x5c);
  for (let i = 0; i < k.length; i++) {
    ipad[i] ^= k[i];
    opad[i] ^= k[i];
  }
  const inner = sha256(concatBytes(ipad, dataBytes));
  return sha256(concatBytes(opad, inner));
}

// --- Pure-JS RFC 8439 ChaCha20 ---

function rotl32(v, n) {
  return ((v << n) | (v >>> (32 - n))) >>> 0;
}

function quarterRound(s, a, b, c, d) {
  s[a] = (s[a] + s[b]) >>> 0; s[d] = rotl32(s[d] ^ s[a], 16);
  s[c] = (s[c] + s[d]) >>> 0; s[b] = rotl32(s[b] ^ s[c], 12);
  s[a] = (s[a] + s[b]) >>> 0; s[d] = rotl32(s[d] ^ s[a], 8);
  s[c] = (s[c] + s[d]) >>> 0; s[b] = rotl32(s[b] ^ s[c], 7);
}

function chacha20Block(key32, counter, nonce12) {
  const kdv = new DataView(key32.buffer, key32.byteOffset, 32);
  const ndv = new DataView(nonce12.buffer, nonce12.byteOffset, 12);
  const initial = new Uint32Array([
    0x61707865, 0x3320646e, 0x79622d32, 0x6b206574,
    kdv.getUint32(0, true), kdv.getUint32(4, true), kdv.getUint32(8, true), kdv.getUint32(12, true),
    kdv.getUint32(16, true), kdv.getUint32(20, true), kdv.getUint32(24, true), kdv.getUint32(28, true),
    counter >>> 0, ndv.getUint32(0, true), ndv.getUint32(4, true), ndv.getUint32(8, true),
  ]);
  const s = new Uint32Array(initial);
  for (let i = 0; i < 10; i++) {
    quarterRound(s, 0, 4, 8, 12);
    quarterRound(s, 1, 5, 9, 13);
    quarterRound(s, 2, 6, 10, 14);
    quarterRound(s, 3, 7, 11, 15);
    quarterRound(s, 0, 5, 10, 15);
    quarterRound(s, 1, 6, 11, 12);
    quarterRound(s, 2, 7, 8, 13);
    quarterRound(s, 3, 4, 9, 14);
  }
  const out = new Uint8Array(64);
  const odv = new DataView(out.buffer);
  for (let i = 0; i < 16; i++) {
    odv.setUint32(i * 4, (s[i] + initial[i]) >>> 0, true);
  }
  return out;
}

export function chacha20Xor(key32, nonce12, input, startCounter = 1) {
  const out = new Uint8Array(input.length);
  for (let off = 0, ctr = startCounter; off < input.length; off += 64, ctr++) {
    const stream = chacha20Block(key32, ctr, nonce12);
    const end = Math.min(64, input.length - off);
    for (let i = 0; i < end; i++) {
      out[off + i] = input[off + i] ^ stream[i];
    }
  }
  return out;
}

const ENC_DOMAIN = textEncoder.encode('goban-e2ee-enc-v1');
const MAC_DOMAIN = textEncoder.encode('goban-e2ee-mac-v1');
const MAC_TAG_PREFIX = textEncoder.encode('goban-chacha-v1');

function deriveChachaSubkeys(keyBytes) {
  return {
    encKey: sha256(concatBytes(keyBytes, ENC_DOMAIN)),
    macKey: sha256(concatBytes(keyBytes, MAC_DOMAIN)),
  };
}

function normalizeAesKeyBytes(keyBytes) {
  if (keyBytes.length === 16 || keyBytes.length === 32) return keyBytes;
  return sha256(keyBytes);
}

const cryptoKeyCache = new WeakMap();

async function getAesCryptoKey(keyBytes) {
  const cached = cryptoKeyCache.get(keyBytes);
  if (cached) return cached;
  const raw = normalizeAesKeyBytes(keyBytes);
  const key = await globalThis.crypto.subtle.importKey(
    'raw',
    raw,
    { name: 'AES-GCM' },
    false,
    ['encrypt', 'decrypt']
  );
  cryptoKeyCache.set(keyBytes, key);
  return key;
}

export async function encryptPayload(payloadObj, keyBytes, { forceFallback = false } = {}) {
  const plaintext = textEncoder.encode(JSON.stringify(payloadObj));
  const iv = randomBytes(12);

  if (!forceFallback && hasSubtleCrypto()) {
    const aesKey = await getAesCryptoKey(keyBytes);
    const ctBuf = await globalThis.crypto.subtle.encrypt(
      { name: 'AES-GCM', iv },
      aesKey,
      plaintext
    );
    return {
      v: 'gcm',
      iv: bytesToBase64Url(iv),
      ct: bytesToBase64Url(new Uint8Array(ctBuf)),
    };
  }

  const { encKey, macKey } = deriveChachaSubkeys(keyBytes);
  const ct = chacha20Xor(encKey, iv, plaintext, 1);
  const mac = hmacSha256(macKey, concatBytes(MAC_TAG_PREFIX, iv, ct));
  return {
    v: 'chacha',
    iv: bytesToBase64Url(iv),
    ct: bytesToBase64Url(ct),
    mac: bytesToBase64Url(mac),
  };
}

export async function decryptPayload(envelope, keyBytes) {
  if (!envelope || typeof envelope !== 'object' || !envelope.iv || !envelope.ct) {
    throw new Error('Malformed encrypted envelope');
  }
  const iv = base64UrlToBytes(envelope.iv);
  const ct = base64UrlToBytes(envelope.ct);

  if (envelope.v === 'gcm') {
    if (!hasSubtleCrypto()) {
      throw new Error('Web Crypto unavailable on this origin for AES-GCM payload');
    }
    const aesKey = await getAesCryptoKey(keyBytes);
    const ptBuf = await globalThis.crypto.subtle.decrypt(
      { name: 'AES-GCM', iv },
      aesKey,
      ct
    );
    return JSON.parse(textDecoder.decode(new Uint8Array(ptBuf)));
  }

  if (envelope.v === 'chacha') {
    if (!envelope.mac) throw new Error('Missing MAC tag');
    const providedMac = base64UrlToBytes(envelope.mac);
    const { encKey, macKey } = deriveChachaSubkeys(keyBytes);
    const expectedMac = hmacSha256(macKey, concatBytes(MAC_TAG_PREFIX, iv, ct));
    if (!constantTimeEqual(providedMac, expectedMac)) {
      throw new Error('Authentication tag mismatch');
    }
    const pt = chacha20Xor(encKey, iv, ct, 1);
    return JSON.parse(textDecoder.decode(pt));
  }

  throw new Error(`Unsupported cipher version: ${envelope.v}`);
}

// --- Pure-JS Minimal MQTT 3.1.1 Wire Codec ---

function encodeRemainingLength(length) {
  const bytes = [];
  let x = length >>> 0;
  do {
    let encoded = x % 128;
    x = Math.floor(x / 128);
    if (x > 0) encoded |= 0x80;
    bytes.push(encoded);
  } while (x > 0);
  return bytes;
}

function encodeMqttString(str) {
  const bytes = textEncoder.encode(String(str));
  const out = new Uint8Array(2 + bytes.length);
  out[0] = (bytes.length >>> 8) & 0xff;
  out[1] = bytes.length & 0xff;
  out.set(bytes, 2);
  return out;
}

function decodeMqttString(buf, offset) {
  if (offset + 2 > buf.length) return null;
  const len = (buf[offset] << 8) | buf[offset + 1];
  if (offset + 2 + len > buf.length) return null;
  return {
    value: textDecoder.decode(buf.subarray(offset + 2, offset + 2 + len)),
    nextOffset: offset + 2 + len,
  };
}

function frameMqttPacket(firstByte, body) {
  const remLen = encodeRemainingLength(body.length);
  const out = new Uint8Array(1 + remLen.length + body.length);
  out[0] = firstByte;
  out.set(remLen, 1);
  out.set(body, 1 + remLen.length);
  return out;
}

export function mqttEncodeConnect({ clientId, keepAliveSec = MQTT_KEEPALIVE_SEC, cleanSession = true } = {}) {
  const flags = cleanSession ? 0x02 : 0x00;
  const varHeader = new Uint8Array([
    0x00, 0x04, 0x4d, 0x51, 0x54, 0x54, // "MQTT"
    0x04, // Protocol level 4 (MQTT 3.1.1)
    flags,
    (keepAliveSec >>> 8) & 0xff,
    keepAliveSec & 0xff,
  ]);
  const payload = encodeMqttString(clientId || `goban-${bytesToHex(randomBytes(6))}`);
  return frameMqttPacket(0x10, concatBytes(varHeader, payload));
}

export function mqttEncodeSubscribe({ packetId = 1, topic, qos = 0 } = {}) {
  const varHeader = new Uint8Array([(packetId >>> 8) & 0xff, packetId & 0xff]);
  const topicBytes = encodeMqttString(topic);
  const payload = concatBytes(topicBytes, new Uint8Array([qos & 0x03]));
  return frameMqttPacket(0x82, concatBytes(varHeader, payload));
}

export function mqttEncodePublish({ topic, payload, qos = 0, retain = false, packetId = 1 } = {}) {
  const safeQos = qos & 0x03;
  const firstByte = 0x30 | (safeQos << 1) | (retain ? 1 : 0);
  const topicBytes = encodeMqttString(topic);
  const payloadBytes = payload instanceof Uint8Array
    ? payload
    : textEncoder.encode(typeof payload === 'string' ? payload : JSON.stringify(payload));
  const idBytes = safeQos > 0
    ? new Uint8Array([(packetId >>> 8) & 0xff, packetId & 0xff])
    : new Uint8Array(0);
  return frameMqttPacket(firstByte, concatBytes(topicBytes, idBytes, payloadBytes));
}

export function mqttEncodePuback(packetId) {
  return new Uint8Array([0x40, 0x02, (packetId >>> 8) & 0xff, packetId & 0xff]);
}

export function mqttEncodePingreq() {
  return new Uint8Array([0xc0, 0x00]);
}

export function mqttEncodeDisconnect() {
  return new Uint8Array([0xe0, 0x00]);
}

export function mqttDecodePackets(input) {
  const buf = input instanceof Uint8Array ? input : new Uint8Array(input);
  const packets = [];
  let offset = 0;

  while (offset < buf.length) {
    if (offset + 2 > buf.length) break;
    const firstByte = buf[offset];
    const type = firstByte >>> 4;
    const flags = firstByte & 0x0f;

    let multiplier = 1;
    let remainingLength = 0;
    let lenBytes = 0;
    let complete = false;
    while (offset + 1 + lenBytes < buf.length) {
      const encoded = buf[offset + 1 + lenBytes];
      remainingLength += (encoded & 0x7f) * multiplier;
      lenBytes++;
      if ((encoded & 0x80) === 0) {
        complete = true;
        break;
      }
      if (lenBytes >= 4) {
        throw new Error('Malformed MQTT remaining length');
      }
      multiplier *= 128;
    }
    if (!complete) break;

    const bodyStart = offset + 1 + lenBytes;
    const bodyEnd = bodyStart + remainingLength;
    if (bodyEnd > buf.length) break;

    const body = buf.subarray(bodyStart, bodyEnd);
    offset = bodyEnd;

    if (type === 1) {
      // CONNECT
      const proto = decodeMqttString(body, 0);
      if (!proto || proto.nextOffset + 4 > body.length) continue;
      const protocolLevel = body[proto.nextOffset];
      const connectFlags = body[proto.nextOffset + 1];
      const keepAlive = (body[proto.nextOffset + 2] << 8) | body[proto.nextOffset + 3];
      const cid = decodeMqttString(body, proto.nextOffset + 4);
      packets.push({ type: 'CONNECT', protocolName: proto.value, protocolLevel, connectFlags, keepAlive, clientId: cid?.value || '' });
    } else if (type === 2) {
      packets.push({
        type: 'CONNACK',
        sessionPresent: (body[0] & 0x01) === 1,
        returnCode: body[1] ?? 0,
      });
    } else if (type === 3) {
      const dup = (flags & 0x08) !== 0;
      const qos = (flags >>> 1) & 0x03;
      const retain = (flags & 0x01) !== 0;
      const topicInfo = decodeMqttString(body, 0);
      if (!topicInfo) continue;
      let cursor = topicInfo.nextOffset;
      let packetId = null;
      if (qos > 0) {
        if (cursor + 2 > body.length) continue;
        packetId = (body[cursor] << 8) | body[cursor + 1];
        cursor += 2;
      }
      const payload = body.subarray(cursor);
      packets.push({ type: 'PUBLISH', dup, qos, retain, topic: topicInfo.value, packetId, payload });
    } else if (type === 4) {
      packets.push({ type: 'PUBACK', packetId: (body[0] << 8) | body[1] });
    } else if (type === 8) {
      const packetId = (body[0] << 8) | body[1];
      const topics = [];
      let cursor = 2;
      while (cursor < body.length) {
        const t = decodeMqttString(body, cursor);
        if (!t || t.nextOffset >= body.length) break;
        topics.push({ topic: t.value, qos: body[t.nextOffset] });
        cursor = t.nextOffset + 1;
      }
      packets.push({ type: 'SUBSCRIBE', packetId, topics });
    } else if (type === 9) {
      const packetId = (body[0] << 8) | body[1];
      packets.push({ type: 'SUBACK', packetId, codes: Array.from(body.subarray(2)) });
    } else if (type === 12) {
      packets.push({ type: 'PINGREQ' });
    } else if (type === 13) {
      packets.push({ type: 'PINGRESP' });
    } else if (type === 14) {
      packets.push({ type: 'DISCONNECT' });
    }
  }

  return {
    packets,
    remaining: offset < buf.length ? buf.subarray(offset) : new Uint8Array(0),
  };
}

// --- Room ID, Share Code & Invite URL Helpers ---

const PIN_ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';

export function deriveSofaPin(key) {
  const digest = sha256(`goban-sofa-pin-v1:${String(key || '').trim()}`);
  let pin = '';
  for (let i = 0; i < 4; i++) {
    pin += PIN_ALPHABET[digest[i] & 31];
  }
  return pin;
}

export function parseShareInput(input) {
  const cleaned = String(input || '')
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9-]/g, '');
  if (!cleaned) return { roomId: '', pin: null, shareCode: '' };
  const compact = cleaned.replace(/-/g, '');
  if (/^[A-Z]{4}\d{4}[2-9A-HJ-NP-Z]{4}$/.test(compact)) {
    const roomId = `${compact.slice(0, 4)}-${compact.slice(4, 8)}`;
    const pin = compact.slice(8, 12);
    return { roomId, pin, shareCode: `${roomId}-${pin}` };
  }
  if (/^[A-Z]{4}\d{4}$/.test(compact)) {
    const roomId = `${compact.slice(0, 4)}-${compact.slice(4, 8)}`;
    return { roomId, pin: null, shareCode: roomId };
  }
  return { roomId: cleaned, pin: null, shareCode: '' };
}

export function normalizeRoomId(input) {
  return parseShareInput(input).roomId;
}

export function formatShareCode(roomId, key = null) {
  const parsed = parseShareInput(roomId);
  if (!parsed.roomId) return 'KAYA-0000';
  if (parsed.pin && !key) return parsed.shareCode;
  let baseCode;
  if (/^[A-Z]{4}-\d{4}$/.test(parsed.roomId)) {
    baseCode = parsed.roomId;
  } else {
    const digest = sha256(parsed.roomId);
    const word = SHARE_WORDS[digest[0] % SHARE_WORDS.length];
    const digits = (((digest[1] << 8) | digest[2]) % 9000) + 1000;
    baseCode = `${word}-${digits}`;
  }
  if (key && String(key).trim()) {
    return `${baseCode}-${deriveSofaPin(key)}`;
  }
  return baseCode;
}

function generateShareRoomId() {
  const r = randomBytes(3);
  const word = SHARE_WORDS[r[0] % SHARE_WORDS.length];
  const digits = (((r[1] << 8) | r[2]) % 9000) + 1000;
  return `${word}-${digits}`;
}

function generateRoomKey() {
  return bytesToBase64Url(randomBytes(16)); // 128-bit key -> compact 22-char base64url
}

function deriveSofaKeyBytes(roomId, pin) {
  return sha256(`goban-sofa-key-v1:${normalizeRoomId(roomId)}:${String(pin).trim().toUpperCase()}`).subarray(0, 16);
}

function deriveCodeKeyBytes(roomId) {
  return sha256(`goban-code-key-v1:${normalizeRoomId(roomId)}`).subarray(0, 16);
}

function roomTopicFor(roomId) {
  const hash = bytesToHex(sha256(`goban-topic-v1:${normalizeRoomId(roomId)}`)).slice(0, 24);
  return `goban-v1/${hash}`;
}

export function parseInviteFromLocation(loc = globalThis.location) {
  if (!loc) return null;
  const searchStr = typeof loc.search === 'string' ? loc.search.replace(/^\?/, '') : '';
  const hashStr = typeof loc.hash === 'string' ? loc.hash.replace(/^#/, '') : '';

  const searchParams = new URLSearchParams(searchStr);
  const hashParams = new URLSearchParams(hashStr);

  const rawRoom = hashParams.get('room') || searchParams.get('room') || '';
  const parsed = parseShareInput(rawRoom);
  if (!parsed.roomId) return null;

  const key = (hashParams.get('k') || '').trim() || null;
  return {
    roomId: parsed.roomId,
    key,
    shareCode: key ? formatShareCode(parsed.roomId, key) : (parsed.shareCode || formatShareCode(parsed.roomId)),
  };
}

export function buildInviteUrl({ roomId, key, baseUrl } = {}) {
  const normRoom = normalizeRoomId(roomId);
  const fallbackBase = globalThis.location?.href || 'http://127.0.0.1:8787/';
  const rawBase = String(baseUrl || fallbackBase).split('#')[0].split('?')[0];
  const hash = new URLSearchParams();
  hash.set('room', normRoom);
  if (key) hash.set('k', String(key));
  return `${rawBase}#${hash.toString()}`;
}

function isStaticHostingLocation(loc) {
  if (!loc || !loc.hostname) return true;
  if (loc.protocol !== 'http:' && loc.protocol !== 'https:') return true;
  return STATIC_HOST_RE.test(loc.hostname);
}

function defaultLocalWsUrl(roomId, loc = globalThis.location) {
  if (!loc || isStaticHostingLocation(loc)) return null;
  const proto = loc.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${proto}//${loc.host}/ws?room=${encodeURIComponent(normalizeRoomId(roomId))}`;
}

function buildCustomWsUrl(wsUrlOpt, roomId) {
  if (!wsUrlOpt) return null;
  const sep = wsUrlOpt.includes('?') ? '&' : '?';
  return `${wsUrlOpt}${sep}room=${encodeURIComponent(normalizeRoomId(roomId))}`;
}

// --- RoomSync ---

const INTERNAL_TYPES = new Set(['hello', 'welcome', 'ping', 'pong', 'leave']);

function closeSocketQuietly(ws, onError) {
  if (!ws || ws.readyState === 3) return;
  try {
    ws.close();
  } catch (err) {
    if (onError) onError(err);
  }
}

function sendSocketSafely(ws, data, onError) {
  if (!ws || ws.readyState !== 1) return false;
  try {
    ws.send(data);
    return true;
  } catch (err) {
    if (onError) onError(err);
    return false;
  }
}

export class RoomSync {
  constructor(options = {}) {
    this._options = {
      brokerUrls: options.brokerUrls || DEFAULT_WSS_BROKERS,
      wsUrl: options.wsUrl || null,
      disableLocalWs: Boolean(options.disableLocalWs),
      disableRelay: Boolean(options.disableRelay),
      disableBroadcast: Boolean(options.disableBroadcast),
      forceChacha: Boolean(options.forceChacha),
      WebSocketImpl: options.WebSocketImpl || globalThis.WebSocket || null,
      BroadcastChannelImpl: options.BroadcastChannelImpl || globalThis.BroadcastChannel || null,
    };

    this.clientId = `p-${bytesToHex(randomBytes(6))}`;
    this.roomId = null;
    this.shareCode = null;
    this.key = null;
    this.transport = 'none';
    this.state = 'idle';
    this.peerOnline = false;
    this.peerId = null;
    this.latencyMs = null;

    this._keyBytes = null;
    this._sofaPin = null;
    this._sofaKeyBytes = null;
    this._codeKeyBytes = null;
    this._peerKeyMode = 'primary'; // 'primary' | 'sofa' | 'code'
    this._peerNeedsChacha = this._options.forceChacha;
    this._isHost = false;
    this._closed = false;

    this._listeners = new Map();
    this._seenMsgIds = new Set();
    this._seenQueue = [];
    this._seq = 0;
    this._stateVersion = 0;
    this._lastSnapshot = null;
    this._lastMoveNumber = 0;
    this._lastMeta = {};

    this._ws = null;
    this._mqttWs = null;
    this._mqttBuf = new Uint8Array(0);
    this._mqttPacketId = 1;
    this._mqttBrokerIdx = 0;
    this._mqttPingTimer = null;
    this._bc = null;

    this._heartbeatTimer = null;
    this._reconnectTimer = null;
    this._reconnectAttempts = 0;
    this._lastPeerSeen = 0;
    this._lastHoverSent = 0;
    this._pendingHoverTimer = null;
    this._pendingHoverPayload = null;
    this._activeLocalWsFailed = false;
    this._roomTopic = null;

    this._onVisibility = () => {
      if (globalThis.document?.visibilityState === 'visible') {
        this._handleWake();
      }
    };
    this._onOnline = () => this._handleWake();
  }

  on(event, handler) {
    if (typeof handler !== 'function') return this;
    let set = this._listeners.get(event);
    if (!set) {
      set = new Set();
      this._listeners.set(event, set);
    }
    set.add(handler);
    return this;
  }

  off(event, handler) {
    const set = this._listeners.get(event);
    if (set) set.delete(handler);
    return this;
  }

  _emit(event, payload) {
    const set = this._listeners.get(event);
    if (!set) return;
    for (const fn of set) {
      try {
        fn(payload);
      } catch {
        // Keep transport alive if a UI handler throws
      }
    }
  }

  _setStatus(patch = {}) {
    if (patch.state !== undefined) this.state = patch.state;
    if (patch.transport !== undefined) this.transport = patch.transport;
    if (patch.peerOnline !== undefined) this.peerOnline = patch.peerOnline;
    if (patch.latencyMs !== undefined) this.latencyMs = patch.latencyMs;
    this._emit('status', {
      state: this.state,
      transport: this.transport,
      peerOnline: this.peerOnline,
      latencyMs: this.latencyMs,
    });
  }

  async createRoom({ size = 9, komi = 6.5, handicap = 0, hostColor = 1, baseUrl } = {}) {
    this._resetSessionState();
    this._closed = false;
    this._isHost = true;
    this.roomId = generateShareRoomId();
    this.key = generateRoomKey();
    this._sofaPin = deriveSofaPin(this.key);
    this.shareCode = `${this.roomId}-${this._sofaPin}`;
    this._keyBytes = base64UrlToBytes(this.key);
    this._sofaKeyBytes = deriveSofaKeyBytes(this.roomId, this._sofaPin);
    this._codeKeyBytes = deriveCodeKeyBytes(this.roomId);
    this._peerKeyMode = 'primary';
    this._roomTopic = roomTopicFor(this.roomId);
    this._lastMeta = { size, komi, handicap, hostColor };

    const inviteUrl = buildInviteUrl({ roomId: this.roomId, key: this.key, baseUrl });
    this._bindLifecycleListeners();
    this._openBroadcastChannel();
    await this._connectBestTransport();

    await this._sendInternal('hello', { role: 'host', meta: this._lastMeta });
    this._startHeartbeat();
    this._setStatus({ state: this.peerOnline ? 'connected' : 'waiting' });

    return {
      roomId: this.roomId,
      shareCode: this.shareCode,
      key: this.key,
      inviteUrl,
      transport: this.transport,
    };
  }

  async joinRoom({ roomId, key, shareCode } = {}) {
    this._resetSessionState();
    this._closed = false;
    this._isHost = false;
    const parsedShare = parseShareInput(shareCode);
    const parsedRoom = parseShareInput(roomId);
    const norm = parsedRoom.roomId || parsedShare.roomId;
    if (!norm) throw new Error('Room code is required');

    const pin = parsedShare.pin || parsedRoom.pin || null;
    this.roomId = norm;
    this._codeKeyBytes = deriveCodeKeyBytes(norm);

    if (key && String(key).trim()) {
      this.key = String(key).trim();
      this._keyBytes = base64UrlToBytes(this.key);
      this._sofaPin = deriveSofaPin(this.key);
      this._sofaKeyBytes = deriveSofaKeyBytes(norm, this._sofaPin);
      this.shareCode = formatShareCode(norm, this.key);
      this._peerKeyMode = 'primary';
    } else if (pin) {
      this._sofaPin = pin;
      this._sofaKeyBytes = deriveSofaKeyBytes(norm, pin);
      this._keyBytes = this._sofaKeyBytes;
      this.key = bytesToBase64Url(this._sofaKeyBytes);
      this.shareCode = `${formatShareCode(norm)}-${pin}`;
      this._peerKeyMode = 'sofa';
    } else {
      this._sofaPin = null;
      this._sofaKeyBytes = null;
      this.key = bytesToBase64Url(this._codeKeyBytes);
      this._keyBytes = this._codeKeyBytes;
      this.shareCode = formatShareCode(norm);
      this._peerKeyMode = 'code';
    }
    this._roomTopic = roomTopicFor(this.roomId);

    this._bindLifecycleListeners();
    this._openBroadcastChannel();
    await this._connectBestTransport();

    await this._sendInternal('hello', { role: 'guest' });
    this._startHeartbeat();
    this._setStatus({ state: this.peerOnline ? 'connected' : 'waiting' });

    return {
      roomId: this.roomId,
      shareCode: this.shareCode,
      key: this.key,
      transport: this.transport,
    };
  }

  _bindLifecycleListeners() {
    if (typeof globalThis.addEventListener === 'function') {
      globalThis.addEventListener('online', this._onOnline);
    }
    if (globalThis.document && typeof globalThis.document.addEventListener === 'function') {
      globalThis.document.addEventListener('visibilitychange', this._onVisibility);
    }
  }

  _unbindLifecycleListeners() {
    if (typeof globalThis.removeEventListener === 'function') {
      globalThis.removeEventListener('online', this._onOnline);
    }
    if (globalThis.document && typeof globalThis.document.removeEventListener === 'function') {
      globalThis.document.removeEventListener('visibilitychange', this._onVisibility);
    }
  }

  _openBroadcastChannel() {
    if (this._options.disableBroadcast || !this._options.BroadcastChannelImpl) return;
    try {
      this._bc = new this._options.BroadcastChannelImpl(`goban-bc-${this._roomTopic}`);
      this._bc.onmessage = (evt) => {
        if (evt?.data) this._handleWireEnvelope(evt.data, 'broadcast');
      };
    } catch {
      this._bc = null;
    }
  }

  async _connectBestTransport() {
    this._setStatus({ state: 'connecting' });
    const WS = this._options.WebSocketImpl;

    // Transport 1: local-ws (same-origin server.mjs or explicit wsUrl)
    const wsUrl = !this._options.disableLocalWs && WS
      ? (this._options.wsUrl ? buildCustomWsUrl(this._options.wsUrl, this.roomId) : defaultLocalWsUrl(this.roomId))
      : null;

    if (wsUrl && !this._activeLocalWsFailed) {
      const ok = await this._connectLocalWs(wsUrl);
      if (ok) {
        this._reconnectAttempts = 0;
        this._setStatus({ transport: 'local-ws', state: this.peerOnline ? 'connected' : 'waiting' });
        return;
      }
      this._activeLocalWsFailed = true;
    }

    // Transport 2: wss-relay (MQTT 3.1.1 over WebSocket)
    if (!this._options.disableRelay && WS && this._options.brokerUrls.length > 0) {
      const ok = await this._connectMqttRelay();
      if (ok) {
        this._reconnectAttempts = 0;
        this._setStatus({ transport: 'wss-relay', state: this.peerOnline ? 'connected' : 'waiting' });
        return;
      }
    }

    // Transport 3: BroadcastChannel fallback (same device tabs)
    if (this._bc) {
      this._setStatus({ transport: 'broadcast', state: this.peerOnline ? 'connected' : 'waiting' });
      return;
    }

    const offline = globalThis.navigator && globalThis.navigator.onLine === false;
    this._setStatus({ transport: 'none', state: offline ? 'offline' : 'reconnecting' });
    this._scheduleReconnect();
  }

  _connectLocalWs(url) {
    return new Promise((resolve) => {
      const WS = this._options.WebSocketImpl;
      let settled = false;
      let ws;
      const done = (ok) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(ok);
      };
      const timer = setTimeout(() => {
        closeSocketQuietly(ws, (err) => { this._lastError = err?.message || 'ws_close_error'; });
        done(false);
      }, LOCAL_WS_CONNECT_TIMEOUT_MS);

      try {
        ws = new WS(url);
      } catch (err) {
        this._lastError = err?.message || 'ws_init_error';
        done(false);
        return;
      }

      ws.onopen = () => {
        if (this._closed) {
          closeSocketQuietly(ws, (err) => { this._lastError = err?.message || 'ws_close_error'; });
          done(false);
          return;
        }
        this._ws = ws;
        done(true);
      };
      ws.onmessage = (evt) => {
        this._handleWireEnvelope(evt.data, 'local-ws');
      };
      ws.onerror = () => {
        if (!settled) done(false);
      };
      ws.onclose = () => {
        if (this._ws === ws) this._ws = null;
        if (!settled) {
          done(false);
          return;
        }
        if (!this._closed) {
          this._setStatus({ state: 'reconnecting' });
          this._scheduleReconnect();
        }
      };
    });
  }

  _connectMqttRelay() {
    return new Promise(async (resolve) => {
      const brokers = this._options.brokerUrls;
      for (let attempt = 0; attempt < brokers.length; attempt++) {
        if (this._closed) {
          resolve(false);
          return;
        }
        const idx = (this._mqttBrokerIdx + attempt) % brokers.length;
        const ok = await this._trySingleMqttBroker(brokers[idx]);
        if (ok) {
          this._mqttBrokerIdx = idx;
          resolve(true);
          return;
        }
      }
      resolve(false);
    });
  }

  _trySingleMqttBroker(brokerUrl) {
    return new Promise((resolve) => {
      const WS = this._options.WebSocketImpl;
      let settled = false;
      let ws;
      this._mqttBuf = new Uint8Array(0);

      const done = (ok) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(ok);
      };

      const timer = setTimeout(() => {
        closeSocketQuietly(ws, (err) => { this._lastError = err?.message || 'mqtt_close_error'; });
        done(false);
      }, MQTT_CONNECT_TIMEOUT_MS);

      try {
        ws = new WS(brokerUrl, 'mqtt');
        ws.binaryType = 'arraybuffer';
      } catch (err) {
        this._lastError = err?.message || 'mqtt_init_error';
        done(false);
        return;
      }

      ws.onopen = () => {
        if (this._closed) {
          closeSocketQuietly(ws, (err) => { this._lastError = err?.message || 'mqtt_close_error'; });
          done(false);
          return;
        }
        const mqttClientId = `goban_${this.clientId}_${Date.now().toString(36).slice(-4)}`;
        ws.send(mqttEncodeConnect({ clientId: mqttClientId, keepAliveSec: MQTT_KEEPALIVE_SEC }));
      };

      ws.onmessage = (evt) => {
        const chunk = evt.data instanceof ArrayBuffer
          ? new Uint8Array(evt.data)
          : (evt.data instanceof Uint8Array ? evt.data : null);
        if (!chunk) return;
        this._mqttBuf = concatBytes(this._mqttBuf, chunk);
        let decoded;
        try {
          decoded = mqttDecodePackets(this._mqttBuf);
        } catch (err) {
          this._lastError = err?.message || 'mqtt_decode_error';
          closeSocketQuietly(ws, (closeErr) => { this._lastError = closeErr?.message || 'mqtt_close_error'; });
          done(false);
          return;
        }
        this._mqttBuf = decoded.remaining;

        for (const pkt of decoded.packets) {
          if (pkt.type === 'CONNACK') {
            if (pkt.returnCode !== 0) {
              closeSocketQuietly(ws, (closeErr) => { this._lastError = closeErr?.message || 'mqtt_close_error'; });
              done(false);
              return;
            }
            this._mqttWs = ws;
            const subId = this._nextMqttPacketId();
            ws.send(mqttEncodeSubscribe({ packetId: subId, topic: this._roomTopic, qos: 0 }));
            this._startMqttPing();
            done(true);
          } else if (pkt.type === 'PUBLISH') {
            if (pkt.qos === 1 && pkt.packetId !== null) {
              sendSocketSafely(ws, mqttEncodePuback(pkt.packetId), (err) => { this._lastError = err?.message || 'mqtt_puback_error'; });
            }
            const text = textDecoder.decode(pkt.payload);
            this._handleWireEnvelope(text, 'wss-relay');
          } else if (pkt.type === 'PINGREQ') {
            sendSocketSafely(ws, new Uint8Array([0xd0, 0x00]), (err) => { this._lastError = err?.message || 'mqtt_pingresp_error'; });
          }
        }
      };

      ws.onerror = () => {
        if (!settled) done(false);
      };

      ws.onclose = () => {
        if (this._mqttWs === ws) {
          this._mqttWs = null;
          this._stopMqttPing();
        }
        if (!settled) {
          done(false);
          return;
        }
        if (!this._closed) {
          this._mqttBrokerIdx = (this._mqttBrokerIdx + 1) % Math.max(1, this._options.brokerUrls.length);
          this._setStatus({ state: 'reconnecting' });
          this._scheduleReconnect();
        }
      };
    });
  }

  _nextMqttPacketId() {
    this._mqttPacketId = (this._mqttPacketId % 65535) + 1;
    return this._mqttPacketId;
  }

  _startMqttPing() {
    this._stopMqttPing();
    this._mqttPingTimer = setInterval(() => {
      sendSocketSafely(this._mqttWs, mqttEncodePingreq(), (err) => {
        this._lastError = err?.message || 'mqtt_ping_error';
      });
    }, MQTT_PING_INTERVAL_MS);
  }

  _stopMqttPing() {
    if (this._mqttPingTimer) {
      clearInterval(this._mqttPingTimer);
      this._mqttPingTimer = null;
    }
  }

  _scheduleReconnect() {
    if (this._closed || this._reconnectTimer) return;
    if (globalThis.navigator && globalThis.navigator.onLine === false) {
      this._setStatus({ state: 'offline' });
      return;
    }
    const delay = Math.min(12000, 900 * Math.pow(1.6, this._reconnectAttempts++));
    this._reconnectTimer = setTimeout(async () => {
      this._reconnectTimer = null;
      if (this._closed) return;
      if (this._ws?.readyState === 1 || this._mqttWs?.readyState === 1) return;
      // After 2 failed local-ws tries allow trying local-ws again once in a while
      if (this._reconnectAttempts % 3 === 0) this._activeLocalWsFailed = false;
      await this._connectBestTransport();
      if (this._ws?.readyState === 1 || this._mqttWs?.readyState === 1) {
        await this._sendInternal('hello', { reconnect: true, moveNumber: this._lastMoveNumber });
        if (this._lastSnapshot) {
          await this.sendStateSync(this._lastSnapshot, { ...this._lastMeta, moveNumber: this._lastMoveNumber });
        }
      }
    }, delay);
  }

  _handleWake() {
    if (this._closed || !this.roomId) return;
    const connected = this._ws?.readyState === 1 || this._mqttWs?.readyState === 1;
    if (connected) {
      this._sendInternal('ping', { ts: Date.now() }).catch(() => {});
    } else {
      if (this._reconnectTimer) {
        clearTimeout(this._reconnectTimer);
        this._reconnectTimer = null;
      }
      this._reconnectAttempts = 0;
      this._activeLocalWsFailed = false;
      this._connectBestTransport()
        .then(() => this._sendInternal('hello', { wake: true, moveNumber: this._lastMoveNumber }))
        .catch(() => {});
    }
  }

  _startHeartbeat() {
    this._stopHeartbeat();
    this._heartbeatTimer = setInterval(() => {
      if (this._closed) return;
      this._sendInternal('ping', { ts: Date.now() }).catch(() => {});
      if (this.peerOnline && Date.now() - this._lastPeerSeen > PEER_TIMEOUT_MS) {
        const lostPeer = this.peerId;
        this.peerOnline = false;
        this.peerId = null;
        this._emit('peer-left', { peerId: lostPeer });
        this._setStatus({ state: this.transport === 'none' ? 'reconnecting' : 'waiting', peerOnline: false });
      }
    }, HEARTBEAT_MS);
  }

  _stopHeartbeat() {
    if (this._heartbeatTimer) {
      clearInterval(this._heartbeatTimer);
      this._heartbeatTimer = null;
    }
  }

  _rememberMsgId(id) {
    if (!id) return true;
    if (this._seenMsgIds.has(id)) return false;
    this._seenMsgIds.add(id);
    this._seenQueue.push(id);
    if (this._seenQueue.length > MAX_SEEN_IDS) {
      const oldest = this._seenQueue.shift();
      this._seenMsgIds.delete(oldest);
    }
    return true;
  }

  async _sendEnvelope(type, payload = {}, retainMeta = null) {
    if (this._closed || !this.roomId) return false;
    const msgId = `${this.clientId}-${++this._seq}-${Date.now().toString(36)}`;
    this._rememberMsgId(msgId);
    const ts = Date.now();

    const inner = {
      type,
      payload,
      from: this.clientId,
      ts,
      msgId,
      seq: this._seq,
    };

    const forceFallback = this._peerNeedsChacha || this._options.forceChacha || !hasSubtleCrypto();
    const keyBytes = this._peerKeyMode === 'sofa'
      ? this._sofaKeyBytes
      : (this._peerKeyMode === 'code' ? this._codeKeyBytes : this._keyBytes);
    const enc = await encryptPayload(inner, keyBytes, { forceFallback });

    const wireObj = {
      p: 1,
      from: this.clientId,
      cap: hasSubtleCrypto() && !this._options.forceChacha ? 'gcm' : 'chacha',
      enc,
    };
    if (this._peerKeyMode === 'sofa') wireObj.kd = 2;
    else if (this._peerKeyMode === 'code') wireObj.kd = 1;
    if (retainMeta) {
      wireObj.retain = retainMeta.retain;
      wireObj.sv = retainMeta.sv;
    }

    const serialized = JSON.stringify(wireObj);
    let sent = false;

    if (sendSocketSafely(this._ws, serialized, (err) => { this._lastError = err?.message || 'ws_send_error'; })) {
      sent = true;
    }
    if (this._mqttWs && this._mqttWs.readyState === 1) {
      const frame = mqttEncodePublish({
        topic: this._roomTopic,
        payload: serialized,
        qos: 0,
      });
      if (sendSocketSafely(this._mqttWs, frame, (err) => { this._lastError = err?.message || 'mqtt_send_error'; })) {
        sent = true;
      }
    }
    if (this._bc) {
      try {
        this._bc.postMessage(wireObj);
        sent = true;
      } catch (err) {
        this._lastError = err?.message || 'bc_send_error';
      }
    }
    return sent;
  }

  _sendInternal(type, payload) {
    return this._sendEnvelope(type, payload);
  }

  async _handleWireEnvelope(raw, via) {
    if (this._closed || !this.roomId) return;
    let wireObj;
    try {
      wireObj = typeof raw === 'string' ? JSON.parse(raw) : raw;
    } catch {
      return;
    }
    if (!wireObj || wireObj.p !== 1 || !wireObj.enc) return;
    if (wireObj.from === this.clientId) return;

    const peerClaimsChacha = wireObj.cap === 'chacha';
    const allowSofaPinFallback = wireObj.kd === 2 && Boolean(this._sofaKeyBytes);
    const allowBareCodeFallback =
      wireObj.kd === 1 && (via === 'local-ws' || via === 'broadcast' || this._peerKeyMode === 'code');

    let inner;
    try {
      const primaryKey = allowSofaPinFallback && this._peerKeyMode === 'sofa'
        ? this._sofaKeyBytes
        : (allowBareCodeFallback && this._peerKeyMode === 'code' ? this._codeKeyBytes : this._keyBytes);
      inner = await decryptPayload(wireObj.enc, primaryKey);
    } catch {
      if (allowSofaPinFallback && this._peerKeyMode !== 'sofa') {
        try {
          inner = await decryptPayload(wireObj.enc, this._sofaKeyBytes);
          this._peerKeyMode = 'sofa';
        } catch {
          return;
        }
      } else if (allowBareCodeFallback && this._peerKeyMode !== 'code' && this._codeKeyBytes) {
        try {
          inner = await decryptPayload(wireObj.enc, this._codeKeyBytes);
          this._peerKeyMode = 'code';
        } catch {
          return;
        }
      } else {
        return;
      }
    }

    if (!inner || typeof inner !== 'object' || !inner.type) return;
    if (inner.from === this.clientId) return;
    if (!this._rememberMsgId(inner.msgId)) return;

    const incomingWireSv = Number(wireObj.sv);
    if (Number.isFinite(incomingWireSv) && incomingWireSv > this._stateVersion) {
      this._stateVersion = incomingWireSv;
    }

    if (peerClaimsChacha && !this._peerNeedsChacha) {
      this._peerNeedsChacha = true;
    }

    this._lastPeerSeen = Date.now();
    const wasOnline = this.peerOnline;
    const prevPeerId = this.peerId;
    this.peerOnline = true;
    this.peerId = inner.from;

    if (inner.type === 'leave') {
      this.peerOnline = false;
      this.peerId = null;
      this._emit('peer-left', { peerId: inner.from });
      this._setStatus({ state: 'waiting', peerOnline: false });
      return;
    }

    if (!wasOnline || prevPeerId !== inner.from) {
      this._emit('peer-joined', { peerId: inner.from });
      this._setStatus({ state: 'connected', peerOnline: true });
      // Auto-reconcile if we hold game state
      if (this._lastSnapshot && (this._isHost || this._lastMoveNumber > 0)) {
        this.sendStateSync(this._lastSnapshot, {
          ...this._lastMeta,
          moveNumber: this._lastMoveNumber,
        }).catch(() => {});
      }
    }

    if (inner.type === 'ping') {
      this._sendInternal('pong', { echoTs: inner.payload?.ts ?? Date.now() }).catch(() => {});
      return;
    }
    if (inner.type === 'pong') {
      const echoTs = Number(inner.payload?.echoTs);
      if (Number.isFinite(echoTs)) {
        this.latencyMs = Math.max(0, Date.now() - echoTs);
        this._setStatus({ latencyMs: this.latencyMs, state: 'connected', peerOnline: true });
      }
      return;
    }
    if (inner.type === 'hello') {
      this._sendInternal('welcome', {
        role: this._isHost ? 'host' : 'guest',
        moveNumber: this._lastMoveNumber,
      }).catch(() => {});
      if (this._lastSnapshot) {
        const peerMove = Number(inner.payload?.moveNumber) || 0;
        if (this._isHost || this._lastMoveNumber > peerMove) {
          this.sendStateSync(this._lastSnapshot, {
            ...this._lastMeta,
            moveNumber: this._lastMoveNumber,
          }).catch(() => {});
        }
      }
      return;
    }
    if (inner.type === 'welcome') {
      const peerMove = Number(inner.payload?.moveNumber) || 0;
      if (this._lastSnapshot && this._lastMoveNumber > peerMove) {
        this.sendStateSync(this._lastSnapshot, {
          ...this._lastMeta,
          moveNumber: this._lastMoveNumber,
        }).catch(() => {});
      }
      return;
    }

    if (inner.type === 'sync_state') {
      const incomingMove = Number(inner.payload?.meta?.moveNumber ?? inner.payload?.serializedGame?.history?.length ?? 0);
      const incomingVer = Number(inner.payload?.meta?.stateVersion ?? 0);
      if (this._lastSnapshot && this._lastMoveNumber > incomingMove) {
        // Our copy is strictly ahead — send it back so neither phone drifts
        this.sendStateSync(this._lastSnapshot, {
          ...this._lastMeta,
          moveNumber: this._lastMoveNumber,
        }).catch(() => {});
        return;
      }
      if (inner.payload?.serializedGame) {
        this._lastSnapshot = inner.payload.serializedGame;
        this._lastMoveNumber = incomingMove;
        if (incomingVer > this._stateVersion) this._stateVersion = incomingVer;
      }
    } else if (inner.payload?.serializedGame) {
      this._lastSnapshot = inner.payload.serializedGame;
      const moveNum = Number(inner.payload?.moveNumber ?? inner.payload?.serializedGame?.history?.length ?? this._lastMoveNumber);
      if (Number.isFinite(moveNum)) this._lastMoveNumber = moveNum;
    }

    if (!INTERNAL_TYPES.has(inner.type)) {
      this._emit('message', {
        type: inner.type,
        payload: inner.payload,
        from: inner.from,
        ts: inner.ts,
      });
    }
  }

  // --- Game Messaging API ---

  sendMove(x, y, moveNumber, serializedGame) {
    if (serializedGame) this._lastSnapshot = serializedGame;
    if (Number.isFinite(moveNumber)) this._lastMoveNumber = moveNumber;
    this._stateVersion++;
    return this._sendEnvelope(
      'move',
      { x, y, moveNumber, serializedGame },
      serializedGame ? { retain: 'sync_state', sv: this._stateVersion } : null
    );
  }

  sendPass(moveNumber, serializedGame) {
    if (serializedGame) this._lastSnapshot = serializedGame;
    if (Number.isFinite(moveNumber)) this._lastMoveNumber = moveNumber;
    this._stateVersion++;
    return this._sendEnvelope(
      'pass',
      { moveNumber, serializedGame },
      serializedGame ? { retain: 'sync_state', sv: this._stateVersion } : null
    );
  }

  sendStateSync(serializedGame, meta = {}) {
    if (serializedGame) this._lastSnapshot = serializedGame;
    const moveNumber = Number(meta?.moveNumber ?? serializedGame?.history?.length ?? this._lastMoveNumber);
    if (Number.isFinite(moveNumber)) this._lastMoveNumber = moveNumber;
    this._lastMeta = { ...this._lastMeta, ...meta };
    this._stateVersion++;
    return this._sendEnvelope(
      'sync_state',
      {
        serializedGame,
        meta: { ...this._lastMeta, moveNumber, stateVersion: this._stateVersion },
      },
      { retain: 'sync_state', sv: this._stateVersion }
    );
  }

  sendUndoRequest(moveNumber) {
    return this._sendEnvelope('undo_request', { moveNumber });
  }

  sendUndoResponse(accepted, serializedGame) {
    if (accepted && serializedGame) {
      this._lastSnapshot = serializedGame;
      const moveNumber = serializedGame?.history?.length;
      if (Number.isFinite(moveNumber)) this._lastMoveNumber = moveNumber;
      this._stateVersion++;
    }
    return this._sendEnvelope(
      'undo_response',
      { accepted: Boolean(accepted), serializedGame },
      accepted && serializedGame ? { retain: 'sync_state', sv: this._stateVersion } : null
    );
  }

  sendDeadToggle(x, y, deadStones) {
    return this._sendEnvelope('dead_toggle', {
      x,
      y,
      deadStones: Array.from(deadStones || []),
    });
  }

  sendScoreAccept(accepted) {
    return this._sendEnvelope('score_accept', { accepted: Boolean(accepted) });
  }

  sendRematch(serializedGame, hostColor) {
    if (serializedGame) this._lastSnapshot = serializedGame;
    this._lastMoveNumber = 0;
    this._lastMeta = { ...this._lastMeta, hostColor };
    this._stateVersion++;
    return this._sendEnvelope(
      'rematch',
      { serializedGame, hostColor },
      serializedGame ? { retain: 'sync_state', sv: this._stateVersion } : null
    );
  }

  sendHover(x, y) {
    const isClear = x === null || y === null || x === undefined || y === undefined;
    if (isClear) {
      if (this._pendingHoverTimer) {
        clearTimeout(this._pendingHoverTimer);
        this._pendingHoverTimer = null;
      }
      this._pendingHoverPayload = null;
      this._lastHoverSent = Date.now();
      return this._sendEnvelope('hover', { x: null, y: null });
    }

    const now = Date.now();
    const elapsed = now - this._lastHoverSent;
    if (elapsed >= HOVER_MIN_INTERVAL_MS) {
      this._lastHoverSent = now;
      return this._sendEnvelope('hover', { x, y });
    }

    this._pendingHoverPayload = { x, y };
    if (!this._pendingHoverTimer) {
      this._pendingHoverTimer = setTimeout(() => {
        this._pendingHoverTimer = null;
        if (!this._pendingHoverPayload) return;
        const p = this._pendingHoverPayload;
        this._pendingHoverPayload = null;
        this._lastHoverSent = Date.now();
        this._sendEnvelope('hover', p).catch(() => {});
      }, HOVER_MIN_INTERVAL_MS - elapsed);
    }
    return Promise.resolve(false);
  }

  sendEmote(emoteId) {
    return this._sendEnvelope('emote', { emoteId: String(emoteId) });
  }

  leave() {
    if (this._closed) return;
    if (this.roomId) {
      this._sendInternal('leave', {}).catch(() => {});
    }
    this._closed = true;
    this._resetSessionState();
    this._unbindLifecycleListeners();
    this._setStatus({ state: 'idle', transport: 'none', peerOnline: false });
  }

  _resetSessionState() {
    this._stopHeartbeat();
    this._stopMqttPing();
    if (this._reconnectTimer) {
      clearTimeout(this._reconnectTimer);
      this._reconnectTimer = null;
    }
    if (this._pendingHoverTimer) {
      clearTimeout(this._pendingHoverTimer);
      this._pendingHoverTimer = null;
    }
    this._pendingHoverPayload = null;
    if (this._ws) {
      closeSocketQuietly(this._ws, (err) => { this._lastError = err?.message || 'ws_close_error'; });
      this._ws = null;
    }
    if (this._mqttWs) {
      sendSocketSafely(this._mqttWs, mqttEncodeDisconnect(), (err) => { this._lastError = err?.message || 'mqtt_disconnect_error'; });
      closeSocketQuietly(this._mqttWs, (err) => { this._lastError = err?.message || 'mqtt_close_error'; });
      this._mqttWs = null;
    }
    if (this._bc) {
      try {
        this._bc.close();
      } catch (err) {
        this._lastError = err?.message || 'bc_close_error';
      }
      this._bc = null;
    }
    this._seenMsgIds.clear();
    this._seenQueue = [];
    this.peerOnline = false;
    this.peerId = null;
    this.latencyMs = null;
    this._activeLocalWsFailed = false;
    this._reconnectAttempts = 0;
  }
}
