/** Kryptografie přes Web Crypto: stejný kód běží v Node 22 i v prohlížeči (demo). */
const hex = (b: ArrayBuffer) => [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, '0')).join('');
const enc = new TextEncoder();

export async function sha256hex(t: string): Promise<string> {
  return hex(await globalThis.crypto.subtle.digest('SHA-256', enc.encode(t)));
}
export async function hmacHex(secret: string, data: string): Promise<string> {
  const key = await globalThis.crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return hex(await globalThis.crypto.subtle.sign('HMAC', key, enc.encode(data)));
}
/** Porovnání bez úniku informace o délce shody. */
export function safeEqual(a: string, b: string): boolean {
  let d = a.length ^ b.length;
  for (let i = 0; i < Math.max(a.length, b.length); i++) d |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  return d === 0;
}
