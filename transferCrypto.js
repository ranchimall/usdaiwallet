/* ═══════════════════════════════════════════════════════════════
 * transferCrypto.js — one FLO key → addresses on FLO / Ethereum / BSC / Tron
 *
 * Everything here runs in the browser. The private key never leaves the page.
 *
 *   FLO   address = base58check(version || RIPEMD160(SHA256(compressedPubKey)))
 *   EVM   address = last 20 bytes of keccak256(uncompressedPubKey)
 *   Tron  address = base58check(0x41 || same last 20 bytes)
 *
 * Depends on globals provided by lib.js + floCrypto.js (Bitcoin, Crypto, bitjs).
 * ═══════════════════════════════════════════════════════════════ */
(function (GLOBAL) {
  'use strict';

  // ─── Keccak-256 (original Keccak padding 0x01, NOT SHA3's 0x06) ───
  const MASK = (1n << 64n) - 1n;

  const RC = [
    0x0000000000000001n, 0x0000000000008082n, 0x800000000000808an, 0x8000000080008000n,
    0x000000000000808bn, 0x0000000080000001n, 0x8000000080008081n, 0x8000000000008009n,
    0x000000000000008an, 0x0000000000000088n, 0x0000000080008009n, 0x000000008000000an,
    0x000000008000808bn, 0x800000000000008bn, 0x8000000000008089n, 0x8000000000008003n,
    0x8000000000008002n, 0x8000000000000080n, 0x000000000000800an, 0x800000008000000an,
    0x8000000080008081n, 0x8000000000008080n, 0x0000000080000001n, 0x8000000080008008n,
  ];

  // rho rotation offsets, indexed [x][y]
  const ROT = [
    [0, 36, 3, 41, 18],
    [1, 44, 10, 45, 2],
    [62, 6, 43, 15, 61],
    [28, 55, 25, 21, 56],
    [27, 20, 39, 8, 14],
  ];

  const rotl = (v, n) => {
    const s = BigInt(n % 64);
    if (s === 0n) return v & MASK;
    return ((v << s) | (v >> (64n - s))) & MASK;
  };

  function keccakF(A) {
    const B = new Array(25);
    const C = new Array(5);
    const D = new Array(5);
    for (let round = 0; round < 24; round++) {
      // theta
      for (let x = 0; x < 5; x++) {
        C[x] = A[x] ^ A[x + 5] ^ A[x + 10] ^ A[x + 15] ^ A[x + 20];
      }
      for (let x = 0; x < 5; x++) {
        D[x] = C[(x + 4) % 5] ^ rotl(C[(x + 1) % 5], 1);
      }
      for (let x = 0; x < 5; x++) {
        for (let y = 0; y < 5; y++) {
          A[x + 5 * y] = (A[x + 5 * y] ^ D[x]) & MASK;
        }
      }
      // rho + pi
      for (let x = 0; x < 5; x++) {
        for (let y = 0; y < 5; y++) {
          B[y + 5 * ((2 * x + 3 * y) % 5)] = rotl(A[x + 5 * y], ROT[x][y]);
        }
      }
      // chi
      for (let x = 0; x < 5; x++) {
        for (let y = 0; y < 5; y++) {
          const i = x + 5 * y;
          A[i] = B[i] ^ ((~B[(x + 1) % 5 + 5 * y] & MASK) & B[(x + 2) % 5 + 5 * y]);
          A[i] &= MASK;
        }
      }
      // iota
      A[0] = (A[0] ^ RC[round]) & MASK;
    }
  }

  function keccak256(input) {
    const msg = typeof input === 'string' ? input : '';
    const bytes = Array.isArray(input) || input instanceof Uint8Array ? Array.from(input) : Array.from(msg, (c) => c.charCodeAt(0));
    const rate = 136; // 1088 bits
    const state = new Array(25).fill(0n);

    const absorb = (block) => {
      for (let i = 0; i < rate / 8; i++) {
        let lane = 0n;
        for (let b = 0; b < 8; b++) {
          lane |= BigInt(block[i * 8 + b] || 0) << BigInt(8 * b);
        }
        state[i] ^= lane;
      }
      keccakF(state);
    };

    // padding: 0x01 ... 0x80
    const padded = bytes.slice();
    padded.push(0x01);
    while (padded.length % rate !== 0) padded.push(0);
    padded[padded.length - 1] |= 0x80;

    for (let off = 0; off < padded.length; off += rate) {
      absorb(padded.slice(off, off + rate));
    }

    // squeeze 32 bytes
    const out = new Uint8Array(32);
    for (let i = 0; i < 32; i++) {
      out[i] = Number((state[Math.floor(i / 8)] >> BigInt(8 * (i % 8))) & 0xffn);
    }
    return out;
  }

  const toHex = (bytes) => Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  const hexToBytes = (hex) => {
    const h = hex.replace(/^0x/, '');
    const out = new Uint8Array(h.length / 2);
    for (let i = 0; i < out.length; i++) out[i] = parseInt(h.substr(i * 2, 2), 16);
    return out;
  };

  // ─── secp256k1: compressed (33B) → uncompressed (64B, x||y) ───
  const P = BigInt('0xfffffffffffffffffffffffffffffffffffffffffffffffffffffffefffffc2f');

  function decompressPubKey(compressedHex) {
    const buf = hexToBytes(compressedHex);
    if (buf.length !== 33) throw new Error('expected 33-byte compressed key');
    const prefix = buf[0];
    const x = BigInt('0x' + toHex(buf.slice(1)));
    const alpha = (x ** 3n + 7n) % P;
    const beta = modPow(alpha, (P + 1n) / 4n, P);
    const y = beta % 2n === BigInt(prefix === 3 ? 1 : 0) ? beta : P - beta;
    return (
      x.toString(16).padStart(64, '0') + y.toString(16).padStart(64, '0')
    );
  }

  function modPow(base, exp, mod) {
    let result = 1n;
    let b = base % mod;
    let e = exp;
    while (e > 0n) {
      if (e & 1n) result = (result * b) % mod;
      b = (b * b) % mod;
      e >>= 1n;
    }
    return result;
  }

  // ─── base58check ───
  function base58check(payloadBytes) {
    const sha = GLOBAL.Crypto.SHA256;
    const first = sha(payloadBytes, { asBytes: true });
    const second = sha(first, { asBytes: true });
    const checksum = Array.from(second).slice(0, 4);
    return GLOBAL.bitjs.Base58.encode(Array.from(payloadBytes).concat(checksum));
  }

  // ─── derivation ───
  function derive(wif) {
    if (!GLOBAL.floCrypto || !GLOBAL.Bitcoin) throw new Error('FLO crypto not loaded');
    const floId = GLOBAL.floCrypto.getFloID(wif);
    if (!floId) throw new Error('Invalid FLO private key');

    const compressed = GLOBAL.floCrypto.getPubKeyHex(wif);
    if (!compressed) throw new Error('Could not derive public key');

    const uncompressed = decompressPubKey(compressed);
    const hash = keccak256(hexToBytes(uncompressed));
    const body = Array.from(hash).slice(12); // last 20 bytes
    const evmAddress = '0x' + toHex(body);
    const tronAddress = base58check(new Uint8Array([0x41, ...body]));

    return {
      floId,
      evmAddress,          // same address on Ethereum and BSC
      tronAddress,
      compressedPubKey: compressed,
    };
  }

  /**
   * FLO WIF → 32-byte private key hex (what ethers/tronweb expect).
   * Used only in-page for signing; never sent anywhere.
   */
  function toPrivateKeyHex(wif) {
    const raw = GLOBAL.bitjs.Base58.decode(String(wif).trim());
    // layout: version(1) + key(32) + [compressed flag(1)] + checksum(4)
    if (raw.length < 33) throw new Error('Invalid WIF');
    return toHex(raw.slice(1, 33));
  }

  // ─── validation ───
  function isEvmAddress(addr) {    return /^0x[0-9a-fA-F]{40}$/.test(String(addr || '').trim());
  }

  function isTronAddress(addr) {
    const a = String(addr || '').trim();
    if (!/^T[1-9A-HJ-NP-Za-km-z]{33}$/.test(a)) return false;
    try {
      const raw = GLOBAL.bitjs.Base58.decode(a);
      if (raw.length !== 25 || raw[0] !== 0x41) return false;
      const payload = raw.slice(0, 21);
      const checksum = raw.slice(21);
      const expect = base58checkDecodeChecksum(payload);
      return checksum.every((b, i) => b === expect[i]);
    } catch {
      return false;
    }
  }

  /** Tron base58 address → the 20-byte account id as hex (no 0x41 prefix). */
  function tronAddressToHex20(addr) {
    const raw = GLOBAL.bitjs.Base58.decode(String(addr || '').trim());
    if (raw.length !== 25 || raw[0] !== 0x41) throw new Error('Invalid Tron address');
    return toHex(Array.from(raw.slice(1, 21)));
  }

  function base58checkDecodeChecksum(payloadBytes) {
    const sha = GLOBAL.Crypto.SHA256;
    const first = sha(payloadBytes, { asBytes: true });
    const second = sha(first, { asBytes: true });
    return Array.from(second).slice(0, 4);
  }

  GLOBAL.TransferCrypto = {
    derive,
    keccak256,
    toHex,
    hexToBytes,
    toPrivateKeyHex,
    tronAddressToHex20,
    isEvmAddress,
    isTronAddress,
  };
})(typeof window !== 'undefined' ? window : globalThis);
