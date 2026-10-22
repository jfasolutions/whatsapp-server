// Avoid importing ESM-only package at top-level. Provide a local safe toNumber
function toNumberSafe(val: any) {
  // If it's a Long-like object with toNumber, use it
  if (val && typeof val.toNumber === 'function') return val.toNumber();
  // Long serializado (só low/high): monta o número
  if (isLongLike(val)) return val.unsigned ? (val.high >>> 0) * 4294967296 + (val.low >>> 0) : val.high * 4294967296 + (val.low >>> 0);
  if (typeof val === 'bigint') return Number(val);
  return Number(val || 0);
}
import { Prisma } from '@prisma/client';
import type { MakeTransformedPrisma, MakeSerializedPrisma } from './types.js';

/** Long do Baileys: pode vir de outra cópia da biblioteca `long`, então `instanceof Long` não serve (por isso o Prisma recusava os timestamps). */
export function isLongLike(val: any): boolean {
  return !!val && typeof val === 'object' && typeof val.low === 'number' && typeof val.high === 'number' && typeof val.unsigned === 'boolean';
}

/** Mantém só as chaves que o modelo conhece. O Baileys novo manda campos (lid, phoneNumber, accountLid, conditional...) que a tabela não tem e o Prisma recusa o lote inteiro por causa deles. */
export function pickKnownFields<T extends Record<string, any>>(data: T, fields: ReadonlySet<string> | null): T {
  if (!fields) return data;
  const out: Record<string, any> = {};
  for (const [key, val] of Object.entries(data)) if (fields.has(key)) out[key] = val;
  return out as T;
}

const modelFieldsCache = new Map<string, ReadonlySet<string>>();
function modelFields(model: string): ReadonlySet<string> | null {
  const cached = modelFieldsCache.get(model);
  if (cached) return cached;
  const found = (Prisma as any).dmmf?.datamodel?.models?.find((m: { name: string }) => m.name === model);
  if (!found) return null;
  const set = new Set<string>(found.fields.map((f: { name: string }) => f.name));
  modelFieldsCache.set(model, set);
  return set;
}

/** Transform object props value into Prisma-supported types */
export function transformPrisma<T extends Record<string, any>>(
  data: T,
  removeNullable = true,
  /** Nome do modelo do Prisma (Chat, Contact, Message): descarta campos que a tabela não tem. */
  model?: 'Chat' | 'Contact' | 'Message'
): MakeTransformedPrisma<T> {
  const obj = pickKnownFields({ ...data }, model ? modelFields(model) : null) as any;

  for (const [key, val] of Object.entries(obj)) {
    if (val instanceof Uint8Array) {
      obj[key] = Buffer.from(val);
    } else if (typeof val === 'number' || isLongLike(val)) {
      obj[key] = toNumberSafe(val);
    } else if (removeNullable && (typeof val === 'undefined' || val === null)) {
      delete obj[key];
    }
  }

  return obj;
}

/** Transform prisma result into JSON serializable types */
export function serializePrisma<T extends Record<string, any>>(
  data: T,
  removeNullable = true
): MakeSerializedPrisma<T> {
  const obj = { ...data } as any;

  for (const [key, val] of Object.entries(obj)) {
    if (val instanceof Buffer) {
      obj[key] = val.toJSON();
    } else if (typeof val === 'bigint' || val instanceof BigInt) {
      obj[key] = val.toString();
    } else if (removeNullable && (typeof val === 'undefined' || val === null)) {
      delete obj[key];
    }
  }

  return obj;
}
